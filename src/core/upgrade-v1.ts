import { existsSync } from "node:fs";
import { lstat, mkdir, readdir, readFile, realpath, stat, writeFile } from "node:fs/promises";
import { basename, dirname, join, resolve } from "node:path";
import { planV1InstructionUpgrade, readInstructionText, refreshAgentInstructions } from "../agent-instructions.ts";
import { DEFAULT_DIRECTORIES } from "../constants/index.ts";
import { patchConfigValues } from "../file-system/config-serialization.ts";
import { FileSystem } from "../file-system/operations.ts";
import { markdownHeader } from "../markdown/document-file.ts";
import { patchFrontmatter } from "../markdown/frontmatter.ts";
import { parseMarkdown } from "../markdown/parser.ts";
import type { BacklogConfig } from "../types/index.ts";
import { documentIdKey } from "../utils/document-id.ts";
import { isWithin } from "../utils/path-within.ts";
import { legacyTaskGeneration, preserveTaskGeneration } from "../utils/task-generation.ts";
import { canonicalTaskId, extractDraftIdFromFilename, extractTaskIdFromFilename } from "../utils/task-path.ts";
import { isTerminalStatus } from "../utils/terminal-status.ts";
import { moveWithoutReplacing } from "./archived-task-move.ts";
import { normalizeValidatedDocumentLabels } from "./record-lifecycle.ts";

interface RecordChange {
	kind: "task" | "draft" | "document";
	id: string;
	path: string;
	before: string;
	after: string;
	completedPath?: string;
}

/** Check the nearest existing parent too: completed/ and lock directories may not exist yet. */
async function checkUpgradePath(root: string, path: string) {
	let current = path;
	while (current !== root) {
		if (!isWithin(root, current)) throw new Error(`Cannot upgrade outside the project: ${path}`);
		const entry = await lstat(current).catch((error) => {
			if (error.code !== "ENOENT") throw error;
		});
		if (entry) {
			if (!isWithin(root, await realpath(current)) || (entry.isFile() && entry.nlink > 1)) {
				throw new Error(`Cannot upgrade through an external or shared link: ${path}`);
			}
			return current === path;
		}
		current = dirname(current);
	}
	return false;
}

/** Ordinary document reads can follow folder links. An automatic migration cannot own external files. */
async function checkUpgradeDirectories(fs: FileSystem) {
	const root = fs.rootDir;
	const folders = [
		fs.tasksDir,
		fs.archiveTasksDir,
		fs.completedTasksDir,
		join(fs.backlogDir, DEFAULT_DIRECTORIES.DRAFTS),
		join(fs.backlogDir, DEFAULT_DIRECTORIES.ARCHIVE_DRAFTS),
	];
	for (const folder of folders) await checkUpgradePath(root, folder);
	const pending = [fs.docsDir, fs.archiveDocsDir];
	const seen = new Set<string>();
	for (const folder of pending) {
		if (!(await checkUpgradePath(root, folder))) continue;
		const actual = await realpath(folder);
		if (seen.has(actual)) continue;
		seen.add(actual);
		for (const entry of await readdir(folder, { withFileTypes: true })) {
			const path = join(folder, entry.name);
			if (entry.isSymbolicLink()) {
				await checkUpgradePath(root, path);
				if ((await stat(path)).isDirectory()) pending.push(path);
			} else if (entry.isDirectory()) pending.push(path);
		}
	}
}

function mergeLabels(labels: unknown, additions: string[]): string[] {
	const existing = normalizeValidatedDocumentLabels(labels, "Labels") ?? [];
	return normalizeValidatedDocumentLabels([...existing, ...additions], "Labels") ?? [];
}

/** A real directory or an explicit path is a mount. Only a category used by a 1.x task
 * identifies a list of bare names as the old project vocabulary, including unused names. */
function categorySettings(fs: FileSystem, config: BacklogConfig, used: Set<string>) {
	const projects = config.projects ?? [];
	const isCategory = (name: string) => used.has(name.toLowerCase());
	if (!projects.some(isCategory)) return;
	const mounts = projects.filter((name) => /[\\/]/.test(name) || existsSync(resolve(fs.rootDir, name)));
	const categories = projects.filter((name) => !mounts.includes(name) && (!mounts.length || isCategory(name)));
	if (!categories.length) return;
	const remaining = projects.filter((name) => !categories.includes(name));
	return {
		projects: remaining.length ? remaining : undefined,
		labels: mergeLabels(config.labels, categories),
	};
}

