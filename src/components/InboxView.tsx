import {
  AlertCircle,
  ExternalLink,
  GitBranch,
  Play,
  Rocket,
  ShieldCheck,
  Terminal,
  Trash2,
} from 'lucide-react';
import { useState } from 'react';
import { focusHerdrAgent } from '../api/tasksClient';
import type { ActiveWorktree, HerdrLiveAgent, ReleaseEntry, Task } from '../domain/types';

interface InboxViewProps {
  needsMe: Task[];
  blockedHerdrAgents: HerdrLiveAgent[];
  staleWorktrees: ActiveWorktree[];
  pendingReleases: ReleaseEntry[];
  topNext: Array<Task & { unblocksCount: number }>;
  agyAvailable: boolean;
  onSelectTask: (taskId: string) => void;
  onStartAgent: (taskId: string) => Promise<void>;
  onPublishRelease: (releaseId: string) => Promise<void>;
  onRemoveWorktree: (wt: ActiveWorktree, force: boolean) => Promise<void>;
}

export function InboxView({
  needsMe,
  blockedHerdrAgents,
  staleWorktrees,
  pendingReleases,
  topNext,
  agyAvailable,
  onSelectTask,
  onStartAgent,
  onPublishRelease,
  onRemoveWorktree,
}: InboxViewProps) {
  const [showAllNext, setShowAllNext] = useState(false);
  const [showStale, setShowStale] = useState(false);
  const [confirmReleaseId, setConfirmReleaseId] = useState<string | null>(null);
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
                    <button
                      type="button"
                      className="primary-button primary-button--sm"
                      onClick={() => onSelectTask(task.id)}
                    >
                      Decidir
                    </button>
                  </div>
                </li>
              ))}
            </ul>
          )}
        </section>

        {/* 2. DRAFT RELEASES (HUMAN PROD GATE) */}
        <section className="inbox-card">
          <div className="inbox-card__head">
            <h2>
              <Rocket size={15} className="text-purple" aria-hidden="true" />
              Draft Releases (prontas para prod)
            </h2>
            <span className="count-pill">{pendingReleases.length}</span>
          </div>

          {pendingReleases.length === 0 ? (
            <p className="empty-copy">Nenhum Draft Release pendente no GitHub.</p>
          ) : (
            <ul className="inbox-list">
              {pendingReleases.map((rel) => {
                const isConfirming = confirmReleaseId === rel.taskId;
                const isBusy = busyId === rel.taskId;
                return (
                  <li key={rel.taskId} className="inbox-row inbox-row--release">
                    <div className="inbox-row__main">
                      <div className="inbox-row__title">
                        <span className="meta-chip">{rel.project}</span>{' '}
                        <strong>{rel.tag}</strong> — {rel.title}
                      </div>
                      {rel.changelog ? (
                        <div className="inbox-row__sub">
                          <span className="risk-inline">
                            <ShieldCheck size={11} aria-hidden="true" /> Risco: {rel.changelog.risk}
                          </span>
                          {rel.changelog.testStep && <> · Teste 30s: {rel.changelog.testStep}</>}
                        </div>
                      ) : (
                        <div className="inbox-row__sub">Draft Release no GitHub</div>
                      )}
                    </div>
                    <div className="inbox-row__actions">
                      {rel.releaseUrl && (
                        <a
                          href={rel.releaseUrl}
                          target="_blank"
                          rel="noreferrer"
                          className="ghost-button"
                        >
                          <ExternalLink size={11} /> Ver
                        </a>
                      )}
                      {isConfirming ? (
                        <>
                          <button
                            type="button"
                            className="primary-button primary-button--sm"
                            disabled={isBusy}
                            onClick={async () => {
                              setBusyId(rel.taskId);
                              try {
                                await onPublishRelease(rel.taskId);
                                setConfirmReleaseId(null);
                              } finally {
                                setBusyId(null);
                              }
                            }}
                          >
                            Confirmar prod
                          </button>
                          <button
                            type="button"
                            className="ghost-button"
                            onClick={() => setConfirmReleaseId(null)}
                          >
                            Cancelar
                          </button>
                        </>
                      ) : (
                        <button
                          type="button"
                          className="primary-button primary-button--sm"
                          onClick={() => setConfirmReleaseId(rel.taskId)}
                        >
                          <Rocket size={11} /> Publicar prod
                        </button>
                      )}
                    </div>
                  </li>
                );
              })}
            </ul>
          )}
        </section>

        {/* 3. TOP NEXT (UNBLOCKED GITHUB ISSUES) */}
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
                      {agyAvailable && (
                        <button
                          type="button"
                          className="ghost-button"
                          disabled={busyId === task.id}
                          onClick={async () => {
                            setBusyId(task.id);
                            try {
                              await onStartAgent(task.id);
                            } finally {
                              setBusyId(null);
                            }
                          }}
                        >
                          <Play size={11} /> Rodar
                        </button>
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

        {/* 4. STALE WORKTREES (UNATTENDED / CLEANUP ONLY — NEVER SHOWN AS ACTIVE) */}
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
