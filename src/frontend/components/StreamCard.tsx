import React, { useEffect, useLayoutEffect, useRef, useState, useCallback, useMemo } from 'react';
import { API } from '../api-paths';
import type { StreamMessage, AvailableModel, PendingQueueEntry } from '../types';
import { ChatMessage } from './ChatMessage';
import { ChatInput } from './ChatInput';
import { ChatSearchModal } from './ChatSearchModal';
import { getStored, setStored } from '../storage';
import { apiJSON, apiSend } from '../api';

interface StreamCardProps {
  messages: StreamMessage[];
  isStreaming: boolean;
  compacting?: boolean;
  onNewSession: () => void;
  onGoToView?: (view: 'settings' | 'tasks' | 'files') => void;
  /** /model <name> — change the active model (AppPage resolves + PUTs) */
  onSetModel?: (name: string) => void;
  /** /persona <name> — bind a persona to the viewed session */
  onSetPersona?: (name: string) => void;
  /** Model ids for slash-command tab completion */
  modelNames?: string[];
  onCompact?: () => void;
  /** Abort the running turn (the chat view owns no status card any more) */
  onAbort?: () => void;
  onCommandError?: (message: string) => void;
  steerPending?: number;
  followUpPending?: number;
  steerQueue?: PendingQueueEntry[];
  followUpQueue?: PendingQueueEntry[];
  onModifyPending?: (id: string, newText: string, type: 'steer' | 'followUp') => Promise<boolean>;
  model?: { provider: string; id: string; name: string } | null;
  models?: AvailableModel[];
  onModelsFetched?: (models: AvailableModel[]) => void;
  /** Called after a successful send (for optimistic user-message display) */
  onSent?: (text: string, type: 'prompt' | 'steer' | 'followUp', sessionId?: string | null, id?: string) => void;
  /** Cancel a queued (steer/follow-up) message by id */
  onCancelPending?: (id: string, text?: string) => Promise<boolean>;
  /** Active session id — passed to ChatInput for draft persistence */
  sessionId?: string | null;
  /** pi session title (pi's /name); shown next to the card title when set */
  sessionName?: string | null;
  /** False for shared-session participants (owner-only controls hidden) */
  isOwner?: boolean;
  /** True when the session is shared (people chat button visible) */
  shared?: boolean;
  currentUser?: string | null;
  /** Scope asset URLs to this session's owner when viewing a share */
  assetSessionId?: string | null;
}

/** Truncation limits per role (characters), for non-edit messages */
const TRUNC_LEN: Record<string, number> = {
  toolResult: 128,
  // Same threshold while the call streams: a longer final result would
  // otherwise arrive collapsed right after the expanded partial (flash).
  toolCall: 128,
  thinking: 128,
  system: Number.MAX_SAFE_INTEGER,
  default: 2048,
};

/** Collapse edit diffs longer than this many diff rows */
const EDIT_COLLAPSE_ROWS = 12;

