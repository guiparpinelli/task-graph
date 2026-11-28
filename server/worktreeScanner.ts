import { execFile } from 'node:child_process';
import { existsSync } from 'node:fs';
import { join } from 'node:path';
import { promisify } from 'node:util';
import type { ActiveWorktree } from '../src/domain/types.ts';
import { readReposConfig, resolveReposConfigPath } from './githubSync.ts';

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
