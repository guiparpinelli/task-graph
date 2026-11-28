import { execFile } from 'node:child_process';
import { accessSync, constants, statSync } from 'node:fs';
import { homedir } from 'node:os';
import { delimiter, join, resolve } from 'node:path';
import { promisify } from 'node:util';
import type {
  ActiveWorktree,
  HerdrAgentStatus,
  HerdrLiveAgent,
  HerdrLiveSubagent,
} from '../src/domain/types.ts';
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

const HASH_ISSUE_RE = /(?:\b(?:PR|pull)\s+|(?:^|[^\w/]))#(\d{1,5})\b/gi;
const SLUG_ISSUE_RE =
  /(?:^|[/\s_-])(?:ui|fix|feat|chore|refactor|docs|issue|gh)[/-](\d{1,5})(?:[-/_\s.,):]|$)/gi;

function escapeRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

export function parseActiveIssueRefs(
  output: string,
  context?: { cwd?: string; tabLabel?: string; workspaceLabel?: string },
): { issueNumbers: number[]; taskIds: string[] } {
  const issueNumbers = new Set<number>();
  const taskIds = new Set<string>();
  const wsLabel = context?.workspaceLabel?.trim();
  const taskIdRe = wsLabel ? new RegExp(`\\b(${escapeRegExp(wsLabel)}-(\\d{1,5}))\\b`, 'gi') : null;

  const scanText = (text: string) => {
    if (!text) return;
    if (taskIdRe) {
      taskIdRe.lastIndex = 0;
      let m: RegExpExecArray | null;
      while ((m = taskIdRe.exec(text)) !== null) {
        taskIds.add(m[1].toLowerCase());
        const num = Number(m[2]);
        if (Number.isInteger(num) && num > 0) issueNumbers.add(num);
      }
    }

    HASH_ISSUE_RE.lastIndex = 0;
    let hashMatch: RegExpExecArray | null;
    while ((hashMatch = HASH_ISSUE_RE.exec(text)) !== null) {
      if (/^\s*(?:pr|pull)\b/i.test(hashMatch[0])) continue;
      const num = Number(hashMatch[1]);
      if (Number.isInteger(num) && num > 0) issueNumbers.add(num);
    }

    SLUG_ISSUE_RE.lastIndex = 0;
    let slugMatch: RegExpExecArray | null;
    while ((slugMatch = SLUG_ISSUE_RE.exec(text)) !== null) {
      const num = Number(slugMatch[1]);
      if (Number.isInteger(num) && num > 0) issueNumbers.add(num);
    }
  };

  // Scan bottom-up so the active status strip and recent lines take precedence over older completed issues.
  const lines = output.replace(/\r\n/g, '\n').split('\n');
  for (let i = lines.length - 1; i >= 0; i--) {
    scanText(lines[i]);
  }
  if (context?.tabLabel) scanText(context.tabLabel);
  if (context?.cwd) scanText(context.cwd);

  return {
    issueNumbers: [...issueNumbers],
    taskIds: [...taskIds],
  };
}

const LIVE_SUBAGENT_RE =
  /^[●•◉]\s+Agent\(([^):]+)(?::\s*([^)]+))?\)\s*(?:[·•]\s*(.+))?$/;
const ELAPSED_SUFFIX_RE = /\s+[·•]\s*(\d+[smh](?:\s*\d+[smh])?)\s*$/;

function toKebabModel(raw: string): string {
  return raw
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '');
}

export function parseLiveSubagentsFromTerminal(output: string): HerdrLiveSubagent[] {
  const lines = output
    .replace(/\r\n/g, '\n')
    .split('\n')
    .map((l) => l.trim())
    .filter(Boolean);

  const subagents: HerdrLiveSubagent[] = [];
  for (const line of lines) {
    const match = line.match(LIVE_SUBAGENT_RE);
    if (!match) continue;
    const name = match[1].trim();
    const role = match[2]?.trim() || undefined;
    let rest = match[3]?.trim() ?? '';

    let elapsed: string | undefined;
    const elapsedMatch = rest.match(ELAPSED_SUFFIX_RE);
    if (elapsedMatch) {
      elapsed = elapsedMatch[1].trim();
      rest = rest.slice(0, elapsedMatch.index).trim();
    }

    let model: string | undefined;
    let activity: string | undefined;
    if (rest) {
      const doubleSpaceIdx = rest.indexOf('  ');
      if (doubleSpaceIdx > 0) {
        model = toKebabModel(rest.slice(0, doubleSpaceIdx));
        activity = rest.slice(doubleSpaceIdx).trim() || undefined;
      } else {
        model = toKebabModel(rest);
      }
    }

    const issueMatch = (role ?? '').match(/#(\d{1,5})\b/);
    const issueNumber = issueMatch ? Number(issueMatch[1]) : undefined;

    subagents.push({
      name,
      ...(role ? { role } : {}),
      ...(model ? { model } : {}),
      ...(activity ? { activity } : {}),
      ...(elapsed ? { elapsed } : {}),
      ...(issueNumber ? { issueNumber } : {}),
    });
  }

  return subagents;
}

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
    return toKebabModel(raw);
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
          const { stdout: screenOut } = await execFileAsync(
            bin,
            ['agent', 'read', ag.paneId, '--source', 'visible', '--lines', '30', '--format', 'text'],
            { timeout: 1500, maxBuffer: 256 * 1024 },
          );
          const screenText = parseHerdrReadOutput(screenOut);
          const model = parseModelFromTerminalFooter(screenText);
          const refs = parseActiveIssueRefs(screenText, {
            cwd: ag.cwd,
            tabLabel: ag.tabLabel,
            workspaceLabel: ag.workspaceLabel,
          });
          const subagents = parseLiveSubagentsFromTerminal(screenText);
          return {
            ...ag,
            ...(model ? { model } : {}),
            ...(refs.issueNumbers.length > 0 ? { activeIssueNumbers: refs.issueNumbers } : {}),
            ...(refs.taskIds.length > 0 ? { activeTaskIds: refs.taskIds } : {}),
            ...(subagents.length > 0 ? { subagents } : {}),
          };
        } catch {
          const refs = parseActiveIssueRefs('', {
            cwd: ag.cwd,
            tabLabel: ag.tabLabel,
            workspaceLabel: ag.workspaceLabel,
          });
          return {
            ...ag,
            ...(refs.issueNumbers.length > 0 ? { activeIssueNumbers: refs.issueNumbers } : {}),
            ...(refs.taskIds.length > 0 ? { activeTaskIds: refs.taskIds } : {}),
          };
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
