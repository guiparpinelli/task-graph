import { describe, expect, it } from 'vitest';
import { parseWorktreePorcelain } from './worktreeScanner.ts';

describe('worktreeScanner', () => {
  it('parses git worktree list --porcelain and filters out bare and main/master branches', () => {
    const output = [
      'worktree /workspace/web-app/.bare',
      'bare',
      '',
      'worktree /workspace/web-app/main',
      'HEAD 4492d09911111111111111111111111111111111',
      'branch refs/heads/main',
      '',
      'worktree /workspace/web-app/fix-326-shell-nav',
      'HEAD 9999999911111111111111111111111111111111',
      'branch refs/heads/fix/326-shell-nav',
      '',
      'worktree /workspace/web-app/feat-330-safety',
      'HEAD aaaaaaaa11111111111111111111111111111111',
      'branch refs/heads/feat/330-safety',
      '',
    ].join('\n');

    expect(parseWorktreePorcelain(output)).toEqual([
      {
        path: '/workspace/web-app/fix-326-shell-nav',
        head: '9999999911111111111111111111111111111111',
        branch: 'fix/326-shell-nav',
      },
      {
        path: '/workspace/web-app/feat-330-safety',
        head: 'aaaaaaaa11111111111111111111111111111111',
        branch: 'feat/330-safety',
      },
    ]);
  });

  it('handles detached HEAD worktrees without crashing', () => {
    const output = [
      'worktree /tmp/repo/detached-check',
      'HEAD 1234567890abcdef',
      'detached',
      '',
    ].join('\n');

    expect(parseWorktreePorcelain(output)).toEqual([
      {
        path: '/tmp/repo/detached-check',
        head: '1234567890abcdef',
        branch: 'detached',
      },
    ]);
  });
});
