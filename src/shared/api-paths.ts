/**
 * Single source of truth for every autere HTTP API path.
 *
 * Imported by the backend (route matching + OpenAPI), the web UI, and the
 * TUI. All paths are versioned (API_VERSION); the /events SSE stream is
 * part of the API surface and versioned with it.
 */

export const API_VERSION = 'v1';
export const API_PREFIX = `/api/${API_VERSION}`;

const P = API_PREFIX;

export const API = {
  openapi: `${P}/openapi.json`,
  events: `${P}/events`,

  auth: {
    login: `${P}/auth/login`,
    logout: `${P}/auth/logout`,
    status: `${P}/auth/status`,
    changePassword: `${P}/auth/change-password`,
    theme: `${P}/auth/theme`,
    /** POST {user} starts an admin impersonation, DELETE stops it */
    impersonate: `${P}/auth/impersonate`,
  },

  tokens: {
    list: `${P}/tokens`,
    item: (id: string) => `${P}/tokens/${encodeURIComponent(id)}`,
  },

  users: {
    list: `${P}/users`,
    item: (name: string) => `${P}/users/${encodeURIComponent(name)}`,
  },

  browse: {
    roots: `${P}/browse/roots`,
    list: (path: string) => `${P}/browse/list?path=${encodeURIComponent(path)}`,
    read: (path: string) => `${P}/browse/read?path=${encodeURIComponent(path)}`,
    write: `${P}/browse/file`,
    remove: (path: string) => `${P}/browse/file?path=${encodeURIComponent(path)}`,
  },

  git: {
    repos: `${P}/git/repos`,
    detail: (path: string) => `${P}/git/repo?path=${encodeURIComponent(path)}`,
    commits: (path: string) => `${P}/git/commits?path=${encodeURIComponent(path)}`,
    diff: (path: string) => `${P}/git/diff?path=${encodeURIComponent(path)}`,
    list: (path: string) => `${P}/git/list?path=${encodeURIComponent(path)}`,
  },

  bootstrap: `${P}/bootstrap`,
  status: `${P}/status`,

  /** AG-UI protocol endpoint: POST a RunAgentInput, get the run as SSE. */
  agui: `${P}/agui`,
  aguiActivity: `${P}/agui/activity`,
  classify: `${P}/classify`,

  sessions: {
    list: `${P}/sessions`,
    search: (q: string) => `${P}/sessions/search?q=${encodeURIComponent(q)}`,
    history: (id: string) => `${P}/sessions/${encodeURIComponent(id)}/history`,
    fileChanges: (id: string) => `${P}/sessions/${encodeURIComponent(id)}/file-changes`,
    activate: (id: string) => `${P}/sessions/${encodeURIComponent(id)}/activate`,
    clone: (id: string) => `${P}/sessions/${encodeURIComponent(id)}/clone`,
    item: (id: string) => `${P}/sessions/${encodeURIComponent(id)}`,
  },

  // The session the client is VIEWING — target selected by sessionId body
  // field / query parameter, bound by bootstrap / session activation.
  session: {
    state: `${P}/session/state`,
    stats: `${P}/session/stats`,
    tools: `${P}/session/tools`,
    models: `${P}/session/models`,
    messages: `${P}/session/messages`,
    model: `${P}/session/model`,
    name: `${P}/session/name`,
    workdirs: `${P}/session/workdirs`,
    persona: `${P}/session/persona`,
    /** Cross-session messaging links of the viewed session (GET ?sessionId=, PUT) */
    links: `${P}/session/links`,
    /** Full-text search inside the viewed session's history (query: sessionId, q, roles, limit) */
    search: `${P}/session/search`,
    abort: `${P}/session/abort`,
    restart: `${P}/session/restart`,
    compact: `${P}/session/compact`,
    /** Answer a pending extension UI dialog (select/confirm/input/editor) */
    extensionUi: `${P}/session/extension-ui`,
    pending: `${P}/session/pending`,
    /** Session sharing ACL (GET owner-only list, PUT replace participants) */
    share: `${P}/session/share`,
    /** Human-to-human chat in a shared session (never sent to the agent) */
    chat: `${P}/session/chat`,
    fileChangesQuery: (id: string) => `sessionId=${encodeURIComponent(id)}`,
  },

  settings: {
    root: `${P}/settings`,
    schema: `${P}/settings/schema`,
    summaryPrompt: `${P}/settings/summary-prompt`,
    mcp: `${P}/settings/mcp`,
    mcpServer: (name: string) => `${P}/settings/mcp/${encodeURIComponent(name)}`,
  },

  // Model catalog from pi (Models settings page 'Update'
  // button): POST = (re)load pi's reported availability.
  modelsCatalog: `${P}/models/available`,

  extensions: {
    root: `${P}/extensions`,
    packages: `${P}/extensions/packages`,
  },

  personas: {
    root: `${P}/personas`,
    generate: `${P}/personas/generate`,
    globalPrompt: `${P}/personas/global-prompt`,
    item: (id: string) => `${P}/personas/${encodeURIComponent(id)}`,
  },

  // Per-user skills (Settings -> Skills) and their prompt templates.
  skills: {
    root: `${P}/skills`,
    importZip: `${P}/skills/import`,
    item: (name: string) => `${P}/skills/${encodeURIComponent(name)}`,
    tree: (name: string) => `${P}/skills/${encodeURIComponent(name)}/tree`,
    dir: (name: string) => `${P}/skills/${encodeURIComponent(name)}/dir`,
    file: (name: string, path?: string) => `${P}/skills/${encodeURIComponent(name)}/file`
      + (path === undefined ? '' : `?path=${encodeURIComponent(path)}`),
    template: (name: string) => `${P}/skills/${encodeURIComponent(name)}/template`,
  },

  scheduler: {
    tasks: `${P}/scheduler/tasks`,
    task: (id: string) => `${P}/scheduler/tasks/${encodeURIComponent(id)}`,
    taskRun: (id: string) => `${P}/scheduler/tasks/${encodeURIComponent(id)}/run`,
    runs: `${P}/scheduler/runs`,
    runLog: (taskId: string, runId: string) => `${P}/scheduler/runs/${encodeURIComponent(taskId)}/${encodeURIComponent(runId)}`,
    purgeOneOff: `${P}/scheduler/one-off-tasks`,
  },

  backend: {
    restart: `${P}/backend/restart`,
  },

  // Scripted tools: a global library of small JS tools (admin-managed).
  // `run` executes the tool's script in a separate jailed process.
  tools: {
    list: `${P}/tools`,
    item: (name: string) => `${P}/tools/${encodeURIComponent(name)}`,
    run: (name: string) => `${P}/tools/${encodeURIComponent(name)}/run`,
  },

  // Agent-created issues (agent tool + Issues view). POST is an upsert keyed
  // by the issue identifier; PUT acknowledges, DELETE removes.
  issues: {
    list: `${P}/issues`,
    item: (id: string) => `${P}/issues/${encodeURIComponent(id)}`,
  },

  // Web Push: the key the settings page subscribes with, the subscription
  // itself, and the agent-facing explicit send.
  notifications: {
    vapidPublicKey: `${P}/notifications/vapid-public-key`,
    subscribe: `${P}/notifications/subscribe`,
    send: `${P}/notifications/send`,
  },

  images: (name: string) => (name.startsWith('gen-') || name.startsWith('edit-')) ? `${P}/images/generated/${name}` : `${P}/images/${name}`,
  files: (name: string) => `${P}/files/${encodeURIComponent(name)}`,
} as const;
