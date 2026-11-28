import { ExternalLink, RefreshCw, Terminal, X } from 'lucide-react';
import { useCallback, useEffect, useState } from 'react';
import { fetchHerdrAgentOutput, focusHerdrAgent } from '../api/tasksClient';
import type { HerdrLiveAgent, Task } from '../domain/types';

interface NodeDrawerProps {
  task: Task;
  herdrAgent?: HerdrLiveAgent;
  onClose: () => void;
}

export function NodeDrawer({ task, herdrAgent, onClose }: NodeDrawerProps) {
  const [paneOutput, setPaneOutput] = useState<string | null>(null);
  const [paneLoading, setPaneLoading] = useState(false);
  const [drawerError, setDrawerError] = useState<string | null>(null);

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
        </section>
      )}

      {!isHerdrNode && !isHerdrWorkspace && (
        <>
          {task.notes && task.notes !== task.issueUrl && (
            <section className="drawer__section">
              <h3>Notas</h3>
              <pre className="drawer__pre">{task.notes}</pre>
            </section>
          )}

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
