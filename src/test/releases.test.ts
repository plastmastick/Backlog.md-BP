import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import { mkdir, mkdtemp, readdir, rename, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Core } from "../core/backlog.ts";
import { ReleaseStore } from "../core/releases.ts";
import { stringifyFrontmatter } from "../markdown/frontmatter.ts";
import { EntityType } from "../types/index.ts";
import { initializeFilesystemTestProject } from "./test-utils.ts";

const heading = "### Действия пользователя для проверки функционала";
const checks = `${heading}\n\n1. Open preview.\n2. Expect the example card.`;
const releaseInput = {
	project: "demo-service",
	deploymentUrl: "https://deploy.example.test/releases/demo",
	description: "Demo deployment.\nSecond line.",
	plannedDate: "2032-02-29",
	frontend: [],
	backend: [],
	taskIds: [],
};

describe("ReleaseStore", () => {
	let projectRoot: string;
	let core: Core;
	let store: ReleaseStore;

	beforeEach(async () => {
		projectRoot = await mkdtemp(join(tmpdir(), "backlog-releases-"));
		core = new Core(projectRoot);
		await initializeFilesystemTestProject(core, "Example board", "example-backlog");
		store = new ReleaseStore(core);
	});

	afterEach(async () => {
		await rm(projectRoot, { recursive: true, force: true });
	});

	function freshStore() {
		return new ReleaseStore(new Core(projectRoot));
	}

	async function writeTask(
		suffix: string,
		options: {
			description?: string;
			title?: string;
			status?: string;
			jiraKey?: string | null;
			parent?: string;
			directory?: string;
		} = {},
	): Promise<string> {
		const name = options.title ?? `Local ${suffix}`;
		const directory = options.directory ?? core.filesystem.tasksDir;
		const path = join(directory, `task-${suffix} - ${name}.md`);
		await mkdir(directory, { recursive: true });
		const body = `## Description\n\n<!-- SECTION:DESCRIPTION:BEGIN -->\n${options.description ?? checks}\n<!-- SECTION:DESCRIPTION:END -->\n`;
		await writeFile(
			path,
			stringifyFrontmatter(body, {
				id: `TASK-${suffix}`,
				title: name,
				status: options.status ?? "In Progress",
				created_date: "2029-01-02",
				parent_task_id: options.parent,
				jira_key: options.jiraKey === undefined ? `DEMO-${suffix.split(".")[0]}` : options.jiraKey,
				jira_title: `Snapshot ${suffix}`,
			}),
		);
		return path;
	}

	it("validates all required inputs and real date-only values before persisting", async () => {
		const { taskIds: _taskIds, ...withoutTaskIds } = releaseInput;
		for (const input of [
			null,
			withoutTaskIds,
			{ ...releaseInput, project: "Demo\n" },
			{ ...releaseInput, description: " \n " },
			{ ...releaseInput, deploymentUrl: '<a href="https://example.test">Demo</a>' },
			{ ...releaseInput, deploymentUrl: "javascript:alert(1)" },
			{ ...releaseInput, deploymentUrl: "https:example.test" },
			{ ...releaseInput, plannedDate: "2031-02-29" },
			{ ...releaseInput, plannedDate: "2032-02-29T00:00:00Z" },
			{ ...releaseInput, frontend: [{ name: "example", tag: "1.0" }] },
			{ ...releaseInput, backend: null },
			{ ...releaseInput, taskIds: [null] },
		]) {
			await expect(store.create(input)).rejects.toMatchObject({ status: 400 });
		}
		expect(await store.list()).toEqual([]);
		const release = await store.create(releaseInput);
		await expect(store.addTasks(release.id, [])).rejects.toMatchObject({ status: 400 });
		await expect(store.complete(release.id, "2032-04-31")).rejects.toMatchObject({ status: 400 });
		await expect(store.generate(release.id, "unknown")).rejects.toMatchObject({ status: 400 });
		await expect(store.generate(release.id, "log")).rejects.toMatchObject({
			status: 422,
			taskIds: [],
			unavailableTaskIds: [],
		});
		expect(await freshStore().list()).toEqual([release]);
	});

	it("reopens persisted releases with archived tasks and keeps their captured classification", async () => {
		const rootTask = await writeTask("1");
		await writeTask("1.1", { parent: "TASK-1" });
		await writeTask("2", { directory: core.filesystem.completedTasksDir });
		const release = await store.create({ ...releaseInput, taskIds: ["task-001", "TASK-1", "TASK-1.1", "TASK-2"] });
		await expect(store.complete(release.id, "2030-01-15")).resolves.toMatchObject({ completedDate: "2030-01-15" });
		await writeTask("1", { parent: "TASK-2", status: "Done" });
		await rename(rootTask, join(core.filesystem.archiveTasksDir, "task-1 - Local 1.md"));

		const reopened = freshStore();
		const open = await reopened.create({ ...releaseInput, plannedDate: "2030-01-15" });
		const first = await reopened.create({ ...releaseInput, plannedDate: "2030-01-16" });
		expect((await reopened.list()).map(({ id }) => id)).toEqual([first.id, ...[open.id, release.id].sort()]);
		expect(await reopened.view(release.id)).toMatchObject({
			status: "completed",
			plannedDate: releaseInput.plannedDate,
			completedDate: "2030-01-15",
			members: [
				{ id: "TASK-1", isTopLevel: true },
				{ id: "TASK-1.1", isTopLevel: false },
				{ id: "TASK-2", isTopLevel: true },
			],
			tasks: [
				{ id: "TASK-1", title: "Local 1", status: "Done" },
				{ id: "TASK-1.1", title: "Local 1.1", status: "In Progress" },
				{ id: "TASK-2", title: "Local 2", status: "In Progress" },
			],
		});
		await expect(reopened.complete(release.id, "2032-07-14")).rejects.toMatchObject({ status: 409 });
		await expect(reopened.addTasks(release.id, ["TASK-1"])).rejects.toMatchObject({ status: 409 });
		await expect(reopened.generate(release.id, "checks")).resolves.toMatchObject({
			text: expect.stringContaining("TASK-2"),
		});
		expect((await reopened.view(release.id)).completedDate).toBe("2030-01-15");
	});

	it("rejects ambiguous, draft, queue and absent task identities without partial writes", async () => {
		await writeTask("1");
		await writeTask("2");
		await writeTask("002", { title: "Duplicate" });
		await writeTask("3", { directory: join(core.filesystem.backlogDir, "drafts") });
		await writeTask("4", { directory: join(core.filesystem.backlogDir, "task-uuid") });
		const badIds = ["TASK-2", "TASK-3", "TASK-4", "TASK-5"];
		const taskIds = ["TASK-1", ...badIds, "TASK-2"];
		await expect(store.create({ ...releaseInput, taskIds })).rejects.toMatchObject({ status: 400, taskIds: badIds });
		expect(await store.list()).toEqual([]);
		const release = await store.create(releaseInput);
		await expect(store.addTasks(release.id, taskIds)).rejects.toMatchObject({ status: 400, taskIds: badIds });
		expect((await freshStore().view(release.id)).members).toEqual([]);
	});

	it("keeps a completed release's task ID occupied after archival and deletion", async () => {
		const { task } = await core.createTaskFromInput({ title: "Original" }, false);
		const release = await store.create({ ...releaseInput, taskIds: [task.id] });
		await store.complete(release.id, "2032-03-01");
		const local = { includeCrossBranch: false };
		expect(await core.archiveTask(task.id, false, local)).toBe(true);
		expect((await store.view(release.id)).tasks).toMatchObject([{ id: task.id, title: "Original" }]);
		expect(await core.deleteTask(task.id, false, local)).toMatchObject({ success: true });

		const reopenedCore = new Core(projectRoot);
		const { task: replacement } = await reopenedCore.createTaskFromInput({ title: "Replacement" }, false);
		await reopenedCore.editTask(
			replacement.id,
			{ jiraKey: "DEMO-99", jiraTitle: "Replacement snapshot" },
			false,
			local,
		);
		expect(replacement.id).not.toBe(task.id);
		// UUID publication reads occupied IDs through this same API.
		expect(await reopenedCore.getOccupiedIds(EntityType.Task)).toContain(task.id);
		const reopened = new ReleaseStore(reopenedCore);
		expect((await reopened.view(release.id)).tasks).toEqual([{ id: task.id, title: null, status: null }]);
		await expect(reopened.generate(release.id, "log")).rejects.toMatchObject({
			status: 422,
			taskIds: [],
			unavailableTaskIds: [task.id],
		});
	});

	it("treats a damaged file with an equivalent filename ID as a competing task", async () => {
		await writeTask("1");
		await writeTask("2");
		const release = await store.create({ ...releaseInput, taskIds: ["TASK-2"] });
		await store.generate(release.id, "log");
		await store.complete(release.id, "2032-03-01");
		const open = await store.create(releaseInput);
		const damaged = join(core.filesystem.archiveTasksDir, "task-002 - Damaged.md");
		await writeFile(damaged, "---\nid: [invalid\n---\n");

		await expect(store.addTasks(open.id, ["TASK-1", "2"])).rejects.toMatchObject({ status: 400, taskIds: ["2"] });
		await expect(store.create({ ...releaseInput, taskIds: ["TASK-2"] })).rejects.toMatchObject({ status: 400 });
		expect((await store.view(open.id)).members).toEqual([]);
		await expect(store.generate(release.id, "log")).rejects.toMatchObject({
			status: 422,
			taskIds: [],
			unavailableTaskIds: ["TASK-2"],
		});
		expect(await freshStore().view(release.id)).toMatchObject({
			log: null,
			tasks: [{ id: "TASK-2", title: null, status: null }],
		});
		await rm(damaged);
		await expect(store.generate(release.id, "log")).resolves.toMatchObject({ text: expect.stringContaining("DEMO-2") });
	});

	it("formats an exact log, keeps it for duplicate additions, and resets both outputs for new members", async () => {
		await writeTask("1");
		await writeTask("2");
		const release = await store.create({
			...releaseInput,
			frontend: [{ name: "demo-ui", tag: "1.2", rollback: "1.1" }],
			backend: [
				{ name: "demo-api", tag: "2.2", rollback: "2.1" },
				{ name: "demo-worker", tag: "4.0", rollback: "3.4" },
			],
			taskIds: ["TASK-1"],
		});
		const log = [
			"Прошу выполнить релиз demo-service",
			releaseInput.deploymentUrl,
			"",
			"фронт:",
			"",
			"demo-ui 1.2 (откат 1.1)",
			"",
			"бэк:",
			"",
			"demo-api 2.2 (откат 2.1)",
			"demo-worker 4.0 (откат 3.4)",
			"",
			"Задачи",
			"DEMO-1 Snapshot 1",
		].join("\n");
		await expect(store.generate(release.id, "log")).resolves.toEqual({ text: log });
		const checkText = (await store.generate(release.id, "checks")).text;
		await expect(store.addTasks(release.id, ["001", "TASK-1"])).resolves.toMatchObject({ log, checks: checkText });
		await store.addTasks(release.id, ["TASK-2", "TASK-1"]);
		expect(await freshStore().view(release.id)).toMatchObject({
			members: [{ id: "TASK-1" }, { id: "TASK-2" }],
			log: null,
			checks: null,
		});
	});

	it("uses only real top-level check headings and handles incomplete/unavailable tasks independently", async () => {
		const description = [
			`\`\`\`md\n${heading}\nFenced decoy.\n\`\`\``,
			`> ${heading}\n> Quoted decoy.`,
			`<!--\n${heading}\nCommented decoy.\n-->`,
			`${heading}\n\n1. Open preview.\n\n#### Expected\n\nThe card renders.`,
			"## Another section\n\nAdjacent content.",
		].join("\n\n");
		await writeTask("1", { description });
		await writeTask("2");
		await writeTask("3");
		const unread = await writeTask("4");
		const release = await store.create({ ...releaseInput, taskIds: ["TASK-3", "TASK-1", "TASK-4", "TASK-2"] });
		const { text: log } = await store.generate(release.id, "log");
		expect(log).toContain("\n\nфронт:\n\nбэк:\n\nЗадачи\nDEMO-3 Snapshot 3\nDEMO-1 Snapshot 1");
		const { text } = await store.generate(release.id, "checks");
		expect(text).toContain("TASK-1\n\n1. Open preview.\n\n#### Expected\n\nThe card renders.\n\nTASK-4");
		expect(text).not.toMatch(/decoy|Adjacent content/);

		await writeTask("2", { description: `${heading}\n\n<!-- Nothing yet. -->\n\n<!-- Still empty. -->` });
		await writeTask("3", { description: `${checks}\n\n${checks}` });
		await writeFile(unread, "---\nid: [invalid\n---\n");
		const prompt = `Дополни описания задач: TASK-3, TASK-2. В каждое описание добавь или заполни раздел „${heading.slice(4)}“. По имеющимся требованиям укажи предусловия, пошаговые действия пользователя и ожидаемый результат. Не меняй остальные разделы и не выдумывай недостающие данные: явно укажи, что нужно уточнить.`;
		await expect(store.generate(release.id, "checks")).rejects.toMatchObject({
			status: 422,
			taskIds: ["TASK-3", "TASK-2"],
			unavailableTaskIds: ["TASK-4"],
			prompt,
		});
		expect(await freshStore().view(release.id)).toMatchObject({
			log,
			checks: null,
			tasks: [{ id: "TASK-3" }, { id: "TASK-1" }, { id: "TASK-4", title: null, status: null }, { id: "TASK-2" }],
		});

		await writeTask("2");
		await writeTask("3");
		await expect(store.generate(release.id, "checks")).rejects.toMatchObject({
			status: 422,
			taskIds: [],
			unavailableTaskIds: ["TASK-4"],
			prompt: undefined,
		});
		await writeTask("4");
		const recovered = (await store.generate(release.id, "checks")).text;
		await writeTask("1", { description, jiraKey: "demo-1" });
		await expect(store.generate(release.id, "log")).rejects.toMatchObject({
			status: 422,
			taskIds: ["TASK-1"],
			unavailableTaskIds: [],
			prompt: undefined,
		});
		expect(await freshStore().view(release.id)).toMatchObject({ log: null, checks: recovered });
	});

	it("serializes concurrent additions and a completion across independent stores", async () => {
		await writeTask("1");
		await writeTask("2");
		await writeTask("3");
		const release = await store.create(releaseInput);
		await Promise.all([store.addTasks(release.id, ["TASK-1"]), freshStore().addTasks(release.id, ["TASK-2"])]);
		const [added, completed] = await Promise.allSettled([
			store.addTasks(release.id, ["TASK-3"]),
			freshStore().complete(release.id, "2032-03-01"),
		]);
		expect(completed.status).toBe("fulfilled");
		if (added.status === "rejected") expect(added.reason).toMatchObject({ status: 409 });
		const persisted = await freshStore().view(release.id);
		expect(persisted.status).toBe("completed");
		expect(persisted.members.map(({ id }) => id).sort()).toEqual(
			added.status === "fulfilled" ? ["TASK-1", "TASK-2", "TASK-3"] : ["TASK-1", "TASK-2"],
		);
	});

	it("does not leave text for an old composition when generation races with an addition", async () => {
		await writeTask("1");
		await writeTask("2");
		const release = await store.create({ ...releaseInput, taskIds: ["TASK-1"] });
		const [{ text }] = await Promise.all([
			store.generate(release.id, "log"),
			freshStore().addTasks(release.id, ["TASK-2"]),
		]);
		expect(await freshStore().view(release.id)).toMatchObject({
			members: [{ id: "TASK-1" }, { id: "TASK-2" }],
			log: text.includes("DEMO-2 Snapshot 2") ? text : null,
		});
	});

	it("distinguishes no records from an unreadable release", async () => {
		expect(await store.list()).toEqual([]);
		await expect(store.view("missing")).rejects.toMatchObject({ status: 404 });
		const release = await store.create(releaseInput);
		const directory = join(core.filesystem.backlogDir, "releases");
		expect(await readdir(directory)).toEqual([`${release.id}.md`]);
		await writeFile(join(directory, `${release.id}.md`), "---\nid: [invalid\n---\n");
		await expect(store.list()).rejects.toThrow(release.id);
		await expect(store.view(release.id)).rejects.toThrow(release.id);
	});
});
