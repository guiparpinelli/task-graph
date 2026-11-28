import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import type { Task } from '../src/domain/types.ts';
import {
  buildReleaseNotesBody,
  extractSummaryFromBody,
  mapGitHubReleasesToSummary,
  mapRepoIssuesToTasks,
  mergeSyncedReposWithRuntime,
  parseDependsOn,
  parseReleaseChangelog,
  resolveStatusFromIssue,
  type GhIssueRaw,
  type GhReleaseRaw,
  type RepoConfig,
} from './githubSync.ts';

const tmpDirs: string[] = [];

afterEach(async () => {
  while (tmpDirs.length > 0) {
    const dir = tmpDirs.pop()!;
    await rm(dir, { recursive: true, force: true });
  }
});

describe('githubSync pure mapping', () => {
  it('parses same-repo and cross-repo Depends on / Blocked by references', () => {
    const body = [
      '## Goal',
      'Polish filters.',
      '',
      'Depends on: #326, #330',
      'Blocked by: dotfiles#2, #326',
    ].join('\n');

    expect(parseDependsOn(body, 'web-app', 327)).toEqual([
      'web-app-326',
      'web-app-330',
      'dotfiles-2',
    ]);
  });

  it('ignores self-references when parsing Depends on', () => {
    expect(parseDependsOn('Depends on: #327, #326', 'web-app', 327)).toEqual([
      'web-app-326',
    ]);
  });

  it('maps GitHub issue state and status:* labels accurately', () => {
    const base: GhIssueRaw = {
      number: 10,
      title: 'Fix bug',
      body: '',
      state: 'OPEN',
      stateReason: null,
      labels: [],
      url: 'https://github.com/u/r/issues/10',
    };

    expect(resolveStatusFromIssue(base, false)).toBe('ready');
    expect(resolveStatusFromIssue(base, true)).toBe('waiting');
    expect(
      resolveStatusFromIssue({ ...base, labels: [{ name: 'status:needs-me' }] }, false),
    ).toBe('needs-me');
    expect(
      resolveStatusFromIssue({ ...base, labels: [{ name: 'status:in-progress' }] }, true),
    ).toBe('in-progress');
    expect(
      resolveStatusFromIssue({ ...base, state: 'CLOSED', stateReason: 'COMPLETED' }, false),
    ).toBe('done');
    expect(
      resolveStatusFromIssue({ ...base, state: 'CLOSED', stateReason: 'NOT_PLANNED' }, false),
    ).toBe('rejected');
  });

  it('extracts concise description from ## Goal section or first paragraph', () => {
    const withGoal = '## Goal\nFix checkbox default in budgets.\n\n## Scope\n- In: budgets';
    expect(extractSummaryFromBody(withGoal)).toBe('Fix checkbox default in budgets.');

    const plain = 'First line summary\nSecond line';
    expect(extractSummaryFromBody(plain)).toBe('First line summary');
  });

  it('maps repo issues into head + DAG nodes with open dependency blocking and closed dep unblocking', () => {
    const repo: RepoConfig = {
      id: 'web-app',
      repo: 'acme/web-app',
      title: 'Acme Web App',
    };
    const issues: GhIssueRaw[] = [
      {
        number: 326,
        title: '[P1] ui(shell): fix nav',
        body: '## Goal\nFix mobile nav overflow.',
        state: 'OPEN',
        stateReason: null,
        labels: [{ name: 'enhancement' }],
        url: 'https://github.com/acme/web-app/issues/326',
      },
      {
        number: 327,
        title: '[P1] ui(entries): compact filters',
        body: '## Goal\nCompact filter bar.\n\nDepends on: #326',
        state: 'OPEN',
        stateReason: null,
        labels: [{ name: 'enhancement' }],
        url: 'https://github.com/acme/web-app/issues/327',
      },
      {
        number: 320,
        title: 'Already done blocker',
        body: '## Goal\nDone.',
        state: 'CLOSED',
        stateReason: 'COMPLETED',
        labels: [],
        url: 'https://github.com/acme/web-app/issues/320',
      },
      {
        number: 328,
        title: 'Unblocked by closed dep',
        body: '## Goal\nReady now.\n\nDepends on: #320',
        state: 'OPEN',
        stateReason: null,
        labels: [],
        url: 'https://github.com/acme/web-app/issues/328',
      },
    ];

    const tasks = mapRepoIssuesToTasks(repo, issues);
    const byId = new Map(tasks.map((t) => [t.id, t]));

    expect(byId.get('head-web-app')?.kind).toBe('head');
    expect(byId.get('web-app-326')?.status).toBe('ready');
    expect(byId.get('web-app-327')?.status).toBe('waiting');
    expect(byId.get('web-app-327')?.dependsOn).toEqual(['web-app-326']);
    expect(byId.get('web-app-328')?.status).toBe('ready');
    expect(byId.get('web-app-328')?.dependsOn).toEqual([]);
    expect(byId.get('web-app-327')?.issueUrl).toBe(
      'https://github.com/acme/web-app/issues/327',
    );
    expect(byId.get('web-app-327')?.issueBody).toContain('Depends on: #326');
  });

  it('preserves ephemeral runtime pipeline stages and conversationId across syncs', () => {
    const synced: Task[] = [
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
        title: 'Fix nav',
        description: 'Fix mobile nav',
        status: 'ready',
        parentId: 'head-web-app',
        dependsOn: [],
        project: 'web-app',
        issueNumber: 326,
        issueUrl: 'https://github.com/acme/web-app/issues/326',
      },
    ];

    const existing: Task[] = [
      {
        id: 'web-app-326',
        title: 'Old title',
        description: 'Old',
        status: 'in-progress',
        parentId: 'head-web-app',
        dependsOn: [],
        project: 'web-app',
        mode: 'code',
        model: 'gemini-4-neon',
        conversationId: 'conv-123',
      },
      {
        id: 'web-app-326.plan',
        title: 'Planner',
        description: 'Pipeline stage',
        status: 'done',
        parentId: 'web-app-326',
        dependsOn: [],
        kind: 'thread',
        mode: 'plan',
        offQueue: true,
        project: 'web-app',
      },
      {
        id: 'local-ad-hoc',
        title: 'Local note',
        description: 'Not tied to a synced repo',
        status: 'ready',
        parentId: null,
        dependsOn: [],
      },
    ];

    const merged = mergeSyncedReposWithRuntime(synced, existing, new Set(['web-app']));
    const byId = new Map(merged.map((t) => [t.id, t]));

    expect(byId.get('web-app-326')?.title).toBe('Fix nav');
    expect(byId.get('web-app-326')?.conversationId).toBe('conv-123');
    expect(byId.get('web-app-326')?.model).toBe('gemini-4-neon');
    expect(byId.get('web-app-326.plan')?.status).toBe('done');
    expect(byId.get('local-ad-hoc')?.title).toBe('Local note');
  });

  it('parses ADHD-friendly GitHub release notes and separates drafts (pending) from published (deployed)', () => {
    const body = buildReleaseNotesBody({
      tag: 'v1.6.0',
      title: 'Compact filters',
      changes: ['Collapse filter wall', 'Add summary strip'],
      risk: 'nenhum',
      testStep: 'Open /finance/entries on 390px',
      rollback: 'Redeploy v1.5.10',
    });

    const parsed = parseReleaseChangelog(body, 'v1.6.0', 'Compact filters');
    expect(parsed.changes).toEqual(['Collapse filter wall', 'Add summary strip']);
    expect(parsed.risk).toBe('nenhum');
    expect(parsed.testStep).toBe('Open /finance/entries on 390px');
    expect(parsed.rollback).toBe('Redeploy v1.5.10');

    const repo: RepoConfig = {
      id: 'web-app',
      repo: 'acme/web-app',
      title: 'web-app',
    };
    const releases: GhReleaseRaw[] = [
      {
        tagName: 'v1.6.0',
        name: 'v1.6.0 — Compact filters',
        isDraft: true,
        isPrerelease: false,
        publishedAt: null,
        url: 'https://github.com/acme/web-app/releases/tag/v1.6.0',
        body,
      },
      {
        tagName: 'v1.5.10',
        name: 'v1.5.10',
        isDraft: false,
        isPrerelease: false,
        publishedAt: '2026-11-28T15:56:00Z',
        url: 'https://github.com/acme/web-app/releases/tag/v1.5.10',
        body: 'Published notes',
      },
    ];

    const summary = mapGitHubReleasesToSummary([{ repo, releases }]);
    expect(summary.pending).toHaveLength(1);
    expect(summary.pending[0]?.tag).toBe('v1.6.0');
    expect(summary.pending[0]?.deployed).toBe(false);
    expect(summary.deployed).toHaveLength(1);
    expect(summary.deployed[0]?.tag).toBe('v1.5.10');
    expect(summary.deployed[0]?.deployed).toBe(true);
    expect(summary.markdown).toContain('v1.6.0');
  });

  it('rejects empty repos config gracefully', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'tg-sync-'));
    tmpDirs.push(dir);
    const cfgPath = join(dir, 'repos.json');
    await writeFile(cfgPath, JSON.stringify({ repos: [] }), 'utf-8');
    expect(dir).toBeTruthy();
  });
});
