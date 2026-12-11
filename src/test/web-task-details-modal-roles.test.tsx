import { afterEach, describe, expect, it } from "bun:test";
import { JSDOM } from "jsdom";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { MemoryRouter } from "react-router-dom";
import type { Task } from "../types/index.ts";
import { TaskDetailsModal } from "../web/components/TaskDetailsModal";
import { ThemeProvider } from "../web/contexts/ThemeContext";
import { apiClient } from "../web/lib/api";
import { setNativeInputValue } from "./react-dom-input.ts";

const fields = [
	["taskAuthor", "Автор задачи"],
	["taskAnalyst", "Аналитик"],
	["taskDeveloper", "Разработчик"],
	["taskTester", "Тестировщик"],
] as const;
type RoleField = (typeof fields)[number][0];

const legacyTask: Task = {
	id: "BACK-1",
	title: "Example task",
	status: "To Do",
	assignee: ["@demo-owner"],
	createdDate: "2026-08-09",
	labels: ["demo-label"],
	dependencies: [],
	description: "Keep the existing description.",
	acceptanceCriteriaItems: [{ index: 1, checked: true, text: "Keep the existing criterion" }],
};

let root: Root | undefined;
let dom: JSDOM | undefined;
const originalFetch = globalThis.fetch;

afterEach(() => {
	if (root) act(() => root?.unmount());
	root = undefined;
	dom?.window.close();
	dom = undefined;
	globalThis.fetch = originalFetch;
});

function setupModal() {
	dom = new JSDOM("<!doctype html><html><body><div id='root'></div></body></html>", { url: "http://localhost" });
	const window = dom.window as unknown as Window & typeof globalThis;
	Object.assign(globalThis, {
		IS_REACT_ACT_ENVIRONMENT: true,
		window,
		document: window.document,
		navigator: window.navigator,
		localStorage: window.localStorage,
		Element: window.Element,
		HTMLElement: window.HTMLElement,
		HTMLInputElement: window.HTMLInputElement,
		HTMLTextAreaElement: window.HTMLTextAreaElement,
		requestAnimationFrame: (callback: FrameRequestCallback) => window.setTimeout(callback, 0),
		cancelAnimationFrame: (handle: number) => window.clearTimeout(handle),
	});
	window.matchMedia = () => ({ matches: false, addEventListener() {}, removeEventListener() {} }) as unknown as MediaQueryList;
	const container = document.getElementById("root") as HTMLElement;
	root = createRoot(container);
	let closeCount = 0;
	const render = (task?: Task, isOpen = true) =>
		act(async () => {
			root?.render(
				<MemoryRouter>
					<ThemeProvider>
						<TaskDetailsModal
							task={task}
							isOpen={isOpen}
							onClose={() => {
								closeCount += 1;
							}}
							defaultAssignee={legacyTask.assignee}
							onSubmit={async (payload) => {
								await apiClient.createTask(payload as Parameters<typeof apiClient.createTask>[0]);
							}}
						/>
					</ThemeProvider>
				</MemoryRouter>,
			);
		});
	return { container, render, closeCount: () => closeCount };
}

function mockTaskWire(initial = legacyTask, pendingWrite?: Promise<void>) {
	const writes: Array<{ method: string; body: Partial<Task> }> = [];
	let stored = initial;
	let failure: "validation" | "write" | "lost" | undefined;
	globalThis.fetch = (async (url, init) => {
		if (url === "/api/statuses") return Response.json(["To Do", "In Progress", "Done"]);
		const method = init?.method ?? "GET";
		if (method === "GET") return Response.json(stored);
		const body = JSON.parse(String(init?.body)) as Partial<Task>;
		writes.push({ method, body });
		if (failure === "validation") {
			return Response.json({ error: "Поле «Тестировщик» должно содержать однострочный текст или null.", field: "taskTester" }, { status: 400 });
		}
		if (failure === "write") return Response.json({ error: "Не удалось записать карточку." }, { status: 500 });
		await pendingWrite;
		const roles: Partial<Task> = {};
		for (const [field] of fields) {
			const role = field in body ? body[field] : stored[field];
			roles[field] = role?.trim() || null;
		}
		stored = { ...stored, ...body, ...roles };
		if (failure === "lost") throw new TypeError("Network connection interrupted");
		return Response.json(stored, { status: method === "POST" ? 201 : 200 });
	}) as typeof globalThis.fetch;
	return {
		writes,
		failWith: (mode?: typeof failure) => {
			failure = mode;
		},
	};
}

