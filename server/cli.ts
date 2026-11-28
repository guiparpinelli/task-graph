import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';
import { computeUnblocksMap } from '../src/domain/metrics.ts';
import type { ReleaseRisk, Task, TaskKind, TaskStatus } from '../src/domain/types.ts';
import {
  createDraftGitHubRelease,
  createGitHubIssue,
  fetchGitHubReleasesSummary,
  publishGitHubDraftRelease,
  readReposConfig,
  resolveReposConfigPath,
  setGitHubIssueStatus,
  syncGitHubToTasksFile,
} from './githubSync.ts';
import { scanActiveWorktrees } from './worktreeScanner.ts';
import {
  clearDoneTasksInFile,
  createPipelineInFile,
  createTaskInFile,
  deleteTaskInFile,
  readTasksFile,
  updateTaskInFile,
} from './tasksStore.ts';

const ROOT = resolve(fileURLToPath(new URL('..', import.meta.url)));
const DEFAULT_FILE = process.env.TASK_GRAPH_FILE || resolve(ROOT, 'tasks.json');
const DEFAULT_REPOS = resolveReposConfigPath(ROOT);

function parseList(value: string | undefined, sep = ',', allowClearKeyword = true): string[] | undefined {
  if (value === undefined) return undefined;
  const trimmed = value.trim();
  if (!trimmed || (allowClearKeyword && (trimmed === 'none' || trimmed === 'null'))) return [];
  return trimmed
    .split(sep)
    .map((s) => s.trim())
    .filter(Boolean);
}

function nullableString(val: string | undefined): string | null | undefined {
  if (val === undefined) return undefined;
  if (val === 'none' || val === 'null' || val.trim() === '') return null;
  return val;
}

function formatMeta(task: Task): string {
  const parts = [
    task.project,
    task.tag ? `tag:${task.tag}${task.deployed ? '(prod)' : '(draft)'}` : undefined,
    task.mode,
    task.model,
    task.offQueue ? 'off-queue' : undefined,
  ].filter(Boolean);
  return parts.length > 0 ? ` {${parts.join(' · ')}}` : '';
}

function printUsage(): void {
  console.log(`Usage: npm run task -- <command> [options]

GitHub-backed workflow commands (GitHub Issues = single source of truth):
  sync                                Sync open GitHub Issues from repos.json into the local DAG cache
  plan --project <repoId> --title <t> [--desc <d>] [--acceptance "a;b"] [--scope <s>] [--depends-on "#N,#M"] [--status ready|needs-me]
  park --from <taskId> --title <t> [--project <repoId>] [--desc <d>] [--status ready|needs-me]
  next                                Show actionable tasks (needs-me / ready) sorted by unblocks count
  active                              Show currently running (in-progress) agent tasks
  start <id> [--mode <mode>] [--model <model>] [--note <text>]  Mark task in-progress (+ GitHub status label)
  needs-me <id> --note "Option A ... | Option B ... | Rec: A"   Mark task needs-me (+ GitHub label & comment)
  pipeline <id> [--ui] [--stages plan,design,implement,qa,review,release] [--model <model>]  Create ephemeral subagent stages
  tag <id> --tag <vX.Y.Z> --changes "bullet 1|bullet 2" [--risk nenhum|migration|env var|breaking] --test "<30s check>" --rollback "<1 line>" [--project <repoId>]  Create GitHub Draft Release
  release-notes [--project <repoId>]  Print pending GitHub Draft Releases
  deploy <project@vX.Y.Z,...>         Publish GitHub Draft Release(s) to trigger production deploy
  done <id> [--note <text>]           Mark local task/stage done (auto-promotes unblocked dependents)
  update <id> [...]                   Update local runtime fields on a task
  reject <id> [--note <text>]         Mark local task rejected
  clear-done [--include-staged]       Remove completed local tasks
  list [--status <status>]            List all cached DAG tasks
  telemetry                           Show local UI usage telemetry summary
  add --id <id> --title <title> ...   Add a local non-GitHub task node
  remove <id>                         Delete local task node

Global flags:
  --json                              Output machine-readable JSON
  --file <path>                       Override tasks.json cache path (default: ./tasks.json)
  --repos <path>                      Override repos.json path (default: ./repos.json)`);
}

