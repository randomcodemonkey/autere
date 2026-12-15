/**
 * autere backend — standalone Node.js server.
 *
 * Manages per-user pi processes and provides a web dashboard for
 * monitoring and interacting with the agents.
 */

import { ProcessManager } from './process-manager.js';
import { resolveAuth } from './auth.js';
import { createMonitorServer } from './routes.js';
import { Scheduler } from './scheduler.js';
import { log } from './logger.js';
import { resumeInterruptedSessions } from './graceful-shutdown.js';
import { spawn, ChildProcess } from 'node:child_process';
import { openSync, mkdirSync } from 'node:fs';
import { join } from 'node:path';
import { AUTERE_DIR } from './constants.js';
import { parseProviderList } from '../shared/format.js';

// ── 9router management ──

/** Spawn and keep-alive the local 9router (replaces the supervisord
 *  program). Only called when pi runs against the 9router provider. */
let routerProcess: ChildProcess | null = null;

async function waitForUrl(target: URL, timeoutMs: number): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    try {
      await fetch(target, { signal: AbortSignal.timeout(1000) });
      return;
    } catch { /* not ready yet */ }
    await new Promise((r) => setTimeout(r, 300));
  }
}

function start9router(): Promise<void> {
  const logDir = join(AUTERE_DIR, 'log');
  // AUTERE_NINE_ROUTER_URL determines both the pre-flight check target and the
  // port 9router is spawned on (from the URL). Default: localhost:20128.
  const routerUrl = new URL(process.env.AUTERE_NINE_ROUTER_URL || 'http://localhost:20128');
  const routerPort = routerUrl.port || '20128';
  const spawnRouter = () => {
    try {
      mkdirSync(logDir, { recursive: true });
      const out = openSync(join(logDir, '9router.out.log'), 'a');
      const err = openSync(join(logDir, '9router.err.log'), 'a');
      routerProcess = spawn('9router', ['-n', '-t', '-l', '--skip-update', '-p', routerPort], {
        stdio: ['ignore', out, err],
      });
      log.server.info(`9router started (pid ${routerProcess.pid})`);
      // No 'error' listener = crash (node:events unhandled 'error') when the
      // binary is missing (ENOENT on CI) — never take the backend down for it.
      routerProcess.on('error', (err: any) => {
        routerProcess = null;
        // ENOENT/EACCES are permanent — retrying would loop forever.
        log.server.error(`9router spawn failed (${err.code || err.message}) — not retrying`);
      });
      routerProcess.on('exit', (code, signal) => {
        routerProcess = null;
        if (code === 0 && signal === null) {
          // Clean exit — almost certainly the port is already taken by an
          // existing 9router instance (do not respaw-loop into a port clash).
          log.server.info('9router exited cleanly — assuming another instance owns the port, not restarting');
          return;
        }
        log.server.error(`9router exited (code ${code}, signal ${signal}) — restarting in 3s`);
        setTimeout(spawnRouter, 3000).unref();
      });
    } catch (err) {
      log.server.error(`Failed to start 9router: ${err}`);
    }
  };
  // Port already serving? Then an external (e.g. supervisord-managed)
  // instance exists — do not spawn a second one on the same port.
  return (async () => {
    try {
      await fetch(routerUrl, { signal: AbortSignal.timeout(2000) });
      log.server.info(`9router already running on :${routerPort} — skipping spawn`);
    } catch {
      spawnRouter();
    }
    await waitForUrl(routerUrl, 10_000);
  })();
}

function stop9router(): void {
  if (routerProcess) {
    log.server.info('Stopping 9router');
    routerProcess.kill('SIGTERM');
  }
}

// ── CLI argument parsing ──

