import { describe, expect, it } from 'vitest';
import {
  buildGraphLayout,
  computeUnblocksMap,
  enrichTasksWithMetrics,
  filterRunningGraphTasks,
  filterTasksByScope,
  getActiveTasks,
  getGraphScopes,
  getNextUpTasks,
  groupPipelineStages,
  isActionableStatus,
} from './graph';
import type { Task } from './types';

function makeTask(overrides: Partial<Task> & Pick<Task, 'id'>): Task {
  return {
    title: overrides.id,
    description: '',
    status: 'waiting',
    parentId: null,
    dependsOn: [],
    notes: '',
    ...overrides,
  };
}

describe('computeUnblocksMap', () => {
  it('counts direct and indirect transitive dependents without double counting diamonds', () => {
    const tasks: Task[] = [
      makeTask({ id: 'a', status: 'ready' }),
      makeTask({ id: 'b', dependsOn: ['a'] }),
      makeTask({ id: 'c', dependsOn: ['a'] }),
      makeTask({ id: 'd', dependsOn: ['b', 'c'] }),
      makeTask({ id: 'e', dependsOn: ['d'] }),
    ];

    const map = computeUnblocksMap(tasks);

    expect(map.get('a')?.size).toBe(4);
    expect([...(map.get('a') ?? [])].sort()).toEqual(['b', 'c', 'd', 'e']);
    expect(map.get('b')?.size).toBe(2);
    expect(map.get('c')?.size).toBe(2);
    expect(map.get('d')?.size).toBe(1);
    expect(map.get('e')?.size).toBe(0);
  });

  it('handles cycles safely without infinite loops or counting self', () => {
    const tasks: Task[] = [
      makeTask({ id: 'a', dependsOn: ['b'] }),
      makeTask({ id: 'b', dependsOn: ['a'] }),
    ];

    const map = computeUnblocksMap(tasks);

    expect([...(map.get('a') ?? [])]).toEqual(['b']);
    expect([...(map.get('b') ?? [])]).toEqual(['a']);
  });

  it('ignores unknown dependency ids', () => {
    const tasks: Task[] = [makeTask({ id: 'a', dependsOn: ['missing-id'] })];

    const map = computeUnblocksMap(tasks);
    expect(map.get('a')?.size).toBe(0);
    expect(map.has('missing-id')).toBe(false);
  });
});

describe('enrichTasksWithMetrics', () => {
  it('computes Waiting X/Y progress, Waiting on sibling, resolvedKind, and rootId', () => {
    const tasks: Task[] = [
      makeTask({ id: 'head-1', title: 'Epic', status: 'waiting', offQueue: true }),
      makeTask({ id: 't1', parentId: 'head-1', status: 'done' }),
      makeTask({ id: 't2', parentId: 'head-1', status: 'ready' }),
      makeTask({ id: 't3', parentId: 'head-1', status: 'waiting', dependsOn: ['t2'] }),
      makeTask({ id: 't4', parentId: 't2', status: 'in-progress' }),
    ];

    const enriched = enrichTasksWithMetrics(tasks);
    const byId = new Map(enriched.map((t) => [t.id, t]));

    expect(byId.get('head-1')?.resolvedKind).toBe('head');
    expect(byId.get('head-1')?.childrenCount).toBe(3);
    expect(byId.get('head-1')?.doneChildrenCount).toBe(1);
    expect(byId.get('head-1')?.statusLabel).toBe('Waiting 1/3');

    expect(byId.get('t2')?.resolvedKind).toBe('thread');
    expect(byId.get('t2')?.statusLabel).toBe('Ready');

    expect(byId.get('t3')?.resolvedKind).toBe('waiting');
    expect(byId.get('t3')?.statusLabel).toBe('Waiting on sibling');

    expect(byId.get('t4')?.statusLabel).toBe('Running');
    expect(byId.get('t4')?.rootId).toBe('head-1');
  });
});

describe('getNextUpTasks & getActiveTasks', () => {
  it('filters actionable non-offQueue tasks and sorts by unblocksCount descending', () => {
    const tasks: Task[] = [
      makeTask({ id: 'low-ready', title: 'Low', status: 'ready' }),
      makeTask({ id: 'high-ready', title: 'High', status: 'ready' }),
      makeTask({ id: 'mid-needs-me', title: 'Mid', status: 'needs-me' }),
      makeTask({ id: 'off-queue-ready', title: 'OffQ', status: 'ready', offQueue: true }),
      makeTask({ id: 'running-1', title: 'Run', status: 'in-progress' }),
      makeTask({ id: 'wait-1', status: 'waiting', dependsOn: ['high-ready'] }),
      makeTask({ id: 'wait-2', status: 'waiting', dependsOn: ['wait-1', 'mid-needs-me'] }),
      makeTask({ id: 'done-1', status: 'done' }),
    ];

    const enriched = enrichTasksWithMetrics(tasks);
    const nextUp = getNextUpTasks(enriched);
    const active = getActiveTasks(enriched);

    expect(nextUp.map((t) => [t.id, t.unblocksCount])).toEqual([
      ['high-ready', 2],
      ['mid-needs-me', 1],
      ['low-ready', 0],
    ]);
    expect(active.map((t) => t.id)).toEqual(['running-1']);
  });

  it('prefers needs-me over ready when unblocksCount is tied', () => {
    const tasks: Task[] = [
      makeTask({ id: 'r1', title: 'Alpha', status: 'ready' }),
      makeTask({ id: 'n1', title: 'Beta', status: 'needs-me' }),
    ];

    const nextUp = getNextUpTasks(enrichTasksWithMetrics(tasks));
    expect(nextUp.map((t) => t.id)).toEqual(['n1', 'r1']);
  });
});

