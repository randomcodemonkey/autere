import { ServerResponse } from 'http';
import { readFileSync, existsSync, createReadStream, statSync, openSync, readSync, closeSync } from 'fs';
import { join, dirname } from 'path';
import { fileURLToPath } from 'url';
import { StreamEntry, SessionUsageResult } from './types.js';
import { getUserSetting, getAllowedProviders, getPiDefaultModel } from './user-settings.js';
import { log } from './logger.js';
import { filterModelsByPatterns } from '../shared/format.js';
import { buildStreamHistoryFromMessages, readTailMessageEntries } from './stream-history.js';
import { annotateRawUserMessages } from './session-room.js';

const __dirname = dirname(fileURLToPath(import.meta.url));

// ── Scoped models from user settings ──

export function getEnabledModelPatterns(user: string): string[] {
  return getUserSetting(user, 'enabledModels', []);
}

/** Drop models from providers this deployment does not expose
 *  (AUTERE_PROVIDER). Entries without a provider stay (bare enabledModels
 *  patterns are resolved by pi). */
export function filterAllowedProviders<T extends { provider?: string | null }>(models: T[]): T[] {
  const allowed = new Set(getAllowedProviders());
  return models.filter((m) => !m.provider || allowed.has(String(m.provider).toLowerCase()));
}

/** Filter models to only those matching the CALLER's enabled/scoped list
 *  (the setting is per user — an admin's list must not scope other users). */
export function filterScopedModels(models: any[], user: string): any[] {
  return filterAllowedProviders(filterModelsByPatterns(models, getEnabledModelPatterns(user)));
}

/**
 * Filter to enabled models, always keeping the session's actual current model
 * (visible even if it isn't in the enabled list).
 */
export function scopeModelsForSession(models: any[], current: { provider?: string; id?: string; name?: string } | null | undefined, user: string): any[] {
  const scoped = filterScopedModels(models, user).map((m: any) => ({
    provider: m.provider, id: m.id, name: m.name || m.id, thinkingLevel: undefined,
  }));
  if (current?.id && !scoped.some((m: any) => m.id === current.id && m.provider === (current.provider || ''))) {
    scoped.unshift({ provider: current.provider || '', id: current.id, name: current.name || current.id, thinkingLevel: undefined });
  }
  return scoped;
}

/**
 * Flag the pi default model - the first enabled entry whose provider is
 * exposed (any provider; the user's order wins), which applySettingsToPiEnv
 * writes to defaultProvider/defaultModel for new sessions.
 */
export function markDefaultModel(models: any[], user: string): any[] {
  const def = getPiDefaultModel(user);
  if (!def) return models;
  const provider = def.provider.toLowerCase();
  return models.map((m: any) =>
    m.id === def.id && (!provider || String(m.provider || '').toLowerCase() === provider)
      ? { ...m, isDefault: true }
      : m);
}

/**
 * Enabled models for sessions with no running pi process (no RPC to ask).
 * enabledModels entries are "provider/model" or bare "model" strings; no
 * richer metadata is available without a router dependency.
 */
export function getEnabledModelEntries(user: string): any[] {
  return filterAllowedProviders(getEnabledModelPatterns(user).map((p) => {
    const slash = p.indexOf('/');
    if (slash > 0) return { provider: p.slice(0, slash), id: p.slice(slash + 1), name: p.slice(slash + 1), thinkingLevel: undefined };
    return { provider: '', id: p, name: p, thinkingLevel: undefined };
  }));
}

// ── JSON response ──

export function sendJSON(res: ServerResponse, data: any, status = 200) {
  res.writeHead(status, { 'Content-Type': 'application/json' });
  res.end(JSON.stringify(data));
}

/** Stream a file to the client instead of buffering it in memory
 *  (multi-MB images/bundles, and a stale-length race would otherwise
 *  truncate or overrun). */
