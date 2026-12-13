import assert from "node:assert/strict";
import { test } from "node:test";
import { createWorker } from "../src/worker.js";

const SECRET = "test-secret-0123456789abcdef";
const ENV = { CANVAS_BASE_URL: "https://canvas.example.edu", CANVAS_API_TOKEN: "t", MCP_SECRET: SECRET };
const BASE = "https://canvas-mcp.example.workers.dev";

const canvasCalls = [];
const worker = createWorker({
	fetchImpl: async (url, init) => {
		canvasCalls.push({ url, method: init?.method ?? "GET" });
		return Response.json([{ id: 42, name: "Intro to Testing", course_code: "TST 101", term: { name: "Fall" } }]);
	},
	logger: { error() {} },
});

/** Sends one JSON-RPC message to the MCP endpoint and returns the parsed result. */
async function rpc(method, params = {}) {
	const res = await worker.fetch(
		new Request(`${BASE}/${SECRET}/mcp`, {
			method: "POST",
			headers: { "Content-Type": "application/json", Accept: "application/json, text/event-stream" },
			body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }),
		}),
		ENV,
	);
	assert.equal(res.status, 200);
	const text = await res.text();
	const payload = text.startsWith("{") ? text : text.split("\n").find((l) => l.startsWith("data:")).slice(5);
	return JSON.parse(payload).result;
}

test("worker health check responds without auth", async () => {
	const res = await worker.fetch(new Request(`${BASE}/healthz`), ENV);
	assert.equal(res.status, 200);
	assert.equal(await res.text(), "ok");
});

test("worker: wrong secret and unknown paths look identical", async () => {
	const wrong = await worker.fetch(new Request(`${BASE}/not-the-secret/mcp`, { method: "POST" }), ENV);
	const unknown = await worker.fetch(new Request(`${BASE}/anything`), ENV);
	assert.equal(wrong.status, 404);
	assert.equal(unknown.status, 404);
	assert.equal(await wrong.text(), await unknown.text());
});

test("worker refuses every request when configuration is invalid", async () => {
	const errors = [];
	const misconfigured = createWorker({ logger: { error: (msg) => errors.push(msg) } });
	const res = await misconfigured.fetch(new Request(`${BASE}/healthz`), { ...ENV, MCP_SECRET: "short" });
	assert.equal(res.status, 500);
	assert.doesNotMatch(await res.text(), /MCP_SECRET/);
	assert.match(errors[0], /MCP_SECRET/);
});

test("worker lists all 26 tools", async () => {
	const { tools } = await rpc("tools/list");
	assert.equal(tools.length, 26);
});

test("worker tool calls reach Canvas with GET only", async () => {
	canvasCalls.length = 0;
	const result = await rpc("tools/call", { name: "list_courses", arguments: {} });
	assert.equal(result.isError, undefined);
	assert.deepEqual(JSON.parse(result.content[0].text), [{ id: 42, name: "Intro to Testing", code: "TST 101", term: "Fall" }]);
	assert.ok(canvasCalls.length > 0);
	assert.ok(canvasCalls.every((c) => c.method === "GET" && c.url.startsWith("https://canvas.example.edu/")));
});
