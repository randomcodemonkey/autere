export type { SettingField, SettingSection } from '../../shared/settings.js';

// ── Issues (agent-created; Issues view) ──

export type IssueSeverity = 'info' | 'warning' | 'error' | 'critical';

export interface Issue {
  /** Stable identifier the creating agent upserts on */
  id: string;
  severity: IssueSeverity;
  /** Markdown body */
  content: string;
  createdAt: number;
  updatedAt: number;
  acknowledged: boolean;
}

// ── Scripted tools (global library, admin-managed) ──

export interface ToolParam {
  name: string;
  required: boolean;
}

export interface ToolScript {
  name: string;
  description: string;
  script: string;
  enabled: boolean;
  timeoutMs: number;
  /** May read/write its own empty sandbox directory */
  allowFs: boolean;
  /** May open network connections */
  allowNet: boolean;
  params: ToolParam[];
  createdAt: number;
  updatedAt: number;
  updatedBy: string;
  /** Set by PUT when the tool did not exist before */
  created?: boolean;
}

export interface SessionState {
  model: { provider: string; id: string; name: string } | null;
  thinkingLevel: string;
  isStreaming: boolean;
  messageCount: number;
  requestCount: number;
  pendingMessageCount: number;
  sessionFile: string | null;
  sessionId: string | null;
  sessionName: string | null;
  connected: boolean;
  startTime: number;
  compacting: boolean;
  /** Persona bound to the current session — null/undefined when none */
  persona?: { id: string; name: string } | null;
  /** Owner username (whose env/process owns this session) */
  owner?: string;
  /** True when this session is shared (participants exist / viewing a share) */
  shared?: boolean;
  steerPending?: number;
  followUpPending?: number;
  /** Queued messages, in pi's order, with author/id for every viewer */
  steerQueue?: PendingQueueEntry[];
  followUpQueue?: PendingQueueEntry[];
}

export interface PendingQueueEntry {
  id: string;
  text: string;
  author?: string | null;
}

export interface RoomMessage {
  id: string;
  author: string;
  text: string;
  ts: number;
}

export interface TokenUsage {
  input: number;
  output: number;
  cacheRead: number;
  cacheWrite: number;
}

export interface ContextUsage {
  tokens: number;
  contextWindow: number;
  percent: number;
  /** Total minus the reserve-% policy (backend-computed); omitted when no reserve is set. */
  effectiveWindow?: number;
}

export interface SessionStats {
  tokens: TokenUsage;
  cost: number;
  contextUsage: ContextUsage | null;
}

export interface StreamImage {
  mimeType: string;
  /** base64 payload (only present if the backend could not persist to disk) */
  data?: string;
  /** URL of the image served from the user's pi env (preferred) */
  url?: string;
}

export interface StreamMessage {
  role: string;
  text: string;
  /** Author username for user-role / human chat messages */
  author?: string;
  /** Queue entry id on a pending user message (the cancel/edit target) */
  pendingId?: string;
  streaming?: boolean;
  timestamp?: number;
  isError?: boolean;
  images?: StreamImage[];
  /** Present on 'file' pseudo-entries — a file shared via pi-filetools */
  file?: { name: string; savedName: string; size: number; mimeType?: string };
  /** Present on toolResult/toolCall entries — the connected tool call */
  toolCall?: {
    name: string; cmd: string; timeout?: number;
    /** Tool run time reported by pi */
    durationMs?: number;
    /** Set for tool-calls-tool invocations — nested cards render indented */
    parentToolCallId?: string;
  };
  /** Streaming toolCall only: tail of the partial output produced so far */
  partial?: string;
  /** Live only: id used to replace a streaming toolCall with its result */
  toolCallId?: string;
  /** Optimistic frontend-only message — shown with a pending indicator until
   * the backend broadcast with the same text arrives. */
  pending?: boolean;
  /** Target session for a pending message; prevents cross-session display. */
  pendingSessionId?: string | null;
  /** Reorder payloads only: canonical buffer position to insert at when the
   * entry's id is missing client-side (it was just removed by history_remove). */
  index?: number;
  /** Stable backend-assigned id — never changes across broadcasts, so React
   * keys (and thus expansion state, scroll anchoring) survive updates. */
  id?: string;
}



export interface ExtensionSection {
  header: string;
  items: Record<string, any>[];
}

export interface ExtensionInfo {
  name: string;
  displayName: string;
  configPath: string;
  hasConfig: boolean;
  status: string;
  statusText?: string;
  details: Record<string, any>;
  sections?: ExtensionSection[];
}

export interface AvailableModel {
  provider: string;
  id: string;
  name?: string;
  thinkingLevel?: string;
  /** The pi default model (first entry of enabledModels) */
  isDefault?: boolean;
}


export interface Persona {
  id: string;
  name: string;
  description: string;
  prompt: string;
}

export interface SessionSearchResult extends SessionInfo {
  match?: 'name' | 'id' | 'content';
}

export interface SessionInfo {
  id: string;
  sessionFile: string;
  sessionName: string | null;
  parentSession: string | null;
  createdAt: number;
  lastActivity: number;
  cwd: string | null;
  /** Per-session sandbox workdirs (spawn opts); empty for host sessions */
  workdirs?: string[];
  active?: boolean;
  streaming?: boolean;
  /** Compact in progress */
  compacting?: boolean;
  /** Session owner (the user whose pi env holds it) */
  owner?: string;
  /** True when the session is shared with other users (or viewed via a share) */
  shared?: boolean;
}

/** Extension UI dialog pi is blocked on (null payload = dismissed/answered) */
export interface ExtensionUiRequest {
  id: string;
  method: 'select' | 'confirm' | 'input' | 'editor';
  title: string;
  message?: string;
  options?: string[];
  placeholder?: string;
  prefill?: string;
  /** pi auto-resolves after this many ms */
  timeout?: number;
}

export type SSEEventType =
  | 'status'
  | 'stats'
  | 'stream_history'
  | 'history_upsert'
  | 'history_remove'
  | 'stream_delta'
  | 'extension_ui'
  | 'message'
  | 'tool_start'
  | 'tool_output'
  | 'tool_end'
  | 'extensions'
  | 'models'
  | 'sessions'
  | 'share'
  | 'session_revoked'
  | 'chat_message'
  | 'tasks'
  | 'issues'
  | 'tools'
  | 'new_session_creating'
  | 'navigate'
  | 'error'
  | 'heartbeat';
export interface SSEMessage {
  type: SSEEventType;
  data: any;
  /** Session the event belongs to, when known (e.g. stream_history) */
  sessionId?: string | null;
}

// ── Scheduled tasks ── (types live in src/shared/tasks.ts)

export type {
  ScheduledTask,
  TaskRunStatus,
  TaskRunRecord,
  TaskRunLog,
} from '../../shared/tasks';

// ── User management ──

export type DirAccess = 'read' | 'rw';

export interface AllowedDir {
  path: string;
  access: DirAccess;
}

export interface ManagedUser {
  username: string;
  role: 'chat' | 'control' | 'admin';
  mustChangePassword: boolean;
  allowedDirs: AllowedDir[];
  /** Whether admin granted sandbox docker.sock mounting for this user */
  mountDockerSocket: boolean;
}
