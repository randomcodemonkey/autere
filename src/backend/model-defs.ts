/**
 * User-defined models and per-model overrides.
 *
 * Stored in the user settings (Settings -> Models) and materialized into the
 * pi env's models.json: a custom model becomes a providers.<p>.models entry,
 * an edit of a model pi already knows becomes a providers.<p>.modelOverrides
 * entry. Everything else in models.json (providers, baseUrl, headers,
 * vision-forced input) is preserved — this module only owns the fields below.
 */

import type { CustomModel, ModelOverride } from '../shared/settings.js';

/** Fields of a custom-model definition / override this module writes. */
const MANAGED_FIELDS = ['name', 'reasoning', 'contextWindow', 'maxTokens', 'cost'] as const;

export function modelKey(provider: string, id: string): string {
  return `${provider}/${id}`;
}

/** "provider/model" -> parts. Model ids may contain slashes, so split once. */
export function splitModelKey(key: string): { provider: string; id: string } {
  const slash = key.indexOf('/');
  return slash <= 0 ? { provider: '', id: key } : { provider: key.slice(0, slash), id: key.slice(slash + 1) };
}

export interface SanitizedModelDefs {
  customModels: CustomModel[];
  modelOverrides: Record<string, ModelOverride>;
  /** Human-readable problems; callers on a request path turn them into a 400. */
  errors: string[];
}

/** Validate the settings values. Invalid entries are dropped (and reported). */
export function sanitizeModelDefs(
  rawCustom: unknown,
  rawOverrides: unknown,
  allowedProviders: string[],
): SanitizedModelDefs {
  const allowed = new Set(allowedProviders.map((p) => p.trim().toLowerCase()));
  const errors: string[] = [];
  const customModels: CustomModel[] = [];
  const seen = new Set<string>();

  if (rawCustom !== undefined && !Array.isArray(rawCustom)) errors.push('customModels must be a list');
  for (const raw of Array.isArray(rawCustom) ? rawCustom : []) {
    const entry = (raw && typeof raw === 'object' ? raw : {}) as Record<string, unknown>;
    const provider = String(entry.provider ?? '').trim();
    const id = String(entry.id ?? '').trim();
    if (!provider || !id) { errors.push('Every custom model needs a provider and an id'); continue; }
    if (!allowed.has(provider.toLowerCase())) {
      errors.push(`Provider "${provider}" is not enabled on this deployment`);
      continue;
    }
    const key = modelKey(provider, id);
    if (seen.has(key)) { errors.push(`Model ${key} is defined twice`); continue; }
    seen.add(key);
    customModels.push({ provider, id, ...readFields(entry, errors, key) });
  }

  const modelOverrides: Record<string, ModelOverride> = {};
  if (rawOverrides !== undefined && (typeof rawOverrides !== 'object' || rawOverrides === null || Array.isArray(rawOverrides))) {
    errors.push('modelOverrides must be an object keyed "provider/model"');
  }
  const overrideEntries = rawOverrides && typeof rawOverrides === 'object' && !Array.isArray(rawOverrides)
    ? rawOverrides as Record<string, unknown> : {};
  for (const [key, raw] of Object.entries(overrideEntries)) {
    const { provider, id } = splitModelKey(key);
    if (!provider || !id) { errors.push(`Override "${key}" must be keyed "provider/model"`); continue; }
    if (!allowed.has(provider.toLowerCase())) {
      errors.push(`Provider "${provider}" is not enabled on this deployment`);
      continue;
    }
    const fields = readFields((raw && typeof raw === 'object' ? raw : {}) as Record<string, unknown>, errors, key);
    if (Object.keys(fields).length > 0) modelOverrides[key] = fields;
  }
  return { customModels, modelOverrides, errors };
}

function readFields(entry: Record<string, unknown>, errors: string[], label: string): ModelOverride {
  const fields: ModelOverride = {};
  if (typeof entry.name === 'string' && entry.name.trim()) fields.name = entry.name.trim();
  for (const key of ['contextWindow', 'maxTokens'] as const) {
    const raw = entry[key];
    if (raw === undefined || raw === null || raw === '') continue;
    const value = Number(raw);
    if (!Number.isFinite(value) || value <= 0) { errors.push(`${label}: ${key} must be a positive number`); continue; }
    fields[key] = Math.floor(value);
  }
  if (typeof entry.reasoning === 'boolean') fields.reasoning = entry.reasoning;
  for (const key of ['costInput', 'costOutput'] as const) {
    const raw = entry[key];
    if (raw === undefined || raw === null || raw === '') continue;
    const value = Number(raw);
    if (!Number.isFinite(value) || value < 0) { errors.push(`${label}: ${key} must be a number`); continue; }
    fields[key] = value;
  }
  return fields;
}

export interface ModelDefsNext {
  customModels: CustomModel[];
  modelOverrides: Record<string, ModelOverride>;
}

export interface ModelDefsPrev {
  customModels?: unknown;
  modelOverrides?: unknown;
}

/**
 * Materialize custom models + overrides into a models.json object. `prev` is
 * the previously stored settings, so entries this save removed are pruned from
 * the file as well. Returns a new object; the input is not mutated.
 */
