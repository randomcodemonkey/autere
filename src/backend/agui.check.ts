// Self-check for the AG-UI adapter's pure translation logic.
// Run: npx tsx src/backend/agui.check.ts
import assert from 'node:assert';
import { AguiInputError, AguiTranslator, buildActivityEvent, emitAguiActivity, formatContextBlock, formatPrompt, parseModelRef, parseRunInput, toAguiMessages } from './agui.js';
import { findPersona } from './personas.js';

// ── parseRunInput: trailing user message, text parts, attachments ──
const input = parseRunInput({
  threadId: 't1',
  runId: 'r1',
  messages: [
    { id: 'm1', role: 'user', content: 'old turn' },
    { id: 'm2', role: 'assistant', content: 'old answer' },
    {
      id: 'm3',
      role: 'user',
      content: [
        { type: 'text', text: 'look at this' },
        { type: 'image', source: { type: 'data', mimeType: 'image/png', value: Buffer.from('img').toString('base64') }, metadata: { filename: 'shot.png' } },
        { type: 'image', source: { type: 'data', mimeType: 'image/png', value: `data:image/png;base64,${Buffer.from('img2').toString('base64')}` } },
        { type: 'document', source: { type: 'data', mimeType: 'text/plain', value: Buffer.from('doc').toString('base64') }, metadata: { filename: 'notes.txt' } },
      ],
    },
  ],
  tools: [],
  context: [{ description: 'page', value: '{"route":"/inbox"}' }, { value: '   ' }],
  forwardedProps: { personaId: 'p1' },
});
assert.equal(input.text, 'look at this');
assert.equal(input.threadId, 't1');
assert.equal(input.images.length, 2);
assert.equal(input.images[0].name, 'shot.png');
assert.equal(input.images[0].data.toString(), 'img');
assert.equal(input.images[1].data.toString(), 'img2'); // data: URL prefix stripped
assert.equal(input.files.length, 1);
assert.equal(input.files[0].name, 'notes.txt');
assert.equal(input.context.length, 1);
assert.equal(input.props.personaId, 'p1');

assert.throws(() => parseRunInput({ threadId: 't', runId: 'r', messages: [] }), AguiInputError);
assert.throws(() => parseRunInput({ threadId: '', runId: 'r', messages: [{ role: 'user', content: 'x' }] }), AguiInputError);
assert.throws(() => parseRunInput({ threadId: 't', runId: 'r', messages: [{ role: 'user', content: '   ' }] }), AguiInputError);
// Oversized image is rejected before any session work
assert.throws(() => parseRunInput({
  threadId: 't', runId: 'r',
  messages: [{ role: 'user', content: [{ type: 'image', source: { type: 'data', mimeType: 'image/png', value: Buffer.alloc(9 * 1024 * 1024).toString('base64') } }] }],
}), /Image too large/);

assert.equal(input.contextTruncated, null, 'small context is not truncated');

// ── context truncation is reported, never silent ──
const big = parseRunInput({
  threadId: 't', runId: 'r', messages: [{ role: 'user', content: 'x' }],
  context: [{ description: 'a', value: 'a'.repeat(600_000) }, { description: 'b', value: 'b'.repeat(100_000) }],
});
assert.deepEqual(big.contextTruncated, { sentEntries: 2, sentChars: 700_000, keptEntries: 2, keptChars: 640_000 });
assert.equal(big.context.reduce((n, c) => n + c.value.length, 0), 640_000, 'char budget enforced');
const bigNote = formatContextBlock(big.context, big.contextTruncated);
assert.ok(bigNote.includes('TRUNCATED'), 'agent is told the context is incomplete');
assert.ok(bigNote.includes('640000 of 700000'), 'agent sees how much was dropped');
assert.ok(formatPrompt(big, []).includes('TRUNCATED'), 'the note travels with the prompt');

const many = parseRunInput({
  threadId: 't', runId: 'r', messages: [{ role: 'user', content: 'x' }],
  context: Array.from({ length: 101 }, (_, i) => ({ description: `e${i}`, value: 'v' })),
});
assert.deepEqual(many.contextTruncated, { sentEntries: 101, sentChars: 101, keptEntries: 100, keptChars: 100 }, 'entry cap reported');
assert.equal(many.context.length, 100);

// ── context / prompt formatting ──
const block = formatContextBlock([{ description: 'page"<x>', value: 'state' }]);
assert.ok(block.startsWith('<agui-run-context>'));
assert.ok(block.includes('description="page'));
const prompt = formatPrompt({ ...input, context: [{ description: 'page', value: 'state' }] }, ['/tmp/a.txt']);
assert.ok(prompt.startsWith('look at this'));
assert.ok(prompt.includes('<context description="page">'));
assert.ok(prompt.includes('/tmp/a.txt'));

