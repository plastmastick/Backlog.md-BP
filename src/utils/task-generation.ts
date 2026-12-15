import { createHash } from "node:crypto";
import type { BigIntStats } from "node:fs";
import { isDeepStrictEqual } from "node:util";
import { parseNormalizedFrontmatter } from "../markdown/frontmatter.ts";

export function readTaskGeneration(value: unknown): string | undefined {
	if (typeof value !== "string") return undefined;
	return /^(?:[a-f0-9]{64}|[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12})$/.test(value) ? value : undefined;
}

/** Local evidence for a legacy file until its next ordinary save can persist the same identity. */
export function legacyTaskGeneration(file: BigIntStats): string | undefined {
	if (file.ino === 0n || file.birthtimeNs <= 0n) return undefined;
	return createHash("sha256").update(`${file.dev}:${file.ino}:${file.birthtimeNs}`).digest("hex");
}

/** Preserve the identity of a legacy task when its file is intentionally being replaced. */
export function preserveTaskGeneration(content: string, generation: string | undefined): string {
	if (!generation) return content;
	const before = parseNormalizedFrontmatter(content);
	if (readTaskGeneration(before.data.task_generation)) return content;
	const opening = /^\uFEFF?---[ \t]*(?:ya?ml)?[ \t]*\r?\n/i.exec(content);
	const closing = opening && /^---\r?$/m.exec(content.slice(opening[0].length));
	if (!opening || !closing || Object.hasOwn(before.data, "task_generation")) {
		throw new Error("Cannot preserve legacy task identity in its Markdown header.");
	}
	const end = opening[0].length + closing.index;
	const newline = opening[0].endsWith("\r\n") ? "\r\n" : "\n";
	const replacement = `${content.slice(0, end)}task_generation: '${generation}'${newline}${content.slice(end)}`;
	const after = parseNormalizedFrontmatter(replacement);
	if (
		before.content !== after.content ||
		!isDeepStrictEqual({ ...before.data, task_generation: generation }, after.data)
	) {
		throw new Error("Cannot preserve legacy task identity without changing other metadata.");
	}
	return replacement;
}
