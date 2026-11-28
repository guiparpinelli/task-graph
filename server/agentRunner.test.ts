import { describe, expect, it } from 'vitest';
import {
  buildAgyArgs,
  buildInitialTaskPrompt,
  parseAgyJsonOutput,
} from './agentRunner';
import type { Task } from '../src/domain/types';

const sampleTask: Task = {
  id: 'org-tasks-module',
  title: 'Finalizar feat/tasks-module',
  description: 'Módulo DDD de Tasks com migration',
  status: 'ready',
  parentId: 'head-web-app',
  dependsOn: ['org-finance-cashew'],
  notes: 'Worktree em /workspace/web-app/tasks-module',
  kind: 'thread',
  mode: 'code',
  model: 'gemini-4-neon',
};

describe('agentRunner helpers', () => {
  it('builds structured initial prompt including task context and optional user message', () => {
    const prompt = buildInitialTaskPrompt(sampleTask, {
      parentTitle: 'web-app',
      userMessage: 'Foca primeiro nos testes.',
    });

    expect(prompt).toContain('org-tasks-module');
    expect(prompt).toContain('Finalizar feat/tasks-module');
    expect(prompt).toContain('web-app');
    expect(prompt).toContain('Worktree em /workspace/web-app/tasks-module');
    expect(prompt).toContain('Foca primeiro nos testes.');
    expect(prompt).toContain('npm --prefix');
  });

  it('builds safe agy argv for new conversation vs continuing existing conversation', () => {
    const fresh = buildAgyArgs({
      prompt: 'Start working',
      model: 'pro',
    });
    expect(fresh).toEqual([
      '--output-format',
      'json',
      '--model',
      'pro',
      '--print=Start working',
    ]);

    const resume = buildAgyArgs({
      prompt: 'Follow up question',
      conversationId: '1de4e88a-db56-4668-b0dd-4a5c1ba44c2c',
    });
    expect(resume).toEqual([
      '--output-format',
      'json',
      '--conversation',
      '1de4e88a-db56-4668-b0dd-4a5c1ba44c2c',
      '--print=Follow up question',
    ]);
  });

  it('parses agy JSON envelope cleanly even with leading log lines', () => {
    const raw = [
      'Loading plugins...',
      JSON.stringify({
        conversation_id: 'abc-123-def',
        status: 'SUCCESS',
        response: 'Pronto, rodei os testes e tudo passou.',
        duration_seconds: 4.2,
      }),
    ].join('\n');

    const parsed = parseAgyJsonOutput(raw);
    expect(parsed.conversationId).toBe('abc-123-def');
    expect(parsed.status).toBe('SUCCESS');
    expect(parsed.response).toBe('Pronto, rodei os testes e tudo passou.');
  });

  it('falls back gracefully when stdout is plain text instead of JSON', () => {
    const parsed = parseAgyJsonOutput('Plain text agent reply');
    expect(parsed.conversationId).toBeUndefined();
    expect(parsed.response).toBe('Plain text agent reply');
  });

  it('rejects unsafe model or conversationId flags and guards dash-prefixed prompts', () => {
    expect(() =>
      buildAgyArgs({ prompt: 'hi', model: '--dangerously-skip-permissions' }),
    ).toThrow(/invalid model/i);
    expect(() =>
      buildAgyArgs({ prompt: 'hi', conversationId: '-bad' }),
    ).toThrow(/invalid conversationId/i);

    expect(buildAgyArgs({ prompt: '--weird-prompt' })).toEqual([
      '--output-format',
      'json',
      '--print=--weird-prompt',
    ]);
  });
});
