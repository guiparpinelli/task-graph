import { describe, expect, it } from 'vitest';
import type { ActiveWorktree } from '../src/domain/types.ts';
import {
  classifyStaleWorktrees,
  parseHerdrReadOutput,
  parseHerdrSnapshot,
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
});
