import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import { mkdir, rename } from "node:fs/promises";
import { basename, join } from "node:path";
import { $ } from "bun";
import type { Core } from "../core/backlog.ts";
import type { ContentStore } from "../core/content-store.ts";
import { FileSystem } from "../file-system/operations.ts";
import { BacklogServer } from "../server/index.ts";
import type { Task } from "../types/index.ts";
import { calculateStageDurations, type StageDurationSnapshot } from "../utils/stage-durations.ts";
import { getTestCliPath } from "./test-cli.ts";
import { archiveTaskFile, createUniqueTestDir, safeCleanup, standaloneProjectOf } from "./test-utils.ts";

let testDir: string;
let filesystem: FileSystem;
let server: BacklogServer | null = null;
let serverPort = 0;
let auxiliaryWorktreeDir: string | null = null;

const createTask = (partial: Partial<Task>): Task => ({
	id: "TASK-1",
	title: "Statistics task",
	status: "To Do",
	assignee: [],
	createdDate: "2026-08-01",
	labels: [],
	dependencies: [],
	...partial,
});

function rootConfig(projectName: string, backlogDirectory: string): string {
	return [
		`project_name: "${projectName}"`,
		`backlog_directory: "${backlogDirectory}"`,
		'statuses: ["Queued", "Done"]',
		"labels: []",
		'priorities: ["Urgent", "Low"]',
		"date_format: YYYY-MM-DD",
		"remote_operations: false",
		"check_active_branches: false",
		'task_prefix: "TASK"',
		"",
	].join("\n");
}

type StatisticsResponse = {
	totalTasks: number;
	completedTasks: number;
	completionPercentage: number;
	draftCount: number;
	statusCounts: Record<string, number>;
	priorityCounts: Record<string, number>;
};

async function requestStatistics(): Promise<StatisticsResponse> {
	const response = await fetch(`http://127.0.0.1:${serverPort}/api/statistics`);
	expect(response.status).toBe(200);
	return (await response.json()) as StatisticsResponse;
}

async function startStatisticsServer(): Promise<void> {
	server = new BacklogServer(testDir);
	await server.start(0, false);
	serverPort = server.getPort() ?? 0;
	expect(serverPort).toBeGreaterThan(0);
}

async function restartWithStatisticsBranch(branchTask: Task): Promise<void> {
	await server?.stop();
	server = null;
	const config = await filesystem.loadConfig();
	if (!config) throw new Error("Expected statistics test config");
	await filesystem.saveConfig({ ...config, checkActiveBranches: true });

	await $`git init -b main`.cwd(testDir).quiet();
	await $`git add backlog`.cwd(testDir).quiet();
	await $`git commit -m "Add main statistics corpus"`.cwd(testDir).quiet();
	await $`git switch -c statistics-shadow`.cwd(testDir).quiet();
	await filesystem.saveTask(branchTask);
	await $`git add backlog`.cwd(testDir).quiet();
	await $`git commit -m "Add branch statistics task"`.cwd(testDir).quiet();
	await $`git switch main`.cwd(testDir).quiet();
	await startStatisticsServer();
}

async function addStatisticsBranchTask(task: Task): Promise<void> {
	auxiliaryWorktreeDir = createUniqueTestDir("server-statistics-worktree");
	await $`git worktree add ${auxiliaryWorktreeDir} statistics-shadow`.cwd(testDir).quiet();
	try {
		const branchFilesystem = new FileSystem(auxiliaryWorktreeDir);
		await branchFilesystem.saveTask(task);
		await $`git add backlog`.cwd(auxiliaryWorktreeDir).quiet();
		await $`git commit -m "Move statistics branch ref"`.cwd(auxiliaryWorktreeDir).quiet();
	} finally {
		await $`git worktree remove --force ${auxiliaryWorktreeDir}`.cwd(testDir).quiet().nothrow();
		await safeCleanup(auxiliaryWorktreeDir);
		auxiliaryWorktreeDir = null;
	}
}

