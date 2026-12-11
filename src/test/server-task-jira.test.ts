import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import { join } from "node:path";
import { $ } from "bun";
import { FileSystem } from "../file-system/operations.ts";
import { parseMarkdown } from "../markdown/parser.ts";
import { BacklogServer } from "../server/index.ts";
import { getTestCliPath } from "./test-cli.ts";
import { createTestDirOutsideRepository, safeCleanup } from "./test-utils.ts";

const CLI_PATH = getTestCliPath();
const TASK_ID = "TASK-1";
const PATH = `/api/tasks/${TASK_ID}`;
const SNAPSHOT = { jiraKey: "DEMO-17", jiraTitle: "Remote issue" };
const EMPTY_SNAPSHOT = { jiraKey: null, jiraTitle: null };
const DESCRIPTION = "## Description\n\nKeep this description.";

describe("Published task Jira snapshot", () => {
	let root: string;
	let filesystem: FileSystem;
	let server: BacklogServer;

	beforeEach(async () => {
		root = await createTestDirOutsideRepository("task-jira");
		filesystem = new FileSystem(root);
		await filesystem.ensureBacklogStructure();
		await filesystem.saveConfig({
			projectName: "Demo Jira snapshot",
			statuses: ["To Do", "Done"],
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

	async function fixture(jiraYaml = "") {
		const filename = join(filesystem.tasksDir, "task-1 - DEMO-99 Local task.md");
		await Bun.write(
			filename,
			`---\nid: ${TASK_ID}\ntitle: DEMO-99 Local task\nstatus: To Do\ncreated_date: 2026-01-01\nassignee: ['@demo']\nlabels: [demo]\ndependencies: []\nreferences: ['https://jira.example.test/browse/DEMO-99']\ncustom: {sample: true}\n${jiraYaml}---\n\n${DESCRIPTION}\n`,
		);
	}

	function request(body?: Record<string, unknown>, path = PATH) {
		return fetch(
			`http://127.0.0.1:${server.getPort()}${path}`,
			body && {
				method: "PUT",
				headers: { "Content-Type": "application/json" },
				body: JSON.stringify(body),
			},
		);
	}

	async function savedMarkdown() {
		const task = await filesystem.loadTask(TASK_ID);
		if (!task?.filePath) throw new Error("Missing test task");
		return Bun.file(task.filePath).text();
	}

	function cli(...flags: string[]) {
		return $`bun ${CLI_PATH} task edit ${TASK_ID} ${flags}`.cwd(root).quiet().nothrow();
	}

	it("rejects all invalid update shapes without touching the task or inferring a snapshot", async () => {
		await fixture();
		const loaded = await (await request()).json();
		expect(loaded).not.toHaveProperty("jiraKey");
		expect(loaded).not.toHaveProperty("jiraTitle");
		const before = await savedMarkdown();
		for (const invalid of [
			{ jiraKey: SNAPSHOT.jiraKey },
			{ jiraTitle: SNAPSHOT.jiraTitle },
			{ jiraKey: null },
			{ jiraKey: null, jiraTitle: SNAPSHOT.jiraTitle },
			{ jiraKey: "", jiraTitle: " " },
			{ jiraKey: "demo-17", jiraTitle: SNAPSHOT.jiraTitle },
			{ jiraKey: "4DEMO-17", jiraTitle: SNAPSHOT.jiraTitle },
			{ jiraKey: "DEMO-0", jiraTitle: SNAPSHOT.jiraTitle },
			{ jiraKey: [], jiraTitle: SNAPSHOT.jiraTitle },
			{ jiraKey: SNAPSHOT.jiraKey, jiraTitle: false },
			{ jiraKey: SNAPSHOT.jiraKey, jiraTitle: " Multi\nline " },
		]) {
			const response = await request({ title: "Must not be written", ...invalid });
			expect(response.status).toBe(400);
			expect(await savedMarkdown()).toBe(before);
		}
	});

	it("sets and replaces via PUT, survives unrelated CLI edit, then clears and reopens", async () => {
		await fixture();
		const set = await request(SNAPSHOT);
		expect(set.status).toBe(200);
		expect(await set.json()).toMatchObject(SNAPSHOT);
		expect(parseMarkdown(await savedMarkdown()).frontmatter).toMatchObject({
			jira_key: SNAPSHOT.jiraKey,
			jira_title: SNAPSHOT.jiraTitle,
		});

		const replacement = { jiraKey: "DEMO2-80", jiraTitle: "Jira: New title" };
		expect((await request(replacement)).status).toBe(200);
		expect((await cli("--title", "Changed local title")).exitCode).toBe(0);
		expect(await (await request()).json()).toMatchObject({ ...replacement, title: "Changed local title" });

		expect((await request(EMPTY_SNAPSHOT)).status).toBe(200);
		const reloaded = await (await request()).json();
		expect(reloaded).not.toHaveProperty("jiraKey");
		expect(reloaded).not.toHaveProperty("jiraTitle");
		const { frontmatter, content } = parseMarkdown(await savedMarkdown());
		expect(frontmatter).not.toHaveProperty("jira_key");
		expect(frontmatter).not.toHaveProperty("jira_title");
		expect(frontmatter).toMatchObject({
			title: "Changed local title",
			assignee: ["@demo"],
			labels: ["demo"],
			references: ["https://jira.example.test/browse/DEMO-99"],
			custom: { sample: true },
		});
		expect(content).toBe(DESCRIPTION);
	});

	it("preserves incomplete legacy YAML on normal edit and enforces the CLI flag contract", async () => {
		await fixture("jira_key: {old: value}\n");
		expect((await cli("--title", "Legacy edit")).exitCode).toBe(0);
		const before = await savedMarkdown();
		expect(before).toContain("jira_key: {old: value}");
		expect(parseMarkdown(before).frontmatter).not.toHaveProperty("jira_title");

		expect((await cli("--jira-key", "DEMO-17", "--title", "Rejected")).exitCode).toBe(1);
		expect((await cli("--jira-key", "DEMO-17", "--jira-title", "Conflicting", "--clear-jira")).exitCode).toBe(1);
		expect(await savedMarkdown()).toBe(before);
		expect((await cli("--clear-jira")).exitCode).toBe(0);
		expect(parseMarkdown(await savedMarkdown()).frontmatter).not.toHaveProperty("jira_key");

		expect((await cli("--jira-key", SNAPSHOT.jiraKey, "--jira-title", SNAPSHOT.jiraTitle)).exitCode).toBe(0);
		expect(await (await request()).json()).toMatchObject({ ...SNAPSHOT, title: "Legacy edit" });
		expect((await cli("--clear-jira")).exitCode).toBe(0);
		const { frontmatter } = parseMarkdown(await savedMarkdown());
		expect(frontmatter).not.toHaveProperty("jira_key");
		expect(frontmatter).not.toHaveProperty("jira_title");
	});
});
