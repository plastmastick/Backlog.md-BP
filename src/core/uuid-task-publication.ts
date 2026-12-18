import { createHash, randomUUID } from "node:crypto";
import {
	link,
	lstat,
	mkdir,
	mkdtemp,
	open,
	readdir,
	readFile,
	readlink,
	rename,
	rm,
	unlink,
	writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { basename, join, relative, resolve } from "node:path";
import lockfile from "proper-lockfile";
import { DEFAULT_DIRECTORIES } from "../constants/index.ts";
import { FileSystem, isCreateLockError } from "../file-system/operations.ts";
import { stripRetiredTaskMetadata } from "../markdown/frontmatter.ts";
import { parseMarkdown, parseTask } from "../markdown/parser.ts";
import { type BoardProject, EntityType } from "../types/index.ts";
import { extractIdFromFilename, generateNextId } from "../utils/prefix-config.ts";
import { Core } from "./backlog.ts";
import { hasProjectApplyRecovery, isProjectApplyRecovery } from "./board-project-report.ts";
import { assertUuidTaskLayout } from "./uuid-task-queue.ts";

const queue = "backlog/task-uuid";
const tasks = `backlog/${DEFAULT_DIRECTORIES.TASKS}`;
const taskDirs = [tasks, `backlog/${DEFAULT_DIRECTORIES.COMPLETED}`, `backlog/${DEFAULT_DIRECTORIES.ARCHIVE_TASKS}`];
const uuidPattern = /^TASK-[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/;
const shaPattern = /^(?:[a-f0-9]{40}|[a-f0-9]{64})$/;
const numericPattern = /^TASK-(\d+(?:\.\d+)*)$/i;
const branch = "refs/heads/main";
const tracking = "refs/remotes/origin/main";
const staleLockMs = 20_000;
const gitRepositoryEnv = [
	"GIT_DIR",
	"GIT_WORK_TREE",
	"GIT_INDEX_FILE",
	"GIT_COMMON_DIR",
	"GIT_NAMESPACE",
	"GIT_PREFIX",
];

type Recovery = "none" | "unknown" | "local_apply_required";
type Published = { uuid: string; id: string; projectKey?: string };
type RecoveredFile = { path: string; id: string };
type Move = { path: string; hash: string };
type CardRecord = Published & { hash: string; move?: Move };
type Entry = { mode: string; oid: string };
type RawFile = { path: string; index: Entry | null; sent: Entry | null; workHash: string | null };
type Change = { path: string; staged: string; work: string; untracked: boolean };
type Candidate = {
	base: string;
	sha: string;
	target: string;
	cards: CardRecord[];
	files?: RawFile[];
	confirmed?: boolean;
	retry?: boolean;
	rejected?: boolean;
	applyHead?: string;
};
type State = { candidate?: Candidate; recoveredFiles: RecoveredFile[] };
type SourceCard = { uuid: string; hash: string; text: string; task: ReturnType<typeof parseTask> };
type Location = { gitDir: string; statePath: string; lockPath: string };
type Remote = { tip: string; target: string };
type GitResult = { code: number | undefined; stdout: string; stderr: string };
type GitOptions = { input?: string | Uint8Array; index?: string };

export type UuidPublicationStatus = {
	pendingCount: number;
	busy: boolean;
	recovery: Recovery;
	retryCandidate: string | null;
	recoveredFiles: RecoveredFile[];
	publicationBlockedReason?: string;
};

export type UuidPublicationResult = Omit<UuidPublicationStatus, "busy"> & {
	published: Published[];
	localApplied: boolean;
	changedFileCount?: number;
	warning?: string;
};

export class UuidPublicationError extends Error {
	constructor(
		readonly code: string,
		readonly status: number,
		message: string,
	) {
		super(message);
		this.name = "UuidPublicationError";
	}
}

function badCheckout(message: string): never {
	throw new UuidPublicationError("uuid_checkout_conflict", 409, message);
}

function unknown(): never {
	throw new UuidPublicationError(
		"uuid_push_unknown",
		502,
		"Push outcome is unknown. Check the saved publication before sending a new batch.",
	);
}

function assertUuidProject(catalog: readonly BoardProject[], projectKey: unknown, uuid: string): void {
	if (catalog.length > 0 && !catalog.some(({ key }) => key === projectKey)) {
		throw new UuidPublicationError(
			"uuid_project_invalid",
			409,
			`Cannot publish UUID task ${uuid}: its project_key must match a configured board project. The queue is unchanged.`,
		);
	}
}

function absent(error: unknown): boolean {
	return (error as NodeJS.ErrnoException)?.code === "ENOENT";
}

function hash(value: string | Buffer): string {
	return createHash("sha256").update(value).digest("hex");
}

function canonicalId(value: unknown): string | undefined {
	const body = typeof value === "string" ? numericPattern.exec(value)?.[1] : undefined;
	return body
		? `TASK-${body
				.split(".")
				.map((part) => part.replace(/^0+(?=\d)/, ""))
				.join(".")}`
		: undefined;
}

function nameId(path: string): string | undefined {
	return canonicalId(extractIdFromFilename(basename(path), "task"));
}

function markdownPath(path: string): boolean {
	return taskDirs.some((directory) => path.startsWith(`${directory}/`)) && /\.md$/i.test(path);
}

function splitPaths(value: string): string[] {
	return value.split("\0").filter(Boolean);
}

function rawPath(path: string): boolean {
	const lower = path.toLowerCase();
	return path.startsWith("backlog/") && lower !== queue && !lower.startsWith(`${queue}/`);
}

function journalPath(path: unknown): path is string {
	return (
		typeof path === "string" &&
		rawPath(path) &&
		!/[\0\\]/.test(path) &&
		path.split("/").every((part) => part !== "" && part !== "." && part !== "..")
	);
}

function sameEntry(a: Entry | null, b: Entry | null): boolean {
	return a === b || (a !== null && b !== null && a.mode === b.mode && a.oid === b.oid);
}

function overlaps(a: string, b: string): boolean {
	const first = a.toLowerCase();
	const second = b.toLowerCase();
	return first === second || first.startsWith(`${second}/`) || second.startsWith(`${first}/`);
}

function entryMap(text: string): Map<string, Entry> {
	const result = new Map<string, Entry>();
	for (const line of splitPaths(text)) {
		const match = /^(\d+) (?:blob |commit )?([a-f0-9]+)(?: 0)?\t([\s\S]+)$/.exec(line);
		if (match?.[1] && match[2] && match[3]) result.set(match[3], { mode: match[1], oid: match[2] });
	}
	return result;
}

async function git(root: string, args: string[], options?: GitOptions): Promise<GitResult> {
	const env: NodeJS.ProcessEnv = {
		...process.env,
		GIT_TERMINAL_PROMPT: "0",
		GCM_INTERACTIVE: "Never",
		LC_ALL: "C",
		GIT_OPTIONAL_LOCKS: "0",
	};
	for (const key of gitRepositoryEnv) {
		delete env[key];
	}
	if (options?.index) env.GIT_INDEX_FILE = options.index;
	try {
		const child = Bun.spawn(["git", "-c", "credential.interactive=false", ...args], {
			cwd: root,
			env,
			stdin: options?.input === undefined ? "ignore" : new Blob([Buffer.from(options.input)]),
			stdout: "pipe",
			stderr: "pipe",
			timeout: args[0] === "rev-parse" ? 4000 : 90_000,
			windowsHide: true,
		});
		const [code, stdout, stderr] = await Promise.all([
			child.exited,
			new Response(child.stdout).text(),
			new Response(child.stderr).text(),
		]);
		return { code, stdout, stderr };
	} catch {
		return { code: undefined, stdout: "", stderr: "" };
	}
}

async function gitOk(root: string, args: string[], stage: string, options?: GitOptions): Promise<string> {
	const result = await git(root, args, options);
	if (result.code !== 0) {
		throw new UuidPublicationError(
			`uuid_${stage}_failed`,
			stage === "fetch" ? 502 : 500,
			`Git could not complete ${stage}.`,
		);
	}
	return result.stdout;
}

async function info(path: string) {
	try {
		return await lstat(path);
	} catch (error) {
		if (!absent(error) && (error as NodeJS.ErrnoException)?.code !== "ENOTDIR") throw error;
		return undefined;
	}
}

function validEntry(entry: Entry | null): boolean {
	return (
		entry === null || Boolean(entry && /^(?:100644|100755|120000)$/.test(entry.mode) && shaPattern.test(entry.oid))
	);
}

function stagedConflict(change: Change): boolean {
	return change.staged !== " " && (change.work !== " " || change.untracked);
}

function ordinaryCount(changes: Map<string, Change>): number {
	const byId = new Map<string, Change[]>();
	for (const change of changes.values()) {
		const id = markdownPath(change.path) ? nameId(change.path) : undefined;
		if (id) {
			const group = byId.get(id) ?? [];
			group.push(change);
			byId.set(id, group);
		}
	}
	let count = changes.size;
	for (const group of byId.values()) {
		if (group.length !== 2) continue;
		const deleted = group.find(
			({ staged, work, untracked }) => staged !== "A" && (work === "D" || (staged === "D" && !untracked)),
		);
		if (
			deleted &&
			group.some(
				(change) =>
					change !== deleted &&
					change.staged !== "D" &&
					change.work !== "D" &&
					(change.untracked || change.staged === "A" || change.work === "A"),
			)
		)
			count--;
	}
	return count;
}

export function replaceUuidTaskId(text: string, uuid: string, id: string): string {
	const front = /^---\r?\n[\s\S]*?\r?\n---(?=\r?\n|$)/.exec(text)?.[0];
	const line = /^(id:[ \t]*)(['"]?)(TASK-[a-f0-9-]+)\2([ \t]*(?:#.*)?)$/m;
	const match = front?.match(line);
	if (!front || match?.[3] !== uuid) throw new Error("UUID is not an explicit frontmatter ID");
	const updated =
		front.replace(line, (_line, start, quote, _value, end) => `${start}${quote}${id}${quote}${end}`) +
		text.slice(front.length);
	if (parseMarkdown(updated).frontmatter.id !== id) throw new Error("ID was not updated");
	return stripRetiredTaskMetadata(updated);
}

function isCandidate(value: Candidate): boolean {
	return Boolean(
		value &&
			shaPattern.test(value.sha) &&
			shaPattern.test(value.base) &&
			(value.applyHead === undefined || (value.confirmed === true && shaPattern.test(value.applyHead))) &&
			/^[a-f0-9]{64}$/.test(value.target) &&
			Array.isArray(value.cards) &&
			(value.cards.length || value.files?.length) &&
			(value.files === undefined ||
				(Array.isArray(value.files) &&
					new Set(value.files.map((file) => file?.path)).size === value.files.length &&
					value.files.every(
						(file) =>
							file &&
							journalPath(file.path) &&
							validEntry(file.index) &&
							validEntry(file.sent) &&
							(file.sent ? /^[a-f0-9]{64}$/.test(file.workHash ?? "") : file.workHash === null),
					))) &&
			value.cards.every(
				(card) =>
					card &&
					uuidPattern.test(card.uuid) &&
					numericPattern.test(card.id) &&
					/^[a-f0-9]{64}$/.test(card.hash) &&
					(!card.move ||
						(card.move.path === `${queue}/recovery/${value.sha}/${card.uuid}.md` &&
							/^[a-f0-9]{64}$/.test(card.move.hash))),
			),
	);
}

export class UuidTaskPublisher {
	readonly #root: string;
	readonly #core: Core;

	constructor(projectRoot: string) {
		this.#root = resolve(projectRoot);
		this.#core = new Core(this.#root);
	}

	async #location(): Promise<Location | undefined> {
		const result = await git(this.#root, ["rev-parse", "--absolute-git-dir"]);
		if (
			result.code === 128 &&
			/^fatal: not a git repository\b/m.test(result.stderr) &&
			!(await info(join(this.#root, ".git")))
		) {
			return undefined;
		}
		if (result.code !== 0 || !result.stdout.trim()) badCheckout("Cannot read the Git working copy for publication.");
		const gitDir = result.stdout.trim();
		return {
			gitDir,
			statePath: join(gitDir, "backlog-uuid-publication.json"),
			lockPath: join(gitDir, "backlog-uuid-publication.lock"),
		};
	}

	async #state(loc: Location): Promise<State> {
		try {
			const state: State = JSON.parse(await readFile(loc.statePath, "utf8"));
			if (!state || !Array.isArray(state.recoveredFiles) || (state.candidate && !isCandidate(state.candidate))) {
				throw new Error("Invalid journal");
			}
			return state;
		} catch (error) {
			if (absent(error)) return { recoveredFiles: [] };
			throw new UuidPublicationError(
				"uuid_journal_invalid",
				500,
				"The local UUID publication journal cannot be read. No new batch was sent.",
			);
		}
	}

	async #save(loc: Location, state: State): Promise<void> {
		const temp = `${loc.statePath}.${randomUUID()}.tmp`;
		try {
			const file = await open(temp, "wx", 0o600);
			try {
				await file.writeFile(JSON.stringify(state));
				await file.sync();
			} finally {
				await file.close();
			}
			await rename(temp, loc.statePath);
		} finally {
			await rm(temp, { force: true }).catch(() => undefined);
		}
	}

	async #names(): Promise<string[]> {
		for (const directory of ["backlog", queue]) {
			const entry = await info(join(this.#root, directory));
			if (entry && !entry.isDirectory()) badCheckout(`Not a local directory: ${directory}`);
		}
		try {
			return (await readdir(join(this.#root, queue))).filter((name) => /\.md$/i.test(name)).sort();
		} catch (error) {
			if (absent(error)) return [];
			throw error;
		}
	}

	async #snapshot(names: string[]): Promise<SourceCard[]> {
		return Promise.all(
			names.map(async (name) => {
				const uuid = name.slice(0, -3);
				try {
					const path = join(this.#root, queue, name);
					if (!uuidPattern.test(uuid) || name !== `${uuid}.md` || !(await lstat(path)).isFile())
						throw new Error("Bad queue file");
					const bytes = await readFile(path);
					const text = bytes.toString("utf8");
					const task = parseTask(text);
					if (
						!bytes.equals(Buffer.from(text)) ||
						task.id !== uuid ||
						!task.title.trim() ||
						!task.status.trim() ||
						task.parentTaskId ||
						task.dependencies.some((id) => !canonicalId(id)) ||
						task.subtasks?.length
					)
						throw new Error("Bad UUID task");
					replaceUuidTaskId(text, uuid, "TASK-1");
					return { uuid, task, text, hash: hash(bytes) };
				} catch {
					throw new UuidPublicationError(
						"uuid_card_invalid",
						409,
						`Cannot publish the UUID card ${name}. Check its filename and Markdown metadata.`,
					);
				}
			}),
		);
	}

	async #changes(): Promise<Map<string, Change>> {
		const result = await gitOk(
			this.#root,
			[
				"status",
				"--porcelain=v1",
				"-z",
				"--no-renames",
				"--untracked-files=all",
				"--ignore-submodules=none",
				"--",
				"backlog/",
				":(exclude,icase)backlog/task-uuid",
			],
			"inspect_checkout",
		);
		const changes = new Map<string, Change>();
		for (const record of splitPaths(result)) {
			const path = record.slice(3);
			if (!rawPath(path)) continue;
			const change = changes.get(path) ?? { path, staged: " ", work: " ", untracked: false };
			if (record.startsWith("??")) change.untracked = true;
			else {
				change.staged = record.charAt(0);
				change.work = record.charAt(1);
			}
			changes.set(path, change);
		}
		if ([...changes.values()].some(({ work }) => work === "M")) {
			// Porcelain can flag a stat-only change (e.g. LF to Git-equivalent CRLF).
			// Ask Git for the actual unstaged diff only when it reported such a modification.
			const modified = new Set(
				splitPaths(
					await gitOk(
						this.#root,
						[
							"diff",
							"--name-only",
							"--no-renames",
							"--no-ext-diff",
							"--no-textconv",
							"--ignore-submodules=none",
							"-z",
							"--",
							"backlog/",
						],
						"inspect_checkout",
					),
				),
			);
			for (const [path, change] of changes) {
				if (change.work !== "M" || modified.has(path)) continue;
				change.work = " ";
				if (change.staged === " " && !change.untracked) changes.delete(path);
			}
		}
		for (const change of changes.values()) {
			if (change.staged === "D" && !change.untracked) {
				// Git status omits ignored replacements of staged deletions, but the original
				// tracked file is selected and its replacement must not be silently lost.
				const entry = await this.#workEntry(change.path);
				if (entry) change.work = "M";
			}
		}
		return changes;
	}

	async #index(): Promise<Map<string, Entry>> {
		return entryMap(await gitOk(this.#root, ["ls-files", "--stage", "-z", "--", "backlog/"], "inspect_checkout"));
	}

	async #tree(root: string, tree: string): Promise<Map<string, Entry>> {
		return entryMap(await gitOk(root, ["ls-tree", "-r", "-z", tree, "--", "backlog"], "inspect_checkout"));
	}

	async #workEntry(path: string) {
		const parts = path.split("/");
		let absolute = this.#root;
		for (const part of parts.slice(0, -1)) {
			absolute = join(absolute, part);
			// A file replacing a directory means its former children are deleted. Do not follow symlinks.
			if (!(await info(absolute))?.isDirectory()) return null;
		}
		absolute = join(absolute, parts.at(-1) as string);
		const stat = await info(absolute);
		if (!stat || stat.isDirectory()) return null;
		if (process.platform === "win32") {
			// Git paths are case-sensitive even when resolving them on disk is not.
			let parent = this.#root;
			for (const part of parts) {
				if (!(await readdir(parent)).includes(part)) return null;
				parent = join(parent, part);
			}
		}
		return { stat, absolute };
	}

	async #workFile(path: string) {
		const entry = await this.#workEntry(path);
		if (!entry) return null;
		const { stat, absolute } = entry;
		if (stat.isSymbolicLink()) return { stat, bytes: await readlink(absolute, { encoding: "buffer" }) };
		if (!stat.isFile()) badCheckout(`Cannot publish this local file type: ${path}`);
		return { stat, bytes: await readFile(absolute) };
	}

	async #snapshotFiles(changes: Map<string, Change>, head: string): Promise<RawFile[]> {
		if (!changes.size) return [];
		const [index, tree, filemode] = await Promise.all([
			this.#index(),
			this.#tree(this.#root, head),
			git(this.#root, ["config", "--bool", "core.filemode"]),
		]);
		const files: RawFile[] = [];
		for (const change of changes.values()) {
			const { path } = change;
			if (!journalPath(path)) badCheckout(`Cannot publish this local path: ${path}`);
			if (stagedConflict(change)) badCheckout(`The index and working file have different changes: ${path}`);
			const indexed = index.get(path) ?? null;
			const old = tree.get(path) ?? null;
			if ((indexed && !validEntry(indexed)) || (old && !validEntry(old))) {
				badCheckout(`Cannot publish this Git entry type: ${path}`);
			}
			const work = await this.#workFile(path);
			let sent: Entry | null = null;
			if (work) {
				const mode = work.stat.isSymbolicLink()
					? "120000"
					: filemode.stdout.trim() === "false"
						? (indexed?.mode ?? old?.mode) === "100755"
							? "100755"
							: "100644"
						: work.stat.mode & 0o100
							? "100755"
							: "100644";
				const oid = (
					await gitOk(
						this.#root,
						["hash-object", "-w", mode === "120000" ? "--no-filters" : `--path=${path}`, "--stdin"],
						"prepare_batch",
						{ input: work.bytes },
					)
				).trim();
				sent = { mode, oid };
			}
			if (!sameEntry(indexed, old) && !sameEntry(indexed, sent) && change.work !== "A") {
				badCheckout(`The index and working file have different changes: ${path}`);
			}
			if (!sameEntry(old, sent)) files.push({ path, index: indexed, sent, workHash: work ? hash(work.bytes) : null });
		}
		return files;
	}

	async #lateFiles(files: RawFile[], index: Map<string, Entry>): Promise<Set<string>> {
		const late = new Set<string>();
		const trustMode =
			process.platform !== "win32" &&
			(await git(this.#root, ["config", "--bool", "core.filemode"])).stdout.trim() !== "false";
		for (const { path, index: initial, sent, workHash } of files) {
			const current = index.get(path) ?? null;
			const work = await this.#workFile(path);
			if (
				(!sameEntry(initial, current) && !sameEntry(sent, current)) ||
				Boolean(work) !== Boolean(sent) ||
				(work && work.stat.isSymbolicLink() !== (sent?.mode === "120000")) ||
				(work &&
					trustMode &&
					!work.stat.isSymbolicLink() &&
					Boolean(work.stat.mode & 0o100) !== (sent?.mode === "100755"))
			) {
				late.add(path);
			} else if (work && sent && hash(work.bytes) !== workHash) {
				// Git may restore an equivalent checkout spelling (e.g. LF/CRLF or smudged bytes).
				const oid = (
					await gitOk(
						this.#root,
						["hash-object", sent.mode === "120000" ? "--no-filters" : `--path=${path}`, "--stdin"],
						"inspect_checkout",
						{ input: work.bytes },
					)
				).trim();
				if (oid !== sent.oid) late.add(path);
			}
		}
		return late;
	}

	async #status(state: State, busy: boolean): Promise<UuidPublicationStatus> {
		const candidate = state.candidate;
		const confirmed = new Set(candidate?.confirmed ? candidate.cards.map((card) => `${card.uuid}.md`) : []);
		const [names, changes, branchResult] = await Promise.all([
			this.#names(),
			this.#changes(),
			git(this.#root, ["symbolic-ref", "--quiet", "HEAD"]),
		]);
		if (branchResult.code !== 0 && branchResult.code !== 1) badCheckout("Cannot read the current Git branch.");
		const conflict = [...changes.values()].find(stagedConflict);
		const publicationBlockedReason =
			branchResult.stdout.trim() !== branch
				? "Check out main before publishing tasks."
				: conflict
					? `The index and working file have different changes: ${conflict.path}`
					: undefined;
		if (
			candidate?.applyHead &&
			changes.size &&
			(await gitOk(this.#root, ["rev-parse", "HEAD"], "inspect_checkout")).trim() === candidate.applyHead
		) {
			// These paths are part of the confirmed checkout, not a second local batch.
			for (const path of await this.#appliedPaths(candidate.applyHead, candidate.sha)) changes.delete(path);
		}
		if (candidate?.confirmed && candidate.files?.length) {
			const late = await this.#lateFiles(candidate.files, await this.#index());
			for (const { path } of candidate.files) {
				if (!late.has(path)) changes.delete(path);
				else if (!changes.has(path)) changes.set(path, { path, staged: "M", work: " ", untracked: false });
			}
		}
		return {
			pendingCount: names.filter((name) => !confirmed.has(name)).length + ordinaryCount(changes),
			busy,
			recovery: candidate?.confirmed ? "local_apply_required" : candidate && !candidate.rejected ? "unknown" : "none",
			retryCandidate: candidate?.retry && !candidate.confirmed ? candidate.sha : null,
			recoveredFiles: state.recoveredFiles,
			...(publicationBlockedReason ? { publicationBlockedReason } : {}),
		};
	}

	async status(): Promise<UuidPublicationStatus> {
		const loc = await this.#location();
		if (!loc)
			return {
				pendingCount: (await this.#names()).length,
				busy: false,
				recovery: "none",
				retryCandidate: null,
				recoveredFiles: [],
				publicationBlockedReason: "Publication needs a Git working copy.",
			};
		const lock = await info(loc.lockPath);
		return this.#status(await this.#state(loc), Boolean(lock && Date.now() - lock.mtimeMs < staleLockMs));
	}

	async #result(state: State, candidate?: Candidate, warning?: string): Promise<UuidPublicationResult> {
		const { busy: _, ...status } = await this.#status(state, true);
		return {
			...status,
			published: candidate?.confirmed
				? candidate.cards.map(({ uuid, id, projectKey }) => ({
						uuid,
						id,
						...(typeof projectKey === "string" ? { projectKey } : {}),
					}))
				: [],
			...(candidate?.confirmed && candidate.files?.length ? { changedFileCount: candidate.files.length } : {}),
			localApplied: !state.candidate,
			...(warning ? { warning } : {}),
		};
	}

	async #exclusive<T>(operation: (loc: Location, state: State) => Promise<T>): Promise<T> {
		const loc = await this.#location();
		if (!loc) badCheckout("UUID publication needs a Git working copy.");
		let release: () => Promise<void>;
		try {
			// proper-lockfile keys in-process locks by target; the allocator may already lock gitDir.
			release = await lockfile.lock(loc.statePath, { lockfilePath: loc.lockPath, stale: staleLockMs, realpath: false });
		} catch (error) {
			if ((error as NodeJS.ErrnoException)?.code === "ELOCKED") {
				throw new UuidPublicationError(
					"uuid_publication_busy",
					409,
					"A UUID publication operation is already running.",
				);
			}
			throw error;
		}
		try {
			const state = await this.#state(loc);
			if (gitRepositoryEnv.some((key) => process.env[key] !== undefined)) {
				badCheckout("Unset Git repository environment overrides before publishing UUID tasks.");
			}
			await this.#publicationConfig(this.#core.filesystem);
			return await this.#core.withCreateLock(async () => {
				await this.#publicationConfig(this.#core.filesystem);
				return await operation(loc, state);
			});
		} catch (error) {
			if (isCreateLockError(error)) {
				throw new UuidPublicationError("uuid_publication_busy", 409, error.message);
			}
			throw error;
		} finally {
			await release();
		}
	}

	async #publicationConfig(filesystem: FileSystem) {
		const config = await filesystem.loadConfig({ useCache: false });
		try {
			assertUuidTaskLayout(filesystem, config);
		} catch (error) {
			badCheckout(error instanceof Error ? error.message : "Unsupported UUID task layout.");
		}
		if (config?.filesystemOnly || config?.checkActiveBranches !== false) {
			badCheckout("UUID publication needs a Git-backed project with check_active_branches: false.");
		}
		return config;
	}

	async #assertRetryProjects(candidate: Candidate): Promise<void> {
		if (candidate.cards.length === 0) return;
		const filesystem = this.#core.filesystem;
		const local = (await this.#publicationConfig(filesystem))?.boardProjects ?? [];
		const config = await this.#blob(candidate.sha, "backlog/config.yml");
		if (config === undefined) badCheckout("Cannot read the saved candidate's config. Start a new UUID publication.");
		const outgoing = filesystem.parseConfig(config).boardProjects ?? [];
		if (local.length === 0 && outgoing.length === 0) return;
		const paths = splitPaths(
			await gitOk(
				this.#root,
				["diff", "--name-only", "--no-renames", "--diff-filter=A", "-z", candidate.base, candidate.sha, "--", tasks],
				"verify_batch",
			),
		);
		for (const { id, uuid } of candidate.cards) {
			const matches = paths.filter((path) => nameId(path) === canonicalId(id));
			const text = matches.length === 1 && matches[0] ? await this.#blob(candidate.sha, matches[0]) : undefined;
			if (text === undefined) badCheckout(`Cannot verify UUID task ${uuid} in the saved candidate.`);
			const key = parseTask(text).projectKey;
			assertUuidProject(local, key, uuid);
			assertUuidProject(outgoing, key, uuid);
		}
	}

	async #remote(expectedTarget?: string): Promise<Remote> {
		const fetch = await git(this.#root, ["remote", "get-url", "--all", "origin"]);
		const push = await git(this.#root, ["remote", "get-url", "--push", "--all", "origin"]);
		const url = fetch.stdout.trim();
		if (fetch.code !== 0 || push.code !== 0 || !url || /[\r\n]/.test(url) || url !== push.stdout.trim()) {
			throw new UuidPublicationError(
				"uuid_remote_invalid",
				409,
				"UUID publication needs one identical fetch and push destination for origin.",
			);
		}
		const target = hash(url);
		if (expectedTarget && target !== expectedTarget)
			badCheckout("The destination for the saved UUID publication changed.");
		await gitOk(
			this.#root,
			["fetch", "--no-tags", "--no-recurse-submodules", "--refmap=", "origin", `${branch}:${tracking}`],
			"fetch",
		);
		const tip = (await gitOk(this.#root, ["rev-parse", "--verify", tracking], "fetch")).trim();
		if (!shaPattern.test(tip)) throw new Error("Could not read the origin/main revision");
		return { tip, target };
	}

	async #isAncestor(old: string, tip: string): Promise<boolean> {
		const result = await git(this.#root, ["merge-base", "--is-ancestor", old, tip]);
		if (result.code !== 0 && result.code !== 1) throw new Error("Could not check Git ancestry");
		return result.code === 0;
	}

	async #assertLocal(loc: Location): Promise<string> {
		const root = (await gitOk(this.#root, ["rev-parse", "--show-toplevel"], "inspect_checkout")).trim();
		if (relative(root, this.#root)) badCheckout("UUID publication needs the Backlog project at the Git root.");
		const branchResult = await git(this.#root, ["symbolic-ref", "--quiet", "HEAD"]);
		if (branchResult.stdout.trim() !== branch) badCheckout("Check out main before publishing UUID tasks.");
		const busyPaths = [
			"MERGE_HEAD",
			"CHERRY_PICK_HEAD",
			"REVERT_HEAD",
			"rebase-apply",
			"rebase-merge",
			"sequencer",
			"index.lock",
		];
		if (
			(await Promise.all(busyPaths.map((path) => info(join(loc.gitDir, path))))).some(Boolean) ||
			(await gitOk(this.#root, ["ls-files", "--unmerged", "-z"], "inspect_checkout"))
		) {
			badCheckout("Finish the other Git operation before publishing UUID tasks.");
		}
		if (await gitOk(this.#root, ["ls-files", "-z", "--", queue], "inspect_checkout")) {
			badCheckout("The UUID queue is tracked by Git. It must remain local and untracked.");
		}
		return (await gitOk(this.#root, ["rev-parse", "HEAD"], "inspect_checkout")).trim();
	}

	async #claimsAt(
		paths: Iterable<string>,
		reader: (path: string) => Promise<string | undefined>,
	): Promise<Set<string>> {
		const claims = new Set<string>();
		for (const path of paths) {
			if (!markdownPath(path)) continue;
			for (const id of this.#pathClaims(path, await reader(path))) claims.add(id);
		}
		return claims;
	}

	#pathClaims(path: string, content: string | undefined): Set<string> {
		const claims = new Set<string>();
		const byName = nameId(path);
		if (byName) claims.add(byName);
		const byMetadata = content && canonicalId(parseMarkdown(content).frontmatter.id);
		if (byMetadata) claims.add(byMetadata);
		return claims;
	}

	async #readTaskFile(root: string, path: string): Promise<string | undefined> {
		const absolute = join(root, path);
		const file = await info(absolute);
		if (file && !file.isFile()) badCheckout(`Not a regular task file: ${path}`);
		return file ? readFile(absolute, "utf8") : undefined;
	}

	async #blob(ref: string, path: string): Promise<string | undefined> {
		const result = await git(this.#root, ["show", `${ref}:${path}`]);
		return result.code === 0 ? result.stdout : undefined;
	}

	async #assertFastForward(
		loc: Location,
		target: string,
		options: { selected?: Set<string>; snapshot?: RawFile[] } = {},
	): Promise<string> {
		const head = await this.#assertLocal(loc);
		if (head === target) return head;
		if (!(await this.#isAncestor(head, target)))
			badCheckout("Local main cannot be updated without changing its history.");
		const paths = (args: string[]) => gitOk(this.#root, args, "inspect_checkout").then(splitPaths);
		const [unstaged, staged, untracked, incoming, incomingAdds] = await Promise.all([
			paths(["diff", "--name-only", "--no-renames", "-z", "--"]),
			paths(["diff", "--cached", "--name-only", "--no-renames", "-z", head, "--"]),
			paths(["ls-files", "--others", "--exclude-standard", "-z"]),
			paths(["diff", "--name-only", "--no-renames", "-z", head, target, "--"]),
			paths(["diff", "--name-only", "--diff-filter=A", "--no-renames", "-z", head, target, "--"]),
		]);
		const { selected = new Set<string>(), snapshot = [] } = options;
		const local = new Set(
			[...staged, ...unstaged, ...untracked, ...snapshot.map(({ path }) => path)].filter((path) => !selected.has(path)),
		);
		for (const path of incoming) {
			if ([...local].some((name) => overlaps(name, path))) {
				badCheckout(`An incoming change overlaps a local path: ${path}`);
			}
			if (overlaps(path, queue)) badCheckout("The incoming branch would track the local UUID queue.");
		}
		for (const path of incomingAdds) {
			if (selected.has(path)) continue;
			// Ignored local files are not included in ls-files --exclude-standard.
			const entry = await info(join(this.#root, path));
			if (entry) badCheckout(`An incoming addition would replace a local path: ${path}`);
		}
		if (incoming.some(markdownPath) && [...local].some(markdownPath)) {
			const idLists = await Promise.all([
				this.#claimsAt(local, (path) => this.#readTaskFile(this.#root, path)),
				this.#claimsAt(
					staged.filter((path) => local.has(path)),
					(path) => this.#blob("", path),
				),
				this.#claimsAt(local, (path) => this.#blob(head, path)),
				this.#claimsAt(incoming, (path) => this.#blob(target, path)),
				this.#claimsAt(incoming, (path) => this.#blob(head, path)),
			]);
			const localIds = new Set(idLists.slice(0, 3).flatMap((ids) => [...ids]));
			for (const { path, sent } of snapshot) {
				if (sent && markdownPath(path)) {
					for (const id of this.#pathClaims(
						path,
						await gitOk(this.#root, ["cat-file", "blob", sent.oid], "inspect_checkout"),
					)) {
						localIds.add(id);
					}
				}
			}
			const overlap = idLists
				.slice(3)
				.flatMap((ids) => [...ids])
				.find((id) => localIds.has(id));
			if (overlap) badCheckout(`An incoming change overlaps local task ${overlap}.`);
		}
		return head;
	}

	async #taskPaths(root: string): Promise<string[]> {
		for (const path of ["backlog", "backlog/archive"]) {
			const directory = await info(join(root, path));
			if (directory && !directory.isDirectory()) badCheckout(`Not a local directory: ${path}`);
		}
		const paths: string[] = [];
		for (const dir of taskDirs) {
			const directory = await info(join(root, dir));
			if (!directory) continue;
			if (!directory.isDirectory()) badCheckout(`Not a local directory: ${dir}`);
			const entries = await readdir(join(root, dir), { recursive: true, withFileTypes: true });
			for (const entry of entries) {
				if (!entry.isDirectory() && /\.md$/i.test(entry.name)) {
					paths.push(relative(root, join(entry.parentPath, entry.name)).replaceAll("\\", "/"));
				}
			}
		}
		return paths;
	}

	async #localClaims(): Promise<Set<string>> {
		const local = await this.#taskPaths(this.#root);
		const staged = splitPaths(
			await gitOk(
				this.#root,
				["diff", "--cached", "--name-only", "--no-renames", "-z", "--", ...taskDirs],
				"inspect_checkout",
			),
		);
		const [allocator, worktree, index] = await Promise.all([
			this.#core.getOccupiedIds(EntityType.Task),
			this.#claimsAt(local, (path) => this.#readTaskFile(this.#root, path)),
			this.#claimsAt(staged, (path) => this.#blob("", path)),
		]);
		const occupied = new Set([...worktree, ...index]);
		for (const id of allocator) {
			const canonical = canonicalId(id);
			if (canonical) occupied.add(canonical);
		}
		return occupied;
	}

	async #assertCandidateIdsFree(candidate: Candidate): Promise<void> {
		if (!candidate.cards.length) return;
		const occupied = await this.#localClaims();
		const collision = candidate.cards.find(({ id }) => occupied.has(canonicalId(id) as string));
		if (collision) badCheckout(`A saved publication ID is now in use locally: ${collision.id}.`);
	}

	async #rawTaskClaims(root: string, paths: string[], files: RawFile[]): Promise<Set<string>> {
		const byPath = new Map<string, Set<string>>();
		const counts = new Map<string, number>();
		for (const path of paths) {
			const claims = this.#pathClaims(path, await this.#readTaskFile(root, path));
			byPath.set(path, claims);
			for (const id of claims) counts.set(id, (counts.get(id) ?? 0) + 1);
		}
		const delta = new Map<string, number>();
		for (const { path, sent } of files) {
			if (!markdownPath(path)) continue;
			for (const id of byPath.get(path) ?? []) delta.set(id, (delta.get(id) ?? 0) - 1);
			if (sent) {
				const content =
					sent.mode === "120000" ? undefined : await gitOk(root, ["cat-file", "blob", sent.oid], "verify_batch");
				for (const id of this.#pathClaims(path, content)) delta.set(id, (delta.get(id) ?? 0) + 1);
			}
		}
		for (const [id, difference] of delta) {
			const count = (counts.get(id) ?? 0) + difference;
			if (difference > 0 && count > 1) badCheckout(`The publication would add a duplicate task ID: ${id}.`);
			counts.set(id, count);
		}
		return new Set([...counts].filter(([, count]) => count > 0).map(([id]) => id));
	}

	async #stageRaw(root: string, files: RawFile[], shaSize: number, index?: string): Promise<void> {
		if (!files.length) return;
		const removals = files.map(({ path }) => `0 ${"0".repeat(shaSize)}\t${path}\0`);
		const additions = files.flatMap(({ path, sent }) => (sent ? [`${sent.mode} ${sent.oid}\t${path}\0`] : []));
		await gitOk(root, ["update-index", "-z", "--index-info"], "stage_batch", {
			input: [...removals, ...additions].join(""),
			index,
		});
	}

	async #build(
		base: string,
		source: SourceCard[],
		raw: RawFile[],
		previous?: Candidate,
	): Promise<{ sha: string; cards: CardRecord[] }> {
		const occupied = source.length ? await this.#localClaims() : new Set<string>();
		const directory = await mkdtemp(join(tmpdir(), "backlog-uuid-"));
		const workspace = join(directory, "tree");
		let attached = false;
		try {
			await gitOk(this.#root, ["worktree", "add", "--detach", workspace, base], "prepare_batch");
			attached = true;
			const filesystem = new FileSystem(workspace);
			const config = await this.#publicationConfig(filesystem);
			if (source.length) {
				const configChange = raw.find(({ path }) => path === "backlog/config.yml");
				if (configChange && (!configChange.sent || configChange.sent.mode === "120000")) {
					badCheckout("A UUID batch must keep a regular backlog/config.yml file.");
				}
				const catalog = configChange?.sent
					? filesystem.parseConfig(await gitOk(workspace, ["cat-file", "blob", configChange.sent.oid], "verify_batch"))
							.boardProjects
					: config?.boardProjects;
				for (const { uuid, task } of source) assertUuidProject(catalog ?? [], task.projectKey, uuid);
			}
			if (source.length || raw.some(({ path }) => markdownPath(path))) {
				for (const id of await this.#rawTaskClaims(workspace, await this.#taskPaths(workspace), raw)) occupied.add(id);
			}
			await this.#stageRaw(workspace, raw, base.length);
			const retained = new Map<string, string>();
			for (const card of previous?.cards ?? []) {
				const canonical = canonicalId(card.id);
				if (canonical && !occupied.has(canonical)) {
					retained.set(card.uuid, card.id);
					occupied.add(canonical);
				}
			}
			const files = new Map<string, string>();
			const cards: CardRecord[] = [];
			if (source.length) await mkdir(join(workspace, tasks), { recursive: true });
			for (const card of source) {
				const id = retained.get(card.uuid) ?? generateNextId([...occupied], "task", config?.zeroPaddedIds);
				occupied.add(canonicalId(id) as string);
				const path = `${tasks}/${basename(await filesystem.getTaskWritePath({ ...card.task, id }))}`;
				const content = replaceUuidTaskId(card.text, card.uuid, id);
				await writeFile(join(workspace, path), content, { flag: "wx" });
				files.set(path, content);
				const { projectKey } = card.task;
				cards.push({ uuid: card.uuid, hash: card.hash, id, ...(projectKey === undefined ? {} : { projectKey }) });
			}
			for (const path of files.keys()) await gitOk(workspace, ["add", "--", path], "stage_batch");
			const message = raw.length ? "Publish backlog changes" : `Publish ${cards.length} UUID task(s)`;
			await gitOk(workspace, ["commit", "-m", message], "commit_batch");
			const [shaLine, parentLine, diff] = await Promise.all([
				gitOk(workspace, ["rev-parse", "HEAD"], "verify_batch"),
				gitOk(workspace, ["show", "-s", "--format=%P", "HEAD"], "verify_batch"),
				gitOk(
					workspace,
					["diff-tree", "--no-commit-id", "--name-only", "--no-renames", "-r", "-z", base, "HEAD"],
					"verify_batch",
				),
			]);
			const sha = shaLine.trim();
			const changes = splitPaths(diff);
			const selected = new Set([...files.keys(), ...raw.map(({ path }) => path)]);
			if (
				!shaPattern.test(sha) ||
				parentLine.trim() !== base ||
				changes.length !== selected.size ||
				changes.some((path) => !selected.has(path))
			) {
				throw new UuidPublicationError(
					"uuid_batch_changed",
					409,
					"The Git commit does not contain only the selected backlog paths.",
				);
			}
			if (raw.length) {
				const committed = await this.#tree(workspace, sha);
				for (const { path, sent } of raw) {
					if (!sameEntry(committed.get(path) ?? null, sent)) {
						throw new UuidPublicationError("uuid_batch_changed", 409, `A Git hook or filter changed ${path}.`);
					}
				}
			}
			for (const [path, content] of files) {
				const committed = await gitOk(workspace, ["show", `${sha}:${path}`], "verify_batch");
				if (committed.replaceAll("\r\n", "\n") !== content.replaceAll("\r\n", "\n")) {
					throw new UuidPublicationError("uuid_batch_changed", 409, `A Git hook or filter changed ${path}.`);
				}
			}
			await gitOk(this.#root, ["update-ref", `refs/backlog/uuid-publication/${sha}`, sha], "retain_batch");
			return { sha, cards };
		} finally {
			if (attached) await git(this.#root, ["worktree", "remove", "--force", workspace]);
			await rm(directory, { recursive: true, force: true });
		}
	}

	async #forget(loc: Location, state: State): Promise<void> {
		const candidate = state.candidate;
		delete state.candidate;
		await this.#save(loc, state);
		if (candidate) await this.#deleteRef(candidate);
	}

	async #deleteRef(candidate: Candidate): Promise<void> {
		await git(this.#root, ["update-ref", "-d", `refs/backlog/uuid-publication/${candidate.sha}`, candidate.sha]);
	}

	async #cleanCard(loc: Location, state: State, candidate: Candidate, card: CardRecord): Promise<void> {
		const source = join(this.#root, queue, `${card.uuid}.md`);
		const stat = await info(source);
		if (stat && !stat.isFile()) throw new Error("The UUID source is not a regular file");
		const content = stat ? await readFile(source) : undefined;
		const current = content && hash(content);
		if (!card.move && (!current || current === card.hash)) {
			if (current && hash(await readFile(source)) === current) await unlink(source);
			if (!(await info(source))) return;
			throw new Error("The UUID source changed during cleanup");
		}
		if (!card.move && current) {
			card.move = { path: `${queue}/recovery/${candidate.sha}/${card.uuid}.md`, hash: current };
			await this.#save(loc, state);
		}
		const move = card.move;
		if (!move) return;
		for (const dir of [`${queue}/recovery`, `${queue}/recovery/${candidate.sha}`]) {
			const path = join(this.#root, dir);
			if (!(await info(path))) await mkdir(path);
			if (!(await lstat(path)).isDirectory()) throw new Error("Invalid recovery directory");
		}
		const destination = join(this.#root, move.path);
		if (!(await info(destination))) {
			if (!current || current !== move.hash) throw new Error("Recovery source changed or is missing");
			await link(source, destination);
		}
		if (!(await lstat(destination)).isFile() || hash(await readFile(destination)) !== move.hash)
			throw new Error("Recovery file does not match the recorded hash");
		if (current) {
			if (hash(await readFile(source)) !== move.hash) throw new Error("Recovery source changed");
			await unlink(source);
		}
		if (!state.recoveredFiles.some((file) => file.path === move.path))
			state.recoveredFiles.push({ path: move.path, id: card.id });
	}

	async #preparedTree(head: string, files: RawFile[]): Promise<string> {
		const directory = await mkdtemp(join(tmpdir(), "backlog-publish-index-"));
		const index = join(directory, "index");
		try {
			await gitOk(this.#root, ["read-tree", head], "apply_batch", { index });
			await this.#stageRaw(this.#root, files, head.length, index);
			return (await gitOk(this.#root, ["write-tree"], "apply_batch", { index })).trim();
		} finally {
			await rm(directory, { recursive: true, force: true });
		}
	}

	async #appliedPaths(head: string, target: string): Promise<string[]> {
		const paths = (args: string[]) => gitOk(this.#root, args, "inspect_checkout").then(splitPaths);
		const [incoming, staged, unstaged, untracked] = await Promise.all([
			paths(["diff", "--name-only", "--no-renames", "-z", head, target, "--"]),
			paths(["diff", "--cached", "--name-only", "--no-renames", "-z", target, "--"]),
			paths(["diff", "--name-only", "--no-renames", "-z", "--"]),
			paths(["ls-files", "--others", "--exclude-standard", "-z"]),
		]);
		const differences = new Set([...staged, ...unstaged, ...untracked]);
		return incoming.filter((path) => !differences.has(path));
	}

	async #applyFiles(loc: Location, state: State, candidate: Candidate, head: string, files: RawFile[]): Promise<void> {
		if (candidate.applyHead && candidate.applyHead !== head) badCheckout("Local main changed during publication.");
		const selected = new Set(files.map(({ path }) => path));
		if (candidate.applyHead) {
			for (const path of await this.#appliedPaths(head, candidate.sha)) selected.add(path);
		} else {
			await this.#assertCandidateIdsFree(candidate);
		}
		if ((await this.#assertFastForward(loc, candidate.sha, { selected })) !== head)
			badCheckout("Local main changed during publication.");
		const prepared = await this.#preparedTree(head, files);
		const late = await this.#lateFiles(files, await this.#index());
		if (late.size) badCheckout(`A published path has a later local change: ${[...late][0]}`);
		candidate.applyHead = head;
		await this.#save(loc, state);

		// First reconcile just the index. Then Git can fast-forward the remaining paths using
		// two trees that agree on all sent raw paths; their working files are never overwritten.
		await gitOk(this.#root, ["read-tree", "-i", "-m", head, prepared], "apply_batch");
		await gitOk(this.#root, ["read-tree", "-m", "-u", prepared, candidate.sha], "apply_batch");
		if ((await this.#assertLocal(loc)) !== head) badCheckout("Local main changed during publication.");
		await gitOk(
			this.#root,
			["update-ref", "-m", "Apply backlog publication", branch, candidate.sha, head],
			"apply_batch",
		);
	}

	async #apply(loc: Location, state: State, tip: string): Promise<UuidPublicationResult> {
		const candidate = state.candidate;
		if (!candidate?.confirmed) throw new Error("Cannot apply an unconfirmed candidate");
		try {
			const head = await this.#assertLocal(loc);
			if (!(await this.#isAncestor(candidate.sha, head))) {
				if (candidate.files?.length) {
					// Apply the exact sent snapshot; a newer tip may change a selected path again.
					await this.#applyFiles(loc, state, candidate, head, candidate.files);
				} else {
					const original = await this.#assertFastForward(loc, tip);
					await this.#assertCandidateIdsFree(candidate);
					if ((await this.#assertLocal(loc)) !== original) badCheckout("Local main changed during UUID publication.");
					await gitOk(
						this.#root,
						["merge", "--ff-only", "--no-autostash", "--no-overwrite-ignore", tip],
						"apply_batch",
					);
				}
			}
			await this.#names();
			for (const card of candidate.cards) await this.#cleanCard(loc, state, candidate, card);
			await this.#forget(loc, state);
		} catch (error) {
			state.candidate = candidate;
			const reason = error instanceof UuidPublicationError ? ` ${error.message}` : "";
			return this.#result(
				state,
				candidate,
				`Push was confirmed, but local application or cleanup needs attention.${reason}`,
			);
		}
		return this.#result(state, candidate);
	}

	async #confirm(loc: Location, state: State, candidate: Candidate, tip: string): Promise<UuidPublicationResult> {
		candidate.confirmed = true;
		candidate.retry = false;
		candidate.rejected = false;
		await this.#save(loc, state);
		return this.#apply(loc, state, tip);
	}

	async #observe(
		loc: Location,
		state: State,
		candidate: Candidate,
	): Promise<{ observation: "published" | "unchanged" | "advanced"; tip: string }> {
		const { tip } = await this.#remote(candidate.target).catch(() => unknown());
		if (await this.#isAncestor(candidate.sha, tip)) return { observation: "published", tip };
		if (candidate.confirmed || !(await this.#isAncestor(candidate.base, tip))) unknown();
		candidate.retry = tip === candidate.base;
		await this.#save(loc, state);
		return { observation: candidate.retry ? "unchanged" : "advanced", tip };
	}

	async #send(candidate: Candidate): Promise<"success" | "race" | "rejected" | "unknown"> {
		const result = await git(this.#root, [
			"push",
			"--porcelain",
			"--no-follow-tags",
			"--no-recurse-submodules",
			"origin",
			`${candidate.sha}:${branch}`,
		]);
		if (result.code === 0) return "success";
		const rejection = result.stdout.split(/\r?\n/).find((line) => /^!\t[^\t]+:refs\/heads\/main\t/.test(line));
		if (
			rejection &&
			/\((?:fetch first|non-fast-forward|failed to update ref|incorrect old value provided)\)\s*$/.test(rejection)
		) {
			return "race";
		}
		return rejection && /\t\[(?:remote )?rejected\]/.test(rejection) ? "rejected" : "unknown";
	}

	async recover(): Promise<UuidPublicationResult> {
		return this.#exclusive(async (loc, state) => {
			const candidate = state.candidate;
			if (!candidate) return this.#result(state);
			const observed = await this.#observe(loc, state, candidate);
			if (observed.observation === "published") return this.#confirm(loc, state, candidate, observed.tip);
			if (observed.observation === "advanced") await this.#forget(loc, state);
			return this.#result(
				state,
				undefined,
				state.candidate && !state.candidate.rejected ? "Push outcome is still unknown." : undefined,
			);
		});
	}

	async retry(expectedCandidate: string): Promise<UuidPublicationResult> {
		if (!shaPattern.test(expectedCandidate))
			throw new UuidPublicationError("uuid_invalid_candidate", 400, "Invalid UUID publication revision.");
		return this.#exclusive(async (loc, state) => {
			const candidate = state.candidate;
			if (!candidate || candidate.sha !== expectedCandidate)
				badCheckout("This UUID publication request is no longer current.");
			await this.#assertLocal(loc);
			const observed = await this.#observe(loc, state, candidate);
			if (observed.observation === "published") return this.#confirm(loc, state, candidate, observed.tip);
			if (observed.observation === "advanced") {
				await this.#forget(loc, state);
				badCheckout("The saved candidate can no longer be sent. Start a new UUID publication.");
			}
			await this.#assertNoProjectRecovery(candidate.files?.map(({ path }) => path));
			await this.#assertFastForward(loc, candidate.base, { snapshot: candidate.files });
			await this.#assertFastForward(loc, candidate.sha, {
				selected: new Set(candidate.files?.map(({ path }) => path)),
			});
			await this.#assertCandidateIdsFree(candidate);
			// Once a retry is about to send, losing the process again is an unknown outcome.
			await this.#assertRetryProjects(candidate);
			candidate.rejected = false;
			candidate.retry = false;
			await this.#save(loc, state);
			const sent = await this.#send(candidate);
			if (sent === "success") return this.#confirm(loc, state, candidate, candidate.sha);
			if (sent === "rejected") return this.#reject(loc, state, candidate);
			const fresh = await this.#observe(loc, state, candidate);
			if (fresh.observation === "published") return this.#confirm(loc, state, candidate, fresh.tip);
			if (fresh.observation === "advanced") {
				await this.#forget(loc, state);
				badCheckout("The branch advanced. The saved candidate was not published.");
			}
			return unknown();
		});
	}

	async #assertNoProjectRecovery(paths: Iterable<string> = []): Promise<void> {
		if (
			Array.from(paths).some(isProjectApplyRecovery) ||
			(await hasProjectApplyRecovery(this.#root, [...taskDirs, queue]))
		) {
			throw new UuidPublicationError(
				"uuid_project_apply_recovery",
				409,
				"Finish recovery from the interrupted project assignment before publishing. Run task project-report to inspect the local files.",
			);
		}
	}

	async #reject(loc: Location, state: State, candidate: Candidate): Promise<never> {
		candidate.rejected = true;
		candidate.retry = true;
		await this.#save(loc, state);
		throw new UuidPublicationError(
			"uuid_push_rejected",
			502,
			"The remote rejected the backlog batch. Check access and branch rules before trying again.",
		);
	}

	async publish(): Promise<UuidPublicationResult> {
		return this.#exclusive(async (loc, state) => {
			if (state.candidate && !state.candidate.rejected)
				badCheckout("Recover the saved publication before starting another batch.");
			const head = await this.#assertLocal(loc);
			const changes = await this.#changes();
			await this.#assertNoProjectRecovery(changes.keys());
			const sources = await this.#snapshot(await this.#names());
			const catalog = (await this.#publicationConfig(this.#core.filesystem))?.boardProjects ?? [];
			for (const { uuid, task } of sources) assertUuidProject(catalog, task.projectKey, uuid);
			const files = await this.#snapshotFiles(changes, head);
			if (!sources.length && !files.length) {
				if (state.candidate?.rejected) await this.#forget(loc, state);
				return this.#result(state);
			}
			const remote = await this.#remote();
			let tip = remote.tip;
			let previous: Candidate | undefined;
			for (let attempt = 0; attempt < 3; attempt++) {
				if ((await this.#assertFastForward(loc, tip, { snapshot: files })) !== head)
					badCheckout("Local main changed during publication.");
				const built = await this.#build(tip, sources, files, previous);
				const candidate: Candidate = { ...built, base: tip, target: remote.target, ...(files.length ? { files } : {}) };
				try {
					if ((await this.#assertFastForward(loc, tip, { snapshot: files })) !== head)
						badCheckout("Local main changed during publication.");
					await this.#assertFastForward(loc, candidate.sha, { selected: new Set(files.map(({ path }) => path)) });
				} catch (error) {
					await this.#deleteRef(candidate);
					throw error;
				}
				const rejected = state.candidate;
				state.candidate = candidate;
				state.recoveredFiles = [];
				await this.#save(loc, state);
				if (rejected && rejected.sha !== candidate.sha) await this.#deleteRef(rejected);
				const sent = await this.#send(candidate);
				if (sent === "success") return this.#confirm(loc, state, candidate, candidate.sha);
				if (sent === "rejected") return this.#reject(loc, state, candidate);
				const observed = await this.#observe(loc, state, candidate);
				if (observed.observation === "published") return this.#confirm(loc, state, candidate, observed.tip);
				if (observed.observation === "unchanged") return unknown();
				await this.#forget(loc, state);
				if (sent !== "race")
					throw new UuidPublicationError(
						"uuid_push_failed",
						502,
						"The UUID batch was not published. The queue is unchanged.",
					);
				previous = candidate;
				tip = observed.tip;
			}
			throw new UuidPublicationError(
				"uuid_push_conflict",
				409,
				"The remote branch kept advancing. Start a new UUID publication when it is ready.",
			);
		});
	}
}
