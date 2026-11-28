import {
  Background,
  BackgroundVariant,
  Controls,
  ReactFlow,
  ReactFlowProvider,
} from '@xyflow/react';
import '@xyflow/react/dist/style.css';
import { Activity, GitFork, RefreshCw, X } from 'lucide-react';
import { useCallback, useEffect, useMemo, useState } from 'react';
import {
  cancelAgentRun,
  fetchAgentRuns,
  fetchHerdrAgents,
  fetchReleasesSummary,
  fetchTasks,
  fetchWorktrees,
  patchTaskStatus,
  publishReleases,
  removeStaleWorktree,
  sendAgentMessage,
  syncGitHub,
  type ReleasesSummaryResponse,
} from './api/tasksClient';
import { InboxView } from './components/InboxView';
import { NodeDrawer } from './components/NodeDrawer';
import { RunningEdge } from './components/RunningEdge';
import { TaskNode } from './components/TaskNode';
import { TopNav, type WorkspaceTab } from './components/TopNav';
import { buildGraphLayout, enrichTasksWithMetrics } from './domain/graph';
import {
  buildHerdrGraphTasks,
  selectDependencyChainTasks,
  selectInboxBuckets,
  selectLiveExecutionTasks,
} from './domain/liveGraph';
import type { ActiveWorktree, AgentRunInfo, HerdrLiveAgent, Task, TaskStatus } from './domain/types';

type GraphMode = 'live' | 'chains';

const nodeTypes = { task: TaskNode };
const edgeTypes = { running: RunningEdge };

