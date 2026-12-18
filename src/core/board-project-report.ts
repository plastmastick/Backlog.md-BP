import { createHash } from "node:crypto";
import { lstat, mkdtemp, readdir, readFile, realpath, rmdir } from "node:fs/promises";
import { basename, dirname, join, relative, sep } from "node:path";
import { isDeepStrictEqual } from "node:util";
import { FileSystem } from "../file-system/operations.ts";
import { stripRetiredTaskMetadata } from "../markdown/frontmatter.ts";
import { parseMarkdown } from "../markdown/parser.ts";
import { buildGlobPattern, extractIdFromFilename } from "../utils/prefix-config.ts";
import { legacyTaskGeneration, preserveTaskGeneration } from "../utils/task-generation.ts";
import { canonicalTaskId, isNumericTaskId, isValidTaskId } from "../utils/task-id.ts";
import { extractTaskIdFromFilename } from "../utils/task-path.ts";
import { runStagedRepairTransaction } from "./duplicate-task-repair.ts";

type Location = "active" | "completed" | "archived" | "uuid-queue";
type Card = { path: string; id: string; location: Location; parentId?: string; projectKey?: string };
type Exception = { path: string; reason: string };
const UUID_CARD = /^TASK-[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/;
const RECOVERY_PREFIX = ".board-project-apply-";
export const isProjectApplyRecovery = (path: string) =>
	path.split("/").some((part) => part.startsWith(RECOVERY_PREFIX));
const projectPath = (root: string, path: string) => relative(root, path).split(sep).join("/");
const hash = (content: string) => createHash("sha256").update(content).digest("hex");

async function localEntry(path: string) {
	try {
		return await lstat(path, { bigint: true });
	} catch (error) {
		if ((error as NodeJS.ErrnoException).code === "ENOENT") return undefined;
		throw error;
	}
}

/** Local inventory only. No repair, fetching, locks, or writes. */
export async function reportBoardProjects(root: string) {
	return (await scanBoardProjects(root, new FileSystem(root))).report;
}

async function scanBoardProjects(root: string, filesystem: FileSystem, collectText = false) {
	const config = await filesystem.loadConfig({ useCache: false });
	if (!config) throw new Error("A readable project configuration is required.");
	const catalog = config.boardProjects ?? [];
	const keys = new Set(catalog.map(({ key }) => key));
	const prefix = config.prefixes?.task ?? "task";
	const relativePath = (path: string) => projectPath(root, path);
	const queue = join(root, "backlog", "task-uuid");
	const directories: [Location, string][] = [
		["active", filesystem.tasksDir],
		["completed", filesystem.completedTasksDir],
		["archived", filesystem.archiveTasksDir],
		["uuid-queue", queue],
	];
	const exceptions: Exception[] = [];
	const sources = new Map<string, { text: string; generation?: string }>();
	const cards: Card[] = [];
	const identities = new Map<string, Card[]>();
	const canonical = (id: string) => canonicalTaskId(id, prefix);
	const taskFiles = new Bun.Glob(buildGlobPattern(prefix.toLowerCase()));
	for (const [location, directory] of directories) {
		const blockedDirectory = await firstNonDirectory(root, relativePath(directory));
		if (blockedDirectory) {
			if (blockedDirectory.exists) exceptions.push({ path: blockedDirectory.path, reason: "not-a-local-directory" });
			continue;
		}
		for (const name of (await readdir(directory)).sort()) {
			const absolute = join(directory, name);
			const path = relativePath(absolute);
			if (isProjectApplyRecovery(name)) exceptions.push({ path, reason: "unfinished-project-apply" });
			if (!/\.md$/i.test(name)) continue;
			const entry = await localEntry(absolute);
			if (!entry?.isFile()) {
				exceptions.push({ path, reason: "not-a-regular-file" });
				continue;
			}
			let bytes: Buffer;
			try {
				bytes = await readFile(absolute);
			} catch {
				exceptions.push({ path, reason: "unreadable-card" });
				continue;
			}
			const text = bytes.toString("utf8");
			let frontmatter: ReturnType<typeof parseMarkdown>["frontmatter"];
			try {
				({ frontmatter } = parseMarkdown(text, ["created_date", "updated_date"]));
			} catch {
				exceptions.push({ path, reason: "invalid-markdown" });
				continue;
			}
			const { id, title, status, parent_task_id: parentId, project_key: projectKey } = frontmatter;
			if (
				!bytes.equals(Buffer.from(text)) ||
				typeof id !== "string" ||
				typeof title !== "string" ||
				!title.trim() ||
				typeof status !== "string" ||
				!status.trim() ||
				(location === "uuid-queue"
					? !UUID_CARD.test(id) ||
						status.trim().toLowerCase() === "draft" ||
						name !== `${id}.md` ||
						parentId != null ||
						(Array.isArray(frontmatter.subtasks) && frontmatter.subtasks.length > 0)
					: !matchesLocalTaskName(name, id))
			) {
				exceptions.push({ path, reason: "invalid-card-identity-or-metadata" });
				continue;
			}
			const card = {
				path,
				id,
				location,
				parentId: typeof parentId === "string" ? parentId : undefined,
				projectKey: typeof projectKey === "string" ? projectKey : undefined,
			};
			if (parentId != null && typeof parentId !== "string") exceptions.push({ path, reason: "invalid-parent" });
			if (Object.hasOwn(frontmatter, "project_key") && (typeof projectKey !== "string" || !keys.has(projectKey))) {
				exceptions.push({ path, reason: "unknown-project" });
			}
			cards.push(card);
			if (collectText) sources.set(path, { text, generation: legacyTaskGeneration(entry) });
			const identity = canonical(id);
			identities.set(identity, [...(identities.get(identity) ?? []), card]);
		}
	}

	function matchesLocalTaskName(name: string, id: string): boolean {
		if (isNumericTaskId(id)) {
			const fromName = extractIdFromFilename(name, prefix);
			return fromName !== null && canonical(fromName) === canonical(id);
		}
		const filenameId = extractTaskIdFromFilename(name);
		return (
			taskFiles.match(name) &&
			isValidTaskId(id) &&
			!UUID_CARD.test(id) &&
			filenameId !== null &&
			canonical(filenameId) === canonical(id)
		);
	}

	const families = new Map<string, Card[]>();
	for (const card of cards) {
		const identity = canonical(card.id);
		if ((identities.get(identity)?.length ?? 0) > 1) exceptions.push({ path: card.path, reason: "duplicate-id" });
		const lastDot = isNumericTaskId(card.id) ? identity.lastIndexOf(".") : -1;
		const expectedParent = lastDot < 0 ? undefined : identity.slice(0, lastDot);
		if (expectedParent !== (card.parentId === undefined ? undefined : canonical(card.parentId))) {
			exceptions.push({ path: card.path, reason: "parent-id-mismatch" });
		} else if (expectedParent) {
			const parents = identities.get(expectedParent) ?? [];
			if (parents.length !== 1)
				exceptions.push({ path: card.path, reason: parents.length ? "ambiguous-parent" : "missing-parent" });
		}
		const rootId = isNumericTaskId(card.id) ? (identity.split(".")[0] ?? identity) : identity;
		families.set(rootId, [...(families.get(rootId) ?? []), card]);
	}
	const blockedPaths = new Set(exceptions.map(({ path }) => path));
	const familyReports = [...families].map(([rootId, members]) => {
		const assignedKeys = [
			...new Set(members.flatMap(({ projectKey }) => (projectKey === undefined ? [] : [projectKey]))),
		];
		const conflict = assignedKeys.length > 1;
		const first = members[0];
		if (conflict && first) exceptions.push({ path: first.path, reason: "conflicting-projects" });
		return { rootId, members, assignedKeys, blocked: conflict || members.some(({ path }) => blockedPaths.has(path)) };
	});
	return {
		config,
		sources,
		report: {
			version: 1,
			catalog: config.boardProjects === undefined ? "absent" : catalog.length ? "enabled" : "empty",
			projectKeys: [...keys],
			families: familyReports,
			exceptions,
		},
	};
}

export async function hasProjectApplyRecovery(root: string, directories: readonly string[]): Promise<boolean> {
	for (const path of directories) {
		if (await firstNonDirectory(root, path)) continue;
		if ((await readdir(join(root, path))).some(isProjectApplyRecovery)) return true;
	}
	return false;
}

async function firstNonDirectory(root: string, path: string) {
	let current = root;
	for (const part of path.split("/")) {
		if (part === ".." || !part) throw new Error("Task inventory must stay in the local project.");
		current = join(current, part);
		const entry = await localEntry(current);
		if (!entry?.isDirectory()) return { path: relative(root, current).split(sep).join("/"), exists: Boolean(entry) };
	}
	return undefined;
}

function parseProjectPlan(value: unknown): Map<string, string> {
	if (!Array.isArray(value) || !value.length)
		throw new Error("Expected a non-empty JSON list of {rootId, projectKey} entries.");
	const plan = new Map<string, string>();
	for (const entry of value) {
		if (
			!entry ||
			typeof entry !== "object" ||
			Object.keys(entry).length !== 2 ||
			typeof entry.rootId !== "string" ||
			typeof entry.projectKey !== "string"
		) {
			throw new Error("Each plan entry must contain only rootId and projectKey strings.");
		}
		if (plan.has(entry.rootId)) throw new Error(`Duplicate plan root ${entry.rootId}.`);
		plan.set(entry.rootId, entry.projectKey);
	}
	return plan;
}

function insertProjectKey(text: string, projectKey: string, path: string): string {
	const opening = /^\uFEFF?---(?:[ \t]*(?:ya?ml)?[ \t]*)\r?\n/i.exec(text);
	const closing = opening && /^---\r?$/m.exec(text.slice(opening[0].length));
	if (!opening || !closing) throw new Error(`Cannot locate a YAML header in ${path}.`);
	const offset = opening[0].length + closing.index;
	const newline = opening[0].endsWith("\r\n") ? "\r\n" : "\n";
	const updated = `${text.slice(0, offset)}project_key: '${projectKey}'${newline}${text.slice(offset)}`;
	const before = parseMarkdown(text, ["created_date", "updated_date"]);
	const after = parseMarkdown(updated, ["created_date", "updated_date"]);
	if (
		before.content !== after.content ||
		!isDeepStrictEqual({ ...before.frontmatter, project_key: projectKey }, after.frontmatter)
	) {
		throw new Error(`Cannot insert project_key without changing other metadata in ${path}.`);
	}
	return stripRetiredTaskMetadata(updated);
}

async function prepareProjectPlan(root: string, filesystem: FileSystem, plan: ReadonlyMap<string, string>) {
	const { config, sources, report } = await scanBoardProjects(root, filesystem, true);
	if (config.projects?.length) throw new Error("Select one local board, not a workspace of boards.");
	const issue = report.exceptions[0];
	if (issue)
		throw new Error(`Project inventory has exceptions (${issue.reason}: ${issue.path}). Run task project-report.`);
	const files = [];
	const families = new Map(report.families.map((family) => [family.rootId, family]));
	for (const [rootId, projectKey] of [...plan].sort(([a], [b]) => a.localeCompare(b))) {
		if (!report.projectKeys.includes(projectKey)) throw new Error(`Unknown board project key: ${projectKey}.`);
		const family = families.get(rootId);
		if (!family) throw new Error(`Unknown family root ${rootId}; use the exact rootId from task project-report.`);
		if (family.assignedKeys.some((key) => key !== projectKey))
			throw new Error(`Project already assigned to ${rootId}; cannot change it.`);
		for (const card of family.members) {
			const source = sources.get(card.path);
			if (!source) throw new Error(`Cannot verify ${card.path}.`);
			const { text, generation } = source;
			const content =
				card.projectKey === undefined
					? preserveTaskGeneration(insertProjectKey(text, projectKey, card.path), generation)
					: text;
			const change = {
				rootId,
				id: card.id,
				path: card.path,
				projectKey,
				action: content === text ? "unchanged" : "assign",
			};
			files.push({ ...change, text, content, generation });
		}
	}
	// Hash the proposed final snapshot so an exact replay needs no new approval.
	const fingerprint = hash(
		JSON.stringify([
			1,
			root,
			filesystem.backlogDirName,
			config.boardProjects,
			files.map(({ rootId, id, path, projectKey, content }) => [rootId, id, path, projectKey, hash(content)]),
		]),
	);
	return { fingerprint, files };
}

export async function previewProjectPlan(rootPath: string, input: unknown) {
	const root = await realpath(rootPath);
	const { fingerprint, files } = await prepareProjectPlan(root, new FileSystem(root), parseProjectPlan(input));
	return {
		version: 1,
		fingerprint,
		files: files.map(({ rootId, id, path, projectKey, action }) => ({ rootId, id, path, projectKey, action })),
	};
}

export async function applyProjectPlan(
	rootPath: string,
	input: unknown,
	expected: string,
	install?: Parameters<typeof runStagedRepairTransaction>[3],
	writeReplacement?: Parameters<typeof runStagedRepairTransaction>[4],
) {
	if (!/^[a-f0-9]{64}$/.test(expected))
		throw new Error("Expected the approved fingerprint from task project-report --plan.");
	const root = await realpath(rootPath);
	const plan = parseProjectPlan(input);
	const filesystem = new FileSystem(root);
	filesystem.pinBacklogDirectory();
	const verifyPlan = async () => {
		filesystem.assertBacklogDirectoryBinding();
		const prepared = await prepareProjectPlan(root, filesystem, plan);
		if (prepared.fingerprint !== expected)
			throw new Error("Project plan is stale. Review task project-report --plan again.");
		return prepared.files;
	};
	const inventory = await verifyPlan();
	const lockDir = projectPath(root, join(filesystem.backlogDir, ".locks"));
	const blockedLock = await firstNonDirectory(root, lockDir);
	if (blockedLock?.exists) throw new Error(`Lock path is not a local directory: ${blockedLock.path}.`);
	const locks = inventory.map(({ id, path }) => ({ id, filePath: join(root, path) }));
	return await filesystem.withTaskLocks(locks, () =>
		filesystem.withCreateLock(async () => {
			const files = await verifyPlan();
			const pending = files.filter(({ action }) => action === "assign");
			await installProjectPlan(root, pending, install, writeReplacement);
			return { updated: pending.length, unchanged: files.length - pending.length };
		}),
	);
}

async function installProjectPlan(
	root: string,
	files: Awaited<ReturnType<typeof prepareProjectPlan>>["files"],
	install: Parameters<typeof runStagedRepairTransaction>[3],
	writeReplacement: Parameters<typeof runStagedRepairTransaction>[4],
) {
	const staging: string[] = [];
	try {
		const prepared: Parameters<typeof runStagedRepairTransaction>[1] = [];
		for (const { path, text, content, generation } of files) {
			const sourcePath = join(root, path);
			const parent = dirname(sourcePath);
			const verifySource = async () => {
				const blocked = await firstNonDirectory(root, projectPath(root, parent));
				const stat = blocked ? undefined : await localEntry(sourcePath);
				if (
					!stat?.isFile() ||
					stat.nlink !== 1n ||
					legacyTaskGeneration(stat) !== generation ||
					!(await readFile(sourcePath)).equals(Buffer.from(text))
				) {
					throw new Error(`Not an unchanged local task file: ${path}.`);
				}
				return stat;
			};
			const stat = await verifySource();
			const directory = await mkdtemp(join(parent, RECOVERY_PREFIX));
			staging.push(directory);
			prepared.push({
				sourcePath,
				targetPath: sourcePath,
				content,
				mode: Number(stat.mode & 0o777n),
				verifySource: async () => {
					await verifySource();
				},
				stagedPath: join(directory, "replacement"),
				backupPath: join(directory, basename(path)),
			});
		}
		await runStagedRepairTransaction(
			root,
			prepared,
			async () => {
				for (const item of prepared) {
					if (!(await readFile(item.targetPath)).equals(Buffer.from(item.content))) {
						throw new Error(`Could not verify project assignment at ${projectPath(root, item.targetPath)}.`);
					}
				}
			},
			install,
			writeReplacement,
		);
	} finally {
		// Only remove empty staging directories; never delete an original retained for recovery.
		for (const path of staging) await rmdir(path).catch(() => undefined);
	}
}
