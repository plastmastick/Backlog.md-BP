import { afterEach, beforeEach, describe, expect, it, mock } from "bun:test";
import { JSDOM } from "jsdom";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { MemoryRouter } from "react-router-dom";
import type { BacklogConfig } from "../types";
import { AppContent } from "../web/App";
import UuidTaskControls from "../web/components/UuidTaskControls";
import { BrowserAccessProvider } from "../web/contexts/BrowserAccessContext";
import { ThemeProvider } from "../web/contexts/ThemeContext";
import type { UuidTaskPublicationResult, UuidTaskQueueStatus } from "../web/lib/api";
import { setNativeInputValue } from "./react-dom-input";

const empty: UuidTaskQueueStatus = {
	pendingCount: 0,
	busy: false,
	publicationEnabled: true,
	recovery: "none",
	retryCandidate: null,
	recoveredFiles: [],
};
const createLabel = "Новая задача с UUID";
const publishLabel = "Зафиксировать задачи";
const candidate = "a".repeat(40);
const projectId = "example-project";
const scope = `/projects/${projectId}`;
const uuidEndpoint = `${scope}/api/uuid-tasks`;
const config = {
	projectName: "Example project",
	uuidTaskPublication: true,
	statuses: ["To Do", "Done"],
	labels: [],
	dateFormat: "yyyy-mm-dd",
} satisfies BacklogConfig;
const originalFetch = globalThis.fetch;
const originalWebSocket = globalThis.WebSocket;

