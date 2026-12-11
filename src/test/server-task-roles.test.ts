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
	let server: BacklogServer;

	beforeEach(async () => {
		root = await createTestDirOutsideRepository("server-task-roles");
		filesystem = new FileSystem(root);
		await filesystem.ensureBacklogStructure();
		await filesystem.saveConfig({
			projectName: "Server task roles",
			statuses: ["To Do", "In Progress", "Done"],
			labels: [],
			prefixes: { task: "task" },
			dateFormat: "YYYY-MM-DD",
			filesystemOnly: true,
			remoteOperations: false,
			autoCommit: false,
		});
		server = new BacklogServer(root);
		await server.start(0, false);
	});

	afterEach(async () => {
		await server?.stop();
		await safeCleanup(root);
	});

	function request(path: string, method = "GET", body?: unknown): Promise<Response> {
		return fetch(`http://127.0.0.1:${server.getPort()}${path}`, {
			method,
			...(body === undefined ? {} : { headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) }),
		});
	}

	async function savedMarkdown(id: string): Promise<string> {
		const record = await filesystem.loadTask(id);
		if (!record?.filePath) throw new Error(`Missing saved task ${id}`);
		return await Bun.file(record.filePath).text();
	}

	function expectNoRoleKeys(source: string): void {
		const { frontmatter } = parseMarkdown(source);
		for (const key of Object.keys(YAML_ROLES)) expect(frontmatter).not.toHaveProperty(key);
	}

	it("round-trips separate role values and updates or clears only the supplied roles", async () => {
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

		const changes = { taskAnalyst: "Replacement Analyst", taskDeveloper: null, taskTester: null };
		const update = await request(path, "PUT", {
			...changes,
			taskAnalyst: "  Replacement Analyst  ",
			taskTester: " \t ",
		});
		expect(update.status).toBe(200);
		const expected = { ...ROLES, ...changes, assignee: ASSIGNEE };
		expect(await update.json()).toMatchObject(expected);
		expect(await (await request(path)).json()).toMatchObject(expected);
		expect(await (await request("/api/tasks")).json()).toMatchObject([{ id: created.id, ...expected }]);
		const changed = parseMarkdown(await savedMarkdown(created.id));
		expect(changed.frontmatter).toMatchObject({
			task_author: ROLES.taskAuthor,
			task_analyst: changes.taskAnalyst,
			assignee: ASSIGNEE,
			updated_date: expect.anything(),
		});
		expect(changed.frontmatter).not.toHaveProperty("task_tester");
		expect(changed.frontmatter).not.toHaveProperty("task_developer");
		expect(changed.content).toBe(initial.content);
	});

	it("reads and edits a legacy card without introducing roles or changing other metadata or body", async () => {
		await Bun.write(
			join(filesystem.tasksDir, "task-1 - Original.md"),
			`---\nid: TASK-1\ntitle: Original\nstatus: To Do\nassignee: ['@demo-owner']\ncreated_date: 2026-01-01\nlabels: [legacy]\ndependencies: []\n${EXTRA}---\n\n${BODY}\n`,
		);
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
	});

	it("preserves every role across a CLI title edit", async () => {
		const response = await request("/api/tasks", "POST", { title: "Before CLI", ...ROLES });
		expect(response.status).toBe(201);
		const { id } = (await response.json()) as Task;
		await $`bun ${CLI_PATH} task edit ${id} --title "After CLI"`.cwd(root).quiet();
		expect(parseMarkdown(await savedMarkdown(id)).frontmatter).toMatchObject({ title: "After CLI", ...YAML_ROLES });
		expect(await (await request(`/api/tasks/${id}`)).json()).toMatchObject({ title: "After CLI", ...ROLES });
	});

	it("rejects invalid roles without creating a card or writing any part of an edit", async () => {
		const invalidCreate = await request("/api/tasks", "POST", {
			title: "Must not be created",
			taskAuthor: ROLES.taskAuthor,
			taskAnalyst: [],
		});
		expect(invalidCreate.status).toBe(400);
		expect(await invalidCreate.json()).toMatchObject({ error: expect.any(String), field: "taskAnalyst" });
		expect(await readdir(filesystem.tasksDir)).toEqual([]);

		const created = await request("/api/tasks", "POST", {
			title: "No assigned roles",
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
			expect(await response.json()).toMatchObject({ error: expect.any(String), field: "taskTester" });
			expect(await savedMarkdown(task.id)).toBe(before);
		}
	});

	it("uses the existing revision check for role-only updates", async () => {
		const created = await request("/api/tasks", "POST", { title: "Concurrent role edits" });
		expect(created.status).toBe(201);
		const task = (await created.json()) as Task;
		const path = `/api/tasks/${task.id}`;
		expect(task.revision).toBeTruthy();
		const first = await request(path, "PUT", { taskAuthor: ROLES.taskAuthor, expectedRevision: task.revision });
		expect(first.status).toBe(200);
		const saved = (await first.json()) as Task;
		expect(saved.revision).toBeTruthy();
		expect(saved.revision).not.toBe(task.revision);
		const before = await savedMarkdown(task.id);
		const stale = await request(path, "PUT", { taskAuthor: null, expectedRevision: task.revision });
		expect(stale.status).toBe(409);
		expect(await stale.json()).toMatchObject({ code: "TASK_CHANGED" });
		expect(await savedMarkdown(task.id)).toBe(before);
	});
});
