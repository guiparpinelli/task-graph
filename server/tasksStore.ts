import { randomUUID } from 'node:crypto';
import { open, readFile, rename, stat, unlink, writeFile } from 'node:fs/promises';
import { resolve } from 'node:path';
import {
  TASK_KINDS,
  TASK_STATUSES,
  type Task,
  type TaskKind,
  type TaskStatus,
  type TasksFile,
} from '../src/domain/types.ts';

export class ValidationError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'ValidationError';
  }
}

export class NotFoundError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'NotFoundError';
  }
}

export class ConflictError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'ConflictError';
  }
}

export interface TaskPatch {
  title?: string;
  description?: string;
  status?: TaskStatus;
  parentId?: string | null;
  dependsOn?: string[];
  notes?: string;
  appendNote?: string;
  kind?: TaskKind | null;
  mode?: string | null;
  model?: string | null;
  offQueue?: boolean;
  conversationId?: string | null;
  project?: string | null;
  ticketPath?: string | null;
  tag?: string | null;
  changelogPath?: string | null;
  deployed?: boolean;
}

export interface CreateTaskInput {
  id: string;
  title: string;
  description?: string;
  status?: TaskStatus;
  parentId?: string | null;
  dependsOn?: string[];
  notes?: string;
  kind?: TaskKind;
  mode?: string;
  model?: string;
  offQueue?: boolean;
  conversationId?: string;
  project?: string;
  ticketPath?: string;
  tag?: string;
  changelogPath?: string;
  deployed?: boolean;
}

const VALID_ID_RE = /^[a-zA-Z0-9][a-zA-Z0-9._-]{0,79}$/;
export const VALID_CONVERSATION_ID_RE = /^[a-zA-Z0-9][a-zA-Z0-9._-]{0,127}$/;
export const VALID_PROJECT_RE = /^[a-zA-Z0-9][a-zA-Z0-9._-]{0,63}$/;
export const VALID_TAG_RE = /^[a-zA-Z0-9](?:[a-zA-Z0-9._-]|\/(?=[a-zA-Z0-9._-])){0,62}$/;
const RESERVED_IDS = new Set(['.', '..', 'all']);

export function isValidBacklogRelPath(value: string, expectedPrefix: 'tickets/' | 'releases/'): boolean {
  if (!value || value.includes('\0') || value.includes('\\') || value.includes('//')) return false;
  if (!value.startsWith(expectedPrefix) || !value.endsWith('.md')) return false;
  if (value.startsWith('/')) return false;
  const segments = value.split('/');
  if (segments.some((seg) => !seg || seg === '.' || seg === '..')) return false;
  return true;
}

export function isValidTag(value: string): boolean {
  return VALID_TAG_RE.test(value) && !value.includes('..') && !value.includes('//');
}
const LOCK_STALE_MS = 10_000;
const LOCK_RETRY_MS = 15;
const LOCK_MAX_WAIT_MS = 5_000;

const inProcessQueues = new Map<string, Promise<unknown>>();

function sleep(ms: number): Promise<void> {
  return new Promise((r) => setTimeout(r, ms));
}

async function acquireFileLock(filePath: string): Promise<() => Promise<void>> {
  const lockPath = `${filePath}.lock`;
  const deadline = Date.now() + LOCK_MAX_WAIT_MS;

  while (true) {
    try {
      const handle = await open(lockPath, 'wx');
      await handle.writeFile(`${process.pid}\n`);
      await handle.close();
      return async () => {
        await unlink(lockPath).catch(() => {});
      };
    } catch (err) {
      const code = (err as NodeJS.ErrnoException)?.code;
      if (code !== 'EEXIST') {
        throw err;
      }
      try {
        const info = await stat(lockPath);
        if (Date.now() - info.mtimeMs > LOCK_STALE_MS) {
          await unlink(lockPath).catch(() => {});
          continue;
        }
      } catch {
        continue;
      }
      if (Date.now() >= deadline) {
        throw new Error('Timed out waiting for tasks.json lock');
      }
      await sleep(LOCK_RETRY_MS);
    }
  }
}

export function withFileLock<T>(filePath: string, fn: () => Promise<T>): Promise<T> {
  const key = resolve(filePath);
  const previous = inProcessQueues.get(key) ?? Promise.resolve();

  const next = previous.then(async () => {
    const release = await acquireFileLock(key);
    try {
      return await fn();
    } finally {
      await release();
    }
  });

  const cleanup = next.then(
    () => {
      if (inProcessQueues.get(key) === cleanup) inProcessQueues.delete(key);
    },
    () => {
      if (inProcessQueues.get(key) === cleanup) inProcessQueues.delete(key);
    },
  );

  inProcessQueues.set(key, cleanup);
  return next;
}

