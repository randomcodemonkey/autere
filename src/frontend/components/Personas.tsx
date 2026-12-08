import React, { useState, useEffect, useCallback } from 'react';
import { Modal } from './Modal';
import { API } from '../api-paths';
import { apiJSON, apiSend } from '../api';
import type { Persona } from '../types';

/**
 * Shared persona-library store: the Agent card and the Settings section live
 * in different subtrees, so a module-level cache + subscribers keeps the
 * Agent card's select current after a persona is created/deleted in Settings.
 */
let personasCache: Persona[] = [];
const personaSubscribers = new Set<(p: Persona[]) => void>();

function reloadPersonas(): Promise<Persona[]> {
  return apiJSON<Persona[]>(API.personas.root)
    .then((list) => {
      personasCache = list || [];
      personaSubscribers.forEach((fn) => fn(personasCache));
      return personasCache;
    })
    .catch(() => personasCache);
}

function usePersonas() {
  const [personas, setPersonas] = useState<Persona[]>(personasCache);
  useEffect(() => {
    personaSubscribers.add(setPersonas);
    reloadPersonas(); // refetch on mount — also heals staleness from other tabs
    return () => { personaSubscribers.delete(setPersonas); };
  }, []);
  return { personas, reload: reloadPersonas };
}

/**
 * Header control: the persona bound to the active session, as a dropdown that
 * rebinds it in place. Changing PUTs session/persona - the backend rebinds and
 * broadcasts status; the extension injects the new persona into the session's
 * context on the next call.
 */
export const PersonaMenu: React.FC<{
  persona: { id: string; name: string } | null | undefined;
  onChange?: (persona: { id: string; name: string } | null) => void;
}> = ({ persona, onChange }) => {
  const { personas } = usePersonas();
  const [changing, setChanging] = useState(false);

  const change = useCallback(async (id: string) => {
    if (changing) return;
    setChanging(true);
    try {
      const reply = await apiSend<{ persona?: { id: string; name: string } | null }>(
        API.session.persona, 'PUT', { personaId: id || null },
      );
      onChange?.(reply?.persona ?? (id ? { id, name: personas.find((p) => p.id === id)?.name ?? id } : null));
    } catch { /* the select keeps the old persona; the next status event corrects it */ }
    setChanging(false);
  }, [changing, onChange, personas]);

  return (
    <div className="dropdown">
      <button
        type="button"
        className="btn btn-sm dropdown-toggle"
        data-dropdown-toggle
        aria-expanded="false"
        aria-haspopup="true"
        data-tooltip="Persona of this session"
        disabled={changing}
      >
        <i className="fa-solid fa-user-tie" aria-hidden="true" />
        <span className="truncate">{persona?.name ?? 'No persona'}</span>
      </button>
      <div className="dropdown-menu">
        <span className="dropdown-label">Persona</span>
        <button
          type="button"
          className={`dropdown-item${persona ? '' : ' is-active'}`}
          onClick={() => change('')}
        >
          No persona
        </button>
        {personas.map((p) => (
          <button
            key={p.id}
            type="button"
            className={`dropdown-item${p.id === persona?.id ? ' is-active' : ''}`}
            onClick={() => change(p.id)}
          >
            {p.name}
          </button>
        ))}
      </div>
    </div>
  );
};

/**
 * Settings card section: the persona library — list with descriptions,
 * details (prompt) modal, create (with LLM-assisted prompt generation)
 * and delete.
 */
