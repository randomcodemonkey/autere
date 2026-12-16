---
name: autere
description: >
  Knowledge base for autere — a real-time web dashboard for
  monitoring pi agent sessions. Use when the user asks about autere, wants
  fixes, features, or modifications to the dashboard, or mentions the monitor.
  Provides architecture overview, file locations, and development guide.
---

# autere

A real-time web dashboard for monitoring pi agent sessions. Runs as a standalone Node.js server that spawns one pi process PER PI AGENT SESSION (RPC mode, JSON lines on stdin/stdout) — sessions run in parallel, and each dashboard client (auth session) views whichever session it navigates to. NOT an extension — a standalone app communicating with pi over the RPC protocol.

**This file is the canonical skill. It lives in the repo and travels with the
code — keep it up to date when architecture or workflows change.**

## Location & Deployment

- Repository location: check your memory for repository location, if not set ASK the user where the autere source code resides and then store that into memory. 
- The running instance is supervisord-managed, serving the built frontend from `dist/`.

**Deploying changes — use `./build-dev.sh` (repo root), which does all of it
correctly: `npm run build`, mirrors `extras/` → `~/pi-ext-extra/` (forwarding
deletions), rsyncs `dist-backend/` → `~/dist-backend/`, and lets Vite write
the frontend straight to `~/dist` (outDir). `--no-ext` skips the extras copy.
Run it from the repo, then tell the user what needs a reload/restart.

**Container recreation reverts `~/dist`, `~/dist-backend` and `~/pi-ext-extra`
(or any non-volume path) to the image state** — only `/home/autere/code` is a
volume. After every container restart, re-run `./build-dev.sh` or the
dashboard runs an old build. `build-dev.sh` also links `~/node_modules` →
repo `node_modules`: the compiled backend resolves bare imports from
`/home/autere/dist-backend` (chain: `dist-backend/node_modules` →
`~/node_modules` → …), which is NOT where the image installs deps
(`~/dist/node_modules`) — without that link any runtime dependency
(e.g. `web-push`) crashes the backend at startup (Dockerfile does the same
link for image builds).

| Change type | How it goes live |
|---|---|
| Frontend only (`src/frontend/`, `styles.scss`) | `./build-dev.sh`, then the user **reloads the UI** (no backend restart; note the PWA service worker — hard reload once if stale) |
| Backend (`src/backend/`) | `./build-dev.sh`, then the **user restarts the backend themselves** — never restart it yourself (see below) |
| pi extensions (`extras/`) | `./build-dev.sh` (mirror sync), live on next pi spawn |

## Release builds

`build-dev.sh` is only for the dev environment. For a release image/version
increment, use `./build.sh` from the repository root; do not use `npm version`
or manually edit the version files.

Before running it, make sure the worktree and index are clean. `build.sh -r`
stages and commits the version files, and a pre-staged unrelated change could
be included in that commit. The Docker build also uses the current worktree.

