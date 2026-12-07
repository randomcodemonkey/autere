/** A model change must announce itself in chat, and the deferred one must
 *  still be announced as applied once the turn settles. Run: npx tsx src/backend/model-change.check.ts */
import assert from 'node:assert';
import { UserSession } from './user-session.js';

const notices = (s: any) => s.history().filter((e: any) => e.role === 'system').map((e: any) => e.text);

// Immediate change: the chat says what the model is now.
{
  const s: any = new UserSession('admin', null, {}, 60_000, { autoName: false, restartable: false });
  s.setHistory([]);
  s.state.sessionState.sessionId = 'check-session';
  s.state.availableModels = [{ provider: 'p', id: 'm2', name: 'Mike' }];
  s.rpc.setModel = async () => ({ provider: 'p', id: 'm2', name: 'Mike' });
  const immediate = await s.setSessionModel('p', 'm2');
  assert.equal(immediate, true);
  assert.deepEqual(s.state.sessionState.model, { provider: 'p', id: 'm2', name: 'Mike' });
  assert.deepEqual(notices(s), ['Model changed to Mike.']);
}

// Mid-turn: deferred now, announced as applied when the turn settles.
{
  const s: any = new UserSession('admin', null, {}, 60_000, { autoName: false, restartable: false });
  s.setHistory([]);
  s.state.sessionState.sessionId = 'check-session';
  s.state.sessionState.isStreaming = true;
  s.state.availableModels = [{ provider: 'p', id: 'm2', name: 'Mike' }];
  s.rpc.setModel = async () => ({ provider: 'p', id: 'm2', name: 'Mike' });
  const immediate = await s.setSessionModel('p', 'm2');
  assert.equal(immediate, false);
  assert.equal(s.state.sessionState.model, undefined);
  assert.deepEqual(notices(s), ['Model change to Mike deferred until the current turn finishes.']);

  s.state.sessionState.isStreaming = false;
  await s.applyPendingModel();
  assert.deepEqual(s.state.sessionState.model, { provider: 'p', id: 'm2', name: 'Mike' });
  assert.deepEqual(notices(s), [
    'Model change to Mike deferred until the current turn finishes.',
    'Model changed to Mike.',
  ]);
}

// A change that did not take (pi kept the old model) says nothing.
{
  const s: any = new UserSession('admin', null, {}, 60_000, { autoName: false, restartable: false });
  s.setHistory([]);
  s.state.sessionState.sessionId = 'check-session';
  s.state.sessionState.model = { provider: 'p', id: 'm1', name: 'Alpha' };
  s.rpc.setModel = async () => null;
  await s.setSessionModel('p', 'm2');
  assert.deepEqual(notices(s), []);
}

console.log('model-change.check: ok');