// ── toAguiMessages: assistant thinking + tool calls, tool results ──
const messages = toAguiMessages([
  { message: { role: 'user', content: [{ type: 'text', text: 'hi' }] } },
  {
    message: {
      role: 'assistant',
      content: [
        { type: 'thinking', thinking: 'hmm' },
        { type: 'text', text: 'checking' },
        { type: 'toolCall', id: 'c1', name: 'read', arguments: { path: '/tmp/x' } },
      ],
    },
  },
  { message: { role: 'toolResult', toolCallId: 'c1', content: [{ type: 'text', text: 'file body' }] } },
]);
assert.deepEqual(messages.map((m) => m.role), ['user', 'reasoning', 'assistant', 'tool']);
assert.equal(messages[1].content, 'hmm');
assert.equal(messages[2].content, 'checking');
assert.equal(messages[2].toolCalls[0].function.name, 'read');
assert.equal(messages[2].toolCalls[0].function.arguments, '{"path":"/tmp/x"}');
assert.equal(messages[3].toolCallId, 'c1');
assert.equal(messages[3].content, 'file body');

// ── translator: cumulative deltas become one text message with deltas ──
let state = { sessionId: 's1', streaming: true };
const tr = new AguiTranslator(() => state);
const types = (events: any[]) => events.map((e) => e.type);

let out = tr.onEvent({ type: 'stream_delta', data: { role: 'assistant', id: 'a1', text: 'Hel' } });
assert.deepEqual(types(out), ['TEXT_MESSAGE_START', 'TEXT_MESSAGE_CONTENT']);
assert.equal(out[1].delta, 'Hel');
// Deltas carry only the new chunk (the wire format since the O(n^2) fix).
out = tr.onEvent({ type: 'stream_delta', data: { role: 'assistant', id: 'a1', text: 'lo' } });
assert.deepEqual(types(out), ['TEXT_MESSAGE_CONTENT']);
assert.equal(out[0].delta, 'lo');
// Thinking opens its own reasoning stream, bracketed by a phase
out = tr.onEvent({ type: 'stream_delta', data: { role: 'thinking', id: 'th1', text: 'why' } });
assert.deepEqual(types(out), ['REASONING_START', 'REASONING_MESSAGE_START', 'REASONING_MESSAGE_CONTENT']);
// A tool call closes the open reasoning stream
out = tr.onEvent({ type: 'tool_start', data: { id: 'c1', name: 'bash', args: { command: 'ls' } } });
assert.deepEqual(types(out), ['TEXT_MESSAGE_END', 'REASONING_MESSAGE_END', 'REASONING_END', 'TOOL_CALL_START', 'TOOL_CALL_ARGS']);
assert.equal(out[3].toolCallName, 'bash');
assert.equal(out[4].delta, '{"command":"ls"}');
// tool_end -> TOOL_CALL_END; result entry -> TOOL_CALL_RESULT (once)
out = tr.onEvent({ type: 'tool_end', data: { id: 'c1' } });
assert.deepEqual(types(out), ['TOOL_CALL_END']);
out = tr.onEvent({ type: 'history_upsert', data: [{ role: 'toolResult', toolCallId: 'c1', text: 'a b' }] });
assert.deepEqual(types(out), ['TOOL_CALL_RESULT']);
assert.equal(out[0].content, 'a b');
out = tr.onEvent({ type: 'history_upsert', data: [{ role: 'toolResult', toolCallId: 'c1', text: 'a b' }] });
assert.deepEqual(out, []);
// Final text after a tool call starts a NEW text message
out = tr.onEvent({ type: 'stream_delta', data: { role: 'assistant', id: 'a2', text: 'Done' } });
assert.deepEqual(types(out), ['TEXT_MESSAGE_START', 'TEXT_MESSAGE_CONTENT']);
assert.equal(out[0].messageId, 'a2');
// A final snapshot is not an end: the message stays open (pi re-broadcasts the
// entry, and closing here made a later snapshot reopen the same messageId).
out = tr.onEvent({ type: 'history_upsert', data: [{ role: 'assistant', id: 'a2', streaming: false, text: 'Done' }] });
assert.deepEqual(out, [], 'nothing to append, no END');
// A snapshot that carries MORE than was streamed emits only the remainder
out = tr.onEvent({ type: 'stream_delta', data: { role: 'assistant', id: 'a3', text: 'One' } });
// a2 was still open, so this closes it and starts a3
assert.deepEqual(types(out), ['TEXT_MESSAGE_END', 'TEXT_MESSAGE_START', 'TEXT_MESSAGE_CONTENT']);
assert.equal(out[2].delta, 'One');
out = tr.onEvent({ type: 'history_upsert', data: [{ role: 'assistant', id: 'a3', streaming: false, text: 'One two' }] });
assert.deepEqual(types(out), ['TEXT_MESSAGE_CONTENT']);
assert.equal(out[0].delta, ' two');
assert.equal(tr.close().filter((e: any) => e.type === 'TEXT_MESSAGE_END').length, 1, 'run end closes the open message');

