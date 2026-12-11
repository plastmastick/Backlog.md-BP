import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import { readdir } from "node:fs/promises";
import { join } from "node:path";
import { $ } from "bun";
import { FileSystem } from "../file-system/operations.ts";
import { parseMarkdown } from "../markdown/parser.ts";
import { BacklogServer } from "../server/index.ts";
import type { Task } from "../types/index.ts";
import { getTestCliPath } from "./test-cli.ts";
import { createTestDirOutsideRepository, safeCleanup } from "./test-utils.ts";

const CLI_PATH = getTestCliPath();
const ASSIGNEE = ["@demo-owner"];
const ROLES = {
	taskAuthor: "@demo-author",
	taskAnalyst: "Demo  Analyst",
	taskDeveloper: "123",
	taskTester: "@demo-tester",
};
const YAML_ROLES = {
	task_author: ROLES.taskAuthor,
	task_analyst: ROLES.taskAnalyst,
	task_developer: ROLES.taskDeveloper,
	task_tester: ROLES.taskTester,
};
const EMPTY_ROLES = { taskAuthor: null, taskAnalyst: null, taskDeveloper: null, taskTester: null };
const BODY = [
	"## Description",
	"",
	"<!-- SECTION:DESCRIPTION:BEGIN -->",
	"Keep this description.",
	"<!-- SECTION:DESCRIPTION:END -->",
	"",
	"## Acceptance Criteria",
	"",
	"<!-- AC:BEGIN -->",
	"- [ ] #1 Keep this criterion.",
	"<!-- AC:END -->",
	"",
	"## Extra Section",
	"",
	"Keep this section too.",
].join("\n");
const EXTRA = "# Opaque metadata\nexternal: {owner: 'routing', code: 007}\n";

