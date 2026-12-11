// Run: npx tsx smoke-test.mjs  (from extras/pi-images)
// Asserts scrubFetch behavior: passthrough perf, structural image detection,
// fresh-image demotion, eviction, reasoning_effort scrub; and image model
// selection (a configured model wins over discovery).
import assert from "node:assert";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { scrubFetch, resolveImageModel, resolveImageSize, generateViaChat, loadRouterConfig, imagesApiUrl } from "./index.ts";

const origFetch = globalThis.fetch;
let captured;
globalThis.fetch = async (url, init) => {
	captured = { url, init };
	const outStream = JSON.parse(init.body).stream === false;
	const payload = outStream
		? JSON.stringify({ id: "1", choices: [{ message: { content: "hi" }, finish_reason: "stop" }], usage: {} })
		: 'data: {"choices":[{"delta":{},"finish_reason":"stop"}]}\n\ndata: [DONE]\n\n';
	return new Response(payload, {
		status: 200,
		headers: { "content-type": outStream ? "application/json" : "text/event-stream" },
	});
};
const img = () => ({ type: "image_url", image_url: { url: "data:image/png;base64,AAAA" } });
const call = (body) =>
	scrubFetch("https://9r/v1/chat/completions", {
		method: "POST",
		headers: { "content-type": "application/json", authorization: "Bearer x" },
		body: JSON.stringify(body),
	});

