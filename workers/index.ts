// Copyright (c) 2026 Cloudflare, Inc.
// Licensed under the Apache 2.0 license found in the LICENSE file or at:
//     https://opensource.org/licenses/Apache-2.0

import { type Context, Hono } from "hono";
import { cors } from "hono/cors";
import PostalMime, { type Address, type Email } from "postal-mime";
import { z } from "zod";
import { sendMailboxEmail } from "./email-sender";
import { draftAttachments, persistDraft } from "./lib/draft-storage";
import { storeAttachments, type StoredAttachment } from "./lib/attachments";
import {
	validateSender,
	SenderValidationError,
	generateMessageId,
	buildThreadingHeaders,
	listMailboxes,
} from "./lib/email-helpers";
import { SendEmailRequestSchema } from "./lib/schemas";
import { handleReplyEmail, handleForwardEmail } from "./routes/reply-forward";
import { Folders, folderSlug } from "../shared/folders";
import type { Env } from "./types";
import { requireMailbox, type MailboxContext } from "./lib/mailbox";
import { resolveInboundMailbox } from "./lib/inbound-mailbox";
import { classifyInbound, spamFilterMode, type SpamReport } from "./lib/spam";
import type { MailboxDO } from "./durableObject";

import { createMailbox, deleteMailbox, CreateMailboxSchema, MailboxSettingsSchema, MailboxError, isReplyDraftingEnabled, blockMailbox, unblockMailbox, listBlockedMailboxes } from "./lib/mailbox-management";
import { isMailboxActive, isMailboxBlocked } from "./lib/mailbox-access";

type AppContext = Context<MailboxContext>;

// -- Request body schemas (kept for validation) ---------------------

const DraftBody = z.object({
	to: z.string().optional(),
	cc: z.string().optional(),
	bcc: z.string().optional(),
	subject: z.string().optional(),
	body: z.string(),
	in_reply_to: z.string().optional(),
	thread_id: z.string().optional(),
	draft_id: z.string().uuid().optional(),
	attachments: draftAttachments,
});

// -- Helpers --------------------------------------------------------

function intQuery(c: AppContext, key: string): number | undefined {
	const v = c.req.query(key);
	if (!v) return undefined;
	const n = Number(v);
	return Number.isNaN(n) ? undefined : n;
}

function boolQuery(c: AppContext, key: string): boolean | undefined {
	const v = c.req.query(key);
	if (v === undefined || v === "") return undefined;
	return v === "true" || v === "1";
}

// -- App & middleware -----------------------------------------------

const app = new Hono<MailboxContext>();
app.onError((error, c) => {
	if (error instanceof MailboxError) return c.json({ error: error.message }, error.status);
	if (error instanceof z.ZodError) return c.json({ error: error.message }, 400);
	console.error(error);
	return c.json({ error: "Internal Server Error" }, 500);
});
app.use("/api/*", cors({
	origin: (origin) => {
		// Same-origin requests have no Origin header — allow them.
		if (!origin) return origin;
		// In development, allow localhost for Vite dev server.
		try {
			const url = new URL(origin);
			if (url.hostname === "localhost" || url.hostname === "127.0.0.1") return origin;
		} catch { /* invalid origin */ }
		// Block all other cross-origin requests. The app is served from the
		// same origin as the API, so legitimate browser requests never send
		// an Origin header. Returning undefined omits Access-Control-Allow-Origin.
		return undefined;
	},
}));
app.use("/api/v1/mailboxes/:mailboxId/*", requireMailbox);

// -- Config ---------------------------------------------------------

app.get("/api/v1/config", async (c) => {
	const domainsRaw = c.env.DOMAINS || "";
	const domains = domainsRaw.split(",").map((d) => d.trim()).filter(Boolean);
	const blocked = new Set((await listBlockedMailboxes(c.env)).map((mailbox) => mailbox.email));
	const emailAddresses = ((c.env.EMAIL_ADDRESSES ?? []) as string[]).filter((email) => !blocked.has(email.toLowerCase()));
	return c.json({ domains, emailAddresses });
});

