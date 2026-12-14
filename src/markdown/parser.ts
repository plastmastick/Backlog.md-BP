import type {
	AcceptanceCriterion,
	Decision,
	Document,
	Milestone,
	ParsedMarkdown,
	Task,
	TaskRoles,
	TaskStageEntry,
} from "../types/index.ts";
import { parseSourceQuestion } from "../utils/decision-source-question.ts";
import { normalizeDueDate } from "../utils/due-date.ts";
import { normalizePriorityValue } from "../utils/priority-config.ts";
import { validateStageHistory } from "../utils/stage-durations.ts";
import { parseTaskActivity } from "../utils/task-activity.ts";
import { readTaskGeneration } from "../utils/task-generation.ts";
import { getTaskRevision } from "../utils/task-revision.ts";
import { TASK_ROLE_FIELDS } from "../utils/task-roles.ts";
import { readTaskWorkOptions } from "../utils/task-work-options.ts";
import { markdownHeader, readMarkdownFile } from "./document-file.ts";
import { parseNormalizedFrontmatter } from "./frontmatter.ts";
import {
	AcceptanceCriteriaManager,
	CommentsManager,
	DefinitionOfDoneManager,
	getDecisionSections,
	getStructuredSections,
} from "./structured-sections.ts";
import { readTaskQuestions } from "./task-questions.ts";

