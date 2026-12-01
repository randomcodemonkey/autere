// Self-check: issues are per user, upsert by identifier (identical reports are
// no-ops), acknowledgement re-arms on the next change, ordering is
// last-updated-first, and input is validated before it reaches storage.
// Run: npx tsx src/backend/issues.check.ts
import assert from 'node:assert';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const dir = mkdtempSync(join(tmpdir(), 'autere-issues-check-'));
process.env.AUTERE_DIR = join(dir, 'state');

const { listIssues, upsertIssue, acknowledgeIssue, deleteIssue, validateIssueInput } = await import('./issues.js');

assert.equal(validateIssueInput({ id: 'thing', severity: 'error', content: 'x' }), null);
assert.ok(validateIssueInput({ id: '', content: 'x' }), 'empty id must be rejected');
assert.ok(validateIssueInput({ id: 'a b', content: 'x' }), 'path-unsafe id must be rejected');
assert.ok(validateIssueInput({ id: 'thing', severity: 'fatal', content: 'x' }), 'unknown severity must be rejected');
assert.ok(validateIssueInput({ id: 'thing' }), 'missing content must be rejected');

// Create, then update the same identifier in place.
const first = upsertIssue('alice', { id: 'thing', severity: 'error', content: 'thing failed' });
assert.equal(first.created, true);
assert.equal(first.changed, true);
assert.equal(first.issue.severity, 'error');

const second = upsertIssue('alice', { id: 'thing', severity: 'warning', content: 'thing recovered?' });
assert.equal(second.created, false);
assert.equal(second.changed, true);
assert.equal(listIssues('alice').length, 1, 'upsert must not duplicate the identifier');
assert.equal(listIssues('alice')[0].severity, 'warning');
assert.equal(listIssues('alice')[0].createdAt, first.issue.createdAt, 'createdAt survives an update');
assert.ok(listIssues('alice')[0].updatedAt >= first.issue.updatedAt);

// An identical report is a no-op: no timestamp bump, no re-arm.
acknowledgeIssue('alice', 'thing', true);
const same = upsertIssue('alice', { id: 'thing', severity: 'warning', content: 'thing recovered?' });
assert.equal(same.changed, false);
assert.equal(listIssues('alice')[0].acknowledged, true, 'unchanged report must keep the acknowledgement');
assert.equal(listIssues('alice')[0].updatedAt, second.issue.updatedAt);

// A real change re-arms the acknowledgement.
const changed = upsertIssue('alice', { id: 'thing', severity: 'critical', content: 'still failing' });
assert.equal(changed.changed, true);
assert.equal(listIssues('alice')[0].acknowledged, false);

// Ordering: most recently updated first.
upsertIssue('alice', { id: 'other', content: 'other issue' });
assert.deepEqual(listIssues('alice').map((i) => i.id), ['other', 'thing']);

// Per-user isolation + delete.
assert.deepEqual(listIssues('bob'), []);
assert.equal(acknowledgeIssue('alice', 'nope', true), null);
assert.equal(deleteIssue('alice', 'thing'), true);
assert.equal(deleteIssue('alice', 'thing'), false);
assert.deepEqual(listIssues('alice').map((i) => i.id), ['other']);

console.log('issues.check: OK');