const roleInput = (container: HTMLElement, field: RoleField) => {
	const input = container.querySelector<HTMLInputElement>(`input[name="${field}"]`);
	expect(input).not.toBeNull();
	return input as HTMLInputElement;
};

const rolePayload = (body: Partial<Task> = {}): Partial<Task> =>
	Object.fromEntries(fields.filter(([field]) => field in body).map(([field]) => [field, body[field]]));

const roleView = (container: HTMLElement) =>
	Array.from(container.querySelectorAll('section[aria-label="Роли участников"] dl > div'), (row) => [
		row.querySelector("dt")?.textContent,
		row.querySelector("dd")?.textContent,
	]);

const change = (input: HTMLInputElement, value: string) => act(async () => setNativeInputValue(input, value));

const click = (container: HTMLElement, title: string) => {
	const button = container.querySelector<HTMLButtonElement>(`button[title="${title}"]`);
	expect(button).not.toBeNull();
	return act(async () => button?.click());
};

const checkFixture = (container: HTMLElement) => {
	expect(container.textContent).toContain(legacyTask.description as string);
	expect(container.textContent).toContain("Keep the existing criterion");
	expect(container.querySelector('button[aria-label="Remove @demo-owner"]')).not.toBeNull();
	expect(container.querySelector('button[aria-label="Remove demo-label"]')).not.toBeNull();
};

