/**
 * pi-images — image generation for pi via a 9router instance.
 *
 * Registers a `generate_image` tool the LLM can call when the user asks
 * for a picture. Images are returned as ImageContent blocks in the tool
 * result, so they land in the session JSONL, round-trip back to
 * multimodal models, and are renderable by dashboards (e.g. autere).
 *
 * Configuration (same source of truth as pi-9router-ext):
 *   - {PI_CODING_AGENT_DIR}/9router-config.json  → { baseUrl, apiKey, imageModel?, imageSizes? }
 *   - NINE_ROUTER_BASE_URL / NINE_ROUTER_API_KEY env overrides
 *   - Model selection precedence: PI_IMAGES_MODEL env > imageModel from
 *     9router-config.json > first capabilities.imageOutput model discovered
 *     from GET /v1/models (configured model falls back to discovery if it
 *     is no longer available).
 *   - Outside a 9router deployment imageModel names a model in pi's catalog
 *     ("model-id" or "provider/model-id"); a ChatGPT/Codex subscription
 *     provider (api openai-codex-responses) uses /codex/images/*, where the
 *     backend picks the image model.
 */

import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { randomBytes, randomUUID } from "node:crypto";
import { Type } from "typebox";
import { existsSync, mkdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { basename, extname, isAbsolute, join, resolve } from "node:path";
const MAX_IMAGE_EDIT_BYTES = 8 * 1024 * 1024;

/**
 * Resolve a user-supplied image path: absolute as-is; relative against cwd,
 * falling back to the pi-env uploads dir (autere attachments) and the shared
 * pi-env images output dir (generated/edited images).
 */
function resolvePath(p: string): string {
	if (isAbsolute(p)) return p;
	const candidates = [
		resolve(process.cwd(), p),
		join(piAgentDir(), "uploads", p),
		join(piAgentDir(), "images", p),
	];
	return candidates.find((c) => existsSync(c)) ?? candidates[0];
}
import { homedir } from "node:os";

const REQUEST_TIMEOUT_MS = 120_000;

// ── streamfix: non-streamed upstream requests for image-bearing chats ──
// OpenRouter's streamed "estimated" usage recount tokenizes base64 data-URLs
// as text (~4x prompt inflation, image_tokens: 0); the non-streamed path
// relays the provider's vision-correct usage. IMAGE_STREAM_FIX=0 disables.
//
// Provider-independent: installs ONE global fetch wrapper (idempotent, once
// per process) that intercepts OpenAI-style chat-completions bodies at the
// wire level for ANY provider/router — instead of re-registering the 9router
// provider with a vendored pi-ai stream, which pinned this extension to
// pi-ai 0.85.1 and broke tool calls entirely on pi >= 0.86 (stream contract
// changed to TranscriptContext). The wire contract (JSON body in, Response
// out) is stable across pi versions (0.84→0.87+), so this cannot introduce
// that class of breakage again. Bodies that don't parse as OpenAI-style chat
// completions (Anthropic Messages etc.) pass through byte-identical.

const STREAM_FIX_RAW = String(process.env.IMAGE_STREAM_FIX ?? "").toLowerCase();
const STREAM_FIX_ENABLED = STREAM_FIX_RAW !== "0" && STREAM_FIX_RAW !== "false";

const sseEnc = new TextEncoder();

/** Convert a non-streaming chat-completion JSON body into the minimal SSE the OpenAI SDK / stock parser consumes. */
function sseFromJson(j: any): Uint8Array {
	const choice = j.choices?.[0] ?? {};
	const msg = choice.message ?? {};
	const chunk = (d: any, fr: any, usage: any) =>
		`data: ${JSON.stringify({ id: j.id, object: "chat.completion.chunk", created: j.created, model: j.model, choices: [{ index: 0, delta: d, finish_reason: fr }], usage })}\n\n`;
	// Reasoning MUST be emitted BEFORE content: downstream consumers render
	// thinking before the assistant text and follow arrival order — a single
	// combined delta made live streams appear as [assistant, thinking].
	let out = "";
	const reasoning: any = { role: "assistant" };
	for (const f of ["reasoning", "reasoning_content", "reasoning_text"]) {
		if (msg[f]) reasoning[f] = msg[f];
	}
	if (Object.keys(reasoning).length > 1) {
		out += chunk(reasoning, null, undefined);
	}
	const delta: any = { role: "assistant" };
	if (msg.content) delta.content = msg.content;
	if (msg.tool_calls) {
		delta.tool_calls = msg.tool_calls.map((tc: any, i: number) => ({
			index: i,
			id: tc.id,
			type: "function",
			function: { name: tc.function?.name, arguments: tc.function?.arguments },
		}));
	}
	out += chunk(delta, choice.finish_reason ?? (msg.tool_calls ? "tool_calls" : "stop"), j.usage);
	out += "data: [DONE]\n\n";
	return sseEnc.encode(out);
}

let streamFixInstalled = false;
// Fetch captured at install time; direct calls (smoke test) fall back to the
// current global. Inner sub-requests must use the PRE-install fetch so the
// demoted non-streaming request bypasses the wrapper (no recursive re-entry).
let prevFetch: typeof globalThis.fetch | null = null;

function installStreamFix(): void {
	if (streamFixInstalled) return;
	streamFixInstalled = true;
	prevFetch = globalThis.fetch.bind(globalThis);
	globalThis.fetch = ((url: any, init?: any) => scrubFetch(url, init)) as typeof globalThis.fetch;
}

/** Fetch target: pre-install fetch in the live agent; current global otherwise (smoke tests). */
const fetchTarget = (): typeof globalThis.fetch => prevFetch ?? globalThis.fetch;

/** pi-ai serializes tool-result images as a synthesized user message. */
function isToolImageCarrier(m: any): boolean {
	return m?.role === "user" && Array.isArray(m.content) &&
		m.content.some((p: any) => p?.type === "text" && p.text === "Attached image(s) from tool result:");
}

/** Transform an OpenAI-style chat payload in place: scrub reasoning_effort:"none" and evict consumed image blocks. Sets stream:false for a fresh image request. */
export function transformChatPayload(body: any): { mutated: boolean; freshImage: boolean } {
	let mutated = false;
	let freshImage = false;
	if (!body || typeof body !== "object" || !Array.isArray(body.messages)) return { mutated, freshImage };
	if (body.reasoning_effort === "none") {
		delete body.reasoning_effort;
		mutated = true;
	}
	// Evict consumed images from the context. Images enter it only via the
	// model's own tool calls (read on an image file); once the model has seen
	// them, their base64 is dead weight re-sent on every request (~30k tokens
	// each) and forces the non-streaming workaround on every call. Policy: an
	// image block survives only while its tool result is part of the NEWEST
	// tool-result batch (messages after the last assistant message - i.e. the
	// exchange where the model consumes it); older blocks become a text note.
	// Files stay on disk and their paths remain in the surrounding text, so the
	// model can re-view on demand with one tool call. User-attached images are
	// kept for their turn (evicted when the next user message arrives).
	const msgs: any[] = body.messages;
	let lastAssistant = -1;
	let lastUser = -1;
	msgs.forEach((m: any, i: number) => {
		if (m?.role === "assistant") lastAssistant = i;
		// Synthetic tool-result image carriers are user-role too; only real
		// user turns end the keep-for-the-turn window for attached images.
		if (m?.role === "user" && !isToolImageCarrier(m)) lastUser = i;
	});
	// Structural detection during the walk only - never string-match the
	// serialized body for "image_url": text messages may legitimately contain
	// that literal (e.g. source code in context) and would force bogus
	// non-streaming.
	let needsStreamFix = false;
	for (let i = 0; i < msgs.length; i++) {
		const m = msgs[i];
		if (!Array.isArray(m?.content)) continue;
		// pi-ai serializes tool-result images as a synthesized user message
		// ("Attached image(s) from tool result:") - those are model-consumed
		// views, not real user turns: evict them under the tool-result rule,
		// not the keep-for-the-turn user rule. Also evict when a newer real
		// user message exists: the assistant reply that consumed the image
		// may have errored and been dropped from context, leaving the carrier
		// after the last assistant message forever.
		const isImageCarrier = isToolImageCarrier(m);
		const consumed = m.role === "user" && !isImageCarrier
			? i < lastUser
			: i < lastAssistant || i < lastUser;
		if (!consumed) {
			if (m.content.some((p: any) => p?.type === "image_url")) { freshImage = true; needsStreamFix = true; }
			continue;
		}
		for (const p of m.content) {
			if (p?.type === "image_url") {
				p.type = "text";
				p.text = "[image removed from context - file is saved on disk, see its path above]";
				delete p.image_url;
				mutated = true;
			}
		}
	}
	// Only a fresh (un-evicted) image demotes this single request to
	// non-streaming; evicted history streams normally.
	if (needsStreamFix && body.stream) {
		body.stream = false;
		delete body.stream_options;
		mutated = true;
	}
	return { mutated, freshImage };
}

/** fetch wrapper: image requests go out non-streaming (JSON re-served as SSE); also scrubs reasoning_effort:"none" (upstream 400s on it). */
const scrubFetch: typeof globalThis.fetch = async (url, init) => {
	const prev = fetchTarget();
	try {
		if (typeof init?.body === "string" && init.body.includes('"messages"')) {
			const body = JSON.parse(init.body);
			// Demotion must happen at the wire, not in before_provider_request:
			// changing params.stream before the SDK call makes the OpenAI SDK
			// parse the response as JSON instead of an SSE stream.
			const wasStreaming = body.stream === true;
			const { mutated, freshImage } = transformChatPayload(body);
			if (freshImage && wasStreaming) {
				const headers: Record<string, string> = {};
				const src: any = init.headers ?? {};
				if (typeof src.forEach === "function") {
					src.forEach((v: string, k: string) => {
						const lk = k.toLowerCase();
						if (lk !== "accept" && !lk.startsWith("x-stainless")) headers[k] = v;
					});
				} else {
					for (const [k, v] of Object.entries(src)) {
						const lk = k.toLowerCase();
						if (lk !== "accept" && !lk.startsWith("x-stainless")) headers[k] = String(v);
					}
				}
				headers.accept = "application/json";
				// prev, never globalThis.fetch: the wrapper IS the global during a
				// session, so recursing into it would re-enter the transform.
				const resp = await prev(url, { method: "POST", headers, body: JSON.stringify(body) });
				const ct = resp.headers.get("content-type") ?? "";
				if (resp.ok && ct.includes("json")) {
					const j = await resp.json();
					return new Response(sseFromJson(j), {
						status: resp.status,
						statusText: resp.statusText,
						headers: { "content-type": "text/event-stream" },
					});
				}
				return resp;
			}
			// Untouched request: pass the original string through - no
			// re-serialization cost for the (common) image-free case.
			return mutated ? prev(url, { ...init, body: JSON.stringify(body) }) : prev(url, init);
		}
	} catch {
		/* fall through to plain fetch */
	}
	return prev(url, init);
};

// Named export so smoke-test.mjs can exercise the wrapper directly.
export { scrubFetch };

interface SessionTarget {
	baseUrl: string;
	apiKey: string;
	headers: Record<string, string>;
	modelId: string;
	/** Catalog API of the resolved model; selects the request shape. */
	api: string;
}

/** ChatGPT/Codex subscription image API: the backend picks the image model. */
const CODEX_IMAGES_MODEL = "gpt-image-2";
const CODEX_APIS = new Set(["openai-codex-responses"]);

interface RouterConfig {
	baseUrl: string;
	apiKey: string;
	/** Optional selected image model (set via autere user settings) */
	imageModel?: string;
	/** Extra prompt appended to image operations (set via autere user settings) */
	imageExtraPrompt?: string;
	/** Default resolution per model id (set via autere user settings) */
	imageSizes?: Record<string, string>;
}

const IMAGE_SIZES = ["1K", "2K", "4K"] as const;

/** "2k " -> "2K"; undefined for anything a provider would not accept. */
function normalizeImageSize(value: unknown): string | undefined {
	const size = String(value ?? "").trim().toUpperCase();
	return (IMAGE_SIZES as readonly string[]).includes(size) ? size : undefined;
}

/** Explicit tool argument > per-model default from Settings -> Images > none. */
export function resolveImageSize(config: RouterConfig, model: string, requested?: unknown): string | undefined {
	return normalizeImageSize(requested) ?? normalizeImageSize(config.imageSizes?.[model]);
}

/** Appended to edit_image prompts unless config overrides it (empty string disables). */
const DEFAULT_EXTRA_PROMPT =
	"This is a localized photo edit, NOT a re-creation. Keep the original image's exact orientation, aspect ratio, framing, and camera angle — do NOT rotate, tilt, reposition, crop, or recompose the subject or scene. Apply only the requested edit(s) in place; every other pixel-level detail (composition, colors, lighting, style, background, and all unedited elements) must remain identical to the input image.";

function extraPrompt(config: RouterConfig): string {
	// unset or empty → default (set to a custom text to override)
	if (config.imageExtraPrompt) return config.imageExtraPrompt;
	return DEFAULT_EXTRA_PROMPT;
}

/** Resolve a USER-SUPPLIED model id (Settings -> Images input) against pi's
 *  catalog: only providers with resolvable auth can serve image generation.
 *  Used when the active provider is NOT 9router (no discovery there).
 *
 *  Accepts "model-id" and "provider/model-id". A provider-qualified id whose
 *  model is NOT in the catalog still works when the provider is: "provider"
 *  names the provider and its baseUrl/auth come from a sibling model (the
 *  codex image API ignores the model name anyway - the backend picks one). */
export async function resolveUserModelTarget(ctx: any, modelId: string): Promise<SessionTarget | undefined> {
	const registry = ctx?.modelRegistry;
	// ModelRegistry has no getModels(); getAll() is the catalog (configured or
	// not), getAvailable() only authenticated providers (kept for older pi).
	const models: any[] = registry?.getAll?.() ?? registry?.getModels?.() ?? registry?.getAvailable?.() ?? [];
	const model = models.find((m: any) => m.id === modelId || `${m.provider}/${m.id}` === modelId);
	const slash = modelId.indexOf("/");
	const source = model ?? (slash > 0 ? models.find((m: any) => m.provider === modelId.slice(0, slash)) : undefined);
	if (!source) {
		const providers = [...new Set(models.map((m: any) => m.provider))].join(", ") || "none";
		console.error(`[pi-images] configured image model "${modelId}" not found in the model catalog (providers: ${providers})`);
		return undefined;
	}
	const api = String(source.api ?? "openai-completions");
	if (api !== "openai-completions" && !CODEX_APIS.has(api)) {
		console.error(`[pi-images] model "${modelId}" API "${api}" is not supported for image generation`);
		return undefined;
	}
	let apiKey = "";
	let headers: Record<string, string> = {};
	let baseUrl = String(source.baseUrl || "").replace(/\/+$/, "");
	try {
		// Credentials come from getApiKeyAndHeaders() (there is no getAuth() on
		// the registry); it also applies a provider baseUrl override.
		const resolved = await registry?.getApiKeyAndHeaders?.(source);
		if (resolved?.ok) {
			if (resolved.apiKey) apiKey = String(resolved.apiKey);
			if (resolved.headers) headers = { ...resolved.headers };
			if (resolved.baseUrl) baseUrl = String(resolved.baseUrl).replace(/\/+$/, "");
		} else if (resolved && !resolved.ok) {
			console.error(`[pi-images] no credentials for "${source.provider}/${source.id}": ${resolved.error}`);
		}
	} catch (err) {
		console.error("[pi-images] model auth resolution failed:", err);
	}
	return {
		baseUrl,
		apiKey,
		headers,
		api,
		modelId: CODEX_APIS.has(api) ? CODEX_IMAGES_MODEL : String(model?.id ?? modelId),
	};
}

function piAgentDir(): string {
	return process.env.PI_CODING_AGENT_DIR || join(homedir(), ".pi", "agent");
}

export function loadRouterConfig(): RouterConfig {
	const envUrl = process.env.NINE_ROUTER_BASE_URL;
	const envKey = process.env.NINE_ROUTER_API_KEY;

	const configPath = join(piAgentDir(), "9router-config.json");
	let data: any;
	if (existsSync(configPath)) {
		try {
			data = JSON.parse(readFileSync(configPath, "utf-8"));
		} catch (err) {
			console.error("[pi-images] Failed to parse 9router-config.json:", err);
		}
	}
	// These are pi-images' own settings, not the router client's: on a
	// non-9router deployment the file has no baseUrl and they must still be
	// returned, or every generate_image call claims "no image model configured".
	const image: Partial<RouterConfig> = {
		...(data?.imageModel ? { imageModel: String(data.imageModel) } : {}),
		...(data?.imageExtraPrompt !== undefined ? { imageExtraPrompt: String(data.imageExtraPrompt) } : {}),
		...(data?.imageSizes && typeof data.imageSizes === "object" ? { imageSizes: data.imageSizes as Record<string, string> } : {}),
	};

	if (envUrl && envKey) return { baseUrl: envUrl.replace(/\/+$/, ""), apiKey: envKey, ...image };
	if (data?.baseUrl) return { baseUrl: String(data.baseUrl).replace(/\/+$/, ""), apiKey: String(data.apiKey || envKey || ""), ...image };
	return { baseUrl: "http://localhost:20128", apiKey: envKey || "", ...image };
}

/**
 * Discover image models from 9router. Selection precedence:
 * PI_IMAGES_MODEL env > config.imageModel > first discovered model.
 * A configured model wins over discovery even when the catalog does not flag
 * it: 9router marks new image models late (or never), and silently swapping in
 * another model is worse than an error naming the one that was asked for.
 */
export async function resolveImageModel(config: RouterConfig): Promise<string> {
	const envModel = process.env.PI_IMAGES_MODEL;
	if (envModel) return envModel;
	// Trust an explicit pick before fetching the catalog at all.
	if (config.imageModel) return config.imageModel;

	let models: { id: string; capabilities?: { imageOutput?: boolean } }[] = [];
	try {
		const res = await fetch(`${config.baseUrl}/v1/models`, {
			headers: { Authorization: `Bearer ${config.apiKey}` },
			signal: AbortSignal.timeout(10_000),
		});
		if (!res.ok) throw new Error(`HTTP ${res.status}`);
		const data = (await res.json()) as { data?: typeof models };
		models = data.data || [];
	} catch (err) {
		console.error("[pi-images] Model discovery failed:", err);
		return config.imageModel || "";
	}

	const imageModels = models.filter((m) => m.capabilities?.imageOutput).map((m) => m.id);
	if (imageModels.length > 0) return imageModels[0];
	return "";
}

interface OutputPart {
	type: "text" | "image";
	text?: string;
	data?: string;
	mimeType?: string;
}

/** Extract data-URL images and text from an OpenAI-style chat completion message. */
function parseChatImages(message: any): OutputPart[] {
	const parts: OutputPart[] = [];
	if (typeof message?.content === "string" && message.content.trim()) {
		parts.push({ type: "text", text: message.content });
	} else if (Array.isArray(message?.content)) {
		for (const block of message.content) {
			if (block?.type === "text" && block.text) parts.push({ type: "text", text: block.text });
		}
	}
	for (const image of message?.images ?? []) {
		const url = typeof image?.image_url === "string" ? image.image_url : image?.image_url?.url;
		if (!url) continue;
		const match = url.match(/^data:([^;]+);base64,(.+)$/s);
		if (match) parts.push({ type: "image", mimeType: match[1], data: match[2] });
	}
	return parts;
}

/** POST /v1/chat/completions with modalities (OpenRouter-style image output).
 *  `content` is either a plain string (generation) or multimodal parts (edit). */
export async function generateViaChat(
	config: RouterConfig,
	model: string,
	prompt: string | OutputPart[],
	signal?: AbortSignal,
	extraHeaders?: Record<string, string>,
	size?: string,
): Promise<OutputPart[]> {
	const content = typeof prompt === "string" ? prompt : prompt.map((p) =>
		p.type === "image"
				? { type: "image_url", image_url: { url: `data:${p.mimeType};base64,${p.data}` } }
				: { type: "text", text: p.text ?? "" },
	);
	const headers: Record<string, string> = { "Content-Type": "application/json", ...extraHeaders };
	if (config.apiKey) headers.Authorization = `Bearer ${config.apiKey}`;
	const res = await fetch(`${config.baseUrl}/chat/completions`, {
		method: "POST",
		headers,
		body: JSON.stringify({
			model,
			messages: [{ role: "user", content }],
			stream: false,
			modalities: ["image", "text"],
			// Nested (OpenRouter) field — a flat image_size is silently ignored
			// by the providers; 9router passes this through untouched.
			...(size ? { image_config: { image_size: size } } : {}),
		}),
		signal: signal ?? AbortSignal.timeout(REQUEST_TIMEOUT_MS),
	});
	const body = await res.json();
	if (!res.ok) {
		const msg = body?.error?.message || `HTTP ${res.status}`;
		throw new Error(msg);
	}
	const parts = parseChatImages(body?.choices?.[0]?.message);
	if (!parts.some((p) => p.type === "image")) {
		throw new Error(parts[0]?.text || "response contained no image");
	}
	return parts;
}

/** Images API URL: baseUrls here already end in /v1 (pi model convention, and
 *  the 9router target appends it), so only a bare host still needs the prefix. */
export function imagesApiUrl(baseUrl: string): string {
	const root = baseUrl.replace(/\/+$/, "");
	return `${/\/v1$/.test(root) ? root : `${root}/v1`}/images/generations`;
}

/** Images-API reply items -> parts (shared by the platform and codex images
 *  endpoints: both answer { data: [{ b64_json } | { url }] }). */
function partsFromImageData(items: any[]): OutputPart[] {
	const parts: OutputPart[] = [];
	for (const item of items) {
		if (item?.b64_json) parts.push({ type: "image", mimeType: "image/png", data: item.b64_json });
		else if (item?.url) parts.push({ type: "text", text: `![generated image](${item.url})` });
	}
	if (!parts.length) throw new Error("response contained no image");
	return parts;
}

/** Fallback: POST /v1/images/generations (b64_json response format).
 *  GPT Image models reject `response_format` (they always answer b64_json), so
 *  a rejection naming that parameter is retried once without it. */
export async function generateViaImagesApi(
	config: RouterConfig,
	model: string,
	prompt: string,
	signal?: AbortSignal,
	extraHeaders?: Record<string, string>,
	size?: string,
): Promise<OutputPart[]> {
	const headers: Record<string, string> = { "Content-Type": "application/json", ...extraHeaders };
	if (config.apiKey) headers.Authorization = `Bearer ${config.apiKey}`;
	const send = (withFormat: boolean) =>
		fetch(imagesApiUrl(config.baseUrl), {
			method: "POST",
			headers,
			body: JSON.stringify({
				model,
				prompt,
				n: 1,
				...(withFormat ? { response_format: "b64_json" } : {}),
				...(size ? { size } : {}),
			}),
			signal: signal ?? AbortSignal.timeout(REQUEST_TIMEOUT_MS),
		});
	let res = await send(true);
	let body = await res.json();
	if (!res.ok && /response_format/i.test(body?.error?.message ?? "")) {
		res = await send(false);
		body = await res.json();
	}
	if (!res.ok) throw new Error(body?.error?.message || `HTTP ${res.status}`);
	return partsFromImageData(body?.data ?? []);
}

/** Codex subscription image endpoint: generate, or edit when images are given. */
export function codexImagesUrl(baseUrl: string, edit: boolean): string {
	return `${baseUrl.replace(/\/+$/, "")}/codex/images/${edit ? "edits" : "generations"}`;
}

/** chatgpt-account-id routing hint, carried inside the OAuth access token. */
export function chatgptAccountId(token: string): string | undefined {
	try {
		const claims = JSON.parse(Buffer.from(token.split(".")[1] ?? "", "base64url").toString("utf8"));
		const id = claims?.["https://api.openai.com/auth"]?.chatgpt_account_id;
		return typeof id === "string" && id ? id : undefined;
	} catch {
		return undefined;
	}
}

/** ChatGPT/Codex subscription image generation (quota of the signed-in plan,
 *  no API key). Body/headers follow the Codex contract: the backend selects
 *  the image model, size and quality for images transport requests. */
export async function generateViaCodexImages(
	target: SessionTarget,
	prompt: string | OutputPart[],
	signal?: AbortSignal,
	extraHeaders?: Record<string, string>,
): Promise<OutputPart[]> {
	// The prompt string carries extra instructions for edits, so join text parts.
	const content = typeof prompt === "string" ? [{ type: "text" as const, text: prompt }] : prompt;
	const text = content
		.filter((p) => p.type === "text" && p.text)
		.map((p) => p.text)
		.join("\n\n");
	const images = content.filter((p) => p.type === "image" && p.data);
	const headers: Record<string, string> = {
		"Content-Type": "application/json",
		accept: "application/json",
		originator: "pi",
		"OpenAI-Beta": "responses=experimental",
		"x-codex-image-turn-id": randomUUID(),
		...extraHeaders,
		...target.headers,
	};
	if (target.apiKey) {
		headers.Authorization = `Bearer ${target.apiKey}`;
		const accountId = chatgptAccountId(target.apiKey);
		if (accountId) headers["chatgpt-account-id"] = accountId;
	}
	const res = await fetch(codexImagesUrl(target.baseUrl, images.length > 0), {
		method: "POST",
		headers,
		body: JSON.stringify({
			prompt: text,
			background: images.length ? "auto" : "opaque",
			model: CODEX_IMAGES_MODEL,
			quality: "auto",
			size: "auto",
			...(images.length
				? { images: images.map((i) => ({ image_url: `data:${i.mimeType};base64,${i.data}` })) }
				: {}),
		}),
		signal: signal ?? AbortSignal.timeout(REQUEST_TIMEOUT_MS),
	});
	const body = await res.json();
	if (!res.ok) throw new Error(body?.error?.message || body?.detail || `HTTP ${res.status}`);
	return partsFromImageData(body?.data ?? []);
}

export default function (pi: ExtensionAPI) {
	if (STREAM_FIX_ENABLED) {
		// Global wire-level interception: works for every provider/router and
		// every pi version, no provider re-registration (which used to pin a
		// vendored 0.85.x pi-ai stream and break tools on pi >= 0.86).
		installStreamFix();
	}

	/**
	 * Save generated/edited images to disk and surface them to the dashboard.
	 * IMPORTANT: image base64 must NEVER be returned in tool result content —
	 * it would enter the LLM context and be re-sent on every subsequent
	 * request (multi-100K-token blowup). We persist to disk, emit an
	 * 'image_saved' custom entry (dashboard renders it as an image card),
	 * and return text-only content to the model.
	 */
	const persistImages = (images: { data: string; mimeType: string }[], prefix: string): string[] => {
		const savedPaths: string[] = [];
		if (images.length === 0) return savedPaths;
		// Per-user env dir (multi-user service): ~/.autere/pi-envs/<user>/images
		const dir = join(piAgentDir(), "images");
		mkdirSync(dir, { recursive: true });
		for (const [i, img] of images.entries()) {
			const ext = img.mimeType.split("/")[1]?.replace("jpeg", "jpg") || "png";
			// randomBytes suffix: parallel calls can share one ms timestamp
			const file = join(dir, `${prefix}-${Date.now()}-${randomBytes(4).toString("hex")}-${i + 1}.${ext}`);
			writeFileSync(file, Buffer.from(img.data, "base64"));
			savedPaths.push(file);
			// Announce to the dashboard: the img url hits autere's own
			// /api/images/generated/<name> route (env-scoped, not shared).
			try {
				const name = basename(file);
				pi.appendEntry("image_saved", { name, mimeType: img.mimeType, path: file });
			} catch (err: any) {
				console.error("[pi-images] failed to publish image to uploads:", err?.message || err);
			}
		}
		return savedPaths;
	};

	pi.registerTool({
		name: "generate_image",
		label: "Generate Image",
		description:
			"Generate an image from a text prompt using an image-generation model " +
			"(9router, or the provider of the configured image model). Use when the " +
			"user asks to draw, create, or generate a " +
			"picture. Write a detailed, descriptive prompt for best results. " +
			"The generated image is rendered to the user automatically in autere — " +
			"do NOT also save_file it (that shows it twice). save_file only when the " +
			"user asks for it at a specific path.",
		parameters: Type.Object({
			prompt: Type.String({ description: "Detailed description of the image to generate" }),
			size: Type.Optional(
				Type.String({
					description:
						'Resolution: "1K", "2K" or "4K". Omit to use the default configured for this model ' +
						"in Settings -> Images (otherwise the model's own default).",
				}),
			),
		}),
		async execute(_toolCallId, params, signal, onUpdate, ctx) {
			const is9router = (ctx?.model?.provider ?? "9router") === "9router";
			const config = loadRouterConfig();
			let session: SessionTarget | undefined;
			if (is9router) {
				if (!config.apiKey) {
					return {
						content: [{ type: "text", text: "Error: no API key configured for 9router (9router-config.json)." }],
						details: {},
					};
				}
			} else {
				if (!config.imageModel) {
					return {
						content: [{ type: "text", text: "Error: no image model configured. Set it in Settings -> Images (provider is not 9router — no auto-discovery)." }],
						details: {},
					};
				}
				session = await resolveUserModelTarget(ctx, config.imageModel);
				if (!session) {
					return {
						content: [{ type: "text", text: `Error: image model "${config.imageModel}" not found in the model catalog (or its auth is unresolvable). Check Settings -> Images.` }],
						details: {},
					};
				}
			}

			const model = is9router ? await resolveImageModel(config) : session!.modelId;
			const codex = !is9router && CODEX_APIS.has(session!.api);
			if (!model) {
				return {
					content: [
						{
							type: "text",
							text: "Error: no image-generation model available on 9router. " +
								"Set an image model in Settings -> Images, or add an upstream with capabilities.imageOutput.",
						},
					],
					details: {},
				};
			}

			// A size the provider cannot take is a caller mistake, not a reason to
			// silently generate at the model default.
			if (params.size !== undefined && !normalizeImageSize(params.size)) {
				return {
					content: [{ type: "text", text: `Error: unsupported size "${params.size}". Use 1K, 2K or 4K, or omit it.` }],
					details: { model },
				};
			}
			// The codex images contract fixes size and quality ("auto"): the
			// backend decides, so a requested 1K/2K/4K is deliberately dropped.
			const size = codex ? undefined : resolveImageSize(config, model, params.size);
			onUpdate?.({ content: [{ type: "text", text: `Generating image with ${model}${size ? ` at ${size}` : ""}…` }], details: {} });

			// 9router's config baseUrl has no /v1 (its client adds it); session
			// model baseUrls already end in /v1 (pi-ai convention).
			const target = is9router
				? { ...config, baseUrl: `${config.baseUrl.replace(/\/+$/, "")}/v1` }
				: { baseUrl: session!.baseUrl, apiKey: session!.apiKey };
			let parts: OutputPart[];
			try {
				if (codex) {
					parts = await generateViaCodexImages(session!, params.prompt, signal, session!.headers);
				} else {
					try {
						parts = await generateViaChat(target as RouterConfig, model, params.prompt, signal, session?.headers, size);
					} catch (chatErr: any) {
						if (signal?.aborted) throw chatErr;
						console.error("[pi-images] chat/modality path failed, trying images API:", chatErr?.message || chatErr);
						parts = await generateViaImagesApi(target as RouterConfig, model, params.prompt, signal, session?.headers, size);
					}
				}
			} catch (err: any) {
				console.error("[pi-images] Image generation failed:", err);
				return {
					content: [{ type: "text", text: `Error generating image: ${err?.message || err}` }],
					details: { model },
				};
			}

			const images = parts.filter((p) => p.type === "image");
			const text = parts
				.filter((p) => p.type === "text" && p.text)
				.map((p) => p.text)
				.join("\n")
				.trim();

			// Text-only result: images go to disk + dashboard entry, never into
			// LLM context (ponytail: ceiling is that the model can't see its own
			// output image; add a downscaled preview block only if ever needed).
			const savedPaths = persistImages(images, "gen");
			const content: any[] = [];
			if (savedPaths.length > 0) content.push({ type: "text", text: `Saved to: ${savedPaths.join(", ")}` });
			if (text) content.push({ type: "text", text });
			if (content.length === 0) content.push({ type: "text", text: "Image generated." });

			return {
				content,
				details: { model, ...(size ? { size } : {}), imageCount: images.length, savedPaths },
			};
		},
	});

	pi.registerTool({
		name: "edit_image",
		label: "Edit Image",
		description:
			"Edit existing image(s) based on a text instruction using an image-editing " +
			"model (9router, or the provider of the configured image model). Provide " +
			"1-4 image file paths (absolute, or relative " +
			"to the current working directory) and describe the change, e.g. 'make the " +
			"sky sunset orange' or 'remove the person on the left'. Use for edits to " +
			"generated or uploaded images; use generate_image for purely new images. " +
			"The edited image is rendered to the user automatically in autere — " +
			"do NOT also save_file it (that shows it twice).",
		parameters: Type.Object({
			paths: Type.Array(Type.String(), {
				description: "Paths of the image file(s) to edit (1-4 images)",
				minItems: 1,
				maxItems: 4,
			}),
			prompt: Type.String({ description: "Description of the edit to apply" }),
		}),
		async execute(_toolCallId, params, signal, onUpdate, ctx) {
			const is9router = (ctx?.model?.provider ?? "9router") === "9router";
			const config = loadRouterConfig();
			let session: SessionTarget | undefined;
			if (is9router) {
				if (!config.apiKey) {
					return {
						content: [{ type: "text", text: "Error: no API key configured for 9router (9router-config.json)." }],
						details: {},
					};
				}
			} else {
				if (!config.imageModel) {
					return {
						content: [{ type: "text", text: "Error: no image model configured. Set it in Settings -> Images (provider is not 9router — no auto-discovery)." }],
						details: {},
					};
				}
				session = await resolveUserModelTarget(ctx, config.imageModel);
				if (!session) {
					return {
						content: [{ type: "text", text: `Error: image model "${config.imageModel}" not found in the model catalog (or its auth is unresolvable). Check Settings -> Images.` }],
						details: {},
					};
				}
			}

			const model = is9router ? await resolveImageModel(config) : session!.modelId;
			const codex = !is9router && CODEX_APIS.has(session!.api);
			if (!model) {
				return {
					content: [{ type: "text", text: "Error: no image-generation model available on 9router." }],
					details: {},
				};
			}

			// Read + validate input images
			const extra = extraPrompt(config);
			const parts: OutputPart[] = [{ type: "text", text: extra ? `${params.prompt}\n\n${extra}` : params.prompt }];
			try {
				for (const p of params.paths) {
					const file = resolvePath(p);
					const stat = statSync(file);
					if (stat.size > MAX_IMAGE_EDIT_BYTES) {
						return { content: [{ type: "text", text: `Error: "${p}" is too large (max 8 MB).` }], details: {} };
					}
					const ext = extname(file).toLowerCase().replace(".", "");
					const mime = ext === "jpg" ? "image/jpeg" : ext === "svg" ? "image/svg+xml" : `image/${ext || "png"}`;
					parts.push({ type: "image", data: readFileSync(file).toString("base64"), mimeType: mime });
				}
			} catch (err: any) {
				return { content: [{ type: "text", text: `Error reading image: ${err?.message || err}` }], details: {} };
			}

			onUpdate?.({ content: [{ type: "text", text: `Editing image with ${model}…` }], details: {} });

			let parts_out: OutputPart[];
			try {
				if (codex) {
					parts_out = await generateViaCodexImages(session!, parts, signal, session!.headers);
				} else {
					const target = is9router
						? { ...config, baseUrl: `${config.baseUrl.replace(/\/+$/, "")}/v1` }
						: { baseUrl: session!.baseUrl, apiKey: session!.apiKey };
					parts_out = await generateViaChat(target as RouterConfig, model, parts, signal, session?.headers);
				}
			} catch (err: any) {
				if (signal?.aborted) throw err;
				console.error("[pi-images] Image edit failed:", err);
				return {
					content: [{ type: "text", text: `Error editing image: ${err?.message || err}` }],
					details: { model },
				};
			}

			const images = parts_out.filter((p) => p.type === "image");
			const text = parts_out
				.filter((p) => p.type === "text" && p.text)
				.map((p) => p.text)
				.join("\n")
				.trim();

			const savedPaths = persistImages(images, "edit");
			const content: any[] = [];
			if (savedPaths.length > 0) content.push({ type: "text", text: `Saved to: ${savedPaths.join(", ")}` });
			if (text) content.push({ type: "text", text });
			if (content.length === 0) content.push({ type: "text", text: "Image edited." });

			return {
				content,
				details: { model, imageCount: images.length, savedPaths },
			};
		},
	});
}
