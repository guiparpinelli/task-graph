import { describe, expect, it } from 'vitest';
import type { ActiveWorktree } from '../src/domain/types.ts';
import {
  classifyStaleWorktrees,
  parseActiveIssueRefs,
  parseHerdrReadOutput,
  parseHerdrSnapshot,
  parseLiveSubagentsFromTerminal,
  parseModelFromTerminalFooter,
} from './herdrScanner.ts';

describe('herdrScanner', () => {
  it('parses herdr api snapshot JSON and enriches agents with workspace and tab labels', () => {
    const raw = JSON.stringify({
      id: 'cli:api:snapshot',
      type: 'session_snapshot',
      result: {
        snapshot: {
          workspaces: [
            { workspace_id: 'w3', label: 'web-app', agent_status: 'idle' },
            { workspace_id: 'w7', label: 'task-graph', agent_status: 'working' },
          ],
          tabs: [
            { tab_id: 'w3:tK', workspace_id: 'w3', label: 'loop', number: 19 },
            { tab_id: 'w7:t8', workspace_id: 'w7', label: '2', number: 8 },
          ],
          agents: [
            {
              agent: 'agy',
              agent_status: 'idle',
              cwd: '/workspace/web-app/fix-326',
              foreground_cwd: '/workspace/web-app/fix-326',
              focused: false,
              pane_id: 'w3:pK',
              tab_id: 'w3:tK',
              workspace_id: 'w3',
            },
            {
              agent: 'claude',
              agent_status: 'working',
              cwd: '/workspace/task-graph',
              foreground_cwd: '/workspace/task-graph',
              focused: true,
              pane_id: 'w7:p8',
              tab_id: 'w7:t8',
              workspace_id: 'w7',
            },
          ],
        },
      },
    });

    const agents = parseHerdrSnapshot(raw);
    expect(agents).toEqual([
      {
        paneId: 'w3:pK',
        workspaceId: 'w3',
        workspaceLabel: 'web-app',
        tabId: 'w3:tK',
        tabLabel: 'loop',
        agent: 'agy',
        status: 'idle',
        cwd: '/workspace/web-app/fix-326',
        focused: false,
      },
      {
        paneId: 'w7:p8',
        workspaceId: 'w7',
        workspaceLabel: 'task-graph',
        tabId: 'w7:t8',
        tabLabel: '2',
        agent: 'claude',
        status: 'working',
        cwd: '/workspace/task-graph',
        focused: true,
      },
    ]);
  });

  it('marks worktrees with no live herdr agent cwd inside them as stale', () => {
    const worktrees: ActiveWorktree[] = [
      {
        project: 'web-app',
        repo: 'acme/web-app',
        path: '/workspace/web-app/fix-326',
        branch: 'fix/326',
        head: 'abc12345',
        dirtyCount: 2,
        lastCommit: 'wip',
      },
      {
        project: 'stats-bot',
        repo: 'acme/stats-bot',
        path: '/workspace/stats-bot/feat-typed',
        branch: 'feat/typed',
        head: 'def67890',
        dirtyCount: 0,
        lastCommit: 'old commit',
      },
    ];

    const liveAgents = [
      {
        paneId: 'w3:pK',
        workspaceId: 'w3',
        workspaceLabel: 'web-app',
        tabId: 'w3:tK',
        tabLabel: 'loop',
        agent: 'agy',
        status: 'working' as const,
        cwd: '/workspace/web-app/fix-326/src',
        focused: false,
      },
    ];

    expect(classifyStaleWorktrees(worktrees, liveAgents).map((w) => w.branch)).toEqual([
      'feat/typed',
    ]);
  });

  it('extracts terminal output from JSON or plain text herdr agent read responses', () => {
    expect(
      parseHerdrReadOutput(JSON.stringify({ result: { text: 'Running tests...\nAll green' } })),
    ).toBe('Running tests...\nAll green');
    expect(parseHerdrReadOutput('plain terminal output\nline 2')).toBe(
      'plain terminal output\nline 2',
    );
  });

  it('extracts real LLM model and effort in kebab-case from agy, claude, grok, and codex terminal footers', () => {
    expect(
      parseModelFromTerminalFooter(
        '────────────────────────────────\nesc to cancel                    auto · Gemini 4 Neon · high',
      ),
    ).toBe('gemini-4-neon-high');

    expect(
      parseModelFromTerminalFooter(
        '? for shortcuts        auto · Gemini 4 Neon · medium · 1 subagent(s)',
      ),
    ).toBe('gemini-4-neon-medium');

    expect(
      parseModelFromTerminalFooter('Claude Code   Opus 5.5 · high · 42% context'),
    ).toBe('opus-5-5-high');

    expect(parseModelFromTerminalFooter('grok-4.7 · high   ~/workspace')).toBe('grok-4-7-high');
    expect(parseModelFromTerminalFooter('plain shell prompt $')).toBeUndefined();
  });

  it('extracts active issue numbers and task ids bottom-up from visible terminal output and cwd', () => {
    const screen = [
      '  #326 done: PR #361 merged on main.',
      '  Preparing worktree ui-330-delete-safety for #330 (web-app-330).',
      '  ● Agent(browser-qa: Browser QA for #330) · Gemini 4 Neon · 5s',
      '  ● [23:32:29] cd /workspace/web-app/ui-330-delete-safety && npm test',
      '  ● Agent(pr-reviewer: PR Reviewer for #330) · Gemini 4 Neon · 43s',
    ].join('\n');

    const refs = parseActiveIssueRefs(screen, {
      cwd: '/workspace/web-app',
      tabLabel: 'loop',
      workspaceLabel: 'web-app',
    });

    // Bottom-most active issue (#330) comes first; PR #361 is ignored
    expect(refs.issueNumbers).toEqual([330, 326]);
    expect(refs.taskIds).toEqual(['web-app-330']);

    // Falls back cleanly to worktree cwd slug even if screen scrolled past issue refs
    const cwdOnly = parseActiveIssueRefs('Running vitest...\nAll green', {
      cwd: '/workspace/web-app/fix-412-timeout',
      tabLabel: 'loop',
      workspaceLabel: 'web-app',
    });
    expect(cwdOnly.issueNumbers).toEqual([412]);
  });

  it('extracts live running subagents with model and issue reference from agy terminal strip', () => {
    const screen = [
      '  Implementation done. Dispatched reviewers.',
      '────────────────────────────────────────────────────────────────────────',
      '  ● Agent(browser-qa: Browser QA for #330) · Gemini 4 Neon  Examining navigation state... · 5s',
      '  ● [23:32:29] cd /workspace/web-app/ui-330 && npm run dev running',
      '  ● Agent(pr-reviewer: PR Reviewer for #330) · Gemini 4 Neon  Generating · 43s',
      '  ● Agent(research) · Opus 5.5 · 12s',
      '────────────────────────────────────────────────────────────────────────',
      '? for shortcuts   auto · Gemini 4 Neon · medium · 3 subagent(s)',
    ].join('\n');

    expect(parseLiveSubagentsFromTerminal(screen)).toEqual([
      {
        name: 'browser-qa',
        role: 'Browser QA for #330',
        model: 'gemini-4-neon',
        activity: 'Examining navigation state...',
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
      {
        name: 'research',
        model: 'opus-5-5',
        elapsed: '12s',
      },
    ]);
  });
});