async function resolveRepoSlug(
  reposPath: string,
  projectOrRepo?: string,
  fallbackTask?: Task,
): Promise<{ id: string; repo: string }> {
  const repos = await readReposConfig(reposPath);
  const key = projectOrRepo || fallbackTask?.project || fallbackTask?.repo;
  if (!key) {
    throw new Error('Project or repo is required (--project <repoId>)');
  }
  const match = repos.find((r) => r.id === key || r.repo === key);
  if (match) return { id: match.id, repo: match.repo };
  if (key.includes('/')) return { id: key.split('/')[1] || key, repo: key };
  throw new Error(`Unknown project "${key}". Add it to repos.json or pass owner/repo.`);
}

function buildIssueBody(opts: {
  desc?: string;
  scope?: string;
  acceptance?: string[];
  dependsOn?: string[];
  notes?: string;
}): string {
  const sections: string[] = [];
  if (opts.desc?.trim()) {
    sections.push(`## Goal\n${opts.desc.trim()}`);
  }
  if (opts.scope?.trim()) {
    sections.push(`## Scope\n- In: ${opts.scope.trim()}`);
  }
  const acceptance = opts.acceptance?.length
    ? opts.acceptance
    : ['Tests and verification gate pass'];
  sections.push(`## Acceptance\n${acceptance.map((a) => `- [ ] ${a}`).join('\n')}`);
  if (opts.notes?.trim()) {
    sections.push(`## Notes\n${opts.notes.trim()}`);
  }
  if (opts.dependsOn?.length) {
    const normalized = opts.dependsOn.map((d) =>
      d.startsWith('#') || d.includes('#') ? d : `#${d.replace(/^.*-/, '')}`,
    );
    sections.push(`Depends on: ${normalized.join(', ')}`);
  }
  return `${sections.join('\n\n')}\n`;
}