function normalizeDate(value: unknown): string {
	if (!value) return "";
	if (value instanceof Date) {
		return value.toISOString();
	}
	const str = String(value)
		.trim()
		.replace(/^['"]|['"]$/g, "");
	if (!str) return "";

	// Check for date-only format (YYYY-MM-DD)
	const match = str.match(/^(\d{4})-(\d{2})-(\d{2})$/);
	if (match) {
		return `${match[1]}-${match[2]}-${match[3]}`;
	}
	return str;
}

export function parseMarkdown(content: string, dateFields: readonly string[] = []): ParsedMarkdown {
	const parsed = parseNormalizedFrontmatter(content, dateFields);
	return {
		frontmatter: parsed.data,
		content: parsed.content.trim(),
	};
}

export class TaskDependenciesParseError extends Error {
	constructor(taskId: string, entryIndex?: number) {
		const location = entryIndex === undefined ? "the field" : `entry ${entryIndex + 1}`;
		super(
			`Invalid dependencies in task ${taskId || "(missing id)"}: ${location} contains a mapping or nested list. Use a list of task IDs in the task Markdown.`,
		);
		this.name = "TaskDependenciesParseError";
	}
}

function isStructuredDependency(value: unknown): boolean {
	return Array.isArray(value) || Object.prototype.toString.call(value) === "[object Object]";
}

function parseStatusHistory(value: unknown, status: string): TaskStageEntry[] | undefined {
	if (!Array.isArray(value)) return undefined;
	const history = value.map((entry: unknown) => {
		if (typeof entry !== "object" || !entry || !("status" in entry) || !("entered_at" in entry)) return undefined;
		return {
			status: entry.status,
			enteredAt: entry.entered_at,
			...("initial" in entry && { initial: entry.initial }),
		};
	});
	return validateStageHistory(history, status);
}

export function parseTask(content: string): Task {
	const { frontmatter, content: rawContent } = parseMarkdown(content, ["created_date", "updated_date"]);
	const id = String(frontmatter.id || "");
	const status = String(frontmatter.status || "");
	const statusHistory = parseStatusHistory(frontmatter.status_history, status);
	const activityHistory = parseTaskActivity(frontmatter.activity_history);
	const taskGeneration = readTaskGeneration(frontmatter.task_generation);
	const workOptions = readTaskWorkOptions(frontmatter.work_options);
	const dependencies = frontmatter.dependencies;
	if (Array.isArray(dependencies)) {
		const invalidIndex = dependencies.findIndex(isStructuredDependency);
		if (invalidIndex !== -1) throw new TaskDependenciesParseError(id, invalidIndex);
	} else if (isStructuredDependency(dependencies)) {
		throw new TaskDependenciesParseError(id);
	}

	const priority = normalizePriorityValue(frontmatter.priority ? String(frontmatter.priority) : undefined);

	// Parse structured acceptance criteria (checked/text/index) from all sections
	const structuredCriteria: AcceptanceCriterion[] = AcceptanceCriteriaManager.parseAllCriteria(rawContent);
	const structuredDefinitionOfDone: AcceptanceCriterion[] = DefinitionOfDoneManager.parseAllCriteria(rawContent);
	const comments = CommentsManager.parseAllComments(rawContent);
	const questions = readTaskQuestions(rawContent);

	const sections = getStructuredSections(rawContent);
	const roles: TaskRoles = {};
	for (const { field, key } of TASK_ROLE_FIELDS) {
		const value = frontmatter[key];
		if (typeof value === "string" && value.trim()) roles[field] = value;
	}

	return {
		revision: getTaskRevision(content),
		id,
		...(taskGeneration && { taskGeneration }),
		title: String(frontmatter.title || ""),
		...(typeof frontmatter.jira_key === "string" && { jiraKey: frontmatter.jira_key }),
		...(typeof frontmatter.project_key === "string" && { projectKey: frontmatter.project_key }),
		...(typeof frontmatter.jira_title === "string" && { jiraTitle: frontmatter.jira_title }),
		status,
		...(statusHistory && { statusHistory }),
		...(activityHistory && { activityHistory }),
		...(workOptions.length > 0 && { workOptions }),
		assignee: Array.isArray(frontmatter.assignee)
			? frontmatter.assignee.map(String)
			: frontmatter.assignee
				? [String(frontmatter.assignee)]
				: [],
		...roles,
		reporter: frontmatter.reporter ? String(frontmatter.reporter) : undefined,
		createdDate: normalizeDate(frontmatter.created_date),
		updatedDate: frontmatter.updated_date ? normalizeDate(frontmatter.updated_date) : undefined,
		dueDate: normalizeDueDate(frontmatter.due_date, "due_date"),
		labels: Array.isArray(frontmatter.labels) ? frontmatter.labels.map(String) : [],
		milestone: frontmatter.milestone ? String(frontmatter.milestone) : undefined,
		dependencies: Array.isArray(dependencies) ? dependencies.map(String) : [],
		references: Array.isArray(frontmatter.references) ? frontmatter.references.map(String) : [],
		documentation: Array.isArray(frontmatter.documentation) ? frontmatter.documentation.map(String) : [],
		decisions: Array.isArray(frontmatter.decisions) ? frontmatter.decisions.map(String) : [],
		modifiedFiles: Array.isArray(frontmatter.modified_files) ? frontmatter.modified_files.map(String) : [],
		rawContent,
		acceptanceCriteriaItems: structuredCriteria,
		definitionOfDoneItems: structuredDefinitionOfDone,
		description: sections.description ?? "",
		implementationPlan: sections.implementationPlan,
		implementationNotes: sections.implementationNotes,
		comments,
		...(questions.length > 0 && { questions }),
		finalSummary: sections.finalSummary,
		parentTaskId: frontmatter.parent_task_id ? String(frontmatter.parent_task_id) : undefined,
		subtasks: Array.isArray(frontmatter.subtasks) ? frontmatter.subtasks.map(String) : undefined,
		priority,
		type: frontmatter.type ? String(frontmatter.type) : undefined,
		ordinal: frontmatter.ordinal !== undefined ? Number(frontmatter.ordinal) : undefined,
		onStatusChange: frontmatter.onStatusChange ? String(frontmatter.onStatusChange) : undefined,
	};
}

export function parseDecision(content: string): Decision {
	const { frontmatter, content: rawContent } = parseMarkdown(content, ["date", "updated_date"]);
	const sections = getDecisionSections(rawContent);
	const receipt = frontmatter.promotion_pending;
	const pendingPromotion =
		typeof receipt === "object" &&
		receipt &&
		"sourceHash" in receipt &&
		typeof receipt.sourceHash === "string" &&
		"sourceFile" in receipt &&
		typeof receipt.sourceFile === "string"
			? { sourceHash: receipt.sourceHash, sourceFile: receipt.sourceFile }
			: undefined;

	return {
		id: String(frontmatter.id || ""),
		title: String(frontmatter.title || ""),
		date: normalizeDate(frontmatter.date),
		updatedDate: frontmatter.updated_date ? normalizeDate(frontmatter.updated_date) : undefined,
		sourceQuestion: parseSourceQuestion(frontmatter.source_question),
		...(typeof frontmatter.answer_promotion === "string" && { promotionId: frontmatter.answer_promotion }),
		...(typeof frontmatter.source_project === "string" && { sourceProject: frontmatter.source_project }),
		...(typeof frontmatter.source_decision === "string" && { sourceDecisionId: frontmatter.source_decision }),
		...(pendingPromotion && { pendingPromotion }),
		supersededBy: frontmatter.superseded_by ? String(frontmatter.superseded_by) : undefined,
		status: String(frontmatter.status || "proposed"),
		context: sections.context ?? "",
		decision: sections.decision ?? "",
		consequences: sections.consequences ?? "",
		alternatives: sections.alternatives,
		rawContent, // Raw markdown content without frontmatter
	};
}

export function parseDocument(content: string, path?: string): Document {
	const header = path === undefined ? "" : markdownHeader(content);
	if (path !== undefined && !header) {
		return readMarkdownFile(content.replace(/^\uFEFF/, ""), path, "");
	}
	const { frontmatter, content: rawContent } = parseMarkdown(content, ["created_date", "updated_date"]);
	if (path !== undefined && !Object.hasOwn(frontmatter, "id")) {
		return readMarkdownFile(content.slice(header.length), path, String(frontmatter.title || ""));
	}
	const receipt = frontmatter.promotion_pending;
	const pendingPromotion =
		typeof receipt === "object" &&
		receipt &&
		"sourceHash" in receipt &&
		typeof receipt.sourceHash === "string" &&
		"sourceFile" in receipt &&
		typeof receipt.sourceFile === "string"
			? { sourceHash: receipt.sourceHash, sourceFile: receipt.sourceFile }
			: undefined;
	return {
		...(path !== undefined && { path }),
		id: String(frontmatter.id || ""),
		title: String(frontmatter.title || ""),
		createdDate: normalizeDate(frontmatter.created_date),
		updatedDate: frontmatter.updated_date ? normalizeDate(frontmatter.updated_date) : undefined,
		...(typeof frontmatter.source_project === "string" && { sourceProject: frontmatter.source_project }),
		...(typeof frontmatter.source_document === "string" && { sourceDocumentId: frontmatter.source_document }),
		...(pendingPromotion && { pendingPromotion }),
		rawContent,
		labels: Array.isArray(frontmatter.labels) ? frontmatter.labels.map(String) : undefined,
	};
}

export function parseMilestone(content: string): Milestone {
	const { frontmatter, content: rawContent } = parseMarkdown(content);

	return {
		id: String(frontmatter.id || ""),
		title: String(frontmatter.title || ""),
		dueDate: normalizeDueDate(frontmatter.due_date, "due_date"),
		description: extractSection(rawContent, "Description") || "",
		rawContent,
	};
}

export function extractSection(content: string, sectionTitle: string): string | undefined {
	// Normalize to LF for reliable matching across platforms
	const src = content.replace(/\r\n/g, "\n");
	const regex = new RegExp(`(?:^|\\n)## ${sectionTitle}[\\t ]*(?=\\n|$)([\\s\\S]*?)(?=\\n## |$)`, "i");
	const match = src.match(regex);
	return match?.[1]?.trim();
}