describe("UUID board flow", () => {
	let dom: JSDOM;
	let root: Root;
	let status: UuidTaskQueueStatus;
	let statusUnavailable: boolean;
	let requests: Array<{ path: string; init?: RequestInit }>;
	let respond: (path: string, init?: RequestInit) => Response | Promise<Response>;
	const onNew = mock(() => {});
	const onLocalApplied = mock(async () => {});

	beforeEach(() => {
		dom = new JSDOM("<!doctype html><div id='root'></div>", { url: "http://localhost/board", pretendToBeVisual: true });
		Object.assign(globalThis, {
			IS_REACT_ACT_ENVIRONMENT: true,
			window: dom.window,
			document: dom.window.document,
			navigator: dom.window.navigator,
			localStorage: dom.window.localStorage,
			Event: dom.window.Event,
			CustomEvent: dom.window.CustomEvent,
			Element: dom.window.Element,
			HTMLElement: dom.window.HTMLElement,
			Node: dom.window.Node,
			WebSocket: class {
				close() {}
			},
		});
		Object.assign(window.HTMLElement.prototype, { attachEvent() {}, detachEvent() {} });
		root = createRoot(document.getElementById("root") as HTMLElement);
		status = { ...empty };
		statusUnavailable = false;
		requests = [];
		respond = (path) => {
			throw new Error(`Unexpected request: ${path}`);
		};
		onNew.mockClear();
		onLocalApplied.mockClear();
		globalThis.fetch = (async (input, init) => {
			const path = String(input);
			requests.push({ path, init });
			if (path === `${uuidEndpoint}/status`) {
				return statusUnavailable
					? Response.json({ code: "queue_read_error", message: "Could not read the queue" }, { status: 500 })
					: Response.json(status);
			}
			return respond(path, init);
		}) as typeof fetch;
	});

	afterEach(() => {
		act(() => root.unmount());
		dom.window.close();
		globalThis.fetch = originalFetch;
		globalThis.WebSocket = originalWebSocket;
	});

	function renderControls(queueRevision = 0) {
		return act(async () => {
			root.render(
				<BrowserAccessProvider projectId={projectId}>
					<UuidTaskControls onNewUuidTask={onNew} queueRevision={queueRevision} onLocalApplied={onLocalApplied} />
				</BrowserAccessProvider>,
			);
		});
	}

	function renderApp({ isStatic = false, uuidTaskPublication = true } = {}) {
		const projectConfig = { ...config, uuidTaskPublication };
		respond = (path) => {
			const endpoint = new URL(path, window.location.origin).pathname;
			if (endpoint === `${scope}/api/status`) return Response.json({ initialized: true });
			if (endpoint === `${scope}/api/config`) return Response.json(projectConfig);
			if (endpoint === `${scope}/api/statuses`) return Response.json(config.statuses);
			return Response.json([]);
		};
		return act(async () => {
			root.render(
				<BrowserAccessProvider
					projectId={isStatic ? undefined : projectId}
					snapshot={isStatic ? { config: projectConfig, tasks: [], version: "test" } : undefined}
				>
					<MemoryRouter initialEntries={["/board"]}>
						<ThemeProvider>
							<AppContent onDependencyCleanup={() => {}} />
						</ThemeProvider>
					</MemoryRouter>
				</BrowserAccessProvider>,
			);
		});
	}

	const namedButton = (label: string, container: ParentNode = document) =>
		Array.from(container.querySelectorAll("button")).find((item) => item.textContent?.trim().startsWith(label));

	function button(label: string, container: ParentNode = document): HTMLButtonElement {
		const found = namedButton(label, container);
		if (!found) throw new Error(`Missing button: ${label}`);
		return found;
	}

	async function click(label: string): Promise<void> {
		await act(async () => button(label).click());
	}

	async function fillTitle(title: string): Promise<void> {
		const input = document.querySelector<HTMLInputElement>('[role="dialog"] input[aria-label="Title"]');
		if (!input) throw new Error("Missing Title field");
		await act(async () => setNativeInputValue(input, title));
	}

	it("makes UUID creation primary on opted-in boards, but keeps normal creation on the list", async () => {
		await renderApp();
		const create = button(createLabel);
		expect(create.classList.contains("bg-blue-700!")).toBe(true);
		expect(create.classList.contains("dark:bg-blue-600!")).toBe(true);
		expect(namedButton("New task")).toBeUndefined();
		expect(namedButton("Create first task")).toBeUndefined();
		expect(namedButton("Add task")).toBeUndefined();

		const normalResponse = respond;
		const temporaryId = "TASK-11111111-2222-4333-8444-555555555555";
		respond = (path, init) => {
			if (path !== uuidEndpoint) return normalResponse(path, init);
			status = { ...empty, pendingCount: 1 };
			return Response.json({ id: temporaryId, path: `backlog/task-uuid/${temporaryId}.md` });
		};
		await click(createLabel);
		expect(document.querySelector('[role="dialog"]')?.textContent).toContain(createLabel);
		await fillTitle("Queued from the board");
		await click("Create");
		const writes = requests.filter(({ init }) => init?.method === "POST");
		expect(writes.map(({ path }) => path)).toEqual([uuidEndpoint]);
		expect(JSON.parse(String(writes[0]?.init?.body))).toMatchObject({ title: "Queued from the board", status: "To Do" });
		expect(document.body.textContent).toContain(`Временный ID: ${temporaryId}`);
		expect(button(`${publishLabel} (1)`).disabled).toBe(false);
		expect(document.querySelector('[role="dialog"]')).toBeNull();

		const list = document.querySelector<HTMLAnchorElement>("nav[aria-label='Layout'] a[href='/tasks']");
		if (!list) throw new Error("Missing List layout link");
		await act(async () => list.click());
		expect(namedButton(createLabel)).toBeUndefined();
		await click("New task");
		expect(document.querySelector('[role="dialog"]')?.textContent).toContain("Create new task");
	});

	it("does not repeat UUID creation after a lost response and keeps the populated form open", async () => {
		await renderApp();
		const normalResponse = respond;
		respond = (path, init) => {
			if (path !== uuidEndpoint) return normalResponse(path, init);
			status = { ...empty, pendingCount: 1 };
			throw new TypeError("Lost response");
		};
		await click(createLabel);
		await fillTitle("May already be queued");
		await click("Create");
		const dialog = document.querySelector('[role="dialog"]');
		expect(dialog?.querySelector('[role="alert"]')?.textContent).toContain("backlog/task-uuid/");
		expect(dialog?.querySelector<HTMLInputElement>('input[aria-label="Title"]')?.value).toBe("May already be queued");
		expect(requests.filter(({ path }) => path === uuidEndpoint)).toHaveLength(1);
		expect(button(`${publishLabel} (1)`).disabled).toBe(false);
	});

	it("leaves creation out of static exports of an opted-in project", async () => {
		await renderApp({ isStatic: true });
		expect(namedButton(createLabel)).toBeUndefined();
		expect(namedButton(publishLabel)).toBeUndefined();
		expect(namedButton("New task")).toBeUndefined();
		expect(requests.some(({ path }) => path.includes("uuid-tasks"))).toBe(false);
	});

	it("preserves normal board controls without the opt-in", async () => {
		await renderApp({ uuidTaskPublication: false });
		expect(namedButton("New task")).toBeDefined();
		expect(namedButton("Add task")).toBeDefined();
		expect(namedButton(createLabel)).toBeUndefined();
		expect(requests.some(({ path }) => path.includes("uuid-tasks"))).toBe(false);
	});

	it("refreshes the count after a create and polls the visible board for CLI changes", async () => {
		await renderControls();
		expect(button(`${publishLabel} (0)`).disabled).toBe(true);
		await click(createLabel);
		expect(onNew).toHaveBeenCalledTimes(1);
		status = { ...empty, pendingCount: 1 };
		await renderControls(1);
		expect(button(`${publishLabel} (1)`).disabled).toBe(false);
		status = { ...empty, pendingCount: 2 };
		await act(async () => {
			await Bun.sleep(4_100);
		});
		expect(button(`${publishLabel} (2)`).disabled).toBe(false);
	});

	it("separates status read failure from an empty queue", async () => {
		statusUnavailable = true;
		await renderControls();
		expect(button(`${publishLabel} (ошибка)`).disabled).toBe(true);
		expect(document.querySelector("[role=alert]")?.textContent).toContain("Could not read the queue");
	});

	it("blocks a duplicate publish, checks a lost response and sends only the recovered candidate SHA", async () => {
		status = { ...empty, pendingCount: 1 };
		const gate = Promise.withResolvers<void>();
		respond = async (path) => {
			if (path === `${uuidEndpoint}/publish`) {
				await gate.promise;
				status = { ...empty, pendingCount: 1, recovery: "unknown" };
				throw new TypeError("Lost response");
			}
			if (path === `${uuidEndpoint}/recover`) {
				status = { ...empty, pendingCount: 1, recovery: "unknown", retryCandidate: candidate };
				return Response.json({ ...status, published: [], localApplied: false } satisfies UuidTaskPublicationResult);
			}
			if (path !== `${uuidEndpoint}/retry`) throw new Error(`Unexpected request: ${path}`);
			const recoveredFiles = [{ id: "TASK-1", path: "backlog/task-uuid/recovery/card.md" }];
			status = { ...empty, recoveredFiles };
			return Response.json({
				...status,
				published: [{ uuid: "TEMP", id: "TASK-1" }],
				localApplied: true,
			} satisfies UuidTaskPublicationResult);
		};
		const posts = () => requests.filter(({ init }) => init?.method === "POST");
		await renderControls();
		await click(publishLabel);
		expect(button(publishLabel).disabled).toBe(true);
		await click(publishLabel);
		await act(async () => gate.resolve());
		expect(posts().map(({ path }) => path)).toEqual([`${uuidEndpoint}/publish`]);
		expect(document.querySelector("[role=alert]")?.textContent).toContain("Ответ операции не получен");
		expect(namedButton("Повторить отправку этой партии")).toBeUndefined();
		await click("Повторить проверку");
		await click("Повторить отправку этой партии");
		expect(posts().slice(1).map(({ path, init }) => [path, init?.body])).toEqual([
			[`${uuidEndpoint}/recover`, undefined],
			[`${uuidEndpoint}/retry`, JSON.stringify({ expectedCandidate: candidate })],
		]);
		expect(onLocalApplied).toHaveBeenCalledTimes(1);
		expect(document.body.textContent).toContain("Опубликованы: TASK-1");
		expect(document.body.textContent).toContain("backlog/task-uuid/recovery/card.md (TASK-1)");
	});

	it("allows recovery at zero after a confirmed push without local application", async () => {
		status = { ...empty, recovery: "local_apply_required" };
		await renderControls();
		expect(button(`${publishLabel} (0)`).disabled).toBe(true);
		expect(button("Повторить проверку").disabled).toBe(false);
		expect(document.body.textContent).toContain("локальное обновление не завершено");
	});
});
