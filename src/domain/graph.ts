import dagre from '@dagrejs/dagre';
import { MarkerType, Position, type Edge, type Node } from '@xyflow/react';
import { computeUnblocksMap } from './metrics';
import type {
  GraphScope,
  Task,
  TaskKind,
  TaskStatus,
  TaskWithMetrics,
} from './types';

export { computeUnblocksMap };

export const NODE_WIDTH = 280;
export const NODE_HEIGHT = 124;

export type TaskNodeData = {
  task: TaskWithMetrics;
  dimmed?: boolean;
  externalBlockerCount?: number;
};

export type TaskNode = Node<TaskNodeData, 'task'>;

export type TaskEdgeData = {
  kind: 'parent' | 'dependency';
  running?: boolean;
  dimmed?: boolean;
};

export type TaskEdge = Edge<TaskEdgeData>;

export function isActionableStatus(status: TaskStatus): boolean {
  return status === 'ready' || status === 'needs-me';
}

const PIPELINE_STAGE_ORDER: Record<string, number> = {
  plan: 0,
  design: 1,
  implement: 2,
  qa: 3,
  review: 4,
  release: 5,
};

export function isPipelineStage(task: Pick<Task, 'id' | 'parentId'>): boolean {
  return Boolean(task.parentId && task.id.startsWith(`${task.parentId}.`));
}

function getPipelineStageOrder(stage: Pick<Task, 'id' | 'parentId'>): number {
  if (!stage.parentId) return 999;
  const suffix = stage.id.slice(stage.parentId.length + 1);
  return PIPELINE_STAGE_ORDER[suffix] ?? 100;
}

export function sortPipelineStages<T extends Pick<Task, 'id' | 'parentId'>>(stages: T[]): T[] {
  return [...stages].sort((a, b) => {
    const diff = getPipelineStageOrder(a) - getPipelineStageOrder(b);
    if (diff !== 0) return diff;
    return a.id.localeCompare(b.id);
  });
}

export function groupPipelineStages<T extends Pick<Task, 'id' | 'parentId' | 'dependsOn'>>(
  stages: T[],
): T[][] {
  const ordered = sortPipelineStages(stages);
  const groups: T[][] = [];
  for (const stage of ordered) {
    const prevGroup = groups[groups.length - 1];
    if (
      prevGroup &&
      stage.dependsOn.length > 0 &&
      prevGroup[0].dependsOn.length === stage.dependsOn.length &&
      prevGroup[0].dependsOn.every((dep, idx) => dep === stage.dependsOn[idx]) &&
      !stage.dependsOn.includes(prevGroup[0].id)
    ) {
      prevGroup.push(stage);
    } else {
      groups.push([stage]);
    }
  }
  return groups;
}

function hasValidParent(task: Task, byId: Map<string, Task>): boolean {
  return Boolean(task.parentId && task.parentId !== task.id && byId.has(task.parentId));
}

function resolveRootId(task: Task, byId: Map<string, Task>): string {
  let current = task;
  const visited = new Set<string>([current.id]);
  while (
    current.parentId &&
    current.parentId !== current.id &&
    byId.has(current.parentId) &&
    !visited.has(current.parentId)
  ) {
    visited.add(current.parentId);
    current = byId.get(current.parentId)!;
  }
  return current.id;
}

function resolveKind(task: Task, childrenCount: number, isRoot: boolean): TaskKind {
  if (task.kind) return task.kind;
  if (isRoot && childrenCount > 0) return 'head';
  if (task.status === 'waiting' && childrenCount === 0) return 'waiting';
  return 'thread';
}