export function applyModelDefs(
  existing: Record<string, any>,
  next: ModelDefsNext,
  prev: ModelDefsPrev = {},
): Record<string, any> {
  const providers: Record<string, any> = {};
  for (const [id, cfg] of Object.entries(existing.providers ?? {})) {
    providers[id] = cfg && typeof cfg === 'object' ? { ...(cfg as Record<string, any>) } : cfg;
  }
  const providerConfig = (id: string): Record<string, any> => {
    const cfg = providers[id];
    if (cfg && typeof cfg === 'object') return cfg;
    const created: Record<string, any> = {};
    providers[id] = created;
    return created;
  };

  const nextCustom = new Set(next.customModels.map((m) => modelKey(m.provider, m.id)));
  for (const raw of Array.isArray(prev.customModels) ? prev.customModels : []) {
    const provider = String((raw as any)?.provider ?? '').trim();
    const id = String((raw as any)?.id ?? '').trim();
    if (!provider || !id || nextCustom.has(modelKey(provider, id))) continue;
    const cfg = providers[provider];
    if (!cfg || typeof cfg !== 'object' || !Array.isArray(cfg.models)) continue;
    cfg.models = cfg.models.filter((m: any) => !(m && typeof m === 'object' && m.id === id));
  }

  const prevOverrides = prev.modelOverrides && typeof prev.modelOverrides === 'object' && !Array.isArray(prev.modelOverrides)
    ? prev.modelOverrides as Record<string, unknown> : {};
  for (const key of Object.keys(prevOverrides)) {
    if (key in next.modelOverrides) continue;
    const { provider, id } = splitModelKey(key);
    const cfg = providers[provider];
    if (!cfg || typeof cfg !== 'object' || !cfg.modelOverrides || typeof cfg.modelOverrides !== 'object') continue;
    delete cfg.modelOverrides[id];
  }

  for (const model of next.customModels) {
    const cfg = providerConfig(model.provider);
    const models: any[] = Array.isArray(cfg.models) ? [...cfg.models] : [];
    const index = models.findIndex((m) => m && typeof m === 'object' && m.id === model.id);
    const kept: Record<string, any> = index >= 0 ? { ...models[index] } : {};
    for (const field of MANAGED_FIELDS) delete kept[field];
    const entry = { ...kept, ...definitionFields(model) };
    if (index >= 0) models[index] = entry;
    else models.push(entry);
    cfg.models = models;
  }

  for (const [key, fields] of Object.entries(next.modelOverrides)) {
    const { provider, id } = splitModelKey(key);
    const cfg = providerConfig(provider);
    const overrides: Record<string, any> = cfg.modelOverrides && typeof cfg.modelOverrides === 'object' ? { ...cfg.modelOverrides } : {};
    const entry: Record<string, any> = overrides[id] && typeof overrides[id] === 'object' ? { ...overrides[id] } : {};
    // Fields dropped in the UI fall back to pi's own metadata.
    const stale = prevOverrides[key] && typeof prevOverrides[key] === 'object' ? prevOverrides[key] as Record<string, unknown> : {};
    const ours = overrideFields(fields);
    for (const field of MANAGED_FIELDS) {
      if (field in stale && !(field in ours)) delete entry[field];
    }
    Object.assign(entry, ours);
    overrides[id] = entry;
    cfg.modelOverrides = overrides;
  }

  for (const [id, cfg] of Object.entries(providers)) {
    if (!cfg || typeof cfg !== 'object') continue;
    if (Array.isArray(cfg.models) && cfg.models.length === 0) delete cfg.models;
    if (cfg.modelOverrides && typeof cfg.modelOverrides === 'object' && Object.keys(cfg.modelOverrides).length === 0) delete cfg.modelOverrides;
    if (Object.keys(cfg).length === 0) delete providers[id];
  }
  return { ...existing, providers };
}

/** pi requires the full cost object, so unset cache rates stay 0. */
function costField(input?: number, output?: number): Record<string, number> | undefined {
  if (input === undefined && output === undefined) return undefined;
  return { input: input ?? 0, output: output ?? 0, cacheRead: 0, cacheWrite: 0 };
}

function definitionFields(model: CustomModel): Record<string, any> {
  const out: Record<string, any> = { id: model.id, name: model.name || model.id };
  if (model.reasoning !== undefined) out.reasoning = model.reasoning;
  if (model.contextWindow !== undefined) out.contextWindow = model.contextWindow;
  if (model.maxTokens !== undefined) out.maxTokens = model.maxTokens;
  const cost = costField(model.costInput, model.costOutput);
  if (cost) out.cost = cost;
  return out;
}

function overrideFields(fields: ModelOverride): Record<string, any> {
  const out: Record<string, any> = {};
  if (fields.name !== undefined) out.name = fields.name;
  if (fields.reasoning !== undefined) out.reasoning = fields.reasoning;
  if (fields.contextWindow !== undefined) out.contextWindow = fields.contextWindow;
  if (fields.maxTokens !== undefined) out.maxTokens = fields.maxTokens;
  const cost = costField(fields.costInput, fields.costOutput);
  // modelOverrides.cost is partial — no cache defaults here.
  if (cost) out.cost = { input: cost.input, output: cost.output };
  return out;
}