// -- Mailboxes ------------------------------------------------------

app.get("/api/v1/blocked-mailboxes", async (c) => c.json(await listBlockedMailboxes(c.env)));
app.post("/api/v1/blocked-mailboxes", async (c) => {
	const { email } = z.object({ email: z.string().email() }).parse(await c.req.json());
	return c.json(await blockMailbox(c.env, email));
});
app.delete("/api/v1/blocked-mailboxes/:mailboxId", async (c) => c.json(await unblockMailbox(c.env, c.req.param("mailboxId"))));

app.get("/api/v1/mailboxes", async (c) => {
	const allMailboxes = await listMailboxes(c.env.BUCKET);
	return c.json(allMailboxes.map((m) => ({ ...m, name: m.id })));
});

app.post("/api/v1/mailboxes", async (c) => {
	try {
		return c.json(await createMailbox(c.env, CreateMailboxSchema.parse(await c.req.json())), 201);
	} catch (error) {
		if (error instanceof MailboxError) return c.json({ error: error.message }, error.status);
		if (error instanceof z.ZodError) return c.json({ error: error.message }, 400);
		throw error;
	}
});

app.get("/api/v1/mailboxes/:mailboxId", async (c) => {
	const mailboxId = c.req.param("mailboxId")!;
	if (!await isMailboxActive(c.env, mailboxId)) return c.json({ error: "Not found" }, 404);
	const obj = await c.env.BUCKET.get(`mailboxes/${mailboxId}.json`);
	if (!obj) return c.json({ error: "Not found" }, 404);
	return c.json({ id: mailboxId, name: mailboxId, email: mailboxId, settings: await obj.json() });
});

app.put("/api/v1/mailboxes/:mailboxId", async (c) => {
	const mailboxId = c.req.param("mailboxId")!;
	if (!await isMailboxActive(c.env, mailboxId)) return c.json({ error: "Not found" }, 404);
	const parsed = z.object({ settings: MailboxSettingsSchema }).safeParse(await c.req.json());
	if (!parsed.success) return c.json({ error: parsed.error.message }, 400);
	const { settings } = parsed.data;
	const key = `mailboxes/${mailboxId}.json`;
	if (!(await c.env.BUCKET.head(key))) return c.json({ error: "Not found" }, 404);
	await c.env.BUCKET.put(key, JSON.stringify(settings));
	return c.json({ id: mailboxId, name: mailboxId, email: mailboxId, settings });
});

app.delete("/api/v1/mailboxes/:mailboxId", async (c) => {
	try {
		await deleteMailbox(c.env, c.req.param("mailboxId")!);
		return c.body(null, 204);
	} catch (error) {
		if (error instanceof MailboxError) return c.json({ error: error.message }, error.status);
		throw error;
	}
});

// -- Emails ---------------------------------------------------------

app.get("/api/v1/mailboxes/:mailboxId/emails", async (c: AppContext) => {
	const folder = c.req.query("folder");
	const thread_id = c.req.query("thread_id");
	const threaded = boolQuery(c, "threaded");
	const page = intQuery(c, "page");
	const limit = intQuery(c, "limit");
	const sortColumn = c.req.query("sortColumn") as any;
	const sortDirection = c.req.query("sortDirection") as "ASC" | "DESC" | undefined;
	const stub = c.var.mailboxStub;

	if (threaded && folder) {
		const emails = await (stub as any).getThreadedEmails({ folder, page, limit });
		const totalCount = await (stub as any).countThreadedEmails(folder);
		return c.json({ emails, totalCount });
	}
	const emails = await stub.getEmails({ folder, thread_id, page, limit, sortColumn, sortDirection });
	if (folder) {
		const totalCount = await stub.countEmails({ folder, thread_id });
		return c.json({ emails, totalCount });
	}
	return c.json(emails);
});

