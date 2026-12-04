import React, { useState } from 'react';
import { API } from '../api-paths';
import { apiSend } from '../api';
import type { ToolScript } from '../types';
import { DataTable, TD } from './DataTable';
import { Modal } from './Modal';

interface ToolsPageProps {
  /** Scripted tools, name-ordered (AppPage owns the fetch) */
  tools: ToolScript[];
  loadError: string | null;
  /** Re-read the list after a change */
  onRefresh: () => Promise<void>;
  userRole: string | null;
}

interface Draft {
  name: string;
  description: string;
  script: string;
  enabled: boolean;
  allowFs: boolean;
  allowNet: boolean;
  /** Seconds in the form, ms over the wire */
  timeoutSec: number;
}

const NEW_TOOL: Draft = {
  name: '',
  description: '',
  script: 'function toolCall() {\n  return "hello";\n}',
  enabled: true,
  allowFs: false,
  allowNet: false,
  timeoutSec: 30,
};

/** Access flags shown in the table: an empty string means fully jailed. */
const accessLabel = (tool: ToolScript): string =>
  [tool.allowFs ? 'fs' : '', tool.allowNet ? 'net' : ''].filter(Boolean).join(' ') || '—';

/** Seconds shown/edited in the UI; the backend stores milliseconds (cap 5 min). */
const MAX_TIMEOUT_SEC = 300;

/**
 * Scripted tools view: a global library of small JavaScript tools an admin
 * maintains (one `toolCall(...)` function each; its parameters are resolved
 * from the source). Everyone sees a tool and its source; only admins get the
 * create/edit/delete actions.
 */
export const ToolsPage: React.FC<ToolsPageProps> = ({ tools, loadError, onRefresh, userRole }) => {
  const isAdmin = userRole === 'admin';
  const [error, setError] = useState<string | null>(null);
  const [draft, setDraft] = useState<Draft | null>(null);
  /** Name of the tool being edited; null = new tool */
  const [editingName, setEditingName] = useState<string | null>(null);
  /** Reading an existing tool's source: the same modal, fields locked */
  const [readOnly, setReadOnly] = useState(false);

  const openNew = () => {
    setError(null);
    setEditingName(null);
    setReadOnly(false);
    setDraft({ ...NEW_TOOL });
  };

  const openTool = (tool: ToolScript, locked: boolean) => {
    setError(null);
    setEditingName(tool.name);
    setReadOnly(locked);
    setDraft({
      name: tool.name,
      description: tool.description,
      script: tool.script,
      enabled: tool.enabled,
      allowFs: tool.allowFs,
      allowNet: tool.allowNet,
      timeoutSec: Math.max(1, Math.round(tool.timeoutMs / 1000)),
    });
  };

  const close = () => {
    setDraft(null);
    setEditingName(null);
    setReadOnly(false);
  };

  const remove = async (name: string) => {
    if (!window.confirm(`Delete tool "${name}"?`)) return;
    setError(null);
    try {
      await apiSend(API.tools.item(name), 'DELETE');
      await onRefresh();
    } catch (err: any) {
      setError(`Failed to delete "${name}": ${err.message}`);
    }
  };

  return (
    <div className="card tools-card">
      <div className="card-header">
        <span className="card-title">Tools</span>
        {isAdmin && <button className="btn btn-primary" onClick={openNew}>New Tool</button>}
      </div>
      {(loadError || error) && <div className="settings-error">{loadError || error}</div>}
      {tools.length === 0 ? (
        !loadError && (
          <div className="settings-description tools-empty">
            {isAdmin
              ? 'No tools yet. Create one with "New Tool" — a single toolCall(...) function per tool.'
              : 'No tools yet. An admin can add scripted tools.'}
          </div>
        )
      ) : (
        <DataTable columns={[
          { key: 'name', label: 'Tool' },
          { key: 'description', label: 'Description' },
          { key: 'params', label: 'Parameters' },
          { key: 'timeout', label: 'Timeout' },
          { key: 'access', label: 'Access' },
          { key: 'state', label: 'State' },
          ...(isAdmin ? [{ key: 'actions', label: 'Actions', className: 'data-table-actions' }] : []),
        ]}>
          {tools.map((tool) => (
            <tr key={tool.name} className={tool.enabled ? 'tool-enabled' : 'tool-disabled'}>
              <TD label="Tool" className="tool-name">
                <button
                  type="button"
                  className="tool-name-btn"
                  title={isAdmin ? `Edit ${tool.name}` : `View ${tool.name}'s source`}
                  onClick={() => openTool(tool, !isAdmin)}
                >
                  {tool.name}
                </button>
              </TD>
              <TD label="Description" className="tool-description">{tool.description}</TD>
              <TD label="Parameters" className="tool-params">
                {tool.params.length === 0 ? '—' : tool.params.map((p) => p.name + (p.required ? '' : '?')).join(', ')}
              </TD>
              <TD label="Timeout" className="tool-timeout">{Math.round(tool.timeoutMs / 1000)}s</TD>
              <TD label="Access" className="tool-access">{accessLabel(tool)}</TD>
              <TD label="State">
                <span className={`tool-state ${tool.enabled ? 'tool-state-on' : 'tool-state-off'}`}>
                  {tool.enabled ? 'enabled' : 'disabled'}
                </span>
              </TD>
              {isAdmin && (
                <TD label="Actions" className="data-table-actions">
                  <button className="btn btn-row" type="button" onClick={() => openTool(tool, false)}>Edit</button>
                  <button className="btn btn-danger btn-row tool-delete" type="button" onClick={() => remove(tool.name)}>Delete</button>
                </TD>
              )}
            </tr>
          ))}
        </DataTable>
      )}
      <div className="settings-description tools-hint">
        Each tool runs in its own jailed process: no environment, and no filesystem or network
        unless the tool opts in. Filesystem access is an empty, throwaway directory — never the
        host tree.
      </div>

      {draft && (
        <ToolForm
          draft={draft}
          onChange={setDraft}
          editingName={editingName}
          readOnly={readOnly}
          onSave={async () => {
            const body = {
              name: draft.name.trim(),
              description: draft.description,
              script: draft.script,
              enabled: draft.enabled,
              allowFs: draft.allowFs,
              allowNet: draft.allowNet,
              timeoutMs: Math.round(draft.timeoutSec) * 1000,
            };
            const isNew = editingName === null;
            await apiSend(isNew ? API.tools.list : API.tools.item(editingName), isNew ? 'POST' : 'PUT', body);
            close();
            await onRefresh();
          }}
          onClose={close}
        />
      )}
    </div>
  );
};

