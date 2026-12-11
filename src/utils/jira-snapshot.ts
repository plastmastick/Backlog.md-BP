import type { Task } from "../types/index.ts";

type JiraFields = Pick<Task, "jiraKey" | "jiraTitle">;

export function readJiraSnapshot(task: JiraFields): { jiraKey: string; jiraTitle: string } | undefined {
	const { jiraKey, jiraTitle } = task;
	if (typeof jiraKey !== "string" || !/^[A-Z][A-Z0-9]*-[1-9][0-9]*$/.test(jiraKey)) return undefined;
	if (typeof jiraTitle !== "string" || /[\r\n\u0085\u2028\u2029]/.test(jiraTitle) || !jiraTitle.trim())
		return undefined;
	return { jiraKey, jiraTitle: jiraTitle.trim() };
}

export function normalizeJiraSnapshotUpdate(input: JiraFields): Required<JiraFields> | undefined {
	if (!Object.hasOwn(input, "jiraKey") && !Object.hasOwn(input, "jiraTitle")) return undefined;
	if (input.jiraKey === null && input.jiraTitle === null) return { jiraKey: null, jiraTitle: null };
	const snapshot = readJiraSnapshot(input);
	if (!snapshot) {
		throw new Error("Укажите ключ Jira в формате DEMO-17 и непустое однострочное название либо очистите оба поля.");
	}
	return snapshot;
}
