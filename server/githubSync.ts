import { execFile } from 'node:child_process';
import { readFile } from 'node:fs/promises';
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import type { Task, TaskStatus } from '../src/domain/types.ts';
import { readTasksFile, withFileLock, writeTasksFile } from './tasksStore.ts';

const execFileAsync = promisify(execFile);
const DEFAULT_TASK_GRAPH_ROOT = resolve(fileURLToPath(new URL('..', import.meta.url)));

export interface RepoConfig {
  id: string;
  repo: string;
  title?: string;
  localPath?: string;
}

export interface ReposConfigFile {
  repos: RepoConfig[];
}

export interface GhIssueRaw {
  number: number;
  title: string;
  body: string;
  state: 'OPEN' | 'CLOSED' | string;
  stateReason?: string | null;
  labels?: Array<{ name: string }>;
  url: string;
}

export function resolveReposConfigPath(taskGraphRoot = DEFAULT_TASK_GRAPH_ROOT): string {
  return process.env.TASK_GRAPH_REPOS_FILE
    ? resolve(process.env.TASK_GRAPH_REPOS_FILE)
    : resolve(taskGraphRoot, 'repos.json');
}

export async function readReposConfig(
  configPath = resolveReposConfigPath(),
): Promise<RepoConfig[]> {
  try {
    const raw = await readFile(configPath, 'utf-8');
    const parsed = JSON.parse(raw) as Partial<ReposConfigFile>;
    if (!Array.isArray(parsed.repos)) return [];
    return parsed.repos.filter(
      (r): r is RepoConfig =>
        Boolean(r && typeof r.id === 'string' && typeof r.repo === 'string' && r.id && r.repo),
    );
  } catch (err) {
    if ((err as NodeJS.ErrnoException)?.code === 'ENOENT') return [];
    throw err;
  }
}

export function makeIssueTaskId(repoId: string, issueNumber: number): string {
  return `${repoId}-${issueNumber}`;
}

export function parseDependsOn(body: string, repoId: string, selfNumber?: number): string[] {
  if (!body) return [];
  const deps: string[] = [];
  const seen = new Set<string>();
  const selfId = selfNumber ? makeIssueTaskId(repoId, selfNumber) : null;

  const lineRe = /^\s*(?:depends\s+on|blocked\s+by)\s*:\s*(.+)$/gim;
  let lineMatch: RegExpExecArray | null;
  while ((lineMatch = lineRe.exec(body)) !== null) {
    const rhs = lineMatch[1];
    const refRe = /(?:([a-zA-Z0-9._-]+))?#(\d+)/g;
    let refMatch: RegExpExecArray | null;
    while ((refMatch = refRe.exec(rhs)) !== null) {
      const targetRepo = refMatch[1] || repoId;
      const targetNum = Number(refMatch[2]);
      if (!Number.isInteger(targetNum) || targetNum <= 0) continue;
      const targetId = makeIssueTaskId(targetRepo, targetNum);
      if (targetId === selfId || seen.has(targetId)) continue;
      seen.add(targetId);
      deps.push(targetId);
    }
  }
  return deps;
}

export function resolveStatusFromIssue(issue: GhIssueRaw, hasOpenDeps: boolean): TaskStatus {
  if (String(issue.state).toUpperCase() === 'CLOSED') {
    return String(issue.stateReason ?? '').toUpperCase() === 'NOT_PLANNED' ? 'rejected' : 'done';
  }
  const labelNames = new Set((issue.labels ?? []).map((l) => l.name.toLowerCase()));
  if (labelNames.has('status:needs-me')) return 'needs-me';
  if (labelNames.has('status:in-progress')) return 'in-progress';
  if (labelNames.has('status:waiting')) return 'waiting';
  if (labelNames.has('status:ready')) return 'ready';
  return hasOpenDeps ? 'waiting' : 'ready';
}

export function extractSummaryFromBody(body: string): string {
  if (!body) return '';
  const lines = body.replace(/\r\n/g, '\n').split('\n');
  let inGoal = false;
  for (const raw of lines) {
    const trimmed = raw.trim();
    if (/^##\s+goal\b/i.test(trimmed)) {
      inGoal = true;
      continue;
    }
    if (inGoal) {
      if (trimmed.startsWith('## ')) break;
      if (trimmed && !trimmed.startsWith('<!--')) {
        return trimmed.replace(/^[-*]\s+/, '').slice(0, 220);
      }
    }
  }
  for (const raw of lines) {
    const trimmed = raw.trim();
    if (!trimmed || trimmed.startsWith('#') || trimmed.startsWith('<!--')) continue;
    if (/^(?:depends\s+on|blocked\s+by)\s*:/i.test(trimmed)) continue;
    return trimmed.replace(/^[-*]\s+/, '').slice(0, 220);
  }
  return '';
}

