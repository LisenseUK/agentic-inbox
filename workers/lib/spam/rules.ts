// Copyright (c) 2026 Cloudflare, Inc.
// Licensed under the Apache 2.0 license found in the LICENSE file or at:
//     https://opensource.org/licenses/Apache-2.0

/**
 * Heuristic spam rules. Pure functions with no I/O so they can be unit
 * tested and run before anything is stored.
 *
 * Each rule adds a small weight. No single weak signal should push a
 * message over the threshold on its own; the total does.
 */

export const SPAM_THRESHOLD = 5;

export interface SpamHit {
	rule: string;
	score: number;
	reason: string;
}

export interface SpamHeader {
	key: string;
	value: string;
}

export interface SpamMessage {
	from: { address: string; name: string } | null;
	replyTo: string[];
	to: string[];
	subject: string;
	html: string;
	text: string;
	/** Parsed headers in message order (lower-case keys). */
	headers: SpamHeader[];
	/** Date header as parsed (ISO when parseable). */
	date?: string | null;
	messageId?: string | null;
	attachments: { filename: string; mimeType: string }[];
	/** SMTP envelope recipient. */
	envelopeTo: string;
}

export interface SpamContext {
	/** Verdict the user gave this sender by moving their mail in or out of Spam. */
	senderVerdict?: "allow" | "block" | null;
	/** The mailbox has sent mail to this sender before. */
	knownContact?: boolean;
	/** The message replies to a message this mailbox sent. */
	repliesToOurMessage?: boolean;
	/** The envelope recipient has no mailbox of its own (catch-all or newly provisioned). */
	newAddress?: boolean;
	/** Messages from this sender to this mailbox in the last hour. */
	recentFromSender?: number;
	now?: Date;
}

export interface AuthResults {
	spf?: string;
	dkim?: string;
	dmarc?: string;
}

// ── Domain helpers ─────────────────────────────────────────────────

const MULTI_PART_SUFFIXES = new Set([
	"co.uk", "org.uk", "ac.uk", "gov.uk", "me.uk", "ltd.uk", "plc.uk", "net.uk", "sch.uk", "nhs.uk",
	"com.au", "net.au", "org.au", "co.nz", "co.jp", "co.za", "com.br", "com.cn", "com.mx", "co.in",
	"com.sg", "com.hk", "com.tr", "co.kr", "com.ar", "com.my", "co.id", "com.ph", "com.tw",
]);

export function domainOf(address: string): string {
	const at = address.lastIndexOf("@");
	return (at >= 0 ? address.slice(at + 1) : address).toLowerCase().trim().replace(/\.$/, "");
}

/** Approximate registrable domain ("mail.example.co.uk" → "example.co.uk"). */
export function baseDomain(host: string): string {
	const labels = host.toLowerCase().replace(/\.$/, "").split(".").filter(Boolean);
	if (labels.length <= 2) return labels.join(".");
	const lastTwo = labels.slice(-2).join(".");
	return MULTI_PART_SUFFIXES.has(lastTwo) ? labels.slice(-3).join(".") : lastTwo;
}

export function hostOfUrl(url: string): string | null {
	try {
		const parsed = new URL(url);
		if (parsed.protocol !== "http:" && parsed.protocol !== "https:") return null;
		return parsed.hostname.toLowerCase();
	} catch {
		return null;
	}
}

const FREEMAIL = new Set([
	"gmail.com", "googlemail.com", "outlook.com", "hotmail.com", "hotmail.co.uk", "live.com", "live.co.uk", "msn.com",
	"yahoo.com", "yahoo.co.uk", "aol.com", "icloud.com", "me.com", "mac.com", "proton.me", "protonmail.com",
	"gmx.com", "gmx.net", "gmx.de", "mail.com", "yandex.com", "yandex.ru", "zoho.com", "qq.com", "163.com", "mail.ru",
]);

const SUSPICIOUS_TLDS = new Set([
	"top", "xyz", "click", "shop", "icu", "cyou", "buzz", "monster", "rest", "bar", "sbs", "cfd", "lol", "quest",
	"hair", "beauty", "mom", "work", "loan", "zip", "mov", "tk", "ml", "ga", "cf", "gq", "su", "win", "bid", "date",
	"review", "country", "stream", "download", "racing", "kim", "men", "party", "science", "trade", "accountant",
	"cricket", "faith", "online", "site", "website", "pw", "cam",
]);

const SHORTENERS = new Set([
	"bit.ly", "tinyurl.com", "goo.gl", "ow.ly", "is.gd", "buff.ly", "rebrand.ly", "cutt.ly", "t.ly", "shorturl.at",
	"rb.gy", "tiny.cc", "s.id", "v.gd", "qrco.de", "bitly.com", "short.io", "lnkd.in",
]);

