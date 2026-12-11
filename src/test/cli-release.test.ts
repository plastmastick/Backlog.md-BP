import { afterEach, beforeEach, expect, it } from "bun:test";
import { mkdir, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { $ } from "bun";
import { Core } from "../index.ts";
import type { Release, ReleaseDetail } from "../types/release.ts";
import { getTestCliPath } from "./test-cli.ts";
import { createUniqueTestDir, initializeTestProject, safeCleanup } from "./test-utils.ts";

const cliPath = getTestCliPath();
let dir: string;

beforeEach(async () => {
	dir = createUniqueTestDir("cli-release");
	await mkdir(dir, { recursive: true });
	await initializeTestProject(new Core(dir), "Release command fixture");
});

afterEach(async () => await safeCleanup(dir));

it("creates a release, generates text with saved data, and refuses edits to completed membership", async () => {
	const cli = (...args: string[]) => $`bun ${cliPath} ${args}`.cwd(dir).quiet().nothrow();
	await cli("task", "create", "Local name", "--description", "Unrelated task description", "--plain");
	await cli("task", "create", "Second task", "--plain");
	const jira = await cli("task", "edit", "TASK-1", "--jira-key", "DEMO-17", "--jira-title", "Jira name");
	expect(jira.exitCode).toBe(0);
	const file = join(dir, "release.json");
	await writeFile(
		file,
		JSON.stringify({
			project: "demo-service",
			deploymentUrl: "https://example.test/OPS-4",
			description: "Demo scope",
			plannedDate: "2026-01-15",
			frontend: [{ name: "demo-web", tag: "1.4", rollback: "1.3" }],
			backend: [],
			taskIds: ["TASK-1"],
		}),
	);
	const created = await cli("release", "create", file);
	expect(created.exitCode).toBe(0);
	const { id } = created.json() as Release;
	const log = await cli("release", "generate", id, "log");
	expect(log.exitCode).toBe(0);
	expect(log.text()).toContain("DEMO-17 Jira name");
	expect(log.text()).not.toContain("Local name");
	const checks = await cli("release", "generate", id, "checks");
	expect(checks.exitCode).toBe(1);
	expect(checks.stderr.toString()).toContain("Дополни описания задач: TASK-1");
	expect((await cli("release", "complete", id, "2026-01-16")).exitCode).toBe(0);
	expect((await cli("release", "add-tasks", id, "TASK-2")).exitCode).toBe(1);
	const view = (await cli("release", "view", id)).json() as ReleaseDetail;
	expect(view.tasks.map((task) => task.id)).toEqual(["TASK-1"]);
	expect(view.log).toContain("DEMO-17 Jira name");
	const releases = (await cli("release", "list")).json() as Release[];
	expect(releases).toMatchObject([{ id, status: "completed", completedDate: "2026-01-16" }]);
});