function isValidStatus(value: unknown): value is TaskStatus {
  return typeof value === 'string' && (TASK_STATUSES as readonly string[]).includes(value);
}

function isValidKind(value: unknown): value is TaskKind {
  return typeof value === 'string' && (TASK_KINDS as readonly string[]).includes(value);
}

function assertValidTaskId(rawId: unknown): string {
  if (typeof rawId !== 'string') {
    throw new ValidationError('Invalid task id: must be a string');
  }
  const id = rawId.trim();
  if (!id || RESERVED_IDS.has(id) || !VALID_ID_RE.test(id)) {
    throw new ValidationError(
      `Invalid task id "${id}": use letters, digits, ".", "_", "-" (not "all", ".", "..")`,
    );
  }
  return id;
}

function dedupeDeps(rawDeps: unknown, selfId: string): string[] {
  if (!Array.isArray(rawDeps)) {
    throw new ValidationError('Invalid dependsOn: must be an array of task ids');
  }
  const out: string[] = [];
  const seen = new Set<string>();
  for (const item of rawDeps) {
    if (typeof item !== 'string') {
      throw new ValidationError('Invalid dependsOn entry: must be a string');
    }
    const id = item.trim();
    if (!id) continue;
    if (id === selfId) {
      throw new ValidationError(`Task "${selfId}" cannot depend on itself`);
    }
    if (!seen.has(id)) {
      seen.add(id);
      out.push(id);
    }
  }
  return out;
}

function hasParentCycle(tasks: Task[], startId: string, candidateParentId: string): boolean {
  const byId = new Map(tasks.map((t) => [t.id, t]));
  let cur: string | null | undefined = candidateParentId;
  const visited = new Set<string>([startId]);
  while (cur) {
    if (visited.has(cur)) return true;
    visited.add(cur);
    cur = byId.get(cur)?.parentId;
  }
  return false;
}

function hasDependencyCycle(tasks: Task[], startId: string, candidateDeps: string[]): boolean {
  const byId = new Map(tasks.map((t) => [t.id, t]));
  const stack = [...candidateDeps];
  const visited = new Set<string>();
  while (stack.length > 0) {
    const cur = stack.pop()!;
    if (cur === startId) return true;
    if (visited.has(cur)) continue;
    visited.add(cur);
    const depTask = byId.get(cur);
    if (depTask) {
      for (const next of depTask.dependsOn) {
        if (!visited.has(next)) stack.push(next);
      }
    }
  }
  return false;
}

function normalizeTask(raw: Partial<Task> & { id: string }): Task {
  const id = String(raw.id);
  const status: TaskStatus = isValidStatus(raw.status) ? raw.status : 'waiting';
  const parentId =
    typeof raw.parentId === 'string' && raw.parentId.trim().length > 0 && raw.parentId.trim() !== id
      ? raw.parentId.trim()
      : null;

  const seenDeps = new Set<string>();
  const dependsOn: string[] = [];
  if (Array.isArray(raw.dependsOn)) {
    for (const item of raw.dependsOn) {
      const depId = String(item).trim();
      if (depId && depId !== id && !seenDeps.has(depId)) {
        seenDeps.add(depId);
        dependsOn.push(depId);
      }
    }
  }

  const task: Task = {
    id,
    title: typeof raw.title === 'string' ? raw.title : id,
    description: typeof raw.description === 'string' ? raw.description : '',
    status,
    parentId,
    dependsOn,
    notes: typeof raw.notes === 'string' ? raw.notes : '',
  };

  if (isValidKind(raw.kind)) task.kind = raw.kind;
  if (typeof raw.mode === 'string' && raw.mode.trim().length > 0) task.mode = raw.mode.trim();
  if (typeof raw.model === 'string' && raw.model.trim().length > 0) task.model = raw.model.trim();
  if (typeof raw.offQueue === 'boolean' && raw.offQueue) task.offQueue = true;
  if (
    typeof raw.conversationId === 'string' &&
    VALID_CONVERSATION_ID_RE.test(raw.conversationId.trim())
  ) {
    task.conversationId = raw.conversationId.trim();
  }
  if (typeof raw.project === 'string' && VALID_PROJECT_RE.test(raw.project.trim())) {
    task.project = raw.project.trim();
  }
  if (typeof raw.repo === 'string' && /^[a-zA-Z0-9._-]+\/[a-zA-Z0-9._-]+$/.test(raw.repo.trim())) {
    task.repo = raw.repo.trim();
  }
  if (typeof raw.issueNumber === 'number' && Number.isInteger(raw.issueNumber) && raw.issueNumber > 0) {
    task.issueNumber = raw.issueNumber;
  }
  if (typeof raw.issueUrl === 'string' && /^https?:\/\//.test(raw.issueUrl.trim())) {
    task.issueUrl = raw.issueUrl.trim();
  }
  if (typeof raw.issueBody === 'string') {
    task.issueBody = raw.issueBody;
  }
  if (typeof raw.ticketPath === 'string' && isValidBacklogRelPath(raw.ticketPath.trim(), 'tickets/')) {
    task.ticketPath = raw.ticketPath.trim();
  }
  if (typeof raw.tag === 'string' && isValidTag(raw.tag.trim())) {
    task.tag = raw.tag.trim();
  }
  if (
    typeof raw.changelogPath === 'string' &&
    isValidBacklogRelPath(raw.changelogPath.trim(), 'releases/')
  ) {
    task.changelogPath = raw.changelogPath.trim();
  }
  if (task.tag && typeof raw.deployed === 'boolean') {
    task.deployed = raw.deployed;
  }

  return task;
}

