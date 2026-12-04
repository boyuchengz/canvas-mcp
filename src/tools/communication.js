import { z } from "zod";
import { htmlToText } from "../text.js";
import { DAY_MS, activeCourseIds, readOnly, run } from "./shared.js";

/** Upper bound on discussion replies returned per call, to keep responses a sensible size. */
export const MAX_DISCUSSION_REPLIES = 150;

/** Lists a reply tree in reading order: each reply, then the replies nested under it. */
function flattenReplies(entries, parent = -1, top = -1, out = []) {
	for (const entry of entries ?? []) {
		const index = out.length;
		const thread = top === -1 ? index : top;
		out.push({ entry, parent, thread });
		flattenReplies(entry.replies, index, thread, out);
	}
	return out;
}

/**
 * Picks the range of one page: up to `limit` replies from `offset`. The page stops at
 * the start of a top-level reply where it can, so a conversation stays on one page;
 * only a conversation longer than a whole page is split.
 */
function pageRange(flat, offset, limit) {
	const start = Math.min(offset, flat.length);
	let end = Math.min(start + limit, flat.length);
	if (end < flat.length && flat[end].thread > start) end = flat[end].thread;
	return { start, end };
}

/** Rebuilds the nested shape for replies `start` to `end` of a flattened thread. */
function nestPage(flat, start, end, describe, authorOf) {
	const nodes = new Map();
	const roots = [];
	for (let i = start; i < end; i++) {
		const { entry, parent } = flat[i];
		const node = describe(entry);
		nodes.set(i, node);
		if (parent >= start) {
			(nodes.get(parent).replies ??= []).push(node);
			continue;
		}
		// The reply it answers is on an earlier page, so name that author to keep the thread readable.
		if (parent !== -1) node.in_reply_to = authorOf(flat[parent].entry);
		roots.push(node);
	}
	return roots;
}

