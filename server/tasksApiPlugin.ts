import type { IncomingMessage, ServerResponse } from 'node:http';
import { resolve } from 'node:path';
import type { Plugin } from 'vite';
import { AgentRunManager } from './agentRunner.ts';
import {
  fetchGitHubReleasesSummary,
  publishGitHubDraftRelease,
  readReposConfig,
  resolveReposConfigPath,
  setGitHubIssueStatus,
  syncGitHubToTasksFile,
} from './githubSync.ts';
import {
  ConflictError,
  NotFoundError,
  ValidationError,
  createPipelineInFile,
  readTasksFile,
  updateTaskInFile,
  type TaskPatch,
} from './tasksStore.ts';
import {
  classifyStaleWorktrees,
  fetchHerdrLiveAgents,
  focusHerdrAgent,
  promptHerdrAgent,
  readHerdrAgentOutput,
} from './herdrScanner.ts';
import { removeStaleWorktree, scanActiveWorktrees } from './worktreeScanner.ts';

const MAX_BODY_BYTES = 1024 * 1024;
const LOOPBACK_ADDRS = new Set(['127.0.0.1', '::1', '::ffff:127.0.0.1']);

class HttpError extends Error {
  statusCode: number;
  constructor(statusCode: number, message: string) {
    super(message);
    this.statusCode = statusCode;
  }
}

function isLoopbackRemote(remoteAddress: string | undefined): boolean {
  return Boolean(remoteAddress && LOOPBACK_ADDRS.has(remoteAddress));
}

function isSameLocalOrigin(origin: string, hostHeader: string | undefined): boolean {
  if (!hostHeader) return false;
  try {
    const parsed = new URL(origin);
    const isLocalHost =
      parsed.hostname === 'localhost' ||
      parsed.hostname === '127.0.0.1' ||
      parsed.hostname === '[::1]';
    return (
      (parsed.protocol === 'http:' || parsed.protocol === 'https:') &&
      isLocalHost &&
      parsed.host === hostHeader
    );
  } catch {
    return false;
  }
}

function assertLocalReadHeaders(req: IncomingMessage): void {
  if (!isLoopbackRemote(req.socket?.remoteAddress)) {
    throw new HttpError(403, 'Only loopback requests are allowed');
  }
  const fetchSite = req.headers['sec-fetch-site'];
  if (typeof fetchSite === 'string' && fetchSite !== 'same-origin' && fetchSite !== 'none') {
    throw new HttpError(403, 'Cross-site requests are not allowed');
  }
  const origin = req.headers.origin;
  if (typeof origin === 'string' && !isSameLocalOrigin(origin, req.headers.host)) {
    throw new HttpError(403, 'Cross-origin requests are not allowed');
  }
}

function assertLocalMutationHeaders(req: IncomingMessage, requireJsonContentType: boolean): void {
  assertLocalReadHeaders(req);
  if (requireJsonContentType) {
    const contentType = req.headers['content-type'] ?? '';
    if (!contentType.toLowerCase().startsWith('application/json')) {
      throw new HttpError(415, 'Content-Type must be application/json');
    }
  }
}

async function readJsonObjectBody(req: IncomingMessage): Promise<Record<string, unknown>> {
  const chunks: Buffer[] = [];
  let totalBytes = 0;
  for await (const chunk of req) {
    const buf = typeof chunk === 'string' ? Buffer.from(chunk) : chunk;
    totalBytes += buf.length;
    if (totalBytes > MAX_BODY_BYTES) throw new HttpError(413, 'Request body too large');
    chunks.push(buf);
  }
  const raw = Buffer.concat(chunks).toString('utf-8').trim();
  if (!raw) return {};
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    throw new HttpError(400, 'Malformed JSON body');
  }
  if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) {
    throw new HttpError(400, 'Request body must be a JSON object');
  }
  return parsed as Record<string, unknown>;
}

function decodeTaskIdParam(raw: string): string {
  try {
    return decodeURIComponent(raw);
  } catch {
    throw new HttpError(400, 'Malformed task id encoding');
  }
}

function sendJson(res: ServerResponse, statusCode: number, payload: unknown): void {
  res.statusCode = statusCode;
  res.setHeader('Content-Type', 'application/json; charset=utf-8');
  res.end(JSON.stringify(payload));
}

function sendError(res: ServerResponse, err: unknown): void {
  if (err instanceof HttpError) return sendJson(res, err.statusCode, { error: err.message });
  if (err instanceof ValidationError) return sendJson(res, 400, { error: err.message });
  if (err instanceof NotFoundError) return sendJson(res, 404, { error: err.message });
  if (err instanceof ConflictError) return sendJson(res, 409, { error: err.message });
  sendJson(res, 500, { error: 'Internal server error' });
}

