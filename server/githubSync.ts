import { execFile } from 'node:child_process';
import { readFile } from 'node:fs/promises';
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import {
  RELEASE_RISKS,
  type ParsedChangelog,
  type ReleaseEntry,
  type ReleaseRisk,
  type Task,
  type TaskStatus,
} from '../src/domain/types.ts';
import {
  ValidationError,
  isValidTag,
  readTasksFile,
  withFileLock,
  writeTasksFile,
} from './tasksStore.ts';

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

export interface GhReleaseRaw {
  tagName: string;
  name?: string;
  isDraft: boolean;
  isPrerelease?: boolean;
  publishedAt?: string | null;
  url?: string;
  body?: string;
}

export interface ReleasesSummary {
  pending: ReleaseEntry[];
  deployed: ReleaseEntry[];
  markdown: string;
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

  // Preserve ephemeral subagent pipeline child stages for active synced tasks, plus non-synced local tasks.
  for (const prev of existingTasks) {
    if (syncedIds.has(prev.id)) continue;

    // Pipeline child stage (e.g. web-app-326.plan) whose parent is still open & synced.
    if (prev.parentId && syncedIds.has(prev.parentId) && prev.id.startsWith(`${prev.parentId}.`)) {
      merged.push(prev);
      continue;
    }

    // Keep local ad-hoc tasks unrelated to synced GitHub repos.
    if (!prev.project || !syncedProjects.has(prev.project)) {
      merged.push(prev);
    }
  }

  return merged;
}

export function buildReleaseNotesBody(input: {
  tag: string;
  title: string;
  changes: string[];
  risk?: ReleaseRisk;
  testStep?: string;
  rollback?: string;
}): string {
  const risk: ReleaseRisk =
    input.risk && (RELEASE_RISKS as readonly string[]).includes(input.risk) ? input.risk : 'nenhum';
  const bullets =
    input.changes.length > 0
      ? input.changes.slice(0, 3).map((c) => `- ${c.trim()}`)
      : [`- ${input.title}`];

  return [
    `## ${input.tag} — ${input.title}`,
    ...bullets,
    '',
    `- **Risco:** ${risk}`,
    `- **Teste em 30s:** ${input.testStep?.trim() || 'Abrir rota principal e validar fluxo.'}`,
    `- **Rollback:** ${input.rollback?.trim() || 'Reverter tag anterior sem alterar banco.'}`,
    '',
  ].join('\n');
}

