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

function normalizeProjectKey(value?: string): string {
  return (value ?? '').trim().toLowerCase();
}

const HEAD_STATUS_PRIORITY: Record<TaskStatus, number> = {
  'needs-me': 3,
  'in-progress': 2,
  ready: 1,
  waiting: 0,
  done: -1,
  rejected: -2,
};

function mergeHeadStatus(current: TaskStatus, incoming: TaskStatus): TaskStatus {
  return HEAD_STATUS_PRIORITY[incoming] > HEAD_STATUS_PRIORITY[current] ? incoming : current;
}

function extractIssueNumber(task: Task): number | undefined {
  if (typeof task.issueNumber === 'number' && Number.isInteger(task.issueNumber)) {
    return task.issueNumber;
  }
  const match = task.id.match(/-(\d+)$/);
  return match ? Number(match[1]) : undefined;
}

function isWorkingOrBlocked(agent: HerdrLiveAgent): boolean {
  return agent.status === 'working' || agent.status === 'blocked';
}

function findMatchingHerdrPane(wsAgents: HerdrLiveAgent[], task: Task): HerdrLiveAgent | undefined {
  if (wsAgents.length === 0) return undefined;

  const taskIdLower = task.id.toLowerCase();
  const issueNumber = extractIssueNumber(task);
  const explicitMatches: Array<{ agent: HerdrLiveAgent; isActive: boolean; rank: number }> = [];

  for (const agent of wsAgents) {
    const taskIdx = agent.activeTaskIds?.findIndex((id) => id.toLowerCase() === taskIdLower) ?? -1;
    const issueIdx =
      issueNumber !== undefined ? (agent.activeIssueNumbers?.indexOf(issueNumber) ?? -1) : -1;
    if (taskIdx >= 0 || issueIdx >= 0) {
      const rank =
        taskIdx >= 0 && issueIdx >= 0 ? Math.min(taskIdx, issueIdx) : Math.max(taskIdx, issueIdx);
      explicitMatches.push({ agent, isActive: isWorkingOrBlocked(agent), rank });
    }
  }

  if (explicitMatches.length > 0) {
    explicitMatches.sort((a, b) => {
      if (a.isActive !== b.isActive) return a.isActive ? -1 : 1;
      return a.rank - b.rank;
    });
    return explicitMatches[0].agent;
  }

  // Fallback when screen scrolled past issue refs: if only one active pane exists in this workspace, attach to it.
  const activePanes = wsAgents.filter(isWorkingOrBlocked);
  if (activePanes.length === 1) {
    return activePanes[0];
  }

  return undefined;
}

/**
 * Composes live herdr workspace/agent nodes with active GitHub Issue execution tasks.
 * Active top-level tasks attach as children under their matching herdr agent pane
 * (or workspace node / project head container when no specific pane matches) so they
 * reflect real ownership and never float as disconnected roots.
 */
export function composeLiveGraphTasks(
  herdrAgents: HerdrLiveAgent[],
  tasks: Task[],
  showIdleHerdr: boolean,
): Task[] {
  const visibleHerdrAgents = showIdleHerdr
    ? herdrAgents
    : herdrAgents.filter((a) => a.status === 'working' || a.status === 'blocked');
  const herdrNodes = buildHerdrGraphTasks(herdrAgents, showIdleHerdr).map((node) => ({ ...node }));
  const liveExecution = selectLiveExecutionTasks(tasks);
  if (liveExecution.length === 0) return herdrNodes;

  const herdrHeadByProject = new Map<string, Task>();
  for (const node of herdrNodes) {
    if (node.kind === 'head') {
      const key = normalizeProjectKey(node.project || node.title);
      if (key && !herdrHeadByProject.has(key)) {
        herdrHeadByProject.set(key, node);
      }
    }
  }

  const herdrAgentsByProject = new Map<string, HerdrLiveAgent[]>();
  for (const agent of visibleHerdrAgents) {
    const key = normalizeProjectKey(agent.workspaceLabel);
    if (!key) continue;
    const list = herdrAgentsByProject.get(key) ?? [];
    list.push(agent);
    herdrAgentsByProject.set(key, list);
  }

  const existingHeadByProject = new Map<string, Task>();
  for (const task of tasks) {
    if (task.kind === 'head') {
      const key = normalizeProjectKey(task.project || task.title);
      if (key && !existingHeadByProject.has(key)) {
        existingHeadByProject.set(key, task);
      }
    }
  }

  const fallbackHeadsByProject = new Map<string, Task>();
  const attachedExecution = liveExecution.map((task) => {
    if (task.parentId) return task;
    const projectKey = normalizeProjectKey(task.project);
    if (!projectKey) return task;

    const herdrHead = herdrHeadByProject.get(projectKey);
    if (herdrHead) {
      herdrHead.status = mergeHeadStatus(herdrHead.status, task.status);
      const matchedPane = findMatchingHerdrPane(herdrAgentsByProject.get(projectKey) ?? [], task);
      return { ...task, parentId: matchedPane ? `herdr:${matchedPane.paneId}` : herdrHead.id };
    }

    let fallbackHead = fallbackHeadsByProject.get(projectKey);
    if (!fallbackHead) {
      const existing = existingHeadByProject.get(projectKey);
      fallbackHead = existing
        ? { ...existing, parentId: null, status: mergeHeadStatus('waiting', task.status) }
        : {
            id: `head-${projectKey}`,
            title: task.project!.trim(),
            description: '',
            status: mergeHeadStatus('waiting', task.status),
            parentId: null,
            dependsOn: [],
            kind: 'head',
            offQueue: true,
            project: task.project!.trim(),
          };
      fallbackHeadsByProject.set(projectKey, fallbackHead);
    } else {
      fallbackHead.status = mergeHeadStatus(fallbackHead.status, task.status);
    }

    return { ...task, parentId: fallbackHead.id };
  });

  return [...herdrNodes, ...fallbackHeadsByProject.values(), ...attachedExecution];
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
