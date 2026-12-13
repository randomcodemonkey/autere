import React, { useState } from 'react';
import { Modal } from './Modal';
import type { ModelFields } from '../../shared/settings';

export interface ModelFormResult {
  provider: string;
  id: string;
  /** true = custom model definition, false = override of a model pi knows */
  isCustom: boolean;
  fields: ModelFields;
}

interface ModelDefModalProps {
  /** Set when editing — provider and id are fixed. */
  identity?: { provider: string; id: string; isCustom: boolean };
  /** The custom definition (custom model) or the stored override. */
  values: ModelFields;
  /** pi's own values, shown as placeholders where `values` is empty. */
  defaults?: ModelFields;
  /** Selectable providers when adding: the enabled ones (AUTERE_PROVIDER). */
  providers: string[];
  onSubmit(result: ModelFormResult): void;
  onClose(): void;
}

const text = (value?: number): string => (value === undefined ? '' : String(value));

/**
 * Add a custom model, or edit one — a custom definition or an override of a
 * model pi reports. An empty field means "pi's own value" (shown as the
 * placeholder), so clearing a field resets that property to the default.
 */
export const ModelDefModal: React.FC<ModelDefModalProps> = ({ identity, values, defaults = {}, providers, onSubmit, onClose }) => {
  const [provider, setProvider] = useState(identity?.provider ?? providers[0] ?? '');
  const [id, setId] = useState(identity?.id ?? '');
  const [name, setName] = useState(values.name ?? '');
  const [contextWindow, setContextWindow] = useState(text(values.contextWindow));
  const [maxTokens, setMaxTokens] = useState(text(values.maxTokens));
  const [costInput, setCostInput] = useState(text(values.costInput));
  const [costOutput, setCostOutput] = useState(text(values.costOutput));
  const [reasoning, setReasoning] = useState(values.reasoning === undefined ? '' : values.reasoning ? 'on' : 'off');
  const [error, setError] = useState<string | null>(null);

  const submit = () => {
    if (!identity && !provider) { setError('Pick a provider'); return; }
    if (!id.trim()) { setError('Model id is required'); return; }
    if (/\s/.test(id.trim())) { setError('Model id must not contain spaces'); return; }
    const fields: ModelFields = {};
    if (name.trim()) fields.name = name.trim();
    const positive = (raw: string, label: string): number | undefined => {
      if (!raw.trim()) return undefined;
      const value = Number(raw);
      if (!Number.isFinite(value) || value <= 0) throw new Error(`${label} must be a positive number`);
      return Math.floor(value);
    };
    const cost = (raw: string, label: string): number | undefined => {
      if (!raw.trim()) return undefined;
      const value = Number(raw);
      if (!Number.isFinite(value) || value < 0) throw new Error(`${label} must be a number`);
      return value;
    };
    try {
      const ctx = positive(contextWindow, 'Context window');
      const max = positive(maxTokens, 'Max output tokens');
      const cin = cost(costInput, 'Input cost');
      const cout = cost(costOutput, 'Output cost');
      if (ctx !== undefined) fields.contextWindow = ctx;
      if (max !== undefined) fields.maxTokens = max;
      if (cin !== undefined) fields.costInput = cin;
      if (cout !== undefined) fields.costOutput = cout;
    } catch (err: any) {
      setError(err.message);
      return;
    }
    if (reasoning) fields.reasoning = reasoning === 'on';
    onSubmit({
      provider: identity?.provider ?? provider,
      id: id.trim(),
      isCustom: identity?.isCustom ?? true,
      fields,
    });
  };

  return (
    <Modal open onClose={onClose} className="modal-model-def">
      <div className="modal-header">
        <h3>{identity ? 'Edit model' : 'Add model'}</h3>
        <button className="modal-close" type="button" onClick={onClose}><i className="fa-solid fa-xmark" aria-hidden="true" /></button>
      </div>
      <div className="modal-body">
        {error && <div className="settings-error">{error}</div>}
        {identity ? (
          <div className="field">
            <label className="field-label">Model</label>
            <div className="field-hint"><code>{identity.provider}/{identity.id}</code></div>
            <div className="field-hint">
              {identity.isCustom
                ? 'Custom model — these values define it.'
                : 'Values left empty keep what pi reports for this model.'}
            </div>
          </div>
        ) : (
          <>
            <div className="field">
              <label className="field-label">Provider</label>
              <select className="select" value={provider} onChange={(e) => setProvider(e.target.value)}>
                {providers.map((p) => <option key={p} value={p}>{p}</option>)}
              </select>
              <div className="field-hint">Only providers this deployment exposes.</div>
            </div>
            <div className="field">
              <label className="field-label">Model id</label>
              <input className="input" type="text" value={id} spellCheck={false} autoFocus
                placeholder="gpt-6.3-astra" onChange={(e) => setId(e.target.value)}
                onKeyDown={(e) => { if (e.key === 'Enter') { e.preventDefault(); submit(); } }} />
              <div className="field-hint">The id sent to the provider, e.g. <code>gpt-6.3-astra</code>.</div>
            </div>
          </>
        )}
        <div className="field">
          <label className="field-label">Name</label>
          <input className="input" type="text" value={name} placeholder={identity?.id ?? (id.trim() || 'the model id')}
            onChange={(e) => setName(e.target.value)} />
        </div>
        <div className="field">
          <label className="field-label">Context window (tokens)</label>
          <input className="input" type="number" min={1} value={contextWindow}
            placeholder={defaults.contextWindow ? String(defaults.contextWindow) : '128000'}
            onChange={(e) => setContextWindow(e.target.value)} />
        </div>
        <div className="field">
          <label className="field-label">Max output tokens</label>
          <input className="input" type="number" min={1} value={maxTokens}
            placeholder={defaults.maxTokens ? String(defaults.maxTokens) : '16384'}
            onChange={(e) => setMaxTokens(e.target.value)} />
        </div>
        <div className="field">
          <label className="field-label">Thinking support</label>
          <select className="select" value={reasoning} onChange={(e) => setReasoning(e.target.value)}>
            <option value="">pi default{defaults.reasoning === undefined ? '' : defaults.reasoning ? ' (yes)' : ' (no)'}</option>
            <option value="on">yes</option>
            <option value="off">no</option>
          </select>
        </div>
        <div className="field">
          <label className="field-label">Cost per Mtok (input / output)</label>
          <div className="model-def-cost-row">
            <input className="input" type="number" min={0} step="0.01" value={costInput}
              placeholder={defaults.costInput === undefined ? '0' : String(defaults.costInput)}
              onChange={(e) => setCostInput(e.target.value)} />
            <input className="input" type="number" min={0} step="0.01" value={costOutput}
              placeholder={defaults.costOutput === undefined ? '0' : String(defaults.costOutput)}
              onChange={(e) => setCostOutput(e.target.value)} />
          </div>
          <div className="field-hint">Used for the session cost display; empty = 0.</div>
        </div>
        <div className="btn-group btn-group--vertical">
          <button className="btn btn-primary" type="button" onClick={submit}>
            {identity ? 'Apply' : 'Add model'}
          </button>
          <button className="btn" type="button" onClick={onClose}>Cancel</button>
        </div>
      </div>
    </Modal>
  );
};
