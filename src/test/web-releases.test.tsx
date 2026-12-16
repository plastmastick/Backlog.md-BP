import { afterEach, beforeEach, expect, it, mock } from "bun:test";
import { JSDOM } from "jsdom";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { MemoryRouter, useLocation } from "react-router-dom";
import type { Release, ReleaseDetail } from "../types/release";
import { AppContent } from "../web/App";
import { BrowserAccessProvider } from "../web/contexts/BrowserAccessContext";
import { I18nProvider } from "../web/contexts/I18nContext";
import { ThemeProvider } from "../web/contexts/ThemeContext";
import { WorkspaceProvider } from "../web/contexts/WorkspaceContext";
import { setNativeInputValue } from "./react-dom-input";

const config = {
	projectName: "Example board", statuses: ["To Do", "Done"], dateFormat: "yyyy-mm-dd", labels: [],
	boardProjects: [{ key: "sample", name: "Sample", code: "SMP" }],
};
const base: Release = {
	id: "REL-1",
	project: "demo-service",
	deploymentUrl: "https://example.test/deploy/1",
	description: "Improve the demo workflow",
	plannedDate: "2026-01-21",
	completedDate: null,
	status: "open",
	frontend: [],
	backend: [],
	members: [],
	log: null,
	checks: null,
};
const primary = { id: "TASK-1", title: "Sample checkout", status: "To Do", projectKey: "sample" };
const archived = { id: "TASK-2", title: "Archived receipt", status: "Done", projectKey: "sample" };
const invalidMessage = "В заявке не указан демонстрационный проект";
const log = "Прошу выполнить релиз demo-service\nhttps://example.test/deploy/1\n\nЗадачи\nDEMO-17 Проверить корзину";
const checks = "TASK-1\nОткройте корзину.\n\nTASK-2\nПроверьте чек.";
const prompt =
	"Дополни описания задач: TASK-2, TASK-3. В каждое описание добавь или заполни раздел „Действия пользователя для проверки функционала“. По имеющимся требованиям укажи предусловия, пошаговые действия пользователя и ожидаемый результат. Не меняй остальные разделы и не выдумывай недостающие данные: явно укажи, что нужно уточнить.";

let dom: JSDOM;
let root: Root;
let savedGlobals: Map<string, PropertyDescriptor | undefined>;
let respond: (path: string, init?: RequestInit) => Response | Promise<Response> | undefined;
let releaseRequests: { path: string; method: string | undefined }[];
const clipboard = mock(async (_text: string) => {});

beforeEach(() => {
	dom = new JSDOM("<!doctype html><div id='root'></div>", { url: "http://localhost/", pretendToBeVisual: true });
	dom.window.localStorage.setItem("backlog-locale", "ru");
	Object.defineProperty(dom.window.navigator, "clipboard", { value: { writeText: clipboard } });
	clipboard.mockClear();
	respond = () => undefined;
	releaseRequests = [];
	const globals = {
		IS_REACT_ACT_ENVIRONMENT: true,
		window: dom.window,
		document: dom.window.document,
		navigator: dom.window.navigator,
		localStorage: dom.window.localStorage,
		FormData: dom.window.FormData,
		Event: dom.window.Event,
		CustomEvent: dom.window.CustomEvent,
		Element: dom.window.Element,
		HTMLElement: dom.window.HTMLElement,
		Node: dom.window.Node,
		WebSocket: class {
			close() {}
		},
		fetch: async (input: string, init?: RequestInit) => {
			const url = new URL(input, "http://localhost/");
			if (url.pathname.includes("/api/releases")) releaseRequests.push({ path: url.pathname, method: init?.method });
			const mocked = respond(url.pathname, init);
			if (mocked) return mocked;
			switch (url.pathname) {
				case "/api/status":
					return Response.json({ initialized: true });
				case "/api/version":
					return Response.json({ version: "test" });
				case "/api/config":
					return Response.json(config);
				case "/api/statuses":
					return Response.json(config.statuses);
				case "/api/tasks": {
					const state = url.searchParams.get("state");
					return Response.json(state === "archived" ? [archived] : state === "completed" ? [] : [primary]);
				}
				case "/api/overview":
					return Response.json({ config, tasks: [], decisions: [], drafts: [], statusCounts: [], branch: null });
				default:
					return Response.json([]);
			}
		},
	};
	savedGlobals = new Map(
		Object.entries(globals).map(([key, value]) => {
			const original = Object.getOwnPropertyDescriptor(globalThis, key);
			Object.defineProperty(globalThis, key, { value, writable: true, configurable: true });
			return [key, original];
		}),
	);
	Object.assign(dom.window.HTMLElement.prototype, { attachEvent() {}, detachEvent() {} });
	root = createRoot(document.querySelector("#root")!);
});

