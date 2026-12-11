import type { TaskRoles } from "../types/index.ts";

export const TASK_ROLE_FIELDS = [
	{ field: "taskAuthor", key: "task_author", label: "Автор задачи" },
	{ field: "taskAnalyst", key: "task_analyst", label: "Аналитик" },
	{ field: "taskDeveloper", key: "task_developer", label: "Разработчик" },
	{ field: "taskTester", key: "task_tester", label: "Тестировщик" },
] as const satisfies ReadonlyArray<{ field: keyof TaskRoles; key: string; label: string }>;

export class InvalidTaskRoleError extends Error {
	constructor(
		readonly field: keyof TaskRoles,
		label: string,
	) {
		super(`Поле «${label}» должно содержать однострочный текст или null.`);
	}
}

export function normalizeTaskRoles(input: TaskRoles): TaskRoles {
	const roles: TaskRoles = {};
	for (const { field, label } of TASK_ROLE_FIELDS) {
		if (!Object.hasOwn(input, field)) continue;
		const value = input[field];
		if (value !== null && (typeof value !== "string" || /[\r\n]/.test(value))) {
			throw new InvalidTaskRoleError(field, label);
		}
		roles[field] = value?.trim() || null;
	}
	return roles;
}