app.post("/api/v1/mailboxes/:mailboxId/emails", async (c: AppContext) => {
	const mailboxId = c.req.param("mailboxId")!;
	const body = SendEmailRequestSchema.parse(await c.req.json());
	const { to, cc, bcc, from, subject, html, text, attachments, in_reply_to, references, thread_id } = body;

	let toStr: string, fromEmail: string, fromDomain: string;
	try {
		({ toStr, fromEmail, fromDomain } = validateSender(to, from, mailboxId));
	} catch (e) {
		if (e instanceof SenderValidationError) return c.json({ error: e.message }, 400);
		throw e;
	}

	const { messageId, outgoingMessageId } = generateMessageId(fromDomain);
	const stub = c.var.mailboxStub;
	const rateLimitError = await (stub as any).checkSendRateLimit();
	if (rateLimitError) return c.json({ error: rateLimitError }, 429);
	const attachmentData = await storeAttachments(c.env.BUCKET, messageId, attachments);

	await stub.createEmail(Folders.SENT, {
		id: messageId, subject, sender: fromEmail, recipient: toStr,
		cc: cc ? (Array.isArray(cc) ? cc.join(", ") : cc).toLowerCase() : null,
		bcc: bcc ? (Array.isArray(bcc) ? bcc.join(", ") : bcc).toLowerCase() : null,
		date: new Date().toISOString(), body: html || text || "",
		in_reply_to: in_reply_to || null, email_references: references ? JSON.stringify(references) : null,
		thread_id: thread_id || in_reply_to || messageId, message_id: outgoingMessageId,
		raw_headers: JSON.stringify([
			{ key: "from", value: typeof from === "string" ? from : `${from.name} <${from.email}>` },
			{ key: "to", value: Array.isArray(to) ? to.join(", ") : to },
			...(cc ? [{ key: "cc", value: Array.isArray(cc) ? cc.join(", ") : cc }] : []),
			...(bcc ? [{ key: "bcc", value: Array.isArray(bcc) ? bcc.join(", ") : bcc }] : []),
			{ key: "subject", value: subject }, { key: "date", value: new Date().toISOString() },
			{ key: "message-id", value: `<${outgoingMessageId}>` },
		]),
	}, attachmentData);

	c.executionCtx.waitUntil(
		sendMailboxEmail(c.env, {
			to, cc, bcc, from, subject, html, text,
			attachments: attachments?.map((att) => ({ content: att.content, filename: att.filename, type: att.type, disposition: att.disposition || "attachment", contentId: att.contentId })),
			...(in_reply_to ? { headers: buildThreadingHeaders(in_reply_to, references || []) } : {}),
		}).catch((e) => console.error("Deferred email delivery failed:", (e as Error).message)),
	);
	return c.json({ id: messageId, status: "sent" }, 202);
});

app.post("/api/v1/mailboxes/:mailboxId/drafts", async (c: AppContext) => {
	const mailboxId = c.req.param("mailboxId")!;
	const parsed = DraftBody.safeParse(await c.req.json());
	if (!parsed.success) return c.json({ error: "Invalid draft or attachment" }, 400);
	const { to, cc, bcc, subject, body, in_reply_to, thread_id, draft_id, attachments } = parsed.data;
	const messageId = draft_id ?? crypto.randomUUID();
	const now = new Date().toISOString();
	const saved = await persistDraft(c.env.BUCKET, c.var.mailboxStub, {
		id: messageId, subject: subject || "", sender: mailboxId.toLowerCase(),
		recipient: (to || "").toLowerCase(), cc: cc?.toLowerCase() || null, bcc: bcc?.toLowerCase() || null,
		date: now, body, in_reply_to, thread_id: thread_id || in_reply_to || (draft_id ? undefined : messageId),
	}, attachments, !!draft_id);
	if (!saved) return c.json({ error: "Draft not found" }, 404);
	const stored = await c.var.mailboxStub.getEmail(messageId);
	return c.json({ id: messageId, attachments: stored?.attachments ?? [], status: "draft", subject: subject || "", recipient: to || "", date: now }, 201);
});

app.get("/api/v1/mailboxes/:mailboxId/emails/:id", async (c: AppContext) => {
	const email = await c.var.mailboxStub.getEmail(c.req.param("id")!);
	if (!email) return c.json({ error: "Email not found" }, 404);
	return new Response(JSON.stringify(email), {
		headers: { "Content-Type": "application/json" },
	});
});

