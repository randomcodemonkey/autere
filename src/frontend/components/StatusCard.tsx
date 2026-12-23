import React, { useState, useEffect } from 'react';
import { AgentCard } from './AgentCard';
import { API } from '../api-paths';
import { apiJSON } from '../api';
import type {
  SessionStats,
  ExtensionInfo,
  AvailableModel,
} from '../types';

interface StatusCardProps {
  statusType: string;
  /** SSE connection — a (re)connect means the backend may have restarted */
  connected: boolean;
  /** Viewed pi process start time — changes when the process is respawned */
  sessionStartedAt: number | null;
  // Stats / cards
  messageCount: number;
  requestCount: number;
  stats: SessionStats;
  extensions: ExtensionInfo[];
  models: AvailableModel[];
  activeModelId: string | null;
  /** Active model's provider — feeds the Usage card's AIC-vs-$ display */
  modelProvider?: string | null;
  onModelsFetched: (models: AvailableModel[]) => void;
  /** Persona bound to the active session */
  /** False = the viewed session has no live pi process (idle, disk-only) */
  sessionActive?: boolean;
  /** False for shared-session participants (owner-only actions hidden) */
  isOwner?: boolean;
  /** Spawns the session's pi process (the "Load" click on an idle session) */
  onActivateSession?: () => void;
  /** Compact-context action, shown in the Usage card */
  onCompact?: () => void;
  compacting?: boolean;
  /** Abort the running operation — shown in the Usage card */
  onAbort?: () => void;
  /** Abort a running compaction — shown in the Usage card while compacting */
  onAbortCompaction?: () => void;
  isStreaming?: boolean;
  // System / user
  username: string | null;
  userRole: string | null;
  restarting: boolean;
  restartingBackend: boolean;
  onRestart: () => void;
  onRestartBackend: () => void;
  onLogout: () => void;
}

interface UptimeInfo {
  autereStartedAt: number | null;
  piStartedAt: number | null;
  piVersion?: string;
}

const EMPTY_UPTIME: UptimeInfo = { autereStartedAt: null, piStartedAt: null };

// Build id injected by Vite (see vite.config.ts define) — an ISO timestamp
// of the build. Shown in the System card so a client can verify which UI
// version it is running; formatted client-side into the viewer's timezone.
declare const __BUILD_ID__: string;
function formatBuildId(): string {
  // Component tests mount the source without Vite's define — fall back
  if (typeof __BUILD_ID__ === 'undefined') return 'dev';
  const d = new Date(__BUILD_ID__);
  return isNaN(d.getTime()) ? __BUILD_ID__ : d.toLocaleString(undefined, { dateStyle: 'short', timeStyle: 'medium' });
}

declare const __APP_VERSION__: string;
function formatAppVersion(): string {
  if (typeof __APP_VERSION__ === 'undefined') return 'dev';
  return __APP_VERSION__;
}

function formatUptime(startedAt: number | null, now: number): string {
  if (!startedAt) return '—';
  let s = Math.max(0, Math.floor((now - startedAt) / 1000));
  const d = Math.floor(s / 86400); s -= d * 86400;
  const h = Math.floor(s / 3600); s -= h * 3600;
  const m = Math.floor(s / 60); s -= m * 60;
  if (d > 0) return `${d}d ${h}h ${m}m`;
  if (h > 0) return `${h}h ${m}m ${s}s`;
  if (m > 0) return `${m}m ${s}s`;
  return `${s}s`;
}


