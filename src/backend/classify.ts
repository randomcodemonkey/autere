/**
 * Classifier (decision model) support.
 *
 * Classifier models are not chat models: they answer typed choice/score/bool
 * questions about a JSON state. This module exposes them through autere's
 * REST API using pi-ai's ModelRuntime with the same per-user pi credentials
 * and models.json overrides as chat sessions.
 */
import type { ClassifierContext, ClassifierModel, ClassifierQuestion, ClassifierResult } from '@earendil-works/pi-ai';
import { existsSync, realpathSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { getPiEnvDir } from './pi-env.js';
import { splitModelKey } from './model-defs.js';

type PiCodingAgentModule = typeof import('@earendil-works/pi-coding-agent');
let piCodingAgentPromise: Promise<PiCodingAgentModule> | undefined;

/**
 * pi-coding-agent is a build/dev dependency and is also installed globally in
 * the runtime image (pi runs from there); Node's backend resolution does not
 * include the global tree, so fall back to the global install explicitly.
 */
function loadPiCodingAgent(): Promise<PiCodingAgentModule> {
  if (!piCodingAgentPromise) {
    piCodingAgentPromise = (async () => {
      try {
        return await import('@earendil-works/pi-coding-agent');
      } catch { /* fall through to global install */ }
      let prefixRoot = '';
      try {
        prefixRoot = join(dirname(dirname(realpathSync(process.execPath))), 'lib', 'node_modules');
      } catch { /* derive from known global roots below */ }
      const roots = [
        process.env.AUTERE_NODE_MODULES,
        prefixRoot,
        '/usr/lib/node_modules',
        '/usr/local/lib/node_modules',
      ].filter((root): root is string => !!root);
      for (const root of roots) {
        const file = join(root, '@earendil-works', 'pi-coding-agent', 'dist', 'index.js');
        if (!existsSync(file)) continue;
        return import(pathToFileURL(file).href) as Promise<PiCodingAgentModule>;
      }
      throw new Error('Cannot find @earendil-works/pi-coding-agent (checked local and global node_modules)');
    })();
  }
  return piCodingAgentPromise;
}

const MAX_QUESTIONS = 32;
const MAX_IMAGES = 4;
const DEFAULT_CLASSIFIER_MODEL = 'opencode-go/jev-1.14';

export class ClassifyInputError extends Error {
  statusCode = 400;
}

function isObject(value: unknown): value is Record<string, any> {
  return !!value && typeof value === 'object' && !Array.isArray(value);
}

export function defaultClassifierModel(): string {
  return process.env.AUTERE_CLASSIFIER_MODEL?.trim() || DEFAULT_CLASSIFIER_MODEL;
}

function parseQuestion(id: string, raw: unknown): ClassifierQuestion {
  if (!isObject(raw)) throw new ClassifyInputError(`Question "${id}" must be an object`);
  const type = raw.type;
  const instructions = raw.instructions;
  if (typeof instructions !== 'string' || !instructions.trim()) {
    throw new ClassifyInputError(`Question "${id}" needs non-empty instructions`);
  }
  if (type === 'bool') {
    const criteria = raw.criteria;
    if (!isObject(criteria) || typeof criteria.true !== 'string' || typeof criteria.false !== 'string') {
      throw new ClassifyInputError(`Question "${id}" (bool) needs criteria.true and criteria.false strings`);
    }
    return { type: 'bool', instructions, criteria: { true: criteria.true, false: criteria.false } };
  }
  if (type === 'choice') {
    const criteria = raw.criteria;
    if (!isObject(criteria) || Object.keys(criteria).length === 0
      || Object.values(criteria).some((v) => typeof v !== 'string')) {
      throw new ClassifyInputError(`Question "${id}" (choice) needs a non-empty criteria object of strings`);
    }
    return { type: 'choice', instructions, criteria: criteria as Record<string, string> };
  }
  if (type === 'score') {
    const criteria = raw.criteria;
    if (!Array.isArray(criteria) || criteria.length === 0 || criteria.some((v) => typeof v !== 'string')) {
      throw new ClassifyInputError(`Question "${id}" (score) needs a non-empty criteria array of strings`);
    }
    return { type: 'score', instructions, criteria: criteria as string[] };
  }
  throw new ClassifyInputError(`Question "${id}" has unsupported type ${JSON.stringify(type)}`);
}

export interface ParsedClassifyRequest {
  model: string;
  context: ClassifierContext;
}

export function parseClassifyRequest(body: unknown): ParsedClassifyRequest {
  if (!isObject(body)) throw new ClassifyInputError('Body must be a JSON object');
  const modelRaw = body.model === undefined ? defaultClassifierModel() : body.model;
  if (typeof modelRaw !== 'string' || !modelRaw.trim() || modelRaw.indexOf('/') <= 0 || modelRaw.trim().endsWith('/')) {
    throw new ClassifyInputError('model must be "provider/model-id"');
  }
  if (!isObject(body.state)) throw new ClassifyInputError('state must be a JSON object');
  if (!isObject(body.questions)) throw new ClassifyInputError('questions must be an object keyed by question ID');
  const entries = Object.entries(body.questions);
  if (entries.length === 0) throw new ClassifyInputError('questions must contain at least one question');
  if (entries.length > MAX_QUESTIONS) throw new ClassifyInputError(`At most ${MAX_QUESTIONS} questions are allowed`);
  const questions: Record<string, ClassifierQuestion> = {};
  for (const [id, raw] of entries) {
    if (!id || id.length > 100) throw new ClassifyInputError('Question IDs must be 1-100 characters');
    questions[id] = parseQuestion(id, raw);
  }
  const context: ClassifierContext = { state: body.state as Record<string, any>, questions };
  if (body.images !== undefined) {
    if (!Array.isArray(body.images)) throw new ClassifyInputError('images must be an array');
    if (body.images.length > MAX_IMAGES) throw new ClassifyInputError(`At most ${MAX_IMAGES} images are allowed`);
    const images: NonNullable<ClassifierContext['images']> = [];
    for (const raw of body.images) {
      if (!isObject(raw) || raw.type !== 'image' || typeof raw.data !== 'string' || typeof raw.mimeType !== 'string') {
        throw new ClassifyInputError('Each image must be { type: "image", data, mimeType }');
      }
      images.push({ type: 'image', data: raw.data, mimeType: raw.mimeType });
    }
    if (images.length > 0) context.images = images;
  }
  return { model: modelRaw.trim(), context };
}

/** Run one classifier call against a per-user pi environment. */
export async function classifyForUser(user: string, body: unknown): Promise<ClassifierResult> {
  const parsed = parseClassifyRequest(body);
  const { provider, id } = splitModelKey(parsed.model);
  const envDir = getPiEnvDir(user);
  const { ModelRuntime } = await loadPiCodingAgent();
  const runtime = await ModelRuntime.create({
    authPath: join(envDir, 'auth.json'),
    modelsPath: join(envDir, 'models.json'),
    allowModelNetwork: false,
    refreshOnCreate: false,
  });
  let model = runtime.getModelOfType('classifier', provider, id);
  if (!model) {
    // pi-ai's built-in classifier catalog lags new upstream model releases.
    // Same-family models (e.g. jev-1.16 over jev-1.14) share the provider,
    // protocol, endpoint and cost shape; resolve them from the newest known sibling.
    const family = id.split('-')[0];
    const siblings = runtime
      .getModelsOfType('classifier', provider)
      .filter((m) => m.id.split('-')[0] === family)
      .sort((a, b) => b.id.localeCompare(a.id, undefined, { numeric: true }));
    if (siblings.length > 0) {
      model = { ...siblings[0], id, name: id };
    } else {
      const known = runtime.getModelsOfType('classifier', provider).map((m) => `${m.provider}/${m.id}`).slice(0, 30);
      throw new ClassifyInputError(
        `Unknown classifier model "${parsed.model}"${known.length ? ` — available: ${known.join(', ')}` : ''}`,
      );
    }
  }
  return runtime.classify(model as ClassifierModel<any>, parsed.context);
}