afterEach(() => {
	act(() => root.unmount());
	dom.window.close();
	for (const [key, descriptor] of savedGlobals) {
		if (descriptor) Object.defineProperty(globalThis, key, descriptor);
		else Reflect.deleteProperty(globalThis, key);
	}
});

function RouteProbe() {
	const { pathname, search } = useLocation();
	return <output data-route={`${pathname}${search}`} hidden />;
}

function render(path: string, mode: "project" | "export" | "workspace" = "project", reload = 0) {
	const content = (
		<BrowserAccessProvider snapshot={mode === "export" ? { config, tasks: [], version: "test" } : undefined}>
			<I18nProvider>
				<ThemeProvider>
					<AppContent onDependencyCleanup={() => {}} />
					<RouteProbe />
				</ThemeProvider>
			</I18nProvider>
		</BrowserAccessProvider>
	);
	return act(async () =>
		root.render(
			<MemoryRouter key={`${path}:${mode}:${reload}`} initialEntries={[path]}>
				{mode === "workspace" ? <WorkspaceProvider projects={[]}>{content}</WorkspaceProvider> : content}
			</MemoryRouter>,
		),
	);
}

function control(label: string, scope: ParentNode = document) {
	return [...scope.querySelectorAll<HTMLElement>("button, a")].find((item) => item.textContent?.trim() === label);
}

async function click(label: string, scope: ParentNode = document) {
	const element = control(label, scope);
	if (!element) throw new Error(`Missing action: ${label}`);
	await act(async () => element.click());
}

function text(value: string) {
	return document.body.textContent?.includes(value) ?? false;
}

function checkTask(id: string) {
	const label = [...document.querySelectorAll("label")].find((item) => item.textContent?.startsWith(id));
	return act(async () => label?.querySelector("input")?.click());
}

async function switchReleaseLanguage(label: string, language: string) {
	const trigger = document.querySelector<HTMLButtonElement>(`button[aria-label="${label}"]`);
	if (!trigger) throw new Error(`Missing language switch: ${label}`);
	await act(async () => trigger.click());
	const option = Array.from(document.querySelectorAll<HTMLElement>('[role="option"]')).find((item) => item.textContent?.includes(language));
	if (!option) throw new Error(`Missing language option: ${language}`);
	await act(async () => option.click());
}

