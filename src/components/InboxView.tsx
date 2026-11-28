import { AlertCircle, ExternalLink, GitBranch, Terminal, Trash2 } from 'lucide-react';
import { useState } from 'react';
import { focusHerdrAgent } from '../api/tasksClient';
import type { ActiveWorktree, HerdrLiveAgent, Task } from '../domain/types';

interface InboxViewProps {
  needsMe: Task[];
  blockedHerdrAgents: HerdrLiveAgent[];
  staleWorktrees: ActiveWorktree[];
  topNext: Array<Task & { unblocksCount: number }>;
  onSelectTask: (taskId: string) => void;
  onRemoveWorktree: (wt: ActiveWorktree, force: boolean) => Promise<void>;
}

export function InboxView({
  needsMe,
  blockedHerdrAgents,
  staleWorktrees,
  topNext,
  onSelectTask,
  onRemoveWorktree,
}: InboxViewProps) {
  const [showAllNext, setShowAllNext] = useState(false);
  const [showStale, setShowStale] = useState(false);
  const [confirmWorktreePath, setConfirmWorktreePath] = useState<string | null>(null);
  const [busyId, setBusyId] = useState<string | null>(null);

  const visibleNext = showAllNext ? topNext : topNext.slice(0, 6);
  const totalNeedsYou = needsMe.length + blockedHerdrAgents.length;

  return (
    <div className="inbox-scroll">
      <div className="inbox-container">
        {/* 1. NEEDS YOU (GITHUB NEEDS-ME + HERDR BLOCKED AGENTS) */}
        <section className="inbox-card">
          <div className="inbox-card__head">
            <h2>
              <AlertCircle size={15} className="text-amber" aria-hidden="true" />
              Precisa de você
            </h2>
            <span className="count-pill count-pill--alert">{totalNeedsYou}</span>
          </div>

          {totalNeedsYou === 0 ? (
            <p className="empty-copy">Nenhum agente bloqueado ou decisão pendente agora.</p>
          ) : (
            <ul className="inbox-list">
              {blockedHerdrAgents.map((ag) => (
                <li key={ag.paneId} className="inbox-row inbox-row--alert">
                  <div className="inbox-row__main" onClick={() => onSelectTask(`herdr:${ag.paneId}`)}>
                    <div className="inbox-row__title">
                      <span className="meta-chip">{ag.workspaceLabel}</span>{' '}
                      <strong>{ag.agent}</strong> · {ag.tabLabel}
                      {ag.model ? ` · ${ag.model}` : ''} (bloqueado no herdr)
                    </div>
                    <div className="inbox-row__sub">{ag.cwd}</div>
                  </div>
                  <div className="inbox-row__actions">
                    <button
                      type="button"
                      className="primary-button primary-button--sm"
                      onClick={() => void focusHerdrAgent(ag.paneId)}
                    >
                      <Terminal size={11} /> Focar
                    </button>
                  </div>
                </li>
              ))}
              {needsMe.map((task) => (
                <li key={task.id} className="inbox-row inbox-row--alert">
                  <div className="inbox-row__main" onClick={() => onSelectTask(task.id)}>
                    <div className="inbox-row__title">{task.title}</div>
                    {task.notes && <div className="inbox-row__sub">{task.notes.slice(0, 180)}</div>}
                  </div>
                  <div className="inbox-row__actions">
                    {task.issueUrl && (
                      <a
                        href={task.issueUrl}
                        target="_blank"
                        rel="noreferrer"
                        className="ghost-button"
                        title="Abrir Issue no GitHub"
                      >
                        <ExternalLink size={11} /> GitHub
                      </a>
                    )}
                  </div>
                </li>
              ))}
            </ul>
          )}
        </section>

        {/* 2. BACKLOG (UNBLOCKED GITHUB ISSUES — READ-ONLY) */}
        <section className="inbox-card">
          <div className="inbox-card__head">
            <h2>Backlog (GitHub Issues desbloqueadas)</h2>
            <span className="count-pill">{topNext.length}</span>
          </div>

          {topNext.length === 0 ? (
            <p className="empty-copy">Nenhuma issue pronta. Clique em GitHub Sync.</p>
          ) : (
            <>
              <ul className="inbox-list">
                {visibleNext.map((task) => (
                  <li key={task.id} className="inbox-row">
                    <div className="inbox-row__main" onClick={() => onSelectTask(task.id)}>
                      <div className="inbox-row__title">
                        {task.project && <span className="meta-chip">{task.project}</span>}{' '}
                        {task.unblocksCount > 0 && (
                          <span className="meta-chip meta-chip--unblocks">
                            desbloqueia {task.unblocksCount}
                          </span>
                        )}{' '}
                        {task.title}
                      </div>
                      {task.description && <div className="inbox-row__sub">{task.description}</div>}
                    </div>
                    <div className="inbox-row__actions">
                      {task.issueUrl && (
                        <a
                          href={task.issueUrl}
                          target="_blank"
                          rel="noreferrer"
                          className="ghost-button"
                          title="Abrir Issue no GitHub"
                        >
                          <ExternalLink size={11} />
                        </a>
                      )}
                    </div>
                  </li>
                ))}
              </ul>
              {topNext.length > 6 && (
                <button
                  type="button"
                  className="show-more-btn"
                  onClick={() => setShowAllNext((prev) => !prev)}
                >
                  {showAllNext ? 'Mostrar menos' : `Ver todas (${topNext.length})`}
                </button>
              )}
            </>
          )}
        </section>

        {/* 3. STALE WORKTREES (UNATTENDED / CLEANUP ONLY — NEVER SHOWN AS ACTIVE) */}
        {staleWorktrees.length > 0 && (
          <section className="inbox-card">
            <div className="inbox-card__head">
              <h2>
                <GitBranch size={15} className="text-amber" aria-hidden="true" />
                Worktrees parados (sem agente ativo — limpar?)
              </h2>
              <button
                type="button"
                className="ghost-button"
                onClick={() => setShowStale((prev) => !prev)}
              >
                {showStale ? 'Ocultar' : `Mostrar (${staleWorktrees.length})`}
              </button>
            </div>

            {showStale && (
              <ul className="inbox-list">
                {staleWorktrees.map((wt) => {
                  const isConfirming = confirmWorktreePath === wt.path;
                  const isBusy = busyId === wt.path;
                  const isDirty = wt.dirtyCount > 0;
                  return (
                    <li key={wt.path} className="inbox-row">
                      <div className="inbox-row__main">
                        <div className="inbox-row__title">
                          <span className="meta-chip">{wt.project}</span> <code>{wt.branch}</code>
                        </div>
                        <div className="inbox-row__sub">
                          {wt.lastCommit || wt.head} ·{' '}
                          {isDirty ? `${wt.dirtyCount} dirty` : 'clean'} · {wt.path}
                        </div>
                      </div>
                      <div className="inbox-row__actions">
                        {isConfirming ? (
                          <>
                            <button
                              type="button"
                              className="danger-button"
                              disabled={isBusy}
                              onClick={async () => {
                                setBusyId(wt.path);
                                try {
                                  await onRemoveWorktree(wt, isDirty);
                                  setConfirmWorktreePath(null);
                                } finally {
                                  setBusyId(null);
                                }
                              }}
                            >
                              <Trash2 size={11} />
                              {isDirty ? `Forçar (${wt.dirtyCount} dirty)` : 'Confirmar'}
                            </button>
                            <button
                              type="button"
                              className="ghost-button"
                              disabled={isBusy}
                              onClick={() => setConfirmWorktreePath(null)}
                            >
                              Cancelar
                            </button>
                          </>
                        ) : (
                          <button
                            type="button"
                            className="ghost-button"
                            disabled={isBusy}
                            onClick={() => setConfirmWorktreePath(wt.path)}
                          >
                            <Trash2 size={11} /> Limpar
                          </button>
                        )}
                      </div>
                    </li>
                  );
                })}
              </ul>
            )}
          </section>
        )}
      </div>
    </div>
  );
}
