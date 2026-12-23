import React, { useState } from 'react';
import { Modal } from './Modal';
import type { PendingQueueEntry } from '../types';

export type PendingType = 'steer' | 'followUp';

type Row = { id: string; text: string; author?: string | null; type: PendingType };

/**
 * The queued steer/follow-up messages of the running turn, as pi holds them.
 * Each row shows who queued it; cancel/edit is allowed for its author or the
 * session owner (enforced server-side too). Editing is cancel-and-requeue: if
 * pi consumed the message before the save lands, the cancel fails and the edit
 * is dropped (the model already saw the original).
 */
export const PendingMessagesModal: React.FC<{
  steer: (PendingQueueEntry | string)[];
  followUp: (PendingQueueEntry | string)[];
  onClose: () => void;
  onCancel: (id: string, text?: string) => Promise<boolean>;
  onSave: (id: string, text: string, newText: string, type: PendingType) => Promise<boolean>;
  currentUser?: string | null;
  isOwner?: boolean;
}> = ({ steer, followUp, onClose, onCancel, onSave, currentUser, isOwner = true }) => {
  // Drafts keyed by queue entry id; the queue itself is replace-on-event state.
  const [drafts, setDrafts] = useState<Record<string, string>>({});
  const [busy, setBusy] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);

  const norm = (item: PendingQueueEntry | string, type: PendingType): Row =>
    typeof item === 'string'
      ? { id: item, text: item, author: null, type }
      : { id: item.id, text: item.text, author: item.author, type };
  const rows: Row[] = [
    ...(steer ?? []).map((item) => norm(item, 'steer')),
    ...(followUp ?? []).map((item) => norm(item, 'followUp')),
  ];

  const draft = (row: Row) => drafts[row.id] ?? row.text;
  const canModify = (row: Row) => !currentUser || isOwner || (!!row.author && row.author === currentUser);

  const run = async (id: string, fn: () => Promise<boolean>) => {
    setBusy(id);
    setError(null);
    try {
      if (!(await fn())) setError('That message was already processed — the change was ignored.');
      else setDrafts((prev) => { const next = { ...prev }; delete next[id]; return next; });
    } catch {
      setError('The message was already processed — the change was ignored.');
    } finally {
      setBusy(null);
    }
  };

  return (
    <Modal open onClose={onClose} className="modal-pending-messages">
      <div className="modal-header">
        <h3>Queued messages</h3>
        <button className="modal-close" type="button" onClick={onClose}><i className="fa-solid fa-xmark" aria-hidden="true" /></button>
      </div>
      <div className="modal-body">
        {error && <div className="alert danger">{error}</div>}
        {rows.length === 0 && <div className="alert info">Nothing is queued for this turn.</div>}
        {rows.map((row) => {
          const allowed = canModify(row);
          return (
            <div className="pending-message" key={row.id}>
              <div className="pending-message-head">
                <span className={`badge ${row.type === 'steer' ? 'info' : 'warning'}`}>
                  {row.type === 'steer' ? 'Steer' : 'Follow-up'}
                </span>
                <span className="pending-message-author">{row.author || 'user'}</span>
                {allowed ? (
                  <div className="pending-message-actions">
                    <button
                      className="btn"
                      type="button"
                      disabled={busy !== null || draft(row).trim() === row.text.trim() || !draft(row).trim()}
                      onClick={() => run(row.id, () => onSave(row.id, row.text, draft(row).trim(), row.type))}
                    >
                      Save
                    </button>
                    <button
                      className="btn btn-danger"
                      type="button"
                      disabled={busy !== null}
                      onClick={() => run(row.id, () => onCancel(row.id, row.text))}
                    >
                      Cancel
                    </button>
                  </div>
                ) : (
                  <span className="pending-message-readonly">read-only</span>
                )}
              </div>
              {allowed ? (
                <textarea
                  className="pending-message-text"
                  value={draft(row)}
                  rows={3}
                  onChange={(e) => setDrafts((prev) => ({ ...prev, [row.id]: e.target.value }))}
                />
              ) : (
                <div className="pending-message-text pending-message-text--readonly">{row.text}</div>
              )}
            </div>
          );
        })}
      </div>
    </Modal>
  );
};