it("keeps form data, the search and URL when switching to Russian; reload preserves the language and EN is reversible", async () => {
	localStorage.setItem("backlog-locale", "en");
	localStorage.setItem("sideNavCollapsed", "true");
	const path = "/releases/new?example=1";
	await render(path);
	const releaseNav = () => document.querySelector('a[href="/releases"][data-tooltip-id="sidebar-tooltip"]');
	expect(document.documentElement.lang).toBe("en");
	expect(releaseNav()?.getAttribute("aria-label")).toBe("Releases");
	expect(releaseNav()?.getAttribute("data-tooltip-content")).toBe("Releases");
	const project = document.querySelector<HTMLInputElement>('input[name="project"]')!;
	const filter = document.querySelector<HTMLInputElement>('form input[type="search"]')!;
	await act(async () => {
		setNativeInputValue(project, "Sample actual input");
		setNativeInputValue(filter, primary.id);
	});
	await click("Add component");
	expect(document.querySelector('[aria-label="Frontend: remove row 1"]')).not.toBeNull();
	await switchReleaseLanguage("Interface language", "Русский");
	expect(document.documentElement.lang).toBe("ru");
	expect(releaseNav()?.getAttribute("aria-label")).toBe("Релизы");
	expect(releaseNav()?.getAttribute("data-tooltip-content")).toBe("Релизы");
	expect(document.querySelector('[aria-label="Фронт: удалить строку 1"]')).not.toBeNull();
	expect(document.querySelector('input[name="project"]')).toBe(project);
	expect(project.value).toBe("Sample actual input");
	expect(filter.value).toBe(primary.id);
	expect(text(`SMP-1 ${primary.title}`)).toBe(true);
	expect(text(archived.title)).toBe(false);
	expect(document.querySelector("output")?.getAttribute("data-route")).toBe(path);
	expect(localStorage.getItem("backlog-locale")).toBe("ru");
	await render(path, "project", 1);
	expect(document.documentElement.lang).toBe("ru");
	expect(text("Создать релиз")).toBe(true);
	await switchReleaseLanguage("Язык интерфейса", "English");
	expect(document.documentElement.lang).toBe("en");
	expect(releaseNav()?.getAttribute("aria-label")).toBe("Releases");
	expect(localStorage.getItem("backlog-locale")).toBe("en");
	expect(text("Create release")).toBe(true);
	expect(document.querySelector("output")?.getAttribute("data-route")).toBe(path);
	expect(releaseRequests.some(({ method }) => method === "POST" || method === "PUT")).toBe(false);
});

it.each([404, 500])("switches language after a release read failure (%s) without rereading", async (status) => {
	respond = (path) => path === "/api/releases/REL-1" ? Response.json({ error: "Sample original diagnostic" }, { status }) : undefined;
	await render("/releases/REL-1");
	const alert = () => document.querySelector('[role="alert"]')?.textContent;
	expect(alert()).toContain(status === 404 ? "Релиз не найден." : "Sample original diagnostic");
	const before = [...releaseRequests];
	await switchReleaseLanguage("Язык интерфейса", "English");
	expect(alert()).toContain(status === 404 ? "Release not found." : "Sample original diagnostic");
	expect(alert()?.includes("Sample original diagnostic")).toBe(status === 500);
	expect(releaseRequests).toEqual(before);
});

it.each(["Релиз уже завершён.", "Sample route conflict"])("keeps the distinction between known and unknown 409 errors (%s)", async (diagnostic) => {
	respond = (path) => {
		if (path === "/api/releases/REL-1") return Response.json({ ...base, tasks: [] });
		if (path === "/api/releases/REL-1/complete") return Response.json({ error: diagnostic }, { status: 409 });
	};
	await render("/releases/REL-1");
	await click("Завершить релиз");
	const date = document.querySelector<HTMLInputElement>('input[name="date"]')!;
	await act(async () => setNativeInputValue(date, "2026-01-21"));
	await click("Подтвердить завершение");
	expect(document.querySelector('[role="alert"]')?.textContent).toContain(diagnostic);
	await switchReleaseLanguage("Язык интерфейса", "English");
	expect(document.querySelector('[role="alert"]')?.textContent).toContain(diagnostic === "Релиз уже завершён." ? "The release has already been completed." : diagnostic);
	expect(date.value).toBe("2026-01-21");
	expect(releaseRequests.filter(({ method }) => method === "POST")).toHaveLength(1);
});