interface ToolFormProps {
  draft: Draft;
  onChange: (draft: Draft) => void;
  /** null = creating a new tool */
  editingName: string | null;
  /** Read-only view (non-admins inspecting a tool's source) */
  readOnly: boolean;
  onSave: () => Promise<void>;
  onClose: () => void;
}

const ToolForm: React.FC<ToolFormProps> = ({ draft, onChange, editingName, readOnly, onSave, onClose }) => {
  const [error, setError] = useState('');
  const [saving, setSaving] = useState(false);
  const set = (patch: Partial<Draft>) => onChange({ ...draft, ...patch });

  const submit = async (e: React.FormEvent) => {
    e.preventDefault();
    setSaving(true);
    setError('');
    try {
      await onSave();
    } catch (err: any) {
      setError(err.message || 'Failed to save tool');
    } finally {
      setSaving(false);
    }
  };

  return (
    <Modal open={true} onClose={onClose} className="modal-tools">
      <div className="modal-header">
        <h3>{readOnly ? editingName : editingName ? `Edit ${editingName}` : 'New tool'}</h3>
        <button className="modal-close" onClick={onClose}>✕</button>
      </div>
      <form className="modal-body users-form" onSubmit={submit}>
        <label className="users-field">
          <span>Name</span>
          <input
            className="settings-input tool-name-input"
            type="text"
            value={draft.name}
            disabled={readOnly || editingName !== null}
            autoComplete="off"
            onChange={(e) => set({ name: e.target.value })}
          />
        </label>
        <label className="users-field">
          <span>Description</span>
          <textarea
            className="settings-input tool-description-input"
            rows={2}
            disabled={readOnly}
            value={draft.description}
            placeholder="What the tool does — the caller sees this"
            onChange={(e) => set({ description: e.target.value })}
          />
        </label>
        <label className="users-field">
          <span>Timeout (seconds, max {MAX_TIMEOUT_SEC})</span>
          <input
            className="settings-input tool-timeout-input"
            type="number"
            min={1}
            max={MAX_TIMEOUT_SEC}
            disabled={readOnly}
            value={draft.timeoutSec}
            onChange={(e) => set({ timeoutSec: Number(e.target.value) })}
          />
        </label>
        <label className="users-field users-field-inline">
          <input type="checkbox" checked={draft.enabled} disabled={readOnly} onChange={(e) => set({ enabled: e.target.checked })} />
          <span>Enabled (callable)</span>
        </label>
        <label className="users-field users-field-inline">
          <input type="checkbox" checked={draft.allowFs} disabled={readOnly} onChange={(e) => set({ allowFs: e.target.checked })} />
          <span>Filesystem access — an empty, throwaway directory the tool may read/write</span>
        </label>
        <label className="users-field users-field-inline">
          <input type="checkbox" checked={draft.allowNet} disabled={readOnly} onChange={(e) => set({ allowNet: e.target.checked })} />
          <span>Network access</span>
        </label>
        <label className="users-field">
          <span>Script — define <code>toolCall(...)</code>; its arguments are this tool's parameters</span>
          <textarea
            className="settings-input tool-script-input"
            rows={16}
            disabled={readOnly}
            spellCheck={false}
            value={draft.script}
            onChange={(e) => set({ script: e.target.value })}
          />
        </label>
        <div className="settings-description">
          Runs in a separate process without environment access. Filesystem and network are off by
          default; with filesystem on, the tool still sees only its own empty directory. Only the
          returned value (must be JSON-serializable) comes back.
        </div>
        <div className={`login-error${error ? ' visible' : ''}`}>{error}</div>
        <div className="btn-group">
          {!readOnly && (
            <button type="submit" className="btn btn-primary" disabled={saving}>
              {saving ? 'Saving…' : editingName ? 'Save' : 'Create tool'}
            </button>
          )}
          <button type="button" className="btn" onClick={onClose}>{readOnly ? 'Close' : 'Cancel'}</button>
        </div>
      </form>
    </Modal>
  );
};
