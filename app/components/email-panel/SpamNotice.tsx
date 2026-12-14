// Copyright (c) 2026 Cloudflare, Inc.
// Licensed under the Apache 2.0 license found in the LICENSE file or at:
//     https://opensource.org/licenses/Apache-2.0

import { Button } from "@cloudflare/kumo";
import { WarningOctagonIcon } from "@phosphor-icons/react";
import { useState } from "react";
import type { Email } from "~/types";

interface SpamReport {
	mode?: "off" | "shadow" | "enforce";
	verdict?: "spam" | "ham";
	score?: number;
	threshold?: number;
	hits?: { rule: string; score: number; reason: string }[];
	ai?: { label?: string; confidence?: number; score?: number; skipped?: string };
}

function parseReport(value?: string | null): SpamReport | null {
	if (!value) return null;
	try {
		return JSON.parse(value) as SpamReport;
	} catch {
		return null;
	}
}

/**
 * Explains why a message is (or would be) spam. Shown for mail in the
 * Spam folder and, in shadow mode, for inbox mail the filter flagged.
 */
export default function SpamNotice({ email, inSpamFolder, onNotSpam }: { email: Email; inSpamFolder: boolean; onNotSpam: () => void }) {
	const [expanded, setExpanded] = useState(false);
	const report = parseReport(email.spam_report);
	if (!inSpamFolder && report?.verdict !== "spam") return null;

	const reasons = (report?.hits ?? []).filter((hit) => hit.score > 0).sort((a, b) => b.score - a.score);
	const ai = report?.ai?.label ? `AI: ${report.ai.label} (${Math.round((report.ai.confidence ?? 0) * 100)}%)` : null;
	const title = inSpamFolder
		? "This message is in Spam"
		: "The spam filter would have sent this to Spam (testing mode)";

	return (
		<div className="mx-4 mt-3 rounded-lg border border-kumo-line bg-kumo-tint px-3 py-2.5 text-sm md:mx-6">
			<div className="flex items-start gap-2">
				<WarningOctagonIcon size={18} className="mt-0.5 shrink-0 text-kumo-warning" />
				<div className="min-w-0 flex-1">
					<div className="font-medium text-kumo-default">{title}</div>
					{report?.score != null && (
						<div className="text-kumo-subtle">
							Score {report.score} (threshold {report.threshold ?? 5}){ai ? ` · ${ai}` : ""}
							{reasons.length > 0 && (
								<button type="button" className="ml-2 underline" onClick={() => setExpanded((value) => !value)}>
									{expanded ? "Hide reasons" : "Why?"}
								</button>
							)}
						</div>
					)}
					{expanded && (
						<ul className="mt-1.5 list-disc pl-5 text-kumo-subtle">
							{reasons.map((hit) => (
								<li key={hit.rule}>
									{hit.reason} <span className="text-xs">(+{hit.score})</span>
								</li>
							))}
						</ul>
					)}
				</div>
				{inSpamFolder && (
					<Button variant="secondary" size="sm" onClick={onNotSpam}>
						Not spam
					</Button>
				)}
			</div>
		</div>
	);
}
