import React, { useEffect, useMemo, useState } from 'react';
import { url } from '../base-path';
import { API } from '../../shared/api-paths';
import { PersonaMenu } from './Personas';
import { Modal } from './Modal';
import { SESSION_TAB_LIMIT_DEFAULT, SESSION_TAB_LIMIT_MAX, SESSION_TAB_LIMIT_MIN } from '../../shared/settings';
import type { SessionInfo } from '../types';
import { apiJSON, apiSend } from '../api';

export type ViewId = 'status' | 'sessions' | 'chat' | 'settings' | 'tasks' | 'issues' | 'tools' | 'edits' | 'users' | 'user';

const VIEW_LABELS: Record<ViewId, string> = {
  status: 'Status',
  sessions: 'Sessions',
  chat: 'Chat',
  settings: 'Settings',
  tasks: 'Tasks',
  issues: 'Issues',
  tools: 'Tools',
  user: 'User',
  edits: 'Files',
  users: 'Users',
};

interface HeaderProps {
  /** compacting flag of the viewed session */
  sessionState?: { compacting?: boolean };
  statusType: string;
  statusText: string;
  sessionId: string | null;
  sessionName: string | null;
  activeView: ViewId;
  onViewChange: (view: ViewId) => void;
  /** Sessions ordered by recent activity; the selected one is the first tab */
  runningSessions?: SessionInfo[];
  /** Tab cap (1-20, default 8); pinned sessions remain visible beyond it. */
  sessionTabLimit?: number;
  pinnedSessionFiles?: string[];
  onTogglePinnedSession?: (session: SessionInfo) => void;
  /** Receive a fresh sessions list (e.g. after deleting a tab's session) */
  onSessionsRefreshed?: (sessions: SessionInfo[]) => void;
  /** false until the first sessions list arrives */
  sessionsLoaded?: boolean;
  onRunningSessionClick?: (sessionId: string) => void;
  /** Opens the new-session form (Sessions view, 'new' tab) */
  onNewSession?: () => void;
  isActive?: boolean;
  /** Admin-only views (e.g. Users) are only rendered for this role */
  userRole?: string | null;
  /** Unacknowledged issues shown as a badge on the Issues view */
  issueBadge?: number;
  /** Persona bound to the active session (header menu) */
  persona?: { id: string; name: string } | null;
  onPersonaChange?: (persona: { id: string; name: string } | null) => void;
  /** Active admin impersonation — shows the warning pill + stop modal */
  impersonating?: { admin: string; target: string } | null;
  /** False for shared-session participants (owner-only menu/actions hidden) */
  isOwner?: boolean;
  username?: string | null;
}

const shortName = (name: string) => (name.length > 64 ? name.slice(0, 62) + '…' : name);