function MissionControl() {
  const [activeTab, setActiveTab] = useState<WorkspaceTab>('graph');
  const [graphMode, setGraphMode] = useState<GraphMode>('live');
  const [showIdleHerdr, setShowIdleHerdr] = useState(true);
  const [tasks, setTasks] = useState<Task[]>([]);
  const [herdrAvailable, setHerdrAvailable] = useState(false);
  const [herdrAgents, setHerdrAgents] = useState<HerdrLiveAgent[]>([]);
  const [staleWorktrees, setStaleWorktrees] = useState<ActiveWorktree[]>([]);
  const [agyAvailable, setAgyAvailable] = useState(false);
  const [agentRuns, setAgentRuns] = useState<Record<string, AgentRunInfo>>({});
  const [releases, setReleases] = useState<ReleasesSummaryResponse>({
    pending: [],
    deployed: [],
    markdown: '',
  });
  const [selectedTaskId, setSelectedTaskId] = useState<string | null>(null);
  const [syncing, setSyncing] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const loadLiveSignals = useCallback(async () => {
    const [herdrRes, wtRes, agentStatus] = await Promise.all([
      fetchHerdrAgents().catch(() => ({ available: false, agents: [] as HerdrLiveAgent[] })),
      fetchWorktrees().catch(() => ({ worktrees: [], staleWorktrees: [] as ActiveWorktree[] })),
      fetchAgentRuns().catch(() => ({ agyAvailable: false, runs: {} })),
    ]);
    setHerdrAvailable(herdrRes.available);
    setHerdrAgents(herdrRes.agents);
    setStaleWorktrees(wtRes.staleWorktrees);
    setAgyAvailable(agentStatus.agyAvailable);
    setAgentRuns(agentStatus.runs);
  }, []);

  const loadAll = useCallback(async () => {
    try {
      const [loadedTasks, relSummary] = await Promise.all([
        fetchTasks(),
        fetchReleasesSummary().catch(() => ({ pending: [], deployed: [], markdown: '' })),
        loadLiveSignals(),
      ]);
      setTasks(loadedTasks);
      setReleases(relSummary);
      setError(null);
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Erro ao carregar estado');
    }
  }, [loadLiveSignals]);

  useEffect(() => {
    void loadAll();
    const timer = setInterval(() => {
      void loadLiveSignals();
    }, 3000);

    if (import.meta.hot) {
      const onUpdate = () => void loadAll();
      import.meta.hot.on('tasks:updated', onUpdate);
      import.meta.hot.on('agent:updated', onUpdate);
      return () => {
        clearInterval(timer);
        import.meta.hot?.off('tasks:updated', onUpdate);
        import.meta.hot?.off('agent:updated', onUpdate);
      };
    }

    return () => clearInterval(timer);
  }, [loadAll, loadLiveSignals]);

  const handleSync = useCallback(async () => {
    setSyncing(true);
    try {
      const res = await syncGitHub();
      setTasks(res.tasks);
      const [rel] = await Promise.all([
        fetchReleasesSummary().catch(() => ({ pending: [], deployed: [], markdown: '' })),
        loadLiveSignals(),
      ]);
      setReleases(rel);
      setError(res.errors.length > 0 ? `Sync parcial: ${res.errors.join(' | ')}` : null);
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Falha no GitHub Sync');
    } finally {
      setSyncing(false);
    }
  }, [loadLiveSignals]);

  const workingHerdrCount = useMemo(
    () => herdrAgents.filter((a) => a.status === 'working').length,
    [herdrAgents],
  );
  const blockedHerdrAgents = useMemo(
    () => herdrAgents.filter((a) => a.status === 'blocked'),
    [herdrAgents],
  );
  const idleHerdrCount = useMemo(
    () => herdrAgents.filter((a) => a.status === 'idle' || a.status === 'unknown').length,
    [herdrAgents],
  );

  const liveHerdrTasks = useMemo(
    () => buildHerdrGraphTasks(herdrAgents, showIdleHerdr),
    [herdrAgents, showIdleHerdr],
  );
  const livePipelineTasks = useMemo(() => selectLiveExecutionTasks(tasks), [tasks]);
  const liveTasks = useMemo(
    () => [...liveHerdrTasks, ...livePipelineTasks],
    [liveHerdrTasks, livePipelineTasks],
  );

  const chainTasks = useMemo(() => selectDependencyChainTasks(tasks), [tasks]);
  const inbox = useMemo(() => selectInboxBuckets(tasks), [tasks]);

  const activeGraphTasks = graphMode === 'live' ? liveTasks : chainTasks;
  const enriched = useMemo(() => enrichTasksWithMetrics(activeGraphTasks), [activeGraphTasks]);
  const { nodes, edges } = useMemo(() => buildGraphLayout(enriched), [enriched]);

  const selectedTask = useMemo(() => {
    if (!selectedTaskId) return null;
    return [...liveTasks, ...tasks].find((t) => t.id === selectedTaskId) ?? null;
  }, [selectedTaskId, liveTasks, tasks]);

  const selectedHerdrAgent = useMemo(() => {
    if (!selectedTaskId?.startsWith('herdr:')) return undefined;
    const paneId = selectedTaskId.slice('herdr:'.length);
    return herdrAgents.find((a) => a.paneId === paneId);
  }, [selectedTaskId, herdrAgents]);

  return (
    <div className="app-shell">
      <TopNav
        activeTab={activeTab}
        onTabChange={setActiveTab}
        workingCount={workingHerdrCount}
        blockedCount={blockedHerdrAgents.length}
        inboxAlertCount={inbox.needsMe.length + blockedHerdrAgents.length + releases.pending.length}
        herdrConnected={herdrAvailable}
        syncing={syncing}
        onSync={() => void handleSync()}
      />

      {error && (
        <div className="error-banner" role="alert">
          <span>{error}</span>
          <div className="error-banner__actions">
            <button type="button" className="ghost-button" onClick={() => void loadAll()}>
              <RefreshCw size={11} /> Tentar novamente
            </button>
            <button type="button" className="icon-button" onClick={() => setError(null)}>
              <X size={13} />
            </button>
          </div>
        </div>
      )}

      <main className="workspace">
        {activeTab === 'graph' ? (
          <div className="graph-shell">
            <div className="graph-toolbar">
              <div className="segmented" role="tablist" aria-label="Modo do grafo">
                <button
                  type="button"
                  role="tab"
                  aria-selected={graphMode === 'live'}
                  className={`segmented__btn ${graphMode === 'live' ? 'segmented__btn--active' : ''}`}
                  onClick={() => setGraphMode('live')}
                >
                  <Activity size={13} aria-hidden="true" />
                  <span>Agentes Live (herdr)</span>
                  <span className="count-pill count-pill--running">{workingHerdrCount}</span>
                </button>
                <button
                  type="button"
                  role="tab"
                  aria-selected={graphMode === 'chains'}
                  className={`segmented__btn ${graphMode === 'chains' ? 'segmented__btn--active' : ''}`}
                  onClick={() => setGraphMode('chains')}
                >
                  <GitFork size={13} aria-hidden="true" />
                  <span>Cadeias bloqueadas</span>
                  <span className="count-pill">{chainTasks.length}</span>
                </button>
              </div>

              {graphMode === 'live' ? (
                <label className="idle-toggle">
                  <input
                    type="checkbox"
                    checked={showIdleHerdr}
                    onChange={(e) => setShowIdleHerdr(e.target.checked)}
                  />
                  <span>Mostrar idle ({idleHerdrCount})</span>
                </label>
              ) : (
                <span className="graph-hint">
                  Apenas GitHub Issues com arestas reais (Depends on: #N).
                </span>
              )}
            </div>

            <div className="graph-body">
              <div className="canvas-area">
                {activeGraphTasks.length === 0 ? (
                  <div className="empty-canvas">
                    <h2>
                      {graphMode === 'live'
                        ? 'Nenhum agente rodando no herdr agora'
                        : 'Nenhuma cadeia de dependência aberta'}
                    </h2>
                    <p>
                      {graphMode === 'live'
                        ? 'Estado lido em tempo real via herdr api snapshot (atualiza a cada 3s). Worktrees parados não entram aqui.'
                        : 'Adicione "Depends on: #N" no corpo de uma Issue no GitHub.'}
                    </p>
                    <div className="empty-canvas__actions">
                      {graphMode === 'live' && idleHerdrCount > 0 && !showIdleHerdr && (
                        <button
                          type="button"
                          className="primary-button"
                          onClick={() => setShowIdleHerdr(true)}
                        >
                          Mostrar {idleHerdrCount} idle no herdr
                        </button>
                      )}
                      {graphMode === 'live' && chainTasks.length > 0 && (
                        <button
                          type="button"
                          className="ghost-button"
                          onClick={() => setGraphMode('chains')}
                        >
                          Ver cadeias bloqueadas ({chainTasks.length})
                        </button>
                      )}
                      <button
                        type="button"
                        className="ghost-button"
                        onClick={() => setActiveTab('inbox')}
                      >
                        Abrir Inbox ({inbox.topNext.length} issues)
                      </button>
                    </div>
                  </div>
                ) : (
                  <ReactFlow
                    colorMode="dark"
                    nodes={nodes}
                    edges={edges}
                    nodeTypes={nodeTypes}
                    edgeTypes={edgeTypes}
                    fitView
                    fitViewOptions={{ padding: 0.28 }}
                    onNodeClick={(_, node) => setSelectedTaskId(node.id)}
                    onPaneClick={() => setSelectedTaskId(null)}
                    proOptions={{ hideAttribution: true }}
                  >
                    <Background variant={BackgroundVariant.Dots} gap={22} size={1} color="#262b36" />
                    <Controls showInteractive={false} />
                  </ReactFlow>
                )}
              </div>

              {selectedTask && (
                <NodeDrawer
                  task={selectedTask}
                  herdrAgent={selectedHerdrAgent}
                  agentRun={agentRuns[selectedTask.id]}
                  agyAvailable={agyAvailable}
                  onClose={() => setSelectedTaskId(null)}
                  onSendAgent={async (id, msg) => {
                    const res = await sendAgentMessage(id, { message: msg });
                    setTasks(res.tasks);
                    setAgentRuns((prev) => ({ ...prev, [id]: res.run }));
                  }}
                  onCancelAgent={async (id) => {
                    await cancelAgentRun(id);
                    await loadAll();
                  }}
                  onPatchStatus={async (id, status: TaskStatus, note) => {
                    const res = await patchTaskStatus(id, status, note);
                    setTasks(res.tasks);
                  }}
                />
              )}
            </div>
          </div>
        ) : (
          <div className="inbox-layout">
            <InboxView
              needsMe={inbox.needsMe}
              blockedHerdrAgents={blockedHerdrAgents}
              staleWorktrees={staleWorktrees}
              pendingReleases={releases.pending}
              topNext={inbox.topNext}
              agyAvailable={agyAvailable}
              onSelectTask={(id) => setSelectedTaskId(id)}
              onStartAgent={async (id) => {
                const res = await sendAgentMessage(id, {});
                setTasks(res.tasks);
                setAgentRuns((prev) => ({ ...prev, [id]: res.run }));
                setActiveTab('graph');
                setGraphMode('live');
                setSelectedTaskId(id);
              }}
              onPublishRelease={async (relId) => {
                await publishReleases([relId]);
                const updated = await fetchReleasesSummary();
                setReleases(updated);
              }}
              onRemoveWorktree={async (wt, force) => {
                try {
                  const res = await removeStaleWorktree({
                    project: wt.project,
                    path: wt.path,
                    force,
                  });
                  setStaleWorktrees(res.staleWorktrees);
                  setError(null);
                } catch (err) {
                  setError(err instanceof Error ? err.message : 'Erro ao limpar worktree');
                }
              }}
            />

            {selectedTask && (
              <NodeDrawer
                task={selectedTask}
                herdrAgent={selectedHerdrAgent}
                agentRun={agentRuns[selectedTask.id]}
                agyAvailable={agyAvailable}
                onClose={() => setSelectedTaskId(null)}
                onSendAgent={async (id, msg) => {
                  const res = await sendAgentMessage(id, { message: msg });
                  setTasks(res.tasks);
                  setAgentRuns((prev) => ({ ...prev, [id]: res.run }));
                }}
                onCancelAgent={async (id) => {
                  await cancelAgentRun(id);
                  await loadAll();
                }}
                onPatchStatus={async (id, status: TaskStatus, note) => {
                  const res = await patchTaskStatus(id, status, note);
                  setTasks(res.tasks);
                }}
              />
            )}
          </div>
        )}
      </main>
    </div>
  );
}

export function App() {
  return (
    <ReactFlowProvider>
      <MissionControl />
    </ReactFlowProvider>
  );
}

export default App;
