import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import { readdir, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { $ } from "bun";
import { Core } from "../core/backlog.ts";
import { parseTask } from "../markdown/parser.ts";
import type { BacklogConfig } from "../types/index.ts";
import { getTestCliPath } from "./test-cli.ts";
import { createTestDirOutsideRepository, safeCleanup } from "./test-utils.ts";

const CLI_PATH = getTestCliPath();
const QUEUE = "backlog/task-uuid";
const config: BacklogConfig = {
	projectName: "UUID CLI",
	statuses: ["To Do", "In Progress", "Done"],
	defaultStatus: "To Do",
	defaultAssignee: ["@owner"],
	definitionOfDone: ["Default verification"],
	labels: [],
	dateFormat: "YYYY-MM-DD",
	filesystemOnly: true,
	remoteOperations: false,
};

describe("task create --uuid", () => {
	let root: string;
	let core: Core;

	async function createProject(path: string) {
		const project = new Core(path);
		await project.filesystem.ensureBacklogStructure();
		await project.filesystem.saveConfig(config);
		return project;
	}

	beforeEach(async () => {
		root = await createTestDirOutsideRepository("cli-uuid-task-create");
		core = await createProject(root);
	});

	afterEach(async () => {
		await safeCleanup(root);
	});

	async function run(...args: string[]) {
		return await $`bun ${CLI_PATH} ${args}`.cwd(root).quiet().nothrow();
	}

	it("prints the temporary ID and path, preserves root task flags, and leaves the next number free", async () => {
		const predecessor = await core.createTaskFromInput({ title: "Already numbered" });
		const milestone = await core.filesystem.createMilestone("Release CLI");
		const result = await run(
			"task",
			"create",
			"Queued change",
			"--uuid",
			"--plain",
			"--desc",
			"Test locally.",
			"--status",
			"in progress",
			"--assignee",
			"",
			"--milestone",
			milestone.title,
			"--depends-on",
			predecessor.task.id,
			"--ac",
			"Observable outcome",
			"--no-dod-defaults",
			"--dod",
			"Verify",
			"--decision",
			"decision-1",
		);
		expect(result.exitCode, result.stderr.toString()).toBe(0);
		const id = result.stdout.toString().match(/Created UUID task (TASK-[a-f0-9-]+)\b/)?.[1];
		expect(id).toMatch(/^TASK-[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/);
		const path = `${QUEUE}/${id}.md`;
		expect(result.stdout.toString()).toContain(`File: ${path}`);
		expect(parseTask(await Bun.file(join(root, path)).text())).toMatchObject({
			id,
			title: "Queued change",
			description: "Test locally.",
			status: "In Progress",
			assignee: [],
			milestone: milestone.id,
			dependencies: ["TASK-1"],
			acceptanceCriteriaItems: [{ text: "Observable outcome", checked: false, index: 1 }],
			definitionOfDoneItems: [{ text: "Verify", checked: false, index: 1 }],
			decisions: ["decision-1"],
		});

		const ordinary = await run("task", "create", "Ordinary task");
		expect(ordinary.exitCode, ordinary.stderr.toString()).toBe(0);
		expect(ordinary.stdout.toString()).toContain("Created task TASK-2");
		expect(await readdir(join(root, QUEUE))).toEqual([`${id}.md`]);
	});

	it("rejects drafts, Draft status, and parent flags explicitly", async () => {
		for (const flags of [["--draft"], ["-s", " dRaFt "], ["-p", "TASK-1"]]) {
			const result = await run("task", "create", "Rejected", "--uuid", ...flags);
			expect(result.exitCode).toBe(1);
			expect(result.stderr.toString()).toContain("--uuid cannot be combined");
			expect(result.stdout.toString()).not.toContain("Created");
		}
		await expect(readdir(join(root, QUEUE))).rejects.toHaveProperty("code", "ENOENT");
		expect(await readdir(core.filesystem.tasksDir)).toEqual([]);
		expect(await core.filesystem.listDrafts()).toEqual([]);
	});

	it("returns a nonzero exit code for validation or a write failure, without announcing creation", async () => {
		const invalid = await run("task", "create", "Wrong due date", "--uuid", "--due-date", "2026-02-31");
		expect(invalid.exitCode).toBe(1);
		expect(invalid.stderr.toString()).toMatch(/due date/i);
		await expect(readdir(join(root, QUEUE))).rejects.toHaveProperty("code", "ENOENT");

		await writeFile(join(root, QUEUE), "Blocked queue");
		const failed = await run("task", "create", "Cannot be saved", "--uuid");
		expect(failed.exitCode).toBe(1);
		expect(failed.stderr.toString()).toContain("Could not save UUID task at backlog/task-uuid/");
		expect(failed.stdout.toString()).not.toContain("Created");
		expect(await readdir(core.filesystem.tasksDir)).toEqual([]);
	});

	it("uses the selected project's queue, not the workspace's", async () => {
		const child = join(root, "child");
		await createProject(child);
		await core.filesystem.saveConfig({ ...config, projects: ["./child"] });

		const unspecified = await run("task", "create", "Choose a project", "--uuid");
		expect(unspecified.exitCode).toBe(1);
		expect(unspecified.stderr.toString()).toContain("--project <project>");
		const workspace = await run("--project", ".", "task", "create", "Not a project", "--uuid");
		expect(workspace.exitCode).toBe(1);
		expect(workspace.stderr.toString()).toContain("UUID tasks require a standalone project");

		const selected = await run("--project", "child", "task", "create", "Child queue", "--uuid");
		expect(selected.exitCode, selected.stderr.toString()).toBe(0);
		const [card] = await readdir(join(child, QUEUE));
		expect(card).toBeDefined();
		expect(selected.stdout.toString()).toContain(`File: ${QUEUE}/${card}`);
		await expect(readdir(join(root, QUEUE))).rejects.toHaveProperty("code", "ENOENT");
	});

	it("rejects unsupported layouts without changing normal creation", async () => {
		await core.filesystem.saveConfig({ ...config, prefixes: { task: "work" } });
		const wrongPrefix = await run("task", "create", "Wrong prefix", "--uuid");
		expect(wrongPrefix.exitCode).toBe(1);
		expect(wrongPrefix.stderr.toString()).toContain("UUID tasks require a standalone project");
		await writeFile(join(root, "backlog.config.yml"), "project_name: Custom layout\nbacklog_directory: records\n");
		const wrongDirectory = await run("task", "create", "Wrong directory", "--uuid");
		expect(wrongDirectory.exitCode).toBe(1);
		expect(wrongDirectory.stderr.toString()).toContain("UUID tasks require a standalone project");
		await expect(readdir(join(root, QUEUE))).rejects.toHaveProperty("code", "ENOENT");
		const ordinary = await run("task", "create", "Custom layout task");
		expect(ordinary.exitCode, ordinary.stderr.toString()).toBe(0);
		expect(await readdir(join(root, "records", "tasks"))).toHaveLength(1);
	});
});
