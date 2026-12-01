/**
 * Agent-created issues — a per-user board of named, severity-tagged notes.
 *
 * Agents upsert by identifier, so a monitoring task reports into the same
 * issue on every run instead of piling up duplicates. Users read them in the
 * Issues view, acknowledge them (drops out of the badge count until the issue
 * changes again) or delete them.
 *
 * Storage: <autere dir>/users/<user>/issues.json — Issue[]
 */

import { readFileSync } from 'fs';
import { join } from 'path';
import { USER_SETTINGS_DIR } from './constants.js';
import { sanitizeUserName } from '../shared/format.js';
import { writePrivateFile } from './private-file.js';

export const ISSUE_SEVERITIES = ['info', 'warning', 'error', 'critical'] as const;
export type IssueSeverity = typeof ISSUE_SEVERITIES[number];

export interface Issue {
  /** Stable identifier the creating agent upserts on */
  id: string;
  severity: IssueSeverity;
  /** Markdown body */
  content: string;
  createdAt: number;
  updatedAt: number;
  /** Cleared by the user; a later change to the issue re-arms it */
  acknowledged: boolean;
}

/** Path-safe so the id travels in a URL unchanged (API.issues.item). */
const ID_PATTERN = /^[A-Za-z0-9._-]{1,100}$/;
/** Per-user cap — oldest-updated issues are dropped beyond it. */
const MAX_ISSUES = 200;

function issuesFile(user: string): string {
  return join(USER_SETTINGS_DIR, sanitizeUserName(user), 'issues.json');
}

function isIssue(value: any): value is Issue {
  return !!value && typeof value === 'object'
    && typeof value.id === 'string'
    && (ISSUE_SEVERITIES as readonly string[]).includes(value.severity)
    && typeof value.content === 'string'
    && typeof value.createdAt === 'number'
    && typeof value.updatedAt === 'number'
    && typeof value.acknowledged === 'boolean';
}

/** Issues, most recently updated first. Unreadable/corrupt storage → []. */
export function listIssues(user: string): Issue[] {
  try {
    const raw = JSON.parse(readFileSync(issuesFile(user), 'utf-8'));
    if (!Array.isArray(raw)) return [];
    return raw.filter(isIssue).sort((a, b) => b.updatedAt - a.updatedAt || a.id.localeCompare(b.id));
  } catch {
    return [];
  }
}

function save(user: string, issues: Issue[]): void {
  writePrivateFile(issuesFile(user), JSON.stringify(issues, null, 2));
}

/** Validation for an upsert body — an error message, or null when valid. */
export function validateIssueInput(input: any): string | null {
  if (!input || typeof input !== 'object') return 'body must be an object';
  const id = typeof input.id === 'string' ? input.id.trim() : '';
  if (!id) return 'id is required';
  if (!ID_PATTERN.test(id)) return 'id must be 1-100 characters of letters, digits, ".", "_" or "-"';
  if (input.severity !== undefined && !(ISSUE_SEVERITIES as readonly unknown[]).includes(input.severity)) {
    return `severity must be one of ${ISSUE_SEVERITIES.join(', ')}`;
  }
  if (typeof input.content !== 'string') return 'content is required (a markdown string)';
  return null;
}

/**
 * Create the issue, or replace content/severity of the existing one and bump
 * its timestamp. An identical report is a no-op (no timestamp bump, no
 * notification): a monitor that re-checks the same broken thing every few
 * minutes must not churn the badge or the user's inbox.
 */
export function upsertIssue(
  user: string,
  input: { id: string; severity?: IssueSeverity; content: string },
): { issue: Issue; created: boolean; changed: boolean } {
  const id = input.id.trim();
  const severity = input.severity ?? 'info';
  const now = Date.now();
  const issues = listIssues(user);
  const existing = issues.find((i) => i.id === id);

  if (existing) {
    const changed = existing.content !== input.content || existing.severity !== severity;
    if (changed) {
      existing.content = input.content;
      existing.severity = severity;
      existing.updatedAt = now;
      existing.acknowledged = false;
      save(user, issues);
    }
    return { issue: existing, created: false, changed };
  }

  const issue: Issue = { id, severity, content: input.content, createdAt: now, updatedAt: now, acknowledged: false };
  const next = [issue, ...issues];
  if (next.length > MAX_ISSUES) next.length = MAX_ISSUES;
  save(user, next);
  return { issue, created: true, changed: true };
}

/** Acknowledge (or re-open) an issue; null when there is no such issue. */
export function acknowledgeIssue(user: string, id: string, acknowledged: boolean): Issue | null {
  const issues = listIssues(user);
  const issue = issues.find((i) => i.id === id);
  if (!issue) return null;
  if (issue.acknowledged !== acknowledged) {
    issue.acknowledged = acknowledged;
    save(user, issues);
  }
  return issue;
}

export function deleteIssue(user: string, id: string): boolean {
  const issues = listIssues(user);
  const next = issues.filter((i) => i.id !== id);
  if (next.length === issues.length) return false;
  save(user, next);
  return true;
}
