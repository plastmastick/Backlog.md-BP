import { afterEach, beforeEach, describe, expect, it, mock } from "bun:test";
import { JSDOM } from "jsdom";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import UuidTaskControls from "../web/components/UuidTaskControls";
import type { UuidTaskPublicationResult, UuidTaskQueueStatus } from "../web/lib/api";

const empty: UuidTaskQueueStatus = {
	pendingCount: 0,
	busy: false,
	publicationEnabled: true,
	recovery: "none",
	retryCandidate: null,
	recoveredFiles: [],
};
const candidate = "a".repeat(40);
const originalFetch = globalThis.fetch;

describe("UUID board controls", () => {
	let dom: JSDOM;
	let node: HTMLElement;
	let root: Root;
	let status: UuidTaskQueueStatus;
	let statusUnavailable: boolean;
	let post: (path: string, init?: RequestInit) => Response | Promise<Response>;
	const onNew = mock(() => {});
	const onLocalApplied = mock(async () => {});

	beforeEach(() => {
		dom = new JSDOM("<!doctype html><div id='root'></div>", { pretendToBeVisual: true });
		Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true, window: dom.window, document: dom.window.document });
		node = document.getElementById("root") as HTMLElement;
		root = createRoot(node);
		status = { ...empty };
		statusUnavailable = false;
		post = () => { throw new Error("Unexpected POST"); };
		onNew.mockClear();
		onLocalApplied.mockClear();
		globalThis.fetch = (async (path, init) =>
			path === "/api/uuid-tasks/status"
				? statusUnavailable
					? Response.json({ code: "queue_read_error", message: "Could not read the queue" }, { status: 500 })
					: Response.json(status)
				: await post(String(path), init)) as typeof fetch;
	});

	afterEach(() => {
		act(() => root.unmount());
		dom.window.close();
		globalThis.fetch = originalFetch;
	});

	function render(queueRevision = 0) {
		return act(async () => {
			root.render(
				<UuidTaskControls onNewUuidTask={onNew} queueRevision={queueRevision} onLocalApplied={onLocalApplied} />,
			);
		});
	}

	function button(label: string): HTMLButtonElement {
		const found = Array.from(node.querySelectorAll("button")).find((item) => item.textContent?.startsWith(label));
		if (!found) throw new Error(`Missing button: ${label}`);
		return found;
	}

	async function click(label: string): Promise<void> {
		await act(async () => button(label).click());
	}

	it("uses a blue UUID create button and polls the visible board for CLI changes", async () => {
		await render();
		const create = button("Новая задача с UUID");
		expect(create.classList.contains("bg-blue-500")).toBe(true);
		expect(create.classList.contains("dark:bg-blue-600")).toBe(true);
		expect(node.textContent).not.toContain("New Task");
		expect(button("Зафиксировать задачи (0)").disabled).toBe(true);
		await click("Новая задача с UUID");
		expect(onNew).toHaveBeenCalledTimes(1);

		status = { ...empty, pendingCount: 1 };
		await render(1);
		expect(button("Зафиксировать задачи (1)").disabled).toBe(false);
		status = { ...empty, pendingCount: 2 };
		await act(async () => { await Bun.sleep(4_100); });
		expect(button("Зафиксировать задачи (2)").disabled).toBe(false);
	});

	it("separates status read failure from an empty queue", async () => {
		statusUnavailable = true;
		await render();
		expect(button("Зафиксировать задачи (ошибка)").disabled).toBe(true);
		expect(node.querySelector("[role=alert]")?.textContent).toContain("Could not read the queue");
	});

	it("blocks a duplicate publish, handles a lost response and retries only a candidate approved by recovery", async () => {
		status = { ...empty, pendingCount: 1 };
		const requests: Array<[string, string | undefined, BodyInit | null | undefined]> = [];
		const gate = Promise.withResolvers<void>();
		post = async (path, init) => {
			requests.push([path, init?.method, init?.body]);
			if (path.endsWith("/publish")) {
				await gate.promise;
				status = { ...empty, pendingCount: 1, recovery: "unknown" };
				throw new TypeError("Lost response");
			}
			if (path.endsWith("/recover")) {
				status = { ...empty, pendingCount: 1, recovery: "unknown", retryCandidate: candidate };
				return Response.json({ ...status, published: [], localApplied: false } satisfies UuidTaskPublicationResult);
			}
			const recoveredFiles = [{ id: "TASK-1", path: "backlog/task-uuid/recovery/card.md" }];
			status = { ...empty, recoveredFiles };
			return Response.json({ ...status, published: [{ uuid: "TEMP", id: "TASK-1" }], localApplied: true } satisfies UuidTaskPublicationResult);
		};
		await render();
		await click("Зафиксировать задачи");
		expect(button("Зафиксировать задачи").disabled).toBe(true);
		await click("Зафиксировать задачи");
		await act(async () => gate.resolve());
		expect(requests).toEqual([["/api/uuid-tasks/publish", "POST", undefined]]);
		expect(node.textContent).toContain("Исход отправки не подтверждён");
		expect(node.querySelector("[role=alert]")?.textContent).toContain("Ответ операции не получен");
		expect(node.textContent).not.toContain("Повторить отправку этой партии");
		await click("Повторить проверку");
		await click("Повторить отправку этой партии");
		expect(requests.slice(1)).toEqual([
			["/api/uuid-tasks/recover", "POST", undefined],
			["/api/uuid-tasks/retry", "POST", JSON.stringify({ expectedCandidate: candidate })],
		]);
		expect(onLocalApplied).toHaveBeenCalledTimes(1);
		expect(node.textContent).toContain("Опубликованы: TASK-1");
		expect(node.textContent).toContain("backlog/task-uuid/recovery/card.md (TASK-1)");
	});

	it("allows recovery at zero after a confirmed push without local application", async () => {
		status = { ...empty, recovery: "local_apply_required" };
		await render();
		expect(button("Зафиксировать задачи (0)").disabled).toBe(true);
		expect(button("Повторить проверку").disabled).toBe(false);
		expect(node.textContent).toContain("локальное обновление не завершено");
	});
});
