import { afterEach, beforeEach, expect, it, setSystemTime, spyOn } from "bun:test";
import * as fsPromises from "node:fs/promises";
import { link, mkdir, readdir, readFile, rename, rm, symlink, unlink, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { Core } from "../core/backlog.ts";
import { applyProjectPlan, previewProjectPlan } from "../core/board-project-report.ts";
import type { TrackerAction, TrackerSnapshot } from "../core/task-tracker.ts";
import { FileSystem } from "../file-system/operations.ts";
import { BacklogServer } from "../server/index.ts";
import type { Task } from "../types/index.ts";
import { createTestDirOutsideRepository, safeCleanup } from "./test-utils.ts";

const dirs: string[] = [];
const servers: BacklogServer[] = [];
const variables = ["BACKLOG_TRACKER_LOGIN", "BACKLOG_TRACKER_STATE_DIR"] as const;
const original = variables.map((key) => process.env[key]);
let stateDirectory: string;

async function temp(label: string) {
	const path = await createTestDirOutsideRepository(label);
	dirs.push(path);
	return path;
}

beforeEach(async () => {
	stateDirectory = join(await temp("tracker-state"), "state");
	process.env.BACKLOG_TRACKER_STATE_DIR = stateDirectory;
	delete process.env.BACKLOG_TRACKER_LOGIN;
});

afterEach(async () => {
	setSystemTime();
	for (const server of servers.splice(0)) await server.stop();
	for (const dir of dirs.splice(0)) await safeCleanup(dir);
	for (const [index, key] of variables.entries()) {
		const value = original[index];
		if (value === undefined) delete process.env[key];
		else process.env[key] = value;
	}
});

async function board() {
	const filesystem = new FileSystem(await temp("tracker-board"));
	await filesystem.ensureBacklogStructure();
	await mkdir(filesystem.completedTasksDir, { recursive: true });
	await filesystem.saveConfig({
		projectName: "Sample board",
		labels: [],
		statuses: ["Outline", "Review", "UAT", "Done"],
		dateFormat: "yyyy-mm-dd",
		boardStatusGroups: [
			{
				title: "Analysis",
				stages: [
					{ status: "Outline", title: "Explore" },
					{ status: "Review", title: "Review" },
				],
			},
		],
		filesystemOnly: true,
		remoteOperations: false,
		autoCommit: false,
	});
	let server: BacklogServer | undefined;
	let origin = "";
	let context: string | undefined;
	async function launch(trackerLogin?: string) {
		await server?.stop();
		server = new BacklogServer(filesystem.rootDir, { trackerLogin });
		servers.push(server);
		await server.start(0, false, { hostname: "127.0.0.1", address: "127.0.0.1" });
		origin = `http://127.0.0.1:${server.getPort()}`;
		context = undefined;
	}
	await launch("@Sample-A");
	async function request(body: unknown = {}, headers: Record<string, string> = { Origin: origin }) {
		return await fetch(`${origin}/api/tracker`, { method: "POST", headers, body: JSON.stringify(body) });
	}
	async function sync(body?: Omit<TrackerAction, "context">) {
		const response = await request(body ? { ...body, context: context ?? (await sync()).context } : {});
		expect(response.status).toBe(200);
		const snapshot = (await response.json()) as TrackerSnapshot;
		if (!snapshot.login) throw new Error("Missing confirmed login");
		context = snapshot.context;
		return snapshot;
	}
	async function write(id: number, patch: Partial<Task>, completed = false) {
		const task = {
			id: `TASK-${id}`,
			title: `Sample ${id}`,
			status: "Outline",
			assignee: [],
			labels: [],
			dependencies: [],
			createdDate: "2026-01-01",
			...patch,
		};
		const fields = ["taskAuthor", "taskAnalyst", "taskDeveloper", "taskTester"] as const;
		const meta = fields.flatMap((field) => {
			const role = task[field];
			return role ? [`${field.replace(/^task/, "task_").toLowerCase()}: ${JSON.stringify(role)}`] : [];
		});
		const path = join(completed ? filesystem.completedTasksDir : filesystem.tasksDir, `task-${id} - Sample.md`);
		await writeFile(
			path,
			[
				"---",
				`id: ${task.id}`,
				`title: ${task.title}`,
				`status: ${task.status}`,
				`assignee: ${JSON.stringify(task.assignee)}`,
				...meta,
				"---",
				"",
			].join("\n"),
		);
		return path;
	}
	return {
		filesystem,
		get origin() {
			return origin;
		},
		request,
		sync,
		write,
		launch,
	};
}

it("observes current assignments in all five roles and makes explicit unfollow win a concurrent refresh", async () => {
	const copy = await board();
	const first = await copy.write(1, {
		taskAuthor: "@Sample-A",
		taskAnalyst: "@SAMPLE-a",
		taskDeveloper: "@sample-a",
		taskTester: "@Sample-A",
		assignee: ["@sample-a", "@Sample-B", "@SAMPLE-b"],
	});
	const snapshot = await copy.sync();
	expect(snapshot.mine).toHaveLength(1);
	expect(snapshot.mine[0]).toMatchObject({
		id: "TASK-1",
		stage: "Analysis",
		substage: "Explore",
		responsible: "@SAMPLE-a \\ @Sample-B",
		roles: ["assignee", "taskAuthor", "taskAnalyst", "taskDeveloper", "taskTester"],
	});
	await copy.write(2, { taskAuthor: "@sample-a" });
	await copy.write(2, { taskAuthor: "@other" });
	await copy.write(3, { taskAnalyst: "@sample-a", status: "UAT", assignee: ["@other"] });
	await copy.write(4, { taskAuthor: "@sample-a-extra", assignee: ["Sample-a"] });
	await copy.write(5, { taskTester: "@sample-a", status: "Done" }, true);
	expect((await copy.sync()).followed.map(({ id }) => id)).toEqual(["TASK-1", "TASK-3", "TASK-5"]);
	expect((await copy.sync()).mine).toContainEqual(
		expect.objectContaining({ id: "TASK-3", stage: "UAT", responsible: "@sample-a \\ @other" }),
	);
	expect((await copy.sync()).mine).toContainEqual(expect.objectContaining({ id: "TASK-5", done: true }));
	await Promise.all([copy.sync(), copy.sync({ taskId: "task-001", follow: false }), copy.sync()]);
	expect((await copy.sync()).mine).toContainEqual(expect.objectContaining({ id: "TASK-1", followed: false }));
	await copy.write(1, { taskAuthor: "@other" });
	await copy.sync();
	await copy.write(1, { taskAuthor: "@sample-a" });
	expect((await copy.sync()).followed.map(({ id }) => id)).not.toContain("TASK-1");
	await copy.write(3, { status: "UAT", taskAuthor: "@other", taskAnalyst: "@also-other" });
	expect((await copy.sync()).followed).toContainEqual(
		expect.objectContaining({ id: "TASK-3", roles: [], responsible: "@other" }),
	);
	const bytes = await readFile(first);
	expect((await copy.sync({ taskId: "TASK-1", follow: true })).followed.map(({ id }) => id)).toContain("TASK-1");
	expect((await copy.sync({ taskId: "TASK-4", follow: true })).followed.map(({ id }) => id)).toContain("TASK-4");
	expect(await readFile(first)).toEqual(bytes);
	await rm(first);
	expect((await copy.sync()).followed.map(({ id }) => id)).not.toContain("TASK-1");
	expect((await copy.request({ context: snapshot.context, taskId: "TASK-1", follow: true })).status).toBe(404);
});

it("keeps the dot in the explicit tracker login when matching assignments", async () => {
	const copy = await board();
	await copy.write(1, { taskAuthor: "@sample.user" });
	await copy.write(2, { taskAuthor: "@sample-user" });
	await copy.launch("@Sample.User");
	const snapshot = await copy.sync();
	expect(snapshot.login).toBe("@sample.user");
	expect(snapshot.mine.map(({ id }) => id)).toEqual(["TASK-1"]);
});

it("isolates copies and logins, and does not replace unreadable or invalid state", async () => {
	const first = await board();
	const second = await board();
	for (const copy of [first, second]) await copy.write(1, { assignee: ["@other"] });
	await first.sync({ taskId: "TASK-1", follow: true });
	expect((await second.sync()).followed).toEqual([]);
	await first.launch("@Sample-B");
	await second.launch("@Sample-B");
	expect((await first.sync()).followed).toEqual([]);
	await second.sync();
	await second.sync({ taskId: "TASK-1", follow: true });
	expect((await first.sync()).followed).toEqual([]);
	await first.launch("@sAMPLE-a");
	await second.launch("@sAMPLE-a");
	const firstUser = await first.sync();
	expect(firstUser.followed).toHaveLength(1);
	expect((await second.sync()).followed).toEqual([]);
	const files = await readdir(stateDirectory);
	expect(files).toHaveLength(2);
	for (const file of files) await writeFile(join(stateDirectory, file), "broken json");
	expect((await first.request({ context: firstUser.context, taskId: "TASK-1", follow: false })).status).toBe(500);
	for (const file of files) expect(await readFile(join(stateDirectory, file), "utf8")).toBe("broken json");
});

it.each([true, false])(
	"does not inherit a prior generation's manual follow=%s on same-second ID reuse",
	async (follow) => {
		const copy = await board();
		const core = new Core(copy.filesystem.rootDir);
		setSystemTime(new Date("2026-01-01T12:00:00Z"));
		const input = { title: "Sample reused identity", status: "Outline", assignee: follow ? [] : ["@sample-a"] };
		const first = await core.createTaskFromInput(input, false);
		expect((await copy.sync({ taskId: first.task.id, follow })).followed.map(({ id }) => id)).toEqual(
			follow ? [first.task.id] : [],
		);
		expect(await core.archiveTask(first.task.id, false)).toBe(true);
		expect((await core.deleteTask(first.task.id, false)).success).toBe(true);
		// Do not refresh the tracker between deletion and allocation.
		const second = await core.createTaskFromInput(input, false);
		expect(second.filePath).toBe(first.filePath);
		expect(second.task.id).toBe(first.task.id);
		expect(second.task.createdDate).toBe(first.task.createdDate);
		expect(second.task.taskGeneration).toEqual(expect.any(String));
		expect(second.task.taskGeneration).not.toBe(first.task.taskGeneration);
		expect((await copy.sync()).followed.map(({ id }) => id)).toEqual(follow ? [] : [second.task.id]);
	},
);

it.each([true, false])(
	"keeps follow=%s across a legacy card's normal edit, rename and archive/restore",
	async (follow) => {
		const copy = await board();
		const file = await copy.write(1, { assignee: follow ? [] : ["@sample-a"] });
		const id = "TASK-1";
		const original = await readFile(file);
		const expected = follow ? [id] : [];
		expect((await copy.sync({ taskId: id, follow })).followed.map((task) => task.id)).toEqual(expected);
		expect(await readFile(file)).toEqual(original);
		const core = new Core(copy.filesystem.rootDir);
		expect(await core.archiveTask(id, false)).toBe(true);
		expect(await core.restoreTask(id, false)).toBe(true);
		expect(await readFile(file)).toEqual(original);
		expect((await copy.sync()).followed.map((task) => task.id)).toEqual(expected);
		const edited = await core.updateTaskFromInput(id, { description: "Sample partial edit" }, false);
		const renamed = await core.updateTaskFromInput(id, { title: "Sample renamed" }, false);
		expect(renamed.filePath).not.toBe(file);
		expect(renamed.taskGeneration).toEqual(expect.any(String));
		expect(renamed.taskGeneration).toBe(edited.taskGeneration);
		const move = await core.moveTasksToStatus({ taskIds: [id], targetStatus: "Review", autoCommit: false });
		expect(move.failures).toEqual([]);
		expect(move.movedTasks[0]?.taskGeneration).toBe(renamed.taskGeneration);
		expect((await copy.sync()).followed.map((task) => task.id)).toEqual(expected);
		expect(await core.archiveTask(id, false)).toBe(true);
		expect((await copy.sync()).followed).toEqual([]);
		await core.restoreTask(id, false);
		expect((await copy.sync()).followed.map((task) => task.id)).toEqual(expected);
	},
);

it("does not apply an old stored preference without generation evidence", async () => {
	const copy = await board();
	await copy.write(1, {});
	await copy.write(2, { assignee: ["@sample-a"] });
	await copy.sync();
	const [name] = await readdir(stateDirectory);
	if (!name) throw new Error("Missing fixture subscription store");
	await writeFile(
		join(stateDirectory, name),
		JSON.stringify({
			version: 1,
			subscriptions: [
				["TASK-1", true],
				["TASK-2", false],
			],
		}),
	);
	expect((await copy.sync()).followed.map(({ id }) => id)).toEqual(["TASK-2"]);
});

it.each([true, false])("rejects an old row action follow=%s after the same ID is allocated again", async (follow) => {
	const copy = await board();
	const core = new Core(copy.filesystem.rootDir);
	const input = { title: "Sample reused identity", status: "Outline", assignee: ["@sample-a"] };
	const first = (await core.createTaskFromInput(input, false)).task;
	const { context, mine } = await copy.sync({ taskId: first.id, follow: !follow });
	const [oldRow] = mine;
	if (!oldRow) throw new Error("Missing initial fixture row");
	const { rowToken } = oldRow;
	expect(rowToken).toMatch(/^[a-f0-9]{64}$/);
	expect(oldRow).not.toHaveProperty("taskGeneration");
	expect(oldRow.followed).toBe(!follow);
	expect(await core.archiveTask(first.id, false)).toBe(true);
	expect((await core.deleteTask(first.id, false)).success).toBe(true);
	const second = (await core.createTaskFromInput({ ...input, assignee: follow ? [] : input.assignee }, false)).task;
	expect(second.id).toBe(first.id);
	const [state] = await readdir(stateDirectory);
	if (!state) throw new Error("Missing fixture subscription store");
	const path = join(stateDirectory, state);
	const before = await readFile(path);
	expect((await copy.request({ context, taskId: first.id, follow, rowToken })).status).toBe(409);
	expect(await readFile(path)).toEqual(before);
	expect((await copy.sync()).followed.map(({ id }) => id)).toEqual(follow ? [] : [second.id]);
	// An explicit request by ID, rather than a click on an old row, still targets the current task.
	expect((await copy.sync({ taskId: second.id, follow: true })).followed.map(({ id }) => id)).toEqual([second.id]);
});

it.each([true, false])(
	"keeps a legacy preference follow=%s with a bare assignee across a dry run and project application",
	async (follow) => {
		const copy = await board();
		const config = await copy.filesystem.loadConfig();
		if (!config) throw new Error("Missing fixture configuration");
		await copy.filesystem.saveConfig({
			...config,
			boardProjects: [{ key: "sample", name: "Sample project", code: "SMP" }],
		});
		const id = "TASK-1";
		const path = await copy.write(1, {});
		const assignee = follow ? "@sample-other" : "@sample-a";
		const body = "\r\n\r\n    Synthetic indented body.  \r\n\n";
		const original = [
			"---",
			`id: ${id}`,
			"title: Sample 1",
			"status: Outline",
			`assignee: ${assignee}`,
			`---${body}`,
		].join("\r\n");
		await writeFile(path, original);
		const expected = follow ? [id] : [];
		expect((await copy.sync({ taskId: id, follow })).followed.map((task) => task.id)).toEqual(expected);
		const plan = [{ rootId: id, projectKey: "sample" }];
		const dryRun = await previewProjectPlan(copy.filesystem.rootDir, plan);
		expect(await previewProjectPlan(copy.filesystem.rootDir, plan)).toEqual(dryRun);
		expect(await readFile(path, "utf8")).toBe(original);
		expect(await applyProjectPlan(copy.filesystem.rootDir, plan, dryRun.fingerprint)).toEqual({
			updated: 1,
			unchanged: 0,
		});
		const saved = await readFile(path, "utf8");
		const markers = saved.match(/^task_generation: '[a-f0-9]{64}'\r\n/gm);
		expect(markers).toHaveLength(1);
		expect(saved.replace(markers?.[0] ?? "", "").replace("project_key: 'sample'\r\n", "")).toBe(original);
		expect((await copy.sync()).followed.map((task) => task.id)).toEqual(expected);
		expect(await applyProjectPlan(copy.filesystem.rootDir, plan, dryRun.fingerprint)).toEqual({
			updated: 0,
			unchanged: 1,
		});
		expect(await readFile(path, "utf8")).toBe(saved);
	},
);

it.each([true, false])(
	"keeps a legacy preference follow=%s with a bare assignee through archive and restore with copy fallback",
	async (follow) => {
		const copy = await board();
		const id = "TASK-1";
		const path = await copy.write(1, {});
		const assignee = follow ? "@sample-other" : "@sample-a";
		const body = "\n\n    Synthetic indented body.  \r\n\n";
		const original = [
			"---",
			`id: ${id}`,
			"title: Sample 1",
			"status: Outline",
			`assignee: ${assignee}`,
			`---${body}`,
		].join("\n");
		await writeFile(path, original);
		const expected = follow ? [id] : [];
		expect((await copy.sync({ taskId: id, follow })).followed.map((task) => task.id)).toEqual(expected);
		const core = new Core(copy.filesystem.rootDir);
		const hardLink = spyOn(fsPromises, "link").mockRejectedValue(
			Object.assign(new Error("Synthetic cross-device link"), { code: "EXDEV" }),
		);
		let archived: string;
		try {
			expect(await core.archiveTask(id, false)).toBe(true);
			archived = await readFile(join(copy.filesystem.archiveTasksDir, "task-1 - Sample.md"), "utf8");
			const markers = archived.match(/^task_generation: '[a-f0-9]{64}'\n/gm);
			expect(markers).toHaveLength(1);
			expect(archived.replace(markers?.[0] ?? "", "")).toBe(original);
			expect((await copy.sync()).followed).toEqual([]);
			expect(await core.restoreTask(id, false)).toBe(true);
			expect(hardLink).toHaveBeenCalledTimes(2);
		} finally {
			hardLink.mockRestore();
		}
		expect(await readFile(path, "utf8")).toBe(archived);
		expect((await copy.sync()).followed.map((task) => task.id)).toEqual(expected);
	},
);

it.each([
	["an invalid marker", "task_generation: invalid", "Cannot preserve legacy task identity"],
	[
		"a duplicate marker",
		`task_generation: '${"a".repeat(64)}'\ntask_generation: '${"b".repeat(64)}'`,
		"invalid-markdown",
	],
	["an unsupported bare value", "custom: @sample-a", "invalid-markdown"],
] as const)("refuses project application for %s without changing the source", async (_case, metadata, error) => {
	const copy = await board();
	const config = await copy.filesystem.loadConfig();
	if (!config) throw new Error("Missing fixture configuration");
	await copy.filesystem.saveConfig({
		...config,
		boardProjects: [{ key: "sample", name: "Sample project", code: "SMP" }],
	});
	const path = await copy.write(1, {});
	const source = `---\nid: TASK-1\ntitle: Sample 1\nstatus: Outline\nassignee: @sample-a\n${metadata}\n---\n\nSynthetic body.\n`;
	await writeFile(path, source);
	const plan = [{ rootId: "TASK-1", projectKey: "sample" }];
	await expect(previewProjectPlan(copy.filesystem.rootDir, plan)).rejects.toThrow(error);
	await expect(applyProjectPlan(copy.filesystem.rootDir, plan, "0".repeat(64))).rejects.toThrow(error);
	expect(await readFile(path, "utf8")).toBe(source);
});

it("keeps the original and other tasks if a marked archive copy cannot finish", async () => {
	const copy = await board();
	const id = "TASK-1";
	const source = await copy.write(1, {});
	const neighbor = await copy.write(2, {});
	const [original, other] = await Promise.all([readFile(source), readFile(neighbor)]);
	const { followed } = await copy.sync({ taskId: id, follow: true });
	expect(followed.map((task) => task.id)).toEqual([id]);
	const target = join(copy.filesystem.archiveTasksDir, "task-1 - Sample.md");
	const core = new Core(copy.filesystem.rootDir);
	const hardLink = spyOn(fsPromises, "link").mockRejectedValue(
		Object.assign(new Error("Synthetic cross-device link"), { code: "EXDEV" }),
	);
	const realUnlink = fsPromises.unlink;
	let markedCopy: string | undefined;
	const remove = spyOn(fsPromises, "unlink").mockImplementation(async (path) => {
		if (path !== source) return await realUnlink(path);
		markedCopy = await readFile(target, "utf8");
		throw Object.assign(new Error("Synthetic source removal refusal"), { code: "EACCES" });
	});
	try {
		await expect(core.archiveTask(id, false)).rejects.toThrow("Synthetic source removal refusal");
	} finally {
		hardLink.mockRestore();
		remove.mockRestore();
	}
	expect(markedCopy).toMatch(/task_generation: '[a-f0-9]{64}'/);
	expect(await Bun.file(target).exists()).toBe(false);
	expect(await readFile(source)).toEqual(original);
	expect(await readFile(neighbor)).toEqual(other);
	expect((await copy.sync()).followed.map((task) => task.id)).toEqual([id]);
});

it("keeps the board's real Markdown cards and allows subscribing by legacy task ID, not to backups", async () => {
	const copy = await board();
	const live = await copy.write(1, { assignee: ["@sample-a"] });
	await writeFile(`${live}.bak`, await readFile(live));
	const backup = await copy.write(2, { assignee: ["@sample-a"] }, true);
	await rename(backup, `${backup}.bak`);
	const legacy = await copy.write(3, { id: "TASK-LEGACY-3", assignee: ["@sample-a"] });
	await rename(legacy, join(copy.filesystem.tasksDir, "task-legacy-3 - Sample.md"));

	const { mine, followed, context } = await copy.sync();
	const activeIds = (await copy.filesystem.listTasks()).map(({ id }) => id);
	expect(activeIds).toEqual(["TASK-1", "TASK-LEGACY-3"]);
	for (const list of [mine, followed]) expect(list.map(({ id }) => id)).toEqual(activeIds);
	expect((await copy.request({ taskId: "TASK-2", follow: true, context })).status).toBe(404);

	// An assignment that exists only in a backup must not create even a hidden subscription.
	await copy.write(2, {}, true);
	expect((await copy.sync()).followed.map(({ id }) => id)).toEqual(activeIds);
	const taskId = "TASK-LEGACY-3";
	expect((await copy.sync({ taskId, follow: false })).followed.map(({ id }) => id)).not.toContain(taskId);
	expect((await copy.sync({ taskId, follow: true })).followed.map(({ id }) => id)).toContain(taskId);
});

it("skips a file that vanishes during refresh and preserves subscriptions when opening another file is denied", async () => {
	const copy = await board();
	const vanishingAtOpen = await copy.write(1, { assignee: ["@sample-a"] });
	const denied = await copy.write(2, { assignee: ["@sample-a"] });
	const vanishingAtStat = await copy.write(5, { assignee: ["@sample-a"] }, true);
	await copy.sync();
	await copy.write(3, { taskAuthor: "@sample-a" });

	const realLstat = fsPromises.lstat;
	const lstatAfterRemoval = async (...[path, options]: Parameters<typeof realLstat>) => {
		if (path === vanishingAtStat) await unlink(vanishingAtStat);
		return await realLstat(path, options);
	};
	const disappearAtStat = spyOn(fsPromises, "lstat").mockImplementation(lstatAfterRemoval as typeof realLstat);
	const realOpen = fsPromises.open;
	const disappearAtOpen = spyOn(fsPromises, "open").mockImplementation(async (path, ...args) => {
		if (path === vanishingAtOpen) await unlink(vanishingAtOpen);
		return await realOpen(path, ...args);
	});
	let context: string;
	try {
		const snapshot = await copy.sync();
		context = snapshot.context;
		expect(snapshot.followed.map(({ id }) => id)).toEqual(["TASK-2", "TASK-3"]);
	} finally {
		disappearAtOpen.mockRestore();
		disappearAtStat.mockRestore();
	}
	const [name] = await readdir(stateDirectory);
	if (!name) throw new Error("Missing tracker state fixture.");
	const state = join(stateDirectory, name);
	const before = await readFile(state);
	await copy.write(4, { taskAuthor: "@sample-a" });
	const deny = spyOn(fsPromises, "open").mockImplementation(async (path, ...args) => {
		if (path === denied) throw Object.assign(new Error("Synthetic access denied"), { code: "EACCES" });
		return await realOpen(path, ...args);
	});
	try {
		expect((await copy.request({ taskId: "TASK-3", follow: false, context })).status).toBe(500);
		expect(await readFile(state)).toEqual(before);
	} finally {
		deny.mockRestore();
	}
	await copy.write(1, {});
	expect((await copy.sync()).followed.map(({ id }) => id)).toEqual(["TASK-2", "TASK-3", "TASK-4"]);
});

it("keeps identity outside HTTP input and uses the existing local Host and Origin checks", async () => {
	const copy = await board();
	expect((await copy.request({}, {})).status).toBe(403);
	expect((await copy.request({}, { Origin: "http://other.invalid" })).status).toBe(403);
	expect((await copy.request({}, { Origin: copy.origin, Host: "other.invalid" })).status).toBe(403);
	expect((await copy.request({ login: "@sample-b" })).status).toBe(400);
	expect((await copy.request({ taskId: "TASK-1", follow: true, login: "@sample-b" })).status).toBe(400);
	process.env.BACKLOG_TRACKER_LOGIN = "@sample-a";
	await copy.launch();
	await copy.write(1, { assignee: ["@sample-a"] });
	expect((await copy.request({ context: "previous", taskId: "TASK-1", follow: true })).status).toBe(409);
	expect(await (await copy.request()).json()).toEqual({ login: null });
	await expect(readdir(stateDirectory)).rejects.toHaveProperty("code", "ENOENT");
	await copy.launch("@sample-a");
	process.env.BACKLOG_TRACKER_STATE_DIR = join(copy.filesystem.rootDir, "forbidden-state");
	expect((await copy.request()).status).toBe(500);
	await expect(readdir(process.env.BACKLOG_TRACKER_STATE_DIR)).rejects.toHaveProperty("code", "ENOENT");
});

it("rejects expired, other-copy and other-login contexts without applying the action to the same ID", async () => {
	const first = await board();
	const second = await board();
	for (const copy of [first, second]) await copy.write(1, {});
	const { context } = await first.sync();
	const action = { taskId: "TASK-1", follow: true, context };
	expect((await second.request(action)).status).toBe(409);
	await first.launch("@sample-b");
	expect((await first.request(action)).status).toBe(409);
	const fresh = await first.sync();
	expect(fresh.followed).toEqual([]);
	expect((await second.sync()).followed).toEqual([]);
	const future = Date.now() + 16 * 60 * 1000;
	const clock = spyOn(Date, "now").mockReturnValue(future);
	try {
		expect((await first.request({ ...action, context: fresh.context })).status).toBe(409);
	} finally {
		clock.mockRestore();
	}
	expect((await first.sync()).followed).toEqual([]);
	await expect(readdir(stateDirectory)).resolves.toEqual([]);
});

it("does not return tasks from a linked directory or linked file in another local copy", async () => {
	const first = await board();
	const second = await board();
	const external = await second.write(1, { assignee: ["@sample-a"] });
	const path = join(first.filesystem.tasksDir, "task-1 - Linked.md");
	await link(external, path);
	expect((await first.sync()).mine).toEqual([]);
	await rm(path);
	const directory = first.filesystem.tasksDir;
	await rename(directory, `${directory}-old`);
	await symlink(second.filesystem.tasksDir, directory, "junction");
	try {
		expect((await first.request()).status).toBe(500);
		expect(await readdir(stateDirectory)).toEqual([]);
	} finally {
		await unlink(directory);
		await rename(`${directory}-old`, directory);
	}
});

it("uses actual UAT rather than the display title of a group", async () => {
	const copy = await board();
	const config = await copy.filesystem.loadConfig();
	if (!config) throw new Error("Missing fixture configuration");
	await copy.filesystem.saveConfig({
		...config,
		boardStatusGroups: [
			{
				title: "Analysis",
				stages: [
					{ status: "UAT", title: "Verify" },
					{ status: "Done", title: "Complete" },
				],
			},
			{
				title: "UAT",
				stages: [
					{ status: "Outline", title: "First" },
					{ status: "Review", title: "Second" },
				],
			},
		],
	});
	const roles = { taskAuthor: "@sample-author", taskAnalyst: "@sample-a", assignee: ["@sample-owner"] };
	await copy.write(1, { ...roles, status: "UAT" });
	await copy.write(2, { ...roles, status: "Outline" });
	await copy.write(3, { ...roles, status: "UAT", taskAuthor: undefined });
	expect((await copy.sync()).mine.map(({ stage, responsible }) => [stage, responsible])).toEqual([
		["Analysis", "@sample-author \\ @sample-owner"],
		["UAT", "@sample-owner"],
		["Analysis", "@sample-a \\ @sample-owner"],
	]);
});

it("source CLI loads unrelated dotenv values but forwards only the explicit tracker login to the server", async () => {
	const root = await temp("tracker-cli-env");
	const originalPackage = await Bun.file(new URL("../../package.json", import.meta.url)).json();
	await writeFile(join(root, "package.json"), JSON.stringify({ scripts: { cli: originalPackage.scripts.cli } }));
	await writeFile(join(root, "bunfig.toml"), await Bun.file(new URL("../../bunfig.toml", import.meta.url)).text());
	await writeFile(join(root, ".env"), "BACKLOG_TRACKER_LOGIN=@sample-from-file\nSAMPLE_OTHER_SETTING=loaded\n");
	const filesystem = new FileSystem(root);
	await filesystem.ensureBacklogStructure();
	await filesystem.saveConfig({
		projectName: "Sample board",
		statuses: ["To Do"],
		labels: [],
		dateFormat: "yyyy-mm-dd",
		filesystemOnly: true,
		remoteOperations: false,
		autoCommit: false,
	});
	await mkdir(join(root, "src"));
	const sourceDir = join(import.meta.dir, "..");
	await writeFile(
		join(root, "src", "cli.ts"),
		`import { mock } from "bun:test";
mock.module(${JSON.stringify(join(sourceDir, "server", "index.ts"))}, () => ({
resolveBrowserHost: async () => ({ hostname: "127.0.0.1", address: "127.0.0.1" }),
isPortAvailable: async () => true,
BacklogServer: class {
	constructor(_target, options) {
		console.log(JSON.stringify({ value: process.env.SAMPLE_OTHER_SETTING, ambient: process.env.BACKLOG_TRACKER_LOGIN, explicit: options?.trackerLogin ?? null }));
	}
	async start() {}
} }));
await import(${JSON.stringify(join(sourceDir, "cli.ts"))});
`,
	);
	const env = { ...process.env };
	delete env.BACKLOG_TRACKER_LOGIN;
	delete env.SAMPLE_OTHER_SETTING;
	for (const login of [undefined, "@sample-explicit"]) {
		const result = Bun.spawnSync(
			[process.execPath, "run", "cli", "browser", "--no-open", ...(login ? ["--tracker-login", login] : [])],
			{
				cwd: root,
				env,
			},
		);
		expect(result.exitCode, result.stderr.toString()).toBe(0);
		expect(result.stdout.toString()).toContain(
			JSON.stringify({ value: "loaded", ambient: "@sample-from-file", explicit: login ?? null }),
		);
	}
});

it("does not offer tracker at a workspace root or through a workspace project", async () => {
	const root = await temp("tracker-workspace");
	const child = await board();
	const server = new BacklogServer({
		root,
		file: join(root, "workspace.yml"),
		projects: [{ id: "sample", path: child.filesystem.rootDir }],
	});
	servers.push(server);
	await server.start(0, false, { hostname: "127.0.0.1", address: "127.0.0.1" });
	const origin = `http://127.0.0.1:${server.getPort()}`;
	for (const [path, status] of [
		["/api/tracker", 400],
		["/projects/sample/api/tracker", 404],
	] as const) {
		const response = await fetch(`${origin}${path}`, { method: "POST", headers: { Origin: origin }, body: "{}" });
		expect(response.status).toBe(status);
	}
	await expect(readdir(stateDirectory)).rejects.toHaveProperty("code", "ENOENT");
});
