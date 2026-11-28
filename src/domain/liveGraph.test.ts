import { describe, expect, it } from 'vitest';
import type { HerdrLiveAgent, Task } from './types';
import {
  buildHerdrGraphTasks,
  composeLiveGraphTasks,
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

  it('composeLiveGraphTasks attaches in-progress/needs-me issues under matching herdr workspace and rolls up status', () => {
    const agents: HerdrLiveAgent[] = [
      {
        paneId: 'w3:pK',
        workspaceId: 'w3',
        workspaceLabel: 'web-app',
        tabId: 'w3:tK',
        tabLabel: '1',
        agent: 'agy',
        status: 'idle',
        cwd: '/workspace/web-app',
        focused: false,
      },
    ];

    const composed = composeLiveGraphTasks(agents, sampleTasks, true);
    const byId = new Map(composed.map((t) => [t.id, t]));

    expect(byId.get('web-app-326')?.parentId).toBe('herdr-ws:w3');
    expect(byId.get('web-app-329')?.parentId).toBe('herdr-ws:w3');
    // Pipeline stages stay attached to their own parent issue
    expect(byId.get('web-app-326.plan')?.parentId).toBe('web-app-326');
    expect(byId.get('web-app-326.implement')?.parentId).toBe('web-app-326');
    // Idle herdr workspace rolls up to needs-me because web-app-329 is needs-me
    expect(byId.get('herdr-ws:w3')?.status).toBe('needs-me');
    // No duplicate head-web-app container when herdr-ws:w3 already represents web-app
    expect(byId.has('head-web-app')).toBe(false);
  });

  it('composeLiveGraphTasks falls back to project head container when no matching herdr workspace is visible', () => {
    const agents: HerdrLiveAgent[] = [
      {
        paneId: 'w3:pK',
        workspaceId: 'w3',
        workspaceLabel: 'web-app',
        tabId: 'w3:tK',
        tabLabel: '1',
        agent: 'agy',
        status: 'idle',
        cwd: '/workspace/web-app',
        focused: false,
      },
    ];

    // showIdleHerdr=false hides the idle herdr workspace; active issues still group under head-web-app
    const composed = composeLiveGraphTasks(agents, sampleTasks, false);
    const byId = new Map(composed.map((t) => [t.id, t]));

    expect(byId.has('herdr-ws:w3')).toBe(false);
    expect(byId.get('head-web-app')?.kind).toBe('head');
    expect(byId.get('head-web-app')?.status).toBe('needs-me');
    expect(byId.get('web-app-326')?.parentId).toBe('head-web-app');
    expect(byId.get('web-app-329')?.parentId).toBe('head-web-app');
    expect(byId.get('web-app-326.implement')?.parentId).toBe('web-app-326');
  });

  it('composeLiveGraphTasks synthesizes a project head when tasks have no head node and herdr is empty', () => {
    const activeOnly: Task[] = [
      {
        id: 'api-svc-12',
        title: '#12 Fix timeout',
        description: '',
        status: 'in-progress',
        parentId: null,
        dependsOn: [],
        project: 'api-svc',
      },
    ];

    const composed = composeLiveGraphTasks([], activeOnly, true);
    const byId = new Map(composed.map((t) => [t.id, t]));

    expect(byId.get('head-api-svc')).toMatchObject({
      kind: 'head',
      title: 'api-svc',
      project: 'api-svc',
      status: 'in-progress',
      parentId: null,
    });
    expect(byId.get('api-svc-12')?.parentId).toBe('head-api-svc');
  });

  it('composeLiveGraphTasks attaches active issues as children of the matching herdr loop pane', () => {
    const agents: HerdrLiveAgent[] = [
      {
        paneId: 'w3:pK',
        workspaceId: 'w3',
        workspaceLabel: 'web-app',
        tabId: 'w3:tK',
        tabLabel: 'loop',
        agent: 'agy',
        status: 'working',
        cwd: '/workspace/web-app',
        focused: false,
        activeIssueNumbers: [326],
        activeTaskIds: ['web-app-326'],
      },
      {
        paneId: 'w3:pM',
        workspaceId: 'w3',
        workspaceLabel: 'web-app',
        tabId: 'w3:tM',
        tabLabel: '2',
        agent: 'agy',
        status: 'working',
        cwd: '/workspace/web-app',
        focused: false,
        activeIssueNumbers: [329],
      },
    ];

    const tasksWithIssueNumbers: Task[] = sampleTasks.map((t) =>
      t.id === 'web-app-326'
        ? { ...t, issueNumber: 326 }
        : t.id === 'web-app-329'
          ? { ...t, issueNumber: 329 }
          : t,
    );

    const composed = composeLiveGraphTasks(agents, tasksWithIssueNumbers, true);
    const byId = new Map(composed.map((t) => [t.id, t]));

    expect(byId.get('web-app-326')?.parentId).toBe('herdr:w3:pK');
    expect(byId.get('web-app-329')?.parentId).toBe('herdr:w3:pM');
    expect(byId.get('web-app-326.implement')?.parentId).toBe('web-app-326');
  });

  it('composeLiveGraphTasks falls back to the single working pane in a workspace when screen scrolled past issue refs', () => {
    const agents: HerdrLiveAgent[] = [
      {
        paneId: 'w3:pK',
        workspaceId: 'w3',
        workspaceLabel: 'web-app',
        tabId: 'w3:tK',
        tabLabel: 'loop',
        agent: 'agy',
        status: 'working',
        cwd: '/workspace/web-app',
        focused: false,
      },
      {
        paneId: 'w3:pM',
        workspaceId: 'w3',
        workspaceLabel: 'web-app',
        tabId: 'w3:tM',
        tabLabel: '2',
        agent: 'agy',
        status: 'idle',
        cwd: '/workspace/web-app',
        focused: false,
      },
    ];

    const composed = composeLiveGraphTasks(agents, sampleTasks, true);
    const byId = new Map(composed.map((t) => [t.id, t]));

    expect(byId.get('web-app-326')?.parentId).toBe('herdr:w3:pK');
    expect(byId.get('web-app-329')?.parentId).toBe('herdr:w3:pK');
  });

  it('composeLiveGraphTasks keeps issue under workspace head when multiple working panes are ambiguous', () => {
    const agents: HerdrLiveAgent[] = [
      {
        paneId: 'w3:pK',
        workspaceId: 'w3',
        workspaceLabel: 'web-app',
        tabId: 'w3:tK',
        tabLabel: 'loop',
        agent: 'agy',
        status: 'working',
        cwd: '/workspace/web-app',
        focused: false,
      },
      {
        paneId: 'w3:pM',
        workspaceId: 'w3',
        workspaceLabel: 'web-app',
        tabId: 'w3:tM',
        tabLabel: '2',
        agent: 'agy',
        status: 'working',
        cwd: '/workspace/web-app',
        focused: false,
      },
    ];

    const composed = composeLiveGraphTasks(agents, sampleTasks, true);
    const byId = new Map(composed.map((t) => [t.id, t]));

    expect(byId.get('web-app-326')?.parentId).toBe('herdr-ws:w3');
  });

  it('composeLiveGraphTasks auto-attaches a referenced ready GitHub issue and live subagents under the active herdr pane (zero CLI writes)', () => {
    const tasksOnlyReady: Task[] = [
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
        id: 'web-app-330',
        title: '#330: Fix safety dialogs',
        description: 'Delete confirm polish',
        status: 'ready',
        parentId: 'head-web-app',
        dependsOn: [],
        project: 'web-app',
        issueNumber: 330,
      },
    ];

    const agents: HerdrLiveAgent[] = [
      {
        paneId: 'w3:pK',
        workspaceId: 'w3',
        workspaceLabel: 'web-app',
        tabId: 'w3:tK',
        tabLabel: 'loop',
        agent: 'agy',
        model: 'gemini-4-neon-medium',
        status: 'working',
        cwd: '/workspace/web-app',
        focused: false,
        activeIssueNumbers: [330],
        activeTaskIds: ['web-app-330'],
        subagents: [
          {
            name: 'browser-qa',
            role: 'Browser QA for #330',
            model: 'gemini-4-neon',
            activity: 'Testing mobile nav',
            elapsed: '5s',
            issueNumber: 330,
          },
          {
            name: 'pr-reviewer',
            role: 'PR Reviewer for #330',
            model: 'gemini-4-neon',
            activity: 'Generating',
            elapsed: '43s',
            issueNumber: 330,
          },
        ],
      },
    ];

    const composed = composeLiveGraphTasks(agents, tasksOnlyReady, true);
    const byId = new Map(composed.map((t) => [t.id, t]));

    // Issue #330 is pulled in automatically even though its synced status was 'ready'
    expect(byId.get('web-app-330')?.parentId).toBe('herdr:w3:pK');
    expect(byId.get('web-app-330')?.status).toBe('in-progress');

    // Live subagents attach as children of #330
    const subNodes = composed.filter((t) => t.id.startsWith('herdr-sub:w3:pK:'));
    expect(subNodes).toHaveLength(2);
    expect(subNodes[0]).toMatchObject({
      parentId: 'web-app-330',
      status: 'in-progress',
      model: 'gemini-4-neon',
      title: 'browser-qa · Browser QA for #330',
    });
    expect(subNodes[1]).toMatchObject({
      parentId: 'web-app-330',
      status: 'in-progress',
      model: 'gemini-4-neon',
      title: 'pr-reviewer · PR Reviewer for #330',
    });
  });
});