function promoteEligibleDependents(tasks: Task[], candidateIds: Set<string>): string[] {
  const doneIds = new Set(tasks.filter((t) => t.status === 'done').map((t) => t.id));
  const parentsWithUnfinishedChildren = new Set<string>();
  for (const t of tasks) {
    if (t.parentId && t.status !== 'done') {
      parentsWithUnfinishedChildren.add(t.parentId);
    }
  }

  const promotedIds: string[] = [];

  for (const task of tasks) {
    if (!candidateIds.has(task.id)) continue;
    if (task.status !== 'waiting') continue;
    if (parentsWithUnfinishedChildren.has(task.id)) continue;
    if (task.dependsOn.every((depId) => doneIds.has(depId))) {
      task.status = 'ready';
      if (task.kind === 'waiting') {
        task.kind = 'thread';
      }
      promotedIds.push(task.id);
    }
  }

  return promotedIds;
}

export async function readTasksFile(filePath: string): Promise<TasksFile> {
  const content = await readFile(filePath, 'utf-8');
  const parsed: unknown = JSON.parse(content);

  const rawTasks = Array.isArray(parsed)
    ? parsed
    : typeof parsed === 'object' && parsed !== null && Array.isArray((parsed as TasksFile).tasks)
      ? (parsed as TasksFile).tasks
      : [];

  return {
    tasks: rawTasks
      .filter((item): item is Partial<Task> & { id: string } => {
        return typeof item === 'object' && item !== null && typeof (item as Task).id === 'string';
      })
      .map(normalizeTask),
  };
}

export async function writeTasksFile(filePath: string, data: TasksFile): Promise<void> {
  const tempPath = `${filePath}.${process.pid}.${randomUUID()}.tmp`;
  const serialized = `${JSON.stringify(data, null, 2)}\n`;
  try {
    await writeFile(tempPath, serialized, 'utf-8');
    await rename(tempPath, filePath);
  } catch (err) {
    await unlink(tempPath).catch(() => {});
    throw err;
  }
}

