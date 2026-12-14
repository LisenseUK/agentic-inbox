import { z } from "zod";
import type { MailboxDO } from "../durableObject";
import type { Env } from "../types";
import { Folders } from "../../shared/folders";
import { storeAttachments, type StoredAttachment } from "./attachments";

export const draftAttachments = z.array(z.object({
	filename: z.string().min(1).max(255),
	type: z.string().min(1).max(255).regex(/^[^\r\n]+$/),
	content: z.string().base64().describe("Base64 file bytes, without a data URL prefix"),
	disposition: z.enum(["attachment", "inline"]).default("attachment"),
	contentId: z.string().optional(),
})).optional().describe("Complete file list. Omit to keep existing files, or pass [] to remove all.");

export type DraftAttachments = z.infer<typeof draftAttachments>;

export async function removeFiles(bucket: Env["BUCKET"], id: string, files: Pick<StoredAttachment, "id" | "filename">[]) {
	if (files.length) await bucket.delete(files.map(file => `attachments/${id}/${file.id}/${file.filename}`));
}

export async function persistDraft(
	bucket: Env["BUCKET"],
	stub: DurableObjectStub<MailboxDO>,
	email: Parameters<MailboxDO["createEmail"]>[1],
	files: DraftAttachments,
	update = false,
) {
	const uploaded: StoredAttachment[] = [];
	let removed: Pick<StoredAttachment, "id" | "filename">[] = [];
	try {
		for (const file of files ?? []) uploaded.push(...await storeAttachments(bucket, email.id, [file]));
		if (update) {
			const previous = await stub.updateDraft(email, files === undefined ? undefined : uploaded);
			if (!previous) {
				await removeFiles(bucket, email.id, uploaded);
				return false;
			}
			removed = previous;
		} else {
			await stub.createEmail(Folders.DRAFT, email, uploaded);
		}
	} catch (error) {
		await removeFiles(bucket, email.id, uploaded);
		throw error;
	}
	// A cleanup failure must never remove newly committed files.
	await removeFiles(bucket, email.id, removed).catch(() => console.error("Draft file cleanup failed"));
	return true;
}
