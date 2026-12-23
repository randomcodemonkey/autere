/** A wedged pi (blocked inside a provider call, e.g. a hung summarization
 *  request during compaction) answers no RPC command — not even abort — until
 *  the call returns, which can take minutes. The abort must then cold-stop the
 *  process instead of leaving an "active but cannot be aborted" session.
 *  Run: npx tsx src/backend/abort-stuck.check.ts */
import assert from 'node:assert';
import { UserSession } from './user-session.js';

const newSession = (): any => new UserSession('admin', null, {}, 60_000, { autoName: false, restartable: false });

// --- pi never answers abort -------------------------------------------------
{
  const s = newSession();
  s.rpc.clearQueue = async () => ({ steering: [], followUp: [] });
  s.rpc.abort = () => new Promise<void>(() => {}); // wedged: never settles
  let stopped = 0;
  s.stop = async () => { stopped++; };
  s.state.sessionState.isStreaming = true;

  const forced = await s.abortAndRequeue(50);
  assert.equal(forced, true, 'a hung abort must fall back to a forced stop');
  assert.equal(stopped, 1, 'the wedged pi process was not stopped');
  assert.equal(s.state.sessionState.isStreaming, false, 'status must leave "streaming"');
  assert.equal(s.state.sessionState.compacting, false, 'status must leave "compacting"');
  assert.ok(s.history().some((e: any) => /did not answer the abort/.test(e.text || '')),
    'the forced stop needs a notice explaining it');
}

// --- pi answers abort -------------------------------------------------------
{
  const s = newSession();
  s.rpc.clearQueue = async () => ({ steering: ['queued text'], followUp: [] });
  s.rpc.abort = async () => {};
  let stopped = 0;
  s.stop = async () => { stopped++; };
  s.state.sessionState.isStreaming = true;

  s.trackQueuedMessage({ id: 'q1', text: 'queued text', author: 'admin', type: 'steer', images: [{ type: 'image', data: 'QUJD', mimeType: 'image/png' }] });
  const forced = await s.abortAndRequeue(5000);
  assert.equal(forced, false, 'a responsive pi must not be killed');
  assert.equal(stopped, 0);
  assert.deepEqual(s.outbox, [{
    text: 'queued text',
    images: [{ type: 'image', data: 'QUJD', mimeType: 'image/png' }],
    id: 'q1',
    author: 'admin',
  }], 'salvaged queue text, images and author must be parked for delivery');
}

console.log('abort-stuck.check: OK');