export const PersonasSettingsSection: React.FC = () => {
  const { personas, reload } = usePersonas();
  const [globalPrompt, setGlobalPrompt] = useState('');
  const [globalDirty, setGlobalDirty] = useState(false);
  const [globalSaving, setGlobalSaving] = useState(false);
  const [globalError, setGlobalError] = useState<string | null>(null);
  const [creating, setCreating] = useState(false);
  const [details, setDetails] = useState<Persona | null>(null);
  const [detailsPrompt, setDetailsPrompt] = useState('');
  const [name, setName] = useState('');
  const [description, setDescription] = useState('');
  const [prompt, setPrompt] = useState('');
  const [error, setError] = useState<string | null>(null);
  const [saving, setSaving] = useState(false);
  const [generating, setGenerating] = useState(false);

  const openCreate = useCallback(() => {
    setName(''); setDescription(''); setPrompt(''); setError(null);
    setCreating(true);
  }, []);

  const openDetails = useCallback((p: Persona) => {
    setDetails(p);
    setDetailsPrompt(p.prompt);
    setError(null);
  }, []);

  const save = useCallback(async () => {
    if (!name.trim() || !prompt.trim()) { setError('Name and prompt are required'); return; }
    setSaving(true);
    setError(null);
    try {
      await apiSend(API.personas.root, 'POST', { name, description, prompt });
      setCreating(false);
      reload();
    } catch (err: any) {
      setError(err.message || 'Failed to save persona');
    } finally {
      setSaving(false);
    }
  }, [name, description, prompt, reload]);

  const remove = useCallback(async (id: string) => {
    if (!window.confirm('Delete this persona?')) return;
    try {
      await apiSend(API.personas.item(id), 'DELETE');
      reload();
    } catch {}
  }, [reload]);

  // Global system prompt: load once, save on demand (applies on the session's
  // next turn — the extension mtime-caches the file, no pi restart needed).
  useEffect(() => {
    apiJSON<{ prompt?: string }>(API.personas.globalPrompt)
      .then((d) => { setGlobalPrompt(d?.prompt || ''); setGlobalDirty(false); })
      .catch(() => {});
  }, []);
  const saveGlobal = useCallback(async () => {
    setGlobalSaving(true);
    setGlobalError(null);
    try {
      await apiSend(API.personas.globalPrompt, 'PUT', { prompt: globalPrompt });
      setGlobalDirty(false);
    } catch (err: any) {
      setGlobalError(err.message || 'Failed to save global prompt');
    } finally {
      setGlobalSaving(false);
    }
  }, [globalPrompt]);

  /** Shared by create + details modals (never open at the same time) */
  const runGenerate = useCallback(async (text: string, onResult: (prompt: string) => void) => {
    setGenerating(true);
    setError(null);
    try {
      const data = await apiSend<{ prompt?: string }>(API.personas.generate, 'POST', { text });
      if (data?.prompt) onResult(data.prompt);
      else setError('Failed to generate prompt');
    } catch (err: any) {
      setError(err.message || 'Failed to generate prompt');
    } finally {
      setGenerating(false);
    }
  }, []);

  const generate = useCallback(() => runGenerate(prompt, setPrompt), [runGenerate, prompt]);

  const regenerateDetails = useCallback(() => runGenerate(detailsPrompt, setDetailsPrompt), [runGenerate, detailsPrompt]);

  const saveDetails = useCallback(async () => {
    if (!details) return;
    if (!detailsPrompt.trim()) { setError('Prompt is required'); return; }
    setSaving(true);
    setError(null);
    try {
      await apiSend(
        details.id ? API.personas.item(details.id) : API.personas.root,
        details.id ? 'PUT' : 'POST',
        { name: details.name, description: details.description, prompt: detailsPrompt },
      );
      setDetails(null);
      reload();
    } catch (err: any) {
      setError(err.message || 'Failed to save persona');
    } finally {
      setSaving(false);
    }
  }, [details, detailsPrompt, reload]);

  return (
    <div className="form-section">
      <div className="form-section-head">
        <h3 className="form-section-title">Personas</h3>
        <button type="button" className="btn btn-primary btn persona-new-btn" onClick={openCreate}>New Persona</button>
      </div>
      <div className="field">
        <label className="field-label">Global system prompt</label>
        <div className="field-hint">Applies to all sessions — concatenated to the end of the active persona's prompt (one injection). Saved to the env the same way as a persona — picked up on each session's next turn.</div>
        <textarea
          className="input global-prompt-input"
          rows={5}
          value={globalPrompt}
          placeholder="Injected into EVERY session's system prompt before the active persona…"
          spellCheck={false}
          onChange={(e) => { setGlobalPrompt(e.target.value); setGlobalDirty(true); }}
        />
        <div className="btn-group btn-group--vertical">
          <button className="btn btn-primary" onClick={saveGlobal} disabled={!globalDirty || globalSaving}>
            {globalSaving ? 'Saving…' : 'Save Global Prompt'}
          </button>
        </div>
        {globalError && <div className="settings-error">{globalError}</div>}
      </div>

      {personas.length === 0 ? (
        <div className="field-hint">No personas yet — create one to give your agent a standing role and select it when creating a session.</div>
      ) : (
        <div className="persona-list">
          {personas.map((p) => (
            <div key={p.id} className="persona-item">
              <div className="persona-item-main">
                <span className="persona-name">{p.name}</span>
                {p.description && <span className="persona-description">{p.description}</span>}
              </div>
              <button className="btn btn-ghost btn persona-item-btn" onClick={() => openDetails(p)}>Details</button>
              <button className="btn btn-danger btn persona-item-btn" onClick={() => remove(p.id)}>Delete</button>
            </div>
          ))}
        </div>
      )}

      {/* Conditionally rendered: Modal always renders its div even when
          closed, and component tests load no global CSS — a mounted-but-closed
          modal would leak its buttons/fields into selectors. */}
      {creating && (
        <Modal open onClose={() => setCreating(false)} className="modal-persona">
        <div className="modal-header">
          <h3>New Persona</h3>
          <button className="modal-close" onClick={() => setCreating(false)}><i className="fa-solid fa-xmark" aria-hidden="true" /></button>
        </div>
        <div className="modal-body">
          {error && <div className="settings-error">{error}</div>}
          <div className="field">
            <label className="field-label">Name</label>
            <input className="input" value={name} maxLength={80} placeholder="e.g. Code Reviewer" onChange={(e) => setName(e.target.value)} />
          </div>
          <div className="field">
            <label className="field-label">Short description</label>
            <input className="input" value={description} maxLength={200} placeholder="Shown in the persona list" onChange={(e) => setDescription(e.target.value)} />
          </div>
          <div className="field">
            <label className="field-label">Prompt</label>
            <textarea
              className="input"
              rows={8}
              value={prompt}
              placeholder="Describe the persona — its role, tone and behavior…"
              spellCheck={false}
              onChange={(e) => setPrompt(e.target.value)}
            />
            {prompt.trim().length > 0 && (
              <div className="persona-generate-row">
                <button className="btn btn-ghost" onClick={generate} disabled={generating}>
                  {generating ? <><i className="fa-solid fa-hourglass-half" aria-hidden="true" /> Generating…</> : <><i className="fa-solid fa-wand-magic-sparkles" aria-hidden="true" /> Generate prompt</>}
                </button>
                <span className="field-hint">Uses the given text and generates a prompt from it with the current session's model.</span>
              </div>
            )}
          </div>
          <div className="btn-group btn-group--vertical">
            <button className="btn btn-primary" onClick={save} disabled={saving}>{saving ? 'Saving…' : 'Create Persona'}</button>
            <button className="btn" onClick={() => setCreating(false)}>Cancel</button>
          </div>
        </div>
      </Modal>
      )}

      {details && (
      <Modal open onClose={() => setDetails(null)} className="modal-persona">
        <div className="modal-header">
          <h3>{details?.name}</h3>
          <button className="modal-close" onClick={() => setDetails(null)}><i className="fa-solid fa-xmark" aria-hidden="true" /></button>
        </div>
        <div className="modal-body">
          {error && <div className="settings-error">{error}</div>}
          {details?.description && <div className="persona-description persona-details-description">{details.description}</div>}
          <textarea
            className="input persona-details-prompt"
            rows={8}
            value={detailsPrompt}
            placeholder="Persona prompt…"
            spellCheck={false}
            onChange={(e) => setDetailsPrompt(e.target.value)}
          />
          {detailsPrompt.trim().length > 0 && (
            <div className="persona-generate-row">
              <button className="btn btn-ghost" onClick={regenerateDetails} disabled={generating}>
                {generating ? <><i className="fa-solid fa-hourglass-half" aria-hidden="true" /> Generating…</> : <><i className="fa-solid fa-wand-magic-sparkles" aria-hidden="true" /> Regenerate prompt</>}
              </button>
              <span className="field-hint">Uses the current text and generates a prompt from it with the current session's model.</span>
            </div>
          )}
          <div className="btn-group btn-group--vertical">
            <button
              className="btn btn-primary"
              onClick={saveDetails}
              disabled={saving || detailsPrompt.trim() === details?.prompt}
            >
              {saving ? 'Saving…' : 'Save Changes'}
            </button>
          </div>
        </div>
      </Modal>
      )}
    </div>
  );
};