async function main() {
  const [, , command, ...rest] = process.argv;
  if (!command || command === 'help' || command === '--help') {
    printUsage();
    return;
  }

  const { values, positionals } = parseArgs({
    args: rest,
    allowPositionals: true,
    options: {
      json: { type: 'boolean', default: false },
      file: { type: 'string' },
      repos: { type: 'string' },
      status: { type: 'string' },
      id: { type: 'string' },
      title: { type: 'string' },
      desc: { type: 'string' },
      project: { type: 'string' },
      parent: { type: 'string' },
      'depends-on': { type: 'string' },
      kind: { type: 'string' },
      mode: { type: 'string' },
      model: { type: 'string' },
      notes: { type: 'string' },
      note: { type: 'string' },
      'append-note': { type: 'string' },
      'off-queue': { type: 'boolean' },
      'no-off-queue': { type: 'boolean' },
      acceptance: { type: 'string' },
      scope: { type: 'string' },
      from: { type: 'string' },
      tag: { type: 'string' },
      changes: { type: 'string' },
      risk: { type: 'string' },
      test: { type: 'string' },
      rollback: { type: 'string' },
      'include-staged': { type: 'boolean', default: false },
      ui: { type: 'boolean', default: false },
      stages: { type: 'string' },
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

  if (command === 'plan' || command === 'park') {
    let fromTask: Task | undefined;
    if (command === 'park' && values.from) {
      const { tasks } = await readTasksFile(filePath);
      fromTask = tasks.find((t) => t.id === values.from);
    }
    const title = values.title?.trim();
    if (!title) throw new Error(`${command} requires --title "<title>"`);
    const target = await resolveRepoSlug(reposPath, values.project, fromTask);
    const notes =
      command === 'park' && values.from
        ? [values.notes, `Discovered out of scope during ${values.from}.`].filter(Boolean).join('\n')
        : values.notes;
    const body = buildIssueBody({
      desc: values.desc,
      scope: values.scope,
      acceptance: parseList(values.acceptance, ';', false),
      dependsOn: parseList(values['depends-on'], ','),
      notes,
    });
    const statusLabel = values.status === 'needs-me' ? 'status:needs-me' : undefined;
    const created = await createGitHubIssue({
      repo: target.repo,
      title,
      body,
      labels: statusLabel ? [statusLabel] : undefined,
    });
    await syncGitHubToTasksFile(filePath, reposPath);
    console.log(
      asJson
        ? JSON.stringify({ ...created, repo: target.repo, id: `${target.id}-${created.number}` }, null, 2)
        : `Created GitHub Issue ${target.id}-${created.number}: ${created.url}`,
    );
    return;
  }

  if (command === 'needs-me') {
    const id = positionals[0];
    if (!id) throw new Error('Task id is required: needs-me <id> --note "Option A ... | Option B ... | Rec: A"');
    const note = values.note || values['append-note'] || '';
    const updated = await updateTaskInFile(filePath, id, {
      status: 'needs-me',
      appendNote: note || undefined,
    });
    if (updated.repo && updated.issueNumber) {
      await setGitHubIssueStatus({
        repo: updated.repo,
        issueNumber: updated.issueNumber,
        status: 'needs-me',
        comment: note || undefined,
      }).catch(() => {});
    }
    console.log(asJson ? JSON.stringify(updated, null, 2) : `Marked needs-me: ${updated.id} — ${updated.title}`);
    return;
  }

  if (command === 'tag') {
    const taskId = positionals[0];
    if (!taskId) throw new Error('Task id is required: tag <id> --tag vX.Y.Z ...');
    const { tasks } = await readTasksFile(filePath);
    const task = tasks.find((t) => t.id === taskId);
    const target = await resolveRepoSlug(reposPath, values.project, task);
    const release = await createDraftGitHubRelease({
      repo: target.repo,
      tag: values.tag ?? '',
      title: task?.title || values.title || values.tag || '',
      changes: parseList(values.changes, '|', false) ?? [],
      risk: values.risk as ReleaseRisk | undefined,
      testStep: values.test ?? '',
      rollback: values.rollback ?? '',
    });
    if (task) {
      await updateTaskInFile(filePath, taskId, {
        status: 'done',
        tag: release.tag,
        deployed: false,
        appendNote: values.note || `Draft release: ${release.url}`,
      });
    }
    console.log(
      asJson
        ? JSON.stringify(release, null, 2)
        : `Created Draft GitHub Release ${release.tag} (${target.repo}): ${release.url}`,
    );
    return;
  }

  if (command === 'release-notes') {
    const summary = await fetchGitHubReleasesSummary(reposPath, values.project);
    console.log(asJson ? JSON.stringify(summary, null, 2) : summary.markdown.trimEnd());
    return;
  }

  if (command === 'deploy' || command === 'publish-release') {
    const ids = positionals.flatMap((p) => parseList(p, ',', false) ?? []);
    if (ids.length === 0) {
      throw new Error('Release id(s) required: deploy <project>@<vX.Y.Z>');
    }
    const published: string[] = [];
    for (const raw of ids) {
      const sep = raw.indexOf('@');
      if (sep <= 0) throw new Error(`Expected <project>@<tag>, got "${raw}"`);
      const target = await resolveRepoSlug(reposPath, raw.slice(0, sep));
      const tag = raw.slice(sep + 1);
      await publishGitHubDraftRelease(target.repo, tag);
      published.push(`${target.id}@${tag}`);
    }
    console.log(
      asJson
        ? JSON.stringify({ published }, null, 2)
        : `Published GitHub Release(s) (prod deploy triggered): ${published.join(', ')}`,
    );
    return;
  }

  if (command === 'add') {
    const created = await createTaskInFile(filePath, {
      id: values.id ?? '',
      title: values.title ?? '',
      project: values.project,
      description: values.desc ?? '',
      status: values.status as TaskStatus | undefined,
      parentId: nullableString(values.parent) ?? null,
      dependsOn: parseList(values['depends-on'], ',') ?? [],
      notes: values.notes ?? '',
      kind: values.kind as TaskKind | undefined,
      mode: values.mode,
      model: values.model,
      offQueue: values['off-queue'] ? true : undefined,
    });
    console.log(asJson ? JSON.stringify(created, null, 2) : `Added [${created.status}] ${created.id} — ${created.title}`);
    return;
  }

  if (command === 'start') {
    const id = positionals[0];
    if (!id) throw new Error('Task id is required: start <id>');
    const updated = await updateTaskInFile(filePath, id, {
      status: 'in-progress',
      mode: values.mode,
      model: values.model,
      appendNote: values.note,
    });
    if (updated.repo && updated.issueNumber) {
      await setGitHubIssueStatus({
        repo: updated.repo,
        issueNumber: updated.issueNumber,
        status: 'in-progress',
      }).catch(() => {});
    }
    console.log(asJson ? JSON.stringify(updated, null, 2) : `Started [${updated.status}] ${updated.id}${formatMeta(updated)} — ${updated.title}`);
    return;
  }

  if (command === 'pipeline') {
    const id = positionals[0];
    if (!id) throw new Error('Task id is required: pipeline <id> [--ui] [--stages ...]');
    const result = await createPipelineInFile(filePath, id, {
      ui: Boolean(values.ui),
      stages: parseList(values.stages, ',', false),
      model: values.model,
    });
    if (asJson) {
      console.log(JSON.stringify(result, null, 2));
    } else {
      console.log(`Pipeline for ${id} (${result.createdIds.length} created, ${result.stages.length} total):`);
      for (const stage of result.stages) {
        const deps = stage.dependsOn.length > 0 ? ` <- [${stage.dependsOn.join(', ')}]` : '';
        console.log(`  [${stage.status}] ${stage.id} (${stage.title})${deps}`);
      }
    }
    return;
  }

  if (command === 'update') {
    const id = positionals[0];
    if (!id) throw new Error('Task id is required: update <id> ...');

    const offQueue = values['no-off-queue']
      ? false
      : values['off-queue']
        ? true
        : undefined;

    const updated = await updateTaskInFile(filePath, id, {
      status: values.status as TaskStatus | undefined,
      title: values.title,
      description: values.desc,
      project: nullableString(values.project),
      parentId: nullableString(values.parent),
      dependsOn: parseList(values['depends-on'], ','),
      kind: nullableString(values.kind) as TaskKind | null | undefined,
      mode: nullableString(values.mode),
      model: nullableString(values.model),
      offQueue,
      notes: values.notes,
      appendNote: values['append-note'],
    });

    if (asJson) {
      console.log(JSON.stringify(updated, null, 2));
    } else {
      console.log(`Updated [${updated.status}] ${updated.id}${formatMeta(updated)} — ${updated.title}`);
      if (updated.promotedIds?.length) {
        console.log(`Unblocked -> ready: ${updated.promotedIds.join(', ')}`);
      }
    }
    return;
  }

  if (command === 'done') {
    const id = positionals[0];
    if (!id) throw new Error('Task id is required: done <id>');
    const updated = await updateTaskInFile(filePath, id, {
      status: 'done',
      appendNote: values.note,
    });
    if (asJson) {
      console.log(JSON.stringify(updated, null, 2));
    } else {
      console.log(`Done: ${updated.id} — ${updated.title}`);
      if (updated.promotedIds?.length) {
        console.log(`Unblocked -> ready: ${updated.promotedIds.join(', ')}`);
      }
    }
    return;
  }

  if (command === 'reject') {
    const id = positionals[0];
    if (!id) throw new Error('Task id is required: reject <id> [--note <reason>]');
    const updated = await updateTaskInFile(filePath, id, {
      status: 'rejected',
      appendNote: values.note,
    });
    console.log(asJson ? JSON.stringify(updated, null, 2) : `Rejected: ${updated.id} — ${updated.title}`);
    return;
  }

  if (command === 'remove') {
    const id = positionals[0];
    if (!id) throw new Error('Task id is required: remove <id>');
    const result = await deleteTaskInFile(filePath, id);
    console.log(asJson ? JSON.stringify(result, null, 2) : `Removed ${id}`);
    return;
  }

  if (command === 'clear-done') {
    if (positionals.length > 0) {
      throw new Error('clear-done does not accept positional arguments');
    }
    const result = await clearDoneTasksInFile(filePath, undefined, {
      includeStaged: Boolean(values['include-staged']),
    });
    console.log(
      asJson
        ? JSON.stringify(result, null, 2)
        : result.removedIds.length === 0
          ? 'No clearable done tasks.'
          : `Cleared ${result.removedIds.length} done task(s): ${result.removedIds.join(', ')}`,
    );
    return;
  }

  throw new Error(`Unknown command: ${command}`);
}

main().catch((err) => {
  console.error(err instanceof Error ? err.message : String(err));
  process.exit(1);
});
