// Copyright (c) 2026 Cloudflare, Inc.
// Licensed under the Apache 2.0 license found in the LICENSE file or at:
//     https://opensource.org/licenses/Apache-2.0

/**
 * Inbound spam classification: heuristic rules first, then a Workers AI
 * opinion for mail the rules could not settle, within a daily budget.
 */

import type { Env } from "../../types";
import { classifyWithAi, DEFAULT_AI_DAILY_LIMIT, reserveAiCall, type AiVerdict } from "./ai";
import { scoreRules, SPAM_THRESHOLD, totalScore, type SpamContext, type SpamHit, type SpamMessage } from "./rules";

export type SpamMode = "off" | "shadow" | "enforce";

export interface SpamReport {
	mode: SpamMode;
	verdict: "spam" | "ham";
	/** Where the message is delivered. Shadow mode only honours senders the user blocked. */
	deliverTo: "spam" | "inbox";
	score: number;
	threshold: number;
	ruleScore: number;
	hits: SpamHit[];
	ai: (AiVerdict & { model: string }) | { skipped: string };
}

/** Rule scores at or beyond these bounds are not worth an AI call. */
const DECIDED_SPAM = 9;
const DECIDED_HAM = -3;

function setting(env: Env, name: "SPAM_FILTER_MODE" | "SPAM_AI_DAILY_LIMIT"): string {
	return String((env as unknown as Record<string, unknown>)[name] ?? "").trim();
}

export function spamFilterMode(env: Env): SpamMode {
	const mode = (setting(env, "SPAM_FILTER_MODE") || "shadow").toLowerCase();
	return mode === "off" || mode === "enforce" ? mode : "shadow";
}

function aiDailyLimit(env: Env) {
	const raw = setting(env, "SPAM_AI_DAILY_LIMIT");
	const value = Number(raw);
	return raw && Number.isFinite(value) ? value : DEFAULT_AI_DAILY_LIMIT;
}

async function aiOpinion(env: Env, message: SpamMessage, context: SpamContext, ruleScore: number): Promise<SpamReport["ai"]> {
	if (context.senderVerdict || context.knownContact || context.repliesToOurMessage) return { skipped: "trusted or user-ruled sender" };
	if (ruleScore >= DECIDED_SPAM || ruleScore <= DECIDED_HAM) return { skipped: "rules decided" };
	if (!env.AI) return { skipped: "Workers AI not bound" };
	if (!await reserveAiCall(env.BUCKET, aiDailyLimit(env), context.now)) return { skipped: "daily AI budget used" };
	try {
		const verdict = await classifyWithAi(env.AI, message);
		return verdict ? { ...verdict, model: "llama-3.1-8b" } : { skipped: "unreadable AI reply" };
	} catch (error) {
		console.error("Spam AI classifier failed:", (error as Error).message);
		return { skipped: "AI error" };
	}
}

export async function classifyInbound(env: Env, message: SpamMessage, context: SpamContext): Promise<SpamReport> {
	const mode = spamFilterMode(env);
	const hits = scoreRules(message, context);
	const ruleScore = totalScore(hits);
	const ai = await aiOpinion(env, message, context, ruleScore);
	const score = Math.round((ruleScore + ("score" in ai ? ai.score : 0)) * 100) / 100;
	const verdict = score >= SPAM_THRESHOLD ? "spam" : "ham";
	const deliverTo = verdict === "spam" && (mode === "enforce" || context.senderVerdict === "block") ? "spam" : "inbox";
	return { mode, verdict, deliverTo, score, threshold: SPAM_THRESHOLD, ruleScore, hits, ai };
}

export { SPAM_THRESHOLD, type SpamContext, type SpamMessage } from "./rules";
