/**
 * Classifier request validation checks.
 * Run: npx tsx src/backend/classify.check.ts
 */
import assert from 'node:assert/strict';
import { parseClassifyRequest, ClassifyInputError, defaultClassifierModel } from './classify.js';

const parsed = parseClassifyRequest({
  state: { lines: ['Failed password for root'] },
  questions: {
    suspicious: {
      type: 'bool',
      instructions: 'Is this suspicious?',
      criteria: { true: 'Attack', false: 'Noise' },
    },
    criticality: {
      type: 'choice',
      instructions: 'How critical?',
      criteria: { LOW: 'None', HIGH: 'Attack' },
    },
    urgency: { type: 'score', instructions: 'How urgent?', criteria: ['none', 'today'] },
  },
});
assert.equal(parsed.model, defaultClassifierModel());
assert.equal(parsed.context.questions.suspicious.type, 'bool');
assert.equal(parsed.context.questions.urgency.type, 'score');

const withModel = parseClassifyRequest({
  model: 'opencode-go/jev-1.14',
  state: { x: 1 },
  questions: { ok: { type: 'bool', instructions: 'ok?', criteria: { true: 'yes', false: 'no' } } },
});
assert.equal(withModel.model, 'opencode-go/jev-1.14');

assert.throws(() => parseClassifyRequest(null), ClassifyInputError);
assert.throws(() => parseClassifyRequest({ state: {}, questions: {} }), ClassifyInputError);
assert.throws(
  () => parseClassifyRequest({ model: 'no-provider', state: {}, questions: { q: { type: 'bool', instructions: 'x', criteria: { true: 'y', false: 'n' } } } }),
  ClassifyInputError,
);
assert.throws(
  () => parseClassifyRequest({ state: {}, questions: { q: { type: 'choice', instructions: 'x', criteria: {} } } }),
  ClassifyInputError,
);

console.log('Classifier checks passed');