// ── regression: replaying a final snapshot must not restart the message ──
// (observed: TEXT_MESSAGE_END then a second TEXT_MESSAGE_START for one id)
const trReplay = new AguiTranslator(() => ({}));
const replay = [
  { type: 'stream_delta', data: { role: 'assistant', id: 'e17', text: 'stood. I sent a message' } },
  { type: 'history_upsert', data: [{ role: 'assistant', id: 'e17', streaming: false, text: 'stood. I sent a message' }] },
  { type: 'history_upsert', data: [{ role: 'assistant', id: 'e17', streaming: false, text: 'stood. I sent a message' }] },
].flatMap((e) => trReplay.onEvent(e));
assert.equal(replay.filter((e: any) => e.type === 'TEXT_MESSAGE_START').length, 1, 'one START per messageId');
assert.equal(replay.filter((e: any) => e.type === 'TEXT_MESSAGE_END').length, 0, 'no END before the run ends');
const replayText = replay.filter((e: any) => e.type === 'TEXT_MESSAGE_CONTENT').map((e: any) => e.delta).join('');
assert.equal(replayText, 'stood. I sent a message', 'content sent once');
// A snapshot that predates our stream cannot be appended safely: no duplicate,
// no restart, and the message stays open.
const before = trReplay.onEvent({ type: 'history_upsert', data: [{ role: 'assistant', id: 'e17', streaming: false, text: 'Understood. I sent a message' }] });
assert.deepEqual(before, [], 'snapshot older than the stream adds nothing');
assert.deepEqual(trReplay.close().filter((e: any) => e.type === 'TEXT_MESSAGE_END').length, 1);

// ── translator: state snapshots are deduped ──
const tr2 = new AguiTranslator(() => ({ streaming: true }));
assert.equal(tr2.onEvent({ type: 'status' })[0].type, 'STATE_SNAPSHOT');
assert.deepEqual(tr2.onEvent({ type: 'status' }), []);
state = { sessionId: 's1', streaming: false };
const tr3 = new AguiTranslator(() => state);
const snap = tr3.onEvent({ type: 'status' });
assert.equal(snap[0].snapshot.streaming, false);
assert.deepEqual(tr3.onEvent({ type: 'stats' }), []);

// ── personaId accepts the id or the name ──
const library = [
  { id: '19fa4fdc-3034-490f-91b6-639efa7f4505', name: 'bpmn-agent', description: '', prompt: 'p' },
  { id: 'db417d8f-a3d9-42f2-8798-9b86b1a021e9', name: 'Repowarden', description: '', prompt: 'p' },
];
assert.equal(findPersona(library, 'bpmn-agent')?.name, 'bpmn-agent', 'name lookup');
assert.equal(findPersona(library, 'BPMN-Agent')?.name, 'bpmn-agent', 'name lookup is case-insensitive');
assert.equal(findPersona(library, 'db417d8f-a3d9-42f2-8798-9b86b1a021e9')?.name, 'Repowarden', 'id lookup');
assert.equal(findPersona(library, '  repowarden  ')?.name, 'Repowarden', 'trimmed');
assert.equal(findPersona(library, 'nope'), undefined);
assert.equal(findPersona(library, ''), undefined);


// ── agent-emitted activity events (agui_activity tool -> AG-UI stream) ──
const actSnap = buildActivityEvent({ activityType: 'a2ui', content: { surface: { id: 's1' } } });
assert.equal(actSnap.type, 'ACTIVITY_SNAPSHOT');
assert.equal(actSnap.activityType, 'a2ui');
assert.equal(actSnap.messageId, 'a2ui', 'messageId defaults to the activityType so re-sends replace');
assert.equal(actSnap.replace, true);
assert.deepEqual(actSnap.content, { surface: { id: 's1' } });

assert.equal(buildActivityEvent({ activityType: 'a2ui', messageId: 'surface-1', content: {}, replace: false }).replace, false);
assert.equal(buildActivityEvent({ activityType: 'a2ui', messageId: 'surface-1', content: {} }).messageId, 'surface-1');

