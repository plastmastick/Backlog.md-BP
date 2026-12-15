import type { Task, TaskActivityEntry, TaskAssignmentField } from "../types/index.ts";
import { TASK_ROLE_FIELDS } from "./task-roles.ts";

const fields = ["assignee", ...TASK_ROLE_FIELDS.map(({ field }) => field)] as const;
const sentences = new Intl.Segmenter("en", { granularity: "sentence" });

export function normalizeFunctionalSummary(value: unknown): string {
	if (
		typeof value !== "string" ||
		!/[^\p{P}\s]/u.test(value) ||
		Array.from(sentences.segment(value.trim())).length > 3
	) {
		throw new Error("Functional summary must contain one to three sentences.");
	}
	return value.trim();
}

export function parseTaskActivity(value: unknown): TaskActivityEntry[] | undefined {
	if (!Array.isArray(value) || !value.length) return undefined;
	if (!value.every(isTaskActivity)) return undefined;
	return value;
}

function isTaskActivity(value: unknown): value is TaskActivityEntry {
	if (
		!value ||
		typeof value !== "object" ||
		!("at" in value) ||
		typeof value.at !== "string" ||
		!value.at.endsWith("Z") ||
		!Number.isFinite(Date.parse(value.at)) ||
		!("kind" in value)
	)
		return false;
	if (value.kind === "summary") return "text" in value && typeof value.text === "string" && Boolean(value.text.trim());
	const strings = (list: unknown) => Array.isArray(list) && list.every((item) => typeof item === "string");
	return (
		value.kind === "assignment" &&
		"field" in value &&
		fields.some((field) => field === value.field) &&
		"from" in value &&
		strings(value.from) &&
		"to" in value &&
		strings(value.to)
	);
}

export function newTaskActivity(previous: Task, next: Task, summary?: string): TaskActivityEntry[] {
	const at = new Date().toISOString();
	const values = (task: Task, field: TaskAssignmentField): string[] => {
		const list = field === "assignee" ? task.assignee : [task[field] ?? ""];
		return [...new Set(list.map((item) => item.trim()).filter(Boolean))];
	};
	const entries: TaskActivityEntry[] = [];
	for (const field of fields) {
		const from = values(previous, field);
		const to = values(next, field);
		if (from.length !== to.length || from.some((item, index) => to[index] !== item)) {
			entries.push({ kind: "assignment", at, field, from, to });
		}
	}
	if (summary !== undefined) entries.push({ kind: "summary", at, text: summary });
	return entries;
}
