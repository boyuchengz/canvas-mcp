import assert from "node:assert/strict";
import { test } from "node:test";
import { createCanvasClient } from "../src/canvas.js";
import { MAX_DISCUSSION_REPLIES, registerCommunicationTools } from "../src/tools/communication.js";

/** Registers the communication tools against a fake Canvas serving one invented discussion. */
function discussionTool(viewResponse) {
	const fetchImpl = async (url) =>
		new URL(url).pathname.endsWith("/view")
			? viewResponse()
			: Response.json({ title: "Week 1 introductions", message: "<p>Say hello.</p>" });
	const canvas = createCanvasClient({ baseUrl: "https://canvas.example.edu", token: "t", userAgent: "test", fetchImpl });
	const tools = new Map();
	registerCommunicationTools({ registerTool: (name, config, handler) => tools.set(name, { config, handler }) }, canvas);
	return tools.get("get_discussion");
}

/** Calls get_discussion on a thread made of the given entries and returns the parsed result. */
async function getDiscussion(entries) {
	const tool = discussionTool(() => Response.json({ participants: [{ id: 1, display_name: "Sam Student" }], view: entries }));
	const result = await tool.handler({ course_id: 1, topic_id: 2 });
	assert.equal(result.isError, undefined);
	return JSON.parse(result.content[0].text);
}

/** Builds `count` invented replies, each carrying `nested` replies of its own. */
function thread(count, nested = 0) {
	return Array.from({ length: count }, (_, i) => ({
		id: i,
		user_id: 1,
		created_at: "2026-01-01T00:00:00Z",
		message: `<p>Reply ${i}</p>`,
		replies: nested ? thread(nested) : undefined,
	}));
}

/** Counts replies at every level of a returned tree. */
const countReplies = (replies = []) => replies.reduce((n, r) => n + 1 + countReplies(r.replies), 0);

test("get_discussion flags a thread longer than the reply limit", async () => {
	const data = await getDiscussion(thread(MAX_DISCUSSION_REPLIES + 1));
	assert.equal(data.replies.length, MAX_DISCUSSION_REPLIES);
	assert.equal(data.replies_truncated, true);
});

test("get_discussion leaves the flag false for a complete thread", async () => {
	const small = await getDiscussion(thread(3, 2));
	assert.equal(countReplies(small.replies), 9);
	assert.equal(small.replies_truncated, false);
	assert.equal(small.replies[0].author, "Sam Student");

	const exactlyAtLimit = await getDiscussion(thread(MAX_DISCUSSION_REPLIES));
	assert.equal(exactlyAtLimit.replies.length, MAX_DISCUSSION_REPLIES);
	assert.equal(exactlyAtLimit.replies_truncated, false);
});

test("get_discussion flags nested replies that were left out", async () => {
	// Every top-level reply fits, so the cut falls inside the nested replies.
	const data = await getDiscussion(thread(MAX_DISCUSSION_REPLIES - 50, 2));
	assert.equal(data.replies.length, MAX_DISCUSSION_REPLIES - 50);
	assert.equal(countReplies(data.replies), MAX_DISCUSSION_REPLIES);
	assert.equal(data.replies_truncated, true);
});

test("get_discussion omits the flag when replies are unavailable", async () => {
	const tool = discussionTool(() => new Response("must post first", { status: 403, statusText: "Forbidden" }));
	const data = JSON.parse((await tool.handler({ course_id: 1, topic_id: 2 })).content[0].text);
	assert.equal(data.replies, undefined);
	assert.equal("replies_truncated" in data, false);
	assert.match(data.replies_unavailable, /403/);
});

test("get_discussion description states the reply limit", () => {
	const { description } = discussionTool(() => Response.json({})).config;
	assert.match(description, new RegExp(`up to ${MAX_DISCUSSION_REPLIES} replies`));
	assert.match(description, /replies_truncated/);
	assert.doesNotMatch(description, /full thread/);
});
