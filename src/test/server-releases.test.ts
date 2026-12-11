import { afterEach, beforeEach, expect, it } from "bun:test";
import { mkdir, unlink } from "node:fs/promises";
import { join } from "node:path";
import { FileSystem } from "../file-system/operations.ts";
import { BacklogServer } from "../server/index.ts";
import type { Release } from "../types/release.ts";
import { createTestDirOutsideRepository, safeCleanup } from "./test-utils.ts";

const releaseInput = {
	project: "Sample app",
	deploymentUrl: "https://issues.example.test/deploy/7",
	description: "Improve the sample app.",
	plannedDate: "2031-02-20",
	frontend: [{ name: "sample-ui", tag: "2.0.0", rollback: "1.9.0" }],
	backend: [{ name: "sample-api", tag: "3.0.0", rollback: "2.9.0" }],
};
const checksHeading = "### Действия пользователя для проверки функционала";
const checksDescription = `${checksHeading}\n\n1. Open the sample app.\n2. Verify the welcome screen.`;

let root: string;
let filesystem: FileSystem;
let server: BacklogServer;

beforeEach(async () => {
	root = await createTestDirOutsideRepository("server-releases");
	filesystem = new FileSystem(root);
	await filesystem.ensureBacklogStructure();
	await filesystem.saveConfig({
		projectName: "Sample board",
		statuses: ["To Do", "Done"],
		labels: [],
		prefixes: { task: "task" },
		dateFormat: "YYYY-MM-DD",
		filesystemOnly: true,
		checkActiveBranches: false,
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

function get(path: string) {
	return fetch(`http://127.0.0.1:${server.getPort()}${path}`);
}

function post(path: string, body: unknown) {
	return postRaw(path, JSON.stringify(body));
}

function postRaw(path: string, body: string) {
	return fetch(`http://127.0.0.1:${server.getPort()}${path}`, {
		method: "POST",
		headers: { "Content-Type": "application/json" },
		body,
	});
}

async function createRelease(taskIds: string[]) {
	const response = await post("/api/releases", { ...releaseInput, taskIds });
	expect(response.status).toBe(201);
	return (await response.json()) as Release;
}

async function writeTask(
	id: string,
	{ description = checksDescription, status = "To Do", jira = true, directory = filesystem.tasksDir } = {},
) {
	const path = join(directory, `${id.toLowerCase()} - Sample.md`);
	const snapshot = jira ? `jira_key: SAMPLE-23\njira_title: Jira snapshot for ${id}\n` : "";
	await Bun.write(
		path,
		`---\nid: ${id}\ntitle: Local title for ${id}\nstatus: ${status}\ncreated_date: '2031-01-03'\nlabels: []\ndependencies: []\n${snapshot}---\n\n## Description\n\n<!-- SECTION:DESCRIPTION:BEGIN -->\n${description}\n<!-- SECTION:DESCRIPTION:END -->\n`,
	);
	return path;
}

it("creates, adds to, completes and reopens a persisted release without allowing further changes", async () => {
	await writeTask("TASK-1");
	await writeTask("TASK-2");
	await writeTask("TASK-3");
	const empty = await get("/api/releases");
	expect(empty.status).toBe(200);
	expect(await empty.json()).toEqual([]);
	const created = await createRelease(["TASK-1"]);
	expect(created).toMatchObject({
		...releaseInput,
		status: "open",
		completedDate: null,
		members: [{ id: "TASK-1", isTopLevel: true }],
		log: null,
		checks: null,
	});
	const path = `/api/releases/${created.id}`;
	for (let attempt = 0; attempt < 2; attempt++) {
		const response = await post(`${path}/tasks`, { taskIds: ["TASK-2"] });
		expect(response.status).toBe(200);
		expect(await response.json()).toMatchObject({
			members: [
				{ id: "TASK-1", isTopLevel: true },
				{ id: "TASK-2", isTopLevel: true },
			],
		});
	}
	const complete = await post(`${path}/complete`, { date: "2031-02-22" });
	expect(complete.status).toBe(200);
	const completed = await complete.json();
	expect(completed).toMatchObject({
		status: "completed",
		plannedDate: releaseInput.plannedDate,
		completedDate: "2031-02-22",
	});

	await server.stop();
	await writeTask("TASK-1", { status: "Done" });
	server = new BacklogServer(root);
	await server.start(0, false);
	const list = await get("/api/releases");
	expect(list.status).toBe(200);
	expect(await list.json()).toEqual([completed]);
	const detail = await get(path);
	expect(detail.status).toBe(200);
	const saved = await detail.json();
	expect(saved).toMatchObject({
		...completed,
		tasks: [
			{ id: "TASK-1", title: "Local title for TASK-1", status: "Done" },
			{ id: "TASK-2", title: "Local title for TASK-2", status: "To Do" },
		],
	});
	for (const response of [
		await post(`${path}/tasks`, { taskIds: ["TASK-3"] }),
		await post(`${path}/complete`, { date: "2031-02-23" }),
	]) {
		expect(response.status).toBe(409);
		expect(await response.json()).toEqual({ error: expect.any(String) });
	}
	expect(await (await get(path)).json()).toEqual(saved);
	for (const page of ["/releases", `/releases/${created.id}`]) {
		const response = await get(page);
		expect(response.status).toBe(200);
		expect(response.headers.get("content-type")).toContain("text/html");
		await response.text();
	}
});

it("rejects malformed or unpublished selections without writing a partial release or composition", async () => {
	await writeTask("TASK-1");
	await writeTask("TASK-2");
	await writeTask("DRAFT-1", { directory: join(filesystem.backlogDir, "drafts") });
	const wrongIds = ["DRAFT-1", "TASK-900"];
	const badJson = await postRaw("/api/releases", "{");
	expect(badJson.status).toBe(400);
	expect(await badJson.json()).toEqual({ error: expect.any(String) });
	const missing = await get("/api/releases/unknown");
	expect(missing.status).toBe(404);
	expect(await missing.json()).toEqual({ error: expect.any(String) });
	const badCreate = await post("/api/releases", { ...releaseInput, taskIds: ["TASK-1", ...wrongIds] });
	expect(badCreate.status).toBe(400);
	expect(await badCreate.json()).toEqual({ error: expect.any(String), taskIds: wrongIds });
	expect(await (await get("/api/releases")).json()).toEqual([]);
	const release = await createRelease(["TASK-1"]);
	const path = `/api/releases/${release.id}`;
	const badAdd = await post(`${path}/tasks`, { taskIds: ["TASK-2", ...wrongIds] });
	expect(badAdd.status).toBe(400);
	expect(await badAdd.json()).toEqual({ error: expect.any(String), taskIds: wrongIds });
	expect(await (await get(path)).json()).toMatchObject({ members: release.members });
});

it("does not report an unreadable release directory as an empty list", async () => {
	await Bun.write(join(filesystem.backlogDir, "releases"), "not a directory");
	const response = await get("/api/releases");
	expect(response.status).toBe(500);
	expect(await response.json()).toEqual({ error: expect.any(String) });
});

it("returns ordered generation diagnostics and clears only the stale output that failed", async () => {
	await Promise.all(["TASK-1", "TASK-3", "TASK-2"].map((id) => writeTask(id)));
	const unavailableFile = await writeTask("TASK-4");
	const release = await createRelease(["TASK-1", "TASK-3", "TASK-2", "TASK-4"]);
	const path = `/api/releases/${release.id}`;
	const generate = (kind: string) => post(`${path}/generate`, { kind });
	const log = await generate("log");
	expect(log.status).toBe(200);
	const { text: previousLog } = await log.json();
	expect(previousLog).toContain("SAMPLE-23 Jira snapshot for TASK-1");
	expect(previousLog).not.toContain("Local title for TASK-1");
	const checks = await generate("checks");
	expect(checks.status).toBe(200);
	const { text: previousChecks } = await checks.json();
	expect(previousChecks).toContain("TASK-1");
	expect(previousChecks).toContain("Verify the welcome screen.");

	await writeTask("TASK-2", { description: "No checks section." });
	await writeTask("TASK-3", { description: `${checksHeading}\n\n<!-- Incomplete -->` });
	await unlink(unavailableFile);
	const missingChecks = await generate("checks");
	expect(missingChecks.status).toBe(422);
	expect(await missingChecks.json()).toEqual({
		error: expect.any(String),
		taskIds: ["TASK-3", "TASK-2"],
		unavailableTaskIds: ["TASK-4"],
		prompt:
			"Дополни описания задач: TASK-3, TASK-2. В каждое описание добавь или заполни раздел „Действия пользователя для проверки функционала“. По имеющимся требованиям укажи предусловия, пошаговые действия пользователя и ожидаемый результат. Не меняй остальные разделы и не выдумывай недостающие данные: явно укажи, что нужно уточнить.",
	});
	expect(await (await get(path)).json()).toMatchObject({ checks: null, log: previousLog });

	await writeTask("TASK-2", { jira: false });
	await writeTask("TASK-3");
	await writeTask("TASK-4");
	const regeneratedChecks = await generate("checks");
	expect(regeneratedChecks.status).toBe(200);
	expect(await regeneratedChecks.json()).toEqual({ text: previousChecks });
	const missingLog = await generate("log");
	expect(missingLog.status).toBe(422);
	expect(await missingLog.json()).toEqual({ error: expect.any(String), taskIds: ["TASK-2"], unavailableTaskIds: [] });
	expect(await (await get(path)).json()).toMatchObject({ log: null, checks: previousChecks });
});

it("does not provide release routes in a workspace or its mounted project", async () => {
	const workspace = join(root, "workspace");
	await mkdir(workspace);
	const file = join(workspace, "backlog.config.yml");
	await Bun.write(file, "project_name: Sample workspace\nprojects:\n  - ..\n");
	await server.stop();
	server = new BacklogServer({ root: workspace, file, projects: [{ id: "sample", path: root }] });
	await server.start(0, false);

	const mounted = await get("/projects/sample/api/config");
	expect(mounted.status).toBe(200);
	expect(await mounted.json()).toMatchObject({ projectName: "Sample board" });
	for (const base of ["", "/workspace", "/projects/sample"]) {
		const status = base === "/projects/sample" ? 404 : 400;
		for (const path of ["/api/releases", "/releases", "/releases/sample"]) {
			const response = await get(base + path);
			expect(response.status).toBe(status);
			await response.text();
		}
		const create = await post(`${base}/api/releases`, { ...releaseInput, taskIds: [] });
		expect(create.status).toBe(status);
		await create.text();
	}
});