export function sendFile(res: ServerResponse, file: string, headers: Record<string, string>): void {
  res.writeHead(200, headers);
  createReadStream(file)
    .on('error', () => { try { res.destroy(); } catch {} })
    .pipe(res);
}

// ── HTML serving ──

export function getDashboardHTML(basePath: string = ''): string {
  const distPath = join(__dirname, '..', '..', 'dist', 'index.html');
  let html: string;
  if (existsSync(distPath)) {
    html = readFileSync(distPath, 'utf-8');
  } else {
    const htmlPath = join(__dirname, '..', '..', 'public', 'index.html');
    html = readFileSync(htmlPath, 'utf-8');
  }
  if (basePath) {
    // 1. Rewrite Vite-baked absolute asset paths so the browser loads
    //    them from the correct proxied location.
    //    e.g.  src="/assets/index.js"  →  src="/autere/assets/index.js"
    html = html.replace(/(src|href)="\//g, `$1="${basePath}/`);

    // 2. Inject runtime base path so the frontend JS knows the prefix.
    //    The frontend reads window.__AUTERE_BASE__ and uses it for
    //    all fetch() / EventSource calls. `<` is escaped so a crafted
    //    prefix can never close the script tag.
    const script = `<script>window.__AUTERE_BASE__ = ${JSON.stringify(basePath).replace(/</g, '\\u003c')}</script>`;
    html = html.replace('<head>', `<head>${script}`);
  }
  return html;
}

// ── Session file I/O ──

// Session files are append-only JSONL and are re-read in full on every cold
// resume (idle stop, restart, lazy spawn) — a 200 MB session cost ~2.7 s of
// blocking parse per resume. The aggregate is cached per file and only the
// appended bytes are parsed. Billable usage is kept per model so cost stays
// live-priced against the caller's current rates instead of a cached figure.
interface UsageTotals { input: number; output: number; cacheRead: number; cacheWrite: number }
interface BillableUsage { priced: UsageTotals; piCost: number }
interface UsageAgg {
  tokens: UsageTotals;
  messageCount: number;
  requestCount: number;
  /** model id ('' when unknown) -> billable usage, for cost on read */
  billable: Map<string, BillableUsage>;
  lastModel?: string;
  /** byte offset of the first unparsed line */
  offset: number;
}
interface UsageCache { mtimeMs: number; size: number; agg: UsageAgg }

const usageCache = new Map<string, UsageCache>();
const USAGE_CACHE_MAX = 2000;

const emptyTotals = (): UsageTotals => ({ input: 0, output: 0, cacheRead: 0, cacheWrite: 0 });
const emptyAgg = (): UsageAgg => ({ tokens: emptyTotals(), messageCount: 0, requestCount: 0, billable: new Map(), offset: 0 });

function addTotals(dst: UsageTotals, usage: any): void {
  dst.input += usage.input || 0;
  dst.output += usage.output || 0;
  dst.cacheRead += usage.cacheRead || 0;
  dst.cacheWrite += usage.cacheWrite || 0;
}

/** pi's own price when it could price the call, else the model is kept for
 *  the caller's rates at read time. */
function addBillable(agg: UsageAgg, modelId: string | undefined, usage: any): void {
  const key = modelId || '';
  let b = agg.billable.get(key);
  if (!b) { b = { priced: emptyTotals(), piCost: 0 }; agg.billable.set(key, b); }
  const piCost = Number(usage?.cost?.total);
  if (Number.isFinite(piCost) && piCost > 0) b.piCost += piCost;
  else addTotals(b.priced, usage);
}

/** Parse complete JSONL lines into `agg` (a trailing partial line is left for
 *  the next call — the caller only passes complete lines). */
function accumulateUsage(agg: UsageAgg, text: string): void {
  let start = 0;
  for (;;) {
    const nl = text.indexOf('\n', start);
    if (nl < 0) return;
    const line = text.slice(start, nl);
    start = nl + 1;
    if (!line.trim()) continue;
    let entry: any;
    try {
      entry = JSON.parse(line);
    } catch (lineErr) { log.utils.error('Failed to parse session usage line:', lineErr); continue; }
    if (entry.type === 'compaction' && entry.usage) {
      // Compaction is a real billed LLM call; price it at the model in
      // effect when it ran (compaction entries carry no model of their own).
      addTotals(agg.tokens, entry.usage);
      addBillable(agg, agg.lastModel, entry.usage);
      continue;
    }
    if (entry.type !== 'message') continue;
    agg.messageCount++;
    const message = entry.message;
    if (message?.role === 'assistant') {
      agg.requestCount++;
      agg.lastModel = message.model || agg.lastModel;
      if (message.usage) {
        addTotals(agg.tokens, message.usage);
        addBillable(agg, message.model, message.usage);
      }
    } else if (message?.role === 'toolResult' && message.usage) {
      // pi counts toolResult usage in its session stats — mirror it
      addTotals(agg.tokens, message.usage);
    }
  }
}

export function readSessionUsage(
  sessionFile: string,
  price?: (modelId: string | undefined, usage: any) => number,
): SessionUsageResult {
  const stats: SessionUsageResult = {
    tokens: emptyTotals(),
    messageCount: 0,
    requestCount: 0,
    cost: 0,
  };
  try {
    if (!existsSync(sessionFile)) { usageCache.delete(sessionFile); return stats; }
    const st = statSync(sessionFile);
    let cached = usageCache.get(sessionFile);
    // First read, a truncated file or a same-size rewrite: start over. Appends
    // (the only normal growth) keep the aggregate and parse the new bytes.
    if (!cached || st.size < cached.size || (st.size === cached.size && st.mtimeMs !== cached.mtimeMs)) {
      cached = { mtimeMs: st.mtimeMs, size: st.size, agg: emptyAgg() };
      if (usageCache.size >= USAGE_CACHE_MAX) usageCache.delete(usageCache.keys().next().value!);
      usageCache.set(sessionFile, cached);
    }
    if (st.size > cached.agg.offset) {
      const fd = openSync(sessionFile, 'r');
      try {
        const buf = Buffer.alloc(st.size - cached.agg.offset);
        const read = readSync(fd, buf, 0, buf.length, cached.agg.offset);
        // Byte offsets, not char counts: JSONL may hold non-ASCII text.
        const lastNl = buf.subarray(0, read).lastIndexOf(0x0a);
        if (lastNl >= 0) {
          accumulateUsage(cached.agg, buf.subarray(0, lastNl + 1).toString('utf-8'));
          cached.agg.offset += lastNl + 1;
        }
      } finally { closeSync(fd); }
    }
    cached.mtimeMs = st.mtimeMs;
    cached.size = st.size;
    stats.tokens = { ...cached.agg.tokens };
    stats.messageCount = cached.agg.messageCount;
    stats.requestCount = cached.agg.requestCount;
    for (const [model, b] of cached.agg.billable) {
      stats.cost += b.piCost + (price ? price(model || undefined, b.priced) : 0);
    }
  } catch (err) { log.utils.error('Failed to read session usage:', err); }
  return stats;
}

export function readSessionHistory(sessionFile: string, limit: number = 30, owner?: string, sessionId?: string): StreamEntry[] {
  try {
    if (!existsSync(sessionFile)) return [];
    // Rendering is shared with the live streaming path (stream-history.ts) so
    // file-loaded history always matches what live events produce — including
    // edit/write/rm tool rendering that this function used to reimplement.
    // Only the tail of the file is read: history views never render more.
    const raw = readTailMessageEntries(sessionFile, limit);
    const annotated = owner && sessionId ? annotateRawUserMessages(owner, sessionId, raw) : raw;
    return buildStreamHistoryFromMessages(annotated).slice(-limit) as StreamEntry[];
  } catch (err) {
    log.utils.error('Failed to read session history:', err);
    return [];
  }
}
