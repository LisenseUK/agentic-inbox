import { test } from "node:test";
import assert from "node:assert/strict";
import { build } from "esbuild";
import { Miniflare } from "miniflare";

type Listed = { emails: { id: string; subject: string; sender: string }[] };

test("enforce mode routes spam to the Spam folder silently and learns from moves", { timeout: 60_000 }, async () => {
	const bundled = await build({
		entryPoints: ["tests/mcp-events-worker.ts"], bundle: true, write: false, format: "esm", platform: "neutral",
		conditions: ["workerd", "worker", "browser"], mainFields: ["module", "main"],
		external: ["cloudflare:workers", "cloudflare:sockets", "node:*"], define: { "import.meta.env.DEV": "false" },
	});
	const discord: unknown[] = [];
	const mf = new Miniflare({
		modules: true, script: bundled.outputFiles[0].text, compatibilityDate: "2025-11-28", compatibilityFlags: ["nodejs_compat"],
		durableObjects: { MAILBOX: { className: "MailboxDO", useSQLite: true }, EMAIL_AGENT: { className: "TestEmailAgent", useSQLite: true } },
		r2Buckets: ["BUCKET"],
		bindings: { MCP_PUBLIC_ORIGIN: "https://mail.lisense.uk", DOMAINS: "lisense.uk", EMAIL_ADDRESSES: [], SPAM_FILTER_MODE: "enforce",
			DISCORD_WEBHOOK_URL: "https://discord.com/api/webhooks/test" },
		outboundService: async (request) => {
			assert.equal(new URL(request.url).hostname, "discord.com");
			discord.push(await request.json());
			return new Response(null, { status: 204 });
		},
	});
	const mailbox = "hello@lisense.uk";
	const request = (path: string, init?: RequestInit) => mf.dispatchFetch(`https://mail.lisense.uk${path}`, init);
	const json = (body: unknown): RequestInit => ({ method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) });
	const list = async (folder: string) => await (await request(`/api/v1/mailboxes/${mailbox}/emails?folder=${folder}`)).json() as Listed;
	const agentCount = async () => (await (await request(`/agent-count?mailboxId=${mailbox}`)).json() as { count: number }).count;
	const deliver = async (headers: string, body: string) => {
		const raw = `${headers}Date: ${new Date().toUTCString()}\r\nMessage-ID: <${crypto.randomUUID()}@example.com>\r\nTo: ${mailbox}\r\n${body}`;
		const response = await request("/receive", { method: "POST", headers: { "X-Envelope-To": mailbox }, body: raw });
		assert.equal(response.status, 200, await response.text());
	};
	const clean = (subject: string) => deliver(
		"Authentication-Results: mx.cloudflare.net; spf=pass smtp.mailfrom=example.com; dkim=pass header.d=example.com; dmarc=pass header.from=example.com\r\n" +
		`From: Alice <alice@example.com>\r\nSubject: ${subject}\r\n`,
		"Content-Type: text/plain; charset=utf-8\r\n\r\nAre you free for lunch on Friday?\r\n",
	);

	try {
		assert.equal((await request("/api/v1/mailboxes", json({ email: mailbox, name: "Hello", settings: { autoReplyDrafting: true } }))).status, 201);

		await deliver(
			"Authentication-Results: mx.cloudflare.net; spf=softfail smtp.mailfrom=paypa1-secure.top; dkim=none; dmarc=fail header.from=paypa1-secure.top\r\n" +
			"From: PayPal Security <security@paypa1-secure.top>\r\nReply-To: recovery.desk@gmail.com\r\nSubject: Your account has been suspended\r\n",
			"Content-Type: text/html; charset=utf-8\r\n\r\n<p>Unusual sign-in activity. Please verify your account.</p><a href=\"http://185.220.101.4/login\">https://www.paypal.com/signin</a>\r\n",
		);
		await clean("Lunch");

		const inbox = await list("inbox");
		const spam = await list("spam");
		assert.deepEqual(inbox.emails.map((email) => email.subject), ["Lunch"]);
		assert.deepEqual(spam.emails.map((email) => email.subject), ["Your account has been suspended"]);
		assert.equal(discord.length, 1, "no notification for spam");
		assert.equal(await agentCount(), 1, "no auto-draft for spam");

		const detail = await (await request(`/api/v1/mailboxes/${mailbox}/emails/${spam.emails[0].id}`)).json() as { spam_verdict: string; spam_score: number; spam_report: string };
		assert.equal(detail.spam_verdict, "spam");
		const report = JSON.parse(detail.spam_report) as { hits: { rule: string }[]; ai: { skipped?: string } };
		assert.ok(report.hits.some((hit) => hit.rule === "BRAND_IMPERSONATION"));
		assert.deepEqual(report.ai, { skipped: "rules decided" });

		const folders = await (await request(`/api/v1/mailboxes/${mailbox}/folders`)).json() as { id: string }[];
		assert.ok(folders.some((folder) => folder.id === "spam"));

		// Reporting Alice as spam blocks her next message.
		assert.equal((await request(`/api/v1/mailboxes/${mailbox}/emails/${inbox.emails[0].id}/move`, json({ folderId: "spam" }))).status, 200);
		await clean("Lunch again");
		assert.ok((await list("spam")).emails.some((email) => email.subject === "Lunch again"));
		assert.equal(discord.length, 1);

		// Moving her mail back out allows her again.
		const blocked = (await list("spam")).emails.find((email) => email.subject === "Lunch again")!;
		assert.equal((await request(`/api/v1/mailboxes/${mailbox}/emails/${blocked.id}/move`, json({ folderId: "inbox" }))).status, 200);
		await clean("Lunch third time");
		assert.ok((await list("inbox")).emails.some((email) => email.subject === "Lunch third time"));
		assert.equal(discord.length, 2);
	} finally {
		await mf.dispose();
	}
});