function resolveStatusLabel(
  task: Task,
  childrenCount: number,
  doneChildrenCount: number,
  byId: Map<string, Task>,
): string {
  switch (task.status) {
    case 'needs-me':
      return 'Needs you';
    case 'ready':
      return 'Ready';
    case 'in-progress':
      return 'Running';
    case 'done':
      return 'Done';
    case 'rejected':
      return 'Rejected';
    case 'waiting': {
      if (childrenCount > 0) {
        if (doneChildrenCount < childrenCount) {
          return `Waiting ${doneChildrenCount}/${childrenCount}`;
        }
        const unfinishedDeps = task.dependsOn
          .filter((id) => id !== task.id)
          .map((id) => byId.get(id))
          .filter((dep): dep is Task => Boolean(dep) && dep!.status !== 'done');
        return unfinishedDeps.length > 0 ? 'Waiting on dep' : 'Ready to close';
      }
      const unfinishedDeps = task.dependsOn
        .filter((id) => id !== task.id)
        .map((id) => byId.get(id))
        .filter((dep): dep is Task => Boolean(dep) && dep!.status !== 'done');
      if (unfinishedDeps.length > 0) {
        const hasSiblingDep =
          Boolean(task.parentId) &&
          unfinishedDeps.some((dep) => dep.parentId === task.parentId);
        return hasSiblingDep ? 'Waiting on sibling' : 'Waiting on dep';
      }
      return 'Waiting';
    }
  }
}

export function enrichTasksWithMetrics(tasks: Task[]): TaskWithMetrics[] {
  const unblocksMap = computeUnblocksMap(tasks);
  const byId = new Map(tasks.map((t) => [t.id, t]));
  const childrenByParent = new Map<string, Task[]>();

  for (const task of tasks) {
    if (hasValidParent(task, byId)) {
      const list = childrenByParent.get(task.parentId!) ?? [];
      list.push(task);
      childrenByParent.set(task.parentId!, list);
    }
  }

  return tasks.map((task) => {
    const unblocks = [...(unblocksMap.get(task.id) ?? [])];
    const children = childrenByParent.get(task.id) ?? [];
    const childrenCount = children.length;
    const doneChildrenCount = children.filter((c) => c.status === 'done').length;
    const isRoot = !hasValidParent(task, byId);
    const pipelineStages = sortPipelineStages(children.filter((c) => isPipelineStage(c)));

    return {
      ...task,
      resolvedKind: resolveKind(task, childrenCount, isRoot),
      unblocksCount: unblocks.length,
      unblocksIds: unblocks,
      childrenCount,
      doneChildrenCount,
      statusLabel: resolveStatusLabel(task, childrenCount, doneChildrenCount, byId),
      rootId: resolveRootId(task, byId),
      isPipelineStage: isPipelineStage(task),
      pipelineStages: pipelineStages.length > 0 ? pipelineStages : undefined,
    };
  });
}

export function getNextUpTasks(tasks: TaskWithMetrics[]): TaskWithMetrics[] {
  return tasks
    .filter((task) => isActionableStatus(task.status) && !task.offQueue)
    .sort((a, b) => {
      if (b.unblocksCount !== a.unblocksCount) {
        return b.unblocksCount - a.unblocksCount;
      }
      if (a.status !== b.status) {
        return a.status === 'needs-me' ? -1 : 1;
      }
      return a.title.localeCompare(b.title);
    });
}

export function getActiveTasks(tasks: TaskWithMetrics[]): TaskWithMetrics[] {
  const activeParentIds = new Set<string>();
  for (const task of tasks) {
    if (task.status === 'in-progress' && !task.isPipelineStage) {
      activeParentIds.add(task.id);
    }
    if (task.status === 'in-progress' && task.isPipelineStage && task.parentId) {
      activeParentIds.add(task.parentId);
    }
  }

  return tasks
    .filter((task) => {
      if (task.isPipelineStage && task.parentId && activeParentIds.has(task.parentId)) {
        return false;
      }
      if (task.status === 'in-progress') return true;
      return Boolean(task.pipelineStages?.some((s) => s.status === 'in-progress'));
    })
    .sort((a, b) => {
      if (b.unblocksCount !== a.unblocksCount) {
        return b.unblocksCount - a.unblocksCount;
      }
      return a.title.localeCompare(b.title);
    });
}

function isContainerHead(task: TaskWithMetrics): boolean {
  return task.resolvedKind === 'head' && Boolean(task.offQueue) && task.childrenCount > 0;
}

