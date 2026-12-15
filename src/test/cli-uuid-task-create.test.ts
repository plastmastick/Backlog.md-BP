import { afterEach, beforeEach, describe, expect, it, spyOn } from "bun:test";
import * as fsPromises from "node:fs/promises";
import { link, lstat, mkdir, readdir, readFile, rename, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { $ } from "bun";
import { Core } from "../core/backlog.ts";
import { applyProjectPlan, previewProjectPlan } from "../core/board-project-report.ts";
import { installFileNoReplace } from "../core/duplicate-task-repair.ts";
import { parseMarkdown, parseTask } from "../markdown/parser.ts";
import type { BacklogConfig } from "../types/index.ts";
import { legacyTaskGeneration } from "../utils/task-generation.ts";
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

	async function projectPlanFixture() {
		await core.filesystem.saveConfig({
			...config,
			statuses: [...config.statuses, "Draft"],
			boardProjects: [
				{ key: "alpha", name: "Sample Alpha", code: "ALP" },
				{ key: "beta", name: "Sample Beta", code: "BET" },
			],
		});
		const uuid = "TASK-00000000-0000-4000-8000-0000000000ab";
		const plan = [
			{ rootId: "TASK-1", projectKey: "alpha" },
			{ rootId: uuid.toUpperCase(), projectKey: "beta" },
		];
		const cards = [
			["tasks/task-01 - Root.md", "TASK-01", "", "alpha"],
			["completed/task-1.1 - Child.md", "TASK-1.1", "parent_task_id: TASK-01\n", "alpha"],
			["archive/tasks/task-1.1.1 - Grandchild.md", "TASK-1.1.1", "parent_task_id: TASK-1.1\n", "alpha"],
			["archive/tasks/task-1.2 - Assigned.md", "TASK-1.2", "parent_task_id: TASK-01\nproject_key: alpha\n", "alpha"],
			[`task-uuid/${uuid}.md`, uuid, "", "beta"],
			["drafts/draft-1 - Untouched.md", "DRAFT-1", "", undefined],
			[`task-uuid/.create-recovery/${uuid}.md`, uuid, "", undefined],
		] as const;
		const records = [];
		for (const [file, id, fields, key] of cards) {
			const path = join(root, "backlog", file);
			const original =
				`---\nid: ${id}\ntitle: Synthetic\nstatus: ${id === "DRAFT-1" || id === "TASK-01" ? "Draft" : "Done"}\n${fields}custom: { sample: true } # untouched\n---\n\nBody with trailing whitespace.  \n\n`.replaceAll(
					"\n",
					"\r\n",
				);
			await mkdir(dirname(path), { recursive: true });
			await writeFile(path, original);
			const generation = legacyTaskGeneration(await lstat(path, { bigint: true }));
			const identity = generation ? `task_generation: '${generation}'\r\n` : "";
			const final =
				!key || fields.includes("project_key:")
					? original
					: original.replace("\r\n---\r\n", `\r\nproject_key: '${key}'\r\n${identity}---\r\n`);
			records.push({ path, original, final });
		}
		await writeFile(join(root, "plan.json"), JSON.stringify(plan));
		return { plan, records };
	}

	it("applies an approved plan to a family across three stores and a UUID, and replays without rewriting bytes", async () => {
		const { records } = await projectPlanFixture();
		const preview = await run("task", "project-report", "--plan", "plan.json");
		expect(preview.exitCode, preview.stderr.toString()).toBe(0);
		const { fingerprint, files } = JSON.parse(preview.stdout.toString());
		expect(files.map(({ id, action }: { id: string; action: string }) => [id, action])).toEqual([
			["TASK-00000000-0000-4000-8000-0000000000ab", "assign"],
			["TASK-01", "assign"],
			["TASK-1.1", "assign"],
			["TASK-1.1.1", "assign"],
			["TASK-1.2", "unchanged"],
		]);
		for (const { path, original } of records) expect(await readFile(path, "utf8")).toBe(original);
		const apply = () => run("task", "project-apply", "plan.json", "--expect", fingerprint);
		const first = await apply();
		expect(first.exitCode, first.stderr.toString()).toBe(0);
		expect(JSON.parse(first.stdout.toString())).toEqual({ updated: 4, unchanged: 1 });
		for (const { path, final } of records) expect(await readFile(path, "utf8")).toBe(final);
		const revisions = () =>
			Promise.all(
				records.map(async ({ path }) => {
					const { ino, mtimeMs } = await lstat(path, { bigint: true });
					return [ino, mtimeMs];
				}),
			);
		const beforeReplay = await revisions();
		const again = await apply();
		expect(again.exitCode, again.stderr.toString()).toBe(0);
		expect(JSON.parse(again.stdout.toString())).toEqual({ updated: 0, unchanged: 5 });
		expect(await revisions()).toEqual(beforeReplay);
		for (const { path, final } of records) expect(await readFile(path, "utf8")).toBe(final);
	});

	it("rejects stale, conflicting and ambiguous plans before writing any family member", async () => {
		const { plan, records } = await projectPlanFixture();
		const { fingerprint } = await previewProjectPlan(root, plan);
		const parent = records[0];
		if (!parent) throw new Error("Missing fixture parent.");
		const edited = `${parent.original}An unrelated later edit.\r\n`;
		await writeFile(parent.path, edited);
		const rejected = await run("task", "project-apply", "plan.json", "--expect", fingerprint);
		expect(rejected.exitCode).toBe(1);
		expect(rejected.stderr.toString()).toContain("stale");
		await expect(applyProjectPlan(root, [...plan, plan[0]], fingerprint)).rejects.toThrow("Duplicate plan root");
		await expect(applyProjectPlan(root, [{ ...plan[0], projectKey: "unknown" }], fingerprint)).rejects.toThrow(
			"Unknown board project",
		);
		await expect(applyProjectPlan(root, [{ ...plan[0], projectKey: "beta" }], fingerprint)).rejects.toThrow(
			"already assigned",
		);
		await expect(applyProjectPlan(root, [{ ...plan[0], path: "../other.md" }], fingerprint)).rejects.toThrow(
			"only rootId and projectKey",
		);
		await rename(parent.path, `${parent.path}.saved`);
		await expect(applyProjectPlan(root, plan, fingerprint)).rejects.toThrow("missing-parent");
		await rename(`${parent.path}.saved`, parent.path);
		const duplicate = join(root, "backlog", "archive", "tasks", "task-1 - Duplicate.md");
		await writeFile(duplicate, parent.original);
		await expect(applyProjectPlan(root, plan, fingerprint)).rejects.toThrow("duplicate-id");
		for (const { path, original } of records)
			expect(await readFile(path, "utf8")).toBe(path === parent.path ? edited : original);
	});

	it("rolls back already installed project keys if a later family file cannot be installed", async () => {
		const { plan, records } = await projectPlanFixture();
		const { fingerprint } = await previewProjectPlan(root, plan);
		let installed = 0;
		await expect(
			applyProjectPlan(root, plan, fingerprint, async (source, target, index) => {
				if (index === 3) throw new Error("Synthetic write refusal");
				await installFileNoReplace(source, target);
				installed++;
			}),
		).rejects.toThrow("Synthetic write refusal");
		expect(installed).toBe(3);
		for (const { path, original } of records) expect(await readFile(path, "utf8")).toBe(original);
		expect(await previewProjectPlan(root, plan)).toMatchObject({ fingerprint });
	});

	it("cleans a partial replacement after preparation fails before moving any original", async () => {
		const { plan, records } = await projectPlanFixture();
		const { fingerprint } = await previewProjectPlan(root, plan);
		let staged = 0;
		await expect(
			applyProjectPlan(
				root,
				plan,
				fingerprint,
				async () => {
					throw new Error("Installation must not start");
				},
				async (file, content) => {
					await file.writeFile(content.slice(0, 10));
					if (++staged === 2) throw new Error("Synthetic preparation failure");
				},
			),
		).rejects.toThrow("Synthetic preparation failure");
		for (const { path, original } of records) expect(await readFile(path, "utf8")).toBe(original);
		expect(await previewProjectPlan(root, plan)).toMatchObject({ fingerprint });
	});

	it.each(["install", "restore", "original inode"])(
		"keeps every original in place when hard links for %s are unsupported",
		async (phase) => {
			const { plan, records } = await projectPlanFixture();
			const before = await Promise.all(records.map(({ path }) => lstat(path, { bigint: true })));
			const { fingerprint } = await previewProjectPlan(root, plan);
			const realLink = fsPromises.link;
			const realRename = fsPromises.rename;
			const renames = spyOn(fsPromises, "rename").mockImplementation(realRename);
			const links = spyOn(fsPromises, "link").mockImplementation(async (source, target) => {
				const stats = await lstat(source, { bigint: true });
				const isOriginal = before.some(({ dev, ino }) => stats.dev === dev && stats.ino === ino);
				const restoring = String(target).endsWith("-restore");
				if (phase === "install" || (restoring && (phase === "restore" || isOriginal))) {
					throw Object.assign(new Error("Synthetic unsupported hard link"), { code: "ENOTSUP" });
				}
				await realLink(source, target);
			});
			try {
				await expect(applyProjectPlan(root, plan, fingerprint)).rejects.toThrow("No task files were moved");
				expect(links).toHaveBeenCalled();
				expect(renames).not.toHaveBeenCalled();
			} finally {
				renames.mockRestore();
				links.mockRestore();
			}
			for (const [index, { path, original }] of records.entries()) {
				const originalStat = before[index];
				if (!originalStat) throw new Error("Missing fixture file identity.");
				expect(await readFile(path, "utf8")).toBe(original);
				const retained = await lstat(path, { bigint: true });
				expect([retained.dev, retained.ino, retained.nlink]).toEqual([
					originalStat.dev,
					originalStat.ino,
					originalStat.nlink,
				]);
				expect(
					(await readdir(dirname(path))).some(
						(name) => name.startsWith(".backlog-link-probe-") || name.startsWith(".board-project-apply-"),
					),
				).toBe(false);
			}
			expect(await previewProjectPlan(root, plan)).toMatchObject({ fingerprint });
		},
	);

	it("reports a supported legacy root without blocking assignment of a neighboring numeric family", async () => {
		const { records } = await projectPlanFixture();
		const legacyPath = join(core.filesystem.tasksDir, "task-legacy-3 - Sample.md");
		const legacy = "---\nid: TASK-LEGACY-3\ntitle: Sample legacy card\nstatus: To Do\n---\n\nSynthetic body.\n";
		await writeFile(legacyPath, legacy);
		const report = await run("task", "project-report");
		expect(report.exitCode, report.stderr.toString()).toBe(0);
		expect(JSON.parse(report.stdout.toString())).toMatchObject({
			exceptions: [],
			families: expect.arrayContaining([expect.objectContaining({ rootId: "TASK-LEGACY-3" })]),
		});
		const plan = [{ rootId: "TASK-1", projectKey: "alpha" }];
		const preview = await previewProjectPlan(root, plan);
		expect(await previewProjectPlan(root, plan)).toEqual(preview);
		await applyProjectPlan(root, plan, preview.fingerprint);
		expect(await readFile(legacyPath, "utf8")).toBe(legacy);
		for (const [index, { path, original, final }] of records.entries()) {
			expect(await readFile(path, "utf8")).toBe(index < 4 ? final : original);
		}
	});

	it("refuses a contended task lock and leaves interrupted migration backups alone", async () => {
		const { plan, records } = await projectPlanFixture();
		const { fingerprint } = await previewProjectPlan(root, plan);
		const archived = records[2];
		if (!archived) throw new Error("Missing fixture archived task.");
		await core.filesystem.withTaskLock({ id: "TASK-1.1.1", filePath: archived.path }, async () => {
			await expect(applyProjectPlan(root, plan, fingerprint)).rejects.toMatchObject({ code: "ETASKLOCK" });
		});
		const outsideStore = join(root, "outside-task-stores.md");
		await link(archived.path, outsideStore);
		await expect(applyProjectPlan(root, plan, fingerprint)).rejects.toThrow("Not an unchanged local task file");
		expect(await readFile(outsideStore, "utf8")).toBe(archived.original);
		const saved = join(dirname(archived.path), ".board-project-apply-test", "task-1.1.1 - Grandchild.md");
		await mkdir(dirname(saved));
		await writeFile(saved, archived.original);
		await expect(applyProjectPlan(root, plan, fingerprint)).rejects.toThrow("unfinished-project-apply");
		expect(await readFile(saved, "utf8")).toBe(archived.original);
		for (const { path, original } of records) expect(await readFile(path, "utf8")).toBe(original);
	});

	it("dry-reports families across active, completed and archived files, queue roots and exceptions without writing", async () => {
		const catalog = [
			{ key: "alpha", name: "Sample Alpha", code: "ALP" },
			{ key: "beta", name: "Sample Beta", code: "BET" },
		];
		await core.filesystem.saveConfig({ ...config, boardProjects: catalog });
		const uuid = "TASK-00000000-0000-4000-8000-000000000001";
		const cards = {
			"tasks/task-1 - Parent.md": ["TASK-1", "project_key: alpha\n"],
			"completed/task-1.1 - Child.md": ["TASK-1.1", "parent_task_id: TASK-01\n"],
			"archive/tasks/task-1.1.1 - Grandchild.md": ["TASK-1.1.1", "parent_task_id: TASK-1.1\nproject_key: alpha\n"],
			"tasks/task-2 - Parent.md": ["TASK-2", "project_key: alpha\n"],
			"tasks/task-2.1 - Conflict.md": ["TASK-2.1", "parent_task_id: TASK-2\nproject_key: beta\n"],
			"tasks/task-3.1 - Orphan.md": ["TASK-3.1", "parent_task_id: TASK-3\n"],
			"tasks/task-04 - Duplicate.md": ["TASK-04", ""],
			"archive/tasks/task-4 - Duplicate.md": ["TASK-4", ""],
			[`task-uuid/${uuid}.md`]: [uuid, ""],
			"task-uuid/invalid.md": [uuid, ""],
		};
		const snapshot = Object.entries(cards).map(([path, [id, fields]]) => ({
			path: join(root, "backlog", path),
			text: `---\nid: ${id}\ntitle: Synthetic\nstatus: To Do\n${fields}---\n`,
		}));
		for (const { path, text } of snapshot) {
			await mkdir(dirname(path), { recursive: true });
			await writeFile(path, text);
		}
		const result = await run("task", "project-report");
		expect(result.exitCode, result.stderr.toString()).toBe(0);
		const report = JSON.parse(result.stdout.toString());
		expect(report.catalog).toBe("enabled");
		expect(report.families).toContainEqual(
			expect.objectContaining({
				rootId: "TASK-1",
				assignedKeys: ["alpha"],
				blocked: false,
				members: [
					expect.objectContaining({ location: "active" }),
					expect.objectContaining({ location: "completed", parentId: "TASK-01" }),
					expect.objectContaining({ location: "archived" }),
				],
			}),
		);
		expect(report.families).toContainEqual(
			expect.objectContaining({
				rootId: uuid,
				blocked: false,
				members: [{ id: uuid, location: "uuid-queue", path: `${QUEUE}/${uuid}.md` }],
			}),
		);
		expect(report.exceptions.map(({ reason }: { reason: string }) => reason)).toEqual(
			expect.arrayContaining([
				"invalid-card-identity-or-metadata",
				"conflicting-projects",
				"missing-parent",
				"duplicate-id",
			]),
		);
		for (const id of ["TASK-2", "TASK-3", "TASK-4"])
			expect(report.families.find(({ rootId }: { rootId: string }) => rootId === id)?.blocked).toBe(true);
		expect((await run("task", "project-report")).stdout.toString()).toBe(result.stdout.toString());
		for (const { path, text } of snapshot) expect(await readFile(path, "utf8")).toBe(text);
	});

	it("distinguishes an absent catalog from an empty one and refuses existing unreadable or ambiguous config", async () => {
		const path = core.filesystem.configFilePath;
		const original = await readFile(path, "utf8");
		expect(JSON.parse((await run("task", "project-report")).stdout.toString()).catalog).toBe("absent");
		await writeFile(path, `${original}\nboard_projects: []\n`);
		expect(JSON.parse((await run("task", "project-report")).stdout.toString()).catalog).toBe("empty");
		for (const [field, value] of [
			["key", "alpha"],
			["name", "Sample Alpha"],
			["code", "ALP"],
		]) {
			await writeFile(
				path,
				`${original}\nboard_projects:\n  - key: alpha\n    name: Sample Alpha\n    code: ALP\n    ${field}: ${value}\n`,
			);
			const invalid = await run("task", "create", "Should not be created");
			expect(invalid.exitCode).toBe(1);
			expect(invalid.stderr.toString()).toContain(`repeats field ${field}`);
		}
		await rename(path, `${path}.saved`);
		await mkdir(path);
		await expect(core.filesystem.loadConfig({ useCache: false })).rejects.toBeInstanceOf(Error);
		const unreadable = await run("task", "create", "Should also not be created");
		expect(unreadable.exitCode).toBe(1);
		expect(unreadable.stderr.toString()).toContain("config.yml");
		expect(await readdir(core.filesystem.tasksDir)).toEqual([]);
	});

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

	it("requires configured board projects on publication and inherits them without changing task identity", async () => {
		const legacy = (await core.createTaskFromInput({ title: "Legacy root" })).task;
		const catalog = [
			{ key: "alpha", name: "Sample Alpha", code: "ALP" },
			{ key: "beta", name: "Sample Beta", code: "BET" },
		];
		const configured = await run("config", "set", "board_projects", JSON.stringify(catalog));
		expect(configured.exitCode, configured.stderr.toString()).toBe(0);
		expect(JSON.parse((await run("config", "get", "board_projects")).stdout.toString())).toEqual(catalog);
		for (const flags of [[], ["--uuid"], ["--project-key", "other"], ["--parent", legacy.id]]) {
			expect((await run("task", "create", "Rejected", ...flags)).exitCode).toBe(1);
		}
		expect((await core.filesystem.listTasks()).map(({ id }) => id)).toEqual([legacy.id]);
		await expect(readdir(join(root, QUEUE))).rejects.toHaveProperty("code", "ENOENT");
		expect((await run("task", "edit", legacy.id, "--title", "Renamed root")).exitCode).toBe(0);
		expect((await run("task", "edit", legacy.id, "--project-key", "alpha")).exitCode).toBe(0);
		expect((await run("task", "edit", legacy.id, "--project-key", "beta")).exitCode).toBe(1);
		expect((await run("task", "create", "Wrong child", "--parent", legacy.id, "--project-key", "beta")).exitCode).toBe(
			1,
		);
		expect((await run("task", "create", "Child", "--parent", legacy.id)).exitCode).toBe(0);
		const child = await core.filesystem.loadTask(`${legacy.id}.1`);
		expect(child).toMatchObject({ projectKey: "alpha", parentTaskId: legacy.id });
		expect(parseMarkdown(await Bun.file(child?.filePath ?? "").text()).frontmatter.project_key).toBe("alpha");
		const listed = await run("task", "list", "--json");
		expect(JSON.parse(listed.stdout.toString()).tasks).toContainEqual(
			expect.objectContaining({ id: child?.id, parentTaskId: legacy.id, projectKey: "alpha" }),
		);

		const queued = await run("task", "create", "Queued", "--uuid", "--project-key", "beta");
		expect(queued.exitCode, queued.stderr.toString()).toBe(0);
		const [name] = await readdir(join(root, QUEUE));
		expect(parseTask(await Bun.file(join(root, QUEUE, name ?? "")).text()).projectKey).toBe("beta");

		const draft = (await core.createTaskFromInput({ title: "A draft", status: "Draft" })).task;
		const before = await Bun.file(draft.filePath ?? "").text();
		expect((await run("draft", "promote", draft.id)).exitCode).toBe(1);
		expect((await run("draft", "promote", draft.id, "--project-key", "other")).exitCode).toBe(1);
		expect(await Bun.file(draft.filePath ?? "").text()).toBe(before);
		expect((await run("draft", "promote", draft.id, "--project-key", "beta")).exitCode).toBe(0);
		expect(await Bun.file(draft.filePath ?? "").exists()).toBe(false);
		expect((await core.filesystem.listTasks()).find(({ title }) => title === draft.title)?.projectKey).toBe("beta");
		const draftForEdit = (await core.createTaskFromInput({ title: "Promote by edit", status: "Draft" })).task;
		const assignedDraft = await run("draft", "edit", draftForEdit.id, "--project-key", "alpha");
		expect(assignedDraft.exitCode, assignedDraft.stderr.toString()).toBe(0);
		expect((await run("draft", "promote", draftForEdit.id)).exitCode).toBe(0);
		expect((await core.filesystem.listTasks()).find(({ title }) => title === draftForEdit.title)?.projectKey).toBe(
			"alpha",
		);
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
