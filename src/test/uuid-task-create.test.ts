import { afterEach, beforeEach, describe, expect, it, spyOn } from "bun:test";
import { readdir, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { Core, UuidTaskWriteError } from "../core/backlog.ts";
import { writeUuidTask } from "../core/uuid-task-queue.ts";
import { parseTask } from "../markdown/parser.ts";
import type { Task, TaskCreateInput } from "../types/index.ts";
import { InvalidTaskRoleError } from "../utils/task-roles.ts";
import { createTestDirOutsideRepository, safeCleanup } from "./test-utils.ts";

const FIXED_UUID = "TASK-620f8466-b973-4c0c-abad-9ad0347132aa";
const UUID_ID = /^TASK-[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/;
const QUEUE = "backlog/task-uuid";
const preparedTask: Task = {
	id: FIXED_UUID,
	title: "Prepared task",
	createdDate: "2026-01-01",
	status: "To Do",
	assignee: [],
	labels: [],
	dependencies: [],
};

describe("core UUID task creation", () => {
	let root: string;
	let core: Core;

	beforeEach(async () => {
		root = await createTestDirOutsideRepository("uuid-task-create");
		core = new Core(root);
		await core.filesystem.ensureBacklogStructure();
		await core.filesystem.saveConfig({
			projectName: "UUID create",
			statuses: ["To Do", "In Progress", "Done"],
			defaultStatus: "To Do",
			defaultAssignee: ["@default-owner"],
			definitionOfDone: ["Review"],
			labels: [],
			milestones: [],
			prefixes: { task: "work" },
			dateFormat: "YYYY-MM-DD",
			filesystemOnly: true,
			remoteOperations: false,
		});
	});

	afterEach(async () => {
		await safeCleanup(root);
	});

	it("shares field normalization with numeric creation without reserving its next ID", async () => {
		const predecessor = await core.createTaskFromInput({ title: "Numeric predecessor" });
		const input: TaskCreateInput = {
			title: "  Root card  ",
			status: " in progress ",
			taskAuthor: " @author ",
			taskAnalyst: " Analyst ",
			taskDeveloper: " @dev ",
			taskTester: " Tester ",
			labels: [" dev ", "dev"],
			dependencies: ["1", predecessor.task.id],
			references: [predecessor.task.id, "https://example.test/refs"],
			description: `Free text may mention ${FIXED_UUID}.`,
			dueDate: "2026-12-11",
			priority: "high",
			milestone: " m-1 ",
			implementationPlan: "Run the check.",
			implementationNotes: "Example only.",
			ordinal: 7500,
			acceptanceCriteria: [{ text: " Expected result ", checked: true }],
			definitionOfDoneAdd: [" Test "],
		};
		const result = await core.createUuidTaskFromInput(input);
		expect(result.id).toMatch(UUID_ID);
		expect(result.path).toBe(`${QUEUE}/${result.id}.md`);
		expect(await readdir(join(root, QUEUE))).toEqual([`${result.id}.md`]);
		expect((await core.queryTasks({ includeCrossBranch: false })).map(({ id }) => id)).toEqual([predecessor.task.id]);
		expect(await core.loadTaskById(result.id, { includeCrossBranch: false })).toBeNull();
		expect(await core.queryTasks({ query: "Root card", includeCrossBranch: false })).toEqual([]);

		const queued = parseTask(await Bun.file(join(root, result.path)).text());
		expect(queued).toMatchObject({
			id: result.id,
			title: "Root card",
			status: "In Progress",
			assignee: ["@default-owner"],
			taskAuthor: "@author",
			taskAnalyst: "Analyst",
			taskDeveloper: "@dev",
			taskTester: "Tester",
			dependencies: [predecessor.task.id],
			description: input.description,
		});
		const legacy = await core.createTaskFromInput(input);
		expect(legacy.task.id).toBe("WORK-2");
		expect({ ...queued, id: undefined, createdDate: undefined }).toEqual({
			...parseTask(await Bun.file(legacy.filePath ?? "").text()),
			id: undefined,
			createdDate: undefined,
		});
	});

	it("assigns distinct IDs to parallel writes without using the numeric allocator, Git, or task files", async () => {
		const allocate = spyOn(core, "generateNextId");
		const autoCommit = spyOn(core, "shouldAutoCommit");
		const save = spyOn(core.filesystem, "saveTask");
		const task = { ...preparedTask, id: "../../do-not-use" };
		const results = await Promise.all(Array.from({ length: 4 }, () => core.createUuidTask(task)));
		expect(task.id).toBe("../../do-not-use");
		expect(new Set(results.map(({ id }) => id)).size).toBe(4);
		expect((await readdir(join(root, QUEUE))).sort()).toEqual(results.map(({ id }) => `${id}.md`).sort());
		for (const { id, path } of results) {
			expect(id).toMatch(UUID_ID);
			expect(parseTask(await Bun.file(join(root, path)).text()).id).toBe(id);
		}
		expect(allocate).not.toHaveBeenCalled();
		expect(autoCommit).not.toHaveBeenCalled();
		expect(save).not.toHaveBeenCalled();
		expect(await readdir(core.filesystem.tasksDir)).toEqual([]);
	});

	it("rejects invalid fields and incompatible relationships before writing anything", async () => {
		const draft = await core.createTaskFromInput({ title: "An actual draft", status: "Draft" });
		const invalidInputs: [Partial<TaskCreateInput>, RegExp][] = [
			[{ title: "  " }, /title is required/i],
			[{ dueDate: "2026-02-31" }, /due date/i],
			[{ status: "unknown" }, /invalid status/i],
			[{ status: " draft " }, /does not support drafts/i],
			[{ parentTaskId: "WORK-1" }, /does not support subtasks/i],
			[{ dependencies: ["WORK-5"] }, /dependencies do not exist/i],
			[{ dependencies: [draft.task.id] }, /must name existing numeric tasks/i],
			[{ dependencies: [FIXED_UUID] }, /cannot link to unpublished/i],
			[{ references: [FIXED_UUID.toLowerCase()] }, /cannot link to unpublished/i],
			[{ references: [`./${QUEUE}/${FIXED_UUID}.md`] }, /cannot link to unpublished/i],
		];
		for (const [invalid, error] of invalidInputs) {
			await expect(core.createUuidTaskFromInput({ title: "Invalid task", ...invalid })).rejects.toThrow(error);
		}
		await expect(
			core.createUuidTaskFromInput({ title: "Invalid role", taskTester: "first\nsecond" }),
		).rejects.toBeInstanceOf(InvalidTaskRoleError);
		await expect(core.createUuidTask({ ...preparedTask, title: "" })).rejects.toThrow(/title is required/i);
		await expect(core.createUuidTask({ ...preparedTask, subtasks: ["WORK-5"] })).rejects.toThrow(/subtasks/i);
		await expect(readdir(join(root, QUEUE))).rejects.toHaveProperty("code", "ENOENT");
		expect(await readdir(core.filesystem.tasksDir)).toEqual([]);
	});

	it("does not replace an occupied target and cleans the staging directory after collision", async () => {
		await expect(writeUuidTask(root, { ...preparedTask, id: FIXED_UUID.replace("-4c0c-", "-7c0c-") })).rejects.toThrow(
			/UUIDv4/i,
		);
		const result = await writeUuidTask(root, { ...preparedTask });
		const saved = await Bun.file(join(root, result.path)).text();
		await expect(writeUuidTask(root, { ...preparedTask, title: "Would replace" })).rejects.toBeInstanceOf(
			UuidTaskWriteError,
		);
		expect(await Bun.file(join(root, result.path)).text()).toBe(saved);
		expect(await readdir(join(root, QUEUE))).toEqual([`${FIXED_UUID}.md`]);
	});

	it("reports queue write failures without falling back to normal storage", async () => {
		const blockedQueue = join(root, QUEUE);
		await writeFile(blockedQueue, "Not a directory");
		await expect(core.createUuidTaskFromInput({ title: "Cannot be written" })).rejects.toBeInstanceOf(
			UuidTaskWriteError,
		);
		expect(await Bun.file(blockedQueue).text()).toBe("Not a directory");
		expect(await readdir(core.filesystem.tasksDir)).toEqual([]);
	});
});