it("retranslates an existing deployment URL error without sending the form", async () => {
	await render("/releases/new");
	const inputs = { project: "Sample project", deploymentUrl: "ftp://sample.test/example", plannedDate: "2026-01-21", description: "Sample description" };
	await act(async () => {
		for (const [name, value] of Object.entries(inputs)) setNativeInputValue(document.querySelector<HTMLInputElement | HTMLTextAreaElement>(`[name="${name}"]`)!, value);
	});
	await act(async () => document.querySelector("form")?.dispatchEvent(new window.Event("submit", { bubbles: true, cancelable: true })));
	expect(document.querySelector('[role="alert"]')?.textContent).toContain("Введите абсолютный URL выкатки");
	await switchReleaseLanguage("Язык интерфейса", "English");
	expect(document.querySelector('[role="alert"]')?.textContent).toContain("Enter an absolute HTTP or HTTPS deployment URL.");
	for (const [name, value] of Object.entries(inputs)) expect(document.querySelector<HTMLInputElement>(`[name="${name}"]`)?.value).toBe(value);
	expect(releaseRequests.filter(({ method }) => method === "POST")).toHaveLength(0);
});

it("keeps loading, failed and empty release lists distinct, and sorts by displayed date then ID", async () => {
	let answer: (response: Response) => void = () => {};
	respond = () =>
		new Promise<Response>((resolve) => {
			answer = resolve;
		});
	// Other App requests remain independent of the delayed release list.
	const delayed = respond;
	respond = (path) => (path === "/api/releases" ? delayed(path) : undefined);
	await render("/releases");
	expect(text("Загрузка релизов…")).toBe(true);
	expect(text("Релизов пока нет.")).toBe(false);
	await act(async () => answer(Response.json({ error: "Unreadable records" }, { status: 500 })));
	expect(document.querySelector('[role="alert"]')?.textContent).toContain("Unreadable records");
	expect(text("Релизов пока нет.")).toBe(false);
	respond = (path) => (path === "/api/releases" ? Response.json([]) : undefined);
	await click("Повторить");
	expect(text("Релизов пока нет.")).toBe(true);

	const completed: Release = {
		...base,
		id: "REL-3",
		status: "completed",
		completedDate: "2026-01-20",
		plannedDate: "2026-01-31",
	};
	const open = { ...base, id: "REL-2" };
	respond = (path) => (path === "/api/releases" ? Response.json([open, completed, base]) : undefined);
	await render("/releases?view=all");
	expect([...document.querySelectorAll('a[href^="/releases/REL-"]')].map((link) => link.getAttribute("href"))).toEqual([
		"/releases/REL-1",
		"/releases/REL-2",
		"/releases/REL-3",
	]);
	expect(text("Фактическая дата: 2026-01-20")).toBe(true);
	expect(text("2026-01-31")).toBe(false);
});