describe("Task participant roles in the browser", () => {
	it("omits blank roles on creation and keeps the modal pending until the server confirms the save", async () => {
		const { promise, resolve } = Promise.withResolvers<void>();
		const { writes } = mockTaskWire(legacyTask, promise);
		const { container, render, closeCount } = setupModal();
		await render();
		const title = container.querySelector<HTMLInputElement>('input[placeholder="Enter task title"]') as HTMLInputElement;
		await change(title, "New task without role assignments");
		await change(roleInput(container, "taskAnalyst"), "   ");
		await click(container, "Save");
		expect(closeCount()).toBe(0);
		expect(rolePayload(writes[0]?.body)).toEqual({});
		expect(roleInput(container, "taskAnalyst").disabled).toBe(true);
		expect(container.querySelector<HTMLButtonElement>('button[title="Save"]')?.disabled).toBe(true);
		await click(container, "Save");
		expect(writes).toHaveLength(1);
		await act(async () => resolve());
		expect(closeCount()).toBe(1);
	});

	it("creates, reopens and edits all four fields without resending untouched roles", async () => {
		const { writes } = mockTaskWire();
		const { container, render, closeCount } = setupModal();
		await render();
		const values = ["@author", "  Demo   Analyst  ", "@developer", "@tester"];
		for (const [index, [field, label]] of fields.entries()) {
			const input = roleInput(container, field);
			expect(input.labels?.[0]?.textContent).toBe(label);
			expect(input.value).toBe("");
			await change(input, values[index] as string);
		}
		const title = container.querySelector<HTMLInputElement>('input[placeholder="Enter task title"]') as HTMLInputElement;
		await change(title, "New task with role assignments");
		await click(container, "Save");
		expect(closeCount()).toBe(1);
		expect(writes[0]?.method).toBe("POST");
		expect(rolePayload(writes[0]?.body)).toEqual({
			taskAuthor: "@author", taskAnalyst: "  Demo   Analyst  ", taskDeveloper: "@developer", taskTester: "@tester",
		});
		expect(writes[0]?.body.assignee).toEqual(legacyTask.assignee);

		await render(await apiClient.fetchTask(legacyTask.id));
		expect(roleView(container)).toEqual(fields.map(([, label], index) => [label, values[index]?.trim()]));
		await click(container, "Edit");
		for (const [index, [field]] of fields.entries()) expect(roleInput(container, field).value).toBe(values[index]?.trim() as string);
		await change(roleInput(container, "taskAnalyst"), "@new-analyst");
		await click(container, "Save");
		expect(writes[1]?.method).toBe("PUT");
		expect(rolePayload(writes[1]?.body)).toEqual({ taskAnalyst: "@new-analyst" });
		expect(roleView(container)[1]).toEqual(["Аналитик", "@new-analyst"]);

		await render(await apiClient.fetchTask(legacyTask.id));
		await click(container, "Edit");
		await change(roleInput(container, "taskTester"), "   ");
		await click(container, "Save");
		expect(rolePayload(writes[2]?.body)).toEqual({ taskTester: null });
		await render(undefined, false);
		await render(await apiClient.fetchTask(legacyTask.id));
		expect(roleView(container)).toEqual([
			["Автор задачи", "@author"], ["Аналитик", "@new-analyst"], ["Разработчик", "@developer"], ["Тестировщик", "Не назначен"],
		]);
		expect(container.querySelector('button[aria-label="Remove @demo-owner"]')).not.toBeNull();
	});

	it("opens a legacy task with empty roles, preserving its fixture on an unrelated edit", async () => {
		const { writes } = mockTaskWire();
		const { container, render } = setupModal();
		await render(legacyTask);
		expect(roleView(container)).toEqual(fields.map(([, label]) => [label, "Не назначен"]));
		checkFixture(container);
		await click(container, "Edit");
		for (const [field] of fields) expect(roleInput(container, field).value).toBe("");
		const title = Array.from(container.querySelectorAll("input")).find((input) => input.value === legacyTask.title);
		expect(title).toBeDefined();
		await change(title as HTMLInputElement, "Renamed legacy task");
		await click(container, "Save");
		expect(writes[0]?.body.title).toBe("Renamed legacy task");
		expect(rolePayload(writes[0]?.body)).toEqual({});
		await render(await apiClient.fetchTask(legacyTask.id));
		expect(roleView(container)).toEqual(fields.map(([, label]) => [label, "Не назначен"]));
		checkFixture(container);
	});

	it("retains input on rejected saves and warns to reopen if a write succeeded but the response was lost", async () => {
		const original = { ...legacyTask, taskTester: "@previous" };
		const { writes, failWith } = mockTaskWire(original);
		const { container, render, closeCount } = setupModal();
		await render(original);
		await click(container, "Edit");
		await change(roleInput(container, "taskTester"), "@pending");

		failWith("validation");
		await click(container, "Save");
		expect(container.querySelector('[role="alert"]')?.textContent).toContain("Поле «Тестировщик»");
		expect(roleInput(container, "taskTester").getAttribute("aria-invalid")).toBe("true");
		expect(roleInput(container, "taskTester").value).toBe("@pending");

		failWith("write");
		await click(container, "Save");
		expect(container.querySelector('[role="alert"]')?.textContent).toBe("Не удалось записать карточку.");
		expect(roleInput(container, "taskTester").value).toBe("@pending");
		expect((await apiClient.fetchTask(legacyTask.id)).taskTester).toBe("@previous");

		failWith("lost");
		await click(container, "Save");
		expect(writes).toHaveLength(3);
		expect(closeCount()).toBe(0);
		expect(container.querySelector('[role="alert"]')?.textContent).toContain("откройте карточку заново");
		expect(roleInput(container, "taskTester").value).toBe("@pending");
		const persisted = await apiClient.fetchTask(legacyTask.id);
		await render(persisted); // A background refresh must not dismiss the recovery prompt.
		expect(container.querySelector('[role="alert"]')?.textContent).toContain("откройте карточку заново");
		await render(undefined, false);
		await render(persisted);
		expect(roleView(container)[3]).toEqual(["Тестировщик", "@pending"]);
		checkFixture(container);
	});
});