describe("BacklogServer statistics endpoint", () => {
	beforeEach(async () => {
		testDir = createUniqueTestDir("server-statistics");
		filesystem = new FileSystem(testDir);
		await filesystem.ensureBacklogStructure();
		await filesystem.saveConfig({
			projectName: "Server Statistics",
			statuses: ["To Do", "In Progress", "Done"],
			labels: [],
			priorities: ["Urgent", "Low"],
			dateFormat: "YYYY-MM-DD",
			remoteOperations: false,
			checkActiveBranches: false,
		});

		await filesystem.saveTask(createTask({ priority: "Urgent" }));
		await filesystem.saveTask(createTask({ id: "TASK-2", title: "Archived task", status: "Done", priority: "Low" }));
		expect(await archiveTaskFile(filesystem, "TASK-2")).toBe(true);
		await filesystem.saveDraft(createTask({ id: "DRAFT-1", title: "Draft task", status: "Draft" }));

		await startStatisticsServer();
	});

	afterEach(async () => {
		await server?.stop();
		server = null;
		if (auxiliaryWorktreeDir) {
			await $`git worktree remove --force ${auxiliaryWorktreeDir}`.cwd(testDir).quiet().nothrow();
			await safeCleanup(auxiliaryWorktreeDir);
			auxiliaryWorktreeDir = null;
		}
		await safeCleanup(testDir);
	});

	it("reads task durations and assignments from the local board and completed archive", async () => {
		const at = (hours: number) => `2026-08-01T${String(hours).padStart(2, "0")}:00:00.000Z`;
		const hour = 3_600_000;
		const done = createTask({
			id: "TASK-3",
			status: "Done",
			createdDate: at(9),
			assignee: ["@demo"],
			taskAnalyst: "@other",
			statusHistory: [
				{ status: "To Do", enteredAt: at(9), initial: true },
				{ status: "Analysis", enteredAt: at(10) },
				{ status: "DEV", enteredAt: at(12) },
				{ status: "analysis", enteredAt: at(13) },
				{ status: "DEV", enteredAt: at(14) },
				{ status: "Done", enteredAt: at(16) },
			],
		});
		const donePath = await filesystem.saveTask(done);
		await mkdir(filesystem.completedTasksDir, { recursive: true });
		await rename(donePath, join(filesystem.completedTasksDir, basename(donePath)));
		await filesystem.saveTask(
			createTask({
				id: "TASK-4",
				status: "DEV",
				createdDate: at(10),
				taskDeveloper: "@demo",
				statusHistory: [
					{ status: "To Do", enteredAt: at(10) },
					{ status: "DEV", enteredAt: at(10) },
				],
			}),
		);
		await Bun.write(join(filesystem.tasksDir, "task-5 - First claim.md"), "---\nid: TASK-5\nstatus: To Do\n---\n");
		await Bun.write(join(filesystem.tasksDir, "task-5 - Second claim.md"), "---\nid: TASK-5\nstatus: To Do\n---\n");

		const before = Date.now();
		const response = await fetch(`http://127.0.0.1:${serverPort}/api/stage-durations`);
		expect(response.status).toBe(200);
		const { statuses, tasks } = (await response.json()) as StageDurationSnapshot;
		expect(statuses).toEqual(["To Do", "In Progress", "Done", "Analysis", "DEV"]);
		expect(tasks.map((task) => task.id)).toEqual(["TASK-1", "TASK-3", "TASK-4"]);
		expect(tasks[0]?.metrics).toEqual({
			closed: [],
			current: null,
			ideaToStart: null,
			ideaToFinish: null,
			incompleteHistory: false,
		});
		expect(tasks[1]).toMatchObject({
			assignee: ["@demo"],
			taskAnalyst: "@other",
			metrics: {
				closed: [
					{ status: "To Do", milliseconds: hour },
					{ status: "Analysis", milliseconds: 3 * hour },
					{ status: "DEV", milliseconds: 3 * hour },
				],
				current: null,
				ideaToStart: 3 * hour,
				ideaToFinish: 7 * hour,
				incompleteHistory: false,
			},
		});
		const active = tasks[2];
		expect(active).toMatchObject({
			taskDeveloper: "@demo",
			metrics: {
				closed: [{ status: "To Do", milliseconds: 0 }],
				current: { status: "DEV" },
				ideaToStart: null,
				ideaToFinish: null,
				incompleteHistory: true,
			},
		});
		const activeTask = await filesystem.loadTask("TASK-4");
		const current = active?.metrics.current;
		if (!activeTask || !current) throw new Error("Expected a current visit in DEV");
		const asOf = Date.parse(at(10)) + current.milliseconds;
		expect(asOf).toBeGreaterThanOrEqual(before);
		expect(asOf).toBeLessThanOrEqual(Date.now());
		expect(active.metrics).toEqual(calculateStageDurations(activeTask, asOf));

		const reopened = [...(done.statusHistory ?? []), { status: "DEV", enteredAt: at(17) }];
		const afterReopen = calculateStageDurations(
			{ ...done, status: "DEV", statusHistory: reopened },
			Date.parse(at(18)),
		);
		expect(afterReopen.closed.at(-1)).toEqual({ status: "Done", milliseconds: hour });
		expect(afterReopen.current).toEqual({ status: "DEV", milliseconds: hour });
		expect(afterReopen.ideaToStart).toBe(3 * hour);
		expect(afterReopen.ideaToFinish).toBeNull();
		expect(
			calculateStageDurations({ ...done, statusHistory: [...reopened, { status: "Done", enteredAt: at(18) }] })
				.ideaToFinish,
		).toBe(9 * hour);
		expect(calculateStageDurations({ ...done, createdDate: "2026-08-01" }).ideaToFinish).toBeNull();
	});

	it("returns a read error instead of empty durations when the task directory cannot be scanned", async () => {
		await rename(filesystem.tasksDir, `${filesystem.tasksDir}-saved`);
		await Bun.write(filesystem.tasksDir, "Not a directory");
		const response = await fetch(`http://127.0.0.1:${serverPort}/api/stage-durations`);
		expect(response.status).toBe(500);
		expect(await response.json()).toHaveProperty("error");
	});

	it("scopes durations to the mounted project, not the workspace aggregate", async () => {
		const workspace = join(testDir, "workspace");
		await mkdir(workspace);
		const file = join(workspace, "backlog.config.yml");
		await Bun.write(file, "project_name: Test workspace\nprojects:\n  - ..\n");
		await server?.stop();
		server = new BacklogServer({ root: workspace, file, projects: [{ id: "sample", path: testDir }] });
		await server.start(0, false);
		const base = `http://127.0.0.1:${server.getPort()}`;
		const project = await fetch(`${base}/projects/sample/api/stage-durations`);
		expect(project.status).toBe(200);
		expect(((await project.json()) as StageDurationSnapshot).tasks.map((task) => task.id)).toEqual(["TASK-1"]);
		const aggregate = await fetch(`${base}/api/stage-durations`);
		expect(aggregate.ok).toBe(false);
	});

	it("reuses branch state while reconciling cached working-copy tasks across statistics requests", async () => {
		if (!server) throw new Error("Server not started");
		const core = standaloneProjectOf(server).core;
		const originalListTasks = core.filesystem.listTasks.bind(core.filesystem);
		const originalListArchivedTasks = core.filesystem.listArchivedTasks.bind(core.filesystem);
		const originalStatisticsLoader = core.loadAllTasksForStatistics;
		let activeCorpusLoads = 0;
		let archivedCorpusLoads = 0;
		let legacyStatisticsLoads = 0;

		core.filesystem.listTasks = async (...args) => {
			activeCorpusLoads += 1;
			return await originalListTasks(...args);
		};
		core.filesystem.listArchivedTasks = async (...args) => {
			archivedCorpusLoads += 1;
			return await originalListArchivedTasks(...args);
		};
		core.loadAllTasksForStatistics = async (progressCallback) => {
			legacyStatisticsLoads += 1;
			return await originalStatisticsLoader.call(core, progressCallback);
		};

		try {
			const first = await requestStatistics();
			expect(first).toMatchObject({
				totalTasks: 2,
				completedTasks: 1,
				completionPercentage: 50,
				draftCount: 1,
				statusCounts: { "To Do": 1, "In Progress": 0, Done: 1 },
				priorityCounts: { urgent: 1, low: 1 },
			});

			const second = await requestStatistics();
			expect(second).toMatchObject({ totalTasks: 2, completedTasks: 1, draftCount: 1 });
		} finally {
			core.filesystem.listTasks = originalListTasks;
			core.filesystem.listArchivedTasks = originalListArchivedTasks;
			core.loadAllTasksForStatistics = originalStatisticsLoader;
		}

		// The second warm request performs one exact-content working-copy reconciliation.
		// Branch state remains in the initialized ContentStore and the legacy global loader is unused.
		expect(activeCorpusLoads).toBe(2);
		expect(archivedCorpusLoads).toBe(2);
		expect(legacyStatisticsLoads).toBe(0);
	});

	it("keeps board work blocked by an unfinished archived dependency without counting that dependency", async () => {
		await filesystem.saveTask(createTask({ id: "TASK-3", title: "Set aside", priority: "Urgent" }));
		expect(await archiveTaskFile(filesystem, "TASK-3")).toBe(true);
		const active = await filesystem.loadTask("TASK-1");
		if (!active) throw new Error("Expected active task");
		await filesystem.saveTask({ ...active, dependencies: ["TASK-3"] });

		const stats = await requestStatistics();
		expect(stats).toMatchObject({
			totalTasks: 2,
			completedTasks: 1,
			completionPercentage: 50,
			statusCounts: { "To Do": 1, "In Progress": 0, Done: 1 },
			priorityCounts: { urgent: 1, low: 1 },
			projectHealth: { blockedTasks: [expect.objectContaining({ id: "TASK-1", dependencies: ["TASK-3"] })] },
		});

		const statsCli = await $`bun ${getTestCliPath()} statistics --plain`.cwd(testDir).quiet().nothrow();
		expect(statsCli.exitCode).toBe(0);
		const output = statsCli.stdout.toString();
		expect(output).toContain("Total Tasks: 2 (1 open · 1 completed · 50%)");
		expect(output).toContain("Blocked Tasks (1 total):");
		expect(output).toContain("TASK-1 - Statistics task (waiting on TASK-3)");
	});

	it("uses fresh priorities without rebuilding the task corpus", async () => {
		if (!server) throw new Error("Server not started");
		await requestStatistics();
		const serverInternals = standaloneProjectOf(server) as unknown as {
			core: Core;
			getContentStoreInstance: () => Promise<ContentStore>;
		};
		const core = serverInternals.core;
		const store = await serverInternals.getContentStoreInstance();
		const config = await core.filesystem.loadConfig();
		if (!config) throw new Error("Expected statistics test config");
		const originalEnsureConfigWatcher = store.ensureConfigWatcher.bind(store);
		const originalRefreshTasksForTaskRead = core.refreshTasksForTaskRead.bind(core);
		(store as unknown as { stopConfigWatcher: () => void }).stopConfigWatcher();
		store.ensureConfigWatcher = async () => {};
		core.refreshTasksForTaskRead = async () => false;

		try {
			await core.filesystem.saveConfig({
				...config,
				priorities: ["Critical", "Urgent", "Low"],
			});

			const refreshed = await requestStatistics();
			expect(refreshed.statusCounts).toEqual({ "To Do": 1, "In Progress": 0, Done: 1 });
			expect(refreshed.priorityCounts).toMatchObject({ critical: 0, urgent: 1, low: 1 });
			expect(store.getTaskCorpusSnapshot().config?.priorities).toEqual(["Urgent", "Low"]);
		} finally {
			store.ensureConfigWatcher = originalEnsureConfigWatcher;
			core.refreshTasksForTaskRead = originalRefreshTasksForTaskRead;
		}
	});

	it("reconciles a selected backlog root before reading its statistics", async () => {
		if (!server) throw new Error("Server not started");
		await requestStatistics();

		const rootB = new FileSystem(testDir);
		rootB.setBacklogDirectory("root-b");
		await rootB.ensureBacklogStructure();
		await rootB.saveTask(createTask({ id: "TASK-10", title: "Root B queued", status: "Queued" }));
		await rootB.saveTask(createTask({ id: "TASK-11", title: "Root B queued too", status: "Queued" }));
		await rootB.saveTask(createTask({ id: "TASK-12", title: "Root B done", status: "Done" }));
		expect(await archiveTaskFile(rootB, "TASK-12")).toBe(true);
		await rootB.saveDraft(createTask({ id: "DRAFT-10", title: "Root B draft", status: "Draft" }));
		await rootB.saveDraft(createTask({ id: "DRAFT-11", title: "Root B draft too", status: "Draft" }));

		const core = standaloneProjectOf(server).core;
		await Bun.write(join(testDir, "backlog.config.yml"), rootConfig("Root B", "root-b"));
		core.filesystem.invalidateConfigCache();
		expect(core.filesystem.backlogDirName).toBe("root-b");

		const first = await requestStatistics();
		expect(first).toMatchObject({
			totalTasks: 3,
			completedTasks: 1,
			completionPercentage: 33,
			draftCount: 2,
			statusCounts: { Queued: 2, Done: 1 },
		});
		expect(first.statusCounts).toEqual({ Queued: 2, Done: 1 });

		const second = await requestStatistics();
		expect(second.statusCounts).toEqual({ Queued: 2, Done: 1 });
	});

	it("refreshes statistics after an active branch ref moves", async () => {
		await restartWithStatisticsBranch(
			createTask({ id: "TASK-10", title: "Branch statistics task", status: "In Progress", priority: "Urgent" }),
		);
		const initial = await requestStatistics();
		expect(initial).toMatchObject({ totalTasks: 3, statusCounts: { "In Progress": 1 } });

		await addStatisticsBranchTask(
			createTask({ id: "TASK-11", title: "Moved branch statistics task", status: "In Progress", priority: "Low" }),
		);

		const refreshed = await requestStatistics();
		expect(refreshed).toMatchObject({ totalTasks: 4, statusCounts: { "In Progress": 2 } });
	});

	it("keeps task and config generations coherent during a same-root config change", async () => {
		if (!server) throw new Error("Server not started");
		await requestStatistics();
		const serverInternals = standaloneProjectOf(server) as unknown as {
			core: Core;
			getContentStoreInstance: () => Promise<ContentStore>;
		};
		const store = await serverInternals.getContentStoreInstance();
		const oldConfig = await serverInternals.core.filesystem.loadConfig();
		if (!oldConfig) throw new Error("Expected statistics test config");
		const originalRefreshTasksForTaskRead = serverInternals.core.refreshTasksForTaskRead.bind(serverInternals.core);
		let releaseRefresh: () => void = () => {};
		let markRefreshStarted: () => void = () => {};
		const refreshStarted = new Promise<void>((resolve) => {
			markRefreshStarted = resolve;
		});
		const refreshGate = new Promise<void>((resolve) => {
			releaseRefresh = resolve;
		});
		serverInternals.core.refreshTasksForTaskRead = async () => {
			markRefreshStarted();
			await refreshGate;
			return false;
		};

		try {
			const pendingStatistics = requestStatistics();
			await refreshStarted;
			(store as unknown as { stopConfigWatcher: () => void }).stopConfigWatcher();
			await serverInternals.core.filesystem.saveConfig({
				...oldConfig,
				statuses: ["Queued", "Done"],
				priorities: ["Critical"],
			});
			releaseRefresh();

			const inFlight = await pendingStatistics;
			expect(inFlight.statusCounts).toMatchObject({ "To Do": 1, "In Progress": 0, Done: 1 });
			expect(inFlight.statusCounts).not.toHaveProperty("Queued");
			expect(inFlight.priorityCounts).not.toHaveProperty("critical");
		} finally {
			releaseRefresh();
			serverInternals.core.refreshTasksForTaskRead = originalRefreshTasksForTaskRead;
		}

		const refreshed = await requestStatistics();
		expect(refreshed.statusCounts).toMatchObject({ Queued: 0, "To Do": 1, Done: 1 });
		expect(refreshed.statusCounts).not.toHaveProperty("In Progress");
		expect(refreshed.priorityCounts).toMatchObject({ critical: 0, urgent: 1, low: 1 });
	});
});
