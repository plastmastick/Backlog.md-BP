import { afterEach, beforeEach, describe, expect, it, spyOn } from "bun:test";
import { join } from "node:path";
import { UuidPublicationError, UuidTaskPublisher } from "../core/uuid-task-publication.ts";
import { FileSystem } from "../file-system/operations.ts";
import { parseMarkdown } from "../markdown/parser.ts";
import { BacklogServer } from "../server/index.ts";
import type { BacklogConfig } from "../types/index.ts";
import { createTestDirOutsideRepository, safeCleanup } from "./test-utils.ts";

const config: BacklogConfig = {
	projectName: "UUID queue test",
	statuses: ["To Do", "In Progress", "Done"],
	labels: [],
	dateFormat: "yyyy-mm-dd",
	remoteOperations: false,
	filesystemOnly: true,
	autoCommit: false,
};

describe("UUID task routes", () => {
	let root: string;
	let filesystem: FileSystem;
	let server: BacklogServer;
	let origin: string;

	beforeEach(async () => {
		root = await createTestDirOutsideRepository("server-uuid-tasks");
		filesystem = new FileSystem(root);
		await filesystem.ensureBacklogStructure();
		await filesystem.saveConfig(config);
		server = new BacklogServer(root);
		await server.start(0, false);
		origin = `http://127.0.0.1:${server.getPort()}`;
	});

	afterEach(async () => {
		await server.stop();
		await safeCleanup(root);
	});

	function request(path: string, options?: RequestInit): Promise<Response> {
		return fetch(`${origin}/api/uuid-tasks${path}`, options);
	}

	function post(path: string, data?: unknown, headers: HeadersInit = {}): Promise<Response> {
		return request(path, {
			method: "POST",
			headers: { Origin: origin, "Content-Type": "application/json", ...headers },
			...(data !== undefined ? { body: JSON.stringify(data) } : {}),
		});
	}

	it("only accepts explicit project opt-in, independent of remote operations and ordinary settings", async () => {
		await Bun.write(filesystem.configFilePath, 'project_name: "Legacy config"\nremote_operations: false\n');
		const status = await request("/status");
		expect(status.headers.get("cache-control")).toBe("no-store");
		expect(await status.json()).toMatchObject({ pendingCount: 0, publicationEnabled: false });
		expect(await (await post("/publish")).json()).toMatchObject({ code: "publication_disabled" });

		const settings = await fetch(`${origin}/api/config`, {
			method: "PUT",
			headers: { "Content-Type": "application/json" },
			body: JSON.stringify({ ...config, uuidTaskPublication: true }),
		});
		expect(await settings.json()).toMatchObject({ uuidTaskPublication: false, remoteOperations: false });
		expect((await post("/publish")).status).toBe(403);

		await filesystem.saveConfig({ ...config, uuidTaskPublication: true });
		expect(await (await request("/status")).json()).toMatchObject({ publicationEnabled: true });
		const saved = await Bun.file(filesystem.configFilePath).text();
		expect(saved).toContain("remote_operations: false");
		expect(saved).toContain("uuid_task_publication: true");
		await Bun.write(
			filesystem.configFilePath,
			'project_name: "Revoked"\nremote_operations: false\nuuid_task_publication: "true"\n',
		);
		expect((await post("/publish")).status).toBe(403);
	});

	it("does not enable publication from a nested or duplicate config key", () => {
		expect(filesystem.parseConfig("config_metadata:\n  uuid_task_publication: true\n").uuidTaskPublication).toBe(false);
		expect(
			filesystem.parseConfig("uuid_task_publication: false\nuuid_task_publication: true\n").uuidTaskPublication,
		).toBe(false);
		expect(filesystem.parseConfig("uuid_task_publication: true # Explicit opt-in\n").uuidTaskPublication).toBe(true);
	});

	it("rejects unsafe write origins and authorities before dispatch, including all publication routes", async () => {
		await filesystem.saveConfig({ ...config, uuidTaskPublication: true });
		for (const path of ["", "/publish", "/recover", "/retry"]) {
			const withoutOrigin = await request(path, { method: "POST" });
			expect(withoutOrigin.status).toBe(403);
			expect(await withoutOrigin.json()).toMatchObject({ code: "same_origin_required" });
			for (const badOrigin of ["null", "https://example.invalid", `${origin}.example.invalid`]) {
				expect((await post(path, undefined, { Origin: badOrigin })).status).toBe(403);
			}
		}
		const host = `untrusted.invalid:${server.getPort()}`;
		const badHost = await post("/publish", undefined, { Host: host, Origin: `http://${host}` });
		expect(badHost.status).toBe(403);
		expect(await badHost.json()).toMatchObject({ code: "loopback_required" });
		const localAlias = `localhost:${server.getPort()}`;
		expect((await request("/status", { headers: { Host: localAlias } })).status).toBe(200);
	});

	it("writes a separate UUID card with the ordinary form fields and leaves numeric creation unchanged", async () => {
		for (const invalid of [
			{ title: " " },
			{ title: "Given id", id: "TASK-1" },
			{ title: "Bad role", taskTester: [] },
		]) {
			const failure = await post("", invalid);
			expect(failure.status).toBe(400);
			expect(await failure.json()).toMatchObject({ code: "invalid_task", message: expect.any(String) });
		}
		expect(await (await request("/status")).json()).toMatchObject({ pendingCount: 0 });

		const created = await post("", {
			title: "Queued task",
			status: "In Progress",
			assignee: ["@owner"],
			taskAuthor: " @author ",
			taskAnalyst: "@analyst",
			taskDeveloper: "@developer",
			taskTester: "@tester",
			acceptanceCriteriaItems: [{ text: "Save the same criterion", checked: false }],
		});
		expect(created.status).toBe(201);
		const { id, path } = await created.json();
		expect(id).toMatch(/^TASK-[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/);
		expect(path).toBe(`backlog/task-uuid/${id}.md`);
		const { frontmatter, content } = parseMarkdown(await Bun.file(join(root, path)).text());
		expect(frontmatter).toMatchObject({
			id,
			status: "In Progress",
			assignee: ["@owner"],
			task_author: "@author",
			task_analyst: "@analyst",
			task_developer: "@developer",
			task_tester: "@tester",
		});
		expect(content).toContain("Save the same criterion");
		expect(await (await request("/status")).json()).toMatchObject({ pendingCount: 1 });
		expect(await (await fetch(`${origin}/api/tasks`)).json()).toEqual([]);
		expect(await (await fetch(`${origin}/api/search?type=task&query=Queued`)).json()).toEqual([]);
		const ordinary = await fetch(`${origin}/api/tasks`, {
			method: "POST",
			headers: { "Content-Type": "application/json" },
			body: JSON.stringify({ title: "Numbered task" }),
		});
		expect(ordinary.status).toBe(201);
		expect(await ordinary.json()).toMatchObject({ id: "TASK-1" });
	});

	it("reports queue I/O failure instead of implying a successful create or an empty queue", async () => {
		await Bun.write(join(root, "backlog", "task-uuid"), "not a directory");
		const create = await post("", { title: "Cannot write" });
		expect(create.status).toBe(500);
		expect(await create.json()).toEqual({
			code: "uuid_write_failed",
			message: "Could not save the UUID task in the local queue.",
		});
		const status = await request("/status");
		expect(status.ok).toBe(false);
		expect(await status.json()).not.toHaveProperty("pendingCount");
	});

	it("validates inputs and keeps typed publisher results and safe errors on the wire", async () => {
		await filesystem.saveConfig({ ...config, uuidTaskPublication: true });
		const candidate = "a".repeat(40);
		const result = {
			published: [{ uuid: "TASK-example", id: "TASK-1" }],
			pendingCount: 0,
			localApplied: false,
			recovery: "local_apply_required",
			retryCandidate: null,
			recoveredFiles: [],
			warning: "Push confirmed, local apply pending.",
		} as const;
		const publish = spyOn(UuidTaskPublisher.prototype, "publish").mockResolvedValue({
			...result,
			published: [...result.published],
			recoveredFiles: [],
		});
		const recover = spyOn(UuidTaskPublisher.prototype, "recover").mockRejectedValue(
			new UuidPublicationError("uuid_push_unknown", 502, "Push outcome is unknown."),
		);
		const retry = spyOn(UuidTaskPublisher.prototype, "retry").mockRejectedValue(
			new UuidPublicationError("uuid_stale_candidate", 409, "The saved candidate changed."),
		);
		try {
			expect((await post("/publish", { remote: "not accepted" })).status).toBe(400);
			expect((await post("/recover?anything=true")).status).toBe(400);
			expect((await post("/retry", { expectedCandidate: "main" })).status).toBe(400);
			expect((await post("/retry", { expectedCandidate: candidate, remote: "not accepted" })).status).toBe(400);
			expect(publish).not.toHaveBeenCalled();
			expect(recover).not.toHaveBeenCalled();
			expect(retry).not.toHaveBeenCalled();
			expect(await (await post("/publish")).json()).toEqual(result);
			const uncertain = await post("/recover");
			expect(uncertain.status).toBe(502);
			expect(await uncertain.json()).toEqual({ code: "uuid_push_unknown", message: "Push outcome is unknown." });
			expect((await post("/retry", { expectedCandidate: candidate })).status).toBe(409);
			expect(retry).toHaveBeenCalledWith(candidate);
		} finally {
			publish.mockRestore();
			recover.mockRestore();
			retry.mockRestore();
		}
	});
});
