import { spawn, type ChildProcess } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { accessSync, constants, statSync } from 'node:fs';
import { homedir } from 'node:os';
import { delimiter, join, resolve } from 'node:path';
import { StringDecoder } from 'node:string_decoder';
import { fileURLToPath } from 'node:url';
import type { AgentRunInfo, Task } from '../src/domain/types.ts';
import {
  ConflictError,
  NotFoundError,
  VALID_CONVERSATION_ID_RE,
  ValidationError,
  readTasksFile,
  reconcileAgentRunInFile,
  updateTaskInFile,
} from './tasksStore.ts';

const DEFAULT_TASK_GRAPH_ROOT = resolve(fileURLToPath(new URL('..', import.meta.url)));
const MAX_PROMPT_BYTES = 64 * 1024;
const MAX_CAPTURE_BYTES = 512 * 1024;
const MAX_REPLY_CHARS = 8 * 1024;
const MAX_ERROR_CHARS = 2 * 1024;
const SIGKILL_ESCALATION_MS = 3_000;
const SAFE_MODEL_RE = /^[a-zA-Z0-9][a-zA-Z0-9._:/-]{0,63}$/;

function isExecutableFile(candidate: string): boolean {
  try {
    if (!statSync(candidate).isFile()) return false;
    accessSync(candidate, constants.X_OK);
    return true;
  } catch {
    return false;
  }
}

export function resolveAgyBinary(): string | null {
  const candidates: string[] = [];
  if (process.env.AGY_BIN) {
    candidates.push(process.env.AGY_BIN);
  }
  const pathEnv = process.env.PATH ?? '';
  for (const dir of pathEnv.split(delimiter)) {
    if (dir) candidates.push(join(dir, 'agy'));
  }
  candidates.push(join(homedir(), '.local', 'bin', 'agy'));
  candidates.push('/usr/local/bin/agy', '/opt/homebrew/bin/agy');

  for (const candidate of candidates) {
    if (isExecutableFile(candidate)) {
      return candidate;
    }
  }
  return null;
}