const delta = buildActivityEvent({ activityType: 'a2ui', patch: [{ op: 'replace', path: '/x', value: 1 }] });
assert.equal(delta.type, 'ACTIVITY_DELTA');
assert.deepEqual(delta.patch, [{ op: 'replace', path: '/x', value: 1 }]);
assert.equal('content' in delta, false);

// A patch wins over content (one event, not two)
assert.equal(buildActivityEvent({ activityType: 'a2ui', content: {}, patch: [{ op: 'remove', path: '/x' }] }).type, 'ACTIVITY_DELTA');

assert.throws(() => buildActivityEvent({ content: {} }), /activityType is required/);
assert.throws(() => buildActivityEvent({ activityType: 'x' }), /content .* or patch/);
assert.throws(() => buildActivityEvent({ activityType: 'x', content: 'nope' }), /content must be a JSON object/);
assert.throws(() => buildActivityEvent({ activityType: 'x', patch: ['nope'] }), /array of JSON Patch operation objects/);
assert.throws(() => buildActivityEvent({ activityType: 'x'.repeat(101), content: {} }), /longer than 100/);
assert.throws(() => buildActivityEvent({ activityType: 'x', content: { big: 'y'.repeat(256_001) } }), /limit is 256000/);

// ── emitAguiActivity: only a live run receives an activity ──
const sessionFile = '/env/sessions/abc.jsonl';
const fakePm: any = { findSession: (_user: string, id: string) => (id === 'sess-1' ? { sessionFile } : null) };
const written: any[] = [];
const writers = new Map<string, any>([
  ['alice::thread-1', { user: 'alice', file: '/elsewhere/sessions/other.jsonl', write: (e: any) => written.push(['wrong', e]) }],
  ['alice::thread-2', { user: 'alice', file: sessionFile, write: (e: any) => written.push(['right', e]) }],
]);

const delivered = emitAguiActivity('alice', { sessionId: 'sess-1', activityType: 'a2ui', content: { v: 1 } }, fakePm, writers);
assert.equal(delivered.status, 200);
assert.equal(delivered.data.delivered, true);
assert.equal(delivered.data.threadId, 'thread-2', 'the run streaming this session, not another thread');
assert.equal(written.length, 1, 'only one run receives the event');
assert.equal(written[0][0], 'right');
assert.equal(written[0][1].type, 'ACTIVITY_SNAPSHOT');

assert.equal(emitAguiActivity('bob', { sessionId: 'sess-1', activityType: 'a2ui', content: {} }, fakePm, writers).status, 409, "another user's run never receives it");
assert.equal(emitAguiActivity('alice', { sessionId: 'nope', activityType: 'a2ui', content: {} }, fakePm, writers).status, 404);
assert.equal(emitAguiActivity('alice', { activityType: 'a2ui', content: {} }, fakePm, writers).status, 400);
assert.equal(emitAguiActivity('alice', { sessionId: 'sess-1', content: {} }, fakePm, writers).status, 400);
assert.equal(emitAguiActivity('alice', { sessionId: 'sess-1', activityType: 'a2ui', content: {} }, fakePm, new Map()).status, 409, 'no live AG-UI run');

// ── the first chunk (and every 8 KB chunk) of a message arrives as a
// history_upsert snapshot, not a stream_delta: dropping those lost text ──
const trFirst = new AguiTranslator(() => ({ streaming: true }));
const firstEvents = [
  // UserSession reveals the first visible content as a full snapshot
  ...trFirst.onEvent({ type: 'history_upsert', data: [{ role: 'assistant', id: 'e25', text: 'Nice', streaming: true }] }),
  ...trFirst.onEvent({ type: 'stream_delta', data: { role: 'assistant', id: 'e25', text: ',' } }),
  ...trFirst.onEvent({ type: 'stream_delta', data: { role: 'assistant', id: 'e25', text: ' the' } }),
  ...trFirst.onEvent({ type: 'stream_delta', data: { role: 'assistant', id: 'e25', text: ' bunny' } }),
  // ... and swaps a delta for a snapshot every STREAM_SNAPSHOT_CHARS
  ...trFirst.onEvent({ type: 'history_upsert', data: [{ role: 'assistant', id: 'e25', text: 'Nice, the bunny test', streaming: true }] }),
  ...trFirst.onEvent({ type: 'stream_delta', data: { role: 'assistant', id: 'e25', text: '. 🐰' } }),
];
assert.equal(firstEvents.filter((e: any) => e.type === 'TEXT_MESSAGE_START').length, 1, 'one message');
assert.equal(
  firstEvents.filter((e: any) => e.type === 'TEXT_MESSAGE_CONTENT').map((e: any) => e.delta).join(''),
  'Nice, the bunny test. 🐰',
  'the whole message, including the snapshot-delivered head',
);