export const StatusCard: React.FC<StatusCardProps> = ({

  statusType,
  connected,
  sessionStartedAt,
  messageCount,
  requestCount,
  stats,
  extensions,
  models,
  activeModelId,
  modelProvider,
  onModelsFetched,
  sessionActive = true,
  isOwner = true,
  onActivateSession,
  onCompact,
  compacting,
  onAbort,
  onAbortCompaction,
  isStreaming,
  username,
  userRole,
  restarting,
  restartingBackend,
  onRestart,
  onRestartBackend,
  onLogout,
}) => {
  const isAdmin = userRole === 'admin';

  // ── Uptime (fetched on mount / reconnect / pi restart, ticked locally) ──
  // No poll: the two timestamps only change when autere or the pi process
  // restarts, and both of those are visible as an SSE transition here.
  const [uptime, setUptime] = useState<UptimeInfo>(EMPTY_UPTIME);
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    if (!connected) return;
    let cancelled = false;
    apiJSON<UptimeInfo>(API.status)
      .then((data) => {
        if (!cancelled && data) {
          setUptime(data);
          setNow(Date.now());
        }
      })
      .catch((err) => console.error('Failed to fetch status:', err));
    return () => { cancelled = true; };
  }, [connected, sessionStartedAt]);
  useEffect(() => {
    const tick = setInterval(() => setNow(Date.now()), 1000);
    return () => clearInterval(tick);
  }, []);

  return (
    <>
      {/* Idle session: no pi process — offer to load one instead of the
          live agent cards (which would show misleading zeros). */}
      {!sessionActive && (
        <div className="card status-card-inactive">
          <span>Inactive session — the pi process is not running.</span>
          {isOwner && <button className="btn btn-primary" onClick={onActivateSession}>Load status</button>}
        </div>
      )}
      {sessionActive && (
      /* Agent: Model / Extensions / Tools / Usage grouped in one card */
      <AgentCard
        models={models}
        activeModelId={activeModelId}
        onModelsFetched={onModelsFetched}
        messageCount={messageCount}
        requestCount={requestCount}
        stats={stats}
        modelProvider={modelProvider}
        extensions={extensions}
        onCompact={isOwner ? onCompact : undefined}
        compactDisabled={compacting || statusType !== 'connected'}
        compacting={compacting}
        onAbort={isOwner ? onAbort : undefined}
        onAbortCompaction={isOwner ? onAbortCompaction : undefined}
        isStreaming={isStreaming}
      />
      )}

      {/* User / System */}
      <div className="card status-card-system">
        <div className="card-header">
          <span className="card-title">System</span>
        </div>
        <div className="status-card-body">
        <div className="modal-user-info">
          <span className="modal-username">{username || '—'}</span>
          {userRole && <span className="badge">{userRole}</span>}
        </div>
        <div className="modal-uptime-row">
          <span className="modal-uptime-label">pi uptime</span>
          <span className="modal-uptime-value">{formatUptime(uptime.piStartedAt, now)}</span>
        </div>
        <div className="modal-uptime-row">
          <span className="modal-uptime-label">autere uptime</span>
          <span className="modal-uptime-value">{formatUptime(uptime.autereStartedAt, now)}</span>
        </div>
        <div className="modal-uptime-row">
          <span className="modal-uptime-label">pi version</span>
          <span className="modal-uptime-value">{uptime.piVersion || '—'}</span>
        </div>
        <div className="modal-uptime-row">
          <span className="modal-uptime-label">autere version</span>
          <span className="modal-uptime-value">{formatAppVersion()}</span>
        </div>
        <div className="modal-uptime-row">
          <span className="modal-uptime-label">UI build</span>
          <span className="modal-uptime-value">{formatBuildId()}</span>
        </div>
        <div className="status-card-system-actions">
          <button className="btn" onClick={() => window.location.reload()}><i className="fa-solid fa-rotate-left" aria-hidden="true" /> Reload UI</button>
          <button className="btn" onClick={onLogout}><i className="fa-solid fa-arrow-right-from-bracket" aria-hidden="true" /> Logout</button>
          {isOwner && (
            <button className="btn btn-danger" onClick={onRestart} disabled={restarting}><i className="fa-solid fa-arrows-rotate" aria-hidden="true" /> {restarting ? 'Restarting…' : 'Restart PI'}</button>
          )}
          {isAdmin && (
            <button className="btn btn-danger" onClick={onRestartBackend} disabled={restartingBackend}><i className="fa-solid fa-arrows-rotate" aria-hidden="true" /> {restartingBackend ? 'Restarting…' : 'Restart Autere'}</button>
          )}
        </div>
        </div>
      </div>
    </>
  );
};
