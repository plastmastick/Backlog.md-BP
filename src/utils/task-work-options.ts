import { TASK_WORK_OPTIONS, type TaskWorkOption } from "../types/index.ts";

/** Read the supported set from Markdown without giving unknown entries any meaning. */
export function readTaskWorkOptions(value: unknown): TaskWorkOption[] {
	return Array.isArray(value) ? TASK_WORK_OPTIONS.filter((option) => value.includes(option)) : [];
}

export class InvalidTaskWorkOptionsError extends Error {
	constructor() {
		super(`Work options must be a list containing only ${TASK_WORK_OPTIONS.join(", ")}.`);
	}
}

export function normalizeTaskWorkOptions(value: unknown): TaskWorkOption[] | undefined {
	if (value === undefined) return undefined;
	const options = readTaskWorkOptions(value);
	if (!Array.isArray(value) || value.some((entry) => !options.some((option) => entry === option))) {
		throw new InvalidTaskWorkOptionsError();
	}
	return options;
}
