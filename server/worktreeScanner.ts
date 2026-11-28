import { execFile } from 'node:child_process';
import { existsSync } from 'node:fs';
import { realpath } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { promisify } from 'node:util';
import type { ActiveWorktree } from '../src/domain/types.ts';
import { readReposConfig, resolveReposConfigPath } from './githubSync.ts';
import { fetchHerdrLiveAgents } from './herdrScanner.ts';
import { ConflictError, NotFoundError, ValidationError } from './tasksStore.ts';

const execFileAsync = promisify(execFile);

export interface ParsedWorktreeEntry {
  path: string;
  head: string;
  branch: string;
}

export function parseWorktreePorcelain(output: string): ParsedWorktreeEntry[] {
  const entries: ParsedWorktreeEntry[] = [];
  const blocks = output.trim().split(/\n\s*\n/);

  for (const block of blocks) {
    if (!block.trim()) continue;
    const lines = block.split('\n').map((l) => l.trim());
    let path = '';
    let head = '';
    let branch = '';
    let isBare = false;
    let isDetached = false;

    for (const line of lines) {
      if (line.startsWith('worktree ')) path = line.slice('worktree '.length).trim();
      else if (line.startsWith('HEAD ')) head = line.slice('HEAD '.length).trim();
      else if (line.startsWith('branch ')) branch = line.slice('branch '.length).replace(/^refs\/heads\//, '').trim();
      else if (line === 'bare') isBare = true;
      else if (line === 'detached') isDetached = true;
    }

    if (!path || isBare) continue;
    const resolvedBranch = branch || (isDetached ? 'detached' : 'unknown');
    if (resolvedBranch === 'main' || resolvedBranch === 'master') continue;

    entries.push({ path, head, branch: resolvedBranch });
  }

  return entries;
}

function resolveGitDirForRepo(localPath: string): string | null {
  if (existsSync(join(localPath, 'main', '.git'))) return join(localPath, 'main');
  if (existsSync(join(localPath, '.git'))) return localPath;
  return null;
}

export async function scanActiveWorktrees(
  reposConfigPath = resolveReposConfigPath(),
): Promise<ActiveWorktree[]> {
  const repos = await readReposConfig(reposConfigPath);
  const results: ActiveWorktree[] = [];

  await Promise.all(
    repos.map(async (repo) => {
      if (!repo.localPath) return;
      const gitCwd = resolveGitDirForRepo(repo.localPath);
      if (!gitCwd) return;

      try {
        const { stdout } = await execFileAsync('git', ['-C', gitCwd, 'worktree', 'list', '--porcelain']);
        const parsed = parseWorktreePorcelain(stdout);

        await Promise.all(
          parsed.map(async (wt) => {
            let dirtyCount = 0;
            let lastCommit = '';
            try {
              const [{ stdout: statusOut }, { stdout: logOut }] = await Promise.all([
                execFileAsync('git', ['-C', wt.path, 'status', '--porcelain']),
                execFileAsync('git', ['-C', wt.path, 'log', '-1', '--format=%s']),
              ]);
              dirtyCount = statusOut.trim() ? statusOut.trim().split('\n').length : 0;
              lastCommit = logOut.trim();
            } catch {
              // Worktree may be mid-setup or removed concurrently.
            }

            results.push({
              project: repo.id,
              repo: repo.repo,
              path: wt.path,
              branch: wt.branch,
              head: wt.head.slice(0, 8),
              dirtyCount,
              lastCommit,
            });
          }),
        );
      } catch {
        // Skip inaccessible repo cleanly.
      }
    }),
  );

  return results.sort((a, b) => a.project.localeCompare(b.project) || a.branch.localeCompare(b.branch));
}

async function normalizeRealPath(p: string): Promise<string> {
  try {
    return await realpath(p);
  } catch {
    return resolve(p);
  }
}

export async function removeWorktreeInRepo(input: {
  repoLocalPath: string;
  worktreePath: string;
  force?: boolean;
}): Promise<{ path: string; branch: string }> {
  const gitCwd = resolveGitDirForRepo(input.repoLocalPath);
  if (!gitCwd) {
    throw new NotFoundError(`Git repository not found at "${input.repoLocalPath}"`);
  }

  const { stdout } = await execFileAsync('git', ['-C', gitCwd, 'worktree', 'list', '--porcelain']);
  const registered = parseWorktreePorcelain(stdout);
  const targetReal = await normalizeRealPath(input.worktreePath);

  let matched: ParsedWorktreeEntry | undefined;
  for (const entry of registered) {
    const entryReal = await normalizeRealPath(entry.path);
    if (entryReal === targetReal) {
      matched = entry;
      break;
    }
  }

  if (!matched) {
    throw new ValidationError(`Path is not a registered non-main worktree: ${input.worktreePath}`);
  }

  if (!input.force) {
    const { stdout: statusOut } = await execFileAsync('git', ['-C', matched.path, 'status', '--porcelain']);
    if (statusOut.trim().length > 0) {
      throw new ConflictError('Worktree has uncommitted changes; pass force=true to remove it');
    }
  }

  const removeArgs = ['-C', gitCwd, 'worktree', 'remove'];
  if (input.force) removeArgs.push('--force');
  removeArgs.push(matched.path);
  await execFileAsync('git', removeArgs);

  if (matched.branch && matched.branch !== 'detached' && matched.branch !== 'unknown') {
    await execFileAsync('git', ['-C', gitCwd, 'branch', '-D', matched.branch]).catch(() => {});
  }
  await execFileAsync('git', ['-C', gitCwd, 'worktree', 'prune']).catch(() => {});

  return { path: matched.path, branch: matched.branch };
}

export async function removeStaleWorktree(
  input: { project: string; path: string; force?: boolean },
  reposConfigPath = resolveReposConfigPath(),
): Promise<{ path: string; branch: string }> {
  const repos = await readReposConfig(reposConfigPath);
  const repo = repos.find((r) => r.id === input.project);
  if (!repo?.localPath) {
    throw new NotFoundError(`Project "${input.project}" is not configured with a localPath`);
  }

  const herdr = await fetchHerdrLiveAgents();
  const targetReal = await normalizeRealPath(input.path);
  const activeAgent = herdr.agents.find((a) => {
    const cwd = resolve(a.cwd);
    return cwd === targetReal || cwd.startsWith(`${targetReal}/`);
  });
  if (activeAgent) {
    throw new ConflictError(
      `Cannot remove worktree: herdr agent ${activeAgent.paneId} (${activeAgent.agent}) is open inside it`,
    );
  }

  return removeWorktreeInRepo({
    repoLocalPath: repo.localPath,
    worktreePath: input.path,
    force: Boolean(input.force),
  });
}