it("preserves create inputs on validation and API failure, adds a published task, and completes on the confirmed date", async () => {
	let detail: ReleaseDetail = { ...base, tasks: [] };
	const externalTask = { id: "TASK-3", title: "Added from CLI", status: "To Do" };
	const inputs: unknown[] = [];
	respond = (path, init) => {
		if (path === "/api/releases" && init?.method === "POST") {
			const body = JSON.parse(String(init.body));
			inputs.push(body);
			if (inputs.length === 1) return Response.json({ error: invalidMessage }, { status: 400 });
			detail = {
				...base,
				frontend: body.frontend,
				backend: body.backend,
				members: [{ id: primary.id, isTopLevel: true }],
				tasks: [primary],
			};
			return Response.json(detail, { status: 201 });
		}
		if (path === "/api/releases/REL-1") return Response.json(detail);
		if (path === "/api/releases/REL-1/tasks") {
			expect(JSON.parse(String(init?.body))).toEqual({ taskIds: [archived.id] });
			detail = {
				...detail,
				members: [...detail.members, { id: archived.id, isTopLevel: true }],
				tasks: [...detail.tasks, archived],
			};
			return Response.json(detail);
		}
		if (path === "/api/releases/REL-1/complete") {
			expect(JSON.parse(String(init?.body))).toEqual({ date: "2026-01-22" });
			detail = { ...detail, status: "completed", completedDate: "2026-01-22" };
			const { tasks: _tasks, ...completed } = detail;
			return Response.json(completed);
		}
	};
	await render("/releases");
	await click("Создать релиз");
	await click("Добавить компонент", document.querySelectorAll("fieldset fieldset")[0]);
	await click("Добавить компонент", document.querySelectorAll("fieldset fieldset")[1]);
	const setField = (name: string, value: string) => {
		document.querySelector<HTMLInputElement | HTMLTextAreaElement>(`[name="${name}"]`)!.value = value;
	};
	setField("project", base.project);
	setField("deploymentUrl", base.deploymentUrl);
	setField("description", base.description);
	setField("plannedDate", base.plannedDate);
	setField("frontend.name", "demo-ui");
	setField("frontend.tag", "2.0");
	setField("backend.name", "demo-api");
	setField("backend.tag", "3.0");
	setField("backend.rollback", "2.8");
	const search = document.querySelector<HTMLInputElement>('input[type="search"]')!;
	await act(async () => setNativeInputValue(search, "sample checkout"));
	expect(text("Archived receipt")).toBe(false);
	await checkTask("SMP-1");
	await click("Создать релиз");
	expect(text("Фронт, строка 1:")).toBe(true);
	expect(inputs).toHaveLength(0);
	setField("frontend.rollback", "1.9");
	await click("Создать релиз");
	expect(text(invalidMessage)).toBe(true);
	expect(text("Выбраны: TASK-1")).toBe(true);
	await click("Создать релиз");
	expect(inputs[1]).toEqual({
		project: base.project,
		deploymentUrl: base.deploymentUrl,
		description: base.description,
		plannedDate: base.plannedDate,
		frontend: [{ name: "demo-ui", tag: "2.0", rollback: "1.9" }],
		backend: [{ name: "demo-api", tag: "3.0", rollback: "2.8" }],
		taskIds: [primary.id],
	});
	expect(document.querySelector("h1")?.textContent).toBe(base.project);
	expect(text("TASK-1Sample checkoutTo Do")).toBe(true);
	expect(text("demo-api 3.0 (откат 2.8)")).toBe(true);
	await click("Добавить задачи");
	expect(document.querySelectorAll('input[type="checkbox"]')).toHaveLength(1);
	await checkTask("SMP-2");
	expect(text("Выбраны: TASK-2")).toBe(true);
	await click("Добавить выбранные");
	expect(text("TASK-2Archived receiptDone")).toBe(true);
	detail = {
		...detail,
		members: [...detail.members, { id: externalTask.id, isTopLevel: true }],
		tasks: [...detail.tasks, externalTask],
	};
	expect(text("Added from CLI")).toBe(false);
	await click("Завершить релиз");
	setField("date", "2026-01-22");
	await click("Подтвердить завершение");
	expect(text("Завершён")).toBe(true);
	expect(text("Фактическая дата: 2026-01-22")).toBe(true);
	expect(text("TASK-3Added from CLITo Do")).toBe(true);
	expect(text(base.plannedDate)).toBe(false);
	expect(control("Завершить релиз")).toBeUndefined();
	expect(control("Добавить задачи")).toBeUndefined();
	await render("/releases/REL-1");
	expect(text("Завершён")).toBe(true);
	expect(text("Archived receiptDone")).toBe(true);
});