function shellQuote(value: string): string {
  return `'${value.replace(/'/g, `'\\''`)}'`;
}

export function buildInitialTaskPrompt(
  task: Task,
  context?: { parentTitle?: string; userMessage?: string; taskGraphRoot?: string },
): string {
  const taskGraphRoot = context?.taskGraphRoot ?? DEFAULT_TASK_GRAPH_ROOT;
  const quotedRoot = shellQuote(taskGraphRoot);
  const quotedId = shellQuote(task.id);
  const lines = [
    `Task ID: ${task.id}`,
    `Title: ${task.title}`,
  ];
  if (context?.parentTitle) lines.push(`Parent / Epic: ${context.parentTitle}`);
  if (task.description) lines.push(`Description: ${task.description}`);
  if (task.dependsOn.length > 0) lines.push(`Depends on: ${task.dependsOn.join(', ')}`);
  if (task.notes) lines.push(`Notes:\n${task.notes}`);
  if (context?.userMessage?.trim()) {
    lines.push(`User instruction:\n${context.userMessage.trim()}`);
  }
  lines.push(
    `When done or if you need a decision, update this task via:\n` +
      `- Done: npm --prefix ${quotedRoot} run task -- done ${quotedId} --note "..."\n` +
      `- Needs user: npm --prefix ${quotedRoot} run task -- update ${quotedId} --status needs-me --append-note "..."`,
  );
  return lines.join('\n\n');
}

export function buildAgyArgs(options: {
  prompt: string;
  conversationId?: string;
  model?: string;
}): string[] {
  const args = ['--output-format', 'json'];

  if (options.conversationId !== undefined) {
    if (!VALID_CONVERSATION_ID_RE.test(options.conversationId)) {
      throw new ValidationError('Invalid conversationId');
    }
    args.push('--conversation', options.conversationId);
  }

  if (options.model !== undefined && options.model.trim().length > 0) {
    const trimmed = options.model.trim();
    if (trimmed.toLowerCase() !== 'human') {
      if (!SAFE_MODEL_RE.test(trimmed)) {
        throw new ValidationError(`Invalid model identifier: "${trimmed}"`);
      }
      args.push('--model', trimmed);
    }
  }

  args.push(`--print=${options.prompt}`);
  return args;
}

export interface ParsedAgyOutput {
  conversationId?: string;
  status?: string;
  response: string;
  error?: string;
}

export function parseAgyJsonOutput(stdout: string): ParsedAgyOutput {
  const trimmed = stdout.trim();
  if (!trimmed) {
    return { response: '' };
  }

  const tryParse = (candidate: string): Record<string, unknown> | null => {
    try {
      const parsed: unknown = JSON.parse(candidate);
      return typeof parsed === 'object' && parsed !== null && !Array.isArray(parsed)
        ? (parsed as Record<string, unknown>)
        : null;
    } catch {
      return null;
    }
  };

  let obj = tryParse(trimmed);
  if (!obj) {
    const lines = trimmed.split('\n').reverse();
    for (const line of lines) {
      const candidate = line.trim();
      if (candidate.startsWith('{') && candidate.endsWith('}')) {
        obj = tryParse(candidate);
        if (obj) break;
      }
    }
  }

  if (!obj) {
    return { response: trimmed };
  }

  const rawConv = obj.conversation_id ?? obj.conversationId ?? obj.session_id;
  const conversationId =
    typeof rawConv === 'string' && VALID_CONVERSATION_ID_RE.test(rawConv.trim())
      ? rawConv.trim()
      : undefined;

  const rawReply = obj.response ?? obj.result ?? obj.text ?? obj.message;
  const response = typeof rawReply === 'string' ? rawReply.trim() : '';
  const status = typeof obj.status === 'string' ? obj.status : undefined;
  const error = typeof obj.error === 'string' ? obj.error : undefined;

  return { conversationId, status, response, error };
}

function clipText(text: string, maxChars: number): string {
  const trimmed = text.trim();
  if (trimmed.length <= maxChars) return trimmed;
  return `${trimmed.slice(0, maxChars - 3)}...`;
}

function summarizeReplyForNote(reply: string): string {
  const clean = reply.replace(/\s+/g, ' ').trim();
  if (!clean) return '';
  return `[Agente] ${clipText(clean, 420)}`;
}

function appendBoundedTail(current: string, chunk: string, maxChars: number): string {
  const combined = current + chunk;
  if (combined.length <= maxChars) return combined;
  return combined.slice(combined.length - maxChars);
}

function killProcessTree(child: ChildProcess, signal: NodeJS.Signals): void {
  if (process.platform !== 'win32' && child.pid) {
    try {
      process.kill(-child.pid, signal);
      return;
    } catch {
      // Fallback to direct child kill if not a process group leader.
    }
  }
  try {
    child.kill(signal);
  } catch {
    // Process already exited.
  }
}

interface ActiveChildRecord {
  token: string;
  child: ChildProcess;
  killTimer: ReturnType<typeof setTimeout> | null;
}

export class AgentRunManager {
  private readonly tasksPath: string;
  private readonly workspaceCwd: string;
  private readonly taskGraphRoot: string;
  private readonly onUpdate: () => void;
  private readonly cachedBinaryPath: string | null;
  private readonly runs = new Map<string, AgentRunInfo>();
  private readonly runTokens = new Map<string, string>();
  private readonly children = new Map<string, ActiveChildRecord>();
  private readonly starting = new Set<string>();
  private disposed = false;

  constructor(options: {
    tasksPath: string;
    taskGraphRoot: string;
    workspaceCwd?: string;
    onUpdate?: () => void;
  }) {
    this.tasksPath = options.tasksPath;
    this.taskGraphRoot = options.taskGraphRoot;
    this.workspaceCwd = options.workspaceCwd ?? resolve(options.taskGraphRoot, '..');
    this.onUpdate = options.onUpdate ?? (() => {});
    this.cachedBinaryPath = resolveAgyBinary();
  }

  getStatus(): {
    agyAvailable: boolean;
    runs: Record<string, AgentRunInfo>;
  } {
    const runsObj: Record<string, AgentRunInfo> = {};
    for (const [taskId, info] of this.runs.entries()) {
      runsObj[taskId] = info;
    }
    return {
      agyAvailable: this.cachedBinaryPath !== null,
      runs: runsObj,
    };
  }

  async sendMessage(options: {
    taskId: string;
    message?: string;
    startNew?: boolean;
    model?: string;
  }): Promise<{ run: AgentRunInfo; task: Task; tasks: Task[] }> {
    const binaryPath = this.cachedBinaryPath ?? resolveAgyBinary();
    if (!binaryPath) {
      throw new ValidationError('Antigravity CLI (agy) not found on PATH or ~/.local/bin/agy');
    }

    if (this.starting.has(options.taskId) || this.children.has(options.taskId)) {
      throw new ConflictError(`Agent is already running for task "${options.taskId}"`);
    }

    this.starting.add(options.taskId);
    try {
      const { tasks } = await readTasksFile(this.tasksPath);
      const task = tasks.find((t) => t.id === options.taskId);
      if (!task) {
        throw new NotFoundError(`Task not found: ${options.taskId}`);
      }

      const useExistingConversation = Boolean(task.conversationId && !options.startNew);
      const userMessage = typeof options.message === 'string' ? options.message.trim() : '';

      if (useExistingConversation && !userMessage) {
        throw new ValidationError('Message is required when continuing an existing thread');
      }

      const parentTitle = task.parentId
        ? tasks.find((t) => t.id === task.parentId)?.title
        : undefined;

      const prompt = useExistingConversation
        ? userMessage
        : buildInitialTaskPrompt(task, {
            parentTitle,
            userMessage: userMessage || undefined,
            taskGraphRoot: this.taskGraphRoot,
          });

      if (Buffer.byteLength(prompt, 'utf-8') > MAX_PROMPT_BYTES) {
        throw new ValidationError(`Prompt exceeds maximum allowed size (${MAX_PROMPT_BYTES} bytes)`);
      }

      const args = buildAgyArgs({
        prompt,
        conversationId: useExistingConversation ? task.conversationId : undefined,
        model: options.model,
      });

      const updatedTask = await updateTaskInFile(this.tasksPath, task.id, {
        status: 'in-progress',
        ...(options.startNew ? { conversationId: null } : {}),
      });

      const token = randomUUID();
      const runInfo: AgentRunInfo = {
        taskId: task.id,
        state: 'running',
        conversationId: useExistingConversation ? task.conversationId : undefined,
        startedAt: new Date().toISOString(),
        lastPrompt: clipText(userMessage || `Iniciar tarefa: ${task.title}`, 500),
      };
      this.runs.set(task.id, runInfo);
      this.runTokens.set(task.id, token);

      const child = spawn(binaryPath, args, {
        cwd: this.workspaceCwd,
        shell: false,
        detached: process.platform !== 'win32',
        stdio: ['ignore', 'pipe', 'pipe'],
      });
      const record: ActiveChildRecord = { token, child, killTimer: null };
      this.children.set(task.id, record);
      this.onUpdate();

      const stdoutDecoder = new StringDecoder('utf8');
      const stderrDecoder = new StringDecoder('utf8');
      let stdout = '';
      let stderr = '';
      let settled = false;

      child.stdout?.on('data', (chunk: Buffer) => {
        stdout = appendBoundedTail(stdout, stdoutDecoder.write(chunk), MAX_CAPTURE_BYTES);
      });

      child.stderr?.on('data', (chunk: Buffer) => {
        stderr = appendBoundedTail(stderr, stderrDecoder.write(chunk), MAX_CAPTURE_BYTES);
      });

      const cleanupRecord = () => {
        if (record.killTimer) {
          clearTimeout(record.killTimer);
          record.killTimer = null;
        }
        if (this.children.get(task.id)?.token === token) {
          this.children.delete(task.id);
        }
      };

      child.on('error', (err) => {
        if (settled) return;
        settled = true;
        cleanupRecord();
        if (this.disposed || this.runTokens.get(task.id) !== token) return;

        this.runs.set(task.id, {
          ...runInfo,
          state: 'failed',
          finishedAt: new Date().toISOString(),
          error: clipText(err.message, MAX_ERROR_CHARS),
        });
        void this.reconcile(task.id, token, { moveInProgressToNeedsMe: true });
      });

      child.on('close', (code, signal) => {
        if (settled) return;
        settled = true;
        cleanupRecord();

        stdout = appendBoundedTail(stdout, stdoutDecoder.end(), MAX_CAPTURE_BYTES);
        stderr = appendBoundedTail(stderr, stderrDecoder.end(), MAX_CAPTURE_BYTES);

        if (this.disposed || this.runTokens.get(task.id) !== token) return;

        const currentRun = this.runs.get(task.id);
        if (currentRun?.state === 'cancelled') {
          this.onUpdate();
          return;
        }

        const parsed = parseAgyJsonOutput(stdout);
        const succeeded = code === 0 && !parsed.error && parsed.status !== 'ERROR';
        const resolvedConvId = parsed.conversationId ?? runInfo.conversationId;
        const errMsg =
          parsed.error ||
          stderr.trim() ||
          (signal ? `Interrupted by ${signal}` : code !== 0 ? `agy exited with code ${code}` : undefined);

        this.runs.set(task.id, {
          ...runInfo,
          state: succeeded ? 'succeeded' : 'failed',
          conversationId: resolvedConvId,
          finishedAt: new Date().toISOString(),
          lastReply: parsed.response ? clipText(parsed.response, MAX_REPLY_CHARS) : undefined,
          error: succeeded ? undefined : clipText(errMsg || 'Agent turn failed', MAX_ERROR_CHARS),
        });

        void this.reconcile(task.id, token, {
          conversationId: resolvedConvId,
          appendNote: succeeded ? summarizeReplyForNote(parsed.response) : undefined,
          moveInProgressToNeedsMe: true,
        });
      });

      const refreshed = await readTasksFile(this.tasksPath);
      return { run: runInfo, task: updatedTask, tasks: refreshed.tasks };
    } finally {
      this.starting.delete(options.taskId);
    }
  }

  private async reconcile(
    taskId: string,
    token: string,
    update: {
      conversationId?: string;
      appendNote?: string;
      moveInProgressToNeedsMe?: boolean;
    },
  ): Promise<void> {
    if (this.disposed || this.runTokens.get(taskId) !== token) return;
    try {
      await reconcileAgentRunInFile(this.tasksPath, taskId, update);
    } catch {
      // Ignore file errors if task was concurrently removed.
    } finally {
      if (!this.disposed) {
        this.onUpdate();
      }
    }
  }

  cancelRun(taskId: string): boolean {
    const record = this.children.get(taskId);
    if (!record) return false;

    const existing = this.runs.get(taskId);
    if (existing) {
      this.runs.set(taskId, {
        ...existing,
        state: 'cancelled',
        finishedAt: new Date().toISOString(),
      });
    }

    killProcessTree(record.child, 'SIGTERM');
    record.killTimer = setTimeout(() => {
      if (this.children.get(taskId)?.token === record.token) {
        killProcessTree(record.child, 'SIGKILL');
      }
    }, SIGKILL_ESCALATION_MS);

    void this.reconcile(taskId, record.token, { moveInProgressToNeedsMe: true });
    return true;
  }

  removeTaskState(taskId: string): void {
    const record = this.children.get(taskId);
    if (record) {
      if (record.killTimer) clearTimeout(record.killTimer);
      killProcessTree(record.child, 'SIGTERM');
      this.children.delete(taskId);
    }
    this.runs.delete(taskId);
    this.runTokens.delete(taskId);
  }

  pruneTasks(removedIds: string[]): void {
    for (const id of removedIds) {
      this.removeTaskState(id);
    }
    if (removedIds.length > 0 && !this.disposed) {
      this.onUpdate();
    }
  }

  dispose(): void {
    this.disposed = true;
    for (const record of this.children.values()) {
      if (record.killTimer) clearTimeout(record.killTimer);
      killProcessTree(record.child, 'SIGTERM');
    }
    this.children.clear();
  }
}
