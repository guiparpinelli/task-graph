import { ExternalLink, Play, RefreshCw, Send, Square, Terminal, X } from 'lucide-react';
import { useCallback, useEffect, useState } from 'react';
import {
  fetchHerdrAgentOutput,
  focusHerdrAgent,
  promptHerdrAgent,
} from '../api/tasksClient';
import type { AgentRunInfo, HerdrLiveAgent, Task, TaskStatus } from '../domain/types';

interface NodeDrawerProps {
  task: Task;
  herdrAgent?: HerdrLiveAgent;
  agentRun?: AgentRunInfo;
  agyAvailable: boolean;
  onClose: () => void;
  onSendAgent: (taskId: string, message?: string) => Promise<void>;
  onCancelAgent: (taskId: string) => Promise<void>;
  onPatchStatus: (taskId: string, status: TaskStatus, note?: string) => Promise<void>;
}

export function NodeDrawer({
  task,
  herdrAgent,
  agentRun,
  agyAvailable,
  onClose,
  onSendAgent,
  onCancelAgent,
  onPatchStatus,
}: NodeDrawerProps) {
  const [reply, setReply] = useState('');
  const [busy, setBusy] = useState(false);
  const [paneOutput, setPaneOutput] = useState<string | null>(null);
  const [paneLoading, setPaneLoading] = useState(false);
  const [drawerError, setDrawerError] = useState<string | null>(null);

  const isRunning = agentRun?.state === 'running';
  const isHerdrNode = Boolean(herdrAgent);
  const isHerdrWorkspace = task.id.startsWith('herdr-ws:');

  const loadPaneOutput = useCallback(async () => {
    if (!herdrAgent) return;
    setPaneLoading(true);
    setDrawerError(null);
    try {
      const out = await fetchHerdrAgentOutput(herdrAgent.paneId);
      setPaneOutput(out);
    } catch (err) {
      setDrawerError(err instanceof Error ? err.message : 'Erro ao ler terminal do herdr');
    } finally {
      setPaneLoading(false);
    }
  }, [herdrAgent]);

  useEffect(() => {
    setPaneOutput(null);
    setDrawerError(null);
    if (herdrAgent) {
      void loadPaneOutput();
    }
  }, [herdrAgent, loadPaneOutput]);

  async function handleSubmitReply(e: React.FormEvent) {
    e.preventDefault();
    setDrawerError(null);

    if (herdrAgent) {
      if (!reply.trim()) return;
      setBusy(true);
      try {
        await promptHerdrAgent(herdrAgent.paneId, reply.trim());
        setReply('');
        setTimeout(() => void loadPaneOutput(), 800);
      } catch (err) {
        setDrawerError(err instanceof Error ? err.message : 'Erro ao enviar prompt para o herdr');
      } finally {
        setBusy(false);
      }
      return;
    }

    if (!reply.trim() && isRunning) return;
    setBusy(true);
    try {
      await onSendAgent(task.id, reply.trim() || undefined);
      setReply('');
    } catch (err) {
      setDrawerError(err instanceof Error ? err.message : 'Erro ao disparar agente');
    } finally {
      setBusy(false);
    }
  }

  return (
    <aside className="drawer" aria-label="Detalhes do nó">
      <div className="drawer__head">
        <div className="drawer__badges">
          <span className={`status-pill status-pill--${task.status}`}>
            {herdrAgent ? herdrAgent.status : task.status}
          </span>
          {task.project && <span className="meta-chip">{task.project}</span>}
          {herdrAgent && <span className="meta-chip">{herdrAgent.paneId}</span>}
          {(herdrAgent?.model || task.model) && (
            <span className="drawer__model-text">{herdrAgent?.model ?? task.model}</span>
          )}
        </div>
        <button type="button" className="icon-button" aria-label="Fechar" onClick={onClose}>
          <X size={15} />
        </button>
      </div>

      <h2 className="drawer__title">{task.title}</h2>

      {task.issueUrl && (
        <a className="issue-link" href={task.issueUrl} target="_blank" rel="noreferrer">
          <ExternalLink size={12} aria-hidden="true" />
          <span>Abrir no GitHub (#{task.issueNumber})</span>
        </a>
      )}

      {task.description && <p className="drawer__desc">{task.description}</p>}
      {drawerError && <pre className="drawer__pre drawer__pre--error">{drawerError}</pre>}

      {herdrAgent && (
        <section className="drawer__section">
          <div className="drawer__section-head">
            <h3>Terminal Live ({herdrAgent.agent})</h3>
            <div className="drawer__actions">
              <button
                type="button"
                className="ghost-button"
                disabled={paneLoading}
                onClick={() => void loadPaneOutput()}
              >
                <RefreshCw size={11} className={paneLoading ? 'spin' : undefined} /> Ler
              </button>
              <button
                type="button"
                className="primary-button primary-button--sm"
                onClick={() => void focusHerdrAgent(herdrAgent.paneId)}
              >
                <Terminal size={11} /> Focar no herdr
              </button>
            </div>
          </div>

          <pre className="drawer__pre">
            {paneLoading && paneOutput === null
              ? 'Lendo últimas linhas do terminal...'
              : paneOutput || '(sem saída recente)'}
          </pre>

          <form className="drawer__form" onSubmit={(e) => void handleSubmitReply(e)}>
            <textarea
              rows={2}
              placeholder={
                herdrAgent.status === 'blocked'
                  ? 'Agente bloqueado — foque no herdr para aprovar ou digite instrução...'
                  : 'Enviar prompt direto para este agente no herdr...'
              }
              value={reply}
              onChange={(e) => setReply(e.target.value)}
            />
            <button type="submit" className="primary-button" disabled={busy || !reply.trim()}>
              <Send size={12} />
              <span>Enviar para {herdrAgent.paneId}</span>
            </button>
          </form>
        </section>
      )}

      {!isHerdrNode && !isHerdrWorkspace && (
        <>
          {task.notes && task.notes !== task.issueUrl && (
            <section className="drawer__section">
              <h3>Notas / Decisão</h3>
              <pre className="drawer__pre">{task.notes}</pre>
            </section>
          )}

          {agentRun && (
            <section className="drawer__section">
              <div className="drawer__section-head">
                <h3>Agente ({agentRun.state})</h3>
                {isRunning && (
                  <button
                    type="button"
                    className="danger-button"
                    disabled={busy}
                    onClick={async () => {
                      setBusy(true);
                      try {
                        await onCancelAgent(task.id);
                      } finally {
                        setBusy(false);
                      }
                    }}
                  >
                    <Square size={11} /> Parar
                  </button>
                )}
              </div>
              {agentRun.error && <pre className="drawer__pre drawer__pre--error">{agentRun.error}</pre>}
              {agentRun.lastReply && <pre className="drawer__pre">{agentRun.lastReply}</pre>}
            </section>
          )}

          <section className="drawer__section">
            <h3>Ações rápidas</h3>
            <div className="drawer__actions">
              {task.status === 'needs-me' && (
                <button
                  type="button"
                  className="ghost-button"
                  disabled={busy}
                  onClick={async () => {
                    setBusy(true);
                    try {
                      await onPatchStatus(task.id, 'ready');
                    } finally {
                      setBusy(false);
                    }
                  }}
                >
                  Destravar → ready
                </button>
              )}
              {task.status !== 'done' && (
                <button
                  type="button"
                  className="ghost-button"
                  disabled={busy}
                  onClick={async () => {
                    setBusy(true);
                    try {
                      await onPatchStatus(task.id, 'done');
                    } finally {
                      setBusy(false);
                    }
                  }}
                >
                  Marcar done (local)
                </button>
              )}
            </div>

            {agyAvailable && (
              <form className="drawer__form" onSubmit={(e) => void handleSubmitReply(e)}>
                <textarea
                  rows={3}
                  placeholder={
                    task.status === 'needs-me'
                      ? 'Responder decisão (ex: Option A) e destravar agente...'
                      : 'Enviar instrução ou disparar agente...'
                  }
                  value={reply}
                  onChange={(e) => setReply(e.target.value)}
                />
                <button type="submit" className="primary-button" disabled={busy || isRunning}>
                  {reply.trim() ? <Send size={12} /> : <Play size={12} />}
                  <span>{reply.trim() ? 'Enviar para agente' : 'Disparar agente'}</span>
                </button>
              </form>
            )}
          </section>

          {task.issueBody && (
            <section className="drawer__section">
              <h3>Corpo da GitHub Issue</h3>
              <pre className="drawer__pre">{task.issueBody}</pre>
            </section>
          )}
        </>
      )}
    </aside>
  );
}