async function readRecord(path: string) {
	try {
		const before = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(await readFile(path));
		const header = markdownHeader(before);
		const { frontmatter } = parseMarkdown(header);
		return { before, header, frontmatter };
	} catch (error) {
		throw new Error(`Cannot upgrade ${path}: ${error instanceof Error ? error.message : error}`, { cause: error });
	}
}

/** Either the file name or the stored ID can occupy the destination ID. Count a file only once. */
function recordClaims(claims: Map<string, Set<string>>, id: string, path: string) {
	for (const claimed of [id, extractTaskIdFromFilename(basename(path))]) {
		if (!claimed) continue;
		const key = canonicalTaskId(claimed);
		const paths = claims.get(key) ?? new Set<string>();
		paths.add(path);
		claims.set(key, paths);
	}
}

function checkCompletedTargets(changes: RecordChange[], claims: Map<string, Set<string>>) {
	for (const { id, path, completedPath } of changes) {
		if (!completedPath) continue;
		const fileId = extractTaskIdFromFilename(basename(path));
		if (fileId && canonicalTaskId(fileId) !== canonicalTaskId(id)) {
			throw new Error(
				`Cannot move ${path}. The filename claims ${fileId} but the record contains ${id}. Resolve the ID mismatch first.`,
			);
		}
		const paths = claims.get(canonicalTaskId(id)) ?? new Set<string>();
		if (existsSync(completedPath)) paths.add(completedPath);
		if (paths.size > 1) {
			throw new Error(
				`Cannot move ${id} to completed. Resolve the conflicting records first: ${[...paths].join(", ")}. Run 'backlog --project . doctor' in this project to review them.`,
			);
		}
	}
}

async function planTasks(fs: FileSystem, config: BacklogConfig) {
	const changes: RecordChange[] = [];
	const categories = new Set<string>();
	const claims = new Map<string, Set<string>>();
	for (const { path, draft } of await fs.taskFilesForRecordMove()) {
		await checkUpgradePath(fs.rootDir, path);
		const { before, header, frontmatter } = await readRecord(path);
		const id = String(frontmatter.id ?? "");
		if (!draft) recordClaims(claims, id, path);
		const project = typeof frontmatter.project === "string" ? frontmatter.project.trim() : "";
		const completed =
			!draft && dirname(path) === fs.archiveTasksDir && isTerminalStatus(String(frontmatter.status), config.statuses);
		if (!project && !completed) continue;
		if (!id) throw new Error(`Cannot upgrade a record without an ID: ${path}`);

		let after = before;
		if (project) {
			categories.add(project.toLowerCase());
			const labels = mergeLabels(frontmatter.labels, [project]);
			after =
				patchFrontmatter(header, { project: undefined, labels }, { keepEntryPositions: true }) +
				before.slice(header.length);
		}
		changes.push({
			kind: draft ? "draft" : "task",
			id,
			path,
			before,
			after,
			completedPath: completed ? join(fs.completedTasksDir, basename(path)) : undefined,
		});
	}
	checkCompletedTargets(changes, claims);
	return { changes, settings: categorySettings(fs, config, categories) };
}

async function planDocuments(fs: FileSystem) {
	const changes: RecordChange[] = [];
	const unreadable: string[] = [];
	const documents = await fs.listStoredDocuments(unreadable);
	for (const doc of documents) {
		if (doc.kind === "file" || doc.excludedFromBacklog || !documentIdKey(doc.id)) continue;
		const path = fs.contentRecordFilePath("document", doc);
		await checkUpgradePath(fs.rootDir, path);
		const { before, header, frontmatter } = await readRecord(path);
		if (!Array.isArray(frontmatter.tags)) continue;
		const labels = mergeLabels(frontmatter.labels, frontmatter.tags.map(String));
		const after =
			patchFrontmatter(header, { tags: undefined, labels }, { keepEntryPositions: true }) + before.slice(header.length);
		changes.push({ kind: "document", id: doc.id, path, before, after });
	}
	return { changes, unreadable };
}

