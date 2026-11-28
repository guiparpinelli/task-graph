import { execFile } from 'node:child_process';
import { accessSync, constants, statSync } from 'node:fs';
import { homedir } from 'node:os';
import { delimiter, join, resolve } from 'node:path';
import { promisify } from 'node:util';
import type { ActiveWorktree, HerdrAgentStatus, HerdrLiveAgent } from '../src/domain/types.ts';
import { ValidationError } from './tasksStore.ts';

const execFileAsync = promisify(execFile);
const VALID_PANE_ID_RE = /^[a-zA-Z0-9:_-]{1,64}$/;
const VALID_STATUSES = new Set<HerdrAgentStatus>(['working', 'blocked', 'done', 'idle', 'unknown']);

function isExecutableFile(candidate: string): boolean {
  try {
    if (!statSync(candidate).isFile()) return false;
    accessSync(candidate, constants.X_OK);
    return true;
  } catch {
    return false;
  }
}

export function resolveHerdrBinary(): string | null {
  const candidates: string[] = [];
  if (process.env.HERDR_BIN) candidates.push(process.env.HERDR_BIN);
  for (const dir of (process.env.PATH ?? '').split(delimiter)) {
    if (dir) candidates.push(join(dir, 'herdr'));
  }
  candidates.push(join(homedir(), '.local', 'bin', 'herdr'), '/opt/homebrew/bin/herdr', '/usr/local/bin/herdr');

  for (const candidate of candidates) {
    if (isExecutableFile(candidate)) return candidate;
  }
  return null;
}

function assertValidPaneId(paneId: string): string {
  const trimmed = paneId.trim();
  if (!VALID_PANE_ID_RE.test(trimmed)) {
    throw new ValidationError(`Invalid herdr pane id "${paneId}"`);
  }
  return trimmed;
}

function normalizeStatus(raw: unknown): HerdrAgentStatus {
  const s = typeof raw === 'string' ? raw.toLowerCase() : 'unknown';
  return VALID_STATUSES.has(s as HerdrAgentStatus) ? (s as HerdrAgentStatus) : 'unknown';
}

export function parseHerdrSnapshot(rawJson: string): HerdrLiveAgent[] {
  let parsed: unknown;
  try {
    parsed = JSON.parse(rawJson);
  } catch {
    return [];
  }

  const root = parsed as {
    result?: {
      snapshot?: {
        agents?: Array<Record<string, unknown>>;
        workspaces?: Array<Record<string, unknown>>;
        tabs?: Array<Record<string, unknown>>;
      };
    };
  };
  const snap = root?.result?.snapshot;
  if (!snap || !Array.isArray(snap.agents)) return [];

  const wsLabelById = new Map<string, string>();
  for (const ws of snap.workspaces ?? []) {
    if (typeof ws.workspace_id === 'string') {
      wsLabelById.set(ws.workspace_id, typeof ws.label === 'string' && ws.label ? ws.label : ws.workspace_id);
    }
  }

  const tabLabelById = new Map<string, string>();
  for (const tab of snap.tabs ?? []) {
    if (typeof tab.tab_id === 'string') {
      tabLabelById.set(tab.tab_id, typeof tab.label === 'string' && tab.label ? tab.label : tab.tab_id);
    }
  }

  const agents: HerdrLiveAgent[] = [];
  for (const raw of snap.agents) {
    const paneId = typeof raw.pane_id === 'string' ? raw.pane_id : '';
    const workspaceId = typeof raw.workspace_id === 'string' ? raw.workspace_id : '';
    const tabId = typeof raw.tab_id === 'string' ? raw.tab_id : '';
    if (!paneId) continue;

    const cwd =
      (typeof raw.foreground_cwd === 'string' && raw.foreground_cwd) ||
      (typeof raw.cwd === 'string' && raw.cwd) ||
      '';

    agents.push({
      paneId,
      workspaceId,
      workspaceLabel: wsLabelById.get(workspaceId) ?? (workspaceId || 'herdr'),
      tabId,
      tabLabel: tabLabelById.get(tabId) ?? tabId,
      agent: typeof raw.agent === 'string' && raw.agent ? raw.agent : 'agent',
      status: normalizeStatus(raw.agent_status),
      cwd,
      focused: Boolean(raw.focused),
    });
  }

  return agents;
}