export async function createTaskInFile(
  filePath: string,
  input: CreateTaskInput,
): Promise<Task & { tasks?: Task[] }> {
  const id = assertValidTaskId(input.id);

  if (typeof input.title !== 'string' || !input.title.trim()) {
    throw new ValidationError('Task title is required');
  }
  if (input.description !== undefined && typeof input.description !== 'string') {
    throw new ValidationError('Invalid description: must be a string');
  }
  if (input.notes !== undefined && typeof input.notes !== 'string') {
    throw new ValidationError('Invalid notes: must be a string');
  }
  if (input.status !== undefined && !isValidStatus(input.status)) {
    throw new ValidationError(`Invalid status: ${String(input.status)}`);
  }
  if (input.kind !== undefined && !isValidKind(input.kind)) {
    throw new ValidationError(`Invalid kind: ${String(input.kind)}`);
  }
  if (input.parentId !== undefined && input.parentId !== null && typeof input.parentId !== 'string') {
    throw new ValidationError('Invalid parentId: must be a string or null');
  }
  if (input.mode !== undefined && typeof input.mode !== 'string') {
    throw new ValidationError('Invalid mode: must be a string');
  }
  if (input.model !== undefined && typeof input.model !== 'string') {
    throw new ValidationError('Invalid model: must be a string');
  }
  if (input.offQueue !== undefined && typeof input.offQueue !== 'boolean') {
    throw new ValidationError('Invalid offQueue: must be a boolean');
  }
  if (
    input.conversationId !== undefined &&
    (typeof input.conversationId !== 'string' ||
      (input.conversationId.trim().length > 0 &&
        !VALID_CONVERSATION_ID_RE.test(input.conversationId.trim())))
  ) {
    throw new ValidationError('Invalid conversationId format');
  }
  if (
    input.project !== undefined &&
    (typeof input.project !== 'string' ||
      (input.project.trim().length > 0 && !VALID_PROJECT_RE.test(input.project.trim())))
  ) {
    throw new ValidationError('Invalid project name');
  }
  if (
    input.ticketPath !== undefined &&
    (typeof input.ticketPath !== 'string' ||
      (input.ticketPath.trim().length > 0 &&
        !isValidBacklogRelPath(input.ticketPath.trim(), 'tickets/')))
  ) {
    throw new ValidationError('Invalid ticketPath: must be a clean relative path under tickets/*.md');
  }
  if (
    input.tag !== undefined &&
    (typeof input.tag !== 'string' ||
      (input.tag.trim().length > 0 && !isValidTag(input.tag.trim())))
  ) {
    throw new ValidationError('Invalid tag format');
  }
  if (
    input.changelogPath !== undefined &&
    (typeof input.changelogPath !== 'string' ||
      (input.changelogPath.trim().length > 0 &&
        !isValidBacklogRelPath(input.changelogPath.trim(), 'releases/')))
  ) {
    throw new ValidationError(
      'Invalid changelogPath: must be a clean relative path under releases/*.md',
    );
  }
  if (input.deployed !== undefined && typeof input.deployed !== 'boolean') {
    throw new ValidationError('Invalid deployed: must be a boolean');
  }
  if (input.deployed === true && !input.tag?.trim()) {
    throw new ValidationError('Cannot set deployed=true on a task without a tag');
  }

  const parentId =
    typeof input.parentId === 'string' && input.parentId.trim().length > 0
      ? input.parentId.trim()
      : null;
  if (parentId === id) {
    throw new ValidationError(`Task "${id}" cannot be its own parent`);
  }

  const dependsOn = input.dependsOn !== undefined ? dedupeDeps(input.dependsOn, id) : [];

  return withFileLock(filePath, async () => {
    const data = await readTasksFile(filePath);
    if (data.tasks.some((t) => t.id === id)) {
      throw new ConflictError(`Task already exists: ${id}`);
    }
    if (parentId && hasParentCycle(data.tasks, id, parentId)) {
      throw new ValidationError(`Parent cycle detected for "${id}" -> "${parentId}"`);
    }
    if (dependsOn.length > 0 && hasDependencyCycle(data.tasks, id, dependsOn)) {
      throw new ValidationError(`Dependency cycle detected for "${id}"`);
    }

    const created: Task = normalizeTask({
      id,
      title: input.title.trim(),
      description: input.description ?? '',
      status: input.status ?? (dependsOn.length > 0 ? 'waiting' : 'ready'),
      parentId,
      dependsOn,
      notes: input.notes ?? '',
      kind: input.kind,
      mode: input.mode,
      model: input.model,
      offQueue: input.offQueue,
      conversationId: input.conversationId,
      project: input.project,
      ticketPath: input.ticketPath,
      tag: input.tag,
      changelogPath: input.changelogPath,
      deployed: input.deployed,
    });

    data.tasks.push(created);
    await writeTasksFile(filePath, data);
    return created;
  });
}

