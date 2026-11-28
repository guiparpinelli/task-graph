import type {
  ActiveWorktree,
  AgentRunInfo,
  HerdrLiveAgent,
  ReleaseEntry,
  Task,
  TaskStatus,
  TasksFile,
} from '../domain/types';

export interface AgentRunsResponse {
  agyAvailable: boolean;
  runs: Record<string, AgentRunInfo>;
}

export interface ReleasesSummaryResponse {
  pending: ReleaseEntry[];
  deployed: ReleaseEntry[];
  markdown: string;
}

export async function fetchTasks(signal?: AbortSignal): Promise<Task[]> {
  const response = await fetch('/api/tasks', { signal });
  if (!response.ok) throw new Error(`Failed to load tasks (${response.status})`);
  const data = (await response.json()) as TasksFile;
  return data.tasks;
}

export async function syncGitHub(): Promise<{
  tasks: Task[];
  syncedRepos: string[];
  openIssuesCount: number;
  errors: string[];
}> {
  const response = await fetch('/api/github/sync', { method: 'POST' });
  if (!response.ok) {
    const err = (await response.json().catch(() => ({}))) as { error?: string };
    throw new Error(err.error ?? `Failed to sync GitHub (${response.status})`);
  }
  return (await response.json()) as {
    tasks: Task[];
    syncedRepos: string[];
    openIssuesCount: number;
    errors: string[];
  };
}

export async function fetchWorktrees(
  signal?: AbortSignal,
): Promise<{ worktrees: ActiveWorktree[]; staleWorktrees: ActiveWorktree[] }> {
  const response = await fetch('/api/worktrees', { signal });
  if (!response.ok) throw new Error(`Failed to scan worktrees (${response.status})`);
  return (await response.json()) as {
    worktrees: ActiveWorktree[];
    staleWorktrees: ActiveWorktree[];
  };
}

export async function removeStaleWorktree(payload: {
  project: string;
  path: string;
  force?: boolean;
}): Promise<{
  removed: { path: string; branch: string };
  worktrees: ActiveWorktree[];
  staleWorktrees: ActiveWorktree[];
}> {
  const response = await fetch('/api/worktrees/remove', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(payload),
  });
  if (!response.ok) {
    const err = (await response.json().catch(() => ({}))) as { error?: string };
    throw new Error(err.error ?? `Failed to remove worktree (${response.status})`);
  }
  return (await response.json()) as {
    removed: { path: string; branch: string };
    worktrees: ActiveWorktree[];
    staleWorktrees: ActiveWorktree[];
  };
}

export async function fetchHerdrAgents(
  signal?: AbortSignal,
): Promise<{ available: boolean; agents: HerdrLiveAgent[] }> {
  const response = await fetch('/api/herdr/agents', { signal });
  if (!response.ok) throw new Error(`Failed to fetch herdr agents (${response.status})`);
  return (await response.json()) as { available: boolean; agents: HerdrLiveAgent[] };
}

export async function fetchHerdrAgentOutput(
  paneId: string,
  signal?: AbortSignal,
): Promise<string> {
  const response = await fetch(`/api/herdr/agents/${encodeURIComponent(paneId)}/output`, { signal });
  if (!response.ok) throw new Error(`Failed to read herdr output (${response.status})`);
  const data = (await response.json()) as { output: string };
  return data.output;
}

export async function focusHerdrAgent(paneId: string): Promise<void> {
  const response = await fetch(`/api/herdr/agents/${encodeURIComponent(paneId)}/focus`, {
    method: 'POST',
  });
  if (!response.ok) throw new Error(`Failed to focus herdr pane (${response.status})`);
}

export async function promptHerdrAgent(paneId: string, text: string): Promise<void> {
  const response = await fetch(`/api/herdr/agents/${encodeURIComponent(paneId)}/prompt`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ text }),
  });
  if (!response.ok) {
    const err = (await response.json().catch(() => ({}))) as { error?: string };
    throw new Error(err.error ?? `Failed to prompt herdr pane (${response.status})`);
  }
}

export async function fetchAgentRuns(signal?: AbortSignal): Promise<AgentRunsResponse> {
  const response = await fetch('/api/agent/runs', { signal });
  if (!response.ok) throw new Error(`Failed to fetch agent status (${response.status})`);
  return (await response.json()) as AgentRunsResponse;
}

export async function sendAgentMessage(
  taskId: string,
  payload: { message?: string; startNew?: boolean; model?: string },
): Promise<{ run: AgentRunInfo; task: Task; tasks: Task[] }> {
  const response = await fetch(`/api/tasks/${encodeURIComponent(taskId)}/agent`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(payload),
  });
  if (!response.ok) {
    const err = (await response.json().catch(() => ({}))) as { error?: string };
    throw new Error(err.error ?? `Failed to run agent (${response.status})`);
  }
  return (await response.json()) as { run: AgentRunInfo; task: Task; tasks: Task[] };
}

export async function cancelAgentRun(
  taskId: string,
): Promise<{ taskId: string; cancelled: boolean }> {
  const response = await fetch(`/api/tasks/${encodeURIComponent(taskId)}/agent`, {
    method: 'DELETE',
  });
  if (!response.ok) {
    const err = (await response.json().catch(() => ({}))) as { error?: string };
    throw new Error(err.error ?? `Failed to cancel agent (${response.status})`);
  }
  return (await response.json()) as { taskId: string; cancelled: boolean };
}

export async function patchTaskStatus(
  taskId: string,
  status: TaskStatus,
  appendNote?: string,
): Promise<{ task: Task; tasks: Task[] }> {
  const response = await fetch(`/api/tasks/${encodeURIComponent(taskId)}`, {
    method: 'PATCH',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ status, ...(appendNote ? { appendNote } : {}) }),
  });
  if (!response.ok) {
    const err = (await response.json().catch(() => ({}))) as { error?: string };
    throw new Error(err.error ?? `Failed to update status (${response.status})`);
  }
  return (await response.json()) as { task: Task; tasks: Task[] };
}

export async function fetchReleasesSummary(
  signal?: AbortSignal,
): Promise<ReleasesSummaryResponse> {
  const response = await fetch('/api/releases/summary', { signal });
  if (!response.ok) throw new Error(`Failed to load releases (${response.status})`);
  return (await response.json()) as ReleasesSummaryResponse;
}

export async function publishReleases(taskIds: string[]): Promise<{ updatedIds: string[] }> {
  const response = await fetch('/api/releases/deploy', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ taskIds }),
  });
  if (!response.ok) {
    const err = (await response.json().catch(() => ({}))) as { error?: string };
    throw new Error(err.error ?? `Failed to publish release (${response.status})`);
  }
  return (await response.json()) as { updatedIds: string[] };
}
