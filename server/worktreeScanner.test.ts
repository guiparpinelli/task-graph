import { execFile } from 'node:child_process';
import { existsSync } from 'node:fs';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { promisify } from 'node:util';
import { afterEach, describe, expect, it } from 'vitest';
import { parseWorktreePorcelain, removeWorktreeInRepo } from './worktreeScanner.ts';

const execFileAsync = promisify(execFile);
const tmpDirs: string[] = [];

afterEach(async () => {
  while (tmpDirs.length > 0) {
    await rm(tmpDirs.pop()!, { recursive: true, force: true });
  }
});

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

  it('removes a registered clean worktree and its local branch, and rejects unregistered or dirty worktrees without force', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'tg-wt-'));
    tmpDirs.push(dir);
    const repoDir = join(dir, 'repo');
    const cleanWt = join(dir, 'wt-clean');
    const dirtyWt = join(dir, 'wt-dirty');

    await execFileAsync('git', ['init', '-b', 'main', repoDir]);
    await execFileAsync('git', ['-C', repoDir, 'config', 'user.name', 'Test']);
    await execFileAsync('git', ['-C', repoDir, 'config', 'user.email', 'test@example.com']);
    await execFileAsync('git', ['-C', repoDir, 'config', 'commit.gpgsign', 'false']);
    await writeFile(join(repoDir, 'README.md'), 'hello\n', 'utf-8');
    await execFileAsync('git', ['-C', repoDir, 'add', 'README.md']);
    await execFileAsync('git', ['-C', repoDir, 'commit', '-m', 'init']);

    await execFileAsync('git', ['-C', repoDir, 'worktree', 'add', cleanWt, '-b', 'feat/clean']);
    await execFileAsync('git', ['-C', repoDir, 'worktree', 'add', dirtyWt, '-b', 'feat/dirty']);
    await writeFile(join(dirtyWt, 'untracked.txt'), 'wip\n', 'utf-8');

    // Reject unregistered path
    await expect(
      removeWorktreeInRepo({ repoLocalPath: repoDir, worktreePath: join(dir, 'nope') }),
    ).rejects.toThrow(/registered/i);

    // Reject dirty without force
    await expect(
      removeWorktreeInRepo({ repoLocalPath: repoDir, worktreePath: dirtyWt, force: false }),
    ).rejects.toThrow(/uncommitted/i);
    expect(existsSync(dirtyWt)).toBe(true);

    // Remove clean worktree
    const cleanResult = await removeWorktreeInRepo({ repoLocalPath: repoDir, worktreePath: cleanWt });
    expect(cleanResult.branch).toBe('feat/clean');
    expect(existsSync(cleanWt)).toBe(false);

    // Remove dirty worktree with force=true
    const dirtyResult = await removeWorktreeInRepo({
      repoLocalPath: repoDir,
      worktreePath: dirtyWt,
      force: true,
    });
    expect(dirtyResult.branch).toBe('feat/dirty');
    expect(existsSync(dirtyWt)).toBe(false);
  });
});