export async function updateTaskInFile(
  filePath: string,
  taskId: string,
  patch: TaskPatch,
): Promise<Task & { promotedIds?: string[] }> {
  if (patch.title !== undefined && (typeof patch.title !== 'string' || !patch.title.trim())) {
    throw new ValidationError('Task title cannot be empty');
  }
  if (patch.description !== undefined && typeof patch.description !== 'string') {
    throw new ValidationError('Invalid description: must be a string');
  }
  if (patch.notes !== undefined && typeof patch.notes !== 'string') {
    throw new ValidationError('Invalid notes: must be a string');
  }
  if (patch.appendNote !== undefined && typeof patch.appendNote !== 'string') {
    throw new ValidationError('Invalid appendNote: must be a string');
  }
  if (patch.status !== undefined && !isValidStatus(patch.status)) {
    throw new ValidationError(`Invalid status: ${String(patch.status)}`);
  }
  if (patch.kind !== undefined && patch.kind !== null && !isValidKind(patch.kind)) {
    throw new ValidationError(`Invalid kind: ${String(patch.kind)}`);
  }
  if (patch.parentId !== undefined && patch.parentId !== null && typeof patch.parentId !== 'string') {
    throw new ValidationError('Invalid parentId: must be a string or null');
  }
  if (patch.mode !== undefined && patch.mode !== null && typeof patch.mode !== 'string') {
    throw new ValidationError('Invalid mode: must be a string or null');
  }
  if (patch.model !== undefined && patch.model !== null && typeof patch.model !== 'string') {
    throw new ValidationError('Invalid model: must be a string or null');
  }
  if (patch.offQueue !== undefined && typeof patch.offQueue !== 'boolean') {
    throw new ValidationError('Invalid offQueue: must be a boolean');
  }
  if (
    patch.conversationId !== undefined &&
    patch.conversationId !== null &&
    (typeof patch.conversationId !== 'string' ||
      (patch.conversationId.trim().length > 0 &&
        !VALID_CONVERSATION_ID_RE.test(patch.conversationId.trim())))
  ) {
    throw new ValidationError('Invalid conversationId format');
  }
  if (
    patch.project !== undefined &&
    patch.project !== null &&
    (typeof patch.project !== 'string' ||
      (patch.project.trim().length > 0 && !VALID_PROJECT_RE.test(patch.project.trim())))
  ) {
    throw new ValidationError('Invalid project name');
  }
  if (
    patch.ticketPath !== undefined &&
    patch.ticketPath !== null &&
    (typeof patch.ticketPath !== 'string' ||
      (patch.ticketPath.trim().length > 0 &&
        !isValidBacklogRelPath(patch.ticketPath.trim(), 'tickets/')))
  ) {
    throw new ValidationError('Invalid ticketPath: must be a clean relative path under tickets/*.md');
  }
  if (
    patch.tag !== undefined &&
    patch.tag !== null &&
    (typeof patch.tag !== 'string' ||
      (patch.tag.trim().length > 0 && !isValidTag(patch.tag.trim())))
  ) {
    throw new ValidationError('Invalid tag format');
  }
  if (
    patch.changelogPath !== undefined &&
    patch.changelogPath !== null &&
    (typeof patch.changelogPath !== 'string' ||
      (patch.changelogPath.trim().length > 0 &&
        !isValidBacklogRelPath(patch.changelogPath.trim(), 'releases/')))
  ) {
    throw new ValidationError(
      'Invalid changelogPath: must be a clean relative path under releases/*.md',
    );
  }
  if (patch.deployed !== undefined && typeof patch.deployed !== 'boolean') {
    throw new ValidationError('Invalid deployed: must be a boolean');
  }

  const normalizedParentId =
    patch.parentId === undefined
      ? undefined
      : patch.parentId === null || patch.parentId.trim() === ''
        ? null
        : patch.parentId.trim();

  if (normalizedParentId === taskId) {
    throw new ValidationError(`Task "${taskId}" cannot be its own parent`);
  }

  const normalizedDeps =
    patch.dependsOn !== undefined ? dedupeDeps(patch.dependsOn, taskId) : undefined;

  return withFileLock(filePath, async () => {
    const data = await readTasksFile(filePath);
    const index = data.tasks.findIndex((t) => t.id === taskId);

    if (index === -1) {
      throw new NotFoundError(`Task not found: ${taskId}`);
    }

    if (normalizedParentId && hasParentCycle(data.tasks, taskId, normalizedParentId)) {
      throw new ValidationError(`Parent cycle detected for "${taskId}" -> "${normalizedParentId}"`);
    }
    if (normalizedDeps && hasDependencyCycle(data.tasks, taskId, normalizedDeps)) {
      throw new ValidationError(`Dependency cycle detected for "${taskId}"`);
    }

    const current = data.tasks[index];
    let nextNotes = patch.notes !== undefined ? patch.notes : current.notes ?? '';
    if (patch.appendNote && patch.appendNote.trim().length > 0) {
      nextNotes = nextNotes ? `${nextNotes}\n${patch.appendNote.trim()}` : patch.appendNote.trim();
    }

    const nextStatus = patch.status ?? current.status;
    let nextKind = patch.kind !== undefined ? patch.kind ?? undefined : current.kind;
    if (patch.kind === undefined && current.kind === 'waiting' && nextStatus !== 'waiting') {
      nextKind = 'thread';
    }

    const merged: Partial<Task> & { id: string } = {
      ...current,
      ...(patch.title !== undefined ? { title: patch.title.trim() } : {}),
      ...(patch.description !== undefined ? { description: patch.description } : {}),
      status: nextStatus,
      ...(normalizedParentId !== undefined ? { parentId: normalizedParentId } : {}),
      ...(normalizedDeps !== undefined ? { dependsOn: normalizedDeps } : {}),
      kind: nextKind,
      ...(patch.mode !== undefined ? { mode: patch.mode ?? undefined } : {}),
      ...(patch.model !== undefined ? { model: patch.model ?? undefined } : {}),
      ...(patch.offQueue !== undefined ? { offQueue: patch.offQueue } : {}),
      ...(patch.conversationId !== undefined
        ? { conversationId: patch.conversationId ?? undefined }
        : {}),
      ...(patch.project !== undefined ? { project: patch.project ?? undefined } : {}),
      ...(patch.ticketPath !== undefined ? { ticketPath: patch.ticketPath ?? undefined } : {}),
      ...(patch.tag !== undefined ? { tag: patch.tag ?? undefined } : {}),
      ...(patch.changelogPath !== undefined
        ? { changelogPath: patch.changelogPath ?? undefined }
        : {}),
      ...(patch.deployed !== undefined ? { deployed: patch.deployed } : {}),
      notes: nextNotes,
    };

    const effectiveTag = patch.tag !== undefined ? patch.tag ?? undefined : current.tag;
    if (patch.deployed === true && !effectiveTag) {
      throw new ValidationError('Cannot set deployed=true on a task without a tag');
    }

    const updated = normalizeTask(merged);
    data.tasks[index] = updated;

    let promotedIds: string[] = [];
    if (current.status !== 'done' && updated.status === 'done') {
      const candidates = new Set(
        data.tasks
          .filter((t) => t.id !== taskId && t.dependsOn.includes(taskId))
          .map((t) => t.id),
      );
      promotedIds = promoteEligibleDependents(data.tasks, candidates);
    }

    await writeTasksFile(filePath, data);
    return promotedIds.length > 0 ? { ...updated, promotedIds } : updated;
  });
}

