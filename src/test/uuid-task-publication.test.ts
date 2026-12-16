import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import { createHash, randomUUID } from "node:crypto";
import { chmod, mkdir, readdir, readFile, rename, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { Core } from "../core/backlog.ts";
import { UuidTaskPublisher } from "../core/uuid-task-publication.ts";
import { parseMarkdown } from "../markdown/parser.ts";
import { createTestDirOutsideRepository, safeCleanup } from "./test-utils.ts";

const queue = "backlog/task-uuid";
const config = "project_name: Test\ntask_prefix: task\nremote_operations: false\ncheck_active_branches: false\n";

function git(cwd: string, ...args: string[]): string {
	const result = Bun.spawnSync(["git", "-c", "user.name=Demo Test", "-c", "user.email=demo@example.test", ...args], {
		cwd,
		stdout: "pipe",
		stderr: "pipe",
	});
	if (result.exitCode !== 0) throw new Error(`git ${args[0]}: ${result.stderr.toString()}`);
	return result.stdout.toString();
}

function markdown(id: string, title: string): string {
	return `---\nid: ${id}\ntitle: ${title}\nstatus: In Progress\ncreated_date: 2026-12-11\ntask_author: '@demo'\ncustom: {sample: true}\n---\n\n## Description\nKeep this text.\n`;
}

async function card(root: string, title: string, projectKey?: string): Promise<string> {
	const uuid = `TASK-${randomUUID()}`;
	await mkdir(join(root, queue), { recursive: true });
	const text = markdown(uuid, title);
	await writeFile(
		join(root, queue, `${uuid}.md`),
		projectKey ? text.replace("task_author:", `project_key: ${projectKey}\ntask_author:`) : text,
	);
	return uuid;
}

async function hook(path: string, content: string): Promise<void> {
	await writeFile(path, `#!/bin/sh\n${content}\n`);
	await chmod(path, 0o755);
}

describe("UUID publication against an isolated Git remote", () => {
	let root: string;
	let remote: string;
	let first: string;
	let second: string;
	let identity: Record<string, string | undefined>;

	beforeEach(async () => {
		root = await createTestDirOutsideRepository("uuid-publication");
		remote = join(root, "remote.git");
		first = join(root, "first");
		second = join(root, "second");
		identity = Object.fromEntries(
			["GIT_AUTHOR_NAME", "GIT_AUTHOR_EMAIL", "GIT_COMMITTER_NAME", "GIT_COMMITTER_EMAIL"].map((key) => {
				const original = process.env[key];
				process.env[key] = key.endsWith("EMAIL") ? "demo@example.test" : "Demo Test";
				return [key, original];
			}),
		);
		git(root, "init", "--bare", "-b", "main", remote);
		git(root, "clone", remote, first);
		await mkdir(join(first, "backlog/tasks"), { recursive: true });
		await writeFile(join(first, ".gitignore"), `/${queue}/\n`);
		await writeFile(join(first, "backlog/config.yml"), config);
		await writeFile(join(first, "backlog/tasks/task-01 - A.md"), markdown("TASK-01", "A"));
		await writeFile(join(first, "backlog/tasks/task-1 - B.md"), markdown("TASK-1", "B"));
		await writeFile(join(first, "staged.txt"), "base\n");
		await writeFile(join(first, "unstaged.txt"), "base\n");
		git(first, "add", ".");
		git(first, "commit", "-m", "seed");
		git(first, "push", "origin", "main");
		git(root, "clone", remote, second);
	}, 20_000);

	afterEach(async () => {
		for (const [key, value] of Object.entries(identity ?? {})) {
			if (value === undefined) delete process.env[key];
			else process.env[key] = value;
		}
		await safeCleanup(root);
	});

	it("blocks legacy UUID cards before persisting a candidate, then publishes a valid project key", async () => {
		const configPath = join(first, "backlog/config.yml");
		await writeFile(configPath, `${config}board_projects: [{key: alpha, name: Sample Alpha, code: ALP}]\n`);
		const uuid = await card(first, "Legacy queued card");
		const path = join(first, queue, `${uuid}.md`);
		const original = await readFile(path, "utf8");
		const initial = git(remote, "rev-parse", "main");
		const publisher = new UuidTaskPublisher(first);
		for (const project of ["", "project_key: unknown\n"]) {
			const invalid = original.replace("task_author:", `${project}task_author:`);
			await writeFile(path, invalid);
			await expect(publisher.publish()).rejects.toMatchObject({ code: "uuid_project_invalid" });
			expect(await readFile(path, "utf8")).toBe(invalid);
			expect(git(remote, "rev-parse", "main")).toBe(initial);
			expect(git(first, "rev-parse", "HEAD")).toBe(initial);
			expect(await Bun.file(join(first, ".git", "backlog-uuid-publication.json")).exists()).toBe(false);
		}
		await writeFile(path, original.replace("task_author:", "project_key: alpha\ntask_author:"));
		expect(await publisher.publish()).toMatchObject({
			localApplied: true,
			published: [{ uuid, id: "TASK-2", projectKey: "alpha" }],
		});
		const numberedPath = "backlog/tasks/task-2 - Legacy-queued-card.md";
		const published = git(remote, "show", `main:${numberedPath}`);
		expect(parseMarkdown(published).frontmatter).toMatchObject({ id: "TASK-2", project_key: "alpha" });
		expect(parseMarkdown(await readFile(join(first, numberedPath), "utf8")).frontmatter).toMatchObject({
			id: "TASK-2",
			project_key: "alpha",
		});
		expect(await readdir(join(first, queue))).toEqual([]);
	}, 30_000);

	it("blocks a legacy card when an incoming config enables projects", async () => {
		const uuid = await card(first, "Queued before catalog");
		const path = join(first, queue, `${uuid}.md`);
		const original = await readFile(path, "utf8");
		await writeFile(
			join(second, "backlog/config.yml"),
			`${config}board_projects: [{key: alpha, name: Sample Alpha, code: ALP}]\n`,
		);
		git(second, "add", "backlog/config.yml");
		git(second, "commit", "-m", "Configure board projects");
		git(second, "push", "origin", "main");
		const tip = git(remote, "rev-parse", "main");
		await expect(new UuidTaskPublisher(first).publish()).rejects.toMatchObject({ code: "uuid_project_invalid" });
		expect(git(remote, "rev-parse", "main")).toBe(tip);
		expect(await readFile(path, "utf8")).toBe(original);
		expect(await Bun.file(join(first, ".git", "backlog-uuid-publication.json")).exists()).toBe(false);
	}, 30_000);

	it("refuses an interrupted project assignment before a new candidate, even without queued UUIDs", async () => {
		const task = join(first, "backlog/tasks/task-01 - A.md");
		const recovery = join(first, "backlog/tasks/.board-project-apply-test");
		await mkdir(recovery);
		const backup = join(recovery, "task-01 - A.md");
		const original = await readFile(task, "utf8");
		const partial = original.replace("task_author:", "project_key: alpha\ntask_author:");
		await writeFile(backup, original);
		await writeFile(task, partial);
		const tip = git(remote, "rev-parse", "main");
		const refs = git(first, "for-each-ref");
		const publisher = new UuidTaskPublisher(first);
		await expect(publisher.publish()).rejects.toMatchObject({ code: "uuid_project_apply_recovery" });
		const uuid = await card(first, "Queued during recovery");
		await expect(publisher.publish()).rejects.toMatchObject({ code: "uuid_project_apply_recovery" });
		expect(await readdir(join(first, queue))).toEqual([`${uuid}.md`]);
		expect(await readFile(task, "utf8")).toBe(partial);
		expect(await readFile(backup, "utf8")).toBe(original);
		expect(git(remote, "rev-parse", "main")).toBe(tip);
		expect(git(first, "for-each-ref")).toBe(refs);
		expect(await Bun.file(join(first, ".git", "backlog-uuid-publication.json")).exists()).toBe(false);
	}, 30_000);

	it("leaves a rejected candidate intact instead of resending during project assignment recovery", async () => {
		const uuid = await card(first, "Saved candidate");
		const path = join(first, queue, `${uuid}.md`);
		const recovery = join(first, queue, ".board-project-apply-test");
		const policy = join(remote, "hooks", "pre-receive");
		await hook(policy, "exit 1");
		const publisher = new UuidTaskPublisher(first);
		await expect(publisher.publish()).rejects.toMatchObject({ code: "uuid_push_rejected" });
		const { retryCandidate } = await publisher.status();
		if (!retryCandidate) throw new Error("Missing retained rejected candidate");
		const tip = git(remote, "rev-parse", "main");
		const original = await readFile(path, "utf8");
		await mkdir(recovery); // Even an empty recovery directory inside the ignored queue blocks resend.
		await hook(policy, "exit 0");
		await expect(publisher.retry(retryCandidate)).rejects.toMatchObject({ code: "uuid_project_apply_recovery" });
		expect((await publisher.status()).retryCandidate).toBe(retryCandidate);
		expect(await readFile(path, "utf8")).toBe(original);
		expect(git(remote, "rev-parse", "main")).toBe(tip);
	}, 30_000);

	it("refuses to resend a legacy candidate after the local catalog is enabled", async () => {
		const uuid = await card(first, "Saved before catalog");
		const path = join(first, queue, `${uuid}.md`);
		const original = await readFile(path, "utf8");
		const policy = join(remote, "hooks", "pre-receive");
		await hook(policy, "exit 1");
		const publisher = new UuidTaskPublisher(first);
		await expect(publisher.publish()).rejects.toMatchObject({ code: "uuid_push_rejected" });
		const tip = git(remote, "rev-parse", "main");
		const { retryCandidate } = await publisher.status();
		if (!retryCandidate) throw new Error("Missing retained rejected candidate");
		await writeFile(
			join(first, "backlog/config.yml"),
			`${config}board_projects: [{key: alpha, name: Sample Alpha, code: ALP}]\n`,
		);
		await hook(policy, "exit 0");
		await expect(publisher.retry(retryCandidate)).rejects.toMatchObject({ code: "uuid_project_invalid" });
		expect(git(remote, "rev-parse", "main")).toBe(tip);
		expect(await readFile(path, "utf8")).toBe(original);
		expect((await publisher.status()).retryCandidate).toBe(retryCandidate);
	}, 30_000);

	it("publishes only the snapshot after origin advances, preserving unrelated staged and unstaged data", async () => {
		await writeFile(join(second, "incoming.txt"), "incoming\n");
		git(second, "add", "incoming.txt");
		git(second, "commit", "-m", "incoming");
		git(second, "push", "origin", "main");
		const base = git(second, "rev-parse", "HEAD").trim();
		await writeFile(join(first, "staged.txt"), "staged\n");
		git(first, "add", "staged.txt");
		await writeFile(join(first, "staged.txt"), "staged plus unstaged\n");
		await writeFile(join(first, "unstaged.txt"), "unstaged\n");
		await writeFile(join(first, "untracked.txt"), "untracked\n");
		const uuid = await card(first, "Publish A");
		const late = `TASK-${randomUUID()}`;
		await writeFile(join(first, ".git", "late.md"), markdown(late, "Late"));
		await hook(join(first, ".git", "hooks", "pre-push"), `cp .git/late.md ${queue}/${late}.md`);
		const changes = git(first, "status", "--porcelain");
		const publisher = new UuidTaskPublisher(first);
		const result = await publisher.publish();
		expect(result).toMatchObject({ localApplied: true, pendingCount: 1, published: [{ uuid, id: "TASK-2" }] });
		expect(git(first, "status", "--porcelain")).toBe(changes);
		expect(git(first, "rev-parse", "HEAD^").trim()).toBe(base);
		expect(git(first, "show", "--format=", "--name-status", "HEAD").trim()).toBe(
			"A\tbacklog/tasks/task-2 - Publish-A.md",
		);
		expect(git(first, "show", ":staged.txt")).toBe("staged\n");
		expect((await readFile(join(first, "staged.txt"), "utf8")).trim()).toBe("staged plus unstaged");
		expect((await readFile(join(first, "incoming.txt"), "utf8")).trim()).toBe("incoming");
		expect(
			parseMarkdown(await readFile(join(first, "backlog/tasks/task-2 - Publish-A.md"), "utf8")).frontmatter,
		).toMatchObject({
			id: "TASK-2",
			title: "Publish A",
			status: "In Progress",
			task_author: "@demo",
			custom: { sample: true },
		});
		expect(await readdir(join(first, queue))).toEqual([`${late}.md`]);
	}, 30_000);

	it("publishes a canonical move, a UUID, and raw additions and deletions in one commit", async () => {
		const movedFrom = "backlog/tasks/task-01 - A.md";
		const movedTo = "backlog/tasks/task-001 - Renamed.md";
		const removed = "backlog/obsolete.txt";
		const added = "backlog/attachment.bin";
		await writeFile(join(first, removed), "obsolete\n");
		git(first, "add", "--", removed);
		git(first, "commit", "-m", "Seed removable file");
		git(first, "push", "origin", "main");
		const base = git(first, "rev-parse", "HEAD").trim();
		const publisher = new UuidTaskPublisher(first);
		await writeFile(join(first, movedFrom), markdown("TASK-01", "Edited once"));
		await writeFile(join(first, movedFrom), markdown("TASK-01", "Edited twice"));
		expect((await publisher.status()).pendingCount).toBe(1);
		await rename(join(first, movedFrom), join(first, movedTo));
		await safeCleanup(join(first, removed));
		const bytes = Buffer.from([0, 0xff, 0x80, 13, 10, 0]);
		await writeFile(join(first, added), bytes);
		git(first, "add", "--", added);
		const oid = git(first, "rev-parse", `:${added}`).trim();
		await card(first, "Combined batch");
		await mkdir(join(first, queue, "recovery"));
		await writeFile(join(first, queue, "recovery", "saved.md"), "not part of either inventory\n");
		await writeFile(join(first, "staged.txt"), "outside stage\n");
		git(first, "add", "--", "staged.txt");
		await writeFile(join(first, "staged.txt"), "outside work\n");
		await writeFile(join(first, "unstaged.txt"), "outside unstaged\n");
		const outside = git(first, "status", "--porcelain", "--", "staged.txt", "unstaged.txt");
		expect(await publisher.status()).toMatchObject({ pendingCount: 4, recovery: "none" });
		expect(await publisher.publish()).toMatchObject({ pendingCount: 0, localApplied: true, changedFileCount: 4 });
		expect(git(remote, "rev-parse", "main^").trim()).toBe(base);
		expect(git(remote, "diff", "--name-only", "--no-renames", base, "main").trim().split(/\r?\n/)).toEqual([
			added,
			removed,
			movedTo,
			movedFrom,
			"backlog/tasks/task-2 - Combined-batch.md",
		]);
		expect(git(remote, "rev-parse", `main:${added}`).trim()).toBe(oid);
		expect(git(remote, "show", `main:${movedTo}`)).toContain("Edited twice");
		expect(git(first, "status", "--porcelain", "--", "staged.txt", "unstaged.txt")).toBe(outside);
		expect(git(first, "show", ":staged.txt")).toBe("outside stage\n");
		expect(await readFile(join(first, "staged.txt"), "utf8")).toBe("outside work\n");
		expect(await readFile(join(first, "unstaged.txt"), "utf8")).toBe("outside unstaged\n");
		expect(await readFile(join(first, added))).toEqual(bytes);
	}, 30_000);

	it("reports the real inventory on another branch and blocks an index-only version even when work returns to HEAD", async () => {
		const path = "backlog/tasks/task-01 - A.md";
		const duplicate = "backlog/tasks/task-1 - B.md";
		const old = git(remote, "rev-parse", "main");
		git(first, "switch", "-c", "review");
		await writeFile(join(first, path), markdown("TASK-01", "Staged"));
		git(first, "add", "--", path);
		await writeFile(join(first, path), markdown("TASK-01", "A"));
		await writeFile(join(first, duplicate), markdown("TASK-1", "Another existing edit"));
		const publisher = new UuidTaskPublisher(first);
		expect(await publisher.status()).toMatchObject({
			pendingCount: 2,
			publicationBlockedReason: expect.stringContaining("main"),
		});
		await expect(publisher.publish()).rejects.toMatchObject({ code: "uuid_checkout_conflict" });
		git(first, "switch", "main");
		expect(await publisher.status()).toMatchObject({
			pendingCount: 2,
			publicationBlockedReason: expect.stringContaining(path),
		});
		await expect(publisher.publish()).rejects.toMatchObject({
			code: "uuid_checkout_conflict",
			message: expect.stringContaining(path),
		});
		expect(git(remote, "rev-parse", "main")).toBe(old);
		expect(git(first, "show", `:${path}`)).toContain("title: Staged");
		expect(await readFile(join(first, path), "utf8")).toBe(markdown("TASK-01", "A"));
	}, 30_000);

	it("publishes a staged case-only move as one task", async () => {
		const from = "backlog/tasks/task-01 - A.md";
		const to = "backlog/tasks/task-01 - a.md";
		git(first, "mv", "--", from, to);
		const publisher = new UuidTaskPublisher(first);
		expect(await publisher.status()).toMatchObject({ pendingCount: 1 });
		expect(await publisher.publish()).toMatchObject({ pendingCount: 0, localApplied: true, changedFileCount: 2 });
		const paths = git(remote, "ls-tree", "-r", "--name-only", "main", "backlog/tasks");
		expect(paths).toContain(to);
		expect(paths).not.toContain(from);
	}, 30_000);

	it("rejects newly introduced duplicate IDs and prevents an incoming task ID overlap at another path", async () => {
		const path = "backlog/tasks/task-12 - New.md";
		const publisher = new UuidTaskPublisher(first);
		const old = git(remote, "rev-parse", "main");
		await writeFile(join(first, path), markdown("TASK-001", "Clashes with an old ID"));
		await expect(publisher.publish()).rejects.toMatchObject({
			code: "uuid_checkout_conflict",
			message: expect.stringContaining("duplicate task ID"),
		});
		expect(git(remote, "rev-parse", "main")).toBe(old);
		await writeFile(join(first, path), markdown("TASK-12", "Staged local card"));
		git(first, "add", "--", path);
		const incoming = "backlog/tasks/task-27 - Different.md";
		await writeFile(join(second, incoming), markdown("TASK-012", "Upstream claims our local number"));
		git(second, "add", "--", incoming);
		git(second, "commit", "-m", "Incoming card");
		git(second, "push", "origin", "main");
		const tip = git(remote, "rev-parse", "main");
		await expect(publisher.publish()).rejects.toMatchObject({
			code: "uuid_checkout_conflict",
			message: expect.stringContaining("TASK-12"),
		});
		expect(git(remote, "rev-parse", "main")).toBe(tip);
		expect(git(first, "rev-parse", "HEAD")).toBe(old);
		expect(git(first, "show", `:${path}`)).toContain("Staged local card");
	}, 30_000);

	it.each(["completed", "archive/tasks"])(
		"reserves IDs in fetched backlog/%s files",
		async (folder) => {
			await mkdir(join(second, "backlog", folder), { recursive: true });
			// These files deliberately claim different numbers in their name and frontmatter.
			await writeFile(join(second, "backlog", folder, "task-7-old.md"), markdown("TASK-4", "Off board"));
			await writeFile(join(second, "backlog", folder, "task-5 - Moved.md"), markdown("TASK-6", "Moved"));
			await writeFile(join(second, "backlog/config.yml"), `${config}zero_padded_ids: 3\n`);
			git(second, "add", "backlog");
			git(second, "commit", "-m", "Off-board tasks");
			git(second, "push", "origin", "main");

			const uuid = await card(first, "Queued");
			const result = await new UuidTaskPublisher(first).publish();
			expect(result).toMatchObject({ localApplied: true, published: [{ uuid, id: "TASK-008" }] });
			expect(await new Core(first).generateNextId()).toBe("TASK-009");
		},
		30_000,
	);

	it("shares the numeric allocator's worktree evidence and holds its lock through push", async () => {
		const sibling = join(root, "sibling");
		git(first, "worktree", "add", "-b", "sibling", sibling);
		await writeFile(join(sibling, "backlog/tasks/task-13-uncommitted.md"), markdown("TASK-2", "Sibling"));
		const next = await new Core(first).generateNextId();
		expect(next).toBe("TASK-14");
		await hook(join(first, ".git", "hooks", "pre-push"), "test -d .git/backlog.md/locks/create");

		const uuid = await card(first, "Queued");
		const result = await new UuidTaskPublisher(first).publish();
		expect(result).toMatchObject({ localApplied: true, published: [{ uuid, id: next }] });
		expect(git(first, "status", "--porcelain")).toBe("");
		expect(await new Core(first).generateNextId()).toBe("TASK-15");
	}, 30_000);

	it("fails closed before sending when cross-branch allocation is enabled", async () => {
		await writeFile(
			join(first, "backlog/config.yml"),
			config.replace("check_active_branches: false", "check_active_branches: true"),
		);
		const uuid = await card(first, "Still queued");
		const old = git(remote, "rev-parse", "main");
		const publisher = new UuidTaskPublisher(first);
		await expect(publisher.publish()).rejects.toMatchObject({ code: "uuid_checkout_conflict" });
		expect(await publisher.status()).toMatchObject({ pendingCount: 2, recovery: "none" });
		expect(git(remote, "rev-parse", "main")).toBe(old);
		expect(await readdir(join(first, queue))).toEqual([`${uuid}.md`]);
	}, 30_000);

	it("resolves a simultaneous same-number publication with different filenames", async () => {
		const one = await card(first, "Alpha");
		const two = await card(second, "Beta");
		const barrier = root.replaceAll("\\", "/");
		for (const [checkout, index, other] of [
			[first, 1, 2],
			[second, 2, 1],
		] as const) {
			await hook(
				join(checkout, ".git", "hooks", "pre-push"),
				[
					`barrier='${barrier}'`,
					`if [ ! -f "$barrier/ready-${index}" ]; then`,
					`  cat > "$barrier/refs-${index}"`,
					`  touch "$barrier/ready-${index}"`,
					"  for i in $(seq 1 800); do",
					`    [ -f "$barrier/ready-${other}" ] && exit 0`,
					"    sleep 0.02",
					"  done",
					"  exit 1",
					"fi",
					`touch "$barrier/retry-${index}"`,
				].join("\n"),
			);
		}
		const results = await Promise.all([
			new UuidTaskPublisher(first).publish(),
			new UuidTaskPublisher(second).publish(),
		]);
		expect(results.every((result) => result.localApplied && result.pendingCount === 0)).toBe(true);
		expect(results.flatMap((result) => result.published.map(({ uuid }) => uuid)).sort()).toEqual([one, two].sort());
		expect(results.flatMap((result) => result.published.map(({ id }) => id)).sort()).toEqual(["TASK-2", "TASK-3"]);
		const paths = git(remote, "ls-tree", "-r", "--name-only", "main", "backlog/tasks");
		expect(paths.match(/task-[23] - (?:Alpha|Beta)\.md/g)).toHaveLength(2);
		expect((await readdir(root)).filter((name) => name.startsWith("retry-") || name.startsWith("ready-"))).toHaveLength(
			3,
		);
		expect(git(remote, "rev-list", "--count", "main").trim()).toBe("3");
	}, 45_000);

	it("reuses the original raw snapshot when a concurrent fast-forward requires rebuilding the candidate", async () => {
		const selected = "backlog/selected.txt";
		const late = "backlog/late.txt";
		await writeFile(join(first, selected), "selected before push\n");
		await writeFile(join(second, "incoming.txt"), "an unrelated advance\n");
		git(second, "add", "--", "incoming.txt");
		git(second, "commit", "-m", "Incoming advance");
		const advance = git(second, "rev-parse", "HEAD").trim();
		const checkout = second.replaceAll("\\", "/");
		await hook(
			join(first, ".git", "hooks", "pre-push"),
			[
				"if [ ! -f .git/advanced ]; then",
				`  git -C '${checkout}' push origin main || exit 1`,
				"  touch .git/advanced",
				`  printf '%s\\n' 'changed during push' > '${selected}'`,
				`  printf '%s\\n' 'new during push' > '${late}'`,
				"fi",
			].join("\n"),
		);
		const result = await new UuidTaskPublisher(first).publish();
		expect(result).toMatchObject({ recovery: "local_apply_required", changedFileCount: 1, pendingCount: 2 });
		expect(git(remote, "rev-parse", "main^").trim()).toBe(advance);
		expect(git(remote, "show", `main:${selected}`)).toBe("selected before push\n");
		expect(git(remote, "ls-tree", "-r", "--name-only", "main", "--", late)).toBe("");
		expect(await readFile(join(first, selected), "utf8")).toBe("changed during push\n");
	}, 45_000);

	it("preserves queued data on policy rejection and allows a new attempt", async () => {
		const uuid = await card(first, "Rejected once");
		const path = "backlog/publish.txt";
		await writeFile(join(first, path), "first attempt\n");
		const base = git(first, "rev-parse", "HEAD");
		const index = git(first, "ls-files", "--stage");
		const policy = join(remote, "hooks", "pre-receive");
		await hook(policy, "exit 1");
		const publisher = new UuidTaskPublisher(first);
		await expect(publisher.publish()).rejects.toMatchObject({ code: "uuid_push_rejected" });
		const saved = await new UuidTaskPublisher(first).status();
		expect(saved).toMatchObject({ recovery: "none", pendingCount: 2 });
		const rejected = saved.retryCandidate;
		if (!rejected) throw new Error("Missing retained rejected candidate");
		expect(git(first, "rev-parse", "--verify", `refs/backlog/uuid-publication/${rejected}`).trim()).toBe(rejected);
		expect(git(first, "show", `${rejected}:${path}`)).toBe("first attempt\n");
		expect(git(first, "rev-parse", "HEAD")).toBe(base);
		expect(git(first, "ls-files", "--stage")).toBe(index);
		expect(await readFile(join(first, queue, `${uuid}.md`), "utf8")).toBe(markdown(uuid, "Rejected once"));
		await writeFile(join(first, path), "recalculated\n");
		await hook(policy, "exit 0");
		expect(await publisher.publish()).toMatchObject({ localApplied: true, pendingCount: 0, changedFileCount: 1 });
		expect(git(remote, "show", `main:${path}`)).toBe("recalculated\n");
		expect(git(first, "for-each-ref", "refs/backlog/uuid-publication/")).toBe("");
	}, 30_000);

	it("after restart retries exactly the saved raw snapshot and counts only later changes", async () => {
		const path = "backlog/config.yml";
		const sent = `${config}# sent snapshot\n`;
		const late = `${config}# later change\n`;
		await writeFile(join(first, path), sent);
		const prePush = join(first, ".git", "hooks", "pre-push");
		await hook(prePush, "exit 1");
		const publisher = new UuidTaskPublisher(first);
		await expect(publisher.publish()).rejects.toMatchObject({ code: "uuid_push_unknown" });
		const restarted = new UuidTaskPublisher(first);
		const { retryCandidate: sha } = await restarted.recover();
		if (!sha) throw new Error("Missing saved raw candidate");
		expect(git(remote, "rev-parse", "main").trim()).not.toBe(sha);
		await hook(prePush, "touch .git/MERGE_HEAD");
		expect(await restarted.retry(sha)).toMatchObject({
			pendingCount: 0,
			localApplied: false,
			recovery: "local_apply_required",
			changedFileCount: 1,
		});
		expect(git(remote, "rev-parse", "main").trim()).toBe(sha);
		expect(git(remote, "show", `main:${path}`)).toBe(sent);
		await safeCleanup(join(first, ".git", "MERGE_HEAD"));
		await hook(prePush, "exit 1");
		const confirmed = new UuidTaskPublisher(first);
		// The worktree can match the sent snapshot while the index alone contains a later edit.
		await writeFile(join(first, path), late);
		git(first, "add", "--", path);
		await writeFile(join(first, path), sent);
		expect(await confirmed.status()).toMatchObject({ pendingCount: 1, recovery: "local_apply_required" });
		expect(await confirmed.recover()).toMatchObject({ pendingCount: 1, localApplied: false });
		expect(git(first, "show", `:${path}`)).toBe(late);
		await expect(confirmed.publish()).rejects.toMatchObject({ code: "uuid_checkout_conflict" });
		// Then test the inverse: the index is safe and the working file alone is later.
		git(first, "add", "--", path);
		await writeFile(join(first, path), late);
		expect(await confirmed.recover()).toMatchObject({ pendingCount: 1, localApplied: false });
		expect(await readFile(join(first, path), "utf8")).toBe(late);
		await writeFile(join(first, path), sent);
		expect(await confirmed.recover()).toMatchObject({ pendingCount: 0, localApplied: true, recovery: "none" });
		expect(git(first, "rev-parse", "HEAD").trim()).toBe(sha);
		expect(git(remote, "rev-parse", "main").trim()).toBe(sha);
	}, 45_000);

	it("resumes after the local ref update fails and accepts Git-normalized restoration of a sent file", async () => {
		const path = "backlog/config.yml";
		const sent = `${config}# sent snapshot\n`;
		const from = git(first, "rev-parse", "HEAD");
		git(first, "config", "core.autocrlf", "true");
		await writeFile(join(first, path), sent);
		await card(first, "Generated alongside config");
		const refHook = join(first, ".git", "hooks", "reference-transaction");
		await hook(refHook, `if [ "$1" = prepared ] && grep -q ' refs/heads/main$'; then exit 1; fi`);
		const published = await new UuidTaskPublisher(first).publish();
		expect(published).toMatchObject({
			recovery: "local_apply_required",
			localApplied: false,
			changedFileCount: 1,
			pendingCount: 0,
		});
		expect(git(first, "rev-parse", "HEAD")).toBe(from);
		expect(git(remote, "show", `main:${path}`)).toBe(sent);
		expect(git(first, "show", `:${path}`)).toBe(sent);
		const normalized = sent.replaceAll("\n", "\r\n");
		await writeFile(join(first, path), normalized);
		await hook(refHook, "exit 0");
		const restarted = new UuidTaskPublisher(first);
		const result = await restarted.recover();
		expect(result).toMatchObject({ localApplied: true, pendingCount: 0, recovery: "none" });
		expect((await restarted.status()).pendingCount).toBe(0);
		expect(git(first, "rev-parse", "HEAD")).toBe(git(remote, "rev-parse", "main"));
		expect(await readFile(join(first, path), "utf8")).toBe(normalized);
	}, 45_000);

	it("does not replace a candidate while an earlier push might still complete", async () => {
		const uuid = await card(first, "Unknown push", "sample");
		const prePush = join(first, ".git", "hooks", "pre-push");
		await hook(prePush, "exit 1");
		const publisher = new UuidTaskPublisher(first);
		const old = git(remote, "rev-parse", "main").trim();
		await expect(publisher.publish()).rejects.toMatchObject({ code: "uuid_push_unknown" });
		const checked = await publisher.recover();
		expect(checked).toMatchObject({ recovery: "unknown", pendingCount: 1, published: [] });
		const sha = checked.retryCandidate;
		if (!sha) throw new Error("Missing saved candidate");
		await expect(publisher.retry(old)).rejects.toMatchObject({ status: 409 });
		await expect(publisher.publish()).rejects.toMatchObject({ status: 409 });
		expect(git(remote, "rev-parse", "main").trim()).toBe(old);
		await hook(prePush, "exit 0");
		const sibling = join(root, "sibling");
		git(first, "worktree", "add", "-b", "sibling", sibling);
		const reservation = join(sibling, "backlog/tasks/task-02 - Taken.md");
		await writeFile(reservation, markdown("TASK-02", "Taken"));
		await expect(publisher.retry(sha)).rejects.toMatchObject({ code: "uuid_checkout_conflict" });
		expect((await publisher.status()).retryCandidate).toBe(sha);
		expect(git(remote, "rev-parse", "main").trim()).toBe(old);
		await safeCleanup(reservation);
		const result = await publisher.retry(sha);
		expect(result).toMatchObject({
			recovery: "none",
			localApplied: true,
			published: [{ uuid, id: "TASK-2", projectKey: "sample" }],
		});
		expect(git(remote, "rev-parse", "main").trim()).toBe(sha);
		expect(git(remote, "rev-list", "--count", "main").trim()).toBe("2");
	}, 30_000);

	it("recognizes the saved commit after the transport finished outside the server request", async () => {
		const uuid = await card(first, "Delayed push");
		const path = "backlog/confirmed-after-restart.txt";
		await writeFile(join(first, path), "accepted elsewhere\n");
		const prePush = join(first, ".git", "hooks", "pre-push");
		await hook(prePush, "exit 1");
		const publisher = new UuidTaskPublisher(first);
		await expect(publisher.publish()).rejects.toMatchObject({ code: "uuid_push_unknown" });
		const sha = (await publisher.recover()).retryCandidate;
		if (!sha) throw new Error("Missing saved candidate");
		await hook(prePush, "exit 0");
		git(first, "push", "origin", `${sha}:refs/heads/main`);
		await hook(prePush, "exit 1");
		expect(await new UuidTaskPublisher(first).recover()).toMatchObject({
			recovery: "none",
			localApplied: true,
			changedFileCount: 1,
			published: [{ uuid, id: "TASK-2" }],
		});
		expect(git(remote, "show", `main:${path}`)).toBe("accepted elsewhere\n");
		expect(git(remote, "rev-list", "--count", "main").trim()).toBe("2");
	}, 30_000);

	it("recovers after a confirmed push without resending and retains a changed UUID file", async () => {
		const uuid = await card(first, "Recovery", "sample");
		await hook(
			join(first, ".git", "hooks", "pre-push"),
			[`printf '\\nLocal edit during push.\\n' >> ${queue}/${uuid}.md`, "touch .git/MERGE_HEAD"].join("\n"),
		);
		const publisher = new UuidTaskPublisher(first);
		const sent = await publisher.publish();
		const published = [{ uuid, id: "TASK-2", projectKey: "sample" }];
		expect(sent).toMatchObject({ recovery: "local_apply_required", localApplied: false, pendingCount: 0, published });
		const tip = git(remote, "rev-parse", "main").trim();
		const queued = join(first, queue, `${uuid}.md`);
		await writeFile(queued, (await readFile(queued, "utf8")).replace("project_key: sample", "project_key: edited"));
		const restarted = new UuidTaskPublisher(first);
		expect(await restarted.recover()).toMatchObject({
			recovery: "local_apply_required",
			localApplied: false,
			published,
		});
		await safeCleanup(join(first, ".git", "MERGE_HEAD"));
		await expect(restarted.publish()).rejects.toMatchObject({ status: 409 });
		await expect(restarted.retry("0".repeat(40))).rejects.toMatchObject({ status: 409 });
		const result = await restarted.recover();
		expect(result).toMatchObject({
			recovery: "none",
			pendingCount: 0,
			localApplied: true,
			published,
		});
		const restored = `${queue}/recovery/${tip}/${uuid}.md`;
		expect(result.recoveredFiles).toEqual([{ path: restored, id: "TASK-2" }]);
		const restoredText = await readFile(join(first, restored), "utf8");
		expect(restoredText.trimEnd()).toEndWith("Local edit during push.");
		expect(parseMarkdown(restoredText).frontmatter.project_key).toBe("edited");
		expect(git(remote, "rev-parse", "main").trim()).toBe(tip);
	}, 30_000);

	it("recognizes a recovery move completed before the journal was closed", async () => {
		const uuid = await card(first, "Moved before restart");
		const active = join(first, ".git", "MERGE_HEAD");
		const file = join(first, queue, `${uuid}.md`);
		await hook(
			join(first, ".git", "hooks", "pre-push"),
			[`printf '\\nKeep this edit.\\n' >> ${queue}/${uuid}.md`, "touch .git/MERGE_HEAD"].join("\n"),
		);
		const publisher = new UuidTaskPublisher(first);
		expect(await publisher.publish()).toMatchObject({ recovery: "local_apply_required", pendingCount: 0 });
		const sha = git(remote, "rev-parse", "main").trim();
		await safeCleanup(active);
		git(first, "merge", "--ff-only", sha);
		const path = `${queue}/recovery/${sha}/${uuid}.md`;
		const journalPath = join(first, ".git", "backlog-uuid-publication.json");
		const journal = JSON.parse(await readFile(journalPath, "utf8"));
		delete journal.candidate.rejected; // Old UUID-only journals predate raw-file publication.
		journal.candidate.cards[0].move = {
			path,
			hash: createHash("sha256")
				.update(await readFile(file))
				.digest("hex"),
		};
		await writeFile(journalPath, JSON.stringify(journal));
		const destination = join(first, path);
		await mkdir(dirname(destination), { recursive: true });
		await rename(file, destination);
		const restarted = new UuidTaskPublisher(first);
		const result = await restarted.recover();
		expect(result).toMatchObject({
			localApplied: true,
			recovery: "none",
			recoveredFiles: [{ path, id: "TASK-2" }],
		});
		expect(result.published).toStrictEqual([{ uuid, id: "TASK-2" }]);
		expect(await readdir(dirname(destination))).toEqual([`${uuid}.md`]);
		expect((await readFile(destination, "utf8")).trimEnd()).toEndWith("Keep this edit.");
		expect(git(remote, "rev-parse", "main").trim()).toBe(sha);
	}, 30_000);
});