export function classifyStaleWorktrees(
  worktrees: ActiveWorktree[],
  liveAgents: HerdrLiveAgent[],
): ActiveWorktree[] {
  const normalizedCwds = liveAgents.map((a) => resolve(a.cwd)).filter(Boolean);
  return worktrees.filter((wt) => {
    const wtRoot = resolve(wt.path);
    const hasAgentInside = normalizedCwds.some(
      (cwd) => cwd === wtRoot || cwd.startsWith(`${wtRoot}/`),
    );
    return !hasAgentInside;
  });
}

export function parseHerdrReadOutput(raw: string): string {
  const trimmed = raw.trim();
  if (!trimmed) return '';
  try {
    const parsed = JSON.parse(trimmed) as {
      result?: { text?: string; output?: string; content?: string };
      text?: string;
    };
    const text = parsed?.result?.text ?? parsed?.result?.output ?? parsed?.result?.content ?? parsed?.text;
    if (typeof text === 'string') return text;
  } catch {
    // Plain text fallback.
  }
  return trimmed;
}

const MODEL_FOOTER_RE =
  /\b((?:Claude[\s-](?:Opus|Sonnet|Fable|Haiku|\d)(?:[\s-][A-Za-z0-9.]+){0,2})|(?:(?:Gemini|Grok|GPT|Opus|Sonnet|Fable|Haiku|o[134])(?:[\s-][A-Za-z0-9.]+){0,3}))(?:\s*[·•]\s*(low|medium|high|xhigh|max))?/i;

export function parseModelFromTerminalFooter(output: string): string | undefined {
  const lines = output
    .replace(/\r\n/g, '\n')
    .split('\n')
    .map((l) => l.trim())
    .filter(Boolean);

  // Scan bottom-up so the CLI status bar wins over transcript text.
  for (let i = lines.length - 1; i >= Math.max(0, lines.length - 6); i--) {
    const line = lines[i];
    if (/^[─━═-]+$/.test(line)) continue;
    const match = line.match(MODEL_FOOTER_RE);
    if (!match) continue;
    const modelName = match[1].trim();
    const effort = match[2]?.trim().toLowerCase();
    const raw = effort ? `${modelName}-${effort}` : modelName;
    return raw
      .toLowerCase()
      .replace(/[^a-z0-9]+/g, '-')
      .replace(/^-+|-+$/g, '');
  }
  return undefined;
}

export async function fetchHerdrLiveAgents(): Promise<{
  available: boolean;
  agents: HerdrLiveAgent[];
}> {
  const bin = resolveHerdrBinary();
  if (!bin) return { available: false, agents: [] };
  try {
    const { stdout } = await execFileAsync(bin, ['api', 'snapshot'], {
      timeout: 4000,
      maxBuffer: 4 * 1024 * 1024,
    });
    const parsed = parseHerdrSnapshot(stdout);
    const enriched = await Promise.all(
      parsed.map(async (ag) => {
        try {
          const { stdout: footerOut } = await execFileAsync(
            bin,
            ['agent', 'read', ag.paneId, '--source', 'visible', '--lines', '6', '--format', 'text'],
            { timeout: 1500, maxBuffer: 256 * 1024 },
          );
          const model = parseModelFromTerminalFooter(parseHerdrReadOutput(footerOut));
          return model ? { ...ag, model } : ag;
        } catch {
          return ag;
        }
      }),
    );
    return { available: true, agents: enriched };
  } catch {
    return { available: false, agents: [] };
  }
}

export async function readHerdrAgentOutput(paneId: string, lines = 60): Promise<string> {
  const bin = resolveHerdrBinary();
  if (!bin) throw new Error('herdr binary not found');
  const safePane = assertValidPaneId(paneId);
  const safeLines = Math.max(10, Math.min(200, Math.floor(lines)));
  const { stdout } = await execFileAsync(
    bin,
    ['agent', 'read', safePane, '--lines', String(safeLines), '--format', 'text'],
    { timeout: 5000, maxBuffer: 2 * 1024 * 1024 },
  );
  return parseHerdrReadOutput(stdout);
}

export async function focusHerdrAgent(paneId: string): Promise<void> {
  const bin = resolveHerdrBinary();
  if (!bin) throw new Error('herdr binary not found');
  const safePane = assertValidPaneId(paneId);
  await execFileAsync(bin, ['agent', 'focus', safePane], { timeout: 4000 });
}

export async function promptHerdrAgent(paneId: string, text: string): Promise<void> {
  const bin = resolveHerdrBinary();
  if (!bin) throw new Error('herdr binary not found');
  const safePane = assertValidPaneId(paneId);
  const clean = text.trim();
  if (!clean) throw new ValidationError('Prompt text cannot be empty');
  await execFileAsync(bin, ['agent', 'prompt', safePane, clean], { timeout: 6000 });
}