export async function deleteTaskInFile(
  filePath: string,
  taskId: string,
): Promise<{ deleted: string; promotedIds: string[] }> {
  return withFileLock(filePath, async () => {
    const data = await readTasksFile(filePath);
    const exists = data.tasks.some((t) => t.id === taskId);
    if (!exists) {
      throw new NotFoundError(`Task not found: ${taskId}`);
    }

    const affectedDependents = new Set(
      data.tasks
        .filter((t) => t.id !== taskId && t.dependsOn.includes(taskId))
        .map((t) => t.id),
    );

    data.tasks = data.tasks
      .filter((t) => t.id !== taskId)
      .map((t) => ({
        ...t,
        parentId: t.parentId === taskId ? null : t.parentId,
        dependsOn: t.dependsOn.filter((depId) => depId !== taskId),
      }));

    const promotedIds = promoteEligibleDependents(data.tasks, affectedDependents);
    await writeTasksFile(filePath, data);
    return { deleted: taskId, promotedIds };
  });
}

export async function clearDoneTasksInFile(
  filePath: string,
  taskIds?: string[],
  options?: { includeStaged?: boolean },
): Promise<{ removedIds: string[]; promotedIds: string[]; tasks: Task[] }> {
  if (taskIds !== undefined && (!Array.isArray(taskIds) || taskIds.some((id) => typeof id !== 'string'))) {
    throw new ValidationError('Invalid taskIds: must be an array of strings');
  }

  return withFileLock(filePath, async () => {
    const data = await readTasksFile(filePath);
    const scopeFilter = taskIds ? new Set(taskIds) : null;
    const includeStaged = Boolean(options?.includeStaged);

    const toRemove = new Set(
      data.tasks
        .filter((t) => {
          if (t.status !== 'done') return false;
          if (scopeFilter && !scopeFilter.has(t.id)) return false;
          // Protect tagged releases awaiting human prod deploy unless explicitly forced.
          if (!includeStaged && t.tag && !t.deployed) return false;
          return true;
        })
        .map((t) => t.id),
    );

    if (toRemove.size === 0) {
      return { removedIds: [], promotedIds: [], tasks: data.tasks };
    }

    const affectedDependents = new Set<string>();
    for (const t of data.tasks) {
      if (toRemove.has(t.id)) continue;
      if (t.dependsOn.some((depId) => toRemove.has(depId))) {
        affectedDependents.add(t.id);
      }
    }

    data.tasks = data.tasks
      .filter((t) => !toRemove.has(t.id))
      .map((t) => ({
        ...t,
        parentId: t.parentId && toRemove.has(t.parentId) ? null : t.parentId,
        dependsOn: t.dependsOn.filter((depId) => !toRemove.has(depId)),
      }));

    const promotedIds = promoteEligibleDependents(data.tasks, affectedDependents);
    await writeTasksFile(filePath, data);
    return {
      removedIds: [...toRemove],
      promotedIds,
      tasks: data.tasks,
    };
  });
}

