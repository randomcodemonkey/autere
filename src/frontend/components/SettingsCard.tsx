import React, { useState, useEffect, useCallback, useRef } from 'react';
import { useSearchParams } from 'react-router-dom';
import { SortableList } from './SortableList';
import { PersonasSettingsSection } from './Personas';
import { SkillsSection } from './SkillsSection';
import { ApiTokensSection } from './ApiTokensSection';
import { NotificationsSection } from './NotificationsSection';
import { Modal } from './Modal';
import { API } from '../api-paths';
import { SESSION_TAB_LIMIT_DEFAULT, SESSION_TAB_LIMIT_MAX, SESSION_TAB_LIMIT_MIN } from '../../shared/settings';
import type { CustomModel, ModelFields, ModelOverride } from '../../shared/settings';
import { ModelDefModal } from './ModelDefModal';
import type { ModelFormResult } from './ModelDefModal';
import type { SettingSection, SettingField } from '../types';
import { apiJSON, apiSend, apiBody, JSON_HEADERS } from '../api';

interface FolderIgnoreEntry { path: string; edits: boolean; files: boolean }

interface SettingsCardProps {
  sseConnected: boolean;
  onSessionTabLimitChange?: (limit: number) => void;
}

const normalizeSessionTabLimit = (value: unknown): number => {
  const parsed = typeof value === 'number' ? value
    : typeof value === 'string' && value.trim() ? Number(value) : NaN;
  return Number.isFinite(parsed)
    ? Math.max(SESSION_TAB_LIMIT_MIN, Math.min(SESSION_TAB_LIMIT_MAX, Math.floor(parsed)))
    : SESSION_TAB_LIMIT_DEFAULT;
};

// Module-level ON PURPOSE: a component type defined inside the render
// function is a NEW type every render, so React remounts the whole subtree —
// every wrapped input lost focus on any re-render (SSE events included),
// making text fields unusable. Hoisted = stable type = DOM preserved.
const FieldShell: React.FC<{ field: SettingField; children: React.ReactNode }> = ({ field, children }) => (
  <div className="field">
    <label className="field-label">{field.label}</label>
    {children}
    {field.description && <div className="field-hint">{field.description}</div>}
  </div>
);

/**
 * Editable single-value picker: type any value, or pick a suggestion.
 * Uses aurora's typeahead classes but NOT its [data-typeahead] behaviour —
 * React keeps the state, since a discovered option's label is not its value.
 */