// Reasoning phases bracket their messages: START before the first message,
// END when the block closes (a text chunk, a tool, or run end).
const trPhase = new AguiTranslator(() => ({ streaming: true }));
const phaseA = trPhase.onEvent({ type: 'stream_delta', data: { role: 'thinking', id: 'e50', text: 'hmm' } });
assert.deepEqual(phaseA.map((e: any) => e.type), ['REASONING_START', 'REASONING_MESSAGE_START', 'REASONING_MESSAGE_CONTENT']);
assert.equal(phaseA[0].messageId, 'e50');
// A text chunk ends the PHASE but not the reasoning message (pi may interleave
// more thinking; a closed messageId is never reopened).
const phaseB = trPhase.onEvent({ type: 'stream_delta', data: { role: 'assistant', id: 'e51', text: 'answer' } });
assert.deepEqual(phaseB.map((e: any) => e.type), ['REASONING_END', 'TEXT_MESSAGE_START', 'TEXT_MESSAGE_CONTENT']);
assert.equal(phaseB[0].messageId, 'e50');
// Reasoning resumed with the same id reopens the bracket, no second message.
const phaseB2 = trPhase.onEvent({ type: 'stream_delta', data: { role: 'thinking', id: 'e50', text: '! more' } });
assert.deepEqual(phaseB2.map((e: any) => e.type), ['REASONING_START', 'REASONING_MESSAGE_CONTENT']);
assert.equal(phaseB2[0].messageId, 'e50');
// A later reasoning block opens a NEW phase and closes the previous message.
const phaseC = trPhase.onEvent({ type: 'stream_delta', data: { role: 'thinking', id: 'e52', text: 'again' } });
assert.deepEqual(phaseC.map((e: any) => e.type), ['REASONING_MESSAGE_END', 'REASONING_END', 'REASONING_START', 'REASONING_MESSAGE_START', 'REASONING_MESSAGE_CONTENT']);
assert.equal(phaseC[2].messageId, 'e52');
// Run end closes an open phase exactly once.
const closedPhase = trPhase.close().map((e: any) => e.type);
assert.deepEqual(closedPhase, ['TEXT_MESSAGE_END', 'REASONING_MESSAGE_END', 'REASONING_END']);

// The same for the first thinking chunk of a reasoning block.
const trThink = new AguiTranslator(() => ({ streaming: true }));
const thinking = [
  ...trThink.onEvent({ type: 'history_upsert', data: [{ role: 'thinking', id: 'e30', text: 'check', streaming: true }] }),
  ...trThink.onEvent({ type: 'stream_delta', data: { role: 'thinking', id: 'e30', text: 'ing' } }),
];
assert.equal(thinking.filter((e: any) => e.type === 'REASONING_MESSAGE_CONTENT').map((e: any) => e.delta).join(''), 'checking');

// A snapshot for an already-closed message never reopens it.
const trClosed = new AguiTranslator(() => ({ streaming: true }));
trClosed.onEvent({ type: 'stream_delta', data: { role: 'assistant', id: 'e40', text: 'done' } });
trClosed.onEvent({ type: 'tool_start', data: { id: 't1', name: 'bash', cmd: 'ls' } });
assert.deepEqual(
  trClosed.onEvent({ type: 'history_upsert', data: [{ role: 'assistant', id: 'e40', text: 'done more', streaming: false }] }).filter((e: any) => e.type.startsWith('TEXT_MESSAGE')),
  [],
  'a closed messageId is never reopened by a snapshot',
);

// ── forwardedProps.model: provider/model-id ──
assert.deepEqual(parseModelRef('9router/glm-5.3-flash'), { provider: '9router', modelId: 'glm-5.3-flash' });
assert.deepEqual(parseModelRef(' github-copilot/gpt-6-luna '), { provider: 'github-copilot', modelId: 'gpt-6-luna' });
// The model id may contain slashes; only the first segment is the provider.
assert.deepEqual(parseModelRef('9router/anthropic/claude-sonnet-5'), { provider: '9router', modelId: 'anthropic/claude-sonnet-5' });
assert.equal(parseModelRef('no-provider'), null);
assert.equal(parseModelRef('/leading'), null);
assert.equal(parseModelRef('trailing/'), null);
assert.equal(parseModelRef(''), null);
assert.equal(parseModelRef(undefined), null);

console.log('agui.check: OK');
