import React, { useCallback, useEffect, useState } from 'react';
import { Modal } from './Modal';
import { API } from '../api-paths';
import type { ExtensionInfo } from '../types';
import type { ExtensionSection } from '../types';
import { formatTimestamp } from './ChatMessage';
import { apiJSON } from '../api';

/** Clock time today, date + time otherwise — for last-active stamps. */
const formatLastActive = (ts?: number): string => {
  if (!ts) return '-';
  const d = new Date(ts);
  const time = d.toLocaleTimeString(undefined, { hour: '2-digit', minute: '2-digit' });
  return new Date().toDateString() === d.toDateString()
    ? time
    : `${d.toLocaleDateString(undefined, { month: 'short', day: 'numeric' })} ${time}`;
};

interface ExtensionsCardProps {
  extensions: ExtensionInfo[];
}

export const ExtensionsCard: React.FC<ExtensionsCardProps> = ({ extensions }) => {
  const [modalIdx, setModalIdx] = useState<number | null>(null);

  // The shared state copy carries only zero placeholders for per-user
  // extensions (enrich is user-agnostic by design) — /api/extensions is the
  // per-request injection point for the real stats.
  const [patched, setPatched] = useState<ExtensionInfo[] | null>(null);
  const fetchPatched = useCallback(() => {
    apiJSON<ExtensionInfo[]>(API.extensions.root)
      .then((list) => { if (Array.isArray(list)) setPatched(list); })
      .catch(() => { /* fall back to the state copy */ });
  }, []);
  // The backend pushes the extension list when it changes, and re-enriches
  // handler stats on a short TTL — refetching on open is enough, no poll.
  useEffect(() => {
    fetchPatched();
  }, [extensions, fetchPatched, modalIdx]);
  const list = patched ?? extensions;

  // Extensions with a known runtime status — surfaced as counts in the
  // card title (matching the Tools card's badge style).
  const availableCount = list.filter((e) => e.status === 'ok').length;
  const errorCount = list.filter((e) => e.status === 'error').length;

  const openModal = (idx: number) => {
    const ext = list[idx];
    const hasContent = (ext.hasConfig && Object.keys(ext.details || {}).length > 0)
      || (ext.sections && ext.sections.length > 0);
    if (hasContent) {
      setModalIdx(idx);
    }
  };

  const closeModal = () => setModalIdx(null);

  const modalExt = modalIdx !== null ? list[modalIdx] : null;

  // Filter out internal/sensitive fields from the detail display
  const isDisplayableDetail = (key: string): boolean => {
    const hiddenKeys = ['apiKey', 'connectionError'];
    return !hiddenKeys.includes(key);
  };

  const formatValue = (key: string, val: any): string => {
    if (typeof val === 'boolean') return val ? 'Yes' : 'No';
    if (typeof val === 'object') return JSON.stringify(val, null, 2);
    return String(val);
  };

  return (
    <>
      <div className="card">
        <div className="card-header">
          <div className="card-title">
            Extensions
            {availableCount > 0 && (
              <span className="badge success" title={`${availableCount} available`}>{availableCount}</span>
            )}
            {errorCount > 0 && (
              <span className="badge danger" title={`${errorCount} in error`}>{errorCount}</span>
            )}
          </div>
        </div>
        <div className="card-body">
          {(!list || list.length === 0) ? (
            <div className="empty">No extensions loaded</div>
          ) : (
            <div className="list">
              {list.map((ext, i) => {
                const hasDetails = (ext.hasConfig && Object.keys(ext.details || {}).length > 0)
                  || (ext.sections && ext.sections.length > 0);
                // Backend decides status (ok/error/neutral) and text — we
                // only map the machine state to presentation classes.
                const dotClass = ext.status === 'ok' ? 'dot-green'
                  : ext.status === 'error' ? 'dot-red'
                  : 'dot-gray';
                const statusClass = ext.status === 'ok' ? 'success'
                  : ext.status === 'error' ? 'danger'
                  : '';
                const statusText = ext.statusText || ext.status;
                const row = (
                  <>
                    <span className={`connection-dot ${dotClass}`} />
                    <span className="list-item-title grow">{ext.displayName || ext.name}</span>
                    <span className="list-item-actions">
                      <span className={`badge ${statusClass}`}>{statusText}</span>
                      {hasDetails && <i className="fa-solid fa-chevron-right faint" aria-hidden="true" />}
                    </span>
                  </>
                );
                // Only a row with something to show is a control.
                return hasDetails ? (
                  <button key={ext.name} type="button" className="list-item" onClick={() => openModal(i)}>
                    {row}
                  </button>
                ) : (
                  <div key={ext.name} className="list-item">{row}</div>
                );
              })}
            </div>
          )}
        </div>
      </div>

      {/* Extension Detail Modal */}
      <Modal open={!!modalExt} onClose={closeModal}>
        <div className="modal-header">
          <h3>{modalExt?.displayName || modalExt?.name || ''}</h3>
          <button className="modal-close" onClick={closeModal}><i className="fa-solid fa-xmark" aria-hidden="true" /></button>
        </div>
        <div className="modal-body">
          {modalExt && Object.entries(modalExt.details || {})
            .filter(([key]) => isDisplayableDetail(key))
            .map(([key, val]) => (
              <div key={key} className="detail-row">
                <span className="detail-key">{key}</span>
                <span className="detail-val">{formatValue(key, val)}</span>
              </div>
            ))
          }
          {modalExt && modalExt.sections && modalExt.sections.map((section: ExtensionSection, si: number) => (
            <div key={si} className="form-section">
              <div className="form-section-title">{section.header}</div>
              {section.items.length === 0 ? (
                <div className="empty">No data</div>
              ) : (
                <div className="list">
                  {section.items.map((item: Record<string, any>, ii: number) => (
                    <div key={ii} className="list-item list-item--stack">
                      {Object.entries(item).map(([k, v]) => (
                        <div key={k} className="detail-row">
                          <span className="detail-key">{k}</span>
                          <span className="detail-val">
                            {k === 'Last active' && typeof v === 'number' ? formatLastActive(v)
                              : k === 'Time' && typeof v === 'number' ? formatTimestamp(v)
                              : String(v ?? '-')}
                          </span>
                        </div>
                      ))}
                    </div>
                  ))}
                </div>
              )}
            </div>
          ))}
          {modalExt && modalExt.status === 'error' && modalExt.details?.connectionError && (
            <div className="alert danger">
              <span className="alert-title">Error</span>
              <div className="alert-body">{modalExt.details.connectionError}</div>
            </div>
          )}
        </div>
      </Modal>
    </>
  );
};