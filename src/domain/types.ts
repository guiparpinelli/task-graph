export type TaskStatus = 'needs-me' | 'ready' | 'in-progress' | 'waiting' | 'done' | 'rejected';

export const TASK_STATUSES: readonly TaskStatus[] = [
  'needs-me',
  'ready',
  'in-progress',
  'waiting',
  'done',
  'rejected',
] as const;

export type TaskKind = 'head' | 'thread' | 'waiting';

export const TASK_KINDS: readonly TaskKind[] = ['head', 'thread', 'waiting'] as const;

export type ReleaseRisk = 'nenhum' | 'migration' | 'env var' | 'breaking';

export const RELEASE_RISKS: readonly ReleaseRisk[] = [
  'nenhum',
  'migration',
  'env var',
  'breaking',
] as const;

export interface Task {
  id: string;
  title: string;
  description: string;
  status: TaskStatus;
  parentId?: string | null;
  dependsOn: string[];
  notes?: string;
  kind?: TaskKind;
  mode?: string;
  model?: string;
  offQueue?: boolean;
  conversationId?: string;
  project?: string;
  repo?: string;
  issueNumber?: number;
  issueUrl?: string;
  issueBody?: string;
  ticketPath?: string;
  tag?: string;
  changelogPath?: string;
  deployed?: boolean;
}

export interface TasksFile {
  tasks: Task[];
}

export interface TaskWithMetrics extends Task {
  resolvedKind: TaskKind;
  unblocksCount: number;
  unblocksIds: string[];
  childrenCount: number;
  doneChildrenCount: number;
  statusLabel: string;
  rootId: string;
  isPipelineStage?: boolean;
  pipelineStages?: Task[];
}

export interface GraphScope {
  id: string;
  title: string;
  nodeCount: number;
  totalCount: number;
  doneCount: number;
  needsMeCount: number;
  readyCount: number;
  inProgressCount: number;
  waitingCount: number;
}

export type AgentRunState = 'running' | 'succeeded' | 'failed' | 'cancelled';

export interface AgentRunInfo {
  taskId: string;
  state: AgentRunState;
  conversationId?: string;
  startedAt: string;
  finishedAt?: string;
  lastPrompt?: string;
  lastReply?: string;
  error?: string;
}

export interface ParsedChangelog {
  tag: string;
  title: string;
  changes: string[];
  risk: ReleaseRisk;
  testStep: string;
  rollback: string;
  raw: string;
}

export interface ReleaseEntry {
  taskId: string;
  title: string;
  project: string;
  repo?: string;
  tag: string;
  deployed: boolean;
  releaseUrl?: string;
  changelogPath?: string;
  changelog?: ParsedChangelog | null;
}

export interface ActiveWorktree {
  project: string;
  repo: string;
  path: string;
  branch: string;
  head: string;
  dirtyCount: number;
  lastCommit: string;
}

export type HerdrAgentStatus = 'working' | 'blocked' | 'done' | 'idle' | 'unknown';

export interface HerdrLiveAgent {
  paneId: string;
  workspaceId: string;
  workspaceLabel: string;
  tabId: string;
  tabLabel: string;
  agent: string;
  model?: string;
  status: HerdrAgentStatus;
  cwd: string;
  focused: boolean;
  activeIssueNumbers?: number[];
  activeTaskIds?: string[];
}