describe('getGraphScopes & filterTasksByScope', () => {
  it('groups tasks by HEAD roots and keeps standalone count', () => {
    const tasks: Task[] = [
      makeTask({ id: 'epic-a', title: 'Epic A', status: 'waiting' }),
      makeTask({ id: 'a1', parentId: 'epic-a', status: 'ready' }),
      makeTask({ id: 'a2', parentId: 'a1', status: 'done' }),
      makeTask({ id: 'epic-b', title: 'Epic B', status: 'waiting' }),
      makeTask({ id: 'b1', parentId: 'epic-b', status: 'needs-me' }),
      makeTask({ id: 'solo', title: 'Solo task', status: 'ready' }),
    ];

    const enriched = enrichTasksWithMetrics(tasks);
    const scopes = getGraphScopes(enriched);

    expect(scopes.map((s) => [s.id, s.nodeCount])).toEqual([
      ['all', 6],
      ['epic-a', 3],
      ['epic-b', 2],
    ]);

    expect(filterTasksByScope(enriched, 'epic-a').map((t) => t.id)).toEqual([
      'epic-a',
      'a1',
      'a2',
    ]);
    expect(filterTasksByScope(enriched, 'all')).toHaveLength(6);
  });

  it('excludes offQueue HEAD container from work-item progress math', () => {
    const tasks: Task[] = [
      makeTask({ id: 'epic', title: 'Epic', status: 'waiting', kind: 'head', offQueue: true }),
      makeTask({ id: 'c1', parentId: 'epic', status: 'done' }),
      makeTask({ id: 'c2', parentId: 'epic', status: 'done' }),
    ];

    const enriched = enrichTasksWithMetrics(tasks);
    const epicScope = getGraphScopes(enriched).find((s) => s.id === 'epic')!;
    expect(epicScope.nodeCount).toBe(3);
    expect(epicScope.totalCount).toBe(2);
    expect(epicScope.doneCount).toBe(2);
    expect(epicScope.waitingCount).toBe(0);
    expect(enriched.find((t) => t.id === 'epic')?.statusLabel).toBe('Ready to close');
  });
});

describe('isActionableStatus', () => {
  it('returns true only for ready and needs-me', () => {
    expect(isActionableStatus('ready')).toBe(true);
    expect(isActionableStatus('needs-me')).toBe(true);
    expect(isActionableStatus('in-progress')).toBe(false);
    expect(isActionableStatus('waiting')).toBe(false);
    expect(isActionableStatus('done')).toBe(false);
  });
});

describe('buildGraphLayout', () => {
  it('styles parent edges by child state and dependency edges dashed', () => {
    const tasks: Task[] = [
      makeTask({ id: 'epic', status: 'waiting' }),
      makeTask({ id: 't1', status: 'ready', parentId: 'epic' }),
      makeTask({ id: 't2', status: 'waiting', parentId: 'epic', dependsOn: ['t1'] }),
      makeTask({ id: 't3', status: 'in-progress', parentId: 'epic' }),
    ];

    const { nodes, edges } = buildGraphLayout(enrichTasksWithMetrics(tasks));

    expect(nodes).toHaveLength(4);

    const parentEdges = edges.filter((e) => e.data?.kind === 'parent');
    const depEdges = edges.filter((e) => e.data?.kind === 'dependency');

    expect(parentEdges).toHaveLength(3);
    expect(parentEdges.every((e) => !e.style?.strokeDasharray)).toBe(true);

    const readyParentEdge = parentEdges.find((e) => e.target === 't1')!;
    const waitingParentEdge = parentEdges.find((e) => e.target === 't2')!;
    const runningParentEdge = parentEdges.find((e) => e.target === 't3')!;

    expect(readyParentEdge.style?.stroke).toBe('#f97316');
    expect(waitingParentEdge.style?.stroke).not.toBe('#f97316');
    expect(runningParentEdge.type).toBe('running');
    expect(runningParentEdge.data?.running).toBe(true);

    expect(depEdges).toHaveLength(1);
    expect(depEdges[0].source).toBe('t1');
    expect(depEdges[0].target).toBe('t2');
    expect(depEdges[0].style?.strokeDasharray).toBeTruthy();

    const byId = new Map(nodes.map((n) => [n.id, n]));
    expect(byId.get('t1')!.position.y).toBeGreaterThan(byId.get('epic')!.position.y);
    expect(byId.get('t2')!.position.y).toBeGreaterThan(byId.get('t1')!.position.y);
    expect(nodes.every((n) => (n.zIndex ?? 0) > 4)).toBe(true);
  });

  it('deduplicates duplicate dependsOn edges cleanly', () => {
    const tasks: Task[] = [
      makeTask({ id: 'a', status: 'ready' }),
      makeTask({ id: 'b', status: 'waiting', dependsOn: ['a', 'a'] }),
    ];
    const { edges } = buildGraphLayout(enrichTasksWithMetrics(tasks));
    expect(edges).toHaveLength(1);
  });
});