function parseArgs(): {
  port: number;
  autereAuth: boolean;
  auterePassword: string;
  piProvider?: string;
  piModel?: string;
  piArgs: string[];
  idleTimeoutMinutes: number;
  newSession: boolean;
} {
  const args = process.argv.slice(2);
  // Configuration is env-first (docker run -e); CLI args override for dev.
  let port = parseInt(process.env.AUTERE_PORT || '', 10) || 3456;
  let autereAuth = process.env.AUTERE_AUTH !== undefined ? process.env.AUTERE_AUTH !== 'false' : true;
  let auterePassword = process.env.INITIAL_PASSWORD || '';
  let piProvider = process.env.AUTERE_PROVIDER || undefined;
  let piModel = process.env.AUTERE_MODEL || undefined;
  // Fractional minutes allowed (AUTERE_IDLE_TIMEOUT=0.05 -> 3s), used by tests
  let idleTimeoutMinutes = parseFloat(process.env.AUTERE_IDLE_TIMEOUT || '') || 30;
  let newSession = false;
  const piArgs: string[] = [];

  for (let i = 0; i < args.length; i++) {
    const arg = args[i];
    if (arg === '--port' && args[i + 1]) {
      port = parseInt(args[++i]) || 3456;
    } else if (arg === '--autere-auth' && args[i + 1]) {
      autereAuth = args[++i] !== 'false';
    } else if (arg === '--autere-password' && args[i + 1]) {
      auterePassword = args[++i];
    } else if (arg === '--provider' && args[i + 1]) {
      piProvider = args[++i];
    } else if (arg === '--model' && args[i + 1]) {
      piModel = args[++i];
    } else if (arg === '--idle-timeout' && args[i + 1]) {
      idleTimeoutMinutes = parseFloat(args[++i]) || 30;
    } else if (arg === '--new-session') {
      // Always start pi with a brand-new session — never resume the last
      // active session. Used by e2e tests so they never attach to (and
      // broadcast into) a session that real users may also be viewing.
      newSession = true;
    } else {
      piArgs.push(arg);
    }
  }

  return { port, autereAuth, auterePassword, piProvider, piModel, piArgs, idleTimeoutMinutes, newSession };
}

// ── Main ──

async function main() {
  const config = parseArgs();

  // Override auth config via environment / flags
  process.env.AUTERE_AUTH = String(config.autereAuth);
  if (config.auterePassword) {
    process.env.INITIAL_PASSWORD = config.auterePassword;
  }

  // Create a mock pi object for resolveAuth
  const mockPi = {
    getFlag: (name: string) => {
      if (name === 'autere-auth') return config.autereAuth;
      if (name === 'autere-password') return config.auterePassword;
      return null;
    }
  };

  try {
    resolveAuth(mockPi as any);
  } catch (err: any) {
    log.server.error(err.message);
    process.exit(1);
  }

  // Run the local 9router alongside the backend — when 9router is one of
  // the providers this deployment exposes (AUTERE_PROVIDER, first = default).
  let routerReady: Promise<void> = Promise.resolve();
  if (parseProviderList(config.piProvider).includes('9router')) {
    routerReady = start9router();
    process.on('SIGTERM', stop9router);
    process.on('SIGINT', stop9router);
    process.on('exit', stop9router);
  }

  const pm = new ProcessManager({
    model: config.piModel,
    args: config.piArgs,
    idleTimeoutMs: config.idleTimeoutMinutes * 60 * 1000,
    resumeLastSession: !config.newSession,
  });

  // Start the scheduler — spawns dedicated pi processes per scheduled run
  const scheduler = new Scheduler({
    model: config.piModel,
    args: config.piArgs,
    processManager: pm,
    persistSpawnOpts: (user, sessionFile, opts) => pm.persistSpawnOpts(user, sessionFile, opts),
  });
  scheduler.start();

  // Start the HTTP server
  createMonitorServer(config.port, pm, scheduler);

  // Continue the sessions a previous process recorded as mid-turn when it was
  // shut down. Wait for the local router to answer instead of a fixed sleep;
  // --new-session means "never resume sessions", which this is.
  if (!config.newSession) {
    void routerReady.then(() => resumeInterruptedSessions(pm));
  }

  // A stray rejection in an async handler must never take the server down
  process.on('unhandledRejection', (reason) => {
    log.server.error(`Unhandled rejection: ${reason instanceof Error ? reason.stack : reason}`);
  });

  log.server.info(`Dashboard running at http://localhost:${config.port}`);
  log.server.info(`pi processes will be spawned on user login (idle timeout: ${config.idleTimeoutMinutes}min)`);

}

main().catch((err) => {
  log.server.error('Fatal error:', err);
  process.exit(1);
});