export const StreamCard: React.FC<StreamCardProps> = ({ messages, isStreaming, compacting, onNewSession, onGoToView, onSetModel, onSetPersona, modelNames, onCompact, onAbort, onCommandError, steerPending, followUpPending, steerQueue, followUpQueue, model, models, onModelsFetched, onSent, onCancelPending, onModifyPending, sessionId, sessionName, isOwner = true, shared = false, currentUser, assetSessionId }) => {
  const boxRef = useRef<HTMLDivElement>(null);
  const sessionLabel = (sessionName ?? '').trim();
  const [searchOpen, setSearchOpen] = useState(false);
  const [filters, setFilters] = useState({
    thinking: getStored('autere-filter-thinking') !== 'off',
    toolResult: getStored('autere-filter-toolResult') !== 'off',
    edit: getStored('autere-filter-edit') !== 'off',
  });

  // Generate a stable key based on message content, not array index
  const getKey = useCallback((msg: StreamMessage, idx: number): string => {
    // Prefer the stable backend-assigned id: it survives text changes,
    // entry insertions/removals and buffer trimming — so React keeps the
    // component instance (expansion state, scroll anchoring) intact.
    if (msg.id) return msg.id;
    if (msg.streaming) {
      return `streaming-${msg.role}-${idx}`;
    }
    // STABLE across text changes: keying on the text hash would remount the
    // DOM node whenever the text changes (stream finalize), which breaks the
    // browser's scroll anchoring — the content the user is reading jumps
    // away from their scroll position.
    const ts = msg.timestamp || 0;
    if (ts) return `msg-${msg.role}-${ts}-${idx}`;
    const text = msg.text || '';
    let hash = 0;
    for (let i = 0; i < Math.min(text.length, 200); i++) {
      hash = ((hash << 5) - hash + text.charCodeAt(i)) | 0;
    }
    return `msg-${msg.role}-${hash}-${idx}`;
  }, []);

  // Filter messages: skip empty non-streaming entries, and apply user filters
  const filteredMessages = messages.filter((msg) => {
    // Skip empty finalized messages (image-only messages still render)
    if (!msg.streaming && !msg.text?.trim() && !(msg.images && msg.images.length > 0) && !msg.file) return false;
    if (msg.role === 'thinking' && !filters.thinking) return false;
    if ((msg.role === 'toolResult' || msg.role === 'toolCall') && !filters.toolResult) return false;
    if (msg.role === 'edit' && !filters.edit) return false;
    return true;
  });

  // Autoscroll: track if user is at bottom
  const isAtBottomRef = useRef(true);
  const programmaticScrollRef = useRef(false);
  // Alphabetical everywhere models are listed; the pi default (first enabled
  // model, flagged by the backend) is marked so a new session's model is obvious.
  const modelsList = useMemo(
    () => [...(models || [])].sort((a, b) => (a.name || a.id).localeCompare(b.name || b.id)),
    [models],
  );
  const modelLabel = model ? model.name || model.id : '\u2014';
  const modelValue = model ? `${model.provider}/${model.id}` : '';
  // A session model can carry a provider the catalog does not know (a session
  // written by another env, a model saved before a provider rename). A select
  // with no matching option would silently show the first one, so the current
  // model is always offered.
  const modelChoices = useMemo(() => {
    if (!model) return modelsList;
    const known = modelsList.some((m) => m.provider === model.provider && m.id === model.id);
    return known ? modelsList : [{ ...model, isDefault: false }, ...modelsList];
  }, [modelsList, model]);

  // Fetch while the list is empty — the backend serves the scoped catalog for
  // idle sessions, but a mount may race a spawn. A lone 'unknown' placeholder
  // also counts as missing: pi's availability refresh can leave only the
  // current-model entry cached, and length===0 guards would skip it forever.
  const loadModels = useCallback(() => {
    const onlyUnknown = modelsList.length === 1 && modelsList[0].id === 'unknown';
    if (modelsList.length === 0 || onlyUnknown) {
      const q = sessionId ? `?sessionId=${encodeURIComponent(sessionId)}` : '';
      apiJSON<any[]>(`${API.session.models}${q}`)
        .then((list) => { if (list?.length > 0) onModelsFetched?.(list); })
        .catch(() => {});
    }
  }, [modelsList, onModelsFetched, sessionId]);
  // Once on mount, so the list is populated before the field is first opened.
  useEffect(() => { loadModels(); }, []); // eslint-disable-line react-hooks/exhaustive-deps

  const selectModel = useCallback(async (provider: string, modelId: string) => {
    try {
      await apiSend(API.session.model, 'PUT', { provider, modelId, sessionId });
    } catch (err: any) {
      onCommandError?.(err.message || 'Failed to change model');
    }
  }, [onCommandError, sessionId]);

  // Button appears whenever the user is scrolled up: "Scroll to bottom" by
  // default, switching to "New messages" when content arrives while away.
  const [showScrollButton, setShowScrollButton] = useState(false);
  const [hasNewContent, setHasNewContent] = useState(false);

  // Scroll anchor for reading-history mode: what the user was reading and
  // its offset from the box top (set in handleScroll, applied below).
  const scrollAnchorRef = useRef<{ key: string; offset: number } | null>(null);

  // Scroll to bottom on initial load
  useEffect(() => {
    const box = boxRef.current;
    if (box) {
      programmaticScrollRef.current = true;
      box.scrollTop = box.scrollHeight;
    }
  }, []);

  // Images expand asynchronously AFTER the message-update autoscroll has run
  // (an <img> has no height until it loads), which would leave the chat
  // scrolled to only part of the image. Listen for load events (capture
  // phase — load doesn't bubble) and re-stick to the bottom if we were there.
  useEffect(() => {
    const box = boxRef.current;
    if (!box) return;
    const onLoad = () => {
      if (isAtBottomRef.current) {
        programmaticScrollRef.current = true;
        box.scrollTop = box.scrollHeight;
      }
    };
    box.addEventListener('load', onLoad, true);
    return () => box.removeEventListener('load', onLoad, true);
  }, []);

  // Keep the chat pinned to the bottom when the box RESIZES — e.g. focusing
  // the chat input expands it and shrinks this box, which would otherwise
  // leave the view scrolled up by the height delta.
  useEffect(() => {
    const box = boxRef.current;
    if (!box || typeof ResizeObserver === 'undefined') return;
    let lastHeight = box.clientHeight;
    const ro = new ResizeObserver(() => {
      if (box.clientHeight === lastHeight) return;
      lastHeight = box.clientHeight;
      if (isAtBottomRef.current) {
        programmaticScrollRef.current = true;
        box.scrollTop = box.scrollHeight;
      }
    });
    ro.observe(box);
    return () => ro.disconnect();
  }, []);

  // Auto-scroll when messages change, but only if user is at bottom
  // NOTE: the messages array is rebuilt by the parent on every render (e.g.
  // `[...streamHistory, ...pendingUser]`), so it changes REFERENCE even when
  // no message content changed (periodic stats/status SSE updates). Without
  // the content-signature check below, scrolling up + any no-op update
  // flipped the label to "New messages" with nothing actually new.
  const lastContentSigRef = useRef<string | null>(null);
  useLayoutEffect(() => {
    const box = boxRef.current;
    const last = messages[messages.length - 1];
    const sig = `${messages.length}:${last?.id ?? ''}:${last?.role ?? ''}:${(last?.text || '').length}:${last?.images?.length ?? 0}`;
    const contentChanged = sig !== lastContentSigRef.current;
    lastContentSigRef.current = sig;
    if (box && isAtBottomRef.current) {
      programmaticScrollRef.current = true;
      box.scrollTop = box.scrollHeight;
    } else if (box && !isAtBottomRef.current) {
      // Reading-history mode: re-pin the anchored message to the offset the
      // user left it at, so arriving messages/thinking blocks/tool calls
      // growing above or below never shift the text they're reading.
      const a = scrollAnchorRef.current;
      if (a) {
        const el = box.querySelector(`[data-msg-key='${CSS.escape(a.key)}']`) as HTMLElement | null;
        if (el) {
          const delta = el.getBoundingClientRect().top - box.getBoundingClientRect().top - a.offset;
          if (Math.abs(delta) > 1) {
            programmaticScrollRef.current = true;
            box.scrollTop += delta;
          }
        }
      }
      if (contentChanged) setHasNewContent(true);
    }
  }, [messages, isStreaming]);

  // Track user scroll position
  const handleScroll = useCallback(() => {
    // Ignore scroll events from our own programmatic scrolls
    if (programmaticScrollRef.current) {
      programmaticScrollRef.current = false;
      return;
    }
    const box = boxRef.current;
    if (!box) return;
    const threshold = 40;
    const atBottom = box.scrollHeight - box.scrollTop - box.clientHeight < threshold;
    isAtBottomRef.current = atBottom;
    // Show as soon as the user is scrolled up; label upgrades to
    // "New messages" when content arrives while they're away.
    setShowScrollButton(!atBottom);
    if (atBottom) {
      setHasNewContent(false);
      scrollAnchorRef.current = null;
    } else {
      // Remember which message the user is reading: the last (bottom-most)
      // child pinned at or above the viewport's top edge, and its offset
      // from the box top. After content updates we re-pin this element to
      // the same offset (see useLayoutEffect) so the message under the
      // user's eyes never moves, no matter what arrives.
      const boxRect = box.getBoundingClientRect();
      const kids = Array.from(box.children) as HTMLElement[];
      // Bottom-most child pinned at/above the box's (padded) top edge; at
      // scrollTop ~0 no child crosses the edge (box padding), fall back to
      // the first child so full-top reading anchors too.
      let anchor: HTMLElement | null = null;
      for (const el of kids) {
        if (el.getBoundingClientRect().top <= boxRect.top + 1) anchor = el;
        else break;
      }
      anchor = anchor ?? kids[0] ?? null;
      // Anchor by the element's stable data-msg-key: React may remount the
      // node on updates (message-list rebuilds), so a live element ref
      // would go stale; key-based lookup survives remounts.
      if (anchor?.dataset?.msgKey) {
        scrollAnchorRef.current = { key: anchor.dataset.msgKey, offset: anchor.getBoundingClientRect().top - boxRect.top };
      }
    }
  }, []);

  // Scroll to bottom and resume autoscroll
  const scrollToBottom = useCallback(() => {
    const box = boxRef.current;
    if (box) {
      isAtBottomRef.current = true;
      setHasNewContent(false);
      setShowScrollButton(false);
      box.scrollTop = box.scrollHeight;
    }
  }, []);

  const toggleFilter = useCallback((filter: 'thinking' | 'toolResult' | 'edit') => {
    setFilters((prev) => {
      const next = { ...prev, [filter]: !prev[filter] };
      setStored('autere-filter-' + filter, next[filter] ? 'on' : 'off');
      return next;
    });
    // Filtering changes which messages are rendered (and their offsets);
    // without this the chat can end up mid-scroll. Always go back to the
    // latest message after touching the toggles.
    requestAnimationFrame(() => scrollToBottom());
  }, [scrollToBottom]);

  return (
    <div className={`card stream-card${isStreaming ? ' working' : ''}`}>
      <div className="card-title">
        <span className="chat-title">
          Chat
          {sessionLabel && (
            <span className="chat-session-name" title={sessionLabel}>{sessionLabel}</span>
          )}
        </span>
        <div className="stream-filters">
          <button
            className={`btn btn-sm${filters.thinking ? '' : ' btn-ghost'}`}
            onClick={() => toggleFilter('thinking')}
          >
            thinking
          </button>
          <button
            className={`btn btn-sm${filters.toolResult ? '' : ' btn-ghost'}`}
            onClick={() => toggleFilter('toolResult')}
          >
            tools
          </button>
          <button
            className={`btn btn-sm${filters.edit ? '' : ' btn-ghost'}`}
            onClick={() => toggleFilter('edit')}
          >
            edits
          </button>
        </div>
        {/* An action, not a filter: own variant so it never reads as a fourth
            toggle, and the group ends the row. */}
        <button
          className="btn btn-sm btn-ghost btn-icon stream-search-btn"
          onClick={() => setSearchOpen(true)}
          aria-label="Search this session's history"
          title="Search this session's history"
        >
          <i className="fa-solid fa-magnifying-glass" aria-hidden="true" />
        </button>
      </div>
      <ChatSearchModal open={searchOpen} onClose={() => setSearchOpen(false)} sessionId={sessionId} />
      <div className="chat-model-row">
        <span className="chat-model-label">model</span>
        {!isOwner ? (
          <span className="chat-model-name" title="Only the session owner can change the model">{modelLabel}</span>
        ) : modelsList.length === 0 ? (
          // Nothing to pick from: show the model as plain text, not a picker
          // that opens an empty menu.
          <button
            type="button"
            className="chat-model-name"
            title="No scoped models configured - click to reload"
            onClick={loadModels}
          >
            {modelLabel}
          </button>
        ) : (
          <div className="dropdown chat-model-picker">
            <button
              type="button"
              className="btn btn-sm dropdown-toggle chat-model-toggle"
              data-dropdown-toggle
              aria-expanded="false"
              aria-haspopup="true"
              aria-label="Model"
              title="Change model"
              onClick={loadModels}
            >
              <span className="truncate">{modelLabel}</span>
            </button>
            <div className="dropdown-menu dropdown-menu--left dropdown-menu--scroll chat-model-menu">
              {modelChoices.map((m: AvailableModel) => {
                const value = `${m.provider}/${m.id}`;
                return (
                  <button
                    key={value}
                    type="button"
                    className={`dropdown-item chat-model-option${value === modelValue ? ' is-active' : ''}`}
                    data-value={value}
                    onClick={() => selectModel(m.provider, m.id)}
                  >
                    <span className="truncate">{`${m.name || m.id} - ${m.provider}${m.isDefault ? ' (default)' : ''}`}</span>
                  </button>
                );
              })}
            </div>
          </div>
        )}
        {(isStreaming || compacting) && (
          <span className={`chat-model-external${compacting ? ' chat-model-compacting' : ' chat-model-active'}`}>
            {compacting ? 'Compacting' : 'Active'}
          </span>
        )}
      </div>
      <div className="stream-box-wrapper">
        <div className="stream-box" ref={boxRef} onScroll={handleScroll}>
          {filteredMessages.map((msg, fi) => {
            const role = msg.role || '';
            const displayText = msg.text || '';
            const isToolResult = role === 'toolResult' || role === 'toolCall' || role === 'edit';
            // For edit messages, count only diff lines (skip header line and empty line after it)
            const editParts = role === 'edit' ? displayText.split('\n') : [];
            const editLines = editParts.length > 1 ? editParts.slice(editParts[1] === '' ? 2 : 1) : [];
            const lineCount = editLines.length;
            const isEdit = role === 'edit';
            const truncLen = TRUNC_LEN[role] ?? TRUNC_LEN.default;
            // A streaming tool call renders its partial output, not `text` —
            // measuring `text` kept a long result expanded until the final
            // upsert collapsed it (flash).
            const bodyLen = role === 'toolCall' && msg.toolCall ? (msg.partial || '').length : displayText.length;
            const isLong = isEdit ? lineCount > EDIT_COLLAPSE_ROWS : bodyLen > truncLen;
            const isAssistant = role === 'assistant';

            return (
              <ChatMessage
                key={getKey(msg, fi)}
                dataKey={getKey(msg, fi)}
                msg={msg}
                role={role}
                displayText={displayText}
                isAssistant={isAssistant}
                isToolResult={isToolResult}
                isLong={isLong}
                truncLen={truncLen === Number.MAX_SAFE_INTEGER ? displayText.length : truncLen}
                lineCount={lineCount}
                onCancelPending={onCancelPending}
                canCancelPending={isOwner || (!!msg.author && msg.author === currentUser)}
                assetSessionId={assetSessionId}
              />
            );
          })}
        </div>
        {showScrollButton && (
          <button className={`scroll-to-bottom${hasNewContent ? ' has-new' : ''}`} onClick={scrollToBottom}>
            <i className="fa-solid fa-arrow-down" aria-hidden="true" /> {hasNewContent ? 'New messages' : 'Scroll to bottom'}
          </button>
        )}
      </div>
      <ChatInput onNewSession={onNewSession} onGoToView={onGoToView} onSetModel={onSetModel} onSetPersona={onSetPersona} modelNames={modelNames} onCompact={onCompact} onAbort={onAbort} onError={onCommandError} disabled={compacting} isStreaming={isStreaming} isActive={isStreaming || compacting} steerPending={steerPending} followUpPending={followUpPending} steerQueue={steerQueue} followUpQueue={followUpQueue} onCancelPending={onCancelPending} onModifyPending={onModifyPending} onSent={onSent} sessionId={sessionId} shared={shared} isOwner={isOwner} currentUser={currentUser} />
    </div>
  );
};