async function applyChange(fs: FileSystem, change: RecordChange) {
	const { id, kind, path, before, completedPath } = change;
	const apply = async () => {
		await checkUpgradePath(fs.rootDir, path);
		// Replacing a task file must not invalidate tracker subscriptions to its legacy identity.
		let after = change.after;
		if (kind === "task" && before !== after) {
			after = preserveTaskGeneration(after, legacyTaskGeneration(await stat(path, { bigint: true })));
		}
		if (before !== after) await fs.writeRecordIfUnchanged(path, before, after, id);
		if (completedPath) {
			await checkUpgradePath(fs.rootDir, completedPath);
			await mkdir(dirname(completedPath), { recursive: true });
			await fs.withRecordMove(async () => {
				if ((await readFile(path, "utf8")) !== after) throw new Error(`${path} changed during upgrade. Try again.`);
				await moveWithoutReplacing(path, completedPath, { preserveGeneration: true });
			});
		}
	};
	if (kind === "document") return fs.withContentRecordLock(kind, id, apply);
	if (kind === "draft") {
		const canonicalId = extractDraftIdFromFilename(basename(path));
		if (!canonicalId) throw new Error(`Cannot identify draft at ${path}`);
		return fs.withDraftLock({ filePath: path, canonicalId }, apply);
	}
	return fs.withTaskLock({ id, filePath: path }, apply);
}

/** Run before choosing project or workspace behavior. All writes are repeatable, and
 * the managed instructions are the last write so a failed run remains eligible. */
export async function upgradeV1Project(projectRoot: string, mode: "startup" | "init" = "startup") {
	const root = await realpath(projectRoot);
	const planned = await planV1InstructionUpgrade(root);
	if (!planned && mode === "startup") return;
	await checkUpgradePath(root, join(root, "AGENTS.md"));
	const claude = join(root, "CLAUDE.md");
	if (await checkUpgradePath(root, claude)) await readInstructionText(claude);
	if (!planned) return;
	const fs = new FileSystem(root);
	const { configPath, backlogPath } = fs.resolveBacklogDirectoryInfo();
	if (!configPath || !backlogPath || !existsSync(backlogPath)) return;
	await checkUpgradePath(root, configPath);
	await checkUpgradePath(root, backlogPath);
	await checkUpgradePath(root, join(backlogPath, ".locks"));
	return fs.withCreateLock(async () => {
		// Another command may have completed the upgrade while this one waited.
		const instructions = await planV1InstructionUpgrade(root);
		if (!instructions) return;
		await checkUpgradePath(root, instructions.path);
		await checkUpgradePath(root, join(root, "CLAUDE.md"));
		await checkUpgradePath(root, configPath);
		await checkUpgradeDirectories(fs);
		const source = await readFile(configPath, "utf8");
		const config = fs.parseConfig(source, "1.x");
		const [tasks, docs] = await Promise.all([planTasks(fs, config), planDocuments(fs)]);
		const { settings } = tasks;
		const changes = [...tasks.changes, ...docs.changes];
		const pending = docs.unreadable.length
			? `Cannot finish the 2.0 upgrade. Run 'backlog doctor' to check unreadable documents: ${docs.unreadable.join(", ") || fs.docsDir}.`
			: undefined;
		if (pending && mode === "init") throw new Error(pending);
		if ((await readFile(configPath, "utf8")) !== source) {
			throw new Error(`${configPath} changed during upgrade. Run the command again.`);
		}
		// The task project fields are evidence for the config change. Keep them until it succeeds.
		if (settings) {
			await checkUpgradePath(root, configPath);
			const updated = patchConfigValues(source, configPath, settings);
			await fs.writeRecordIfUnchanged(configPath, source, updated, "projects");
		}
		for (const change of changes) await applyChange(fs, change);

		// Re-initialization writes, reports and optionally commits the instructions itself.
		if (mode === "init") return;
		const result = { records: changes.length, changedConfig: !!settings, pending };
		// Keep valid records readable. Retry after the user fixes the unreadable documents.
		if (pending) return { ...result, updated: [], failed: [] };
		const { path, before, after } = instructions;
		await checkUpgradePath(root, path);
		await checkUpgradePath(root, join(root, "CLAUDE.md"));
		if (after && after !== before) {
			if (before === undefined) await writeFile(path, after, { flag: "wx" });
			else await fs.writeRecordIfUnchanged(path, before, after, "AGENTS.md");
		}
		const refreshed = await refreshAgentInstructions(root);
		if (after && after !== before) refreshed.updated.unshift(path);
		return { ...refreshed, ...result };
	});
}
