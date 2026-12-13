/**
 * Custom models + model overrides in models.json.
 * Run: npx tsx src/backend/model-defs.check.ts
 */
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, readFileSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';

const { sanitizeModelDefs, applyModelDefs, splitModelKey } = await import('./model-defs.js');

// ── keys ──
assert.deepEqual(splitModelKey('9router/openai/gpt-5'), { provider: '9router', id: 'openai/gpt-5' },
  'ids may contain slashes: split once');
assert.deepEqual(splitModelKey('bare'), { provider: '', id: 'bare' });

// ── sanitize ──
{
  const ok = sanitizeModelDefs(
    [{ provider: '9router', id: 'gpt-6.3-astra', name: ' Astra ', contextWindow: '1050000', maxTokens: 128000, reasoning: true, costInput: 8, costOutput: 40 }],
    { '9router/gpt-6.2-astra': { contextWindow: 500000 } },
    ['9router'],
  );
  assert.deepEqual(ok.errors, []);
  assert.deepEqual(ok.customModels, [{
    provider: '9router', id: 'gpt-6.3-astra', name: 'Astra',
    contextWindow: 1050000, maxTokens: 128000, reasoning: true, costInput: 8, costOutput: 40,
  }]);
  assert.deepEqual(ok.modelOverrides, { '9router/gpt-6.2-astra': { contextWindow: 500000 } });

  const bad = sanitizeModelDefs(
    [
      { provider: 'anthropic', id: 'claude-x' },          // provider not enabled
      { provider: '9router', id: '' },                     // no id
      { provider: '9router', id: 'dup' },                  // duplicate
      { provider: '9router', id: 'dup' },
      { provider: '9router', id: 'neg', contextWindow: -5 },
    ],
    { 'no-slash': { name: 'x' }, 'anthropic/claude': { name: 'x' } },
    ['9router'],
  );
  assert.equal(bad.customModels.length, 2, 'only the two usable entries survive');
  assert.deepEqual(bad.modelOverrides, {}, 'overrides for disabled providers are dropped');
  assert.ok(bad.errors.some((e) => e.includes('not enabled')), 'disabled provider is reported');
  assert.ok(bad.errors.some((e) => e.includes('defined twice')), 'duplicate is reported');
  assert.ok(bad.errors.some((e) => e.includes('contextWindow')), 'bad number is reported');
}

// ── apply ──
{
  const existing = {
    $schema: 'https://pi.dev/schemas/models.schema.json',
    providers: {
      '9router': { modelOverrides: { 'gpt-6.2-astra': { input: ['text', 'image'] } } },
      hand: { baseUrl: 'https://example.test', models: [{ id: 'keep' }] },
    },
  };
  const next = applyModelDefs(
    existing,
    {
      customModels: [{ provider: '9router', id: 'gpt-6.3-astra', name: 'GPT-6.3 Astra', contextWindow: 1050000, costInput: 8, costOutput: 40 }],
      modelOverrides: { '9router/gpt-6.2-astra': { contextWindow: 500000 } },
    },
    { customModels: [], modelOverrides: {} },
  );
  assert.equal(next.$schema, existing.$schema, '$schema is preserved');
  assert.deepEqual(next.providers.hand, existing.providers.hand, 'unrelated providers are untouched');
  assert.deepEqual(next.providers['9router'].models, [{
    id: 'gpt-6.3-astra', name: 'GPT-6.3 Astra', contextWindow: 1050000,
    cost: { input: 8, output: 40, cacheRead: 0, cacheWrite: 0 },
  }], 'custom model is written as a definitions entry');
  assert.deepEqual(next.providers['9router'].modelOverrides['gpt-6.2-astra'],
    { input: ['text', 'image'], contextWindow: 500000 },
    'an override merges into the existing entry (vision-forced input survives)');
  assert.equal((existing.providers['9router'] as any).models, undefined, 'input object is not mutated');
}

// ── removal + clearing a single field ──
{
  const existing = {
    providers: {
      '9router': {
        models: [{ id: 'old', name: 'Old' }, { id: 'hand-made', name: 'Hand' }],
        modelOverrides: { 'gpt-6.2-astra': { contextWindow: 500000, maxTokens: 1000 } },
      },
    },
  };
  const next = applyModelDefs(
    existing,
    { customModels: [], modelOverrides: { '9router/gpt-6.2-astra': { maxTokens: 2000 } } },
    {
      customModels: [{ provider: '9router', id: 'old' }],
      modelOverrides: { '9router/gpt-6.2-astra': { contextWindow: 500000, maxTokens: 1000 } },
    },
  );
  assert.deepEqual(next.providers['9router'].models, [{ id: 'hand-made', name: 'Hand' }],
    'the removed custom model goes, hand-made entries stay');
  assert.deepEqual(next.providers['9router'].modelOverrides['gpt-6.2-astra'], { maxTokens: 2000 },
    'a cleared field is dropped from the file');
}

// ── emptied provider is pruned ──
{
  const next = applyModelDefs(
    { providers: { custom: { models: [{ id: 'x' }] } } },
    { customModels: [], modelOverrides: {} },
    { customModels: [{ provider: 'custom', id: 'x' }] },
  );
  assert.deepEqual(next.providers, {}, 'a provider left with nothing is removed');
}

// ── settings save writes the env's models.json ──
{
  const root = mkdtempSync(join(tmpdir(), 'autere-model-defs-'));
  process.env.AUTERE_DIR = join(root, 'autere');
  process.env.AUTERE_PROVIDER = '9router';
  mkdirSync(join(process.env.AUTERE_DIR, 'users', 'admin'), { recursive: true });
  const { saveUserSettings, getAllUserSettings } = await import('./user-settings.js');
  const { getPiEnvDir } = await import('./pi-env.js');
  const modelsPath = join(getPiEnvDir('admin'), 'models.json');

  saveUserSettings('admin', {
    customModels: [{ provider: '9router', id: 'gpt-6.3-astra', name: 'Astra', contextWindow: 1050000 }],
    modelOverrides: { '9router/gpt-6.2-sol': { maxTokens: 64000 } },
  });
  const written = JSON.parse(readFileSync(modelsPath, 'utf-8'));
  assert.deepEqual(written.providers['9router'].models[0].id, 'gpt-6.3-astra', 'custom model reaches models.json');
  assert.deepEqual(written.providers['9router'].modelOverrides['gpt-6.2-sol'], { maxTokens: 64000 });

  // Dropping them from the settings removes them from the file again.
  saveUserSettings('admin', { ...getAllUserSettings('admin'), customModels: [], modelOverrides: {} });
  const cleared = JSON.parse(readFileSync(modelsPath, 'utf-8'));
  assert.deepEqual(cleared.providers ?? {}, {}, 'removal prunes the file');
  rmSync(root, { recursive: true, force: true });
}

console.log('model-defs.check: ok');
