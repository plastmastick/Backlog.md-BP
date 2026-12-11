import { createHash, randomUUID } from "node:crypto";
import { link, lstat, mkdir, mkdtemp, open, readdir, readFile, rename, rm, unlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { basename, join, relative, resolve } from "node:path";
import lockfile from "proper-lockfile";
import { DEFAULT_DIRECTORIES } from "../constants/index.ts";
import { FileSystem, isCreateLockError } from "../file-system/operations.ts";
import { parseMarkdown, parseTask } from "../markdown/parser.ts";
import { EntityType } from "../types/index.ts";
import { extractIdFromFilename, generateNextId } from "../utils/prefix-config.ts";
import { Core } from "./backlog.ts";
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
type Published = { uuid: string; id: string };
type RecoveredFile = { path: string; id: string };
type Move = { path: string; hash: string };
type CardRecord = Published & { hash: string; move?: Move };
type Candidate = {
	base: string;
	sha: string;
	target: string;
	cards: CardRecord[];
	confirmed?: boolean;
	retry?: boolean;
};
type State = { candidate?: Candidate; recoveredFiles: RecoveredFile[] };
type SourceCard = { uuid: string; hash: string; text: string; task: ReturnType<typeof parseTask> };
type Location = { gitDir: string; statePath: string; lockPath: string };
type Remote = { tip: string; target: string };
type GitResult = { code: number | undefined; stdout: string };

export type UuidPublicationStatus = {
	pendingCount: number;
	busy: boolean;
	recovery: Recovery;
	retryCandidate: string | null;
	recoveredFiles: RecoveredFile[];
};

export type UuidPublicationResult = Omit<UuidPublicationStatus, "busy"> & {
	published: Published[];
	localApplied: boolean;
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

async function git(root: string, args: string[]): Promise<GitResult> {
	const env = { ...process.env, GIT_TERMINAL_PROMPT: "0", GCM_INTERACTIVE: "Never", LC_ALL: "C" };
	for (const key of gitRepositoryEnv) {
		delete (env as NodeJS.ProcessEnv)[key];
	}
	try {
		const child = Bun.spawn(["git", "-c", "credential.interactive=false", ...args], {
			cwd: root,
			env,
			stdin: "ignore",
			stdout: "pipe",
			stderr: "ignore",
			timeout: args[0] === "rev-parse" ? 4000 : 90_000,
			windowsHide: true,
		});
		const [code, stdout] = await Promise.all([child.exited, new Response(child.stdout).text()]);
		return { code, stdout };
	} catch {
		return { code: undefined, stdout: "" };
	}
}

async function gitOk(root: string, args: string[], stage: string): Promise<string> {
	const result = await git(root, args);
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
		if (!absent(error)) throw error;
		return undefined;
	}
}

function replaceId(text: string, uuid: string, id: string): string {
	const front = /^---\r?\n[\s\S]*?\r?\n---(?=\r?\n|$)/.exec(text)?.[0];
	const line = /^(id:[ \t]*)(['"]?)(TASK-[a-f0-9-]+)\2([ \t]*(?:#.*)?)$/m;
	const match = front?.match(line);
	if (!front || match?.[3] !== uuid) throw new Error("UUID is not an explicit frontmatter ID");
	const updated =
		front.replace(line, (_line, start, quote, _value, end) => `${start}${quote}${id}${quote}${end}`) +
		text.slice(front.length);
	if (parseMarkdown(updated).frontmatter.id !== id) throw new Error("ID was not updated");
	return updated;
}

function isCandidate(value: Candidate): boolean {
	return Boolean(
		value &&
			shaPattern.test(value.sha) &&
			shaPattern.test(value.base) &&
			/^[a-f0-9]{64}$/.test(value.target) &&
			Array.isArray(value.cards) &&
			value.cards.length &&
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

	async #location(): Promise<Location> {
		const result = await git(this.#root, ["rev-parse", "--absolute-git-dir"]);
		if (result.code !== 0) badCheckout("UUID publication needs a Git working copy.");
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
					replaceId(text, uuid, "TASK-1");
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

	async #status(state: State, busy: boolean): Promise<UuidPublicationStatus> {
		const candidate = state.candidate;
		const confirmed = new Set(candidate?.confirmed ? candidate.cards.map((card) => `${card.uuid}.md`) : []);
		return {
			pendingCount: (await this.#names()).filter((name) => !confirmed.has(name)).length,
			busy,
			recovery: candidate?.confirmed ? "local_apply_required" : candidate ? "unknown" : "none",
			retryCandidate: candidate?.retry && !candidate.confirmed ? candidate.sha : null,
			recoveredFiles: state.recoveredFiles,
		};
	}

	async status(): Promise<UuidPublicationStatus> {
		const loc = await this.#location().catch(() => undefined);
		if (!loc) return this.#status({ recoveredFiles: [] }, false);
		const lock = await info(loc.lockPath);
		return this.#status(await this.#state(loc), Boolean(lock && Date.now() - lock.mtimeMs < staleLockMs));
	}

	async #result(state: State, candidate?: Candidate, warning?: string): Promise<UuidPublicationResult> {
		const { busy: _, ...status } = await this.#status(state, true);
		return {
			...status,
			published: candidate?.confirmed ? candidate.cards.map(({ uuid, id }) => ({ uuid, id })) : [],
			localApplied: !state.candidate,
			...(warning ? { warning } : {}),
		};
	}

	async #exclusive<T>(operation: (loc: Location, state: State) => Promise<T>): Promise<T> {
		const loc = await this.#location();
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
		const config = await filesystem.loadConfig();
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
			const byName = nameId(path);
			if (byName) claims.add(byName);
			const content = await reader(path);
			const byMetadata = content && canonicalId(parseMarkdown(content).frontmatter.id);
			if (byMetadata) claims.add(byMetadata);
		}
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

	async #assertFastForward(loc: Location, target: string): Promise<string> {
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
		const local = new Set([...staged, ...unstaged, ...untracked]);
		const localNames = new Set([...local].map((path) => path.toLowerCase()));
		for (const path of incoming) {
			const key = path.toLowerCase();
			if ([...localNames].some((name) => name === key || name.startsWith(`${key}/`) || key.startsWith(`${name}/`))) {
				badCheckout(`An incoming change overlaps a local path: ${path}`);
			}
			if (path === queue || path.startsWith(`${queue}/`))
				badCheckout("The incoming branch would track the local UUID queue.");
		}
		for (const path of incomingAdds) {
			// Ignored local files are not included in ls-files --exclude-standard.
			const entry = await info(join(this.#root, path));
			if (entry) badCheckout(`An incoming addition would replace a local path: ${path}`);
		}
		if (incoming.some(markdownPath) && [...local].some(markdownPath)) {
			const idLists = await Promise.all([
				this.#claimsAt(local, (path) => this.#readTaskFile(this.#root, path)),
				this.#claimsAt(staged, (path) => this.#blob("", path)),
				this.#claimsAt(local, (path) => this.#blob(head, path)),
				this.#claimsAt(incoming, (path) => this.#blob(target, path)),
				this.#claimsAt(incoming, (path) => this.#blob(head, path)),
			]);
			const localIds = new Set(idLists.slice(0, 3).flatMap((ids) => [...ids]));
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
		const occupied = await this.#localClaims();
		const collision = candidate.cards.find(({ id }) => occupied.has(canonicalId(id) as string));
		if (collision) badCheckout(`A saved publication ID is now in use locally: ${collision.id}.`);
	}

	async #build(
		base: string,
		source: SourceCard[],
		previous?: Candidate,
	): Promise<{ sha: string; cards: CardRecord[] }> {
		const occupied = await this.#localClaims();
		const directory = await mkdtemp(join(tmpdir(), "backlog-uuid-"));
		const workspace = join(directory, "tree");
		let attached = false;
		try {
			await gitOk(this.#root, ["worktree", "add", "--detach", workspace, base], "prepare_batch");
			attached = true;
			const filesystem = new FileSystem(workspace);
			const remote = await this.#taskPaths(workspace);
			const config = await this.#publicationConfig(filesystem);
			for (const id of await this.#claimsAt(remote, (path) => this.#readTaskFile(workspace, path))) occupied.add(id);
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
			await mkdir(join(workspace, tasks), { recursive: true });
			for (const card of source) {
				const id = retained.get(card.uuid) ?? generateNextId([...occupied], "task", config?.zeroPaddedIds);
				occupied.add(canonicalId(id) as string);
				const path = `${tasks}/${basename(await filesystem.getTaskWritePath({ ...card.task, id }))}`;
				const content = replaceId(card.text, card.uuid, id);
				await writeFile(join(workspace, path), content, { flag: "wx" });
				files.set(path, content);
				cards.push({ uuid: card.uuid, hash: card.hash, id });
			}
			for (const path of files.keys()) await gitOk(workspace, ["add", "--", path], "stage_batch");
			await gitOk(workspace, ["commit", "-m", `Publish ${cards.length} UUID task(s)`], "commit_batch");
			const [shaLine, parentLine, diff] = await Promise.all([
				gitOk(workspace, ["rev-parse", "HEAD"], "verify_batch"),
				gitOk(workspace, ["show", "-s", "--format=%P", "HEAD"], "verify_batch"),
				gitOk(
					workspace,
					["diff-tree", "--no-commit-id", "--name-status", "--no-renames", "-r", "-z", base, "HEAD"],
					"verify_batch",
				),
			]);
			const sha = shaLine.trim();
			const changes = splitPaths(diff);
			if (
				!shaPattern.test(sha) ||
				parentLine.trim() !== base ||
				changes.length !== files.size * 2 ||
				changes.some((value, i) => (i % 2 === 0 ? value !== "A" : !files.has(value)))
			) {
				throw new UuidPublicationError(
					"uuid_batch_changed",
					409,
					"The Git commit does not contain only the selected UUID cards.",
				);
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
		if (candidate)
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

	async #apply(loc: Location, state: State, tip: string): Promise<UuidPublicationResult> {
		const candidate = state.candidate;
		if (!candidate?.confirmed) throw new Error("Cannot apply an unconfirmed candidate");
		try {
			const head = await this.#assertLocal(loc);
			if (!(await this.#isAncestor(candidate.sha, head))) {
				const original = await this.#assertFastForward(loc, tip);
				await this.#assertCandidateIdsFree(candidate);
				if ((await this.#assertLocal(loc)) !== original) badCheckout("Local main changed during UUID publication.");
				await gitOk(this.#root, ["merge", "--ff-only", "--no-autostash", "--no-overwrite-ignore", tip], "apply_batch");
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
			return this.#result(state, undefined, state.candidate ? "Push outcome is still unknown." : undefined);
		});
	}

	async retry(expectedCandidate: string): Promise<UuidPublicationResult> {
		if (!shaPattern.test(expectedCandidate))
			throw new UuidPublicationError("uuid_invalid_candidate", 400, "Invalid UUID publication revision.");
		return this.#exclusive(async (loc, state) => {
			const candidate = state.candidate;
			if (!candidate || candidate.sha !== expectedCandidate)
				badCheckout("This UUID publication request is no longer current.");
			const observed = await this.#observe(loc, state, candidate);
			if (observed.observation === "published") return this.#confirm(loc, state, candidate, observed.tip);
			if (observed.observation === "advanced") {
				await this.#forget(loc, state);
				badCheckout("The saved candidate can no longer be sent. Start a new UUID publication.");
			}
			await this.#assertFastForward(loc, candidate.sha);
			await this.#assertCandidateIdsFree(candidate);
			if ((await this.#send(candidate)) === "success") return this.#confirm(loc, state, candidate, candidate.sha);
			const fresh = await this.#observe(loc, state, candidate);
			if (fresh.observation === "published") return this.#confirm(loc, state, candidate, fresh.tip);
			if (fresh.observation === "advanced") {
				await this.#forget(loc, state);
				badCheckout("The branch advanced. The saved candidate was not published.");
			}
			return unknown();
		});
	}

	async publish(): Promise<UuidPublicationResult> {
		return this.#exclusive(async (loc, state) => {
			if (state.candidate) badCheckout("Recover the saved UUID publication before starting another batch.");
			const sources = await this.#snapshot(await this.#names());
			if (!sources.length) return this.#result(state);
			await this.#assertLocal(loc);
			const remote = await this.#remote();
			let tip = remote.tip;
			let previous: Candidate | undefined;
			for (let attempt = 0; attempt < 3; attempt++) {
				await this.#assertFastForward(loc, tip);
				const built = await this.#build(tip, sources, previous);
				const candidate: Candidate = { ...built, base: tip, target: remote.target };
				await this.#assertFastForward(loc, candidate.sha);
				state.candidate = candidate;
				state.recoveredFiles = [];
				await this.#save(loc, state);
				const sent = await this.#send(candidate);
				if (sent === "success") return this.#confirm(loc, state, candidate, candidate.sha);
				if (sent === "rejected") {
					await this.#forget(loc, state);
					throw new UuidPublicationError(
						"uuid_push_rejected",
						502,
						"The remote rejected the UUID batch. Check access and branch rules before trying again.",
					);
				}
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