export function tasksApiPlugin(tasksFileName = 'tasks.json'): Plugin {
  return {
    name: 'task-graph-api',
    configureServer(server) {
      const tasksPath = resolve(server.config.root, tasksFileName);
      const reposConfigPath = resolveReposConfigPath(server.config.root);
      let debounceTimer: ReturnType<typeof setTimeout> | null = null;

      const broadcastTasksUpdated = () => {
        server.ws.send({ type: 'custom', event: 'tasks:updated' });
      };

      const broadcastAgentUpdated = () => {
        server.ws.send({ type: 'custom', event: 'agent:updated' });
        broadcastTasksUpdated();
      };

      const agentManager = new AgentRunManager({
        tasksPath,
        taskGraphRoot: server.config.root,
        onUpdate: broadcastAgentUpdated,
      });

      const notifyFileChanged = (changedPath: string) => {
        if (resolve(changedPath) !== tasksPath) return;
        if (debounceTimer) clearTimeout(debounceTimer);
        debounceTimer = setTimeout(() => {
          debounceTimer = null;
          broadcastTasksUpdated();
        }, 50);
      };

      server.watcher.add(tasksPath);
      server.watcher.on('change', notifyFileChanged);
      server.watcher.on('add', notifyFileChanged);
      server.httpServer?.once('close', () => {
        if (debounceTimer) clearTimeout(debounceTimer);
        agentManager.dispose();
      });

      server.middlewares.use(async (req, res, next) => {
        const url = req.url?.split('?')[0] ?? '';

        if (url === '/api/tasks' && req.method === 'GET') {
          try {
            assertLocalReadHeaders(req);
            sendJson(res, 200, await readTasksFile(tasksPath));
          } catch (err) {
            sendError(res, err);
          }
          return;
        }

        if (url === '/api/herdr/agents' && req.method === 'GET') {
          try {
            assertLocalReadHeaders(req);
            sendJson(res, 200, await fetchHerdrLiveAgents());
          } catch (err) {
            sendError(res, err);
          }
          return;
        }

        const herdrOutputMatch = url.match(/^\/api\/herdr\/agents\/([^/]+)\/output$/);
        if (herdrOutputMatch && req.method === 'GET') {
          try {
            assertLocalReadHeaders(req);
            const paneId = decodeTaskIdParam(herdrOutputMatch[1]);
            const output = await readHerdrAgentOutput(paneId, 60);
            sendJson(res, 200, { paneId, output });
          } catch (err) {
            sendError(res, err);
          }
          return;
        }

        const herdrFocusMatch = url.match(/^\/api\/herdr\/agents\/([^/]+)\/focus$/);
        if (herdrFocusMatch && req.method === 'POST') {
          try {
            assertLocalMutationHeaders(req, false);
            const paneId = decodeTaskIdParam(herdrFocusMatch[1]);
            await focusHerdrAgent(paneId);
            sendJson(res, 200, { paneId, focused: true });
          } catch (err) {
            sendError(res, err);
          }
          return;
        }

        const herdrPromptMatch = url.match(/^\/api\/herdr\/agents\/([^/]+)\/prompt$/);
        if (herdrPromptMatch && req.method === 'POST') {
          try {
            assertLocalMutationHeaders(req, true);
            const paneId = decodeTaskIdParam(herdrPromptMatch[1]);
            const body = await readJsonObjectBody(req);
            const text = typeof body.text === 'string' ? body.text : '';
            await promptHerdrAgent(paneId, text);
            sendJson(res, 200, { paneId, sent: true });
          } catch (err) {
            sendError(res, err);
          }
          return;
        }

        if (url === '/api/worktrees' && req.method === 'GET') {
          try {
            assertLocalReadHeaders(req);
            const [worktrees, herdr] = await Promise.all([
              scanActiveWorktrees(reposConfigPath),
              fetchHerdrLiveAgents(),
            ]);
            const staleWorktrees = classifyStaleWorktrees(worktrees, herdr.agents);
            sendJson(res, 200, { worktrees, staleWorktrees });
          } catch (err) {
            sendError(res, err);
          }
          return;
        }

        if (url === '/api/worktrees/remove' && req.method === 'POST') {
          try {
            assertLocalMutationHeaders(req, true);
            const body = await readJsonObjectBody(req);
            const project = typeof body.project === 'string' ? body.project.trim() : '';
            const wtPath = typeof body.path === 'string' ? body.path.trim() : '';
            const force = typeof body.force === 'boolean' ? body.force : false;
            if (!project || !wtPath) {
              throw new ValidationError('project and path are required');
            }
            const removed = await removeStaleWorktree(
              { project, path: wtPath, force },
              reposConfigPath,
            );
            const [worktrees, herdr] = await Promise.all([
              scanActiveWorktrees(reposConfigPath),
              fetchHerdrLiveAgents(),
            ]);
            const staleWorktrees = classifyStaleWorktrees(worktrees, herdr.agents);
            sendJson(res, 200, { removed, worktrees, staleWorktrees });
          } catch (err) {
            sendError(res, err);
          }
          return;
        }

        if (url === '/api/github/sync' && req.method === 'POST') {
          try {
            assertLocalMutationHeaders(req, false);
            const result = await syncGitHubToTasksFile(tasksPath, reposConfigPath);
            broadcastTasksUpdated();
            sendJson(res, 200, result);
          } catch (err) {
            sendError(res, err);
          }
          return;
        }

        if (url === '/api/agent/runs' && req.method === 'GET') {
          try {
            assertLocalReadHeaders(req);
            sendJson(res, 200, agentManager.getStatus());
          } catch (err) {
            sendError(res, err);
          }
          return;
        }

        if (url === '/api/releases/summary' && req.method === 'GET') {
          try {
            assertLocalReadHeaders(req);
            const parsedUrl = new URL(req.url ?? url, 'http://localhost');
            const project = parsedUrl.searchParams.get('project') || undefined;
            sendJson(res, 200, await fetchGitHubReleasesSummary(reposConfigPath, project));
          } catch (err) {
            sendError(res, err);
          }
          return;
        }

        if (url === '/api/releases/deploy' && req.method === 'POST') {
          try {
            assertLocalMutationHeaders(req, true);
            const body = await readJsonObjectBody(req);
            if (!Array.isArray(body.taskIds) || body.taskIds.length === 0) {
              throw new ValidationError('Invalid taskIds: must be a non-empty array of strings');
            }
            const repos = await readReposConfig(reposConfigPath);
            const repoById = new Map(repos.map((r) => [r.id, r.repo]));
            const updatedIds: string[] = [];
            for (const rawId of body.taskIds as string[]) {
              const sepIdx = rawId.indexOf('@');
              if (sepIdx <= 0) throw new ValidationError(`Invalid release id "${rawId}"`);
              const repoSlug = repoById.get(rawId.slice(0, sepIdx));
              if (!repoSlug) throw new NotFoundError(`Repo not configured for "${rawId}"`);
              await publishGitHubDraftRelease(repoSlug, rawId.slice(sepIdx + 1));
              updatedIds.push(rawId);
            }
            sendJson(res, 200, { updatedIds });
          } catch (err) {
            sendError(res, err);
          }
          return;
        }

        const pipelineMatch = url.match(/^\/api\/tasks\/([^/]+)\/pipeline$/);
        if (pipelineMatch && req.method === 'POST') {
          try {
            assertLocalMutationHeaders(req, true);
            const taskId = decodeTaskIdParam(pipelineMatch[1]);
            const body = await readJsonObjectBody(req);
            const result = await createPipelineInFile(tasksPath, taskId, {
              ui: body.ui as boolean | undefined,
              stages: body.stages as string[] | undefined,
              model: body.model as string | undefined,
            });
            sendJson(res, 201, result);
          } catch (err) {
            sendError(res, err);
          }
          return;
        }

        const agentMatch = url.match(/^\/api\/tasks\/([^/]+)\/agent$/);
        if (agentMatch && req.method === 'POST') {
          try {
            assertLocalMutationHeaders(req, true);
            const taskId = decodeTaskIdParam(agentMatch[1]);
            const body = await readJsonObjectBody(req);
            const result = await agentManager.sendMessage({
              taskId,
              message: typeof body.message === 'string' ? body.message : undefined,
              startNew: typeof body.startNew === 'boolean' ? body.startNew : false,
              model: typeof body.model === 'string' ? body.model : undefined,
            });
            sendJson(res, 202, result);
          } catch (err) {
            sendError(res, err);
          }
          return;
        }

        if (agentMatch && req.method === 'DELETE') {
          try {
            assertLocalMutationHeaders(req, false);
            const taskId = decodeTaskIdParam(agentMatch[1]);
            sendJson(res, 200, { taskId, cancelled: agentManager.cancelRun(taskId) });
          } catch (err) {
            sendError(res, err);
          }
          return;
        }

        const taskMatch = url.match(/^\/api\/tasks\/([^/]+)$/);
        if (taskMatch && req.method === 'PATCH') {
          try {
            assertLocalMutationHeaders(req, true);
            const taskId = decodeTaskIdParam(taskMatch[1]);
            const body = (await readJsonObjectBody(req)) as unknown as TaskPatch;
            const updated = await updateTaskInFile(tasksPath, taskId, body);
            if (
              updated.repo &&
              updated.issueNumber &&
              (updated.status === 'ready' ||
                updated.status === 'in-progress' ||
                updated.status === 'needs-me' ||
                updated.status === 'waiting')
            ) {
              await setGitHubIssueStatus({
                repo: updated.repo,
                issueNumber: updated.issueNumber,
                status: updated.status,
              }).catch(() => {});
            }
            const all = await readTasksFile(tasksPath);
            sendJson(res, 200, { task: updated, tasks: all.tasks });
          } catch (err) {
            sendError(res, err);
          }
          return;
        }

        next();
      });
    },
  };
}
