import { Activity, GitFork, Inbox, RefreshCw } from 'lucide-react';

export type WorkspaceTab = 'graph' | 'inbox';

interface TopNavProps {
  activeTab: WorkspaceTab;
  onTabChange: (tab: WorkspaceTab) => void;
  workingCount: number;
  blockedCount: number;
  inboxAlertCount: number;
  herdrConnected: boolean;
  syncing: boolean;
  onSync: () => void;
}

export function TopNav({
  activeTab,
  onTabChange,
  workingCount,
  blockedCount,
  inboxAlertCount,
  herdrConnected,
  syncing,
  onSync,
}: TopNavProps) {
  return (
    <header className="topbar">
      <div className="topbar__brand">
        <span className="brand-mark" aria-hidden="true">
          <GitFork size={14} />
        </span>
        <h1>Mission Control</h1>
        <span
          className={`meta-chip ${herdrConnected ? 'meta-chip--live' : ''}`}
          title={herdrConnected ? 'Conectado à socket API do herdr' : 'herdr não detectado'}
        >
          <Activity size={11} aria-hidden="true" />
          {herdrConnected
            ? `herdr · ${workingCount} working${blockedCount > 0 ? ` · ${blockedCount} blocked` : ''}`
            : 'herdr offline'}
        </span>
      </div>

      <nav className="topnav-tabs" role="tablist" aria-label="Visões">
        <button
          type="button"
          role="tab"
          aria-selected={activeTab === 'graph'}
          className={`topnav-tab ${activeTab === 'graph' ? 'topnav-tab--active' : ''}`}
          onClick={() => onTabChange('graph')}
        >
          <GitFork size={14} aria-hidden="true" />
          <span>Live Graph</span>
          <span
            className={`count-pill ${
              blockedCount > 0
                ? 'count-pill--alert'
                : workingCount > 0
                  ? 'count-pill--running'
                  : 'count-pill--zero'
            }`}
          >
            {workingCount + blockedCount}
          </span>
        </button>

        <button
          type="button"
          role="tab"
          aria-selected={activeTab === 'inbox'}
          className={`topnav-tab ${activeTab === 'inbox' ? 'topnav-tab--active' : ''}`}
          onClick={() => onTabChange('inbox')}
        >
          <Inbox size={14} aria-hidden="true" />
          <span>Inbox</span>
          <span className={`count-pill ${inboxAlertCount > 0 ? 'count-pill--alert' : 'count-pill--zero'}`}>
            {inboxAlertCount}
          </span>
        </button>
      </nav>

      <div className="topbar__actions">
        <button
          type="button"
          className="sync-button"
          disabled={syncing}
          onClick={onSync}
          title="Sincronizar GitHub Issues e Draft Releases"
        >
          <RefreshCw size={12} className={syncing ? 'spin' : undefined} aria-hidden="true" />
          <span>{syncing ? 'Sincronizando...' : 'GitHub Sync'}</span>
        </button>
      </div>
    </header>
  );
}
