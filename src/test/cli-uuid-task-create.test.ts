import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import { readdir, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { $ } from "bun";
import { Core } from "../core/backlog.ts";
import { parseTask } from "../markdown/parser.ts";
import { getTestCliPath } from "./test-cli.ts";
import { createTestDirOutsideRepository, safeCleanup } from "./test-utils.ts";

const CLI_PATH = getTestCliPath();
const QUEUE = "backlog/task-uuid";

describe("task create --uuid", () => {
	let root: string;
	let core: Core;

	beforeEach(async () => {
		root = await createTestDirOutsideRepository("cli-uuid-task-create");
		core = new Core(root);
		await core.filesystem.ensureBacklogStructure();
		await core.filesystem.saveConfig({
			projectName: "UUID CLI",
			statuses: ["To Do", "In Progress", "Done"],
			defaultStatus: "To Do",
			defaultAssignee: ["@owner"],
			definitionOfDone: ["Default verification"],
			labels: [],
			milestones: [],
			prefixes: { task: "task" },
			dateFormat: "YYYY-MM-DD",
			filesystemOnly: true,
			remoteOperations: false,
		});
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
			"--labels",
			"local,qa",
			"--priority",
			"high",
			"--type",
			"feature",
			"--due-date",
			"2026-12-11",
			"--milestone",
			milestone.title,
			"--depends-on",
			predecessor.task.id,
			"--ordinal",
			"7500",
			"--ac",
			"Observable outcome",
			"--no-dod-defaults",
			"--dod",
			"Verify",
			"--plan",
			"Run locally.",
			"--notes",
			"No publication requested.",
			"--ref",
			"https://example.test/a",
			"--doc",
			"docs/example.md",
			"--modified-file",
			"src/example.ts",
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
			labels: ["local", "qa"],
			priority: "high",
			type: "feature",
			dueDate: "2026-12-11",
			milestone: milestone.id,
			dependencies: ["TASK-1"],
			ordinal: 7500,
			acceptanceCriteriaItems: [{ text: "Observable outcome", checked: false, index: 1 }],
			definitionOfDoneItems: [{ text: "Verify", checked: false, index: 1 }],
			implementationPlan: "Run locally.",
			implementationNotes: "No publication requested.",
			references: ["https://example.test/a"],
			documentation: ["docs/example.md"],
			modifiedFiles: ["src/example.ts"],
		});

		const legacy = await run("task", "create", "Ordinary task");
		expect(legacy.exitCode, legacy.stderr.toString()).toBe(0);
		expect(legacy.stdout.toString()).toContain("Created task TASK-2");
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
		expect(await readdir(await core.filesystem.getDraftsDir())).toEqual([]);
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
});
