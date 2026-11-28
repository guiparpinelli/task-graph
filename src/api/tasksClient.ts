import type { ActiveWorktree, HerdrLiveAgent, Task, TasksFile } from '../domain/types';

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
