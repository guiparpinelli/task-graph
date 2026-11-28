import { describe, expect, it } from 'vitest';
import type { HerdrLiveAgent, Task } from './types';
import {
  buildHerdrGraphTasks,
  selectDependencyChainTasks,
  selectLiveExecutionTasks,
} from './liveGraph';

const sampleTasks: Task[] = [
  {
    id: 'head-web-app',
    title: 'web-app',
    description: '',
    status: 'waiting',
    parentId: null,
    dependsOn: [],
    kind: 'head',
    offQueue: true,
    project: 'web-app',
  },
  {
    id: 'web-app-326',
    title: '#326 Shell nav',
    description: '',
    status: 'in-progress',
    parentId: 'head-web-app',
    dependsOn: [],
    project: 'web-app',
  },
  {
    id: 'web-app-326.plan',
    title: 'Planner',
    description: '',
    status: 'done',
    parentId: 'web-app-326',
    dependsOn: [],
    offQueue: true,
    project: 'web-app',
  },
  {
    id: 'web-app-326.implement',
    title: 'Implementer',
    description: '',
    status: 'in-progress',
    parentId: 'web-app-326',
    dependsOn: ['web-app-326.plan'],
    offQueue: true,
    project: 'web-app',
  },
  {
    id: 'web-app-327',
    title: '#327 Compact filters',
    description: '',
    status: 'waiting',
    parentId: 'head-web-app',
    dependsOn: ['web-app-326'],
    project: 'web-app',
  },
  {
    id: 'web-app-328',
    title: '#328 Unlinked flat issue',
    description: '',
    status: 'ready',
    parentId: 'head-web-app',
    dependsOn: [],
    project: 'web-app',
  },
  {
    id: 'web-app-329',
    title: '#329 Stuck on decision',
    description: '',
    status: 'needs-me',
    parentId: 'head-web-app',
    dependsOn: [],
    project: 'web-app',
  },
];

describe('liveGraph selectors', () => {
  it('selectLiveExecutionTasks keeps only in-progress, needs-me, and their pipeline stages (zero idle backlog)', () => {
    const ids = selectLiveExecutionTasks(sampleTasks).map((t) => t.id);
    expect(ids).toEqual([
      'web-app-326',
      'web-app-326.plan',
      'web-app-326.implement',
      'web-app-329',
    ]);
  });

  it('selectDependencyChainTasks keeps ONLY issues with real dependency edges (drops flat unlinked issues)', () => {
    const ids = selectDependencyChainTasks(sampleTasks).map((t) => t.id);
    expect(ids).toEqual(['web-app-326', 'web-app-327']);
  });

  it('buildHerdrGraphTasks builds workspace -> live agent nodes and filters idle when showIdle=false', () => {
    const agents: HerdrLiveAgent[] = [
      {
        paneId: 'w7:p8',
        workspaceId: 'w7',
        workspaceLabel: 'task-graph',
        tabId: 'w7:t8',
        tabLabel: '2',
        agent: 'agy',
        model: 'gemini-4-neon-high',
        status: 'working',
        cwd: '/workspace',
        focused: true,
      },
      {
        paneId: 'w3:pK',
        workspaceId: 'w3',
        workspaceLabel: 'web-app',
        tabId: 'w3:tK',
        tabLabel: 'loop',
        agent: 'agy',
        status: 'idle',
        cwd: '/workspace/web-app',
        focused: false,
      },
    ];

    const activeOnly = buildHerdrGraphTasks(agents, false);
    expect(activeOnly.map((t) => t.id)).toEqual(['herdr-ws:w7', 'herdr:w7:p8']);
    expect(activeOnly[1]?.status).toBe('in-progress');
    expect(activeOnly[1]?.model).toBe('gemini-4-neon-high');

    const withIdle = buildHerdrGraphTasks(agents, true);
    expect(withIdle.map((t) => t.id)).toEqual([
      'herdr-ws:w7',
      'herdr:w7:p8',
      'herdr-ws:w3',
      'herdr:w3:pK',
    ]);
  });
});