export async function reconcileAgentRunInFile(
  filePath: string,
  taskId: string,
  update: {
    conversationId?: string;
    appendNote?: string;
    moveInProgressToNeedsMe?: boolean;
  },
): Promise<boolean> {
  return withFileLock(filePath, async () => {
    const data = await readTasksFile(filePath);
    const index = data.tasks.findIndex((t) => t.id === taskId);
    if (index === -1) return false;

    const current = data.tasks[index];
    let changed = false;
    const next: Task = { ...current };

    if (
      update.conversationId &&
      VALID_CONVERSATION_ID_RE.test(update.conversationId) &&
      current.conversationId !== update.conversationId
    ) {
      next.conversationId = update.conversationId;
      changed = true;
    }

    if (update.appendNote && update.appendNote.trim().length > 0) {
      const note = update.appendNote.trim();
      next.notes = current.notes ? `${current.notes}\n${note}` : note;
      changed = true;
    }

    if (update.moveInProgressToNeedsMe && current.status === 'in-progress') {
      next.status = 'needs-me';
      changed = true;
    }

    if (!changed) return false;

    data.tasks[index] = normalizeTask(next);
    await writeTasksFile(filePath, data);
    return true;
  });
}

export async function markTasksDeployedInFile(
  filePath: string,
  taskIds: string[],
  deployed = true,
): Promise<{ updatedIds: string[]; tasks: Task[] }> {
  if (!Array.isArray(taskIds) || taskIds.length === 0) {
    throw new ValidationError('Invalid taskIds: must be a non-empty array of strings');
  }
  const normalizedIds: string[] = [];
  const seen = new Set<string>();
  for (const rawId of taskIds) {
    if (typeof rawId !== 'string' || !rawId.trim()) {
      throw new ValidationError('Invalid taskIds: every entry must be a non-empty string');
    }
    const id = rawId.trim();
    if (!seen.has(id)) {
      seen.add(id);
      normalizedIds.push(id);
    }
  }
  if (typeof deployed !== 'boolean') {
    throw new ValidationError('Invalid deployed: must be a boolean');
  }

  return withFileLock(filePath, async () => {
    const data = await readTasksFile(filePath);
    const indexById = new Map(data.tasks.map((t, idx) => [t.id, idx]));

    const missing = normalizedIds.filter((id) => !indexById.has(id));
    if (missing.length > 0) {
      throw new NotFoundError(`Task(s) not found: ${missing.join(', ')}`);
    }

    for (const id of normalizedIds) {
      const task = data.tasks[indexById.get(id)!];
      if (!task.tag) {
        throw new ValidationError(`Task "${id}" has no release tag`);
      }
    }

    for (const id of normalizedIds) {
      const idx = indexById.get(id)!;
      data.tasks[idx] = normalizeTask({ ...data.tasks[idx], deployed });
    }

    await writeTasksFile(filePath, data);
    return { updatedIds: normalizedIds, tasks: data.tasks };
  });
}

export function promoteEligibleDependentsForStore(tasks: Task[], candidateIds: Set<string>): string[] {
  return promoteEligibleDependents(tasks, candidateIds);
}

export function normalizeTaskForStore(raw: Partial<Task> & { id: string }): Task {
  return normalizeTask(raw);
}

export const PIPELINE_STAGE_KEYS = [
  'plan',
  'design',
  'implement',
  'qa',
  'review',
  'release',
] as const;

export type PipelineStageKey = (typeof PIPELINE_STAGE_KEYS)[number];

const PIPELINE_STAGE_META: Record<PipelineStageKey, { title: string; mode: string }> = {
  plan: { title: 'Planner', mode: 'plan' },
  design: { title: 'UI Design', mode: 'discuss' },
  implement: { title: 'Implementer', mode: 'code' },
  qa: { title: 'Browser QA', mode: 'review' },
  review: { title: 'PR Reviewer', mode: 'review' },
  release: { title: 'Merge & Tag', mode: 'plan' },
};