app.put("/api/v1/mailboxes/:mailboxId/emails/:id", async (c: AppContext) => {
	const { read, starred } = (await c.req.json()) as { read?: boolean; starred?: boolean };
	const email = await c.var.mailboxStub.updateEmail(c.req.param("id")!, { read, starred });
	return email ? c.json(email) : c.json({ error: "Email not found" }, 404);
});

app.delete("/api/v1/mailboxes/:mailboxId/emails/:id", async (c: AppContext) => {
	const id = c.req.param("id")!;
	const attachments = await c.var.mailboxStub.deleteEmail(id);
	if (attachments === null) return c.json({ error: "Not found" }, 404);
	if (attachments.length > 0) await c.env.BUCKET.delete(attachments.map((att: any) => `attachments/${id}/${att.id}/${att.filename}`));
	return c.body(null, 204);
});

app.post("/api/v1/mailboxes/:mailboxId/emails/:id/move", async (c: AppContext) => {
	const { folderId } = (await c.req.json()) as { folderId: string };
	const success = await c.var.mailboxStub.moveEmail(c.req.param("id")!, folderId);
	return success ? c.json({ status: "moved" }) : c.json({ error: "Folder not found" }, 400);
});

// -- Threads --------------------------------------------------------

app.get("/api/v1/mailboxes/:mailboxId/threads/:threadId", async (c: AppContext) => {
	return c.json(await (c.var.mailboxStub as any).getThreadEmails(c.req.param("threadId")!));
});

app.post("/api/v1/mailboxes/:mailboxId/threads/:threadId/read", async (c: AppContext) => {
	await c.var.mailboxStub.markThreadRead(c.req.param("threadId")!);
	return c.json({ status: "marked_read" });
});

// -- Reply / Forward ------------------------------------------------

app.post("/api/v1/mailboxes/:mailboxId/emails/:id/reply", handleReplyEmail);
app.post("/api/v1/mailboxes/:mailboxId/emails/:id/forward", handleForwardEmail);

// -- Folders --------------------------------------------------------

app.get("/api/v1/mailboxes/:mailboxId/folders", async (c: AppContext) => c.json(await c.var.mailboxStub.getFolders()));

app.post("/api/v1/mailboxes/:mailboxId/folders", async (c: AppContext) => {
	const { name } = (await c.req.json()) as { name: string };
	const slug = folderSlug(name);
	if (!slug) return c.json({ error: "Folder name must contain alphanumeric characters" }, 400);
	const f = await c.var.mailboxStub.createFolder(slug, name);
	return f ? c.json(f, 201) : c.json({ error: "Folder with this name already exists" }, 409);
});

app.put("/api/v1/mailboxes/:mailboxId/folders/:id", async (c: AppContext) => {
	const { name } = (await c.req.json()) as { name: string };
	const f = await c.var.mailboxStub.updateFolder(c.req.param("id")!, name);
	return f ? c.json(f) : c.json({ error: "Folder not found" }, 404);
});

app.delete("/api/v1/mailboxes/:mailboxId/folders/:id", async (c: AppContext) => {
	const ok = await c.var.mailboxStub.deleteFolder(c.req.param("id")!);
	return ok ? c.body(null, 204) : c.json({ error: "Folder not found or cannot be deleted" }, 400);
});

// -- Search ---------------------------------------------------------

app.get("/api/v1/mailboxes/:mailboxId/search", async (c: AppContext) => {
	const searchOpts: Record<string, unknown> = {
		query: c.req.query("query") || "", folder: c.req.query("folder"), from: c.req.query("from"),
		to: c.req.query("to"), subject: c.req.query("subject"), date_start: c.req.query("date_start"),
		date_end: c.req.query("date_end"), is_read: boolQuery(c, "is_read"),
		is_starred: boolQuery(c, "is_starred"), has_attachment: boolQuery(c, "has_attachment"),
	};
	const stub = c.var.mailboxStub as any;
	const emails = await stub.searchEmails({ ...searchOpts, page: intQuery(c, "page"), limit: intQuery(c, "limit") });
	const totalCount = await stub.countSearchResults(searchOpts);
	return c.json({ emails, totalCount });
});