- Bugfix: `./build.sh -r` (bugfix is the default increment).
- Minor/major: `./build.sh -r -i minor` or `./build.sh -r -i major`.
- `-r` increments `version.txt`, synchronizes `package.json` and
  `package-lock.json` when present, commits those files as `version: X.Y.Z`,
  then builds the versioned image and `latest` for the selected platform
  (default: the build host's architecture). The version commit happens before
  the Docker build, so it remains if the build fails.
- This is a local build only: `build.sh` does not push the image, create a Git
  tag, or push commits. Stop after the command and report the version, commit,
  and build result. Do not run `git tag` or `git push`; the user handles
  publication separately.

The GitHub release workflow is separate. It starts only when a `v*` Git tag
is pushed, requires the tag version to match `version.txt`, then builds and
pushes the multi-arch (`linux/amd64` + `linux/arm64`) image to GHCR and runs
the smoke-test matrix below. Each arch is built on its own native runner
(`ubuntu-24.04` / `ubuntu-24.04-arm`), pushed by digest and merged into one
manifest list -- no QEMU emulation. A `version: X.Y.Z` commit without a
pushed tag does not trigger the current workflow.

## Release smoke test

`docker/smoke-test.sh <image:tag> <platform>` runs one built image in a
container (per platform: `linux/amd64` + `linux/arm64`) and asserts, in
order: the backend boots and admin login works (INITIAL_PASSWORD), 9router
listens on the configured port (default :20128), a session can be
created via the API, `pi` is runnable, and a prompt turn fails with a missing
or invalid 9router credential — proving pi spawned and ran. Pi may reject
synchronously or the message API may acknowledge queueing before the async
turn error; the test handles either. Set AUTERE_SMOKE_BACKEND_PORT and
AUTERE_SMOKE_ROUTER_PORT to use alternate host ports for local runs. The
container uses host networking (so the nested sandbox's `--network host` can
reach 9router), mounts
docker.sock (group_add of the socket's host gid, sandbox spawns need it),
anonymous volumes at ~/.autere and ~/.pi (planSandboxMounts requires the
pi env dir volume-backed), and AUTERE_SANDBOX_IMAGE=<the image itself>.
DOCKER_DEFAULT_PLATFORM pins nested sandboxes to the outer container's
architecture, so the arm64 leg spawns arm64 sandboxes natively. The release
workflow runs it as a `smoke-test` matrix job -- one native runner per
platform -- after the manifest merge.

## Non-Negotiable Policies

1. **NEVER restart the backend yourself.** Restarting kills the agent's own
   RPC connection and the task dies. Make changes, tell the user what needs a
   restart, wait for their confirmation.
2. **NEVER commit without the user explicitly asking.** "Commit" in the user's
   message is required, except that an explicit request to build a release
   using the procedure above authorizes `build.sh -r`'s version-files commit
   only. Finishing work ≠ permission to commit. **NEVER create Git tags or push
   commits/tags/images on your own** — release builds stop after `build.sh`;
   the user handles publication.
3. **Batch into logical commits** (feat:/fix:/test: headers with a payload
   body). Avoid tiny sequential "fix the fix" commits.
3b. **Lint + typecheck BEFORE every commit** (CI lints itself): `npx eslint .`
   and `npm run typecheck` must pass before you run `git commit` — a lint
   failure in CI is a broken commit shipped to the user.
4. **Never kill supervisord-parented processes.** No `pkill`/`killall` on
   node/tsx; e2e tests manage their own backend lifecycle.
4b. **NEVER start a second backend instance — not even on a spare port.**
   `src/backend/index.ts` preflights `AUTERE_NINE_ROUTER_URL` and, when it is
   unreachable, spawns its own `9router` on that port. The new instance
   displaces the running router and every session fails. Verify changes with
   the self-checks (`*.check.ts`), the component tests and the e2e harness
   (which owns its backend + mock router) — never with an ad-hoc backend.
   The only sanctioned way to run the code is the user's restart of the
   supervisord-managed instance.
5. **Test runs are slow/expensive.** Pipe output to a temp file and grep from
   it; don't re-run suites without code changes between runs.
6. **Prefer the `edit` and `write` tools over bash for file modifications.**
   The dashboard renders them as diff cards; bash-driven edits only surface
   as generic tool results (best-effort bash detection aside). Use bash for
   file changes only when the tools genuinely can't (multi-file scripted
   transforms, generated content, non-text files) — and share user-facing
   outputs with the `save_file` tool.

## Architecture

```
src/backend/
  index.ts              # Entry point — HTTP server, ProcessManager init
  routes.ts             # Route table (method + path + role + handler), SSE
                        # broadcaster, static files; /session/messages image
                        # validation
  openapi.ts            # OpenAPI 3 spec generated from the route table,
                        # served at GET /api/v1/openapi.json
  agui.ts               # AG-UI protocol adapter (POST /api/v1/agui):
                        # RunAgentInput -> pi prompt, UserSession events ->
                        # AG-UI SSE events. threadId -> session file registry
                        # (~/.autere/users/<user>/agui-threads.json). Context
                        # entries + inline file parts are relayed to the
                        # agent; client-defined tools/interrupts are not
                        # supported (pi has no frontend-tool callback)
  rpc-client.ts         # pi RPC wrapper (prompt/steer/followUp, image blocks)
  user-session.ts       # Per-user pi process, state, history buffers, SSE fanout
  process-manager.ts    # Spawning/stopping/tracking pi processes — ONE per
                        # pi agent session (user+sessionFile keyed), idle timeout.
                        # adopt()/release() register scheduler-owned task-run
                        # sessions so they list as active and stream like any
                        # other session (restartable=false — a settings save
                        # never restarts a run mid-flight)
  client-hub.ts         # Per-user clientId → viewed-session registry; routes
                        # SSE events and API calls to the right session's process
  auth.ts               # Token auth, users, roles, last-session tracking.
                        # Optional OIDC JWT bearer validation (oidc.ts): the
                        # token is validated once per request in the dispatcher
                        # (authenticateOidc) and cached per-request so the rest
                        # of the auth surface stays synchronous.
                        # Admin impersonation (Users view -> Impersonate, or
                        # POST /auth/impersonate): an in-memory grant bound to
                        # the admin's login token resolves getUser() to the
                        # target user, so every route/role check and per-user
                        # store behaves as that user. Memory-only, 8h, admin
                        # re-checked per request; DELETE /auth/impersonate
                        # stops it. Self-check: auth-impersonation.check.ts
                        # (a non-admin can never start one).
  cors.ts               # Browser CORS policy: same-host origins plus the
                        # AUTERE_CORS_ORIGINS allowlist (`*` = any).
                        # AUTERE_CORS_CREDENTIALS=true lets a listed origin
                        # send the login cookie (then /agui accepts cookie
                        # auth from it too); methods/headers are settable via
                        # AUTERE_CORS_METHODS / AUTERE_CORS_HEADERS. Self-check:
                        # npx tsx src/backend/cors.check.ts
  oidc.ts               # OIDC discovery + JWKS + JWT verification (RS/PS/ES/
                        # EdDSA), claim checks, claim->username mapping. Env:
                        # AUTERE_OIDC_ISSUER (alias AUTERE_OAUTH2_SERVER),
                        # AUTERE_OIDC_AUDIENCE, AUTERE_OIDC_USER_CLAIM. Self-check:
                        # npx tsx src/backend/oidc.check.ts
  state.ts              # Global mutable state (extensions, sessions)
  sessions.ts           # Session file listing (+ createSessionStub: pins the id
                        # of a respawned session that pi never wrote to disk)
  session-retention.ts  # Auto-delete: sessions idle past the user's window
                        # (Settings -> Sessions, default off) have their files
                        # moved to the env's deleted-sessions dir by an hourly
                        # sweep in routes.ts; running/viewed sessions are
                        # skipped (check: session-retention.check.ts)
  personas.ts           # Persona library + per-session bindings (JSON files)
  skills.ts             # Per-user skill packages: <pi-env>/skills/<name>/ +
                        # prompt templates <pi-env>/prompts/<name>.md.
                        # Zip import uses a built-in reader (stored+deflate,
                        # no zip64) — Settings -> Skills. Shared master-dir
                        # skills arrive as symlinks (materializeEnvSkills) and
                        # are read-only. Self-check: skills.check.ts
  scheduler.ts          # Scheduled tasks (cron-style pi prompts). Each run gets
                        # its own pi session, deleted for good when the run ends
                        # unless the task saves it — saveSession: true
                        # (Settings card "Save task sessions" toggle),
                        # reuseSession: true (same session every run;
                        # clearSession wipes its context but keeps the
                        # id/name), or saveLastSession: true (older run
                        # sessions are deleted when a new run starts; the
                        # running one is kept until the next). once: true runs
                        # at most once and auto-disables after its first run.
                        # Save options are re-read when the run completes, so a
                        # toggle made while it was in flight applies to it.
                        # Boot marks run records a previous backend left
                        # 'running' as error (interrupted) — in-memory runs
                        # never survive a restart, so they would otherwise be
                        # shown as running forever. A live run ends on pi's
                        # agent_settled (NOT on an assistant message_end with
                        # text: tool-only/empty final messages exist) and fails
                        # fast when its pi process exits. The run timeout is an
                        # INACTIVITY budget: every pi event re-arms it, so a
                        # slow-but-working run (polling an external item, a
                        # long tool) is never killed for taking >15 min.
                        # Self-check: scheduler.check.ts
                        # Runs inherit cwd/workdirs from the creating session
                        # (`session` id passed by schedule_task, resolved by the
                        # backend) or use task-form/API workdirs (which force
                        # sandboxing even when user/global sandboxing is off).
                        # A task created by an agent stores originSessionId; its run
                        # sessions are linked to that session for cross-session
                        # messaging (session-links.ts, depth 1) and the link is
                        # dropped when the run session file is removed.
                        # Each run's pi process is a UserSession adopted into the
                        # ProcessManager (adopted after start, released when the
                        # run ends), so the run's session shows as active in the
                        # dashboard and streams to clients viewing it — the run
                        # prompt is committed to its history buffer like a
                        # normal user message.
                        # DELETE /scheduler/one-off-tasks removes one-off tasks
                        # older than 24h; scheduled/manual runs are refused
                        # after that age. CLI `task-run <id> --wait` blocks on
                        # those and prints the run record. Deliveries a run
                        # makes via pi-autere carry the run's session id
                        # (findRunBySession) and get a `[autere task]` envelope —
                        # chat renders them with a distinct "task" sender
  user-settings.ts      # Per-user settings (schema-driven, admin UI; per-model
                        # thinking levels → pi's modelThinkingLevels, per-model
                        # reserve % → pi-token-reserve config, compaction
                        # summary prompt → pi-compaction-prompt config)
  model-defs.ts         # Settings → Models custom models (models.json
                        # providers.<p>.models) and per-model edits (same file's
                        # modelOverrides), plus the vision forcing that also
                        # writes overrides; merges, never replaces the file
                        # (check: model-defs.check.ts)
  notifications.ts      # Web Push: one-time VAPID keys (~/.autere/vapid-keys.json),
                        # per-user push-subscriptions.json, sendNotification(user,
                        # kind, {title, body, path}) for five kinds (explicit /
                        # taskStart / turnEnd / allDone / issue); 256-char limit
                        # lives in shared/notifications.ts (backend + tests)
  issues.ts             # Agent-created issues (Issues view): per-user
                        # issues.json, upsert by identifier (identical report =
                        # no-op), acknowledge, delete (check: issues.check.ts)
  scripted-tools.ts     # Scripted tools (Tools view): GLOBAL library in
                        # ~/.autere/tool-scripts.json — name, description,
                        # source defining `toolCall(...)`, enabled, timeoutMs,
                        # allowFs, allowNet (both default false).
                        # Parameters are parsed from the toolCall signature
                        # (plain identifiers, `x = default` = optional) and are
                        # the arguments callers pass. Admin-only writes (route
                        # role), any user may run an enabled tool. Execution is
                        # a separate node process jailed with node's permission
                        # model: empty env, no child processes, and no fs/net
                        # unless the tool opts in. allowFs gives it an EMPTY
                        # throwaway directory (cwd + the only fs allow entries,
                        # deleted after the run) — never the host tree;
                        # allowNet adds --allow-net. (A literal chroot needs
                        # CAP_SYS_CHROOT, which the backend user lacks.) Killed
                        # at the tool's timeout, hard cap 5 min. Result +
                        # captured console output come back over a stdout
                        # marker. Check: scripted-tools.check.ts
  extension-handlers.ts # Named extension handlers (9router status, memory, dedup);
                        # enrich(info, user) reads the CALLING user's settings/env
                        # only — applied per user by extensions.ts
                        # enrichExtensionsFor() (check: extension-enrich.check.ts)
  stream-history.ts     # StreamMessage building, extractImages (shared)
  storage.ts (frontend) # Every client-only setting (card collapse, chat
                        # filters, drafts, pinned sessions, search kinds, tab
                        # client id, cached theme) is keyed
                        # `autere@<origin><base>:<key>` so two instances that
                        # share a browser origin don't leak state into each
                        # other. Never call localStorage directly - use
                        # getStored/setStored (theme: src/frontend/theme.ts
                        # caches per backend, /auth/status re-applies).
  session-search.ts     # Full-text search over one session's rendered history
                        # (roles the chat shows, snippets around the match,
                        # 200-hit cap). Route: GET /session/search (check:
                        # session-search.check.ts). Sessions over 32 MB are
                        # searched in the tail window only.
  session-links.ts      # Cross-session messaging graph: parent<->child (a task
                        # run and the session that created it) and user-granted
                        # peers, symmetric, depth 1 (no transitivity). Enforced
                        # for agent tools only - requests without ?fromSession=
                        # (dashboard, CLI) act as the user (check: session-links.check.ts)
  error-text.ts         # cleanProviderError(): an HTML error page from a provider
                        # (GitHub "Unicorn!" 503 through Copilot) becomes one
                        # readable line; used for chat notices, task run errors,
                        # persona + AG-UI errors (check: error-text.check.ts)
  graceful-shutdown.ts  # SIGTERM: snapshot the sessions that are mid-turn
                        # (isStreaming || compacting) into
                        # ~/.autere/shutdown-state.json BEFORE anything waits,
                        # steer them a "harness is shutting down" notice
                        # (best-effort: a steer lives in pi's memory and is
                        # killed moments later), then terminate. Boot consumes
                        # the record 10 s after listen and prompts each session
                        # "continue where the interrupted turn left off" (skipped
                        # with --new-session, or when the user/session file is
                        # gone; retried at most 3 boots). Scheduler runs are
                        # excluded: stop() releases their sessions first, and
                        # their run records are already marked interrupted.
                        # (check: graceful-shutdown.check.ts)
  shared/format.ts      # Formatting shared with frontend
  image-models.ts       # Image-capable model discovery (9router)
src/frontend/
  pages/DashboardPage.tsx  # Main page: SSE event handling, stream history state
  components/
    StreamCard.tsx      # Chat stream: autoscroll, ResizeObserver bottom-pinning, stable keys
    ChatInput.tsx       # Input: expanded state, image attach, optimistic send callback
    ChatMessage.tsx     # Message rendering: markdown, diffs, images, lightbox
    ZoomableImage.tsx   # Pinch-to-zoom/pan lightbox image (pointer events)
    Modal.tsx, Header.tsx, StatusCard.tsx, UsageCard.tsx, ExtensionsCard.tsx,
    SessionModal.tsx, SettingsCard.tsx, ScheduledTasksCard.tsx, SortableList.tsx,
    Personas.tsx        # PersonaSection (Agent card) + PersonasSettingsSection
                        # ExtensionsCard fetches /api/extensions for per-user stats —
                        # the shared state copy carries only zero placeholders
                        # SettingsCard renders schema-driven sections; 'Files' →
                        # folderIgnores (per-folder [edits]/[files] toggles;
                        # filters FileBrowser + Changes server-side, getEditIgnorePaths
                        # derived for the pi env)
    SkillsSection.tsx   # Settings -> Skills: table, create/import modals, edit
                        # modal (file tree + editor, per-skill prompt template)
    IssuesPage.tsx      # Issues view: table (issue, severity, created,
                        # updated, markdown content) newest first; acknowledge +
                        # delete. Header badge = unacknowledged count.
    ToolsPage.tsx       # Tools view: table (name, description, parameters,
                        # timeout, access flags fs/net, state); the tool name
                        # opens the shared modal — editable for admins (New
                        # Tool / Edit: name, description, timeout s, enabled,
                        # allowFs, allowNet, script), read-only for everyone
                        # else. Delete on the row (admin). Mutating actions
                        # render for admins only.
    ChangesPage.tsx, LoginScreen.tsx,
    NotificationsSection.tsx # Settings → Notifications: subscribes this browser to
                        # Web Push + renders the three per-kind toggles
    EditsPage.tsx         # Edits view: two-pane — Files/Changes tabbed list card
                          # on the left, detail on the right (Monaco editor /
                          # diffs). FileBrowser: allowedDirs-rooted lazy tree;
                          # save/delete gated to control/admin + rw dirs,
                          # backend-enforced. Mobile: stacked panes.
  hooks/useSSE.ts, useAuth.ts, useCardState.ts
  styles.scss          # Single global stylesheet
  types/index.ts       # Shared frontend types incl. SSEEventType
dist/                  # Built frontend, served by backend
cypress/
  component/           # Component tests (~256; no server needed, Vite dev server)
  e2e/                 # Full-app tests (own isolated backend)
extras/pi-images/      # pi extension: generate_image via 9router, or (outside a
                       # 9router deployment) a cataloged provider; openai-codex
                       # uses /codex/images/* on the ChatGPT subscription
                       # (symlinked from ~/.pi/agent/extensions/pi-images)
extras/pi-filetools/   # pi extension: file tooling with content cache + edit-ignore
                       # (bash edit detection sweeps the cwd AND every dir the
                       # command cd's into, and content-checks freshly stamped
                       # files: a fast same-size rewrite keeps mtime+size)
extras/pi-token-reserve/ # pi extension: compaction reserveTokens as % of the model's
                       # context window — per model (perModel map keyed like
                       # enabledModels entries; `percent` fallback), applied live
                       # (symlinked into ~/.pi/agent/extensions/pi-token-reserve;
                       # config written per user env as pi-token-reserve-config.json)
extras/pi-compaction-prompt/ # pi extension: custom compaction summary prompt — user text
                       # appended to pi's default summary prompt ("Additional
                       # focus"), applied live to every compaction; plus the
                       # mid-run compaction guard: at a turn_end that continues
                       # into queued messages it compacts at the boundary when
                       # context passes compactAtTokens, else the reserve-%
                       # policy (window - reserve). pi cannot: its thresholds
                       # use the static reserveTokens and pi-token-reserve's
                       # agent_end hook bails while messages are pending.
                       # Needs pi's internal prepareCompaction (not a root
                       # export) - loaded from getPackageDir(), guard skips
                       # itself if that ever breaks
                       # (symlinked into ~/.pi/agent/extensions/pi-compaction-prompt;
                       # config written per user env as pi-compaction-prompt-config.json)
extras/pi-personas/    # pi extension: puts the session's bound persona into the SYSTEM
                       # PROMPT every turn (before_agent_start) — no fake user
                       # messages, immune to process restarts; emits a visible
                       # marker on transitions (new session / changed from X /
                       # re-applied after compaction / removed) (extras/
                       # symlinked into ~/.pi/agent/extensions/pi-personas;
                       # bindings written per user env as persona-active.json,
                       # keyed by session file name; personas.ts stores the
                       # library)
extras/pi-9router-ext/ # pi extension: the 9router provider. Autere FORK of
                       # pi-9router-ext 0.2.4 (MIT, LICENSE + README in the dir).
                       # Upstream's models.dev metadata fetch (external network
                       # call, 24h cache, fuzzy id lookup) is GONE: model
                       # capabilities come from 9router's own /v1/models payload
                       # (capabilities.vision -> input text+image, contextWindow,
                       # maxOutput). Upstream's lookup never resolved combo ids
                       # (deepseek-combo -> no metadata -> images silently
                       # stripped) and mis-resolved others. Combo thinking levels
                       # are pinned to null inline in mapNineRouterModel (pi
                       # treats a missing map entry as supported, so nulls are
                       # required) — this replaced extras/pi-combo-reasoning,
                       # which had to re-register the provider after async
                       # discovery to avoid racing it. ALWAYS INSTALLED and
                       # hidden from Settings → Extensions when the
                       # AUTERE_PROVIDER list contains 9router (ALWAYS_ENABLED_EXTRAS
                       # in user-settings.ts): absent from getAvailableExtras (not
                       # user-toggleable) but still listed on the Agent card's
                       # Extensions row while enabled, so its 9router status and
                       # recent-request detail modal stay available;
                       # reinstalled per env by reconcileExtraExtensions, and
                       # applied to sandboxed sessions too (the env extensions
                       # dir is mounted). Provider lists without 9router: not
                       # installed, and ensurePiEnv strips the legacy npm
                       # pi-9router-ext package entry so both never register
                       # the provider.
extras/pi-dedup/       # pi extension: elides exact-duplicate tool results
                       # (tool_result patch → pointer to the in-context first
                       # occurrence; append-time only so prompt caching keeps
                       # working; session_compact resets anchors). Savings
                       # approx 4 chars/token written per session to
                       # dedup-stats.json in the user's OWN pi env; the
                       # dashboard injects the requesting user's stats per
                       # request (withDedupSections) — global state stays
                       # user-agnostic, no cross-user exposure. SHIPPED but
                       # NOT auto-installed (entrypoint skips it); opt in
                       # per user via Settings → Extensions.
extras/pi-janitor/     # pi extension: idle-window context cleanup. Observes
                       # cache hits/misses per request (usage from the last
                       # assistant message) to learn the provider's effective
                       # cache retention; when a request goes out after an
                       # idle gap ≥ 2× the longest observed warm gap (floor
                       # 10 min — the cache is cold anyway, so history
                       # rewriting is free), stubs stale tool results, edit
                       # diffs and images older than the last 3 user turns.
                       # Decisions only grow during cold windows; warm calls
                       # replay byte-identical stubs so prompt caching keeps
                       # working. Per-call transform — the session file keeps
                       # full content. Sweep policy is user-configurable via
                       # the Settings card (janitorMinIdleSec floor 600,
                       # janitorWarmGapMultiplier 2, janitorKeepRecentTurns 3):
                       # saving materializes janitor-config.json into the
                       # user's env, which the extension mtime-caches and
                       # applies live — settings save skips the pi restart
                       # when only janitor keys change. Stats per session in
                       # janitor-stats.json (user's OWN env), injected per
                       # request by withJanitorSections().
extras/pi-autere/      # pi extension: agent-facing autere API — schedule/list/
                       # enable scheduled tasks (per-task model = provider/id from
                       # autere_find_models; currentProvider: true limits it to
                       # the caller's provider; allowedSessions adds extra
                       # messaging targets for the runs), find sessions with their latest
                       # messages, deliver a message to another session (an idle
                       # target is woken with a prompt; a mid-turn target gets
                       # it queued as a steer — the result reports queued:true),
                       # query a session's file changes (autere_session_changes: the
                       # Changes-tab log - path filter, optional diffs - so "did we
                       # change X in this session" survives a lost context),
                       # and only within the session's messaging links: tools pass
                       # ?fromSession / body.fromSession, so find_sessions lists,
                       # send_to_session reaches and session_changes reads only the
                       # parent, own task runs, the task's allowed target
                       # sessions and user-paired sessions; task
                       # mutations are limited to tasks the session created or a
                       # live run of that task (session-links.ts, Sessions -> Edit
                       # session -> Messaging), report its own model/provider and
                       # runtime status (autere_session_state: id, name, provider,
                       # model, thinking level, idle/active, context usage, cwd),
                       # create a standalone session (autere_create_session: optional
                       # name + initial prompt; always inherits the calling session's
                       # workdirs/sandbox, optional workdirs must be a subset of the
                       # calling session's workdirs, linked as a child session; never
                       # mounts docker.sock or widens the sandbox), bind a
                       # persona to the calling session (autere_persona: list /
                       # name-or-id / "none"; pi-personas re-reads the binding
                       # every turn, so a switch applies on the next turn), send an
                       # OS-level notification (send_notification — content ≤ 256
                       # chars, subject = session name/id, opens that session), and
                       # create/update an issue in the Issues view (autere_issue:
                       # id + severity + markdown content; same id = same issue)
                       # and work with them (autere_issues: list with id /
                       # acknowledged filters, acknowledge, delete). The tool
                       # descriptions carry the generic "keep checking until X,
                       # then report back" workflow (report + self-disable steps in
                       # a task-prompt footer); no domain wording. HTTP to this
                       # backend with the token ensurePiEnv writes to <pi env>
                       # /autere-agent.json (auth.ensureAgentToken +
                       # writeAgentAccess; baseUrl from AUTERE_BACKEND_URL, set in
                       # createMonitorServer); outside autere every tool fails with
                       # a clear error.
SKILL.md               # This file — canonical, in-repo
```

## AG-UI adapter (src/backend/agui.ts)

`POST /api/v1/agui` speaks the AG-UI protocol to external frontends
(CopilotKit etc.): `RunAgentInput` in, SSE run events out.

- `threadId` -> pi session file, persisted in
  `~/.autere/users/<user>/agui-threads.json`; an unknown id creates a session
  (the dashboard lists it), a known one resumes it. Conversation state is the
  pi session, so only the trailing `user` message is sent to pi.
- Translations live in `AguiTranslator` (pure, covered by
  `npx tsx src/backend/agui.check.ts
npx tsx src/backend/message-end.check.ts
npx tsx src/backend/idle-timeout.check.ts`): `stream_delta` -> TEXT/REASONING
  message events (one-to-one: the event already carries only the new chunk;
  a `history_upsert` snapshot passes through the same helper with full=true), `tool_start`/`tool_end` +
  `toolResult` history entries -> TOOL_CALL_START/ARGS/END/RESULT, `status`/
  `stats` -> STATE_SNAPSHOT (deduped). `turn_settled` (internal, emitted on
  agent_settled) -> RUN_FINISHED; `agent_end` cannot be used because it also
  fires between auto-retries.
- One TEXT/REASONING message ENDs only on id change, a tool call, or run end —
  never on a `streaming:false` snapshot, because pi re-broadcasts the finished
  entry: ending there and reopening produced a duplicate START for the same
  messageId (clients showed the text twice). A closed id is never reopened; a
  snapshot that does not extend what was already sent is dropped (logged at
  debug), since appending it would duplicate the content.
- Runs subscribe via `UserSession.subscribe()` (in-process listener that also
  sees events when no dashboard client views the session). Ends on
  `turn_settled`; a 2 s fallback finishes if an old pi never sends it.
- Client `context` entries go to the prompt inside `<agui-run-context>`;
  inline base64 content parts are saved into the env `uploads/` dir and
  referenced by path (images also inline to the model). A run keeps at most
  MAX_CONTEXT_CHARS (640 000) / MAX_CONTEXT_ENTRIES (100) of context — AG-UI
  defines no bound — and truncation is never silent: a `CUSTOM` event
  `autere.context_truncated` carries the counts and the context block gets a
  `NOTE: ... TRUNCATED ...` line for the agent. Client-defined tools
  and interrupts stay unsupported: pi has no frontend-tool callback.
- `forwardedProps.model` is `provider/model-id` (`parseModelRef`, model ids
  may contain slashes) and is applied through `session.setSessionModel` only
  after `session.waitForModel` confirms pi's catalog has it — a fresh process
  loads its catalog asynchronously and an immediate `rpc.setModel` is rejected,
  which used to leave the run on the default model. Unknown/malformed values
  are 400s that list the available models; a rejected model on a brand-new
  thread terminates and deletes that session so no empty entry is left behind.
- Activity events (`ACTIVITY_SNAPSHOT`/`ACTIVITY_DELTA`) exist because pi
  cannot inject events into its own stream. `runWriters` (user+thread -> that
  run's SSE writer, matched by session-file basename) is the only ingress:
  `buildActivityEvent()` validates an `agui_activity` tool call (content ->
  snapshot, `patch` -> delta, `messageId` defaults to `activityType`, payload
  <= 256 000 chars) and `emitAguiActivity()` writes it to the run streaming
  that session, answering 409 when none is attached (the agent then uses
  Markdown). Requires `POST /api/v1/agui/activity` (`API.aguiActivity`).
  Reasoning is bracketed: `REASONING_START` before the first reasoning message
  and `REASONING_END` when a text chunk, a tool or the run end closes the
  phase (the message itself may stay open — pi interleaves thinking). Not
  emitted at all: `STATE_DELTA` (snapshots only), `STEP_STARTED/FINISHED`,
  `RAW`, `SUBAGENT_STARTED/FINISHED/ERROR` (pi subagents have no event
  surface), interrupts/client tools.
- Concurrent runs on one thread answer `RUN_ERROR` code `agent_busy`; client
  disconnect aborts the turn (`forwardedProps.abortOnDisconnect: false` opts
  out). Cross-origin browser callers must use a bearer token — the CORS path
  refuses cookie auth to avoid CSRF.

## Streaming & Image Pipeline (important invariants)

- **Per-token updates**: `text_delta`/`thinking_delta` broadcast a tiny
  `stream_delta` payload — `{role, id, text}` where `text` is ONLY the new
  chunk (the client appends). Re-sending the message so far made a long answer
  O(n^2) bytes; every `STREAM_SNAPSHOT_CHARS` (8 KB) the backend sends a full
  `history_upsert` instead, which heals a lost delta. NEVER broadcast the full
  history buffer per token — multi-MB base64 images caused OOM/client freezes.
- **Full snapshots** (`stream_history`) carry images; sent on load, entry
  creation, message_end, tool events, session switch.
- **Streamed tool output** travels as `tool_output` deltas (`{id, text,
  replace}`) appended to the streaming `toolCall` entry — the buffer keeps the
  whole output (2 MB cap, then a tail with an ellipsis and `replace: true`), so
  an expanded card shows everything; a snapshot resend would be MB/s.
  The same channel carries streamed tool ARGUMENTS (Claude writes a file's
  content as one long JSON string): the value still being written fills the
  body while the call streams (replaced, not appended, when the open value
  switches keys), and the first output replaces it again.
- **Long-running tool cards follow their timestamp**: `promoteEntry()` moves a
  still-active call (codemode looping on bash output) to the end of the buffer
  once more than `ACTIVE_PROMOTE_GAP` (5) entries landed below it, stamping it
  with the current time; its result entry, which carries the completion time,
  is moved the same way. Clients get `history_remove` first so the following
  `history_upsert` appends instead of updating in place (check:
  tool-order.check.ts). A reload restores the session-file order (the call
  above its nested entries) until the next update promotes it again.
- **History entries** carry stable server-assigned `id`s (monotonic) —
  frontend React keys prefer them so expansion state and scroll anchoring
  survive broadcasts. toolCall→toolResult replacement inherits the id.
- **Tool-call arguments**: the model writes a call's arguments BEFORE
  `tool_execution_start` — `message_update` carries `toolcall_start` /
  `toolcall_delta` / `toolcall_end` (`toolcall-args.ts`). Start pushes a
  streaming toolCall card, deltas fill it with a best-effort preview of the
  complete fields (`partialToolArgs`, throttled 120ms), end finalizes the
  command. The card is adopted at `tool_execution_start` by tool call id
  (deltas only carry `contentIndex`, so pending calls are keyed by it), so
  the call renders as one entry from first token to result. Cards of calls
  that never execute are dropped on abort/error/agent_end. Pure logic
  covered by `npx tsx src/backend/toolcall-args.check.ts`.
- **Partial tool output**: `tool_execution_update` mutates the streaming
  toolCall entry's `partial` field (tail capped at 2000 chars, broadcasts
  throttled to 150ms) and re-upserts it by id; `tool_execution_end` replaces
  the entry with the full result. The call's `timeout` (event or args) is
  carried on `toolCall.timeout` and shown as a badge in the header.
- **pi event coverage** (`user-session.ts` `registerEventHandlers`): every
  `AgentSessionEvent` is either handled or explicitly listed as a deliberate
  no-op in `KNOWN_EVENT_TYPES` — anything else logs `unhandled RPC event
  type` so a new pi event cannot vanish silently. Notable handlers:
  `thinking_level_changed` -> `sessionState.thinkingLevel` (+ seeded from
  `get_state`); `summarization_retry_scheduled` / `compaction_end`
  (`errorMessage`, `aborted`, `willRetry`) -> chat system notices;
  `thinking_start` creates the block immediately (models that withhold
  reasoning stream start/end with no deltas — the empty block, rendered with
  a `…` placeholder, is the only activity signal); `text_start`/`text_end`
  -> per-block finalization (`textBlockStart` keeps
  interleaved text blocks from overwriting each other) and the streaming
  cursor stops before the tool-call phase; `tool_execution_end.durationMs`
  -> `toolCall.durationMs` badge; `parentToolCallId` -> indented nested call
  cards.
- **Extension UI dialogs**: pi's `ctx.ui.select/confirm/input/editor` block
  the extension (and the turn) until the client answers. `extension_ui_request`
  is broadcast as the `extension_ui` SSE event (null = dismissed), rendered
  by `ExtensionUiModal`, and answered through `POST /session/extension-ui`
  -> `extension_ui_response` written straight to pi's stdin
  (`rpc.respondExtensionUi`, not an RPC command — pi sends no response).
  `notify` becomes a chat system line; `setStatus`/`setWidget`/`setTitle`/
  `set_editor_text` are terminal chrome and dropped. Pending dialogs are
  dismissed when the pi process stops.
- **Images**: max 4 attachments × 8MB, `image/*` mime, base64 without data:
  prefix over the wire (`MAX_ATTACHED_IMAGES`, `MAX_IMAGE_BYTES` in routes.ts).
- **Optimistic UI**: DashboardPage injects pending user messages (⏳) on
  successful send; retired when a broadcast contains the same text.
- **Scroll**: `.stream-box` anchors in JS (StreamCard `scrollAnchorRef`):
  scrolled-up users get the reading message pinned at its offset after every
  update (`overflow-anchor: none` — CSS anchoring fought React remounts);
  at bottom, autoscroll + a ResizeObserver re-pin on box resize.

## Mobile/PWA notes

- **OS-level notifications (Web Push)**: Settings → Notifications (`NotificationsSection.tsx`)
  subscribes the browser (`GET /notifications/vapid-public-key` → `POST
  /notifications/subscribe`); subscriptions are stored per user. The backend
  pushes `{ title, body, path, tag }` (`src/backend/notifications.ts`) for
  five kinds — `explicit` (agent tool `send_notification`, content ≤ 256
  chars, enforced by tool AND route), `taskStart` (scheduler, after the run's
  pi session exists), `turnEnd` (UserSession, first 256 chars of the last
  assistant message), `allDone` (idle with nothing queued, checked 3 s
  after a turn ends) and `issue` (POST /issues created or changed an issue,
  toggle `notifyIssues`). Title = session name, id when unnamed; `path` is
  scope-relative (`session/<id>`) and resolved inside `public/sw.js`
  (`push` renders, `notificationclick` focuses/opens the app there), so no
  reverse-proxy base path travels with the notification. Toggles are normal
  settings keys (`notifyExplicit/TaskStart/TurnEnd/AllDone`, default on
  except all-done, live-read → they are in the settings-save live-apply list,
  no pi restart). Two policies (pure, in `shared/notifications.ts`):
  `notifyTurnEndAfterMinutes` (0 = every time) gates BOTH turn-end (per
  turn) and `allDone` (measured over the whole quiet-to-quiet work block —
  queued turns count as one run); a turn-end notification sent moments ago
  suppresses `allDone`, so enabling both never double-notifies one moment.

- **Email (SMTP) channel**: the same Notifications page has an `Email (SMTP)`
  toggle (`notifySmtp`, opt-in) with per-user server settings — host, port
  (default 587), TLS mode `starttls|implicit|none`, optional user/password,
  and one address used as both sender and recipient (`notifyEmailAddress`).
  When enabled AND valid (host + syntactically valid address + sane port/TLS →
  `getSmtpConfig` returns null otherwise), every enabled kind is ALSO emailed
  (`nodemailer`, fresh transport per mail, ~30 s socket timeouts, server's
  refusal text in the error log/reason) — kind toggles and the minimum
  length gate both channels. When no channel delivers, the returned
  `reason` joins them (`no subscribed device…; email: …`).

## Development

```bash
npm install
npm run dev          # frontend (vite) + backend (tsx watch) concurrently
npm run build        # build frontend to dist/
npm run typecheck    # backend + frontend tsc
npm start            # backend only
```

## Docker sandbox

`piSandboxImage` user setting (Settings → Sandbox) runs each pi agent
session inside Docker (default suggestion: the project's own slopbox image).
Only the needed volume subpaths are mounted (current user's pi-env dir and
session cwd at their original paths — never the whole home volume, which
would expose other users' pi-envs); `/tmp` is tmpfs. The host
`/var/run/docker.sock` is NOT mounted by default: an admin may explicitly
allow it per user, which is root-equivalent host access. When allowed and
enabled, the socket is forwarded with its host GID. The container is forced
`--user <backend uid>:<gid>` with `no-new-privileges` (no root or setuid /
sudo escalation); image defaults to `randomcodemonkey.org/slopbox:latest`
(off via `PI_SANDBOX_IMAGE=off`, used by the e2e backend). `$HOME` is a
persistent per-user volume (`autere-home-<user>`, created lazily and owned by
the sandbox UID) so `~/.cache` etc. survive spawns. Sandbox containers are
named after the session label (`autere-<slug>`, plus a session-file suffix
on respawns so equal labels never collide) and carry a `parent=<backend
container>` label. Host networking keeps the model router reachable on
localhost. Backend wiring: `rpc-client.buildSandboxCommand` +
user-session spawn options.

`piSandboxWorkdirs` (Settings → Sandbox → Default Workdirs, admin only)
pre-fills the New session dialog's workdir list, so checkouts under e.g.
`~/repositories` need no manual entry per session. It is a UI default only:
the backend still validates whatever the dialog sends, and clearing the list
there creates a session without workdirs (a host session when the sandbox is
off).

## Testing

```bash
npm run test:component   # component tests (fast, no backend server)
npm run test:e2e         # builds frontend, starts isolated backend (slow ~4-5min)
npm run test:all
# Run ONE e2e group instead of the whole suite (isolated backend, faster):
npx tsx cypress/e2e/support/run-one.ts cypress/e2e/dashboard.cy.ts
```

- **Always write tests for new features** (component tests preferred; e2e is
  expensive and flake-prone with slow models — 60s timeouts can flake when
  the model goes on tool-call sprees).
- **e2e is split into logical specs** (cypress/e2e/*.cy.ts): chat,
  dashboard (UI smoke), model-selection, realtime, sessions-flow (create/
  switch), sessions-modal (incl. lazy-spawn), settings, stream-reload,
  edits-feature, tasks, tools. **Each spec is self-sufficient and
  order-independent**: it seeds its own state (cy.task('seedSession')), must
  pass in isolation (run-one.ts), and must leave shared env state intact
  (net-zero mutations). No spec may rely on other specs having run first.
- Component tests run on the Vite dev server: `cy.intercept` does NOT work for
  network requests — intercept HTTP from the app only where it uses
  `fetch`/XHR normally, stub `window.fetch` otherwise.
- `selectFile` contents must use `Cypress.Buffer.from(b64, 'base64')` —
  Blobs/ArrayBuffers serialize to `{}` across the bridge.
- Real multi-touch pinch can't be simulated in component tests — test gesture
  logic via double-click/wheel/click paths.
- Failure screenshots land in `cypress/screenshots/` — READ them (the read
  tool renders images); they usually reveal the root cause instantly.
  Cypress wipes the folder each run.
- E2E runs in an isolated temp env (`AUTERE_PI_ENVS_DIR`); deleted sessions
  are MOVED to `~/.autere/deleted-sessions/`.

## CLI & Config

```bash
npx tsx src/backend/index.ts \
  --port 3456 --monitor-auth true --monitor-password pw \
  --provider 9router,anthropic --model <model-id> --idle-timeout 30 -- [pi args]
```

**Providers and models** — `AUTERE_PROVIDER` is a comma-separated allowlist
of pi providers the UI exposes; the first entry is the default provider for
new sessions (unset/empty = `9router`). `getAllowedProviders()` /
`getPiDefaultModel()` live in user-settings.ts;
`filterAllowedProviders()` / `markDefaultModel()` in utils.ts scope EVERY
model list (bootstrap, SSE `models`, `GET /session/models`, `POST
/models/available`) to the allowlist and flag the pi default. A new session
accepts optional `provider` + `modelId` (POST /sessions) and is switched
with pi's `set_model` after spawn; the chat model dropdown changes provider
on the fly (grouped per provider when several are exposed). Provider
credentials are the user's responsibility and live per provider in the
user's pi env (`auth.json`, or `models.json` keys) — configure them via
`pi` `/login` or manually (README "Using other providers"); pi only lists
providers with usable credentials. Self-check:
`npx tsx src/backend/providers.check.ts`.

Env: `PI_MONITOR_PASSWORD`, `PI_MONITOR_AUTH`, `PI_IMAGES_MODEL`,
`AUTERE_ADMIN_USER` (default `admin`), `AUTERE_ADMIN_PASSWORD` (default
`admin`), `AUTERE_OIDC_ISSUER` / `AUTERE_OAUTH2_SERVER` (OIDC issuer for JWT
bearer auth), `AUTERE_OIDC_AUDIENCE`, `AUTERE_OIDC_USER_CLAIM`,
`AUTERE_OIDC_AUTO_PROVISION` (default false: IdP users must exist in the
users registry), `AUTERE_CORS_ORIGINS` (comma-separated browser origins, `*`
= any), `AUTERE_CORS_CREDENTIALS` (true = listed origins may send cookies;
default bearer-only), `AUTERE_CORS_METHODS` / `AUTERE_CORS_HEADERS`
(preflight allow-lists).

**Roles** (hierarchy: chat < control < admin, enforced per API call in
`requiredRole()` / `hasRole()` in auth.ts):

- **chat** — converse and view: send/abort/compact, sessions, models, state
- **control** — everything except restarting autere itself: settings save,
  personas library, scheduled tasks, session deletion
- **admin** — everything, including `/api/restart-backend` and user
  management (Users view + `/api/users*` endpoints)

The admin account comes from `AUTERE_ADMIN_USER`/`AUTERE_ADMIN_PASSWORD`
(falling back to the monitor password, then `admin`/`admin`). The legacy
shared `user` account (monitor password) has the `control` role and only
exists when a monitor password is configured.

## MCP servers

Per user, in `~/.autere/pi-envs/<user>/mcp.json` (`mcp-config.ts`, routes
`GET/PUT /api/v1/settings/mcp/:name`). It is **not** on the env `SEED_FILES`
list: a master entry usually carries `env`/`headers` secrets, and seeding it
put the admin's tokens in every user's settings page. Writes create the env
dir, so a user who never ran pi can still configure servers (check:
`npx tsx src/backend/mcp-config.check.ts`). `GET` strips `env`/`headers`/
`oauth`; stdio config is `control` inside the sandbox, `admin` otherwise.
Hidden tools: the edit modal's "Hidden tools" field writes pi's
`toolExposure: {"<glob>": "hidden"}` (validated in `validateMcpServer`, so a
typo cannot make pi drop the entry). pi excludes `hidden` tools from codemode
`searchTools()`/`ALL_TOOLS`/`describeTool()`, from `tool_search`, and from the
model's tool set — no autere-side filtering exists, the filter IS the mcp.json
field. Hand-written non-hidden overrides (`search_code: direct`) are preserved;
an empty field drops the key. Applies at the next pi spawn (mcp.json is read at
session start).

## User management

Admin-managed account registry in `~/.autere/monitor-users.json`
(`AUTERE_USERS_FILE` overrides — e2e sets it; a future sqlite table would
replace `src/backend/users.ts`'s JSON load/save only). Seeded ONCE from
`AUTERE_ADMIN_*` / monitor password when the file doesn't exist; afterwards
the file is authoritative (env password changes no longer reset accounts —
delete the file to re-seed). Passwords are scrypt hashes (`s2:salt:hash`).

- Admin UI: Users view (`/session/:id/users`, Header button for admin role
  only) — `UsersCard.tsx`: create/edit/delete users, per-user
  `allowedDirs: [{path, access: 'read'|'rw'}]` (the future per-user container
  mounts), role, optional password reset. Guards: no self-delete, no
  deleting/demoting the last admin.
- Endpoints: `GET/POST /api/users`, `POST/DELETE /api/users/<name>` (admin),
  `POST /api/auth/change-password` (self, any role).
- File browser: `GET /api/browse/roots|list|read`, `POST /api/browse/write|delete`
  (src/backend/files.ts). Roots = the user's `allowedDirs`; without any, the
  admin gets `$HOME` and everyone else a dedicated `~/.autere/work/<user>` dir
  (a chat user with a `$HOME` root could read `autere-auth-tokens.json` and
  become admin). `AUTERE_DIR` (except `work/`), `PI_DIR`, the token file and
  the users file are refused for every user/root — `resolveInRoots` is the one
  gate, symlinks are realpath-resolved first. self-check:
  `npx tsx src/backend/file-roots.check.ts`.
  list/read are chat-level, write/delete need `control` AND an `rw` root,
  enforced server-side per request.
- Forced password change: new users (and admin password resets) get
  `mustChangePassword`; the backend 403s every API call except
  change-password/logout until it is cleared, and the frontend shows a
  full-screen ChangePasswordScreen (App.tsx).
- Deleting a user removes their auth tokens (sessions invalidated) and
  terminates their pi processes; their pi env dir stays on disk.

Logs (supervisord instance): `~/log/autere.out.log` / `~/log/autere.err.log`
(err log includes EVENT LOOP LAG warnings — useful for diagnosing load).

Data: per-user pi envs in `~/.autere/pi-envs/<user>/` (sessions/, settings.json,
personas.json, persona-active.json, persona-markers.json, dedup-stats.json,
skills/<name>/ — user skill packages, prompts/<name>.md — skill prompt
templates, autere-agent.json — pi-autere's backend baseUrl+token),
`~/.autere/users/<user>/` (settings.json, scheduled-tasks/,
push-subscriptions.json — Web Push, issues.json — agent-created issues),
`~/.autere/tool-scripts.json` — scripted tools (global), `~/.autere/vapid-keys.json`,
`~/.autere/deleted-sessions/`, `~/.autere/monitor-auth-tokens.json`,
`~/.autere/monitor-last-session.json`.

## Scripted tools (Tools view)

A **scripted tool** is one JavaScript source the admin writes on the Tools
page; it must define `toolCall(...)`. The function's parameter names are the
tool's parameters (a `name = default` parameter is optional), so the caller —
the API or an agent — supplies exactly those arguments; unknown or missing
required ones are 400s. Scripts are modules (top-level `await`/`import` work)
and must return a JSON-serializable value.

- API: `GET /api/v1/tools` (chat — list with source), `POST /api/v1/tools`
  (admin, 409 if the name exists), `PUT /api/v1/tools/{name}` (admin,
  create-or-replace), `DELETE /api/v1/tools/{name}` (admin),
  `POST /api/v1/tools/{name}/run` (chat, body `{ args: {...} }`, 409 when
  disabled). Changes broadcast the `tools` SSE event to every connected user.
- The script NEVER runs in the backend process. Each run spawns
  `node --permission --input-type=module -` with the program on stdin, an
  empty env and the result marker protocol; the timeout kills it with SIGKILL.
  `allowFs` / `allowNet` (both default **false**) opt the tool into, respectively,
  an empty throwaway directory (`cwd`, `HOME`, `TMPDIR` and the only
  `--allow-fs-*` entries, removed after the run) and `--allow-net`. There is no
  way for a tool to reach the host filesystem.
- Agent surface (pi-autere): `autere_tools` (list, full source with a name),
  `autere_save_tool`, `autere_delete_tool`, `autere_run_tool`. The backend
  enforces the admin role — a non-admin agent gets 403 on save/delete.

## Conventions

- **Errors are never silently swallowed.** Backend: always log, and broadcast
  to the frontend where possible. Frontend: always surface to the user.
- **Routing** via react-router with real routes; the wildcard route is only
  for 404.
- **Mobile/PWA matters**: the dashboard is used from an iPhone home-screen
  pin. Keep tap targets stable across layout changes, avoid disable-induced
  focus loss mid-tap, and set `-webkit-text-size-adjust: 100%` is already in
  place (don't reintroduce landscape font inflation).

### Frontend styling (mandatory)

One stylesheet — `src/frontend/styles.scss` — over four token themes
(`src/frontend/themes/*.scss`). **There is no CSS framework.** Never emit
Bootstrap/Tailwind-style classes (`text-bg-warning`, `d-none`, `items-center`,
`btn btn-primary` from Bootstrap markup): nothing defines them, the element
renders unstyled, and that is worse than a slightly wrong style.

Reuse the existing primitives instead of inventing styles:

| Intent | Class |
| --- | --- |
| Chip / pill label | `badge` + `success` `danger` `warning` `info` (`pulse` = live) |
| Block button (form, modal footer) | `btn btn-primary` / `-info` / `-danger` / `-warning` / `-abort` / `-compact` / `-default` |
| Inline button (toolbar, action row) | `btn btn-row btn-<variant>` |
| Dense inline button (table row, list action) | `btn btn-sm btn-<variant>` |
| Table | `<table class="data-table">`; cells get `data-label` for the mobile card layout |
| Input in a table / settings card | `settings-input` |

Rules:

- Colours, borders, radii and spacing come from `var(--c-*)` tokens — no raw
  hex/rgb values — so all four themes keep working (check midnight and light).
- A new look is a new modifier next to the existing ones in `styles.scss`
  (e.g. `.badge.accent { ... }`), never a one-off rule on a page class.
- Page-local classes predating this vocabulary (`.changes-badge`,
  `.skills-badge`, `.status-badge`, `.models-default-badge`) are grandfathered:
  don't copy them into new UI.

### HTTP API conventions (mandatory, every change)

The API is versioned under **`/api/v1`** and documented with OpenAPI 3.
These rules apply to EVERY new endpoint, rename, or behavior change:

1. **Paths live in exactly one file: `src/shared/api-paths.ts`.** It is the
   single source of truth shared by the backend, the web UI and the TUI.
   - Never hardcode an API path string anywhere else — not in components,
     hooks, the TUI, or tests that can import it.
   - Web UI: import `{ API } from '../api-paths'` (re-export) and wrap with
     `url(...)` for the reverse-proxy base path.
   - TUI: import `{ API } from './api.js'` (re-export of the shared module).
   - Backend regex matchers are built from `API_PREFIX` in routes.ts.
   - Backend-emitted URLs that reach the frontend (stream-history image/file
     URLs) must also come from `API.images(...)` / `API.files(...)`.
2. **REST verbs and resources**
   - `GET` read, `POST` create or execute an action, `PUT` replace a
     subresource, `DELETE` remove. No verb-in-path endpoints (`/x/delete`,
     `/set-y`) — use `DELETE /x/{id}`, `PUT /y`.
   - Plural collections (`/api/v1/sessions`), singular for the VIEWED
     session's operations (`/api/v1/session/...`, target selected by a
     `sessionId` body field or query param).
   - Path params in the table as regex groups; OpenAPI templates use
     `{param}` placeholders.
3. **Status codes**
   - 200 default; 201 for creates (POST .../tokens, .../personas,
     .../users, POST /sessions); 202 for accepted async work.
   - 400 invalid input (incl. malformed JSON — `readBody` rejects with
     `statusCode`), 401 unauthenticated, 403 insufficient role, 404 missing,
     405 wrong method (the dispatcher adds an `Allow` header), 409 state
     conflict (e.g. no viewed session, compaction already running),
     413 oversized body, 500 failure, 503 dependency unavailable.
   - Unauthenticated callers get 401 before 404/405 — paths are not
     enumerable without a session.
4. **Response envelope**: every JSON response is `application/json` and
   either `{ success: true, data?..., ... }` or
   `{ success: false, error }`. No HTML error bodies on API routes.
5. **Route registration**: add to the route table in `routes.ts` via
   `route({ method, path, template, role, tag, summary, status?, handler })`.
   `role` is one of `chat < control < admin` (declared per route; auth.ts
   owns only the hierarchy). `tag` + `summary` feed the OpenAPI document —
   write them for an external API consumer. Public (no-auth) routes set
   `isPublic: true` and must be limited to auth + docs endpoints.
6. **OpenAPI**: served automatically at `GET /api/v1/openapi.json` from the
   route table — registering a route with a good `template`/`summary` is
   what documents it. Keep them accurate when changing behavior.
7. **Auth model**: `POST /api/v1/auth/login` sets an HttpOnly cookie AND
   returns a bearer token (non-browser clients); API requests authenticate
   with cookie or `Authorization: Bearer`. CORS allows the
   `Authorization` + `X-Autere-Client-Id` headers; same-host origins are
   always allowed, `AUTERE_CORS_ORIGINS` adds explicit cross-origin browser
   origins and `AUTERE_CORS_CREDENTIALS=true` lets them send the cookie
   (cors.ts, self-check `npx tsx src/backend/cors.check.ts`). When
   `AUTERE_OIDC_ISSUER` (alias `AUTERE_OAUTH2_SERVER`) is set, a
   JWT-shaped bearer is validated against that OIDC provider instead:
   discovery + JWKS are cached, roles still come from the users registry
   (unknown token users are rejected unless `AUTERE_OIDC_AUTO_PROVISION=true`,
   which grants the default `chat` role), and the per-request result is
   kept in a WeakMap keyed by the request (`authenticateOidc` runs before
   both the public and the protected dispatch). Opaque tokens are
   unaffected; `c.token` for OIDC requests is `oidc:<user>` (never the JWT).
8. **Tests**: update cypress specs through the same constants (import from
   `src/shared/api-paths` where possible) and adjust methods
   (`PUT`/`DELETE`) alongside the frontend.

Checklist for a new endpoint:
- [ ] constant in `src/shared/api-paths.ts`
- [ ] `route({...})` entry in `routes.ts` (verb, role, tag, summary)
- [ ] frontend/TUI callers use the constant + correct verb
- [ ] cypress stubs/intercepts updated
- [ ] `npm run typecheck` + targeted cypress run