/** Announcements, discussions, inbox and the activity stream. None of these mark anything as read. */
export function registerCommunicationTools(server, canvas) {
	server.registerTool(
		"get_announcements",
		{
			description: "Recent announcements. Omit course_id for all active courses.",
			inputSchema: {
				course_id: z.number().int().optional(),
				days: z.number().int().min(1).max(120).default(14).describe("How many days back to look"),
			},
			annotations: readOnly,
		},
		async ({ course_id, days }) =>
			run(async () => {
				const ids = course_id ? [course_id] : await activeCourseIds(canvas);
				if (ids.length === 0) return [];
				const list = await canvas.getList("/announcements", {
					"context_codes[]": ids.map((id) => `course_${id}`),
					start_date: new Date(Date.now() - days * DAY_MS).toISOString(),
					end_date: new Date().toISOString(),
				});
				return list.map((a) => ({
					course: a.context_code,
					title: a.title,
					posted_at: a.posted_at,
					author: a.author?.display_name,
					message: htmlToText(a.message),
					url: a.html_url,
				}));
			}),
	);

	server.registerTool(
		"list_discussions",
		{
			description: "Discussion topics in a course (not announcements), newest activity first.",
			inputSchema: { course_id: z.number().int() },
			annotations: readOnly,
		},
		async ({ course_id }) =>
			run(async () => {
				const list = await canvas.getList(`/courses/${course_id}/discussion_topics`, {
					order_by: "recent_activity",
				});
				return list.map((t) => ({
					id: t.id,
					title: t.title,
					author: t.author?.display_name,
					posted_at: t.posted_at,
					last_reply_at: t.last_reply_at,
					replies: t.discussion_subentry_count,
					unread: t.unread_count,
					graded: Boolean(t.assignment_id),
					due_at: t.assignment?.due_at,
					locked: t.locked,
					url: t.html_url,
				}));
			}),
	);

	server.registerTool(
		"get_discussion",
		{
			description: `One discussion topic: the prompt plus its replies as a nested thread, up to ${MAX_DISCUSSION_REPLIES} replies per call. If replies_truncated is true more replies remain: call again with offset set to next_offset, and repeat until it is false before treating the thread as complete. Does not mark anything as read. Some topics hide replies until the student has posted.`,
			inputSchema: {
				course_id: z.number().int(),
				topic_id: z.number().int(),
				offset: z
					.number()
					.int()
					.min(0)
					.default(0)
					.describe("Replies to skip. Pass next_offset from the previous call to read the next page"),
			},
			annotations: readOnly,
		},
		async ({ course_id, topic_id, offset = 0 }) =>
			run(async () => {
				const base = `/courses/${course_id}/discussion_topics/${topic_id}`;
				const topic = await canvas.getOne(base);
				const view = await canvas.getOne(`${base}/view`).catch((e) => ({ error: String(e?.message ?? e) }));
				const names = new Map((view.participants ?? []).map((p) => [p.id, p.display_name]));
				const authorOf = (e) => names.get(e.user_id) ?? e.user_name;
				const describe = (e) => ({
					author: authorOf(e),
					at: e.created_at,
					message: e.deleted ? "(deleted)" : htmlToText(e.message, 2000),
				});
				const thread = view.error ? undefined : flattenReplies(view.view);
				const { start, end } = pageRange(thread ?? [], offset, MAX_DISCUSSION_REPLIES);
				// Undefined when replies could not be read, so the client is not told a thread is complete.
				const more = thread ? end < thread.length : undefined;
				return {
					title: topic.title,
					author: topic.author?.display_name,
					posted_at: topic.posted_at,
					require_initial_post: topic.require_initial_post,
					prompt: htmlToText(topic.message),
					replies: thread && nestPage(thread, start, end, describe, authorOf),
					replies_total: thread?.length,
					replies_truncated: more,
					next_offset: more ? end : undefined,
					replies_unavailable: view.error,
					url: topic.html_url,
				};
			}),
	);

	server.registerTool(
		"list_inbox",
		{
			description: "Canvas Inbox conversations (messages from instructors/TAs/classmates). Listing does not mark anything as read.",
			inputSchema: {
				scope: z.enum(["inbox", "unread", "starred", "sent", "archived"]).default("inbox"),
			},
			annotations: readOnly,
		},
		async ({ scope }) =>
			run(async () => {
				const list = await canvas.getList("/conversations", { scope: scope === "inbox" ? undefined : scope });
				return list.map((c) => ({
					id: c.id,
					subject: c.subject,
					course: c.context_name,
					participants: (c.participants ?? []).map((p) => p.name),
					last_message_at: c.last_message_at,
					unread: c.workflow_state === "unread",
					preview: c.last_message,
				}));
			}),
	);

	server.registerTool(
		"get_inbox_message",
		{
			description: "Full message thread of one Inbox conversation. Reads WITHOUT marking it as read.",
			inputSchema: { conversation_id: z.number().int() },
			annotations: readOnly,
		},
		async ({ conversation_id }) =>
			run(async () => {
				// Canvas marks a conversation as read on GET unless told otherwise.
				const c = await canvas.getOne(`/conversations/${conversation_id}`, { auto_mark_as_read: "false" });
				const names = new Map((c.participants ?? []).map((p) => [p.id, p.name]));
				return {
					subject: c.subject,
					course: c.context_name,
					messages: (c.messages ?? []).map((m) => ({
						from: names.get(m.author_id),
						at: m.created_at,
						body: String(m.body ?? "").slice(0, 4000),
						attachments: m.attachments?.map((a) => ({ id: a.id, name: a.display_name })),
					})),
				};
			}),
	);

	server.registerTool(
		"get_recent_activity",
		{
			description:
				"The student's Canvas activity stream: newly posted grades, feedback comments, announcements, discussion replies and messages. Good for 'what's new since yesterday'.",
			inputSchema: { limit: z.number().int().min(1).max(100).default(30) },
			annotations: readOnly,
		},
		async ({ limit }) =>
			run(async () => {
				const list = await canvas.getList("/users/self/activity_stream", {
					only_active_courses: "true",
					per_page: Math.min(limit, 100),
				});
				return list.slice(0, limit).map((a) => ({
					type: a.type,
					course_id: a.course_id,
					title: a.title,
					at: a.updated_at ?? a.created_at,
					message: htmlToText(a.message, 500) || undefined,
					score: a.score,
					grade: a.grade,
					url: a.html_url,
				}));
			}),
	);
}