function summarizeScope(id: string, title: string, items: TaskWithMetrics[]): GraphScope {
  const workItems = items.filter(
    (t) => !isContainerHead(t) && !t.isPipelineStage && t.status !== 'rejected',
  );
  const counted = workItems.length > 0 ? workItems : items.filter((t) => t.status !== 'rejected');

  let doneCount = 0;
  let needsMeCount = 0;
  let readyCount = 0;
  let inProgressCount = 0;
  let waitingCount = 0;

  for (const t of counted) {
    if (t.status === 'done') doneCount++;
    else if (t.status === 'needs-me') needsMeCount++;
    else if (t.status === 'ready') readyCount++;
    else if (t.status === 'in-progress') inProgressCount++;
    else if (t.status === 'waiting') waitingCount++;
  }

  return {
    id,
    title,
    nodeCount: items.length,
    totalCount: counted.length,
    doneCount,
    needsMeCount,
    readyCount,
    inProgressCount,
    waitingCount,
  };
}

export function getGraphScopes(tasks: TaskWithMetrics[]): GraphScope[] {
  const byId = new Map(tasks.map((t) => [t.id, t]));
  const scopes: GraphScope[] = [summarizeScope('all', 'Todos os grafos', tasks)];
  const groupedByRoot = new Map<string, TaskWithMetrics[]>();

  for (const task of tasks) {
    const list = groupedByRoot.get(task.rootId) ?? [];
    list.push(task);
    groupedByRoot.set(task.rootId, list);
  }

  for (const task of tasks) {
    if (hasValidParent(task, byId)) continue;
    const members = groupedByRoot.get(task.id) ?? [];
    if (task.resolvedKind === 'head' || members.length > 1) {
      scopes.push(summarizeScope(task.id, task.title, members));
    }
  }

  return scopes;
}

export function filterTasksByScope(
  tasks: TaskWithMetrics[],
  scopeId: string,
): TaskWithMetrics[] {
  if (!scopeId || scopeId === 'all') {
    return tasks;
  }
  return tasks.filter((t) => t.rootId === scopeId);
}

export function filterRunningGraphTasks(tasks: TaskWithMetrics[]): TaskWithMetrics[] {
  const byId = new Map(tasks.map((t) => [t.id, t]));
  const runningParents = new Set<string>();
  const keepIds = new Set<string>();

  for (const task of tasks) {
    const hasRunningStage = Boolean(task.pipelineStages?.some((s) => s.status === 'in-progress'));
    if (task.status === 'in-progress' || hasRunningStage) {
      keepIds.add(task.id);
      if (!task.isPipelineStage) {
        runningParents.add(task.id);
      } else if (task.parentId) {
        runningParents.add(task.parentId);
        keepIds.add(task.parentId);
      }
    }
  }

  // Include all pipeline child stages of running tasks so full pipeline progress is visible
  for (const task of tasks) {
    if (task.isPipelineStage && task.parentId && runningParents.has(task.parentId)) {
      keepIds.add(task.id);
    }
  }

  // Include ancestor chain (e.g. HEAD project container) for every kept task
  for (const id of [...keepIds]) {
    let cur = byId.get(id);
    const visited = new Set<string>([id]);
    while (cur?.parentId && byId.has(cur.parentId) && !visited.has(cur.parentId)) {
      visited.add(cur.parentId);
      keepIds.add(cur.parentId);
      cur = byId.get(cur.parentId);
    }
  }

  return tasks.filter((t) => keepIds.has(t.id));
}

