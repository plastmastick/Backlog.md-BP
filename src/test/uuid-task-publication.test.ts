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

async function card(root: string, title: string): Promise<string> {
	const uuid = `TASK-${randomUUID()}`;
	await mkdir(join(root, queue), { recursive: true });
	await writeFile(join(root, queue, `${uuid}.md`), markdown(uuid, title));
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
		expect(await publisher.status()).toMatchObject({ pendingCount: 1, recovery: "none" });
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

	it("preserves queued data on policy rejection and allows a new attempt", async () => {
		const uuid = await card(first, "Rejected once");
		const policy = join(remote, "hooks", "pre-receive");
		await hook(policy, "exit 1");
		const publisher = new UuidTaskPublisher(first);
		await expect(publisher.publish()).rejects.toMatchObject({ code: "uuid_push_rejected" });
		expect(await publisher.status()).toMatchObject({ recovery: "none", pendingCount: 1 });
		expect(await readFile(join(first, queue, `${uuid}.md`), "utf8")).toBe(markdown(uuid, "Rejected once"));
		await hook(policy, "exit 0");
		expect(await publisher.publish()).toMatchObject({ localApplied: true, pendingCount: 0 });
	}, 30_000);

	it("does not replace a candidate while an earlier push might still complete", async () => {
		const uuid = await card(first, "Unknown push");
		const prePush = join(first, ".git", "hooks", "pre-push");
		await hook(prePush, "exit 1");
		const publisher = new UuidTaskPublisher(first);
		const old = git(remote, "rev-parse", "main").trim();
		await expect(publisher.publish()).rejects.toMatchObject({ code: "uuid_push_unknown" });
		const checked = await publisher.recover();
		expect(checked).toMatchObject({ recovery: "unknown", pendingCount: 1 });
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
		expect(result).toMatchObject({ recovery: "none", localApplied: true, published: [{ uuid, id: "TASK-2" }] });
		expect(git(remote, "rev-parse", "main").trim()).toBe(sha);
		expect(git(remote, "rev-list", "--count", "main").trim()).toBe("2");
	}, 30_000);

	it("recognizes the saved commit after the transport finished outside the server request", async () => {
		const uuid = await card(first, "Delayed push");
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
			published: [{ uuid, id: "TASK-2" }],
		});
		expect(git(remote, "rev-list", "--count", "main").trim()).toBe("2");
	}, 30_000);

	it("recovers after a confirmed push without resending and retains a changed UUID file", async () => {
		const uuid = await card(first, "Recovery");
		await hook(
			join(first, ".git", "hooks", "pre-push"),
			[`printf '\\nLocal edit during push.\\n' >> ${queue}/${uuid}.md`, "touch .git/MERGE_HEAD"].join("\n"),
		);
		const publisher = new UuidTaskPublisher(first);
		const sent = await publisher.publish();
		expect(sent).toMatchObject({ recovery: "local_apply_required", localApplied: false, pendingCount: 0 });
		const tip = git(remote, "rev-parse", "main").trim();
		await safeCleanup(join(first, ".git", "MERGE_HEAD"));
		const restarted = new UuidTaskPublisher(first);
		await expect(restarted.publish()).rejects.toMatchObject({ status: 409 });
		await expect(restarted.retry("0".repeat(40))).rejects.toMatchObject({ status: 409 });
		const result = await restarted.recover();
		expect(result).toMatchObject({
			recovery: "none",
			pendingCount: 0,
			localApplied: true,
			published: [{ uuid, id: "TASK-2" }],
		});
		const restored = `${queue}/recovery/${tip}/${uuid}.md`;
		expect(result.recoveredFiles).toEqual([{ path: restored, id: "TASK-2" }]);
		expect((await readFile(join(first, restored), "utf8")).trimEnd()).toEndWith("Local edit during push.");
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
		expect(await restarted.recover()).toMatchObject({
			localApplied: true,
			recovery: "none",
			recoveredFiles: [{ path, id: "TASK-2" }],
		});
		expect(await readdir(dirname(destination))).toEqual([`${uuid}.md`]);
		expect((await readFile(destination, "utf8")).trimEnd()).toEndWith("Keep this edit.");
		expect(git(remote, "rev-parse", "main").trim()).toBe(sha);
	}, 30_000);
});