describe("BacklogServer task roles", () => {
	let root: string;
	let filesystem: FileSystem;
	let server: BacklogServer | undefined;

	beforeEach(async () => {
		root = await createTestDirOutsideRepository("server-task-roles");
		filesystem = new FileSystem(root);
		await filesystem.ensureBacklogStructure();
		await filesystem.saveConfig({
			projectName: "Server task roles",
			statuses: ["To Do", "In Progress", "Done"],
			labels: [],
			milestones: [],
			prefixes: { task: "task" },
			dateFormat: "YYYY-MM-DD",
			filesystemOnly: true,
			remoteOperations: false,
			autoCommit: false,
		});
		server = new BacklogServer(root);
	});

	afterEach(async () => {
		await server?.stop();
		server = undefined;
		await safeCleanup(root);
	});

	async function request(path: string, method = "GET", body?: unknown): Promise<Response> {
		if (!server) throw new Error("Missing test server");
		return await fetch(`http://127.0.0.1:${server.getPort()}${path}`, {
			method,
			...(body === undefined ? {} : { headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) }),
		});
	}

	async function start(): Promise<void> {
		if (!server) throw new Error("Missing test server");
		await server.start(0, false);
	}

	async function savedMarkdown(id: string): Promise<string> {
		const record = await filesystem.loadTask(id);
		if (!record?.filePath) throw new Error(`Missing saved task ${id}`);
		return await Bun.file(record.filePath).text();
	}

	async function legacyCard(): Promise<void> {
		await Bun.write(
			join(filesystem.tasksDir, "task-1 - Original.md"),
			`---\nid: TASK-1\ntitle: Original\nstatus: To Do\nassignee: ['@demo-owner']\ncreated_date: 2026-01-01\nlabels: [legacy]\ndependencies: []\n${EXTRA}---\n\n${BODY}\n`,
		);
	}

	function expectNoRoleKeys(source: string): void {
		const { frontmatter } = parseMarkdown(source);
		for (const key of Object.keys(YAML_ROLES)) expect(frontmatter).not.toHaveProperty(key);
	}

	it("round-trips four independent roles and updates or clears only the supplied roles", async () => {
		await start();
		const response = await request("/api/tasks", "POST", {
			title: "Assigned roles",
			description: "Plain task description",
			assignee: ASSIGNEE,
			...ROLES,
			taskAnalyst: ` \t${ROLES.taskAnalyst}  `,
		});
		expect(response.status).toBe(201);
		const created = (await response.json()) as Task;
		expect(created).toMatchObject({ ...ROLES, assignee: ASSIGNEE });
		const path = `/api/tasks/${created.id}`;
		expect(await (await request(path)).json()).toMatchObject(ROLES);
		const initial = parseMarkdown(await savedMarkdown(created.id));
		expect(initial.frontmatter).toMatchObject({ ...YAML_ROLES, assignee: ASSIGNEE });
		for (const value of Object.values(ROLES)) expect(initial.content).not.toContain(value);

		const update = await request(path, "PUT", { taskAnalyst: "  Replacement Analyst  " });
		expect(update.status).toBe(200);
		expect(await update.json()).toMatchObject({ ...ROLES, taskAnalyst: "Replacement Analyst", assignee: ASSIGNEE });
		const changed = parseMarkdown(await savedMarkdown(created.id));
		expect(changed.frontmatter).toMatchObject({
			...YAML_ROLES,
			task_analyst: "Replacement Analyst",
			assignee: ASSIGNEE,
		});
		expect(changed.content).toBe(initial.content);

		const clear = await request(path, "PUT", { taskTester: null });
		expect(clear.status).toBe(200);
		expect(await clear.json()).toMatchObject({ ...ROLES, taskAnalyst: "Replacement Analyst", taskTester: null });
		const blank = await request(path, "PUT", { taskDeveloper: "  \t " });
		expect(blank.status).toBe(200);
		expect(await (await request(path)).json()).toMatchObject({
			...ROLES,
			taskAnalyst: "Replacement Analyst",
			taskDeveloper: null,
			taskTester: null,
			assignee: ASSIGNEE,
		});
		const cleared = parseMarkdown(await savedMarkdown(created.id));
		expect(cleared.frontmatter).toMatchObject({ task_author: ROLES.taskAuthor, task_analyst: "Replacement Analyst" });
		expect(cleared.frontmatter).not.toHaveProperty("task_tester");
		expect(cleared.frontmatter).not.toHaveProperty("task_developer");
		expect(cleared.content).toBe(initial.content);
	});

	it("edits a legacy card without populating roles or losing its existing metadata or body", async () => {
		await legacyCard();
		await start();
		const path = "/api/tasks/TASK-1";
		expect(await (await request(path)).json()).toMatchObject({ ...EMPTY_ROLES, assignee: ASSIGNEE });
		expect(await (await request("/api/tasks")).json()).toMatchObject([{ ...EMPTY_ROLES, assignee: ASSIGNEE }]);
		const response = await request(path, "PUT", { title: "Legacy edited" });
		expect(response.status).toBe(200);
		expect(await response.json()).toMatchObject({ ...EMPTY_ROLES, title: "Legacy edited", assignee: ASSIGNEE });
		const source = await savedMarkdown("TASK-1");
		expectNoRoleKeys(source);
		expect(source).toContain(EXTRA);
		expect(parseMarkdown(source)).toMatchObject({
			frontmatter: { title: "Legacy edited", assignee: ASSIGNEE, labels: ["legacy"] },
			content: BODY,
		});

		expect((await request(path, "PUT", { taskAuthor: ROLES.taskAuthor })).status).toBe(200);
		const assigned = await savedMarkdown("TASK-1");
		expect(assigned).toContain(EXTRA);
		const { frontmatter, content } = parseMarkdown(assigned);
		expect(frontmatter.task_author).toBe(ROLES.taskAuthor);
		for (const key of ["task_analyst", "task_developer", "task_tester"]) expect(frontmatter).not.toHaveProperty(key);
		expect(content).toBe(BODY);
	});

	it("preserves every role across a real CLI title edit (QA-04)", async () => {
		await start();
		const response = await request("/api/tasks", "POST", { title: "Before CLI", ...ROLES });
		expect(response.status).toBe(201);
		const { id } = (await response.json()) as Task;
		await $`bun ${CLI_PATH} task edit ${id} --title "After CLI"`.cwd(root).quiet();
		expect(parseMarkdown(await savedMarkdown(id)).frontmatter).toMatchObject({ title: "After CLI", ...YAML_ROLES });
		expect(await (await request(`/api/tasks/${id}`)).json()).toMatchObject({ title: "After CLI", ...ROLES });
	});

	it("rejects invalid create and partial updates without writing any role or other change (QA-05)", async () => {
		await start();
		const invalidCreate = await request("/api/tasks", "POST", {
			title: "Must not be created",
			taskAuthor: ROLES.taskAuthor,
			taskAnalyst: [],
		});
		expect(invalidCreate.status).toBe(400);
		expect(await invalidCreate.json()).toEqual({
			error: "Поле «Аналитик» должно содержать однострочный текст или null.",
			field: "taskAnalyst",
		});
		expect(await readdir(filesystem.tasksDir)).toEqual([]);

		const created = await request("/api/tasks", "POST", {
			title: "No assigned roles",
			description: "Keep the task body",
			assignee: ASSIGNEE,
			taskDeveloper: null,
			taskTester: " \t ",
		});
		expect(created.status).toBe(201);
		const task = (await created.json()) as Task;
		expect(task).toMatchObject(EMPTY_ROLES);
		const before = await savedMarkdown(task.id);
		expectNoRoleKeys(before);
		for (const invalid of [42, false, {}, [], "middle\nline", "\rleading", "trailing\n", " \r\n "]) {
			const response = await request(`/api/tasks/${task.id}`, "PUT", {
				title: "Must not be saved",
				taskAuthor: ROLES.taskAuthor,
				taskTester: invalid,
			});
			expect(response.status).toBe(400);
			expect(await response.json()).toEqual({
				error: "Поле «Тестировщик» должно содержать однострочный текст или null.",
				field: "taskTester",
			});
			expect(await savedMarkdown(task.id)).toBe(before);
		}
	});
});