it("shows the saved generation and an externally expanded composition together without reopening the release", async () => {
	let detail: ReleaseDetail = { ...base, members: [{ id: primary.id, isTopLevel: true }], tasks: [primary] };
	let finishRead: ((response: Response) => void) | undefined;
	respond = (path) => (path === "/api/releases/REL-1" ? Response.json(detail) : undefined);
	await render("/releases/REL-1");
	expect(text("Sample checkoutTo Do")).toBe(true);
	expect(text("Archived receipt")).toBe(false);
	detail = {
		...detail,
		members: [...detail.members, { id: archived.id, isTopLevel: true }],
		tasks: [...detail.tasks, archived],
	};
	respond = (path, init) => {
		if (path === "/api/releases/REL-1/generate") {
			expect(JSON.parse(String(init?.body))).toEqual({ kind: "checks" });
			detail = { ...detail, checks };
			return Response.json({ text: checks });
		}
		if (path === "/api/releases/REL-1") {
			return new Promise<Response>((resolve) => {
				finishRead = resolve;
			});
		}
	};
	await click("Сформировать шаги проверки");
	expect(text(checks)).toBe(false);
	await act(async () => finishRead?.(Response.json(detail)));
	expect(text(checks)).toBe(true);
	expect(text("TASK-2Archived receiptDone")).toBe(true);
});

it("keeps a lost generation response as an error and retries only a failed read after confirmed generation", async () => {
	let detail: ReleaseDetail = { ...base, members: [{ id: primary.id, isTopLevel: true }], tasks: [primary] };
	let failRead = false;
	let attempts = 0;
	respond = (path) => {
		if (path === "/api/releases/REL-1") {
			return failRead ? Response.json({ error: "Unreadable record" }, { status: 500 }) : Response.json(detail);
		}
		if (path === "/api/releases/REL-1/generate") {
			detail = { ...detail, log };
			if (++attempts === 1) return Promise.reject(new Error("Response lost"));
			return Response.json({ text: log });
		}
	};
	await render("/releases/REL-1");
	await click("Сформировать описание релиза");
	expect(text("Response lost")).toBe(true);
	expect(text(log)).toBe(false);
	expect(control("Скопировать релиз-лог")).toBeUndefined();

	failRead = true;
	await click("Сформировать описание релиза");
	expect(text("Unreadable record")).toBe(true);
	expect(text(log)).toBe(false);
	expect(text("Sample checkout")).toBe(false);
	expect(control("Сформировать описание релиза")).toBeUndefined();
	failRead = false;
	await click("Повторить");
	expect(text(log)).toBe(true);
	expect(text("Sample checkoutTo Do")).toBe(true);
	expect(attempts).toBe(2);
});

it("copies exact generated text and prompt, and a 422 clears only the requested block", async () => {
	let detail: ReleaseDetail = {
		...base,
		status: "completed",
		completedDate: "2026-01-22",
		log,
		members: [primary.id, archived.id, "TASK-3", "TASK-4"].map((id) => ({ id, isTopLevel: true })),
		tasks: [
			primary,
			archived,
			{ id: "TASK-3", title: "Table view", status: "Done" },
			{ id: "TASK-4", title: null, status: null },
		],
	};
	let checksAttempt = 0;
	respond = (path, init) => {
		if (path === "/api/releases/REL-1") return Response.json(detail);
		if (path !== "/api/releases/REL-1/generate") return;
		const { kind } = JSON.parse(String(init?.body));
		if (kind === "checks" && checksAttempt++ === 0) {
			detail = { ...detail, checks };
			return Response.json({ text: checks });
		}
		detail = { ...detail, [kind]: null };
		return Response.json(
			kind === "checks"
				? { error: "Не хватает шагов проверки", taskIds: ["TASK-2", "TASK-3"], unavailableTaskIds: ["TASK-4"], prompt }
				: { error: "Нет Jira-снимков", taskIds: ["TASK-1"] },
			{ status: 422 },
		);
	};
	await render("/releases/REL-1");
	expect(text("TASK-4Карточка недоступна")).toBe(true);
	expect(text("Шаги проверки ещё не сформированы.")).toBe(true);
	await click("Скопировать релиз-лог");
	await click("Сформировать шаги проверки");
	await click("Скопировать шаги проверки");
	expect(clipboard.mock.calls).toEqual([[log], [checks]]);
	await click("Сформировать шаги проверки");
	expect(text(checks)).toBe(false);
	expect(control("Скопировать шаги проверки")).toBeUndefined();
	expect(text("Нет шагов проверки: TASK-2, TASK-3")).toBe(true);
	expect(text("Недоступные задачи: TASK-4")).toBe(true);
	expect(text(log)).toBe(true);
	await click("Скопировать промпт");
	expect(clipboard.mock.calls.at(-1)).toEqual([prompt]);
	// A pre-existing checks block reloaded from disk remains when the log fails instead.
	detail = { ...detail, checks };
	await render("/releases/REL-1?reload=1");
	await click("Сформировать описание релиза");
	expect(text(log)).toBe(false);
	expect(control("Скопировать релиз-лог")).toBeUndefined();
	expect(text("Нет Jira-снимка: TASK-1")).toBe(true);
	expect(text(checks)).toBe(true);
	expect(control("Скопировать промпт")).toBeUndefined();
});

