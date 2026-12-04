import React, { useEffect, useLayoutEffect, useRef, useState, useCallback, useMemo } from 'react';
import { API } from '../api-paths';
import type { StreamMessage, AvailableModel } from '../types';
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
  onCommandError?: (message: string) => void;
  steerPending?: number;
  followUpPending?: number;
  steerQueue?: string[];
  followUpQueue?: string[];
  onModifyPending?: (text: string, newText: string, type: 'steer' | 'followUp') => Promise<boolean>;
  model?: { provider: string; id: string; name: string } | null;
  models?: AvailableModel[];
  activeModelId?: string | null;
  onModelsFetched?: (models: AvailableModel[]) => void;
  /** Called after a successful send (for optimistic user-message display) */
  onSent?: (text: string, type: 'prompt' | 'steer' | 'followUp', sessionId?: string | null) => void;
  /** Cancel a queued (steer/follow-up) message */
  onCancelPending?: (text: string) => Promise<boolean>;
  /** Active session id — passed to ChatInput for draft persistence */
  sessionId?: string | null;
  /** pi session title (pi's /name); shown next to the card title when set */
  sessionName?: string | null;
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

export const StreamCard: React.FC<StreamCardProps> = ({ messages, isStreaming, compacting, onNewSession, onGoToView, onSetModel, onSetPersona, modelNames, onCompact, onCommandError, steerPending, followUpPending, steerQueue, followUpQueue, model, models, activeModelId, onModelsFetched, onSent, onCancelPending, onModifyPending, sessionId, sessionName }) => {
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
  // Model dropdown on the chat model row
  const [modelOpen, setModelOpen] = useState(false);
  const modelWrapperRef = useRef<HTMLSpanElement>(null);
  // Alphabetical everywhere models are listed; the pi default (first enabled
  // model, flagged by the backend) is marked so a new session's model is obvious.
  const modelsList = useMemo(
    () => [...(models || [])].sort((a, b) => (a.name || a.id).localeCompare(b.name || b.id)),
    [models],
  );
  // A session model can carry a provider the catalog does not know (a session
  // written by another env, a model saved before a provider rename); the
  // highlight then falls back to matching the id alone.
  const providerInCatalog = !!model?.provider && modelsList.some((m) => m.provider === model.provider);
  // Group by provider when the catalog spans more than one: with a single
  // provider the flat alphabetical list (and its per-row provider badge)
  // stays exactly as before.
  const modelGroups = useMemo(() => {
    const groups = new Map<string, typeof modelsList>();
    for (const m of modelsList) {
      const list = groups.get(m.provider || '') || [];
      list.push(m);
      groups.set(m.provider || '', list);
    }
    return [...groups.entries()].sort(([a], [b]) => a.localeCompare(b));
  }, [modelsList]);
  const openModelDropdown = useCallback(() => {
    setModelOpen((v) => !v);
    // Fetch while the list is empty — the backend serves the scoped catalog
    // for idle sessions, but an earlier open may have raced a spawn. A lone
    // 'unknown' placeholder also counts as missing: pi's availability
    // refresh can leave only the current-model entry cached, and length===0
    // guards would skip the fetch forever.
    const onlyUnknown = modelsList.length === 1 && modelsList[0].id === 'unknown';
    if (modelsList.length === 0 || onlyUnknown) {
      apiJSON<any[]>(API.session.models)
        .then((list) => { if (list?.length > 0) onModelsFetched?.(list); })
        .catch(() => {});
    }
  }, [modelsList, onModelsFetched]);
  const selectModel = useCallback(async (provider: string, modelId: string) => {
    setModelOpen(false);
    try {
      await apiSend(API.session.model, 'PUT', { provider, modelId, sessionId });
    } catch (err: any) {
      onCommandError?.(err.message || 'Failed to change model');
    }
  }, [onCommandError, sessionId]);

  // Close the model dropdown on Escape or click outside
  useEffect(() => {
    if (!modelOpen) return;
    const onKey = (e: KeyboardEvent) => { if (e.key === 'Escape') setModelOpen(false); };
    const onClick = (e: MouseEvent) => {
      if (modelWrapperRef.current && !modelWrapperRef.current.contains(e.target as Node)) {
        setModelOpen(false);
      }
    };
    window.addEventListener('keydown', onKey);
    // 'mousedown' so selecting an item inside isn't beaten by outside-click
    window.addEventListener('mousedown', onClick);
    return () => {
      window.removeEventListener('keydown', onKey);
      window.removeEventListener('mousedown', onClick);
    };
  }, [modelOpen]);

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
      // scrollTop≈0 no child crosses the edge (box padding), fall back to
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
            className={`stream-toggle${filters.thinking ? ' active' : ''}`}
            onClick={() => toggleFilter('thinking')}
          >
            thinking
          </button>
          <button
            className={`stream-toggle${filters.toolResult ? ' active' : ''}`}
            onClick={() => toggleFilter('toolResult')}
          >
            tools
          </button>
          <button
            className={`stream-toggle${filters.edit ? ' active' : ''}`}
            onClick={() => toggleFilter('edit')}
          >
            edits
          </button>
          <button
            className="stream-toggle stream-search-btn"
            onClick={() => setSearchOpen(true)}
            title="Search this session's history"
          >
            search
          </button>
        </div>
      </div>
      <ChatSearchModal open={searchOpen} onClose={() => setSearchOpen(false)} sessionId={sessionId} />
      <div className="chat-model-row">
        <span className="chat-model-label">model</span>
        <span className="chat-model-wrapper" ref={modelWrapperRef}>
          <button className="chat-model-name" onClick={openModelDropdown} title="Change model">
            {model?.provider && <span className="chat-model-provider">{model.provider} - </span>}
            {model?.name || model?.id || '—'}
            <span className="chat-model-caret">▾</span>
          </button>
          {modelOpen && (
            <div className="chat-model-dropdown">
              {modelsList.length === 0 ? (
                <div className="chat-model-empty">No scoped models configured</div>
              ) : (
                modelGroups.map(([provider, groupModels]) => (
                  <React.Fragment key={provider || 'default'}>
                    {modelGroups.length > 1 && provider && (
                      <div className="chat-model-group">{provider}</div>
                    )}
                    {groupModels.map((m: AvailableModel) => (
                      <div
                        key={`${m.provider}/${m.id}`}
                        className={`chat-model-item${m.id === (activeModelId ?? model?.id) && (!providerInCatalog || m.provider === model.provider) ? ' active' : ''}`}
                        onClick={() => selectModel(m.provider, m.id)}
                      >
                        <span className="model-dot" />
                        <span className="model-name">
                          {m.name || m.id}
                          {m.isDefault && <span className="model-default-badge"> (default)</span>}
                        </span>
                        {modelGroups.length === 1 && <span className="model-provider">{m.provider}</span>}
                      </div>
                    ))}
                  </React.Fragment>
                ))
              )}
            </div>
          )}
        </span>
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
              />
            );
          })}
        </div>
        {showScrollButton && (
          <button className={`scroll-to-bottom${hasNewContent ? ' has-new' : ''}`} onClick={scrollToBottom}>
            ↓ {hasNewContent ? 'New messages' : 'Scroll to bottom'}
          </button>
        )}
      </div>
      <ChatInput onNewSession={onNewSession} onGoToView={onGoToView} onSetModel={onSetModel} onSetPersona={onSetPersona} modelNames={modelNames} onCompact={onCompact} onError={onCommandError} disabled={compacting} isStreaming={isStreaming} isActive={isStreaming || compacting} steerPending={steerPending} followUpPending={followUpPending} steerQueue={steerQueue} followUpQueue={followUpQueue} onCancelPending={onCancelPending} onModifyPending={onModifyPending} onSent={onSent} sessionId={sessionId} />
    </div>
  );
};