export const Header: React.FC<HeaderProps> = ({
  statusType,
  statusText,
  sessionId,
  sessionName,
  activeView,
  onViewChange,
  runningSessions,
  sessionTabLimit = 8,
  pinnedSessionFiles,
  onTogglePinnedSession,
  onSessionsRefreshed,
  sessionsLoaded = true,
  onRunningSessionClick,
  onNewSession,
  userRole,
  issueBadge = 0,
  persona,
  onPersonaChange,
  impersonating,
  isOwner = true,
  username = null,
}) => {
  const [showImpersonation, setShowImpersonation] = useState(false);
  const [stoppingImpersonation, setStoppingImpersonation] = useState(false);
  const [impersonationError, setImpersonationError] = useState('');

  const stopImpersonation = async () => {
    setStoppingImpersonation(true);
    setImpersonationError('');
    try {
      await apiSend(API.auth.impersonate, 'DELETE');
      // Every view, session list and setting belongs to another user now —
      // start over from the root so nothing from the target stays on screen.
      window.location.assign(url('/'));
    } catch (err: any) {
      setImpersonationError(err?.message || 'Failed to stop impersonation');
      setStoppingImpersonation(false);
    }
  };

  // Full UUID for unnamed sessions — CSS (ellipsis) does the truncation
  const displayName = sessionName
    ? shortName(sessionName)
    : (sessionId || 'session');
  const dotClass = statusType === 'connected' ? 'green' : statusType === 'streaming' ? 'yellow' : statusType === 'disconnected' ? 'red' : 'gray';
  // Per-view badges; the collapsed menu surfaces their total, so nothing that
  // needs attention hides behind the dropdown.
  const badges: Partial<Record<ViewId, number>> = { issues: issueBadge };
  const menuBadge = Object.values(badges).reduce((sum, n) => sum + (n || 0), 0);

  const availableTabs = useMemo(() => runningSessions ?? [], [runningSessions]);

  // Keep running sessions ahead of idle history when choosing the capped set,
  // then display that set by most recent activity. The selected session is
  // guaranteed a slot. Selected session: exact id, then legacy-alias prefix
  // (id drift on resume), then name equality (reheaded sessions lose the link).
  const selectedEntry = useMemo(() => (sessionId
    ? availableTabs.find((s) => s.id === sessionId)
      ?? availableTabs.find((s) => sessionId.startsWith(s.id))
      ?? (sessionName ? availableTabs.find((s) => s.sessionName === sessionName) : undefined)
    : undefined)
    ?? { sessionFile: '', cwd: null, createdAt: 0, lastActivity: 0, parentSession: null, id: sessionId ?? '', sessionName: sessionName ?? null, active: false }, [availableTabs, sessionId, sessionName]);
  const pinnedSet = useMemo(() => new Set(pinnedSessionFiles ?? []), [pinnedSessionFiles]);
  const tabCap = Number.isFinite(sessionTabLimit)
    ? Math.max(SESSION_TAB_LIMIT_MIN, Math.min(SESSION_TAB_LIMIT_MAX, Math.floor(sessionTabLimit)))
    : SESSION_TAB_LIMIT_DEFAULT;
  const tabs = useMemo(() => {
    if (availableTabs.length === 0) return [];
    const byName = (a: SessionInfo, b: SessionInfo) =>
      (a.sessionName || a.id).localeCompare(b.sessionName || b.id, undefined, { sensitivity: 'base' }) || a.id.localeCompare(b.id);
    const pinned = availableTabs.filter((s) => pinnedSet.has(s.sessionFile)).sort(byName);
    const active = availableTabs.filter((s) => s.active && !pinnedSet.has(s.sessionFile)).sort(byName);
    const inactive = availableTabs
      .filter((s) => !s.active && !pinnedSet.has(s.sessionFile))
      .sort((a, b) => b.lastActivity - a.lastActivity || byName(a, b));
    const remaining = Math.max(0, tabCap - pinned.length);
    const activeShown = active.slice(0, remaining);
    const inactiveShown = inactive.slice(0, Math.max(0, remaining - activeShown.length));
    const recent = [...activeShown, ...inactiveShown];
    const isSelected = (s: SessionInfo) => s === selectedEntry || s.id === sessionId || !!sessionId?.startsWith(s.id);
    if (sessionId && !pinned.some(isSelected) && !recent.some(isSelected)) {
      if (recent.length >= remaining && recent.length > 0) recent[recent.length - 1] = selectedEntry;
      else recent.push(selectedEntry);
    }
    return [...pinned, ...recent];
  }, [availableTabs, selectedEntry, sessionId, tabCap, pinnedSet]);

  // Ctrl+Shift + digit (1..9) jumps to that session tab; digits beyond the
  // rendered tabs do nothing. (Alt/opt is reserved for typing special
  // characters on many layouts.)
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (!e.ctrlKey || !e.shiftKey || e.altKey || e.metaKey) return;
      const m = /^Digit([1-9])$/.exec(e.code);
      if (!m) return;
      const target = tabs[Number(m[1]) - 1];
      if (!target?.id) return;
      e.preventDefault();
      if (target === selectedEntry || target.id === sessionId) onViewChange('chat');
      else if (onRunningSessionClick) onRunningSessionClick(target.id);
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [tabs, selectedEntry, sessionId, onViewChange, onRunningSessionClick]);

  const tabLabel = (s: SessionInfo) =>
    s.sessionName ? shortName(s.sessionName) : (s.id || displayName);
  const tabDot = (s: SessionInfo, selected: boolean) => {
    if (statusType === 'disconnected') return 'red';
    if (selected) return dotClass;
    if (s.compacting) return 'blue';
    if (!s.active) return 'gray';
    return s.streaming ? 'yellow' : 'amber';
  };

  const renderPinToggle = (session: SessionInfo) => {
    if (!onTogglePinnedSession || !session.sessionFile) return null;
    const pinned = pinnedSet.has(session.sessionFile);
    const name = session.sessionName || session.id;
    return (
      <button
        type="button"
        className={`session-tab-pin${pinned ? ' pinned' : ''}`}
        aria-label={`${pinned ? 'Unpin' : 'Pin'} session ${name}`}
        aria-pressed={pinned}
        onClick={(e) => { e.stopPropagation(); onTogglePinnedSession(session); }}
      >
        <i className="fa-solid fa-thumbtack session-tab-pin-icon" aria-hidden="true" />
      </button>
    );
  };

  // Users management is admin-only
  // Status opens from the status badge and Sessions from the context bar, so
  // neither needs a slot in this menu. Alphabetical by label.
  const viewIds: ViewId[] = ['chat', 'issues', 'settings', 'tasks', 'tools', 'user'];
  if (isOwner) viewIds.push('edits');
  if (userRole === 'admin') viewIds.push('users');
  viewIds.sort((a, b) => VIEW_LABELS[a].localeCompare(VIEW_LABELS[b]));

  return (
    <>
      <div className="chrome-top">
        <header className="chrome-header">
          {/* Mobile: the header stays in the bar, so the menu toggle lives here
              and the bar title takes the room the actions leave over. */}
          <button className="chrome-menu-btn" data-chrome-toggle aria-label="Open menu" aria-expanded="false">
            <i className="fa-solid fa-bars" aria-hidden="true" />
          </button>
          <a className="chrome-brand" href={url('/')}>
            <img className="chrome-logo" src={url('/logo.svg')} alt="" />
            <span className="chrome-brand-text">autere</span>
          </a>
          <span className="chrome-bar-title">{displayName}</span>
          <div className="chrome-actions">
            <button
              type="button"
              className={`status-badge status-badge--action status-${statusType}`}
              onClick={() => { if (activeView !== 'status') onViewChange('status'); }}
              aria-current={activeView === 'status' ? 'page' : undefined}
              data-tooltip="Open the status page"
            >
              <span className={`connection-dot dot-${dotClass}`} />
              {statusText}
            </button>
            {impersonating && (
              <button
                type="button"
                className="status-badge status-badge--action impersonation-badge"
                onClick={() => { setImpersonationError(''); setShowImpersonation(true); }}
                aria-label={`Impersonating ${impersonating.target}`}
                data-testid="impersonation-badge"
              >
                <i className="fa-solid fa-triangle-exclamation" aria-hidden="true" />
                Impersonating {impersonating.target}
              </button>
            )}
            <div className="dropdown">
              <button
                className="chrome-action dropdown-toggle view-menu-toggle"
                aria-label="Change view"
                data-dropdown-toggle
                aria-expanded="false"
              >
                <span className="view-menu-label">{VIEW_LABELS[activeView]}</span>
                <i className="fa-solid fa-chevron-down view-menu-icon" aria-hidden="true" />
                {menuBadge > 0 && (
                  <span className="badge danger view-badge" aria-label={`${menuBadge} unacknowledged`}>
                    {menuBadge > 99 ? '99+' : menuBadge}
                  </span>
                )}
              </button>
              <div className="dropdown-menu view-menu-dropdown">
                {viewIds.map((id) => (
                  <button
                    key={id}
                    className={`dropdown-item view-menu-item${activeView === id ? ' is-active active' : ''}`}
                    aria-current={activeView === id ? 'page' : undefined}
                    onClick={(e) => {
                      // aurora closes the dropdown on outside clicks only, so a
                      // chosen view closes it itself.
                      e.currentTarget.closest('.dropdown')?.classList.remove('is-open');
                      if (id !== activeView) onViewChange(id);
                    }}
                  >
                    {VIEW_LABELS[id]}
                    {(badges[id] ?? 0) > 0 && (
                      <span className="badge danger view-badge">{badges[id]! > 99 ? '99+' : badges[id]}</span>
                    )}
                  </button>
                ))}
              </div>
            </div>
          </div>
        </header>

        <div className="chrome-nav-region">
          <button className="chrome-drawer-close" data-chrome-close aria-label="Close menu"><i className="fa-solid fa-xmark" aria-hidden="true" /></button>
          <div className="chrome-context">
            <div className="chrome-context-main">
              <h1 className="chrome-context-title">
                <button
                  type="button"
                  className="chrome-context-title-link"
                  onClick={() => onViewChange('chat')}
                  data-tooltip="Open this session's chat"
                >
                  {displayName}
                </button>
              </h1>
              <p className="chrome-context-desc">{VIEW_LABELS[activeView]}</p>
            </div>
            <div className="chrome-context-actions">
              {isOwner && <PersonaMenu persona={persona} onChange={onPersonaChange} />}
              <button
                type="button"
                className="btn btn-sm"
                aria-current={activeView === 'sessions' ? 'page' : undefined}
                onClick={() => { if (activeView !== 'sessions') onViewChange('sessions'); }}
              >
                Sessions
              </button>
              {onNewSession && (
                <button type="button" className="btn btn-sm btn-primary" onClick={onNewSession}>
                  <i className="fa-solid fa-plus" aria-hidden="true" /> New session
                </button>
              )}
            </div>
          </div>

          <nav className="chrome-nav session-tabs" aria-label="Sessions">
            {!sessionsLoaded && <span className="chrome-tab session-tabs-loading">Loading sessions…</span>}
            {tabs.map((s, ti) => {
              const label = tabLabel(s);
              const fullName = s.sessionName || s.id;
              const selected = s === selectedEntry;
              const pinned = pinnedSet.has(s.sessionFile);
              return (
                <div key={s.sessionFile || s.id} className={`session-tab-item${selected ? ' is-active selected' : ''}${pinned ? ' pinned' : ''}`} data-tooltip={fullName}>
                  <button
                    type="button"
                    className="chrome-tab session-tab"
                    aria-current={selected ? 'page' : undefined}
                    aria-label={`${fullName}${ti < 9 ? ` (Ctrl+Shift+${ti + 1})` : ''}`}
                    onClick={() => (selected ? onViewChange('chat') : onRunningSessionClick?.(s.id))}
                  >
                    <span className={`connection-dot dot-${tabDot(s, selected)}`} />
                    <span className="chrome-tab-text">{label}</span>
                  </button>
                  {renderPinToggle(s)}
                  {!selected && !s.streaming && !s.compacting && (isOwner || !(s.shared && s.owner && s.owner !== username)) && (
                    <button
                      type="button"
                      className="session-tab-close"
                      aria-label={`Delete session ${s.sessionName || s.id}`}
                      onClick={async () => {
                        if (!window.confirm(`Delete session "${label}"? It will be moved to deleted-sessions.`)) return;
                        try {
                          await apiSend(API.sessions.item(s.id), 'DELETE');
                          onSessionsRefreshed?.(await apiJSON(API.sessions.list));
                        } catch {}
                      }}
                    >
                      <i className="fa-solid fa-xmark session-tab-close-icon" aria-hidden="true" />
                    </button>
                  )}
                </div>
              );
            })}
          </nav>
        </div>
      </div>

      <div className="chrome-scrim" data-chrome-close />

      {impersonating && (
        <Modal open={showImpersonation} onClose={() => { if (!stoppingImpersonation) setShowImpersonation(false); }} className="modal-impersonation">
          <div className="modal-header">
            <h3>Impersonation active</h3>
            <button className="modal-close" onClick={() => setShowImpersonation(false)} disabled={stoppingImpersonation}>
              <i className="fa-solid fa-xmark" aria-hidden="true" />
            </button>
          </div>
          <div className="modal-body">
            <div className="alert warning">
              You are acting as <strong>{impersonating.target}</strong>. Everything you see and change belongs to that user.
            </div>
            <div className="detail-row">
              <span className="detail-key">Original user</span>
              <span className="detail-val">{impersonating.admin}</span>
            </div>
            <div className="detail-row">
              <span className="detail-key">Current user</span>
              <span className="detail-val">{impersonating.target}</span>
            </div>
            {impersonationError && <div className="login-error visible">{impersonationError}</div>}
            <div className="btn-group">
              <button type="button" className="btn btn-warning" onClick={stopImpersonation} disabled={stoppingImpersonation}>
                {stoppingImpersonation ? 'Stopping…' : 'Stop impersonating'}
              </button>
              <button type="button" className="btn" onClick={() => setShowImpersonation(false)} disabled={stoppingImpersonation}>
                Cancel
              </button>
            </div>
          </div>
        </Modal>
      )}
    </>
  );
};