/** Brands commonly impersonated in display names, with domain tokens that legitimately send as them. */
const BRANDS: { pattern: RegExp; tokens: string[] }[] = [
	{ pattern: /\bpay\s?pal\b/i, tokens: ["paypal"] },
	{ pattern: /\bapple\b|\bicloud\b/i, tokens: ["apple", "icloud"] },
	{ pattern: /\bmicrosoft\b|\boffice\s?365\b|\boutlook\b|\bonedrive\b|\bsharepoint\b/i, tokens: ["microsoft", "office", "outlook", "onedrive", "sharepoint", "live"] },
	{ pattern: /\bamazon\b/i, tokens: ["amazon"] },
	{ pattern: /\bnetflix\b/i, tokens: ["netflix"] },
	{ pattern: /\bdocu\s?sign\b/i, tokens: ["docusign"] },
	{ pattern: /\bdhl\b/i, tokens: ["dhl"] },
	{ pattern: /\bfed\s?ex\b/i, tokens: ["fedex"] },
	{ pattern: /\broyal\s?mail\b/i, tokens: ["royalmail"] },
	{ pattern: /\bhmrc\b/i, tokens: ["hmrc", "govuk"] },
	{ pattern: /\bdvla\b/i, tokens: ["dvla", "govuk"] },
	{ pattern: /\bbarclays\b|\bhsbc\b|\blloyds\b|\bnatwest\b|\bsantander\b|\bmonzo\b|\brevolut\b|\bhalifax\b|\bnationwide\b/i, tokens: ["barclays", "hsbc", "lloyds", "natwest", "santander", "monzo", "revolut", "halifax", "nationwide"] },
	{ pattern: /\bcoinbase\b|\bbinance\b|\bmetamask\b|\btrust\s?wallet\b/i, tokens: ["coinbase", "binance", "metamask", "trustwallet"] },
	{ pattern: /\bwetransfer\b|\bdropbox\b/i, tokens: ["wetransfer", "dropbox"] },
	{ pattern: /\bnorton\b|\bmcafee\b|\bgeek\s?squad\b/i, tokens: ["norton", "mcafee", "geeksquad", "bestbuy"] },
	{ pattern: /\bstripe\b/i, tokens: ["stripe"] },
	{ pattern: /\bwhatsapp\b|\bfacebook\b|\binstagram\b|\bmeta\b/i, tokens: ["whatsapp", "facebook", "instagram", "meta", "facebookmail"] },
];

const PHRASES: RegExp[] = [
	/verify your (account|identity|email|mailbox)/,
	/(account|mailbox) (has been |will be |is )?(suspended|locked|deactivated|disabled|terminated)/,
	/confirm your (identity|password|account|payment|billing)/,
	/password (will )?expire/,
	/unusual (sign[- ]?in|login|activity)/,
	/gift ?cards?/,
	/wire transfer|bank transfer details/,
	/bitcoin|crypto ?wallet|\bbtc\b|\busdt\b|seed phrase|recovery phrase/,
	/invoice (is )?(overdue|past due)|payment (is )?overdue|final notice/,
	/act now|limited time offer|urgent(ly)? (response|action)|immediate action required/,
	/you('ve| have)? won|lottery|claim your (prize|reward)|winner/,
	/click (here|below|the link) to (verify|confirm|unlock|restore|update|claim)/,
	/(mailbox|storage) (is )?(full|almost full|quota)/,
	/shared (a|an) (document|file) with you/,
	/kindly (confirm|verify|send|revert|update)/,
	/(update|confirm) your (payment|billing) (details|information|method)/,
	/(webcam|recorded you|your device (was|has been) (hacked|compromised))/,
	/(inheritance|beneficiary|next of kin|unclaimed funds)/,
];

const RISKY_EXTENSIONS = new Set([
	"html", "htm", "shtml", "xhtml", "svg", "iso", "img", "vhd", "vhdx", "js", "jse", "vbs", "vbe", "wsf", "wsh", "hta",
	"exe", "scr", "com", "bat", "cmd", "ps1", "msi", "lnk", "jar", "one", "cpl", "pif", "reg", "appx", "msix",
]);
const MACRO_EXTENSIONS = new Set(["docm", "xlsm", "pptm", "dotm", "xltm", "xlam"]);
const ARCHIVE_EXTENSIONS = new Set(["zip", "rar", "7z", "gz", "tar", "cab", "ace", "arj", "z"]);
const DOCUMENT_EXTENSIONS = new Set(["pdf", "doc", "docx", "xls", "xlsx", "jpg", "jpeg", "png", "txt", "csv", "ppt", "pptx"]);

const ZERO_WIDTH_CHARS = "[\\u200B-\\u200D\\u2060\\uFEFF\\u00AD\\u034F\\u180E]";

// ── Auth ───────────────────────────────────────────────────────────

/**
 * Authentication results added by Cloudflare's MX. Only the first
 * Authentication-Results header is ours; any later copy came from the
 * sender and is ignored.
 */
export function trustedAuthResults(headers: SpamHeader[]): AuthResults | null {
	const first = headers.find((header) => header.key.toLowerCase() === "authentication-results");
	if (!first) return null;
	const value = first.value.replace(/\([^)]*\)/g, " ");
	const authservId = value.trim().split(/[\s;]/)[0]?.toLowerCase();
	if (authservId !== "mx.cloudflare.net") return null;
	const results: AuthResults = {};
	for (const match of value.matchAll(/\b(spf|dkim|dmarc)\s*=\s*([a-z]+)/gi)) {
		const method = match[1].toLowerCase() as keyof AuthResults;
		const result = match[2].toLowerCase();
		// Several DKIM signatures can be present; any pass counts as a pass.
		if (method === "dkim" && results.dkim === "pass") continue;
		results[method] = result;
	}
	return results;
}

