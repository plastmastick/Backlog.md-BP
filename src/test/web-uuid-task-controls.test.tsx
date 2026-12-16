import { afterEach, beforeEach, describe, expect, it, jest, mock } from "bun:test";
import { JSDOM } from "jsdom";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { MemoryRouter } from "react-router-dom";
import type { BacklogConfig, Task } from "../types";
import { AppContent } from "../web/App";
import UuidTaskControls from "../web/components/UuidTaskControls";
import { BrowserAccessProvider } from "../web/contexts/BrowserAccessContext";
import { I18nProvider } from "../web/contexts/I18nContext";
import { ProjectProvider } from "../web/contexts/ProjectContext";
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
const refreshLabel = "Обновить данные";
const candidate = "a".repeat(40);
const uuid = "TASK-00000000-0000-4000-8000-000000000001";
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
const labelConfig = { ...config, boardProjects: [{ key: "sample", name: "Sample", code: "SMP" }] };
const originalFetch = globalThis.fetch;
const originalWebSocket = globalThis.WebSocket;

describe("UUID board flow", () => {
	let dom: JSDOM;
	let root: Root;
	let status: UuidTaskQueueStatus;
	let requests: Array<{ path: string; init?: RequestInit }>;
	let respond: (path: string, init?: RequestInit) => Response | Promise<Response>;
	let respondToStatus: () => Response | Promise<Response>;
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
		requests = [];
		respond = (path) => {
			throw new Error(`Unexpected request: ${path}`);
		};
		respondToStatus = () => Response.json(status);
		onNew.mockClear();
		onLocalApplied.mockClear();
		globalThis.fetch = (async (input, init) => {
			const path = String(input);
			requests.push({ path, init });
			if (path === `${uuidEndpoint}/status`) return respondToStatus();
			return respond(path, init);
		}) as typeof fetch;
	});

	afterEach(() => {
		act(() => root.unmount());
		jest.useRealTimers();
		dom.window.close();
		globalThis.fetch = originalFetch;
		globalThis.WebSocket = originalWebSocket;
	});

	function renderControls(queueRevision = 0) {
		return act(async () => {
			root.render(
				<BrowserAccessProvider projectId={projectId}>
					<ProjectProvider config={labelConfig}>
						<I18nProvider initialPreference="ru"><UuidTaskControls onNewUuidTask={onNew} queueRevision={queueRevision} onLocalApplied={onLocalApplied} /></I18nProvider>
					</ProjectProvider>
				</BrowserAccessProvider>,
			);
		});
	}

	function renderApp({ isStatic = false, uuidTaskPublication = true, task }: {
		isStatic?: boolean;
		uuidTaskPublication?: boolean;
		task?: Task;
	} = {}) {
		const projectConfig = { ...config, uuidTaskPublication };
		respond = (path) => {
			const endpoint = new URL(path, window.location.origin).pathname;
			if (endpoint === `${scope}/api/status`) return Response.json({ initialized: true });
			if (endpoint === `${scope}/api/config`) return Response.json(projectConfig);
			if (endpoint === `${scope}/api/statuses`) return Response.json(config.statuses);
			if (task && endpoint === `${scope}/api/search`) return Response.json([{ type: "task", task }]);
			if (task && endpoint === `${scope}/api/task/${task.id}`) return Response.json(task);
			if (endpoint === `${scope}/api/tasks/duplicates`) return Response.json({ groups: [], crossBranchFindings: [] });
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
							<I18nProvider initialPreference="ru"><AppContent onDependencyCleanup={() => {}} /></I18nProvider>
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
		const input = document.querySelector<HTMLInputElement>('[role="dialog"] input[aria-label="Название"]');
		if (!input) throw new Error("Missing Title field");
		await act(async () => setNativeInputValue(input, title));
	}

	it("makes UUID creation primary on opted-in boards, but keeps normal creation on the list", async () => {
		await renderApp();
		const create = button(createLabel);
		const toolbar = create.parentElement;
		expect(toolbar?.querySelector("input[type=search]")).not.toBeNull();
		expect(namedButton("Фильтры", toolbar ?? undefined)).toBeDefined();
		expect(button(publishLabel).parentElement).toBe(toolbar);
		expect(button(refreshLabel).parentElement).toBe(toolbar);
		expect(namedButton("Новая задача")).toBe(create);
		expect(namedButton("Создать первую задачу")).toBeUndefined();
		expect(namedButton("Добавить задачу")).toBeUndefined();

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
		await click("Создать");
		const writes = requests.filter(({ init }) => init?.method === "POST");
		expect(writes.map(({ path }) => path)).toEqual([uuidEndpoint]);
		expect(JSON.parse(String(writes[0]?.init?.body))).toMatchObject({ title: "Queued from the board", status: "To Do" });
		expect(document.body.textContent).toContain(`Временный ID: ${temporaryId}`);
		expect(button(`${publishLabel} (1)`).disabled).toBe(false);
		expect(document.querySelector('[role="dialog"]')).toBeNull();
		const language = document.querySelector<HTMLButtonElement>('button[aria-label="Язык интерфейса"]');
		if (!language) throw new Error("Missing language switch");
		await act(async () => language.click());
		const chooseLanguage = async (label: string) => {
			const option = [...document.querySelectorAll<HTMLElement>('[role="option"]')].find((item) => item.textContent?.includes(label));
			if (!option) throw new Error(`Missing language: ${label}`);
			await act(async () => option.click());
		};
		await chooseLanguage("English");
		expect(document.body.textContent).toContain(`Temporary ID: ${temporaryId}`);
		const languageEn = document.querySelector<HTMLButtonElement>('button[aria-label="Interface language"]');
		if (!languageEn) throw new Error("Missing English language switch");
		await act(async () => languageEn.click());
		await chooseLanguage("Русский");
		expect(document.body.textContent).toContain(`Временный ID: ${temporaryId}`);
		expect(requests.filter(({ init }) => init?.method === "POST").map(({ path }) => path)).toEqual([uuidEndpoint]);

		const list = document.querySelector<HTMLAnchorElement>("nav[aria-label='Вид задач'] a[href='/tasks']");
		if (!list) throw new Error("Missing List layout link");
		await act(async () => list.click());
		expect(namedButton(createLabel)).toBeUndefined();
		expect(namedButton(publishLabel)).toBeUndefined();
		expect(namedButton(refreshLabel)).toBeUndefined();
		await click("Новая задача");
		expect(document.querySelector('[role="dialog"]')?.textContent).toContain("Новая задача");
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
		await click("Создать");
		const dialog = document.querySelector('[role="dialog"]');
		expect(dialog?.querySelector('[role="alert"]')?.textContent).toContain("backlog/task-uuid/");
		expect(dialog?.querySelector<HTMLInputElement>('input[aria-label="Название"]')?.value).toBe("May already be queued");
		expect(requests.filter(({ path }) => path === uuidEndpoint)).toHaveLength(1);
		expect(button(`${publishLabel} (1)`).disabled).toBe(false);
	});

	it("refreshes the outgoing count only after confirmed editor and inline saves, without extra board reads", async () => {
		const task: Task = {
			id: "TASK-1",
			title: "Existing card",
			status: "To Do",
			revision: "original",
			createdDate: "2026-01-01",
			assignee: [],
			labels: [],
			dependencies: [],
		};
		await renderApp({ task });
		const normalResponse = respond;
		let write = Promise.withResolvers<Response>();
		respond = (path, init) =>
			path === `${scope}/api/tasks/${task.id}` && init?.method === "PUT" ? write.promise : normalResponse(path, init);
		const taskLink = document.querySelector<HTMLAnchorElement>(`a[href^='/board/${task.id}/']`);
		if (!taskLink) throw new Error("Missing board task link");
		await act(async () => taskLink.click());
		await click("Редактировать");
		const title = document.querySelector<HTMLInputElement>('input[aria-label="Название"]');
		if (!title) throw new Error("Missing Title field");
		await act(async () => setNativeInputValue(title, "Edited card"));

		const countRequests = (suffix: string) =>
			requests.filter(({ path }) => new URL(path, window.location.origin).pathname === `${scope}/api/${suffix}`).length;
		const initialReads = countRequests("search");
		await click("Сохранить");
		expect(countRequests("uuid-tasks/status")).toBe(1);
		await act(async () => {
			Object.assign(task, { title: "Edited card", revision: "edited" });
			status = { ...status, pendingCount: 1 };
			write.resolve(Response.json(task));
		});
		expect(button(`${publishLabel} (1)`).disabled).toBe(false);
		expect(countRequests("uuid-tasks/status")).toBe(2);
		expect(countRequests("search")).toBe(initialReads + 1);

		const tester = document.querySelector<HTMLInputElement>("#chip-input-taskTester");
		if (!tester) throw new Error("Missing inline tester input");
		const saveTester = async (value: string) => {
			write = Promise.withResolvers<Response>();
			await act(async () => {
				tester.focus();
				setNativeInputValue(tester, value);
			});
			await act(async () => tester.dispatchEvent(new window.KeyboardEvent("keydown", { key: "Enter", bubbles: true })));
		};
		await saveTester("@sample-invalid");
		await act(async () => write.resolve(Response.json({ error: "Not saved", field: "taskTester" }, { status: 400 })));
		expect(countRequests("uuid-tasks/status")).toBe(2);
		expect(countRequests("search")).toBe(initialReads + 1);

		await saveTester("@sample-tester");
		await act(async () => {
			Object.assign(task, { taskTester: "@sample-tester", revision: "inline-edited" });
			write.resolve(Response.json(task));
		});
		expect(countRequests("uuid-tasks/status")).toBe(3);
		expect(countRequests("search")).toBe(initialReads + 2);
		expect(button(`${publishLabel} (1)`).disabled).toBe(false);
	});

	it("leaves creation out of static exports of an opted-in project", async () => {
		await renderApp({ isStatic: true });
		expect(namedButton(createLabel)).toBeUndefined();
		expect(namedButton(publishLabel)).toBeUndefined();
		expect(namedButton(refreshLabel)).toBeUndefined();
		expect(namedButton("Новая задача")).toBeUndefined();
		expect(requests.some(({ path }) => path.includes("uuid-tasks"))).toBe(false);
	});

	it("preserves normal board controls without the opt-in", async () => {
		await renderApp({ uuidTaskPublication: false });
		expect(namedButton("Новая задача")).toBeDefined();
		expect(namedButton("Добавить задачу")).toBeDefined();
		expect(namedButton(createLabel)).toBeUndefined();
		expect(namedButton(publishLabel)).toBeUndefined();
		expect(namedButton(refreshLabel)).toBeUndefined();
		expect(requests.some(({ path }) => path.includes("uuid-tasks"))).toBe(false);
	});

	it("refreshes the count after a create and polls the visible board for CLI changes", async () => {
		jest.useFakeTimers();
		await renderControls();
		expect(button(`${publishLabel} (0)`).disabled).toBe(true);
		await click(createLabel);
		expect(onNew).toHaveBeenCalledTimes(1);
		status = { ...empty, pendingCount: 1 };
		await renderControls(1);
		expect(button(`${publishLabel} (1)`).disabled).toBe(false);
		status = { ...empty, pendingCount: 2 };
		await act(async () => jest.advanceTimersByTime(5_000));
		expect(button(`${publishLabel} (2)`).disabled).toBe(false);
	});

	it("separates status read failure from an empty queue", async () => {
		respondToStatus = () =>
			Response.json({ code: "queue_read_error", message: "Could not read the queue" }, { status: 500 });
		await renderControls();
		expect(button(publishLabel).textContent).toBe(publishLabel);
		expect(button(publishLabel).disabled).toBe(true);
		expect(document.querySelector("[role=alert]")?.textContent).toContain("Could not read the queue");
	});

	it("explains why publish and refresh are unavailable without attempting either operation", async () => {
		const reason = "Publication requires the main branch.";
		status = { ...empty, pendingCount: 2, publicationBlockedReason: reason };
		await renderControls();
		expect(button(`${publishLabel} (2)`).disabled).toBe(true);
		expect(button(refreshLabel).disabled).toBe(true);
		expect(document.body.textContent).toContain(reason);
		expect(document.body.textContent).toContain("Обновление не настроено");
		expect(requests.filter(({ init }) => init?.method === "POST")).toHaveLength(0);
	});

	it("checks for incoming changes on open and every minute only while visible", async () => {
		jest.useFakeTimers();
		status = { ...empty, refreshEnabled: true };
		let checks = 0;
		respond = (path, init) => {
			expect(path).toBe(`${uuidEndpoint}/incoming`);
			expect(init?.method).toBe("POST");
			checks++;
			return Response.json({ incomingCount: checks === 1 ? 4 : null });
		};
		await renderControls();
		expect(button(refreshLabel).textContent).toBe(`${refreshLabel} (4)`);
		expect(checks).toBe(1);
		await act(async () => jest.advanceTimersByTime(59_000));
		expect(checks).toBe(1);
		let visibility = "hidden";
		Object.defineProperty(document, "visibilityState", { get: () => visibility });
		await act(async () => document.dispatchEvent(new Event("visibilitychange")));
		await act(async () => jest.advanceTimersByTime(1_000));
		expect(checks).toBe(1);
		visibility = "visible";
		await act(async () => document.dispatchEvent(new Event("visibilitychange")));
		expect(checks).toBe(2);
		expect(button(refreshLabel).textContent).toBe(refreshLabel);
		expect(button(refreshLabel).disabled).toBe(false);
	});

	it("does not let a delayed status snapshot restore a count cleared by an incoming check", async () => {
		status = { ...empty, refreshEnabled: true, incomingCount: 4 };
		const incoming = Promise.withResolvers<Response>();
		const staleStatus = Promise.withResolvers<Response>();
		respond = (path) => {
			if (path !== `${uuidEndpoint}/incoming`) throw new Error(`Unexpected request: ${path}`);
			return incoming.promise;
		};
		await renderControls();
		expect(button(refreshLabel).textContent).toBe(`${refreshLabel} (4)`);
		respondToStatus = () => staleStatus.promise;
		await renderControls(1);
		const oldStatus = status;
		await act(async () => {
			status = { ...status, pendingCount: 1, incomingCount: null };
			respondToStatus = () => Response.json(status);
			incoming.resolve(Response.json({ incomingCount: null }));
		});
		await act(async () => staleStatus.resolve(Response.json(oldStatus)));
		expect(button(refreshLabel).textContent).toBe(refreshLabel);
		expect(button(`${publishLabel} (1)`).disabled).toBe(false);
		expect(onLocalApplied).not.toHaveBeenCalled();
	});

	it("leaves refresh available during a background check and blocks other actions once refresh starts", async () => {
		status = { ...empty, pendingCount: 1, refreshEnabled: true };
		const incoming = Promise.withResolvers<Response>();
		const refresh = Promise.withResolvers<Response>();
		respond = (path) => {
			if (path === `${uuidEndpoint}/incoming`) return incoming.promise;
			if (path === `${uuidEndpoint}/refresh`) return refresh.promise;
			throw new Error(`Unexpected request: ${path}`);
		};
		await renderControls();
		expect(button(refreshLabel).disabled).toBe(false);
		await click(refreshLabel);
		expect(button(refreshLabel).disabled).toBe(true);
		expect(button(publishLabel).disabled).toBe(true);
		await click(refreshLabel);
		await click(publishLabel);
		await act(async () => {
			status = { ...status, incomingCount: 0 };
			refresh.resolve(Response.json({ outcome: "updated", message: "Updated from origin.", incomingCount: 0 }));
		});
		// The previous check's HTTP response can arrive even after the explicit action has finished.
		await act(async () => incoming.resolve(Response.json({ incomingCount: 4 })));
		expect(button(refreshLabel).textContent).toBe(refreshLabel);
		expect(button(refreshLabel).disabled).toBe(false);
		expect(document.body.textContent).toContain("Updated from origin.");
		expect(onLocalApplied).toHaveBeenCalledTimes(1);
		expect(requests.filter(({ init }) => init?.method === "POST").map(({ path }) => path)).toEqual([
			`${uuidEndpoint}/incoming`,
			`${uuidEndpoint}/refresh`,
		]);
	});

	it.each([
		{ outcome: "current", message: "Already current.", count: 0 },
		{ outcome: "fetched_only", message: "Fetched; working files unchanged.", count: 4 },
	])("rereads the board after explicit $outcome without representing failures as successful", async ({ outcome, message, count }) => {
		status = { ...empty, refreshEnabled: true, incomingCount: 4 };
		let refreshes = 0;
		respond = (path) => {
			if (path === `${uuidEndpoint}/incoming`) return Response.json({ incomingCount: 4 });
			if (path !== `${uuidEndpoint}/refresh`) throw new Error(`Unexpected request: ${path}`);
			if (++refreshes === 1) {
				status = { ...status, incomingCount: count };
				return Response.json({ outcome, message, incomingCount: count });
			}
			status = { ...status, incomingCount: null };
			return Response.json({ code: "board_sync_failed", message: "Remote unavailable." }, { status: 502 });
		};
		await renderControls();
		await click(refreshLabel);
		expect(document.body.textContent).toContain(message);
		expect(button(refreshLabel).textContent).toBe(count > 0 ? `${refreshLabel} (${count})` : refreshLabel);
		expect(onLocalApplied).toHaveBeenCalledTimes(1);
		await click(refreshLabel);
		expect(document.querySelector("[role=alert]")?.textContent).toContain("Remote unavailable.");
		expect(document.body.textContent).not.toContain(message);
		expect(button(refreshLabel).textContent).toBe(refreshLabel);
		expect(button(refreshLabel).disabled).toBe(false);
		expect(refreshes).toBe(2);
		expect(onLocalApplied).toHaveBeenCalledTimes(1);
	});

	it("does not resurrect a stale incoming count after losing the refresh response", async () => {
		status = { ...empty, refreshEnabled: true, incomingCount: 4 };
		respond = (path) => {
			if (path === `${uuidEndpoint}/incoming`) return Response.json({ incomingCount: 4 });
			if (path === `${uuidEndpoint}/refresh`) throw new TypeError("Lost response before reaching the server");
			throw new Error(`Unexpected request: ${path}`);
		};
		await renderControls();
		expect(button(refreshLabel).textContent).toBe(`${refreshLabel} (4)`);
		await click(refreshLabel);
		await renderControls(1);
		expect(button(refreshLabel).textContent).toBe(refreshLabel);
		expect(requests.filter(({ path }) => path === `${uuidEndpoint}/refresh`)).toHaveLength(1);
	});

	it("reloads the board after a raw-only publication", async () => {
		status = { ...empty, pendingCount: 1 };
		respond = (path) => {
			if (path !== `${uuidEndpoint}/publish`) throw new Error(`Unexpected request: ${path}`);
			status = { ...empty };
			return Response.json({
				...status,
				changedFileCount: 1,
				published: [],
				localApplied: true,
			} satisfies UuidTaskPublicationResult);
		};
		await renderControls();
		await click(publishLabel);
		expect(onLocalApplied).toHaveBeenCalledTimes(1);
		expect(button(`${publishLabel} (0)`).disabled).toBe(true);
		expect(document.body.textContent).toContain("Опубликовано файлов: 1");
		expect(document.body.textContent).not.toContain("Опубликованы:");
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
				published: [{ uuid, id: "TASK-1", projectKey: "sample" }],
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
		expect(button("Повторить отправку этой партии").disabled).toBe(false);
		expect(document.body.textContent).toContain("Исход отправки не подтверждён. Сначала повторите проверку.");
		expect(document.body.textContent).not.toContain("Опубликованы:");
		expect(document.body.textContent).not.toContain("Опубликовано файлов:");
		expect(onLocalApplied).not.toHaveBeenCalled();
		await click("Повторить отправку этой партии");
		expect(posts().slice(1).map(({ path, init }) => [path, init?.body])).toEqual([
			[`${uuidEndpoint}/recover`, undefined],
			[`${uuidEndpoint}/retry`, JSON.stringify({ expectedCandidate: candidate })],
		]);
		expect(onLocalApplied).toHaveBeenCalledTimes(1);
		expect(document.body.textContent).toContain("Опубликованы: SMP-1");
		expect(document.body.textContent).toContain("backlog/task-uuid/recovery/card.md (TASK-1)");
	});

	it("allows recovery at zero after a confirmed push without local application", async () => {
		status = { ...empty, recovery: "local_apply_required" };
		respond = (path) => {
			if (path !== `${uuidEndpoint}/recover`) throw new Error(`Unexpected request: ${path}`);
			return Response.json({
				...status,
				published: [
					{ uuid, id: "TASK-007", projectKey: "sample" },
					{ uuid: "TASK-00000000-0000-4000-8000-000000000002", id: "TASK-8" },
					{ uuid: "TASK-00000000-0000-4000-8000-000000000003", id: "TASK-9", projectKey: "unknown" },
				],
				localApplied: false,
				changedFileCount: 2,
				warning: "Sample local apply warning.",
			} satisfies UuidTaskPublicationResult);
		};
		await renderControls();
		expect(button(`${publishLabel} (0)`).disabled).toBe(true);
		expect(button("Повторить проверку").disabled).toBe(false);
		await click("Повторить проверку");
		expect(document.body.textContent).toContain("локальное обновление не завершено");
		expect(document.body.textContent).toContain("Sample local apply warning.");
		expect(document.body.textContent).toContain("Опубликованы: SMP-007, TASK-8, TASK-9");
		expect(document.body.textContent).toContain("Опубликовано файлов: 2");
		expect(onLocalApplied).not.toHaveBeenCalled();
	});
});
