import { randomUUID } from "node:crypto";
import { mkdir, readdir, readFile, rename, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { fromMarkdown } from "mdast-util-from-markdown";
import lockfile from "proper-lockfile";
import { parseFrontmatter, stringifyFrontmatter } from "../markdown/frontmatter.ts";
import type { Task } from "../types/index.ts";
import type { Release, ReleaseComponent, ReleaseDetail } from "../types/release.ts";
import { normalizeDueDate } from "../utils/due-date.ts";
import { readJiraSnapshot } from "../utils/jira-snapshot.ts";
import { canonicalTaskId } from "../utils/task-id.ts";
import type { Core } from "./backlog.ts";
import type { TaskIdentityIndex } from "./task-identity-index.ts";

const RELEASE_ID = /^release-[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/;
const CHECKS_HEADING = "Действия пользователя для проверки функционала";

interface ReleaseDiagnostics {
	taskIds?: string[];
	unavailableTaskIds?: string[];
	prompt?: string;
}

export class ReleaseError extends Error implements ReleaseDiagnostics {
	taskIds?: string[];
	unavailableTaskIds?: string[];
	prompt?: string;

	constructor(
		readonly status: number,
		message: string,
		details?: ReleaseDiagnostics,
	) {
		super(message);
		this.name = "ReleaseError";
		Object.assign(this, details);
	}
}

function isMissingFile(error: unknown): boolean {
	return error instanceof Error && "code" in error && error.code === "ENOENT";
}

function readObject(value: unknown, field: string): Record<string, unknown> {
	if (typeof value !== "object" || value === null || Array.isArray(value)) {
		throw new ReleaseError(400, `${field} должен быть объектом.`);
	}
	return value as Record<string, unknown>;
}

function readText(value: unknown, field: string, singleLine = true): string {
	if (typeof value !== "string" || !value.trim() || (singleLine && /[\r\n\u0085\u2028\u2029]/.test(value))) {
		throw new ReleaseError(400, `${field}: требуется непустой ${singleLine ? "однострочный текст" : "текст"}.`);
	}
	return value.trim();
}

function readDate(value: unknown, field: string): string {
	if (typeof value === "string" && /^\d{4}-\d{2}-\d{2}$/.test(value)) {
		try {
			if (normalizeDueDate(value) === value) return value;
		} catch {
			// Use the same error for malformed and impossible calendar dates.
		}
	}
	throw new ReleaseError(400, `${field}: требуется календарная дата в формате YYYY-MM-DD.`);
}

function readComponents(value: unknown, field: string): ReleaseComponent[] {
	if (!Array.isArray(value)) throw new ReleaseError(400, `${field}: требуется массив компонентов.`);
	return Array.from(value, (item, index) => {
		const fieldPath = `${field}[${index}]`;
		const data = readObject(item, fieldPath);
		return {
			name: readText(data.name, `${fieldPath}.name`),
			tag: readText(data.tag, `${fieldPath}.tag`),
			rollback: readText(data.rollback, `${fieldPath}.rollback`),
		};
	});
}

function readReleaseFields(data: Record<string, unknown>) {
	const deploymentUrl = readText(data.deploymentUrl, "deploymentUrl");
	if (!/^https?:\/\/[^/?#]/i.test(deploymentUrl) || /[\s\\]/.test(deploymentUrl) || !URL.canParse(deploymentUrl)) {
		throw new ReleaseError(400, "deploymentUrl: требуется абсолютный URL HTTP(S).");
	}
	return {
		project: readText(data.project, "project"),
		deploymentUrl,
		description: readText(data.description, "description", false),
		plannedDate: readDate(data.plannedDate, "plannedDate"),
		frontend: readComponents(data.frontend, "frontend"),
		backend: readComponents(data.backend, "backend"),
	};
}

function readTaskIds(value: unknown, allowEmpty: boolean): string[] {
	if (!Array.isArray(value) || (!allowEmpty && value.length === 0)) {
		throw new ReleaseError(400, `taskIds: требуется ${allowEmpty ? "массив" : "непустой массив"} ID задач.`);
	}
	return [...new Set(Array.from(value, (id) => readText(id, "taskIds")))];
}

function readMembers(value: unknown): Release["members"] {
	if (!Array.isArray(value)) throw new Error("Invalid release members.");
	const seenIds = new Set<string>();
	return Array.from(value, (item) => {
		const member = readObject(item, "members");
		const id = readText(member.id, "members.id");
		const key = canonicalTaskId(id);
		if (typeof member.isTopLevel !== "boolean" || seenIds.has(key)) throw new Error("Invalid release member.");
		seenIds.add(key);
		return { id, isTopLevel: member.isTopLevel };
	});
}

function parseRelease(source: string, id: string): Release {
	try {
		const { data } = parseFrontmatter(source, ["plannedDate", "completedDate"]);
		const { status, log, checks } = data;
		if (!RELEASE_ID.test(id) || data.id !== id || (status !== "open" && status !== "completed")) {
			throw new Error("Invalid release identity or status.");
		}
		if (status === "open" && data.completedDate !== null)
			throw new Error("An open release cannot have a completion date.");
		if (log !== null && typeof log !== "string") throw new Error("Invalid release log.");
		if (checks !== null && typeof checks !== "string") throw new Error("Invalid release checks.");
		return {
			id,
			...readReleaseFields(data),
			status,
			completedDate: status === "completed" ? readDate(data.completedDate, "completedDate") : null,
			members: readMembers(data.members),
			log,
			checks,
		};
	} catch (cause) {
		throw new Error(`Не удалось прочитать запись релиза ${id}.`, { cause });
	}
}

async function readReleases(directory: string): Promise<Release[]> {
	let filenames: string[];
	try {
		filenames = await readdir(directory);
	} catch (error) {
		if (isMissingFile(error)) return [];
		throw error;
	}
	return Promise.all(
		filenames
			.filter((name) => name.endsWith(".md"))
			.map(async (name) => parseRelease(await readFile(join(directory, name), "utf8"), name.slice(0, -3))),
	);
}

/** A release still owns its task references after the underlying cards have been deleted. */
export async function readReleaseTaskIds(backlogDir: string): Promise<string[]> {
	const releases = await readReleases(join(backlogDir, "releases"));
	return releases.flatMap((release) => release.members.map(({ id }) => id));
}

function resolveTask(index: TaskIdentityIndex, id: string): Task | undefined {
	const result = index.resolveForRead(id);
	return result.status === "found" ? result.task : undefined;
}

function extractChecks(description: string): string | undefined {
	const nodes = fromMarkdown(description).children;
	const headings = nodes.filter((node) => node.type === "heading").filter((node) => node.depth <= 3);
	const matches = headings.filter((node) => {
		if (node.depth !== 3 || !node.position) return false;
		const source = description.slice(node.position.start.offset, node.position.end.offset);
		return (
			source
				.replace(/^###[\t ]+/, "")
				.replace(/[\t ]+#+[\t ]*$/, "")
				.trimEnd() === CHECKS_HEADING
		);
	});
	const heading = matches[0];
	if (matches.length !== 1 || !heading) return undefined;
	const from = nodes.indexOf(heading) + 1;
	const next = headings[headings.indexOf(heading) + 1];
	const body = nodes.slice(from, next ? nodes.indexOf(next) : undefined);
	// An actual HTML comment can be empty content; the same characters in code are not a comment.
	const hasContent = body.some((node) => node.type !== "html" || node.value.replace(/<!--[\s\S]*?-->/g, "").trim());
	if (!hasContent) return undefined;
	return description
		.slice(heading.position?.end.offset, next?.position?.start.offset)
		.replace(/^(?:[\t ]*(?:\r\n|\r|\n))+/, "")
		.trimEnd();
}

function formatComponents(label: string, components: ReleaseComponent[]): string {
	if (components.length === 0) return label;
	return [label, "", ...components.map(({ name, tag, rollback }) => `${name} ${tag} (откат ${rollback})`)].join("\n");
}

function formatLog(release: Release, taskLines: string[]): string {
	return [
		`Прошу выполнить релиз ${release.project}\n${release.deploymentUrl}`,
		formatComponents("фронт:", release.frontend),
		formatComponents("бэк:", release.backend),
		["Задачи", ...taskLines].join("\n"),
	].join("\n\n");
}

function requireOpen(release: Release): void {
	if (release.status !== "open") throw new ReleaseError(409, "Релиз уже завершён.");
}

export class ReleaseStore {
	constructor(private readonly core: Core) {}

	private directory(): string {
		this.core.filesystem.assertBacklogDirectoryBinding();
		return join(this.core.filesystem.backlogDir, "releases");
	}

	private async withLock<T>(fn: (directory: string) => Promise<T>): Promise<T> {
		const directory = this.directory();
		await mkdir(directory, { recursive: true });
		const unlock = await lockfile.lock(directory, {
			lockfilePath: join(directory, ".release.lock"),
			stale: 10_000,
			retries: { retries: 299, factor: 1, minTimeout: 100 },
		});
		try {
			return await fn(directory);
		} finally {
			await unlock();
		}
	}

	private async withMembershipLock<T>(fn: (directory: string) => Promise<T>): Promise<T> {
		// Keep task deletion and ID allocation out of the interval between resolving and reserving IDs.
		return await this.withLock((directory) => this.core.withCreateLock(() => fn(directory)));
	}

	private async read(directory: string, id: string): Promise<Release> {
		if (!RELEASE_ID.test(id)) throw new ReleaseError(404, "Релиз не найден.");
		let source: string;
		try {
			source = await readFile(join(directory, `${id}.md`), "utf8");
		} catch (error) {
			if (isMissingFile(error)) throw new ReleaseError(404, "Релиз не найден.");
			throw error;
		}
		return parseRelease(source, id);
	}

	private async save(directory: string, release: Release): Promise<void> {
		const path = join(directory, `${release.id}.md`);
		const temporaryPath = `${path}.${randomUUID()}.tmp`;
		try {
			await writeFile(temporaryPath, stringifyFrontmatter("", { ...release }), { flag: "wx", flush: true });
			await rename(temporaryPath, path);
		} finally {
			await rm(temporaryPath, { force: true }).catch(() => undefined);
		}
	}

	private async collectMembers(taskIds: string[], current: Release["members"] = []): Promise<Release["members"]> {
		if (taskIds.length === 0) return current;
		const index = await this.core.loadWorkingCopyTaskIndex(undefined, { includeFilenameClaims: true });
		const seen = new Set(current.map(({ id }) => canonicalTaskId(id)));
		const additions: Release["members"] = [];
		const unresolved: string[] = [];
		for (const id of taskIds) {
			const task = resolveTask(index, id);
			if (!task) {
				unresolved.push(id);
				continue;
			}
			const key = canonicalTaskId(task.id);
			if (seen.has(key)) continue;
			seen.add(key);
			additions.push({ id: task.id, isTopLevel: !task.parentTaskId });
		}
		if (unresolved.length > 0) {
			throw new ReleaseError(400, "Не удалось однозначно найти опубликованные задачи в этом проекте.", {
				taskIds: unresolved,
			});
		}
		return [...current, ...additions];
	}

	async list(): Promise<Release[]> {
		const releases = await readReleases(this.directory());
		return releases.sort(
			(left, right) =>
				(right.completedDate ?? right.plannedDate).localeCompare(left.completedDate ?? left.plannedDate) ||
				left.id.localeCompare(right.id),
		);
	}

	async view(id: string): Promise<ReleaseDetail> {
		const release = await this.read(this.directory(), id);
		if (release.members.length === 0) return { ...release, tasks: [] };
		const index = await this.core.loadWorkingCopyTaskIndex(undefined, { includeFilenameClaims: true });
		const tasks = release.members.map(({ id }) => {
			const task = resolveTask(index, id);
			return { id, title: task?.title ?? null, status: task?.status ?? null };
		});
		return { ...release, tasks };
	}

	async create(input: unknown): Promise<Release> {
		const data = readObject(input, "Релиз");
		const fields = readReleaseFields(data);
		const taskIds = readTaskIds(data.taskIds, true);
		return this.withMembershipLock(async (directory) => {
			const release: Release = {
				id: `release-${randomUUID()}`,
				...fields,
				completedDate: null,
				status: "open",
				members: await this.collectMembers(taskIds),
				log: null,
				checks: null,
			};
			await this.save(directory, release);
			return release;
		});
	}

	async addTasks(id: string, taskIds: unknown): Promise<Release> {
		const ids = readTaskIds(taskIds, false);
		return this.withMembershipLock(async (directory) => {
			const release = await this.read(directory, id);
			requireOpen(release);
			const members = await this.collectMembers(ids, release.members);
			if (members.length === release.members.length) return release;
			const updated = { ...release, members, log: null, checks: null };
			await this.save(directory, updated);
			return updated;
		});
	}

	async complete(id: string, date: unknown): Promise<Release> {
		const completedDate = readDate(date, "date");
		return this.withLock(async (directory) => {
			const release = await this.read(directory, id);
			requireOpen(release);
			const updated: Release = { ...release, completedDate, status: "completed" };
			await this.save(directory, updated);
			return updated;
		});
	}

	async generate(id: string, kind: unknown): Promise<{ text: string }> {
		if (kind !== "log" && kind !== "checks") throw new ReleaseError(400, "kind: допустимы только log и checks.");
		return this.withLock(async (directory) => {
			const release = await this.read(directory, id);
			if (release.members.length === 0) {
				if (release[kind] !== null) await this.save(directory, { ...release, [kind]: null });
				throw new ReleaseError(422, "Состав релиза пуст.", { taskIds: [], unavailableTaskIds: [] });
			}
			const index = await this.core.loadWorkingCopyTaskIndex(undefined, { includeFilenameClaims: true });
			const taskIds: string[] = [];
			const unavailableTaskIds: string[] = [];
			const fragments: string[] = [];
			for (const { id } of release.members) {
				const task = resolveTask(index, id);
				if (!task) {
					unavailableTaskIds.push(id);
					continue;
				}
				if (kind === "log") {
					const jira = readJiraSnapshot(task);
					if (jira) fragments.push(`${jira.jiraKey} ${jira.jiraTitle}`);
					else taskIds.push(id);
				} else {
					const steps = extractChecks(task.description ?? "");
					if (steps) fragments.push(`${id}\n\n${steps}`);
					else taskIds.push(id);
				}
			}
			if (taskIds.length > 0 || unavailableTaskIds.length > 0) {
				if (release[kind] !== null) await this.save(directory, { ...release, [kind]: null });
				const prompt =
					kind === "checks" && taskIds.length > 0
						? `Дополни описания задач: ${taskIds.join(", ")}. В каждое описание добавь или заполни раздел „${CHECKS_HEADING}“. По имеющимся требованиям укажи предусловия, пошаговые действия пользователя и ожидаемый результат. Не меняй остальные разделы и не выдумывай недостающие данные: явно укажи, что нужно уточнить.`
						: undefined;
				throw new ReleaseError(422, "Не удалось сформировать полный текст релиза.", {
					taskIds,
					unavailableTaskIds,
					...(prompt && { prompt }),
				});
			}
			const text = kind === "log" ? formatLog(release, fragments) : fragments.join("\n\n");
			await this.save(directory, { ...release, [kind]: text });
			return { text };
		});
	}
}
