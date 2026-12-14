import React, { useState } from 'react';
import { API } from '../api-paths';
import { apiSend } from '../api';
import type { Issue } from '../types';
import { DataTable, TD } from './DataTable';
import { formatTimestamp, renderMd } from './ChatMessage';

interface IssuesPageProps {
  /** Issues of the current user, most recently updated first (AppPage owns the fetch) */
  issues: Issue[];
  loadError: string | null;
  /** Re-read the list after a user action */
  onRefresh: () => Promise<void>;
  /** Open the new-session form prefilled from this issue */
  onCreateSession?: (issue: Issue) => void;
}

/**
 * Issues view: notes agents create/update through autere tooling (a
 * monitoring task reports the same identifier over and over). Newest first;
 * unacknowledged issues drive the header badge and disappear from it once
 * acknowledged, until the issue changes again.
 */
export const IssuesPage: React.FC<IssuesPageProps> = ({ issues, loadError, onRefresh, onCreateSession }) => {
  const [error, setError] = useState<string | null>(null);

  const acknowledge = async (id: string) => {
    setError(null);
    try {
      await apiSend(API.issues.item(id), 'PUT', { acknowledged: true });
      await onRefresh();
    } catch (err: any) {
      setError(`Failed to acknowledge "${id}": ${err.message}`);
    }
  };

  const remove = async (id: string) => {
    if (!window.confirm(`Delete issue "${id}"?`)) return;
    setError(null);
    try {
      await apiSend(API.issues.item(id), 'DELETE');
      await onRefresh();
    } catch (err: any) {
      setError(`Failed to delete "${id}": ${err.message}`);
    }
  };

  return (
    <div className="card issues-card">
      <div className="card-header">
        <span className="card-title">Issues</span>
      </div>
      {(loadError || error) && <div className="alert danger">{loadError || error}</div>}
      {issues.length === 0 ? (
        !loadError && <div className="empty issues-empty"><p>No issues.</p> Agents create them with the autere_issue tool.</div>
      ) : (
        <DataTable columns={[
          { key: 'id', label: 'Issue' },
          { key: 'severity', label: 'Severity' },
          { key: 'created', label: 'Created' },
          { key: 'updated', label: 'Updated' },
          { key: 'content', label: 'Content' },
          { key: 'actions', label: 'Actions', className: 'data-table-actions' },
        ]}>
          {issues.map((issue) => (
            <tr key={issue.id} className={issue.acknowledged ? 'issue-acknowledged' : 'issue-unacknowledged'}>
              <TD label="Issue" className="issue-id">
                {issue.id}
                {!issue.acknowledged && <span className="issue-new">new</span>}
              </TD>
              <TD label="Severity"><span className={`issue-severity issue-severity-${issue.severity}`}>{issue.severity}</span></TD>
              <TD label="Created" className="issue-time">{formatTimestamp(issue.createdAt)}</TD>
              <TD label="Updated" className="issue-time">{formatTimestamp(issue.updatedAt)}</TD>
              <TD label="Content" className="issue-content">
                <span className="stream-text md-rendered" dangerouslySetInnerHTML={{ __html: renderMd(issue.content) }} />
              </TD>
              <TD label="Actions" className="data-table-actions">
                <div className="issue-actions">
                  {onCreateSession && (
                    <button className="btn btn-primary issue-create-session" type="button" onClick={() => onCreateSession(issue)}>Create session</button>
                  )}
                  {!issue.acknowledged && (
                    <button className="btn btn" type="button" onClick={() => acknowledge(issue.id)}>Acknowledge</button>
                  )}
                  <button className="btn issue-delete" type="button" onClick={() => remove(issue.id)}>Delete</button>
                </div>
              </TD>
            </tr>
          ))}
        </DataTable>
      )}
    </div>
  );
};