export function mapRepoIssuesToTasks(repo: RepoConfig, issues: GhIssueRaw[]): Task[] {
  const headId = `head-${repo.id}`;
  const openIssues = issues.filter((i) => String(i.state).toUpperCase() !== 'CLOSED');
  const openIds = new Set(openIssues.map((i) => makeIssueTaskId(repo.id, i.number)));

  const headTask: Task = {
    id: headId,
    title: repo.title || repo.id,
    description: `${repo.repo} · ${openIssues.length} open issue(s)`,
    status: 'waiting',
    parentId: null,
    dependsOn: [],
    notes: repo.localPath ? `Repo: ${repo.localPath} (${repo.repo})` : `Repo: ${repo.repo}`,
    kind: 'head',
    mode: 'plan',
    model: 'human',
    offQueue: true,
    project: repo.id,
    repo: repo.repo,
  };

  const mapped: Task[] = [headTask];

  for (const issue of openIssues) {
    const id = makeIssueTaskId(repo.id, issue.number);
    const rawDeps = parseDependsOn(issue.body || '', repo.id, issue.number);
    // Keep same-repo open deps and any cross-repo deps (filtered later if closed across repos).
    const activeDeps = rawDeps.filter((depId) => {
      if (depId.startsWith(`${repo.id}-`)) {
        return openIds.has(depId);
      }
      return true;
    });

    const status = resolveStatusFromIssue(issue, activeDeps.length > 0);
    mapped.push({
      id,
      title: `#${issue.number}: ${issue.title}`,
      description: extractSummaryFromBody(issue.body || ''),
      status,
      parentId: headId,
      dependsOn: activeDeps,
      notes: issue.url,
      project: repo.id,
      repo: repo.repo,
      issueNumber: issue.number,
      issueUrl: issue.url,
      issueBody: issue.body || '',
    });
  }

  return mapped;
}

export function mergeSyncedReposWithRuntime(
  syncedTasks: Task[],
  existingTasks: Task[],
  syncedProjects: Set<string>,
): Task[] {
  const existingById = new Map(existingTasks.map((t) => [t.id, t]));
  const syncedIds = new Set(syncedTasks.map((t) => t.id));

  // Filter cross-repo deps that don't exist among synced open tasks.
  const merged: Task[] = syncedTasks.map((task) => {
    const prev = existingById.get(task.id);
    const validDeps = task.dependsOn.filter((depId) => syncedIds.has(depId));
    const next: Task = { ...task, dependsOn: validDeps };

    if (prev && task.kind !== 'head') {
      if (prev.conversationId) next.conversationId = prev.conversationId;
      if (prev.mode) next.mode = prev.mode;
      if (prev.model) next.model = prev.model;
      if (prev.notes && prev.notes !== task.issueUrl && prev.notes.includes('\n')) {
        next.notes = prev.notes;
      }
    }
    return next;
  });

  // Preserve ephemeral pipeline child stages for active synced tasks, plus non-synced local tasks.
  for (const prev of existingTasks) {
    if (syncedIds.has(prev.id)) continue;

    if (prev.parentId && syncedIds.has(prev.parentId) && prev.id.startsWith(`${prev.parentId}.`)) {
      merged.push(prev);
      continue;
    }

    if (!prev.project || !syncedProjects.has(prev.project)) {
      merged.push(prev);
    }
  }

  return merged;
}

async function runGhReadOnly(args: string[]): Promise<string> {
  const { stdout } = await execFileAsync('gh', args, {
    maxBuffer: 10 * 1024 * 1024,
  });
  return stdout;
}

export async function fetchRepoIssuesFromGitHub(repo: string): Promise<GhIssueRaw[]> {
  const out = await runGhReadOnly([
    'issue',
    'list',
    '--repo',
    repo,
    '--state',
    'all',
    '--limit',
    '100',
    '--json',
    'number,title,body,state,stateReason,labels,url',
  ]);
  const parsed = JSON.parse(out) as unknown;
  return Array.isArray(parsed) ? (parsed as GhIssueRaw[]) : [];
}

export async function syncGitHubToTasksFile(
  tasksPath: string,
  reposConfigPath = resolveReposConfigPath(),
): Promise<{ tasks: Task[]; syncedRepos: string[]; openIssuesCount: number; errors: string[] }> {
  const repos = await readReposConfig(reposConfigPath);
  const syncedTasks: Task[] = [];
  const syncedProjects = new Set<string>();
  const errors: string[] = [];
  let openIssuesCount = 0;

  await Promise.all(
    repos.map(async (repo) => {
      try {
        const issues = await fetchRepoIssuesFromGitHub(repo.repo);
        const mapped = mapRepoIssuesToTasks(repo, issues);
        syncedTasks.push(...mapped);
        syncedProjects.add(repo.id);
        openIssuesCount += mapped.filter((t) => t.kind !== 'head').length;
      } catch (err) {
        errors.push(`${repo.repo}: ${err instanceof Error ? err.message : String(err)}`);
      }
    }),
  );

  const tasks = await withFileLock(tasksPath, async () => {
    let existing: Task[] = [];
    try {
      const current = await readTasksFile(tasksPath);
      existing = current.tasks;
    } catch (err) {
      if ((err as NodeJS.ErrnoException)?.code !== 'ENOENT') throw err;
    }
    const merged = mergeSyncedReposWithRuntime(syncedTasks, existing, syncedProjects);
    await writeTasksFile(tasksPath, { tasks: merged });
    return merged;
  });

  return {
    tasks,
    syncedRepos: [...syncedProjects],
    openIssuesCount,
    errors,
  };
}
