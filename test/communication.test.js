import assert from "node:assert/strict";
import { test } from "node:test";
import { z } from "zod";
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
async function getDiscussion(entries, args = {}) {
	const tool = discussionTool(() => Response.json({ participants: [{ id: 1, display_name: "Sam Student" }], view: entries }));
	const result = await tool.handler({ course_id: 1, topic_id: 2, ...args });
	assert.equal(result.isError, undefined);
	return JSON.parse(result.content[0].text);
}

/** Reads a whole thread by following next_offset from page to page. */
async function readAllPages(entries) {
	const pages = [];
	let offset = 0;
	do {
		assert.ok(pages.length < 50, "paging should finish");
		pages.push(await getDiscussion(entries, { offset }));
		offset = pages.at(-1).next_offset;
	} while (pages.at(-1).replies_truncated);
	return pages;
}

/** Builds `count` invented replies, each carrying `nested` replies of its own. Every message is unique. */
function thread(count, nested = 0, prefix = "") {
	return Array.from({ length: count }, (_, i) => ({
		id: `${prefix}${i}`,
		user_id: 1,
		created_at: "2026-01-01T00:00:00Z",
		message: `<p>Reply ${prefix}${i}</p>`,
		replies: nested ? thread(nested, 0, `${prefix}${i}.`) : undefined,
	}));
}

/** Counts replies at every level of a returned tree. */
const countReplies = (replies = []) => replies.reduce((n, r) => n + 1 + countReplies(r.replies), 0);

/** Messages of a returned tree in reading order. */
const messagesOf = (replies = []) => replies.flatMap((r) => [r.message, ...messagesOf(r.replies)]);

/** The messages an invented thread should produce, in reading order. */
const expectedMessages = (entries = []) => entries.flatMap((e) => [`Reply ${e.id}`, ...expectedMessages(e.replies)]);

test("get_discussion flags a thread longer than the reply limit", async () => {
	const data = await getDiscussion(thread(MAX_DISCUSSION_REPLIES + 1));
	assert.equal(data.replies.length, MAX_DISCUSSION_REPLIES);
	assert.equal(data.replies_truncated, true);
	assert.equal(data.next_offset, MAX_DISCUSSION_REPLIES);
	assert.equal(data.replies_total, MAX_DISCUSSION_REPLIES + 1);
});

test("get_discussion leaves the flag false for a complete thread", async () => {
	const small = await getDiscussion(thread(3, 2));
	assert.equal(countReplies(small.replies), 9);
	assert.equal(small.replies_total, 9);
	assert.equal(small.replies_truncated, false);
	assert.equal("next_offset" in small, false);
	assert.equal(small.replies[0].author, "Sam Student");
	assert.deepEqual(messagesOf(small.replies), expectedMessages(thread(3, 2)));

	const exactlyAtLimit = await getDiscussion(thread(MAX_DISCUSSION_REPLIES));
	assert.equal(exactlyAtLimit.replies.length, MAX_DISCUSSION_REPLIES);
	assert.equal(exactlyAtLimit.replies_truncated, false);
});

test("get_discussion keeps a top-level reply and the replies under it on one page", async () => {
	// Conversations of 4 do not divide the page size, so a fixed cut would land inside one.
	const entries = thread(40, 3);
	const whole = Math.floor(MAX_DISCUSSION_REPLIES / 4);
	const first = await getDiscussion(entries);
	assert.equal(first.replies.length, whole);
	assert.ok(first.replies.every((r) => r.replies.length === 3));
	assert.equal(first.replies_truncated, true);
	assert.equal(first.next_offset, whole * 4);
	assert.equal(first.replies_total, 160);

	const second = await getDiscussion(entries, { offset: first.next_offset });
	assert.equal(second.replies.length, 40 - whole);
	assert.ok(second.replies.every((r) => r.replies.length === 3 && !("in_reply_to" in r)));
	assert.equal(second.replies_truncated, false);
});

test("following next_offset reads every reply exactly once, in order", async () => {
	for (const entries of [thread(40, 3), thread(MAX_DISCUSSION_REPLIES + 1), thread(2, MAX_DISCUSSION_REPLIES + 50)]) {
		const pages = await readAllPages(entries);
		assert.ok(pages.length > 1);
		assert.ok(pages.every((p) => countReplies(p.replies) <= MAX_DISCUSSION_REPLIES));
		assert.deepEqual(pages.flatMap((p) => messagesOf(p.replies)), expectedMessages(entries));
		assert.equal("next_offset" in pages.at(-1), false);
	}
});

test("get_discussion splits a conversation longer than a page and says whose reply continues", async () => {
	const entries = thread(1, MAX_DISCUSSION_REPLIES + 50);
	const first = await getDiscussion(entries);
	assert.equal(first.replies.length, 1);
	assert.equal(countReplies(first.replies), MAX_DISCUSSION_REPLIES);
	assert.equal(first.next_offset, MAX_DISCUSSION_REPLIES);

	const second = await getDiscussion(entries, { offset: first.next_offset });
	assert.equal(second.replies.length, 51);
	assert.ok(second.replies.every((r) => r.in_reply_to === "Sam Student"));
	assert.equal(second.replies_truncated, false);
});

test("get_discussion returns an empty page for an offset past the end", async () => {
	const data = await getDiscussion(thread(3), { offset: 10 });
	assert.deepEqual(data.replies, []);
	assert.equal(data.replies_total, 3);
	assert.equal(data.replies_truncated, false);
});

test("get_discussion omits the paging fields when replies are unavailable", async () => {
	const tool = discussionTool(() => new Response("must post first", { status: 403, statusText: "Forbidden" }));
	const data = JSON.parse((await tool.handler({ course_id: 1, topic_id: 2 })).content[0].text);
	assert.equal(data.replies, undefined);
	for (const field of ["replies_truncated", "replies_total", "next_offset"]) assert.equal(field in data, false, field);
	assert.match(data.replies_unavailable, /403/);
});

test("get_discussion description explains the limit and how to read on", () => {
	const { description } = discussionTool(() => Response.json({})).config;
	assert.match(description, new RegExp(`up to ${MAX_DISCUSSION_REPLIES} replies per call`));
	assert.match(description, /replies_truncated/);
	assert.match(description, /next_offset/);
	assert.doesNotMatch(description, /full thread/);
});

test("get_discussion offset is optional and must be a non-negative integer", () => {
	const schema = z.object(discussionTool(() => Response.json({})).config.inputSchema);
	assert.equal(schema.parse({ course_id: 1, topic_id: 2 }).offset, 0);
	assert.equal(schema.safeParse({ course_id: 1, topic_id: 2, offset: 150 }).success, true);
	assert.equal(schema.safeParse({ course_id: 1, topic_id: 2, offset: -1 }).success, false);
	assert.equal(schema.safeParse({ course_id: 1, topic_id: 2, offset: 1.5 }).success, false);
});