// ── Text helpers ───────────────────────────────────────────────────

function htmlToText(html: string): string {
	return html
		.replace(/<(style|script|head)[^>]*>[\s\S]*?<\/\1>/gi, " ")
		.replace(/<[^>]+>/g, " ")
		.replace(/&nbsp;/gi, " ")
		.replace(/&amp;/gi, "&")
		.replace(/&lt;/gi, "<")
		.replace(/&gt;/gi, ">")
		.replace(/&#(\d+);/g, (_, code) => String.fromCodePoint(Number(code)))
		.replace(/\s+/g, " ")
		.trim();
}

export function visibleText(message: Pick<SpamMessage, "html" | "text">): string {
	return message.text?.trim() ? message.text.replace(/\s+/g, " ").trim() : htmlToText(message.html || "");
}

interface Link {
	href: string;
	text: string;
}

function extractAnchors(html: string): Link[] {
	const links: Link[] = [];
	for (const match of html.matchAll(/<a\b[^>]*?\bhref\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s>]+))[^>]*>([\s\S]*?)<\/a>/gi)) {
		links.push({ href: (match[1] ?? match[2] ?? match[3] ?? "").trim(), text: htmlToText(match[4] ?? "") });
	}
	return links;
}

export function extractUrls(message: Pick<SpamMessage, "html" | "text">): string[] {
	const urls = new Set<string>();
	for (const link of extractAnchors(message.html || "")) if (/^https?:/i.test(link.href)) urls.add(link.href);
	for (const match of `${message.text || ""}`.matchAll(/https?:\/\/[^\s"'<>)\]]+/gi)) urls.add(match[0]);
	return [...urls];
}

function isIpHost(host: string) {
	return /^\d{1,3}(\.\d{1,3}){3}$/.test(host) || host.startsWith("[");
}

function tldOf(host: string) {
	return host.slice(host.lastIndexOf(".") + 1);
}

function extensionsOf(filename: string): string[] {
	return filename.toLowerCase().trim().split(".").slice(1).map((part) => part.trim()).filter(Boolean);
}

function hasMixedScript(value: string) {
	return value.split(/\s+/).some((word) => /\p{Script=Latin}/u.test(word) && /[\p{Script=Cyrillic}\p{Script=Greek}]/u.test(word));
}

function looksRandom(localPart: string) {
	const digits = (localPart.match(/\d/g) || []).length;
	if (localPart.length >= 8 && digits >= 4) return true;
	if (/^[a-f0-9]{12,}$/i.test(localPart)) return true;
	return localPart.length >= 10 && !/[aeiou]/i.test(localPart);
}

// ── Scoring ────────────────────────────────────────────────────────

export function scoreRules(message: SpamMessage, context: SpamContext = {}): SpamHit[] {
	const hits: SpamHit[] = [];
	const hit = (rule: string, score: number, reason: string) => hits.push({ rule, score, reason });
	const now = context.now ?? new Date();

	const fromAddress = (message.from?.address || "").toLowerCase();
	const fromName = message.from?.name || "";
	const fromDomain = fromAddress.includes("@") ? domainOf(fromAddress) : "";
	const fromBase = fromDomain ? baseDomain(fromDomain) : "";
	const headerKeys = new Set(message.headers.map((header) => header.key.toLowerCase()));

	// User decisions and relationship with the sender.
	if (context.senderVerdict === "block") hit("USER_BLOCKED_SENDER", 20, "You marked mail from this sender as spam");
	if (context.senderVerdict === "allow") hit("USER_ALLOWED_SENDER", -20, "You marked mail from this sender as not spam");
	if (context.knownContact) hit("KNOWN_CONTACT", -5, "You have sent mail to this sender");
	if (context.repliesToOurMessage) hit("REPLY_TO_OUR_MESSAGE", -3, "Replies to a message you sent");

	// Authentication (only Cloudflare's own verdict is trusted).
	const auth = trustedAuthResults(message.headers);
	if (auth) {
		if (auth.dmarc === "fail") hit("DMARC_FAIL", 3.5, "Fails DMARC for the From domain");
		else if (auth.dmarc === "pass") hit("DMARC_PASS", -1, "Passes DMARC");
		if (auth.spf === "fail") hit("SPF_FAIL", 1, "SPF fail");
		else if (auth.spf === "softfail") hit("SPF_SOFTFAIL", 0.5, "SPF softfail");
		if (auth.dkim === "fail") hit("DKIM_FAIL", 1, "DKIM signature failed");
		if (auth.dmarc !== "pass" && auth.dmarc !== "fail" && auth.spf !== "pass" && auth.dkim !== "pass") {
			hit("NO_AUTH", 1.5, "Neither SPF nor DKIM passed");
		}
	}

	// Sender identity.
	if (!fromAddress) hit("MISSING_FROM", 2, "No From address");
	const nameAddress = fromName.match(/[\w.+-]+@([\w-]+\.)+[\w-]+/)?.[0];
	if (nameAddress && fromBase && baseDomain(domainOf(nameAddress)) !== fromBase) {
		hit("DISPLAY_NAME_ADDRESS_MISMATCH", 2.5, `Display name shows ${nameAddress} but mail is from ${fromDomain}`);
	}
	if (fromName && fromDomain) {
		const flatDomain = fromDomain.replace(/[^a-z0-9]/g, "");
		const brand = BRANDS.find((entry) => entry.pattern.test(fromName));
		if (brand && !brand.tokens.some((token) => flatDomain.includes(token))) {
			hit("BRAND_IMPERSONATION", 3, `Display name "${fromName.slice(0, 60)}" is not sent from that brand's domain`);
		}
	}
	if (fromDomain && SUSPICIOUS_TLDS.has(tldOf(fromDomain))) hit("SUSPICIOUS_SENDER_TLD", 1.5, `Sender uses a .${tldOf(fromDomain)} domain`);

	const replyDomains = message.replyTo.map(domainOf).filter(Boolean);
	const foreignReply = replyDomains.find((domain) => fromBase && baseDomain(domain) !== fromBase);
	if (foreignReply) {
		hit("REPLY_TO_OTHER_DOMAIN", 1, `Replies go to ${foreignReply}, not ${fromDomain}`);
		if (FREEMAIL.has(foreignReply) && !FREEMAIL.has(fromDomain)) hit("REPLY_TO_FREEMAIL", 1.5, `Replies go to a free webmail address (${foreignReply})`);
	}

	// Header hygiene.
	if (!message.messageId && !headerKeys.has("message-id")) hit("MISSING_MESSAGE_ID", 1, "No Message-ID header");
	if (!headerKeys.has("date")) hit("MISSING_DATE", 1, "No Date header");
	else if (message.date) {
		const sent = Date.parse(message.date);
		if (Number.isNaN(sent)) hit("MALFORMED_DATE", 1, "Unparseable Date header");
		else if (sent - now.getTime() > 24 * 3_600_000) hit("DATE_IN_FUTURE", 1.5, "Dated more than a day in the future");
		else if (now.getTime() - sent > 7 * 24 * 3_600_000) hit("DATE_IN_PAST", 1, "Dated more than a week ago");
	}
	if (message.to.length === 0) hit("NO_TO", 1, "No visible To recipients");

	// Subject and names.
	const subject = message.subject || "";
	const letters = subject.replace(/[^\p{L}]/gu, "");
	if (letters.length >= 12 && letters.replace(/[^\p{Lu}]/gu, "").length / letters.length > 0.8) hit("SUBJECT_ALL_CAPS", 1, "Subject is in capitals");
	if (/[!?$€£]{3,}/.test(subject)) hit("SUBJECT_PUNCTUATION", 0.5, "Subject has repeated punctuation or currency symbols");
	if (new RegExp(ZERO_WIDTH_CHARS).test(subject + fromName)) hit("ZERO_WIDTH_HEADER", 1.5, "Hidden zero-width characters in subject or sender name");
	if (hasMixedScript(subject) || hasMixedScript(fromName)) hit("MIXED_SCRIPT", 2.5, "Look-alike letters from mixed alphabets");

	// Body content.
	const text = visibleText(message);
	const lowerText = `${subject}\n${text}`.toLowerCase().slice(0, 20_000);
	const zeroWidthInBody = ((message.text || message.html || "").match(new RegExp(ZERO_WIDTH_CHARS, "g")) || []).length;
	if (zeroWidthInBody > 10) hit("ZERO_WIDTH_BODY", 1, "Many hidden zero-width characters in the body");
	if (message.html && !message.text?.trim()) hit("HTML_ONLY", 0.5, "HTML with no plain-text part");
	if (message.html && /<img\b/i.test(message.html) && text.length < 150) hit("IMAGE_HEAVY", 1.5, "Mostly images with little text");

	const phraseHits = PHRASES.filter((pattern) => pattern.test(lowerText));
	if (phraseHits.length) hit("SUSPICIOUS_PHRASES", Math.min(phraseHits.length * 0.75, 3), `${phraseHits.length} phishing or scam phrase${phraseHits.length > 1 ? "s" : ""}`);

	// Links.
	const anchors = extractAnchors(message.html || "");
	const mismatch = anchors.find((link) => {
		const hrefHost = hostOfUrl(link.href);
		const shown = link.text.match(/^(?:https?:\/\/)?((?:[a-z0-9-]+\.)+[a-z]{2,})(?:[/:?#]\S*)?$/i)?.[1];
		return hrefHost && shown && baseDomain(shown) !== baseDomain(hrefHost);
	});
	if (mismatch) hit("LINK_TEXT_MISMATCH", 2.5, `Link shows ${mismatch.text.slice(0, 60)} but goes to ${hostOfUrl(mismatch.href)}`);
	if (anchors.some((link) => /^\s*data:/i.test(link.href))) hit("DATA_URI_LINK", 2.5, "Link opens an embedded data: URL");

	const hosts = extractUrls(message).map(hostOfUrl).filter((host): host is string => !!host);
	if (hosts.some(isIpHost)) hit("IP_ADDRESS_LINK", 2.5, "Link points to a raw IP address");
	const shortener = hosts.find((host) => SHORTENERS.has(host));
	if (shortener) hit("URL_SHORTENER", 1, `Link uses a URL shortener (${shortener})`);
	const badTld = hosts.find((host) => !isIpHost(host) && SUSPICIOUS_TLDS.has(tldOf(host)));
	if (badTld) hit("SUSPICIOUS_LINK_TLD", 1, `Link to a .${tldOf(badTld)} domain`);

	// Attachments.
	for (const attachment of message.attachments) {
		const extensions = extensionsOf(attachment.filename || "");
		const last = extensions.at(-1) ?? "";
		if (extensions.length >= 2 && DOCUMENT_EXTENSIONS.has(extensions.at(-2)!) && !DOCUMENT_EXTENSIONS.has(last)) {
			hit("DOUBLE_EXTENSION", 3, `Attachment disguised with a double extension (${attachment.filename})`);
			break;
		}
	}
	const risky = message.attachments.find((attachment) => RISKY_EXTENSIONS.has(extensionsOf(attachment.filename || "").at(-1) ?? ""));
	if (risky) hit("RISKY_ATTACHMENT", 3, `Risky attachment type (${risky.filename})`);
	if (message.attachments.some((attachment) => MACRO_EXTENSIONS.has(extensionsOf(attachment.filename || "").at(-1) ?? ""))) hit("MACRO_ATTACHMENT", 1.5, "Office document with macros");
	if (message.attachments.some((attachment) => ARCHIVE_EXTENSIONS.has(extensionsOf(attachment.filename || "").at(-1) ?? ""))) hit("ARCHIVE_ATTACHMENT", 0.5, "Compressed archive attachment");

	// Delivery pattern.
	if (context.newAddress) {
		hit("NEW_ADDRESS", 1.5, "Sent to an address without its own mailbox");
		const local = message.envelopeTo.slice(0, message.envelopeTo.lastIndexOf("@"));
		if (looksRandom(local)) hit("RANDOM_RECIPIENT", 1, "Recipient address looks randomly generated");
	}
	if ((context.recentFromSender ?? 0) >= 10) hit("SENDER_BURST", 1.5, `${context.recentFromSender} messages from this sender in the last hour`);

	return hits;
}

export function totalScore(hits: SpamHit[]): number {
	return Math.round(hits.reduce((sum, hit) => sum + hit.score, 0) * 100) / 100;
}