const ValueTypeahead: React.FC<{
  value: string;
  options: { value: string; label: string }[];
  onChange: (value: string) => void;
}> = ({ value, options, onChange }) => {
  const [open, setOpen] = useState(false);
  const [active, setActive] = useState(-1);
  // The input shows the option label, the stored value stays the option value.
  const [text, setText] = useState(value);
  const boxRef = useRef<HTMLDivElement>(null);
  const labelFor = (v: string) => options.find((o) => o.value === v)?.label ?? v;

  // Follow outside changes (settings load, reset) without clobbering typing.
  useEffect(() => {
    setText((cur) => (cur === value || cur === labelFor(value) ? cur : labelFor(value)));
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [value, options]);

  useEffect(() => {
    if (!open) return;
    const onDocDown = (e: MouseEvent) => {
      if (boxRef.current && !boxRef.current.contains(e.target as Node)) setOpen(false);
    };
    document.addEventListener('mousedown', onDocDown);
    return () => document.removeEventListener('mousedown', onDocDown);
  }, [open]);

  const q = text.trim().toLowerCase();
  const matches = options.filter((o) => !q || o.value.toLowerCase().includes(q) || o.label.toLowerCase().includes(q));
  // Empty value = auto-select; kept in the list so clearing stays one click.
  const rows = [{ value: '', label: 'Auto (first available)' }, ...matches];

  const pick = (v: string) => {
    setText(labelFor(v));
    onChange(v);
    setOpen(false);
    setActive(-1);
  };

  return (
    <div className={`typeahead${open ? ' is-open' : ''}`} ref={boxRef}>
      <div className="typeahead-control">
        <input
          className="typeahead-input"
          value={text}
          placeholder="Type a model id or pick one"
          spellCheck={false}
          role="combobox"
          aria-expanded={open}
          onFocus={() => setOpen(true)}
          onChange={(e) => { setText(e.target.value); onChange(e.target.value); setOpen(true); setActive(-1); }}
          onKeyDown={(e) => {
            if (e.key === 'ArrowDown' || e.key === 'ArrowUp') {
              e.preventDefault();
              setOpen(true);
              setActive((i) => {
                const n = rows.length;
                if (!n) return -1;
                if (i < 0) return e.key === 'ArrowDown' ? 0 : n - 1;
                return (i + (e.key === 'ArrowDown' ? 1 : -1) + n) % n;
              });
            } else if (e.key === 'Enter' && open && active >= 0 && active < rows.length) {
              e.preventDefault();
              pick(rows[active].value);
            } else if (e.key === 'Escape') {
              setOpen(false);
              setActive(-1);
            }
          }}
        />
      </div>
      <div className="typeahead-menu" role="listbox">
        {rows.map((row, i) => (
          <button
            key={row.value || '__auto'}
            type="button"
            className={`typeahead-option${i === active ? ' is-active' : ''}${row.value === value ? ' is-selected' : ''}`}
            role="option"
            aria-selected={row.value === value}
            onMouseDown={(e) => e.preventDefault()}
            onMouseEnter={() => setActive(i)}
            onClick={() => pick(row.value)}
          >
            {row.label}
            {row.value && row.label !== row.value && <span className="typeahead-option-hint">{row.value}</span>}
          </button>
        ))}
        {text.trim() && !matches.length && (
          <div className="typeahead-empty">Not a known model — the typed id is used as is</div>
        )}
      </div>
    </div>
  );
};

type McpServerEditDraft = {
  name: string;
  type: 'stdio' | 'http';
  command: string;
  args: string;
  url: string;
  headers: string;
  exposure: string;
  hiddenTools: string;
  description: string;
  enabled: boolean;
};

const makeMcpServerDraft = (name: string, server: Record<string, any> = {}): McpServerEditDraft => ({
  name,
  type: server.command !== undefined ? 'stdio' : 'http',
  command: server.command || '',
  args: Array.isArray(server.args) ? server.args.join(', ') : '',
  url: server.url || '',
  headers: Object.entries(server.headers || {}).map(([key, value]) => `${key}: ${value}`).join('\n'),
  exposure: server.exposure || 'codemode',
  hiddenTools: mcpHiddenPatterns(server.toolExposure).join('\n'),
  description: server.description || '',
  enabled: server.enabled !== false,
});

/** Patterns the server hides from the model, MCP search and codemode (pi `toolExposure` = hidden). */
const mcpHiddenPatterns = (toolExposure: unknown): string[] =>
  Object.entries((toolExposure && typeof toolExposure === 'object' ? toolExposure : {}) as Record<string, unknown>)
    .filter(([, exposure]) => exposure === 'hidden')
    .map(([pattern]) => pattern);

const parseMcpPatterns = (text: string): string[] => text.split(/[\r\n,]+/)
  .map((pattern) => pattern.trim())
  .filter(Boolean);

/** Hidden patterns win over hand-written non-hidden overrides; an empty result drops the key. */
const buildMcpToolExposure = (existing: unknown, hiddenText: string): Record<string, string> | undefined => {
  const kept = Object.entries((existing && typeof existing === 'object' ? existing : {}) as Record<string, string>)
    .filter(([, exposure]) => exposure !== 'hidden');
  const hidden = parseMcpPatterns(hiddenText);
  const merged = { ...Object.fromEntries(kept), ...Object.fromEntries(hidden.map((pattern) => [pattern, 'hidden'])) };
  return Object.keys(merged).length ? merged : undefined;
};

const parseMcpHeaders = (text: string): Record<string, string> | undefined => {
  const entries = text.split(/\r?\n/)
    .map((line) => line.trim())
    .filter(Boolean)
    .map((line) => {
      const colon = line.indexOf(':');
      return colon < 0 ? null : [line.slice(0, colon).trim(), line.slice(colon + 1).trim()];
    })
    .filter((entry): entry is [string, string] => entry !== null && entry[0] !== '');
  return entries.length ? Object.fromEntries(entries) : undefined;
};

const McpServersSection: React.FC<{ field: SettingField; value: unknown; onChange: (key: string, v: Record<string, any>) => void }> = ({ field, value, onChange }) => {
  const servers: Record<string, any> = (value && typeof value === 'object' && !Array.isArray(value)) ? value : {};
  const names = Object.keys(servers).sort((a, b) => a.localeCompare(b));
  const [editing, setEditing] = useState<{ originalName: string | null; draft: McpServerEditDraft; error: string } | null>(null);

  const openAdd = () => {
    let index = 1;
    while (servers[`server-${index}`]) index++;
    setEditing({ originalName: null, draft: makeMcpServerDraft(`server-${index}`, { command: '', args: [] }), error: '' });
  };
  const openEdit = (name: string) => setEditing({ originalName: name, draft: makeMcpServerDraft(name, servers[name]), error: '' });
  const updateDraft = (changes: Partial<McpServerEditDraft>) => setEditing((current) => current
    ? { ...current, draft: { ...current.draft, ...changes }, error: '' }
    : current);
  const save = () => {
    if (!editing) return;
    const name = editing.draft.name.trim();
    if (!/^[\w-]+$/.test(name)) {
      setEditing({ ...editing, error: 'Use letters, numbers, underscores, or hyphens for the server name.' });
      return;
    }
    if (names.some((existing) => existing !== editing.originalName && existing.toLowerCase() === name.toLowerCase())) {
      setEditing({ ...editing, error: 'A server with that name already exists.' });
      return;
    }

    const server = { ...(editing.originalName ? servers[editing.originalName] : {}) };
    if (editing.draft.exposure !== (server.exposure || 'codemode')) server.exposure = editing.draft.exposure;
    const toolExposure = buildMcpToolExposure(server.toolExposure, editing.draft.hiddenTools);
    if (toolExposure) server.toolExposure = toolExposure;
    else delete server.toolExposure;
    if (editing.draft.description !== (server.description || '')) server.description = editing.draft.description || undefined;
    if (editing.draft.enabled !== (server.enabled !== false)) server.enabled = editing.draft.enabled;
    if (editing.draft.type === 'stdio') {
      server.command = editing.draft.command;
      server.args = editing.draft.args.split(',').map((arg) => arg.trim()).filter(Boolean);
      delete server.url;
      delete server.headers;
    } else {
      server.url = editing.draft.url;
      server.headers = parseMcpHeaders(editing.draft.headers);
      delete server.command;
      delete server.args;
    }

    const next = { ...servers };
    if (editing.originalName) delete next[editing.originalName];
    next[name] = server;
    onChange(field.key, next);
    setEditing(null);
  };
  const remove = (name: string) => {
    const next = { ...servers };
    delete next[name];
    onChange(field.key, next);
  };

  return (
    <div className="form-section">
      <div className="form-section-head">
        <h3 className="form-section-title">{field.label}</h3>
        <button className="btn btn-primary btn mcp-add-btn" type="button" onClick={openAdd}>
          Add MCP Server
        </button>
      </div>
      {field.description && <div className="field-hint">{field.description}</div>}
      {names.length === 0 ? (
        <div className="mcp-empty">No MCP servers configured.</div>
      ) : (
        <div className="table-responsive mcp-table-wrap">
          <table className="data-table mcp-table">
            <thead>
              <tr><th>Server</th><th>Type</th><th>Endpoint</th><th>Exposure</th><th>Status</th><th>Actions</th></tr>
            </thead>
            <tbody>
              {names.map((name) => {
                const server = servers[name] || {};
                const isStdio = server.command !== undefined;
                const endpoint = isStdio ? [server.command, ...(Array.isArray(server.args) ? server.args : [])].filter(Boolean).join(' ') : server.url;
                const hiddenCount = mcpHiddenPatterns(server.toolExposure).length;
                return (
                  <tr key={name}>
                    <td data-label="Server"><div className="mcp-server-summary"><strong className="mcp-server-name">{name}</strong>{server.description && <span className="mcp-server-description">{server.description}</span>}</div></td>
                    <td data-label="Type">{isStdio ? 'stdio' : 'HTTP'}</td>
                    <td data-label="Endpoint"><code className="mcp-endpoint">{endpoint || '—'}</code></td>
                    <td data-label="Exposure">{server.exposure || 'codemode'}{hiddenCount ? ` · ${hiddenCount} hidden` : ''}</td>
                    <td data-label="Status">{server.enabled === false ? 'Disabled' : 'Enabled'}</td>
                    <td data-label="Actions" className="data-table-actions">
                      <button className="btn btn-ghost mcp-edit" type="button" onClick={() => openEdit(name)}>Edit</button>
                      <button className="btn btn-danger mcp-remove" type="button" onClick={() => remove(name)} title={`Remove ${name}`}>Remove</button>
                    </td>
                  </tr>
                );
              })}
            </tbody>
          </table>
        </div>
      )}
      {editing && (
        <Modal open onClose={() => setEditing(null)} className="modal-mcp">
          <div className="modal-header">
            <h3>{editing.originalName ? `Edit MCP server: ${editing.originalName}` : 'Add MCP server'}</h3>
            <button className="modal-close" type="button" onClick={() => setEditing(null)}><i className="fa-solid fa-xmark" aria-hidden="true" /></button>
          </div>
          <div className="modal-body mcp-edit-form">
            {editing.error && <div className="settings-error">{editing.error}</div>}
            <label className="mcp-edit-field">
              <span>Name</span>
              <input className="input mcp-name" value={editing.draft.name} onChange={(e) => updateDraft({ name: e.target.value })} />
            </label>
            <label className="mcp-edit-field">
              <span>Type</span>
              <select className="select mcp-kind" value={editing.draft.type} onChange={(e) => updateDraft({ type: e.target.value as 'stdio' | 'http' })}>
                <option value="stdio">stdio</option>
                <option value="http">HTTP</option>
              </select>
            </label>
            {editing.draft.type === 'stdio' ? (
              <>
                <label className="mcp-edit-field">
                  <span>Command</span>
                  <input className="input mcp-command" value={editing.draft.command} placeholder="npx -y @modelcontextprotocol/server-everything" onChange={(e) => updateDraft({ command: e.target.value })} />
                </label>
                <label className="mcp-edit-field">
                  <span>Arguments (comma separated)</span>
                  <input className="input mcp-args" value={editing.draft.args} placeholder="-y, @modelcontextprotocol/server-everything" onChange={(e) => updateDraft({ args: e.target.value })} />
                </label>
              </>
            ) : (
              <>
                <label className="mcp-edit-field">
                  <span>URL</span>
                  <input className="input mcp-command" value={editing.draft.url} placeholder="https://example.com/mcp" onChange={(e) => updateDraft({ url: e.target.value })} />
                </label>
                <label className="mcp-edit-field">
                  <span>HTTP headers</span>
                  <span className="field-hint">One per line: Name: value</span>
                  <textarea className="input mcp-headers-editor" rows={5} value={editing.draft.headers} placeholder={'Authorization: Bearer token\nX-Custom: value'} onChange={(e) => updateDraft({ headers: e.target.value })} />
                </label>
              </>
            )}
            <label className="mcp-edit-field">
              <span>Exposure</span>
              <select className="select mcp-exposure" value={editing.draft.exposure} onChange={(e) => updateDraft({ exposure: e.target.value })}>
                <option value="codemode">codemode</option>
                <option value="deferred">deferred (tool search)</option>
                <option value="direct">direct</option>
              </select>
            </label>
            <label className="mcp-edit-field">
              <span>Hidden tools</span>
              <span className="field-hint">One pattern per line; * matches any characters (delete_*). Hidden tools stay out of MCP search, codemode and the model. Applies once the session restarts.</span>
              <textarea className="input mcp-hidden-tools" rows={3} value={editing.draft.hiddenTools} placeholder={'delete_*\nlist_secrets'} onChange={(e) => updateDraft({ hiddenTools: e.target.value })} />
            </label>
            <label className="mcp-edit-field">
              <span>Description</span>
              <textarea className="input" rows={2} value={editing.draft.description} placeholder="What this server offers" onChange={(e) => updateDraft({ description: e.target.value })} />
            </label>
            <label className="mcp-edit-enabled">
              <input type="checkbox" checked={editing.draft.enabled} onChange={(e) => updateDraft({ enabled: e.target.checked })} />
              <span>Enabled</span>
            </label>
            <div className="mcp-modal-actions">
              <button className="btn btn-ghost" type="button" onClick={() => setEditing(null)}>Cancel</button>
              <button className="btn btn-primary" type="button" onClick={save}>Save server</button>
            </div>
          </div>
        </Modal>
      )}
    </div>
  );
};

// "Add folder" input row: enter a path, then submit — no phantom empty row.
// Duplicate paths are rejected (the backend also dedupes).
const FolderIgnoreAdd: React.FC<{ onAdd: (path: string) => void; items: FolderIgnoreEntry[] }> = ({ onAdd, items }) => {
  const [path, setPath] = useState('');
  const submit = () => {
    const p = path.trim().replace(/\/+$/, '');
    if (!p || items.some((it) => it.path === p)) return;
    onAdd(p);
    setPath('');
  };
  return (
    <div className="sortable-list-add">
      <input
        className="sortable-list-input"
        type="text"
        value={path}
        spellCheck={false}
        placeholder="Add folder…"
        onKeyDown={(e) => { if (e.key === 'Enter') { e.preventDefault(); submit(); } }}
        onChange={(e) => setPath(e.target.value)}
      />
      <button className="btn btn-primary btn sortable-list-add-btn" type="button" disabled={!path.trim()} onClick={submit}>
        Add folder
      </button>
    </div>
  );
};

/** Models settings section: a table of ALL models pi reports (auto-loaded on
 *  open; the Update button re-reads) with per-model enabled / thinking level /
 *  reserved context / image mode. Rows are alphabetical; the default model
 *  (first enabled model on the deployment's default provider, which
 *  applySettingsToPiEnv turns into pi's defaultProvider/defaultModel) is shown
 *  above the table and marked in its row, and "set as default" moves a model
 *  to the head of the list. All edits go through the SAME draft settings keys
 *  the schema fields use — one Save path, unchanged. */
const ModelsSection: React.FC<{
  section?: SettingSection;
  settings: Record<string, any>;
  catalog: CatalogModel[] | null;
  modelsLoading: boolean;
  modelsError: string | null;
  /** AUTERE_PROVIDER — providers a default model may come from */
  allowedProviders?: string[];
  loadCatalog(): void;
  handleChange(key: string, value: any): void;
}> = (props) => (props.section ? <ModelsEditor {...props} section={props.section} /> : null);

/** pi-reported model plus the detail fields the edit dialog edits. */
type CatalogModel = ModelFields & { provider: string; id: string; name: string };

// Hooks live in the editor (which always has a section), so the shell above can
// skip rendering without changing hook order.
const ModelsEditor: React.FC<{
  section: SettingSection;
  settings: Record<string, any>;
  catalog: CatalogModel[] | null;
  modelsLoading: boolean;
  modelsError: string | null;
  allowedProviders?: string[];
  loadCatalog(): void;
  handleChange(key: string, value: any): void;
}> = ({ section, settings, catalog, modelsLoading, modelsError, allowedProviders = [], loadCatalog, handleChange }) => {
  // Add/edit dialog: 'edit' rows carry the identity to lock.
  const [dialog, setDialog] = useState<{ mode: 'add' } | { mode: 'edit'; row: CatalogModel } | null>(null);
  const thinkingField = section.fields.find((f) => f.key === 'modelThinkingLevels');
  const visionField = section.fields.find((f) => f.key === 'visionByModel');
  const enabled: string[] = Array.isArray(settings.enabledModels) ? settings.enabledModels : [];
  const customModels: CustomModel[] = Array.isArray(settings.customModels) ? settings.customModels : [];
  const overrides: Record<string, ModelOverride> = settings.modelOverrides && typeof settings.modelOverrides === 'object' && !Array.isArray(settings.modelOverrides)
    ? settings.modelOverrides : {};
  const modelKey = (m: { provider: string; id: string }) => (m.provider ? `${m.provider}/${m.id}` : m.id);
  const customKeys = new Set(customModels.map(modelKey));
  // The default model is the first enabled model whose provider is exposed
  // (applySettingsToPiEnv writes it as defaultProvider/defaultModel). The
  // user's order decides, so any provider's model can be the default.
  const allowed = new Set(allowedProviders.map((p) => p.toLowerCase()));
  const defaultKey = enabled.find((k) => {
    const slash = k.indexOf('/');
    return slash < 0 || allowed.size === 0 || allowed.has(k.slice(0, slash).toLowerCase());
  }) || enabled[0] || null;
  const defaultName = defaultKey
    ? [...(catalog || []), ...customModels].find((m) => modelKey(m) === defaultKey)?.name || defaultKey
    : null;
  // A custom model only reaches pi on the next start, so it must render from
  // the settings too, not just from the catalog.
  const catalogKeys = new Set((catalog || []).map(modelKey));
  const localRows: CatalogModel[] = customModels
    .filter((m) => !catalogKeys.has(modelKey(m)))
    .map((m) => ({ ...m, name: m.name || m.id }));
  // One order - alphabetical by name - wherever models are listed.
  const rows: CatalogModel[] = catalog
    ? [...catalog, ...localRows].sort((a, b) => a.name.localeCompare(b.name))
    : localRows;
  // Providers offered in the add dialog: only the ones this deployment
  // exposes (AUTERE_PROVIDER), and only those pi currently reports so the
  // model can inherit the provider's api/baseUrl.
  const providerOptions = [...new Set((catalog || []).map((m) => m.provider))]
    .filter((p) => p && (allowed.size === 0 || allowed.has(p.toLowerCase())));
  /** Put a model at the head of enabledModels (enabling it if needed). */
  const setDefaultModel = (k: string) => handleChange('enabledModels', [k, ...enabled.filter((e) => e !== k)]);
  const mapVal = (fieldKey: string, k: string): any => {
    const v = settings[fieldKey];
    return v && typeof v === 'object' ? v[k] : undefined;
  };
  const setMapEntry = (fieldKey: string, k: string, v: any) => {
    const map: Record<string, any> = { ...(settings[fieldKey] && typeof settings[fieldKey] === 'object' ? settings[fieldKey] : {}) };
    // '' clears the entry → the row falls back to the field's default
    if (v === '' || v === undefined) delete map[k];
    else map[k] = v;
    handleChange(fieldKey, map);
  };
  const toggleEnabled = (k: string, on: boolean) => {
    handleChange('enabledModels', on ? [...enabled, k] : enabled.filter((e) => e !== k));
  };
  const setOverride = (k: string, value?: ModelOverride) => {
    const map = { ...overrides };
    if (value && Object.keys(value).length > 0) map[k] = value;
    else delete map[k];
    handleChange('modelOverrides', map);
  };
  /** Save the dialog: a custom definition, or an override of a pi model. */
  const applyDialog = (result: ModelFormResult) => {
    const k = result.provider ? `${result.provider}/${result.id}` : result.id;
    if (result.isCustom) {
      handleChange('customModels', [
        ...customModels.filter((m) => modelKey(m) !== k),
        { provider: result.provider, id: result.id, ...result.fields },
      ]);
    } else {
      setOverride(k, result.fields);
    }
    setDialog(null);
  };
  /** Remove a custom model and every per-model setting that pointed at it. */
  const removeModel = (row: CatalogModel) => {
    const k = modelKey(row);
    handleChange('customModels', customModels.filter((m) => modelKey(m) !== k));
    handleChange('enabledModels', enabled.filter((e) => e !== k));
    for (const fieldKey of ['modelThinkingLevels', 'reserveTokensPercentByModel', 'visionByModel']) setMapEntry(fieldKey, k, '');
    if (overrides[k]) setOverride(k, undefined);
  };
  /** Dialog values: the custom definition (it IS the model) or the override. */
  const dialogValues = (row?: CatalogModel): ModelFields => {
    if (!row) return {};
    const k = modelKey(row);
    if (customKeys.has(k)) {
      const def = customModels.find((m) => modelKey(m) === k)!;
      return {
        name: def.name, contextWindow: def.contextWindow, maxTokens: def.maxTokens,
        reasoning: def.reasoning, costInput: def.costInput, costOutput: def.costOutput,
      };
    }
    return overrides[k] || {};
  };
  return (
    <div className="form-section">
      <div className="form-section-head">
        <h3 className="form-section-title">{section.label}</h3>
        <div className="models-head-actions">
          <button className="btn btn-primary btn models-add-btn" type="button"
            disabled={providerOptions.length === 0}
            title={providerOptions.length === 0 ? 'No enabled provider is known yet — update the catalog first' : 'Declare a model pi does not know'}
            onClick={() => setDialog({ mode: 'add' })}>
            Add model
          </button>
          <button className="btn btn-primary btn models-update-btn" type="button" disabled={modelsLoading} onClick={loadCatalog}>
            {modelsLoading ? 'Updating models…' : 'Update available models'}
          </button>
        </div>
      </div>
      <div className="stack">
        {catalog === null && (
          <div className="field-hint">{modelsLoading ? 'Loading models from pi…' : 'Update loads the model catalog from pi.'}</div>
        )}
        <div className="field">
          <div className="field-hint">
            Per-model values apply to ENABLED models; saving restarts the agent.
          </div>
          {modelsError && <div className="field-hint">{modelsError}</div>}
          {catalog !== null && (
            <div className="models-default-line">
              <span className="models-default-label">Default model for new sessions:</span>{' '}
              <strong className="models-default-name">{defaultName ?? 'none set'}</strong>
            </div>
          )}
          {rows.length > 0 ? (
              <table className="data-table models-table">
                <thead>
                  <tr>
                    <th>Model</th>
                    <th>ID</th>
                    <th>Provider</th>
                    <th>Enabled</th>
                    <th>Thinking level</th>
                    <th>Reserved context</th>
                    <th>Image mode</th>
                    <th className="data-table-actions">Actions</th>
                  </tr>
                </thead>
                <tbody>
                  {rows.map((m) => {
                    const k = modelKey(m);
                    const on = enabled.includes(k);
                    const isDefault = k === defaultKey;
                    const isCustom = customKeys.has(k);
                    const isOverridden = !isCustom && overrides[k] !== undefined;
                    return (
                      <tr key={k} className={`${on ? 'enabled' : ''}${isDefault ? ' models-row-default' : ''}`}>
                        <td className="models-table-name" title={k} data-label="Model">
                          {m.name}
                          {isCustom && <span className="models-row-badge">custom</span>}
                          {isOverridden && <span className="models-row-badge">edited</span>}
                          {isDefault && <span className="models-default-badge"> (default)</span>}
                          {!isDefault && (
                            <>
                              {' '}
                              <button
                                className="models-set-default"
                                type="button"
                                title="Use this model for new sessions"
                                onClick={() => setDefaultModel(k)}
                              >
                                set as default
                              </button>
                            </>
                          )}
                        </td>
                        {/* Click selects the whole provider/model-id (copy-paste into
                            forwardedProps.model, autere_find_models, ...). */}
                        <td className="models-table-id" data-label="ID"><code title="Click to select, then copy">{k}</code></td>
                        <td className="models-table-provider" data-label="Provider">{m.provider || '-'}</td>
                        <td data-label="Enabled"><input type="checkbox" checked={on} onChange={(e) => toggleEnabled(k, e.target.checked)} /></td>
                        <td data-label="Thinking level">
                          <select
                            className="select"
                            value={String(mapVal('modelThinkingLevels', k) ?? '')}
                            onChange={(e) => setMapEntry('modelThinkingLevels', k, e.target.value)}
                          >
                            {(thinkingField?.perModel?.options || []).map((opt) => (
                              <option key={opt.value} value={opt.value}>{opt.label}</option>
                            ))}
                          </select>
                        </td>
                        <td data-label="Reserved context">
                          <input
                            type="number"
                            className="input"
                            min={0}
                            max={90}
                            placeholder="default"
                            value={String(mapVal('reserveTokensPercentByModel', k) ?? '')}
                            onChange={(e) => setMapEntry('reserveTokensPercentByModel', k, e.target.value === '' ? '' : Number(e.target.value))}
                          />
                        </td>
                        <td data-label="Image mode">
                          <select
                            className="select"
                            value={String(mapVal('visionByModel', k) ?? '')}
                            onChange={(e) => setMapEntry('visionByModel', k, e.target.value)}
                          >
                            {(visionField?.perModel?.options || []).map((opt) => (
                              <option key={opt.value} value={opt.value}>{opt.label}</option>
                            ))}
                          </select>
                        </td>
                        <td data-label="Actions" className="data-table-actions">
                          <button className="btn models-row-edit" type="button" title="Edit this model"
                            onClick={() => setDialog({ mode: 'edit', row: m })}>
                            Edit
                          </button>
                          {isCustom && (
                            <button className="btn btn-danger models-row-remove" type="button" title="Remove this custom model"
                              onClick={() => removeModel(m)}>
                              Remove
                            </button>
                          )}
                        </td>
                      </tr>
                    );
                  })}
                </tbody>
              </table>
          ) : catalog !== null ? (
            <div className="field-hint">No models reported by pi.</div>
          ) : null}
        </div>      </div>
      {dialog && (
        <ModelDefModal
          identity={dialog.mode === 'edit' ? {
            provider: dialog.row.provider, id: dialog.row.id, isCustom: customKeys.has(modelKey(dialog.row)),
          } : undefined}
          values={dialogValues(dialog.mode === 'edit' ? dialog.row : undefined)}
          defaults={dialog.mode === 'edit' ? {
            contextWindow: dialog.row.contextWindow, maxTokens: dialog.row.maxTokens, reasoning: dialog.row.reasoning,
            costInput: dialog.row.costInput, costOutput: dialog.row.costOutput,
          } : undefined}
          providers={providerOptions}
          onSubmit={applyDialog}
          onClose={() => setDialog(null)}
        />
      )}
    </div>
  );
};

export const SettingsCard: React.FC<SettingsCardProps> = ({ sseConnected, onSessionTabLimitChange }) => {
  const [schema, setSchema] = useState<SettingSection[]>([]);
  const [settings, setSettings] = useState<Record<string, any>>({});
  const [loading, setLoading] = useState(true);
  const [saving, setSaving] = useState(false);
  // Model catalog for the Models section table — POST /models/available asks
  // pi what it can actually reach. null = not loaded yet; the section
  // auto-loads it on first open, Update re-reads it.
  const [catalog, setCatalog] = useState<CatalogModel[] | null>(null);
  // AUTERE_PROVIDER from GET /settings (top-level field, not a setting)
  const [allowedProviders, setAllowedProviders] = useState<string[]>([]);
  const [modelsLoading, setModelsLoading] = useState(false);
  const [modelsError, setModelsError] = useState<string | null>(null);
  const loadCatalog = useCallback(async () => {
    setModelsLoading(true);
    setModelsError(null);
    try {
      setCatalog(await apiSend<CatalogModel[]>(API.modelsCatalog, 'POST'));
    } catch (err: any) {
      setModelsError(err.message || 'Failed to load models from pi');
    } finally {
      setModelsLoading(false);
    }
  }, []);
  const [error, setError] = useState<string | null>(null);
  const [saved, setSaved] = useState<true | 'deferred' | null>(null);
  const [availablePackages, setAvailablePackages] = useState<string[]>([]);
  // Final compaction summary prompts (pi default + stored extension text),
  // shown in a modal on demand and refreshed after each save.
  interface SummaryPromptPreview { extra: string; guardTokens: number; fresh: string | null; update: string | null }
  const [summaryPrompt, setSummaryPrompt] = useState<SummaryPromptPreview | null>(null);
  const [showSummaryPromptModal, setShowSummaryPromptModal] = useState(false);
  const fetchSummaryPrompt = async () => {
    setSummaryPrompt(null);
    try {
      setSummaryPrompt(await apiJSON(API.settings.summaryPrompt));
    } catch {
      setSummaryPrompt({ extra: '', guardTokens: 0, fresh: null, update: null });
    }
  };
  const prevSseConnectedRef = useRef(sseConnected);
  // Settings as loaded / last saved — the baseline the floating Save button
  // compares against (shown only while something actually differs).
  const baselineRef = useRef('{}');
  // Deep link: the active section lives in the ?section= query param, so
  // browser back/forward restores the section that was open (same pattern
  // as EditsPage's ?e/?f/?r/?c params).
  const [params, setParams] = useSearchParams();
  const paramSection = params.get('section') || '';
  const selectSection = useCallback((id: string) => {
    setParams((prev) => {
      const next = new URLSearchParams(prev);
      next.set('section', id);
      return next;
    });
  }, [setParams]);

  // Reset saved state when SSE reconnects after backend restart
  useEffect(() => {
    if (saved && !prevSseConnectedRef.current && sseConnected) {
      setSaved(null);
    }
    prevSseConnectedRef.current = sseConnected;
  }, [sseConnected, saved]);

  useEffect(() => {
    Promise.all([
      apiJSON<any[]>(API.settings.schema),
      apiBody<any>(API.settings.root),
      apiJSON<{ available?: string[] }>(API.extensions.packages).catch(() => null),
    ]).then(async ([schema, loadedBody, pkgs]) => {
      const loaded = loadedBody.data;
      if (Array.isArray(loadedBody.allowedProviders)) {
        setAllowedProviders(loadedBody.allowedProviders.map((p: string) => p.toLowerCase()));
      }
      if (pkgs) setAvailablePackages(pkgs.available || []);
      if (schema) {
        // Sort once here, before render: menu + validation effect + default
        // selection all see the same alphabetical order
        setSchema([...schema]);
      }
      if (loaded) {
        setSettings(loaded);
        baselineRef.current = JSON.stringify(loaded);
      }
      fetchSummaryPrompt();
      setLoading(false);
    }).catch(() => {
      setError('Failed to load settings');
      setLoading(false);
    });
  }, []);

  // Keep the active menu item valid: unknown/missing ?section= falls back to
  // the first schema section (ids include the custom personas/apiTokens ones —
  // backend schema is the source of truth).
  const activeSection = !loading && !schema.some((s) => s.id === paramSection)
    ? (schema[0]?.id ?? '')
    : paramSection;
  // Auto-load the catalog once the Models section is opened; Update re-reads.
  useEffect(() => {
    if (activeSection === 'models' && catalog === null && !modelsLoading) loadCatalog();
  }, [activeSection, catalog, modelsLoading, loadCatalog]);

  const handleChange = useCallback((key: string, value: any) => {
    setSettings(prev => ({ ...prev, [key]: value }));
    setSaved(null);
  }, []);

  const handleSave = useCallback(async () => {
    setSaving(true);
    setError(null);
    try {
      const data = await apiBody(API.settings.root, { method: 'PUT', headers: JSON_HEADERS, body: JSON.stringify(settings) });
      const savedSettings = { ...settings };
      if ('sessionTabLimit' in savedSettings) {
        savedSettings.sessionTabLimit = normalizeSessionTabLimit(savedSettings.sessionTabLimit);
        setSettings(savedSettings);
        onSessionTabLimitChange?.(savedSettings.sessionTabLimit);
      }
      baselineRef.current = JSON.stringify(savedSettings);
      setSaved(data.deferred ? 'deferred' : true);
      // Refresh the effective prompt after saving, but only show it on request.
      if ('summaryPromptExtra' in settings || 'summaryPromptGuardTokens' in settings) {
        await fetchSummaryPrompt();
      }
      // Banner is transient — the SSE-reconnect reset below only covers
      // backend restarts; a non-deferred save would otherwise stick forever.
      setTimeout(() => setSaved(null), data.deferred ? 8000 : 4000);
    } catch (err: any) {
      setError(err.message || 'Failed to save settings');
    } finally {
      setSaving(false);
    }
  }, [settings, onSessionTabLimitChange]);

  // Shared shell for the plain label+description field variants

  const renderField = (field: SettingField) => {
    const value = settings[field.key] ?? '';

    if (field.type === 'toggle') {
      return (
        <div key={field.key} className="field">
          <div className="field-row">
            <label className="field-label">{field.label}</label>
            <label className="toggle">
              <input type="checkbox" checked={!!value} onChange={(e) => handleChange(field.key, e.target.checked)} />
              <span className="toggle-slider" />
            </label>
          </div>
          {field.description && <div className="field-hint">{field.description}</div>}
        </div>
      );
    }

    if (field.type === 'select' && field.allowCustom) {
      return (
        <FieldShell key={field.key} field={field}>
          <ValueTypeahead
            value={value as string}
            options={field.options || []}
            onChange={(v) => handleChange(field.key, v)}
          />
        </FieldShell>
      );
    }

    if (field.type === 'select') {
      return (
        <div key={field.key} className="field">
          <div className="field-row">
            <label className="field-label">{field.label}</label>
          </div>
          {field.description && <div className="field-hint">{field.description}</div>}
          <select
            className="select"
            value={value as string}
            onChange={(e) => handleChange(field.key, e.target.value)}
          >
            <option value="">Auto (first available)</option>
            {(field.options || []).map((opt) => (
              <option key={opt.value} value={opt.value}>{opt.label}</option>
            ))}
          </select>
        </div>
      );
    }

    if (field.type === 'packages') {
      const enabled: string[] = (Array.isArray(value) ? value : []).map((p: any) => (typeof p === 'string' ? p : p?.source || String(p)));
      const custom = enabled.filter((pkg) => !availablePackages.includes(pkg));
      const togglePkg = (pkg: string, on: boolean) => {
        handleChange(field.key, on ? [...enabled, pkg] : enabled.filter((p) => p !== pkg));
      };
      const pkgLabel = (pkg: string) => pkg.startsWith('local:') ? pkg.slice('local:'.length) : pkg;
      return (
        <FieldShell key={field.key} field={field}>
          <div className="stack">
            {availablePackages.length === 0 && custom.length === 0 && (
              <div className="field-hint">No extensions installed in the master pi environment</div>
            )}
            {[...availablePackages].sort((a, b) => pkgLabel(a).localeCompare(pkgLabel(b))).map((pkg) => (
              <label key={pkg} className="checkbox-row">
                <input
                  type="checkbox"
                  checked={enabled.includes(pkg)}
                  onChange={(e) => togglePkg(pkg, e.target.checked)}
                />
                <span>{pkgLabel(pkg)}</span>
              </label>
            ))}
            {custom.map((pkg) => (
              <label key={pkg} className="checkbox-row">
                <input type="checkbox" checked onChange={() => togglePkg(pkg, false)} />
                <span>{pkg}</span>
              </label>
            ))}
          </div>
        </FieldShell>
      );
    }

    if (field.type === 'list') {
      return (
        <FieldShell key={field.key} field={field}>
          <SortableList
            items={Array.isArray(value) ? value : []}
            onChange={(items) => handleChange(field.key, items)}
            placeholder={field.listPlaceholder}
            addLabel={field.listAddLabel}
          />
        </FieldShell>
      );
    }

    if (field.type === 'folderIgnores') {
      const items: FolderIgnoreEntry[] = Array.isArray(value) ? value : [];
      // An entry with neither flag is useless — auto-drop the row
      const setItem = (i: number, patch: Partial<FolderIgnoreEntry>) =>
        handleChange(field.key, items
          .map((it, j) => (j === i ? { ...it, ...patch } : it))
          .filter((it) => it.edits || it.files));
      return (
        <FieldShell key={field.key} field={field}>
          <div className="sortable-list">
            {items.map((it, i) => (
              <div key={i} className="sortable-list-item">
                <input
                  className="sortable-list-input"
                  type="text"
                  value={it.path}
                  spellCheck={false}
                  onChange={(e) => setItem(i, { path: e.target.value })}
                />
                <label className="settings-ig-toggle" title="Hide from edit cards and the Changes list">
                  <input type="checkbox" checked={!!it.edits} onChange={(e) => setItem(i, { edits: e.target.checked })} /> edits
                </label>
                <label className="settings-ig-toggle" title="Hide from the Files file browser">
                  <input type="checkbox" checked={!!it.files} onChange={(e) => setItem(i, { files: e.target.checked })} /> files
                </label>
                <button className="sortable-list-remove" onClick={() => handleChange(field.key, items.filter((_, j) => j !== i))} title="Remove"><i className="fa-solid fa-xmark" aria-hidden="true" /></button>
              </div>
            ))}
            <FolderIgnoreAdd
              items={items}
              onAdd={(p) => handleChange(field.key, [...items, { path: p, edits: true, files: true }])}
            />
          </div>
        </FieldShell>
      );
    }

    // One size select per image model: { [modelId]: '1K' | '2K' | '4K' }.
    // Empty = auto (the model's own default), so the entry is dropped.
    if (field.type === 'imageSizes') {
      const sizes: Record<string, string> = value && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, string> : {};
      const options = field.options || [];
      const setSize = (model: string, size: string) => {
        const next: Record<string, string> = { ...sizes };
        if (size) next[model] = size;
        else delete next[model];
        handleChange(field.key, next);
      };
      return (
        <FieldShell key={field.key} field={field}>
          {options.length === 0 ? (
            <div className="field-hint">No image models discovered on 9router.</div>
          ) : (
            <div className="image-size-rows">
              {options.map((opt) => (
                <div className="image-size-row" key={opt.value}>
                  <span className="image-size-model" title={opt.value}>{opt.label}</span>
                  <select
                    className="select"
                    aria-label={`Default size for ${opt.label}`}
                    value={sizes[opt.value] || ''}
                    onChange={(e) => setSize(opt.value, e.target.value)}
                  >
                    <option value="">Auto</option>
                    {['1K', '2K', '4K'].map((size) => (
                      <option key={size} value={size}>{size}</option>
                    ))}
                  </select>
                </div>
              ))}
            </div>
          )}
        </FieldShell>
      );
    }

    if (field.type === 'mcpServers') {
      return <McpServersSection key={field.key} field={field} value={value} onChange={handleChange} />;
    }

    if (field.type === 'textarea') {
      return (
        <FieldShell key={field.key} field={field}>
          <textarea
            className="input"
            rows={5}
            value={value}
            placeholder={field.placeholder || ''}
            spellCheck={false}
            onChange={(e) => handleChange(field.key, e.target.value)}
          />
          {field.key === 'summaryPromptExtra' && (
            <div className="settings-summary-prompt">
              <button
                type="button"
                className="btn btn-ghost settings-summary-toggle"
                onClick={() => setShowSummaryPromptModal(true)}
              >
                Show final prompt
              </button>
              {showSummaryPromptModal && (
                <Modal open onClose={() => setShowSummaryPromptModal(false)} className="modal-compaction-prompt">
                  <div className="modal-header">
                    <h3>Final compaction prompts</h3>
                    <button className="modal-close" onClick={() => setShowSummaryPromptModal(false)}><i className="fa-solid fa-xmark" aria-hidden="true" /></button>
                  </div>
                  <div className="modal-body">
                    {!summaryPrompt ? (
                      <div className="field-hint">Loading final prompt…</div>
                    ) : summaryPrompt.fresh === null ? (
                    <div className="field-hint">Final prompt preview is unavailable on this server.</div>
                  ) : (
                    <>
                      <div className="field-hint">Effective prompt: pi's default plus your custom instructions (if any):</div>
                      {[["Fresh compaction", summaryPrompt.fresh], ['Update of a previous summary', summaryPrompt.update]].map(([label, text]) => (
                        <div key={label as string} className="settings-summary-block">
                          <div className="settings-summary-label">{label}</div>
                          <pre className="settings-summary-text">{text}</pre>
                        </div>
                      ))}
                    </>
                    )}
                  </div>
                </Modal>
              )}
            </div>
          )}
        </FieldShell>
      );
    }

    return (
      <FieldShell key={field.key} field={field}>
        <input
          type={field.type}
          className="input"
          value={value}
          min={field.min}
          max={field.max}
          step={field.min !== undefined || field.max !== undefined ? 1 : undefined}
          placeholder={field.placeholder || ''}
          onBlur={(e) => {
            if (field.min === undefined && field.max === undefined) return;
            const number = Number(e.target.value);
            const normalized = Number.isFinite(number)
              ? Math.floor(Math.max(field.min ?? -Infinity, Math.min(field.max ?? Infinity, number)))
              : field.min ?? field.max ?? 0;
            handleChange(field.key, normalized);
          }}
          // new-password: the standard token telling browsers (incl. iOS
          // Passwords) this is NOT a login/signup field — suppresses the
          // save-password prompt (plain "off" is ignored for passwords).
          autoComplete={field.type === 'password' ? 'new-password' : undefined}
          onChange={(e) => handleChange(field.key, e.target.value)}
        />
      </FieldShell>
    );
  };

  const dirty = JSON.stringify(settings) !== baselineRef.current;

  // Side menu: the backend schema drives the full order — nothing appended
  // or sorted client-side.
  const menuItems = schema.map((s) => ({ id: s.id, label: s.label }));

  return (
    <div className="card page-split">
      {error && <div className="alert danger">{error}</div>}
      {loading ? (
        <div className="card"><div className="card-body">Loading settings…</div></div>
      ) : menuItems.length === 1 ? (
        <div className="card"><div className="card-body">No settings available for your enabled extensions.</div></div>
      ) : (
        <>
          {/* The category rail is aurora's .page-nav: a sticky column on wide
              screens, a pill row (and a dropdown when it overflows) below 768px. */}
          <aside className="page-split-side">
            <nav className="page-nav" aria-label="Settings categories">
              {menuItems.map((item) => (
                <button
                  key={item.id}
                  type="button"
                  className={`page-nav-item${activeSection === item.id ? ' is-active' : ''}`}
                  onClick={() => selectSection(item.id)}
                >
                  {item.label}
                </button>
              ))}
            </nav>

            {dirty && (
              <button className="btn btn-primary btn-block" onClick={handleSave} disabled={saving}>
                {saving ? 'Saving…' : 'Save Settings'}
              </button>
            )}
          </aside>

          <div className="page-split-main">
            {saved && (
              <div className="alert success">
                {saved === 'deferred'
                  ? 'Settings saved — the pi process restarts when the current turn ends.'
                  : 'Settings saved. Restarting…'}
              </div>
            )}
            {activeSection === 'personas' ? (
              <PersonasSettingsSection />
            ) : activeSection === 'skills' ? (
              <SkillsSection />
            ) : activeSection === 'apiTokens' ? (
              <ApiTokensSection />
            ) : activeSection === 'notifications' ? (
              <NotificationsSection
                section={schema.find((s) => s.id === 'notifications')}
                settings={settings}
                handleChange={handleChange}
              />
            ) : activeSection === 'models' ? (
              <ModelsSection
                section={schema.find((s) => s.id === 'models')}
                settings={settings}
                catalog={catalog}
                modelsLoading={modelsLoading}
                modelsError={modelsError}
                allowedProviders={allowedProviders}
                loadCatalog={loadCatalog}
                handleChange={handleChange}
              />
            ) : (
              schema
                .filter((section) => section.id === activeSection)
                .map((section) => {
                  // Single-field MCP editor owns its own header row (title +
                  // Add button); anything else renders fields under the title.
                  if (section.fields.length === 1 && section.fields[0].type === 'mcpServers') {
                    const f = section.fields[0];
                    return (
                      <McpServersSection key={section.id} field={f} value={settings[f.key]} onChange={handleChange} />
                    );
                  }
                  return (
                    <div key={section.id} className="form-section">
                      <div className="form-section-head"><h3 className="form-section-title">{section.label}</h3></div>
                      {section.fields.map(renderField)}
                    </div>
                  );
                })
            )}
          </div>
        </>
      )}
    </div>
  );
};