export function parseReleaseChangelog(
  markdown: string,
  fallbackTag = '',
  fallbackTitle = '',
): ParsedChangelog {
  const lines = (markdown || '').replace(/\r\n/g, '\n').split('\n');
  let tag = fallbackTag;
  let title = fallbackTitle;
  const changes: string[] = [];
  let risk: ReleaseRisk = 'nenhum';
  let testStep = '';
  let rollback = '';

  for (const line of lines) {
    const trimmed = line.trim();
    if (!trimmed) continue;

    const headingMatch = trimmed.match(/^##\s+(\S+)\s+[—-]\s+(.+)$/);
    if (headingMatch && !title) {
      tag = headingMatch[1];
      title = headingMatch[2].trim();
      continue;
    }

    const riskMatch = trimmed.match(/^-\s+\*\*Risco:\*\*\s*(.+)$/i);
    if (riskMatch) {
      const candidate = riskMatch[1].trim().toLowerCase();
      if ((RELEASE_RISKS as readonly string[]).includes(candidate)) {
        risk = candidate as ReleaseRisk;
      }
      continue;
    }

    const testMatch = trimmed.match(/^-\s+\*\*Teste em 30s:\*\*\s*(.+)$/i);
    if (testMatch) {
      testStep = testMatch[1].trim();
      continue;
    }

    const rollbackMatch = trimmed.match(/^-\s+\*\*Rollback:\*\*\s*(.+)$/i);
    if (rollbackMatch) {
      rollback = rollbackMatch[1].trim();
      continue;
    }

    if (trimmed.startsWith('- ') || trimmed.startsWith('* ')) {
      changes.push(trimmed.slice(2).trim());
    }
  }

  return {
    tag,
    title: title || tag,
    changes,
    risk,
    testStep,
    rollback,
    raw: (markdown || '').trim(),
  };
}

export function mapGitHubReleasesToSummary(
  repoReleases: Array<{ repo: RepoConfig; releases: GhReleaseRaw[] }>,
): ReleasesSummary {
  const pending: ReleaseEntry[] = [];
  const deployed: ReleaseEntry[] = [];

  for (const { repo, releases } of repoReleases) {
    for (const rel of releases) {
      const parsed = rel.body
        ? parseReleaseChangelog(rel.body, rel.tagName, rel.name || rel.tagName)
        : null;
      const entry: ReleaseEntry = {
        taskId: `${repo.id}@${rel.tagName}`,
        title: rel.name || rel.tagName,
        project: repo.id,
        repo: repo.repo,
        tag: rel.tagName,
        deployed: !rel.isDraft,
        releaseUrl: rel.url,
        changelog: parsed,
      };
      if (rel.isDraft) {
        pending.push(entry);
      } else {
        deployed.push(entry);
      }
    }
  }

  const sections: string[] = [];
  if (pending.length === 0) {
    sections.push('Nenhum Draft Release pendente de produção no GitHub.');
  } else {
    const byProject = new Map<string, ReleaseEntry[]>();
    for (const item of pending) {
      const list = byProject.get(item.project) ?? [];
      list.push(item);
      byProject.set(item.project, list);
    }
    for (const [proj, items] of byProject) {
      sections.push(`# ${proj} — ${items.length} release(s) em draft aguardando prod`);
      for (const item of items) {
        if (item.changelog?.raw) {
          sections.push(item.changelog.raw);
        } else {
          sections.push(`## ${item.tag} — ${item.title}\n- **Risco:** nenhum`);
        }
      }
    }
  }

  return {
    pending,
    deployed,
    markdown: `${sections.join('\n\n')}\n`,
  };
}

async function runGh(args: string[]): Promise<string> {
  const { stdout } = await execFileAsync('gh', args, {
    maxBuffer: 10 * 1024 * 1024,
  });
  return stdout;
}

export async function fetchRepoIssuesFromGitHub(repo: string): Promise<GhIssueRaw[]> {
  const out = await runGh([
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

export async function fetchGitHubReleasesSummary(
  reposConfigPath = resolveReposConfigPath(),
  projectFilter?: string,
): Promise<ReleasesSummary> {
  const repos = (await readReposConfig(reposConfigPath)).filter(
    (r) => !projectFilter || r.id === projectFilter || r.repo === projectFilter,
  );

  const repoReleases = await Promise.all(
    repos.map(async (repo) => {
      try {
        const out = await runGh([
          'release',
          'list',
          '--repo',
          repo.repo,
          '--limit',
          '15',
          '--json',
          'tagName,name,isDraft,isPrerelease,publishedAt',
        ]);
        const rawList = JSON.parse(out) as GhReleaseRaw[];
        const enriched = await Promise.all(
          rawList.map(async (rel) => {
            const url = `https://github.com/${repo.repo}/releases/tag/${encodeURIComponent(rel.tagName)}`;
            if (!rel.isDraft) return { ...rel, url };
            try {
              const detail = await runGh([
                'release',
                'view',
                rel.tagName,
                '--repo',
                repo.repo,
                '--json',
                'body,url',
              ]);
              const parsed = JSON.parse(detail) as { body?: string; url?: string };
              return { ...rel, body: parsed.body ?? '', url: parsed.url || url };
            } catch {
              return { ...rel, url };
            }
          }),
        );
        return { repo, releases: enriched };
      } catch {
        return { repo, releases: [] as GhReleaseRaw[] };
      }
    }),
  );

  return mapGitHubReleasesToSummary(repoReleases);
}

export async function createGitHubIssue(input: {
  repo: string;
  title: string;
  body: string;
  labels?: string[];
}): Promise<{ url: string; number: number }> {
  const args = ['issue', 'create', '--repo', input.repo, '--title', input.title, '--body', input.body];
  for (const label of input.labels ?? []) {
    args.push('--label', label);
  }
  const out = (await runGh(args)).trim();
  const match = out.match(/\/issues\/(\d+)\s*$/);
  if (!match) {
    throw new Error(`Unexpected gh issue create output: ${out}`);
  }
  return { url: out, number: Number(match[1]) };
}

export async function setGitHubIssueStatus(input: {
  repo: string;
  issueNumber: number;
  status: 'ready' | 'in-progress' | 'needs-me' | 'waiting';
  comment?: string;
}): Promise<void> {
  const targetLabel = `status:${input.status}`;
  const allStatusLabels = ['status:ready', 'status:in-progress', 'status:needs-me', 'status:waiting'];

  // Ensure label exists on repo (ignore if already exists).
  await runGh([
    'label',
    'create',
    targetLabel,
    '--repo',
    input.repo,
    '--color',
    input.status === 'needs-me'
      ? 'd93f0b'
      : input.status === 'in-progress'
        ? '0e8a16'
        : input.status === 'ready'
          ? '1d76db'
          : 'cccccc',
    '--force',
  ]).catch(() => {});

  const removeLabels = allStatusLabels.filter((l) => l !== targetLabel);
  await runGh([
    'issue',
    'edit',
    String(input.issueNumber),
    '--repo',
    input.repo,
    '--add-label',
    targetLabel,
    ...removeLabels.flatMap((l) => ['--remove-label', l]),
  ]).catch(async () => {
    // Fallback if repo didn't have the removed labels yet.
    await runGh([
      'issue',
      'edit',
      String(input.issueNumber),
      '--repo',
      input.repo,
      '--add-label',
      targetLabel,
    ]);
  });

  if (input.comment?.trim()) {
    await runGh([
      'issue',
      'comment',
      String(input.issueNumber),
      '--repo',
      input.repo,
      '--body',
      input.comment.trim(),
    ]);
  }
}

export async function createDraftGitHubRelease(input: {
  repo: string;
  tag: string;
  title: string;
  changes: string[];
  risk?: ReleaseRisk;
  testStep?: string;
  rollback?: string;
}): Promise<{ url: string; tag: string; body: string }> {
  const tag = input.tag.trim();
  if (!tag || !isValidTag(tag)) {
    throw new ValidationError(`Invalid tag "${tag}"`);
  }
  const body = buildReleaseNotesBody({
    tag,
    title: input.title,
    changes: input.changes,
    risk: input.risk,
    testStep: input.testStep,
    rollback: input.rollback,
  });
  const url = (
    await runGh([
      'release',
      'create',
      tag,
      '--repo',
      input.repo,
      '--draft',
      '--title',
      `${tag} — ${input.title}`,
      '--notes',
      body,
    ])
  ).trim();
  return { url, tag, body };
}

export async function publishGitHubDraftRelease(repo: string, tag: string): Promise<void> {
  if (!tag || !isValidTag(tag)) {
    throw new ValidationError(`Invalid tag "${tag}"`);
  }
  await runGh(['release', 'edit', tag, '--repo', repo, '--draft=false']);
}
