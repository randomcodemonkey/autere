/** Per-session sidecars: author attribution FIFO matching + human chat log. */
import assert from 'node:assert';
import { existsSync, mkdtempSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';

const root = mkdtempSync(join(tmpdir(), 'autere-room-'));
process.env.AUTERE_DIR = join(root, 'autere');
process.env.AUTERE_PI_ENVS_DIR = join(root, 'pi-envs');

const {
  recordUserAuthor, removeUserAuthor, annotateRawUserMessages, authorForText,
  appendRoomMessage, readRoomLog, forgetSessionRoom,
} = await import('./session-room.js');
const { buildStreamHistoryFromMessages } = await import('./stream-history.js');

const OWNER = 'alice';
const SID = 'sess-1';

// ── author sidecar, FIFO by normalized text ──
recordUserAuthor(OWNER, SID, { id: 'm1', author: 'alice', text: 'hello', ts: 1 });
recordUserAuthor(OWNER, SID, { id: 'm2', author: 'bob', text: 'same', ts: 2 });
recordUserAuthor(OWNER, SID, { id: 'm3', author: 'carol', text: 'same', ts: 3 });
const raw = [
  { message: { role: 'user', content: [{ type: 'text', text: 'hello\n\n[Attached file saved to:\n/tmp/x]' }] } },
  { message: { role: 'assistant', content: [{ type: 'text', text: 'ok' }] } },
  { message: { role: 'user', content: [{ type: 'text', text: 'same' }] } },
  { message: { role: 'user', content: [{ type: 'text', text: 'same' }] } },
  { message: { role: 'user', content: 'legacy unmatched' } },
];
const annotated = annotateRawUserMessages(OWNER, SID, raw);
const history = buildStreamHistoryFromMessages(annotated);
const users = history.filter((e: any) => e.role === 'user');
assert.deepEqual(users.map((e: any) => e.author), ['alice', 'bob', 'carol', undefined]);
assert.equal(users[3].text, 'legacy unmatched');
assert.equal(authorForText(OWNER, SID, 'hello'), 'alice');

// Removing a cancelled record prevents it from attributing later text.
removeUserAuthor(OWNER, SID, 'm2');
const afterCancel = annotateRawUserMessages(OWNER, SID, [
  { message: { role: 'user', content: [{ type: 'text', text: 'same' }] } },
  { message: { role: 'user', content: [{ type: 'text', text: 'same' }] } },
]);
assert.deepEqual(afterCancel.map((r: any) => r.message.__autereAuthor), ['carol', undefined]);

// Other owners/sessions do not share attribution state.
recordUserAuthor('bob', SID, { id: 'b1', author: 'bob', text: 'hello', ts: 9 });
const bobAnnotated = annotateRawUserMessages('bob', SID, [
  { message: { role: 'user', content: [{ type: 'text', text: 'hello' }] } },
]);
assert.equal(bobAnnotated[0].message.__autereAuthor, 'bob');

// ── human chat room log ──
const c1 = appendRoomMessage(OWNER, SID, 'bob', '  hi everyone  ');
assert.ok(c1 && c1.id.startsWith('chat-'));
assert.equal(c1?.author, 'bob');
assert.equal(c1?.text, 'hi everyone');
assert.equal(appendRoomMessage(OWNER, SID, 'bob', '   '), null, 'empty rejected');
assert.equal(appendRoomMessage(OWNER, SID, 'bob', 'x'.repeat(8001)), null, 'oversize rejected');
const c2 = appendRoomMessage(OWNER, SID, 'carol', 'hi bob');
const log = readRoomLog(OWNER, SID);
assert.deepEqual(log.map((m) => [m.author, m.text]), [['bob', 'hi everyone'], ['carol', 'hi bob']]);
assert.notEqual(c2?.id, c1?.id);
assert.deepEqual(readRoomLog(OWNER, SID, 1).map((m) => m.text), ['hi bob'], 'limit returns tail');

// Room log is separate from pi's session file / history rendering.
assert.equal(buildStreamHistoryFromMessages(raw).some((e: any) => e.text === 'hi everyone'), false);
assert.equal(readRoomLog('bob', SID).length, 0, 'owner scoping');

// Cleanup removes sidecars.
forgetSessionRoom(OWNER, SID);
assert.deepEqual(readRoomLog(OWNER, SID), []);
assert.deepEqual(annotateRawUserMessages(OWNER, SID, raw).filter((r: any) => r.message?.__autereAuthor).map((r: any) => r.message.__autereAuthor), []);
assert.ok(existsSync(join(process.env.AUTERE_PI_ENVS_DIR!, 'alice')));

rmSync(root, { recursive: true, force: true });
console.log('session-room.check: OK');