const VALID_STAGE_SET = new Set<string>(PIPELINE_STAGE_KEYS);

export interface CreatePipelineOptions {
  ui?: boolean;
  stages?: string[];
  model?: string;
}

function resolveParentProject(task: Task, byId: Map<string, Task>): string | undefined {
  let cur: Task | undefined = task;
  const visited = new Set<string>();
  while (cur && !visited.has(cur.id)) {
    if (cur.project) return cur.project;
    visited.add(cur.id);
    cur = cur.parentId ? byId.get(cur.parentId) : undefined;
  }
  return undefined;
}

export async function createPipelineInFile(
  filePath: string,
  parentTaskId: string,
  options?: CreatePipelineOptions,
): Promise<{ stages: Task[]; createdIds: string[]; tasks: Task[] }> {
  const parentId = assertValidTaskId(parentTaskId);

  let requestedStages: PipelineStageKey[];
  if (options?.stages && options.stages.length > 0) {
    const seen = new Set<PipelineStageKey>();
    for (const raw of options.stages) {
      const key = raw.trim().toLowerCase();
      if (!VALID_STAGE_SET.has(key)) {
        throw new ValidationError(
          `Invalid pipeline stage "${raw}" (allowed: ${PIPELINE_STAGE_KEYS.join(', ')})`,
        );
      }
      seen.add(key as PipelineStageKey);
    }
    requestedStages = PIPELINE_STAGE_KEYS.filter((k) => seen.has(k));
  } else {
    requestedStages = options?.ui
      ? ['plan', 'design', 'implement', 'qa', 'review', 'release']
      : ['plan', 'implement', 'review', 'release'];
  }

  return withFileLock(filePath, async () => {
    const data = await readTasksFile(filePath);
    const byId = new Map(data.tasks.map((t) => [t.id, t]));
    const parent = byId.get(parentId);
    if (!parent) {
      throw new NotFoundError(`Task not found: ${parentId}`);
    }

    const inheritedProject = resolveParentProject(parent, byId);
    const stageIdOf = (k: PipelineStageKey) => assertValidTaskId(`${parent.id}.${k}`);
    const has = (k: PipelineStageKey) => requestedStages.includes(k);

    const lastPreVerify: PipelineStageKey | null = has('implement')
      ? 'implement'
      : has('design')
        ? 'design'
        : has('plan')
          ? 'plan'
          : null;

    const depsFor = (stage: PipelineStageKey): string[] => {
      if (stage === 'plan') return [];
      if (stage === 'design') return has('plan') ? [stageIdOf('plan')] : [];
      if (stage === 'implement') {
        if (has('design')) return [stageIdOf('design')];
        if (has('plan')) return [stageIdOf('plan')];
        return [];
      }
      if (stage === 'qa' || stage === 'review') {
        return lastPreVerify ? [stageIdOf(lastPreVerify)] : [];
      }
      // release
      const verifyDeps: string[] = [];
      if (has('qa')) verifyDeps.push(stageIdOf('qa'));
      if (has('review')) verifyDeps.push(stageIdOf('review'));
      if (verifyDeps.length > 0) return verifyDeps;
      return lastPreVerify ? [stageIdOf(lastPreVerify)] : [];
    };

    const createdIds: string[] = [];
    const stages: Task[] = [];

    for (const stage of requestedStages) {
      const id = stageIdOf(stage);
      const existing = byId.get(id);
      if (existing) {
        stages.push(existing);
        continue;
      }

      const dependsOn = depsFor(stage);
      const meta = PIPELINE_STAGE_META[stage];
      const isInitial = dependsOn.length === 0;
      const created = normalizeTask({
        id,
        title: meta.title,
        description: `Pipeline stage (${stage}) for ${parent.id}`,
        status: isInitial ? 'ready' : 'waiting',
        kind: isInitial ? 'thread' : 'waiting',
        mode: meta.mode,
        model: options?.model ?? parent.model,
        project: inheritedProject,
        parentId: parent.id,
        dependsOn,
        offQueue: true,
        notes: '',
      });

      data.tasks.push(created);
      byId.set(created.id, created);
      createdIds.push(created.id);
      stages.push(created);
    }

    if (createdIds.length > 0) {
      await writeTasksFile(filePath, data);
    }

    return { stages, createdIds, tasks: data.tasks };
  });
}