it("aggregates completed releases by actual day, including repeated top-level IDs and zero dates", async () => {
	const rootMember = { id: "TASK-1", isTopLevel: true };
	const subtask = { id: "TASK-1.1", isTopLevel: false };
	const completed = { ...base, status: "completed" as const, completedDate: "2026-01-25" };
	const releases: Release[] = [
		{ ...completed, members: [rootMember, subtask] },
		{ ...completed, id: "REL-2", members: [rootMember], plannedDate: "2026-01-23" },
		{ ...base, id: "REL-3", members: [rootMember], plannedDate: "2026-01-25" },
		{ ...completed, id: "REL-4", members: [subtask], completedDate: "2026-01-20" },
	];
	respond = (path) => (path === "/api/releases" ? Response.json(releases) : undefined);
	await render("/");
	const chart = document.querySelector('[aria-label="Задачи в релизах"]');
	const dataRows = (scope: Element) => [...scope.querySelectorAll("tbody td")].map((cell) => cell.textContent);
	const dataHeaders = (scope: Element) => [...scope.querySelectorAll("thead th")].map((cell) => cell.textContent);
	const dataBeforeLanguageSwitch = dataRows(chart!);
	expect(dataHeaders(chart!)).toEqual(["Фактическая дата", "Число включений"]);
	expect(dataBeforeLanguageSwitch).toEqual(["2026-01-20", "0", "2026-01-25", "2"]);
	expect([...chart!.querySelectorAll('[role="img"]')].map((node) => node.getAttribute("aria-label"))).toEqual([
		"2026-01-20: включений задач: 0",
		"2026-01-25: включений задач: 2",
	]);
	await switchReleaseLanguage("Язык интерфейса", "English");
	const englishChart = document.querySelector('[aria-label="Tasks in releases"]');
	expect(dataHeaders(englishChart!)).toEqual(["Actual date", "Task inclusions"]);
	expect(dataRows(englishChart!)).toEqual(dataBeforeLanguageSwitch);
	expect([...englishChart!.querySelectorAll('[role="img"]')].map((node) => node.getAttribute("title"))).toEqual([
		"2026-01-20: 0 task inclusions", "2026-01-25: 2 task inclusions",
	]);
	await switchReleaseLanguage("Interface language", "Русский");
	respond = (path) => (path === "/api/releases" ? Response.json([releases[2]]) : undefined);
	await render("/?reload=1");
	expect(text("Завершённых релизов пока нет.")).toBe(true);
	respond = (path) =>
		path === "/api/releases" ? Response.json({ error: "Unreadable records" }, { status: 500 }) : undefined;
	await render("/?reload=2");
	expect(text("Не удалось загрузить данные релизов: Unreadable records")).toBe(true);
	expect(text("Завершённых релизов пока нет.")).toBe(false);
});

it("does not expose release routes or navigation in a static export or workspace", async () => {
	await render("/releases", "export");
	expect(control("Релизы")).toBeUndefined();
	expect(control("Создать релиз")).toBeUndefined();
	await render("/", "workspace");
	expect(control("Релизы")).toBeUndefined();
	expect(text("Задачи в релизах")).toBe(false);
	expect(releaseRequests).toEqual([]);
});