// -- Attachments ----------------------------------------------------

app.get("/api/v1/mailboxes/:mailboxId/emails/:emailId/attachments/:attachmentId", async (c: AppContext) => {
	const emailId = c.req.param("emailId")!;
	const attachmentId = c.req.param("attachmentId")!;
	const attachment = await c.var.mailboxStub.getAttachment(attachmentId);
	if (!attachment) return c.json({ error: "Attachment not found" }, 404);
	const obj = await c.env.BUCKET.get(`attachments/${emailId}/${attachmentId}/${attachment.filename}`);
	if (!obj) return c.json({ error: "Attachment file not found" }, 404);
	const headers = new Headers();
	headers.set("Content-Type", attachment.mimetype);
	const sanitized = attachment.filename.replace(/[\x00-\x1f"\\]/g, "_");
	headers.set("Content-Disposition", `attachment; filename="${sanitized}"; filename*=UTF-8''${encodeURIComponent(attachment.filename)}`);
	return new Response(obj.body, { headers });
});

// -- Receive inbound email ------------------------------------------

const MAX_EMAIL_SIZE = 25 * 1024 * 1024;

async function streamToArrayBuffer(stream: ReadableStream, streamSize: number) {
	if (streamSize > MAX_EMAIL_SIZE) throw new Error(`Email too large: ${streamSize} bytes exceeds ${MAX_EMAIL_SIZE} byte limit`);
	if (streamSize <= 0) throw new Error(`Invalid stream size: ${streamSize}`);
	const result = new Uint8Array(streamSize);
	let bytesRead = 0;
	const reader = stream.getReader();
	while (true) {
		const { done, value } = await reader.read();
		if (done) break;
		if (bytesRead + value.length > streamSize) { reader.cancel(); throw new Error(`Stream exceeds declared size`); }
		result.set(value, bytesRead);
		bytesRead += value.length;
	}
	return result;
}

async function receiveEmail(event: Pick<ForwardableEmailMessage, "to" | "raw" | "rawSize">, env: Env, ctx: ExecutionContext) {
	if (await isMailboxBlocked(env.BUCKET, event.to)) return;
	const rawEmail = await streamToArrayBuffer(event.raw, event.rawSize);
	const parsedEmail = await new PostalMime().parse(rawEmail);

	const allRecipients = (parsedEmail.to || []).map((t) => t.address?.toLowerCase()).filter(Boolean) as string[];
	const ccRecipients = (parsedEmail.cc || []).map((e) => e.address?.toLowerCase()).filter(Boolean) as string[];
	const bccRecipients = (parsedEmail.bcc || []).map((e) => e.address?.toLowerCase()).filter(Boolean) as string[];

	// Route by the SMTP envelope, including CC/BCC deliveries. The visible To
	// header can name another mailbox or list recipients on several domains.
	const inbound = await resolveInboundMailbox(env, event.to);
	if (!inbound) return;
	const { mailboxId } = inbound;

	const messageId = crypto.randomUUID();

	const stub = env.MAILBOX.get(env.MAILBOX.idFromName(mailboxId));

	const attachmentData: StoredAttachment[] = [];
	if (parsedEmail.attachments) {
		for (const att of parsedEmail.attachments) {
			const attId = crypto.randomUUID();
			const filename = (att.filename || "untitled").replace(/[\/\\:*?"<>|\x00-\x1f]/g, "_");
			await env.BUCKET.put(`attachments/${messageId}/${attId}/${filename}`, att.content);
			attachmentData.push({ id: attId, email_id: messageId, filename, mimetype: att.mimeType,
				size: typeof att.content === "string" ? att.content.length : att.content.byteLength,
				content_id: att.contentId || null, disposition: att.disposition || "attachment" });
		}
	}

	const extractMsgId = (s: string) => { const m = s.match(/<([^>]+)>/); return m ? m[1] : s.trim().split(/\s+/)[0]; };
	const inReplyTo = parsedEmail.inReplyTo ? extractMsgId(parsedEmail.inReplyTo) : null;
	const emailReferences = parsedEmail.references ? parsedEmail.references.split(/\s+/).filter(Boolean).map(extractMsgId) : [];
	let threadId = emailReferences[0] || inReplyTo || messageId;

	if (!inReplyTo && emailReferences.length === 0) {
		const subjectThread = await (stub as any).findThreadBySubject(parsedEmail.subject || "", parsedEmail.from?.address || undefined);
		if (subjectThread) threadId = subjectThread;
	}

	const originalMessageId = parsedEmail.messageId ? extractMsgId(parsedEmail.messageId) : null;

	if (await isMailboxBlocked(env.BUCKET, mailboxId)) return;
	const receivedAt = new Date().toISOString();
	const spam = await checkSpam(env, stub, parsedEmail, event.to, inbound.newAddress, [inReplyTo, ...emailReferences]);
	const isSpam = spam?.deliverTo === "spam";
	if (spam) {
		console.log(JSON.stringify({ spamFilter: { mailboxId, emailId: messageId, senderDomain: (parsedEmail.from?.address || "").split("@")[1] ?? null,
			mode: spam.mode, verdict: spam.verdict, deliverTo: spam.deliverTo, score: spam.score, ruleScore: spam.ruleScore, rules: spam.hits.map((hit) => hit.rule), ai: spam.ai } }));
	}
	await stub.createEmail(isSpam ? Folders.SPAM : Folders.INBOX, {
		id: messageId, subject: parsedEmail.subject || "",
		sender: (parsedEmail.from?.address || "").toLowerCase(), recipient: allRecipients.join(", "),
		cc: ccRecipients.join(", ") || null, bcc: bccRecipients.join(", ") || null,
		date: receivedAt, // uses receive time, not the email's Date header
		body: parsedEmail.html || parsedEmail.text || "",
		in_reply_to: inReplyTo, email_references: emailReferences.length > 0 ? JSON.stringify(emailReferences) : null,
		thread_id: threadId, message_id: originalMessageId, raw_headers: JSON.stringify(parsedEmail.headers),
		spam_score: spam?.score ?? null, spam_verdict: spam?.verdict ?? null, spam_report: spam ? JSON.stringify(spam) : null,
	}, attachmentData, isSpam ? undefined : {
		eventId: `evt_email_${messageId}`, name: "email.received", timestamp: receivedAt, cursor: null,
		data: {
			mailboxId, emailId: messageId, threadId: threadId.slice(0, 1024),
			from: (parsedEmail.from?.address || "").toLowerCase().slice(0, 254),
			subject: (parsedEmail.subject || "").slice(0, 1000),
			preview: (parsedEmail.text || parsedEmail.html?.replace(/<[^>]+>/g, " ") || "").replace(/\s+/g, " ").trim().slice(0, 500),
			url: new URL(`/mailbox/${encodeURIComponent(mailboxId)}/emails/inbox`, env.MCP_PUBLIC_ORIGIN).href,
		},
	});

	// Spam gets no MCP event, auto-draft or notification.
	if (isSpam) return;

	if (await isReplyDraftingEnabled(env, mailboxId)) {
		const agentStub = env.EMAIL_AGENT.get(env.EMAIL_AGENT.idFromName(mailboxId));
		ctx.waitUntil(agentStub.fetch(new Request("https://agents/onNewEmail", {
			method: "POST", headers: { "Content-Type": "application/json" },
			body: JSON.stringify({ mailboxId, emailId: messageId, sender: (parsedEmail.from?.address || "").toLowerCase(), subject: parsedEmail.subject || "", threadId }),
		})).catch((e) => console.error("Auto-draft trigger failed:", (e as Error).message)));
	}

	if (env.DISCORD_WEBHOOK_URL && await isMailboxActive(env, mailboxId)) {
		const fromName = parsedEmail.from?.name || parsedEmail.from?.address || "Unknown";
		const fromAddress = (parsedEmail.from?.address || "").toLowerCase();
		const subject = parsedEmail.subject || "(no subject)";

		// Build a plain-text preview — strip HTML tags, collapse whitespace, truncate
		const rawBody = parsedEmail.text || parsedEmail.html?.replace(/<[^>]+>/g, " ") || "";
		const preview = rawBody.replace(/\s+/g, " ").trim().slice(0, 300);
		const description = preview ? (preview.length === 300 ? `${preview}…` : preview) : "*No message body*";

		// Gravatar-style avatar for the sender (falls back gracefully if no match)
		const emailHash = fromAddress ? [...new TextEncoder().encode(fromAddress)].map((b) => b.toString(16).padStart(2, "0")).join("") : "";
		const authorIcon = emailHash ? `https://www.gravatar.com/avatar/${emailHash}?d=identicon&s=64` : undefined;

		const inboxUrl = new URL(`/mailbox/${encodeURIComponent(mailboxId)}/emails/inbox`, env.MCP_PUBLIC_ORIGIN).href;

		const fields: { name: string; value: string; inline?: boolean }[] = [];
		if (attachmentData.length > 0) {
			fields.push({ name: "Attachments", value: String(attachmentData.length), inline: true });
		}

		ctx.waitUntil(
			fetch(env.DISCORD_WEBHOOK_URL, {
				method: "POST",
				headers: { "Content-Type": "application/json" },
				body: JSON.stringify({
					embeds: [{
						author: {
							name: fromName !== fromAddress ? `${fromName} <${fromAddress}>` : fromAddress,
							...(authorIcon ? { icon_url: authorIcon } : {}),
						},
						title: subject,
						...(inboxUrl ? { url: inboxUrl } : {}),
						description,
						color: 0x5865F2, // Discord blurple
						...(fields.length > 0 ? { fields } : {}),
						footer: { text: mailboxId },
						timestamp: new Date().toISOString(),
					}],
				}),
			}).then(async (res) => {
				if (!res.ok) console.error(`Discord webhook failed: ${res.status} ${await res.text()}`);
			}).catch((e) => console.error("Discord webhook error:", (e as Error).message)),
		);
	}
}

/** Score inbound mail. Never throws: a broken filter must not lose mail. */
async function checkSpam(
	env: Env,
	stub: DurableObjectStub<MailboxDO>,
	parsedEmail: Email,
	envelopeTo: string,
	newAddress: boolean,
	replyMessageIds: (string | null)[],
): Promise<SpamReport | null> {
	if (spamFilterMode(env) === "off") return null;
	try {
		const now = new Date();
		const sender = (parsedEmail.from?.address || "").toLowerCase();
		const addresses = (list?: Address[]) => (list || []).flatMap((item) => item.group ? item.group.map((member) => member.address) : [item.address])
			.filter((address): address is string => !!address).map((address) => address.toLowerCase());
		const context = await stub.getSpamContext(sender, replyMessageIds.filter((id): id is string => !!id), new Date(now.getTime() - 3_600_000).toISOString());
		return await classifyInbound(env, {
			from: parsedEmail.from?.address ? { address: sender, name: parsedEmail.from.name || "" } : null,
			replyTo: addresses(parsedEmail.replyTo),
			to: addresses(parsedEmail.to),
			subject: parsedEmail.subject || "",
			html: parsedEmail.html || "",
			text: parsedEmail.text || "",
			headers: parsedEmail.headers.map((header) => ({ key: header.key, value: header.value })),
			date: parsedEmail.date ?? null,
			messageId: parsedEmail.messageId ?? null,
			attachments: (parsedEmail.attachments || []).map((attachment) => ({ filename: attachment.filename || "", mimeType: attachment.mimeType })),
			envelopeTo: envelopeTo.toLowerCase(),
		}, { ...context, newAddress, now });
	} catch (error) {
		console.error("Spam filter failed, delivering normally:", (error as Error).message);
		return null;
	}
}

export { app, receiveEmail };