export function buildGraphLayout(
  tasks: TaskWithMetrics[],
  allTasksById?: Map<string, TaskWithMetrics>,
): {
  nodes: TaskNode[];
  edges: TaskEdge[];
} {
  const byId = new Map(tasks.map((t) => [t.id, t]));
  const globalById = allTasksById ?? byId;
  const dagreGraph = new dagre.graphlib.Graph();
  dagreGraph.setDefaultEdgeLabel(() => ({}));
  dagreGraph.setGraph({
    rankdir: 'TB',
    nodesep: 56,
    ranksep: 88,
    edgesep: 28,
    marginx: 40,
    marginy: 40,
  });

  for (const task of tasks) {
    dagreGraph.setNode(task.id, { width: NODE_WIDTH, height: NODE_HEIGHT });
  }

  const dagrePairs = new Set<string>();
  const edgeIds = new Set<string>();
  const edges: TaskEdge[] = [];

  for (const task of tasks) {
    if (task.parentId && byId.has(task.parentId) && task.parentId !== task.id) {
      const edgeId = `parent:${task.parentId}->${task.id}`;
      if (!edgeIds.has(edgeId)) {
        edgeIds.add(edgeId);
        const pairKey = `${task.parentId}->${task.id}`;
        if (!dagrePairs.has(pairKey)) {
          dagrePairs.add(pairKey);
          dagreGraph.setEdge(task.parentId, task.id, { weight: 2, minlen: 1 });
        }

        const isActionableChild = isActionableStatus(task.status);
        const isRunningChild = task.status === 'in-progress';
        const isDoneChild = task.status === 'done' || task.status === 'rejected';
        const stroke = isActionableChild
          ? '#f97316'
          : isRunningChild
            ? '#38bdf8'
            : isDoneChild
              ? '#262626'
              : '#3d3d3d';

        edges.push({
          id: edgeId,
          source: task.parentId,
          target: task.id,
          type: isRunningChild ? 'running' : 'default',
          zIndex: isRunningChild ? 3 : isActionableChild ? 2 : 0,
          data: { kind: 'parent', running: isRunningChild },
          style: {
            stroke,
            strokeWidth: isActionableChild || isRunningChild ? 2 : isDoneChild ? 1.25 : 1.5,
          },
        });
      }
    }

    for (const depId of task.dependsOn) {
      const depTask = byId.get(depId);
      if (!depTask || depId === task.id) {
        continue;
      }
      const edgeId = `dep:${depId}->${task.id}`;
      if (edgeIds.has(edgeId)) {
        continue;
      }
      edgeIds.add(edgeId);

      const pairKey = `${depId}->${task.id}`;
      if (!dagrePairs.has(pairKey)) {
        dagrePairs.add(pairKey);
        dagreGraph.setEdge(depId, task.id, { weight: 1, minlen: 1 });
      }

      const depActive = depTask.status !== 'done';
      const stroke = depActive ? '#f97316' : '#3d3d3d';

      edges.push({
        id: edgeId,
        source: depId,
        target: task.id,
        type: 'default',
        zIndex: depActive ? 4 : 1,
        data: { kind: 'dependency' },
        style: {
          stroke,
          strokeWidth: depActive ? 1.75 : 1.25,
          strokeDasharray: depActive ? '5 5' : '4 4',
          strokeLinecap: 'round',
          opacity: depActive ? 0.94 : 0.55,
        },
        markerEnd: {
          type: MarkerType.ArrowClosed,
          color: stroke,
          width: depActive ? 11 : 10,
          height: depActive ? 11 : 10,
        },
      });
    }
  }

  dagre.layout(dagreGraph);

  const nodes: TaskNode[] = tasks.map((task) => {
    const pos = dagreGraph.node(task.id);
    const externalBlockerCount = task.dependsOn.filter((depId) => {
      if (depId === task.id || byId.has(depId)) return false;
      const ext = globalById.get(depId);
      return Boolean(ext) && ext!.status !== 'done';
    }).length;

    return {
      id: task.id,
      type: 'task',
      zIndex: 10,
      width: NODE_WIDTH,
      height: NODE_HEIGHT,
      sourcePosition: Position.Bottom,
      targetPosition: Position.Top,
      position: {
        x: Math.round(pos.x - NODE_WIDTH / 2),
        y: Math.round(pos.y - NODE_HEIGHT / 2),
      },
      data: { task, externalBlockerCount },
    };
  });

  return { nodes, edges };
}