describe('pipeline stages grouping and active view rollup', () => {
  it('groups parallel QA + Review stages and rolls active child stages up to parent in ActiveView', () => {
    const tasks: Task[] = [
      makeTask({ id: 'feat-1', title: 'Feature 1', status: 'in-progress' }),
      makeTask({ id: 'feat-1.plan', title: 'Planner', parentId: 'feat-1', status: 'done', offQueue: true }),
      makeTask({
        id: 'feat-1.implement',
        title: 'Implementer',
        parentId: 'feat-1',
        dependsOn: ['feat-1.plan'],
        status: 'in-progress',
        offQueue: true,
      }),
      makeTask({
        id: 'feat-1.qa',
        title: 'Browser QA',
        parentId: 'feat-1',
        dependsOn: ['feat-1.implement'],
        status: 'waiting',
        offQueue: true,
      }),
      makeTask({
        id: 'feat-1.review',
        title: 'PR Reviewer',
        parentId: 'feat-1',
        dependsOn: ['feat-1.implement'],
        status: 'waiting',
        offQueue: true,
      }),
      makeTask({
        id: 'feat-1.release',
        title: 'Merge & Tag',
        parentId: 'feat-1',
        dependsOn: ['feat-1.qa', 'feat-1.review'],
        status: 'waiting',
        offQueue: true,
      }),
    ];

    const enriched = enrichTasksWithMetrics(tasks);
    const parent = enriched.find((t) => t.id === 'feat-1')!;
    expect(parent.pipelineStages?.map((s) => s.id)).toEqual([
      'feat-1.plan',
      'feat-1.implement',
      'feat-1.qa',
      'feat-1.review',
      'feat-1.release',
    ]);

    const groups = groupPipelineStages(parent.pipelineStages!);
    expect(groups.map((g) => g.map((s) => s.id))).toEqual([
      ['feat-1.plan'],
      ['feat-1.implement'],
      ['feat-1.qa', 'feat-1.review'],
      ['feat-1.release'],
    ]);

    const active = getActiveTasks(enriched);
    expect(active.map((t) => t.id)).toEqual(['feat-1']);
  });

  it('filters Graph to only running tasks, their pipeline stages, and ancestor HEAD', () => {
    const tasks: Task[] = [
      makeTask({ id: 'head-org', title: 'web-app', status: 'waiting', kind: 'head', offQueue: true }),
      makeTask({ id: 'backlog-ready', parentId: 'head-org', status: 'ready' }),
      makeTask({ id: 'backlog-wait', parentId: 'head-org', status: 'waiting', dependsOn: ['backlog-ready'] }),
      makeTask({ id: 'active-1', parentId: 'head-org', status: 'in-progress' }),
      makeTask({ id: 'active-1.plan', parentId: 'active-1', status: 'done', offQueue: true }),
      makeTask({ id: 'active-1.implement', parentId: 'active-1', status: 'in-progress', offQueue: true }),
      makeTask({ id: 'active-1.qa', parentId: 'active-1', status: 'waiting', offQueue: true }),
      makeTask({ id: 'done-1', parentId: 'head-org', status: 'done' }),
    ];

    const enriched = enrichTasksWithMetrics(tasks);
    const runningGraph = filterRunningGraphTasks(enriched);
    expect(runningGraph.map((t) => t.id)).toEqual([
      'head-org',
      'active-1',
      'active-1.plan',
      'active-1.implement',
      'active-1.qa',
    ]);
  });

  it('handles rejected status as terminal non-actionable and excluded from Next/Active/Running graph', () => {
    const tasks: Task[] = [
      makeTask({ id: 'rej-1', title: 'Won’t fix', status: 'rejected' }),
      makeTask({ id: 'r-1', title: 'Ready task', status: 'ready' }),
    ];

    const enriched = enrichTasksWithMetrics(tasks);
    expect(enriched.find((t) => t.id === 'rej-1')?.statusLabel).toBe('Rejected');
    expect(getNextUpTasks(enriched).map((t) => t.id)).toEqual(['r-1']);
    expect(getActiveTasks(enriched)).toEqual([]);
    expect(filterRunningGraphTasks(enriched)).toEqual([]);
  });
});
