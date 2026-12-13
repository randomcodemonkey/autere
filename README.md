# autere

Autere is a web frontend and orchestrator for the [Pi Coding Agent](https://pi.dev/), with multi-user and multi-session support. Sessions are mutliplexed to all clients of a user - you can start on your laptop, move to your phone and continue the same session seamlessly.

Supports multiple users, allows sandboxing your Pi agents into docker containers with only specific directories mounted. Provides a full CLI for integrations. Use from anywhere, if you expose Autere over a network.

![Autere Chat](screenshots/autere-main-chat.png)


## Installation and Running


Optionally build the docker image with the included `build.sh` script, you may also use any of the published [packages](https://github.com/randomcodemonkey/autere/pkgs/container/autere):

```bash
./build.sh                       # build with defaults
./build.sh -h                    # show build options
```

The service is intended to be ran with docker-compose. All configuration is via env variables (see below for supported variables). 

### Running

Start Autere backend using the default [docker-compose.yaml](docker/docker-compose.yaml) file.

```bash
mkdir autere && \
curl -o autere/docker-compose.yaml "https://raw.githubusercontent.com/randomcodemonkey/autere/refs/heads/main/docker/docker-compose.yaml" && \
$(cd autere && docker compose up -d)
```

`/var/run/docker.sock` is required for sandboxed pi sessions - without it the backend cannot start session containers. Admin user may set 'sandbox' image to 'off' in their per-user settings, or disable sandboxing globally by setting env `AUTERE_SANDBOX_IMAGE=off`.

When mounting docker.sock inside the autere container, you **must** use `--group-add <gid>` in the docker run command, where gid matches the group of the socket inside the autere container (on linux this matches the group of the socket on the host, `getent group docker` - on MacOs it is easiest to mount the socket and check what group it ends up having)

`/home/autere` must not be mounted into the Autere container, instead mount the more specific folders `/home/autere/.autere` and `/home/autere/.pi`

The default [docker-compose.yaml](docker/docker-compose.yaml) also mounts shared config/cache volumes into the container — `~/.config`, `~/.cache`, `~/.npm`, `~/.m2`, `~/.ivy` — and sets `GIT_CONFIG_GLOBAL`, `XDG_CACHE_HOME` and `XDG_CONFIG_HOME` to match. These same volumes and env variables apply to sandboxed pi sessions too: the sandbox automatically mounts each shared dir at the identical path and forwards `XDG_CONFIG_HOME`/`XDG_CACHE_HOME` (and `GIT_CONFIG_GLOBAL` when the gitconfig exists), so sandboxed and non-sandboxed sessions share the same caches and git identity. Keep these mounts as named volumes — the sandbox mounts them by name.

### Initial configuration

Once started, the Autere Web UI is available at **http://localhost:3456** and 9router, if enabled, at **http://localhost:20128**.

The default `9router` instance requires an API key which you can obtain from the 9router dashboard. You will need to change the 9router password on first login, and add some provider(s) and model(s) to 9router before it can be used in Autere. Once 9router is configured, you need to configure the API key and 9router Web Dashboard password via *Settings -> 9Router* in the Autere Web UI.

### Using other providers

Autere is designed for 9router but can expose any set of `pi` providers. Set `AUTERE_PROVIDER` to a comma-separated list; the first entry is the default provider for new sessions:

```bash
docker run -e AUTERE_PROVIDER=9router,anthropic,github-copilot ...
```

The list scopes what the Autere UI offers: the New Session provider/model pickers, the session model dropdown and the scheduled-task model list. Providers outside the list are hidden even if pi has credentials for them. With `9router` in the list the bundled 9router extension stays installed; without it, 9router is not registered at all.

Provider credentials are per-user pi configuration. Each Autere user needs a usable credential for the providers they use, configured either interactively through pi in the running Autere container:

```bash
docker exec -it autere pi
```

Enter `/login` and follow the instructions for the provider. See [Pi Providers documentation](https://pi.dev/docs/latest/providers) for details. A credential can also be placed manually in the user's pi environment (`~/.autere/pi-envs/<user>/auth.json`, or a key in `models.json`). Models only appear in Autere once their provider has a usable credential in that user's environment.

### Authentication

The fixed `admin` account is created on first start from `INITIAL_PASSWORD` (defaults to `admin`).

The CLI authenticates with the same accounts (`autere login admin <password>`), storing its token in `~/.autere/cli-config.json`.

#### OIDC / OAuth2 bearer tokens

Set `AUTERE_OIDC_ISSUER` (alias: `AUTERE_OAUTH2_SERVER`) to your OpenID
Provider's issuer URL and autere also accepts `Authorization: Bearer <jwt>`:

- Discovery: `<issuer>/.well-known/openid-configuration` (falls back to
  RFC 8414 `/.well-known/oauth-authorization-server[/<path>]`). The env value
  may also be the discovery URL itself.
- Signatures are verified against the provider JWKS (`RS*`, `PS*`, `ES256/384/512`,
  `EdDSA`); `iss`, `exp`/`nbf`/`iat` (60 s leeway) and, when
  `AUTERE_OIDC_AUDIENCE` is set, `aud` are checked. JWKS/discovery are cached
  for an hour (a stale copy keeps working through provider blips).
- Identity: `AUTERE_OIDC_USER_CLAIM` (default chain `preferred_username` ->
  `email` -> `sub`), sanitized like any username. Roles stay autere's own: a
  token user that exists in Users gets that account's role. Unknown IdP users
  are rejected by default — set `AUTERE_OIDC_AUTO_PROVISION=true` to accept
  them with the default `chat` role (they are not added to Users and cannot
  be given roles there until created). **Only trust an IdP whose usernames
  you control**, since a username matching `admin` authenticates as autere's
  admin.
- Opaque autere tokens (login cookies, CLI/API tokens) keep working unchanged.
  Tokens from an IdP with a private CA need `NODE_EXTRA_CA_CERTS=/path/ca.pem`.

Cross-origin browser clients still need to send the token as a bearer header
(see [AG-UI protocol](#ag-ui-protocol)); the login cookie is same-origin only.

### CORS (cross-origin browser clients)

The dashboard is same-origin and needs no CORS configuration. Browser clients
on another origin (a chat UI, a CopilotKit/AG-UI frontend) are configured with
env vars:

```bash
# exact page origins; `*` allows any origin
AUTERE_CORS_ORIGINS=http://localhost:21080,https://chat.example.com
# let those origins send the login cookie (Access-Control-Allow-Credentials)
AUTERE_CORS_CREDENTIALS=true
# preflight answer (defaults shown)
AUTERE_CORS_METHODS="GET, POST, PUT, DELETE, OPTIONS"
AUTERE_CORS_HEADERS="Content-Type, Accept, Authorization, X-Autere-Client-Id"
```

- The response always echoes the **exact** origin (`*` only when the wildcard
  is configured, and never together with credentials).
- `AUTERE_CORS_CREDENTIALS=true` enables `Access-Control-Allow-Credentials: true`
  for origins listed in `AUTERE_CORS_ORIGINS`, which makes cookie
  authentication usable from that origin and also lets `/api/v1/agui` accept
  cookie-authenticated runs from it. Only list origins you trust with the
  user's session: a cross-site request from one of them carries the cookie.
- Without credentials, allowed origins authenticate with a bearer token (OIDC
  JWT or autere API token).
- Same-host origins are always allowed; anything else gets no CORS headers.

### Running behind a proxy

Autere can be ran behind a proxy and supports the standard `x-forwarded-prefix` header to allow Autere to be proxied behind a non-root path.

### Configuration (system env)

| Variable | Default | Description |
|----------|---------|-------------|
| `AUTERE_PORT` | 3456 | HTTP server port |
| `AUTERE_AUTH` | true | Enable/disable authentication |
| `INITIAL_PASSWORD` | `admin` | Initial password for the `admin` user and 9router |
| `AUTERE_PROVIDER` | 9router | Comma-separated pi providers exposed in the UI (first = default for new sessions) |
| `AUTERE_MODEL` | - | Pi model ID (`provider/model` supported) |
| `AUTERE_IDLE_TIMEOUT` | 30 | Minutes before idle pi sessions are terminated |
| `AUTERE_NINE_ROUTER_URL` | `http://localhost:20128` | Backend-managed 9router URL |
| `AUTERE_SANDBOX_IMAGE` | ghcr.io/randomcodemonkey/autere:latest | Docker image for sandboxed pi sessions (`off` disables sandbox mode) |
| `AUTERE_OIDC_ISSUER` | - | OIDC issuer (or discovery URL) for JWT bearer validation; alias `AUTERE_OAUTH2_SERVER` |
| `AUTERE_OIDC_AUDIENCE` | - | Required `aud` claim value for OIDC tokens (unset = any audience) |
| `AUTERE_OIDC_USER_CLAIM` | - | Claim used as the autere username (default `preferred_username` -> `email` -> `sub`) |
| `AUTERE_OIDC_AUTO_PROVISION` | false | Accept IdP users that are not in autere's Users (with the default `chat` role) |
| `AUTERE_CORS_ORIGINS` | - | Comma-separated browser origins allowed to call the API cross-origin (`*` = any) |
| `AUTERE_CORS_CREDENTIALS` | false | Allow listed origins to send cookies (`Access-Control-Allow-Credentials: true`) |
| `AUTERE_CORS_METHODS` | GET, POST, PUT, DELETE, OPTIONS | `Access-Control-Allow-Methods` for preflight |
| `AUTERE_CORS_HEADERS` | Content-Type, Accept, Authorization, X-Autere-Client-Id | `Access-Control-Allow-Headers` for preflight |

## Architecture

### Data files

Global (under `~/.autere/`):

| File | Contents |
|------|----------|
| `autere-users.json` | User registry (roles, password hashes, allowed dirs) - seeded on first start, authoritative afterwards |
| `autere-auth-tokens.json` | Active login tokens (30-day expiry) |
| `users/<user>/settings.json` | Per-user (persisted) settings values |
| `users/<user>/scheduled-tasks.json` (+ `scheduled-task-logs/`) | Scheduled tasks and run logs |

Per-user pi env (under `~/.autere/pi-envs/<user>/`):

| File | Contents |
|------|----------|
| `sessions/*.jsonl` | Pi session transcripts (current last id in `last-session.json`) |
| `file-changes/*.jsonl` | Per-session file change log (Files -> Session Edits) |
| `images/`, `uploads/` | Generated images / session attachments |
| `9router-config.json` | 9router endpoint + per-user settings overrides |
| `models.json` | pi custom models (Settings → Models "Add model") and model overrides (per-model edits, per-input-type forcing) |
| `settings.json` | pi settings for the session environment |
| `mcp.json` | MCP servers for this user's pi sessions (Settings → MCP Servers; per user, not seeded from the master env) |
| `janitor-config.json`, `dedup-stats.json` | Extension state (live-read) |

### REST API

All endpoints are versioned under `/api/v1`. The full machine-generated spec is served at
`/api/v1/openapi.json` - no endpoint list is kept in this document.

Run Swagger UI against a local backend:

```bash
docker run --rm -p 8081:8080 -e SWAGGER_JSON_URL=http://localhost:3456/api/v1/openapi.json swaggerapi/swagger-ui
# open http://localhost:8081 - for auth'd calls, first POST /api/v1/auth/login and set the returned bearer token via the Authorize button
```

### SSE

Stream: `GET /api/v1/events` (per-user, scoped to the viewed session where applicable). Heartbeats every 3s.

| Event | Data |
|-------|------|
| `status` | session state (model, isStreaming, compacting, sessionId, ...) |
| `stats` | token usage/cost |
| `stream_history` | full history snapshot (connect/reload) |
| `history_upsert` | entries appended or replaced by stable id |
| `history_remove` | entry ids removed |
| `stream_delta` | `{role, id, text}` — only the NEW chunk of the streaming entry (a full snapshot arrives as `history_upsert` every 8 KB and on completion) |
| `tool_start` / `tool_end` | tool lifecycle |
| `models` / `sessions` / `extensions` | resource lists |
| `navigate` | server-commanded frontend navigation |
| `new_session_creating` | new session creation in flight |
| `error` | error message |
| `heartbeat` | keep-alive |

History entry `role` values: `user`, `assistant`, `thinking`, `toolCall`, `toolResult`, `edit`, `file`, `image`. Non-renderable pi roles (e.g. `model_change`) are dropped.

### AG-UI protocol

AG-UI clients (CopilotKit, `HttpAgent`, any SDK) can talk to autere over
`POST /api/v1/agui`: the request body is a `RunAgentInput`
(`threadId`, `runId`, `messages`, `context`, `forwardedProps`) and the response
is an SSE stream of AG-UI events (`RUN_STARTED`, text deltas, `REASONING_START`
/ `REASONING_MESSAGE_*` / `REASONING_END`, tool-call events, `STATE_SNAPSHOT`,
optional `MESSAGES_SNAPSHOT`, `RUN_FINISHED` or `RUN_ERROR`).

- **threadId is the conversation.** autere maps it to a pi session file
  (`~/.autere/users/<user>/agui-threads.json`). An unseen `threadId` creates a
  new session; later runs resume the same session (respawned on demand after
  the idle timeout). History lives in the session, so only the trailing `user`
  message of `messages` is sent to pi.
- **Client context never lives in browser-only state.** `context` entries are
  appended to the prompt inside `<agui-run-context>`; inline `data` content
  parts (images/documents) are saved into the session's uploads dir and
  referenced by path (images are also shown to the model), so pi's tools can
  use them. One request carries at most 640 000 characters / 100 entries of
  `context` (the AG-UI spec sets no bound); when a client sends more, autere
  emits a `CUSTOM` event `autere.context_truncated` (`{sentEntries, sentChars,
  keptEntries, keptChars}`) and adds a `NOTE: ... TRUNCATED ...` line to the
  context block so the agent knows its context is incomplete.
- **forwardedProps**: `personaId` (persona name or id from that user's
  library — binds the session's persona on new and resumed threads), `model`
  (`provider/model-id`, same; validated against pi's live catalog — a freshly
  spawned session loads it asynchronously, so autere waits for the model
  before prompting, and an unknown or malformed value is a `400` listing what
  is available instead of silently falling back to the default), and for new
  threads only `sessionName`,
  `workdir`/`workdirs` (admin); plus `sessionFile` (adopt an existing
  session), `historySnapshot: true` (emit a `MESSAGES_SNAPSHOT` of the stored
  conversation), and `abortOnDisconnect: false` (keep the turn running when
  the client aborts).
- **Activity events (structured UI).** AG-UI 1.0 activity events carry
  rich surfaces a chat transcript renders badly — tables, charts, A2UI
  components. The agent emits them with the `agui_activity` tool
  (`activityType`, `content` -> `ACTIVITY_SNAPSHOT`, or `patch` -> RFC 6902
  `ACTIVITY_DELTA`), which posts to `POST /api/v1/agui/activity` and is
  written into the live run's stream. `messageId` defaults to the
  `activityType`, so re-sending the same surface replaces it instead of
  stacking. Activity events live inside a run: with no AG-UI client attached
  the tool gets `409` and falls back to Markdown.
- **Not supported:** client-defined `tools` (pi has no frontend-tool callback),
  human-in-the-loop interrupts (`resume`/`interrupts`), `STATE_DELTA` (state
  is only ever snapshotted), `STEP_*` and `RAW` events, and `SUBAGENT_*`
  attribution (pi runs subagents inside one process, with no event surface).
  These are protocol-level gaps in pi, not in autere.

```bash
curl -N http://localhost:3456/api/v1/agui \
  -H 'Authorization: Bearer <token>' -H 'Content-Type: application/json' \
  -d '{"threadId":"my-thread","runId":"r1","messages":[{"id":"m1","role":"user","content":"Hello"}],"tools":[],"context":[],"forwardedProps":{}}'
```

Browser clients on another origin must use the bearer token (cookie auth is
rejected cross-origin on purpose).

## Troubleshooting

**Moving volumes / mountpoints (e.g. between docker volumes)**: every pi session transcript records its absolute `cwd` in the first JSONL line, and sessions whose recorded cwd no longer exists on the host are hidden from the Sessions list. If home directories move (new host, changed volume layout, different username), rewrite the paths once:

```bash
grep -rlF '/home/OLD' ~/.autere/pi-envs/*/sessions/ \
  | xargs sed -i 's|/home/OLD|/home/NEW|g'
```

The dir names under `sessions/` (e.g. `--home-autere--`) are derived from the cwd and can stay as-is, but the cwd *inside* each file must match a directory that exists on the current host.

## License

MIT

This service uses icons from the Font Awesome Free icon set ([fontawesome.com](https://fontawesome.com)), licensed under [CC BY 4.0](https://creativecommons.org/licenses/by/4.0/).
