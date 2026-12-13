import { Button } from "@cloudflare/kumo";
import { PaperclipIcon, XIcon } from "@phosphor-icons/react";
import { useRef, type Dispatch, type SetStateAction } from "react";
import type { ComposeFile } from "~/lib/compose-files";

export default function ComposeAttachments({ files, setFiles, disabled }: {
	files: ComposeFile[];
	setFiles: Dispatch<SetStateAction<ComposeFile[]>>;
	disabled: boolean;
}) {
	const picker = useRef<HTMLInputElement>(null);
	return (
		<div className="flex flex-wrap items-center gap-2">
			<input hidden multiple type="file" ref={picker} disabled={disabled} onChange={event => {
				const added = Array.from(event.currentTarget.files ?? []);
				setFiles(current => [...current, ...added]);
				event.currentTarget.value = "";
			}} />
			<Button type="button" variant="secondary" size="sm" disabled={disabled}
				icon={<PaperclipIcon size={14} />} onClick={() => picker.current?.click()}>Attach files</Button>
			{files.map((file, index) => {
				const name = "filename" in file ? file.filename : file.name;
				return (
					<div key={index} className="flex max-w-full items-center gap-1 rounded-md border border-kumo-line px-2 text-sm">
						<span className="truncate" title={name}>{name}</span>
						<Button type="button" variant="ghost" size="sm" aria-label={`Remove ${name}`} disabled={disabled}
							onClick={() => setFiles(current => current.filter((_, i) => i !== index))}><XIcon size={14} /></Button>
					</div>
				);
			})}
		</div>
	);
}