try {
	// 1. Text-only history whose text CONTAINS the literal "image_url": must
	// pass through untouched (identity!) and keep streaming.
	const b1 = {
		stream: true,
		messages: [{ role: "user", content: [{ type: "text", text: 'the field is "image_url" in openai format' }] }],
	};
	let r = await call(b1);
	assert.strictEqual(captured.init.body, JSON.stringify(b1), "text-only body must pass through unmodified");
	assert.strictEqual(JSON.parse(captured.init.body).stream, true, "no bogus demotion from text match");

	// 2. Fresh image (newest tool-result batch): demote this one request.
	const b2 = {
		stream: true,
		messages: [
			{ role: "user", content: [{ type: "text", text: "look" }] },
			{ role: "assistant", content: "reading" },
			{ role: "user", content: [{ type: "text", text: "Attached image(s) from tool result:" }, img()] },
		],
	};
	r = await call(b2);
	assert.strictEqual(JSON.parse(captured.init.body).stream, false, "fresh image demotes request");
	assert.ok(captured.init.body.includes("image_url"), "fresh image still present");
	assert.strictEqual(r.headers.get("content-type"), "text/event-stream", "JSON re-served as SSE");

	// 3. Evicted image + text message containing '"image_url"' literal:
	// image becomes a note, request keeps streaming (the original-bug case).
	const b3 = {
		stream: true,
		messages: [
			{ role: "user", content: [{ type: "text", text: "Attached image(s) from tool result:" }, img()] },
			{ role: "assistant", content: "seen it" },
			{ role: "user", content: [{ type: "text", text: 'next question about "image_url" parts' }] },
		],
	};
	r = await call(b3);
	const p3 = JSON.parse(captured.init.body);
	assert.strictEqual(p3.stream, true, "evicted image must not demote");
	assert.ok(
	!p3.messages.some((m) => Array.isArray(m.content) && m.content.some((p) => p?.type === "image_url")),
	"no image_url parts on wire",
);
	assert.ok(p3.messages[0].content.some((p) => p.text?.startsWith("[image removed from context")), "note present");
	assert.ok(captured.init.body !== JSON.stringify(b3), "mutated body re-serialized");

	// 4. reasoning_effort:"none" scrub still applies without images.
	const b4 = {
		stream: true,
		reasoning_effort: "none",
		messages: [{ role: "user", content: [{ type: "text", text: "hi" }] }],
	};
	await call(b4);
	const p4 = JSON.parse(captured.init.body);
	assert.ok(!("reasoning_effort" in p4), "reasoning_effort scrubbed");
	assert.strictEqual(p4.stream, true);

	// 5. A configured image model wins even when the catalog does not flag it:
	// 9router lists new image models late, so discovery must not override a pick.
	const chatStub = globalThis.fetch;
	globalThis.fetch = async () =>
		new Response(JSON.stringify({ data: [{ id: "openrouter/other", capabilities: { imageOutput: true } }] }), {
			status: 200,
			headers: { "content-type": "application/json" },
		});
	assert.strictEqual(
		await resolveImageModel({ baseUrl: "https://9r", apiKey: "x", imageModel: "openrouter/google/gemini-nano-banana-3" }),
		"openrouter/google/gemini-nano-banana-3",
		"configured model must not be swapped for a discovered one",
	);
	assert.strictEqual(
		await resolveImageModel({ baseUrl: "https://9r", apiKey: "x" }),
		"openrouter/other",
		"discovery still picks an image-capable model when nothing is configured",
	);
	globalThis.fetch = chatStub;

	// 6. Size: explicit arg > per-model default > none; junk never reaches the wire.
	const cfg = { baseUrl: "https://9r", apiKey: "x", imageSizes: { "openrouter/nano": "4K" } };
	assert.strictEqual(resolveImageSize(cfg, "openrouter/nano", "2k"), "2K", "explicit size wins, case-insensitive");
	assert.strictEqual(resolveImageSize(cfg, "openrouter/nano"), "4K", "per-model default applies");
	assert.strictEqual(resolveImageSize(cfg, "openrouter/other"), undefined, "no entry, no size");
	assert.strictEqual(resolveImageSize(cfg, "openrouter/nano", "ultra"), "4K", "junk falls back to the configured default");
	assert.strictEqual(resolveImageSize({ baseUrl: "", apiKey: "" }, "m", "1024x1536"), undefined, "pixel dims are not sizes");

	// 7. The request carries the nested field the providers actually read.
	globalThis.fetch = async (url, init) => {
		captured = { url, init };
		return new Response(
			JSON.stringify({ choices: [{ message: { images: [{ image_url: { url: "data:image/png;base64,AAAA" } }] } }] }),
			{ status: 200, headers: { "content-type": "application/json" } },
		);
	};
	await generateViaChat({ baseUrl: "https://9r/v1", apiKey: "x" }, "openrouter/nano", "prompt", undefined, undefined, "4K");
	assert.deepStrictEqual(JSON.parse(captured.init.body).image_config, { image_size: "4K" }, "size rides in image_config");
	await generateViaChat({ baseUrl: "https://9r/v1", apiKey: "x" }, "openrouter/nano", "prompt");
	assert.ok(!("image_config" in JSON.parse(captured.init.body)), "no image_config when no size is set");

	// 8. Image settings belong to pi-images, not the router client: a config
	// file without baseUrl (non-9router deployment) must still yield them.
	const envDir = mkdtempSync(join(tmpdir(), "pi-images-"));
	const saved = ["PI_CODING_AGENT_DIR", "NINE_ROUTER_BASE_URL", "NINE_ROUTER_API_KEY"].map((k) => [k, process.env[k]]);
	delete process.env.NINE_ROUTER_BASE_URL;
	delete process.env.NINE_ROUTER_API_KEY;
	process.env.PI_CODING_AGENT_DIR = envDir;
	try {
		writeFileSync(join(envDir, "9router-config.json"), JSON.stringify({ imageModel: "other/gpt-image-x", imageSizes: { "other/gpt-image-x": "2K" } }));
		const loaded = loadRouterConfig();
		assert.strictEqual(loaded.imageModel, "other/gpt-image-x", "imageModel read without a router baseUrl");
		assert.deepStrictEqual(loaded.imageSizes, { "other/gpt-image-x": "2K" }, "imageSizes read without a router baseUrl");
	} finally {
		for (const [k, v] of saved) {
			if (v === undefined) delete process.env[k];
			else process.env[k] = v;
		}
		rmSync(envDir, { recursive: true, force: true });
	}

	// 9. Images API URL: no duplicated /v1 when the baseUrl already has it
	// (pi model baseUrls and the 9router target do).
	assert.strictEqual(imagesApiUrl("https://9r/v1"), "https://9r/v1/images/generations", "no /v1/v1");
	assert.strictEqual(imagesApiUrl("https://9r/v1/"), "https://9r/v1/images/generations", "trailing slash tolerated");
	assert.strictEqual(imagesApiUrl("https://api.example.com"), "https://api.example.com/v1/images/generations", "bare host gets /v1");

	console.log("smoke-test: all 9 cases OK");} finally {
	globalThis.fetch = origFetch;
}
