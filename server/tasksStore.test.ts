import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import {
  clearDoneTasksInFile,
  createPipelineInFile,
  createTaskInFile,
  deleteTaskInFile,
  readTasksFile,
  reconcileAgentRunInFile,
  updateTaskInFile,
} from './tasksStore';

describe('tasksStore', () => {
  let tempDir: string;
  let filePath: string;

  beforeEach(async () => {
    tempDir = await mkdtemp(join(tmpdir(), 'task-graph-test-'));
    filePath = join(tempDir, 'tasks.json');
    await writeFile(
      filePath,
      JSON.stringify(
        {
          tasks: [
            {
              id: 't1',
              title: 'First task',
              description: 'Desc',
              status: 'ready',
              parentId: null,
              dependsOn: [],
              notes: 'Initial note',
            },
          ],
        },
        null,
        2,
      ),
      'utf-8',
    );
  });

  afterEach(async () => {
    await rm(tempDir, { recursive: true, force: true });
  });

  it('reads tasks from tasks.json and normalizes optional fields', async () => {
    const data = await readTasksFile(filePath);
    expect(data.tasks).toHaveLength(1);
    expect(data.tasks[0].id).toBe('t1');
    expect(data.tasks[0].status).toBe('ready');
    expect(data.tasks[0].notes).toBe('Initial note');
  });

  it('updates status and notes and persists to tasks.json', async () => {
    const updated = await updateTaskInFile(filePath, 't1', {
      status: 'done',
      notes: 'Shipped it',
    });

    expect(updated.status).toBe('done');
    expect(updated.notes).toBe('Shipped it');

    const reloaded = await readTasksFile(filePath);
    expect(reloaded.tasks[0].status).toBe('done');
    expect(reloaded.tasks[0].notes).toBe('Shipped it');
  });

  it('throws when updating a non-existent task id', async () => {
    await expect(
      updateTaskInFile(filePath, 'unknown', { status: 'done' }),
    ).rejects.toThrow(/not found/i);
  });

  it('rejects invalid status values', async () => {
    await expect(
      updateTaskInFile(filePath, 't1', { status: 'invalid' as never }),
    ).rejects.toThrow(/invalid status/i);
  });

  it('creates a new task and rejects duplicate ids', async () => {
    const created = await createTaskInFile(filePath, {
      id: 't2',
      title: 'Second task',
      description: 'Depends on t1',
      status: 'waiting',
      parentId: null,
      dependsOn: ['t1'],
      notes: '',
    });

    expect(created.id).toBe('t2');
    const reloaded = await readTasksFile(filePath);
    expect(reloaded.tasks).toHaveLength(2);

    await expect(
      createTaskInFile(filePath, {
        id: 't2',
        title: 'Dup',
        description: '',
        status: 'ready',
        dependsOn: [],
      }),
    ).rejects.toThrow(/already exists/i);
  });

  it('promotes waiting tasks to ready when all dependencies become done', async () => {
    await createTaskInFile(filePath, {
      id: 't2',
      title: 'Unblocked by t1',
      description: '',
      status: 'waiting',
      dependsOn: ['t1'],
    });
    await createTaskInFile(filePath, {
      id: 't3',
      title: 'Still blocked by t2',
      description: '',
      status: 'waiting',
      dependsOn: ['t1', 't2'],
    });

    const result = await updateTaskInFile(filePath, 't1', {
      status: 'done',
      appendNote: 'Finished by agent',
    });

    expect(result.status).toBe('done');
    expect(result.notes).toBe('Initial note\nFinished by agent');

    const reloaded = await readTasksFile(filePath);
    const byId = new Map(reloaded.tasks.map((t) => [t.id, t]));
    expect(byId.get('t2')?.status).toBe('ready');
    expect(byId.get('t3')?.status).toBe('waiting');
  });

  it('deletes a task and cleans dangling parentId and dependsOn references', async () => {
    await createTaskInFile(filePath, {
      id: 't2',
      title: 'Child and dependent',
      description: '',
      status: 'waiting',
      parentId: 't1',
      dependsOn: ['t1'],
    });

    await deleteTaskInFile(filePath, 't1');

    const reloaded = await readTasksFile(filePath);
    expect(reloaded.tasks.map((t) => t.id)).toEqual(['t2']);
    expect(reloaded.tasks[0].parentId).toBeNull();
    expect(reloaded.tasks[0].dependsOn).toEqual([]);
  });

  it('persists agent orchestration metadata (in-progress, kind, mode, model, offQueue)', async () => {
    const created = await createTaskInFile(filePath, {
      id: 'agent-1',
      title: 'Implement auth endpoint',
      description: 'POST /login',
      status: 'in-progress',
      kind: 'thread',
      mode: 'code',
      model: 'gemini-4-neon',
      offQueue: false,
    });

    expect(created.status).toBe('in-progress');
    expect(created.mode).toBe('code');
    expect(created.model).toBe('gemini-4-neon');

    const updated = await updateTaskInFile(filePath, 'agent-1', {
      mode: 'review',
      model: 'claude-sonnet',
      offQueue: true,
    });

    expect(updated.mode).toBe('review');
    expect(updated.model).toBe('claude-sonnet');
    expect(updated.offQueue).toBe(true);

    const reloaded = await readTasksFile(filePath);
    const saved = reloaded.tasks.find((t) => t.id === 'agent-1');
    expect(saved?.mode).toBe('review');
    expect(saved?.model).toBe('claude-sonnet');
    expect(saved?.offQueue).toBe(true);
  });

  it('rejects reserved or unsafe task ids and blank titles on patch', async () => {
    await expect(
      createTaskInFile(filePath, { id: '..', title: 'Bad id' }),
    ).rejects.toThrow(/invalid task id/i);

    await expect(
      createTaskInFile(filePath, { id: 'all', title: 'Reserved scope id' }),
    ).rejects.toThrow(/invalid task id/i);

    await expect(
      updateTaskInFile(filePath, 't1', { title: '   ' }),
    ).rejects.toThrow(/title/i);
  });

  it('rejects self-parent, parent cycles, self-dependencies, and dependency cycles', async () => {
    await createTaskInFile(filePath, {
      id: 't2',
      title: 'Child',
      parentId: 't1',
      dependsOn: ['t1'],
    });

    await expect(
      updateTaskInFile(filePath, 't1', { parentId: 't1' }),
    ).rejects.toThrow(/parent/i);

    await expect(
      updateTaskInFile(filePath, 't1', { parentId: 't2' }),
    ).rejects.toThrow(/cycle/i);

    await expect(
      updateTaskInFile(filePath, 't1', { dependsOn: ['t1'] }),
    ).rejects.toThrow(/depend/i);

    await expect(
      updateTaskInFile(filePath, 't1', { dependsOn: ['t2'] }),
    ).rejects.toThrow(/cycle/i);
  });

  it('clears kind=waiting when auto-promoting, scopes promotion to dependents, and promotes on delete', async () => {
    await createTaskInFile(filePath, {
      id: 't2',
      title: 'Waiting child',
      status: 'waiting',
      kind: 'waiting',
      dependsOn: ['t1'],
    });
    await createTaskInFile(filePath, {
      id: 't-unrelated',
      title: 'Manually held waiting task',
      status: 'waiting',
      kind: 'waiting',
      dependsOn: [],
    });

    await updateTaskInFile(filePath, 't1', { status: 'done' });

    const afterDone = await readTasksFile(filePath);
    const byId = new Map(afterDone.tasks.map((t) => [t.id, t]));
    expect(byId.get('t2')?.status).toBe('ready');
    expect(byId.get('t2')?.kind).toBe('thread');
    expect(byId.get('t-unrelated')?.status).toBe('waiting');

    await createTaskInFile(filePath, {
      id: 't3',
      title: 'Blocked by t2',
      status: 'waiting',
      kind: 'waiting',
      dependsOn: ['t2'],
    });

    await deleteTaskInFile(filePath, 't2');
    const afterDelete = await readTasksFile(filePath);
    const t3 = afterDelete.tasks.find((t) => t.id === 't3');
    expect(t3?.dependsOn).toEqual([]);
    expect(t3?.status).toBe('ready');
    expect(t3?.kind).toBe('thread');
  });

  it('handles concurrent mutations without corruption or lost updates', async () => {
    await Promise.all([
      createTaskInFile(filePath, { id: 'c1', title: 'Concurrent 1' }),
      createTaskInFile(filePath, { id: 'c2', title: 'Concurrent 2' }),
      createTaskInFile(filePath, { id: 'c3', title: 'Concurrent 3' }),
      createTaskInFile(filePath, { id: 'c4', title: 'Concurrent 4' }),
    ]);

    const reloaded = await readTasksFile(filePath);
    expect(reloaded.tasks.map((t) => t.id).sort()).toEqual(['c1', 'c2', 'c3', 'c4', 't1']);
  });

  it('persists conversationId and clears done tasks cleanly while preserving active ones', async () => {
    await updateTaskInFile(filePath, 't1', {
      status: 'done',
      conversationId: '1de4e88a-db56-4668-b0dd-4a5c1ba44c2c',
    });
    await createTaskInFile(filePath, {
      id: 't2',
      title: 'Depends on done t1',
      status: 'waiting',
      kind: 'waiting',
      dependsOn: ['t1'],
    });
    await createTaskInFile(filePath, {
      id: 't3',
      title: 'Already done too',
      status: 'done',
    });

    const beforeClear = await readTasksFile(filePath);
    expect(beforeClear.tasks.find((t) => t.id === 't1')?.conversationId).toBe(
      '1de4e88a-db56-4668-b0dd-4a5c1ba44c2c',
    );

    const cleared = await clearDoneTasksInFile(filePath);
    expect(cleared.removedIds.sort()).toEqual(['t1', 't3']);
    expect(cleared.promotedIds).toEqual(['t2']);

    const afterClear = await readTasksFile(filePath);
    expect(afterClear.tasks.map((t) => t.id)).toEqual(['t2']);
    expect(afterClear.tasks[0].dependsOn).toEqual([]);
    expect(afterClear.tasks[0].status).toBe('ready');
    expect(afterClear.tasks[0].kind).toBe('thread');
  });

  it('supports scoped clearDoneTasksInFile with explicit taskIds filter', async () => {
    await updateTaskInFile(filePath, 't1', { status: 'done' });
    await createTaskInFile(filePath, { id: 't2', title: 'Other done', status: 'done' });

    const cleared = await clearDoneTasksInFile(filePath, ['t1']);
    expect(cleared.removedIds).toEqual(['t1']);

    const afterClear = await readTasksFile(filePath);
    expect(afterClear.tasks.map((t) => t.id)).toEqual(['t2']);
  });

  it('rejects invalid conversationId values and preserves done status during atomic agent reconciliation', async () => {
    await expect(
      updateTaskInFile(filePath, 't1', { conversationId: '--flag' }),
    ).rejects.toThrow(/invalid conversationId/i);

    await updateTaskInFile(filePath, 't1', {
      status: 'done',
      conversationId: 'conv-abc',
    });

    await reconcileAgentRunInFile(filePath, 't1', {
      conversationId: 'conv-abc',
      appendNote: '[Agente] finished',
      moveInProgressToNeedsMe: true,
    });

    const reloaded = await readTasksFile(filePath);
    expect(reloaded.tasks[0].status).toBe('done');
    expect(reloaded.tasks[0].notes).toContain('[Agente] finished');

    await updateTaskInFile(filePath, 't1', { conversationId: null });
    const clearedConv = await readTasksFile(filePath);
    expect(clearedConv.tasks[0].conversationId).toBeUndefined();
  });

  it('creates a subagent pipeline DAG under a task with parallel QA + Review fan-out and auto-promotion', async () => {
    await updateTaskInFile(filePath, 't1', { project: 'web-app', status: 'in-progress' });

    const created = await createPipelineInFile(filePath, 't1', { ui: true });
    expect(created.stages.map((s) => s.id)).toEqual([
      't1.plan',
      't1.design',
      't1.implement',
      't1.qa',
      't1.review',
      't1.release',
    ]);

    const byId = new Map(created.stages.map((s) => [s.id, s]));
    expect(byId.get('t1.plan')?.status).toBe('ready');
    expect(byId.get('t1.design')?.dependsOn).toEqual(['t1.plan']);
    expect(byId.get('t1.implement')?.dependsOn).toEqual(['t1.design']);
    expect(byId.get('t1.qa')?.dependsOn).toEqual(['t1.implement']);
    expect(byId.get('t1.review')?.dependsOn).toEqual(['t1.implement']);
    expect(byId.get('t1.release')?.dependsOn).toEqual(['t1.qa', 't1.review']);
    expect(byId.get('t1.qa')?.project).toBe('web-app');

    // Finishing implement auto-promotes BOTH qa and review in parallel
    await updateTaskInFile(filePath, 't1.plan', { status: 'done' });
    await updateTaskInFile(filePath, 't1.design', { status: 'done' });
    const implDone = await updateTaskInFile(filePath, 't1.implement', { status: 'done' });
    expect(implDone.promotedIds?.sort()).toEqual(['t1.qa', 't1.review']);

    // Finishing both qa and review auto-promotes release
    await updateTaskInFile(filePath, 't1.qa', { status: 'done' });
    const revDone = await updateTaskInFile(filePath, 't1.review', { status: 'done' });
    expect(revDone.promotedIds).toEqual(['t1.release']);

    // Idempotent: calling createPipelineInFile again does not duplicate existing stages
    const again = await createPipelineInFile(filePath, 't1', { ui: true });
    expect(again.stages).toHaveLength(6);
  });

  it('supports rejected status for tickets that should not be implemented', async () => {
    const rejected = await updateTaskInFile(filePath, 't1', {
      status: 'rejected',
      appendNote: 'Fora do escopo do produto',
    });
    expect(rejected.status).toBe('rejected');
    expect(rejected.notes).toContain('Fora do escopo do produto');

    const reloaded = await readTasksFile(filePath);
    expect(reloaded.tasks.find((t) => t.id === 't1')?.status).toBe('rejected');
  });
});
