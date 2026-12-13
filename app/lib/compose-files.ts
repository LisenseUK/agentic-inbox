import api from "~/services/api";
import type { Attachment, OutgoingAttachment } from "~/types";

export type ComposeFile = File | Attachment;

export async function encodeFiles(mailboxId: string, draftId: string | undefined, files: ComposeFile[]) {
	const attachments: OutgoingAttachment[] = [];
	for (const file of files) {
		const saved = "filename" in file;
		let blob: Blob;
		if (saved) {
			if (!draftId) throw new Error("Missing draft for attachment");
			blob = await api.getAttachment(mailboxId, draftId, file.id);
			if (blob.size !== file.size) throw new Error("Incomplete attachment: " + file.filename);
		} else blob = file;
		const content = await new Promise<string>((resolve, reject) => {
			const reader = new FileReader();
			reader.onload = () => resolve(String(reader.result).split(",")[1] ?? "");
			reader.onerror = () => reject(new Error("Could not read attachment"));
			reader.readAsDataURL(blob);
		});
		attachments.push({
			filename: saved ? file.filename : file.name,
			type: (saved ? file.mimetype : file.type) || "application/octet-stream",
			disposition: saved && file.disposition === "inline" ? "inline" : "attachment",
			contentId: saved ? file.content_id ?? undefined : undefined,
			content,
		});
	}
	return attachments;
}
