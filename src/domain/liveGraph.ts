import { isPipelineStage } from './graph';
import { computeUnblocksMap } from './metrics';
import type { HerdrAgentStatus, HerdrLiveAgent, Task, TaskStatus } from './types';

function mapHerdrStatus(status: HerdrAgentStatus): TaskStatus {
  if (status === 'working') return 'in-progress';
  if (status === 'blocked') return 'needs-me';
  if (status === 'done') return 'done';
  return 'waiting';
}

/**
 * Builds real Workspace -> Live Agent Pane DAG nodes directly from `herdr api snapshot`.
 * Never fabricates activity from stale git worktrees.
 */
export function buildHerdrGraphTasks(agents: HerdrLiveAgent[], showIdle: boolean): Task[] {
  const visible = showIdle
    ? agents
    : agents.filter((a) => a.status === 'working' || a.status === 'blocked');

  if (visible.length === 0) return [];

  const byWorkspace = new Map<string, HerdrLiveAgent[]>();
  for (const agent of visible) {
    const key = agent.workspaceId || agent.workspaceLabel;
    const list = byWorkspace.get(key) ?? [];
    list.push(agent);
    byWorkspace.set(key, list);
  }

  const out: Task[] = [];
  for (const [wsKey, wsAgents] of byWorkspace) {
    const wsLabel = wsAgents[0].workspaceLabel;
    const wsId = `herdr-ws:${wsKey}`;
    const hasBlocked = wsAgents.some((a) => a.status === 'blocked');
    const hasWorking = wsAgents.some((a) => a.status === 'working');
    const wsStatus: TaskStatus = hasBlocked
      ? 'needs-me'
      : hasWorking
        ? 'in-progress'
        : 'waiting';

    out.push({
      id: wsId,
      title: wsLabel,
      description: `${wsAgents.length} agente(s) no herdr`,
      status: wsStatus,
      parentId: null,
      dependsOn: [],
      kind: 'head',
      project: wsLabel,
      mode: 'herdr',
    });

    for (const ag of wsAgents) {
      out.push({
        id: `herdr:${ag.paneId}`,
        title: `${ag.agent} · ${ag.tabLabel || ag.paneId}`,
        description: ag.cwd.replace(/^\/Users\/[^/]+/, '~'),
        status: mapHerdrStatus(ag.status),
        parentId: wsId,
        dependsOn: [],
        kind: 'thread',
        project: ag.workspaceLabel,
        mode: ag.status,
        model: ag.model || ag.agent,
        notes: [
          `Pane: ${ag.paneId}`,
          `Workspace: ${ag.workspaceLabel}`,
          `Tab: ${ag.tabLabel}`,
          ag.model ? `Model: ${ag.model}` : undefined,
          `CWD: ${ag.cwd}`,
        ]
          .filter(Boolean)
          .join('\n'),
      });
    }
  }

  return out;
}

/**
 * Returns ONLY active execution tasks (`in-progress` or `needs-me`) and their
 * subagent pipeline child stages. Drops all idle backlog issues and repo head containers.
 */
export function selectLiveExecutionTasks(tasks: Task[]): Task[] {
  const activeParentIds = new Set<string>();
  const includedIds = new Set<string>();

  for (const task of tasks) {
    if (task.kind === 'head') continue;
    if (task.status === 'in-progress' || task.status === 'needs-me') {
      includedIds.add(task.id);
      if (isPipelineStage(task) && task.parentId) {
        activeParentIds.add(task.parentId);
        includedIds.add(task.parentId);
      } else {
        activeParentIds.add(task.id);
      }
    }
  }

  for (const task of tasks) {
    if (isPipelineStage(task) && task.parentId && activeParentIds.has(task.parentId)) {
      includedIds.add(task.id);
    }
  }

  return tasks
    .filter((t) => includedIds.has(t.id))
    .map((t) => (t.parentId && !includedIds.has(t.parentId) ? { ...t, parentId: null } : t));
}

/**
 * Returns ONLY issues participating in a real dependency edge (`dependsOn` or blocking another issue).
 * Flat unlinked backlog issues do NOT belong in a graph.
 */
export function selectDependencyChainTasks(tasks: Task[]): Task[] {
  const realTasks = tasks.filter((t) => t.kind !== 'head' && !isPipelineStage(t) && t.status !== 'done' && t.status !== 'rejected');
  const realIds = new Set(realTasks.map((t) => t.id));
  const connectedIds = new Set<string>();

  for (const task of realTasks) {
    const validDeps = task.dependsOn.filter((dep) => realIds.has(dep));
    if (validDeps.length > 0) {
      connectedIds.add(task.id);
      for (const dep of validDeps) connectedIds.add(dep);
    }
  }

  return realTasks
    .filter((t) => connectedIds.has(t.id))
    .map((t) => ({
      ...t,
      parentId: null,
      dependsOn: t.dependsOn.filter((dep) => connectedIds.has(dep)),
    }));
}

export function selectInboxBuckets(tasks: Task[]): {
  needsMe: Task[];
  running: Task[];
  topNext: Array<Task & { unblocksCount: number }>;
} {
  const realTasks = tasks.filter((t) => t.kind !== 'head' && !isPipelineStage(t) && !t.offQueue);
  const unblocksMap = computeUnblocksMap(realTasks);

  const needsMe = realTasks.filter((t) => t.status === 'needs-me');
  const running = realTasks.filter((t) => t.status === 'in-progress');
  const topNext = realTasks
    .filter((t) => t.status === 'ready')
    .map((t) => ({ ...t, unblocksCount: unblocksMap.get(t.id)?.size ?? 0 }))
    .sort((a, b) => b.unblocksCount - a.unblocksCount || a.title.localeCompare(b.title));

  return { needsMe, running, topNext };
}
