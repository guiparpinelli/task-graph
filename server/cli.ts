import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';
import { computeUnblocksMap } from '../src/domain/metrics.ts';
import type { Task } from '../src/domain/types.ts';
import { resolveReposConfigPath, syncGitHubToTasksFile } from './githubSync.ts';
import { readTasksFile } from './tasksStore.ts';
import { scanActiveWorktrees } from './worktreeScanner.ts';

const ROOT = resolve(fileURLToPath(new URL('..', import.meta.url)));
const DEFAULT_FILE = process.env.TASK_GRAPH_FILE || resolve(ROOT, 'tasks.json');
const DEFAULT_REPOS = resolveReposConfigPath(ROOT);

function formatMeta(task: Task): string {
  const parts = [task.project, task.mode, task.model, task.offQueue ? 'off-queue' : undefined].filter(
    Boolean,
  );
  return parts.length > 0 ? ` {${parts.join(' · ')}}` : '';
}

function printUsage(): void {
  console.log(`Usage: npm run task -- <command> [options]

Read-only inspection commands (GitHub Issues + local git worktrees):
  sync                  Pull open GitHub Issues from repos.json into the local read cache
  next                  List unblocked GitHub Issues sorted by unblocks count
  active                List currently active (in-progress) tasks
  list [--status <s>]   List all cached tasks
  worktrees             List non-main git worktrees across configured repos

Global flags:
  --json                Output machine-readable JSON
  --file <path>         Override tasks.json cache path (default: ./tasks.json)
  --repos <path>        Override repos.json path (default: ./repos.json)`);
}

async function main() {
  const [, , command, ...rest] = process.argv;
  if (!command || command === 'help' || command === '--help') {
    printUsage();
    return;
  }

  const { values } = parseArgs({
    args: rest,
    allowPositionals: true,
    options: {
      json: { type: 'boolean', default: false },
      file: { type: 'string' },
      repos: { type: 'string' },
      status: { type: 'string' },
    },
  });

  const filePath = values.file ? resolve(values.file) : DEFAULT_FILE;
  const reposPath = values.repos ? resolve(values.repos) : DEFAULT_REPOS;
  const asJson = Boolean(values.json);

  if (command === 'sync') {
    const result = await syncGitHubToTasksFile(filePath, reposPath);
    if (asJson) {
      console.log(JSON.stringify(result, null, 2));
    } else {
      console.log(
        `Synced ${result.openIssuesCount} open issue(s) across ${result.syncedRepos.length} repo(s): ${result.syncedRepos.join(', ')}`,
      );
      for (const err of result.errors) {
        console.error(`Warning: ${err}`);
      }
    }
    return;
  }

  if (command === 'worktrees') {
    const worktrees = await scanActiveWorktrees(reposPath);
    if (asJson) {
      console.log(JSON.stringify(worktrees, null, 2));
      return;
    }
    if (worktrees.length === 0) {
      console.log('No active non-main worktrees.');
      return;
    }
    for (const wt of worktrees) {
      const dirty = wt.dirtyCount > 0 ? ` (${wt.dirtyCount} dirty)` : ' (clean)';
      console.log(`[${wt.project}] ${wt.branch}${dirty} — ${wt.lastCommit || wt.head}`);
    }
    return;
  }

  if (command === 'list' || command === 'next' || command === 'active') {
    const { tasks } = await readTasksFile(filePath);
    const unblocksMap = computeUnblocksMap(tasks);
    let rows = tasks.map((t) => ({ ...t, unblocksCount: unblocksMap.get(t.id)?.size ?? 0 }));

    if (command === 'next') {
      rows = rows
        .filter((t) => (t.status === 'ready' || t.status === 'needs-me') && !t.offQueue)
        .sort((a, b) => {
          if (b.unblocksCount !== a.unblocksCount) return b.unblocksCount - a.unblocksCount;
          if (a.status !== b.status) return a.status === 'needs-me' ? -1 : 1;
          return a.title.localeCompare(b.title);
        });
    } else if (command === 'active') {
      rows = rows
        .filter((t) => t.status === 'in-progress')
        .sort((a, b) => b.unblocksCount - a.unblocksCount || a.title.localeCompare(b.title));
    } else if (values.status) {
      rows = rows.filter((t) => t.status === values.status);
    }

    if (asJson) {
      console.log(JSON.stringify(rows, null, 2));
      return;
    }

    if (rows.length === 0) {
      console.log('No tasks matched.');
      return;
    }

    for (const r of rows) {
      console.log(`[${r.status}] ${r.id} (unblocks ${r.unblocksCount})${formatMeta(r)} — ${r.title}`);
    }
    return;
  }

  throw new Error(`Unknown command "${command}". task-graph is read-only (sync, next, active, list, worktrees).`);
}

main().catch((err) => {
  console.error(err instanceof Error ? err.message : String(err));
  process.exit(1);
});
