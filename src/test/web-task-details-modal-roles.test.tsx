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

function setupModal(onSaved?: () => void | Promise<void>) {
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
							onSaved={onSaved}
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
		const outcome = failure;
		await pendingWrite;
		if (outcome === "validation") {
			return Response.json({ error: "Поле «Тестировщик» должно содержать однострочный текст или null.", field: "taskTester" }, { status: 400 });
		}
		if (outcome === "write") return Response.json({ error: "Не удалось записать карточку." }, { status: 500 });
		const roles: Partial<Task> = {};
		for (const [field] of fields) {
			const role = field in body ? body[field] : stored[field];
			roles[field] = role?.trim() || null;
		}
		stored = { ...stored, ...body, ...roles };
		if (outcome === "lost") throw new TypeError("Network connection interrupted");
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

const chipInput = (container: HTMLElement, field: RoleField | "assignee") => {
	const input = container.querySelector<HTMLInputElement>(`#chip-input-${field}`);
	if (!input) throw new Error(`Missing chip input: ${field}`);
	return input;
};

const roleView = (container: HTMLElement) =>
	fields.map(([field]) => {
		const input = chipInput(container, field);
		return [input.labels?.[0]?.textContent, input.parentElement?.textContent];
	});

const change = (input: HTMLInputElement, value: string) => act(async () => setNativeInputValue(input, value));

const press = (input: HTMLInputElement, key: string, isComposing = false) =>
	act(async () => {
		input.focus();
		input.dispatchEvent(new window.KeyboardEvent("keydown", { key, isComposing, bubbles: true, cancelable: true }));
	});

const clickLabel = (container: HTMLElement, label: string) => {
	const button = container.querySelector<HTMLButtonElement>(`button[aria-label="${label}"]`);
	if (!button) throw new Error(`Missing button: ${label}`);
	return act(async () => button.click());
};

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
	it("assigns, replaces and clears each role inline without resending the rest of the task", async () => {
		const { writes } = mockTaskWire();
		const { container, render } = setupModal();
		await render(legacyTask);
		const expected: Array<string | null> = fields.map(() => null);
		const reopenAndCheck = async () => {
			await render(undefined, false);
			await render(await apiClient.fetchTask(legacyTask.id));
			expect(roleView(container)).toEqual(fields.map(([, label], index) => [label, expected[index] ?? "Не назначен"]));
			checkFixture(container);
		};

		for (const [index, [field]] of fields.entries()) {
			const before = writes.length;
			const input = chipInput(container, field);
			const value = `Demo ${index}, One`;
			await change(input, `  ${value}  `);
			await press(input, ",");
			await press(input, "Enter", true);
			expect(writes).toHaveLength(before);
			await press(input, "Enter");
			expect(writes.slice(before)).toEqual([{ method: "PUT", body: { [field]: value } }]);
			expected[index] = value;
			await reopenAndCheck();
		}
		for (const [index, [field]] of fields.entries()) {
			const before = writes.length;
			const input = chipInput(container, field);
			await change(input, expected[index] as string);
			await press(input, "Enter");
			expect(writes).toHaveLength(before);
			const replacement = `@replacement-${index}`;
			await change(input, replacement);
			await press(input, "Enter");
			expect(writes.slice(before)).toEqual([{ method: "PUT", body: { [field]: replacement } }]);
			expected[index] = replacement;
			await reopenAndCheck();
		}
		await click(container, "Edit");
		for (const [index, [field]] of fields.entries()) expect(roleInput(container, field).value).toBe(expected[index] as string);
		await click(container, "Cancel");
		for (const [index, [field, label]] of fields.entries()) {
			const before = writes.length;
			await clickLabel(container, `Очистить роль «${label}»`);
			expect(writes.slice(before)).toEqual([{ method: "PUT", body: { [field]: null } }]);
			expected[index] = null;
			await reopenAndCheck();
		}
	});

	it("keeps the confirmed value while writing, then uses the response instead of a stale refresh", async () => {
		const original = { ...legacyTask, taskTester: "@previous" };
		const { promise, resolve } = Promise.withResolvers<void>();
		const { writes } = mockTaskWire(original, promise);
		let refreshes = 0;
		const { container, render } = setupModal(() => { refreshes++; });
		await render(original);
		const input = chipInput(container, "taskTester");
		await change(input, "@new-tester");
		await press(input, "Enter");
		expect(roleView(container)[3]).toEqual(["Тестировщик", "@previous"]);
		expect(input.disabled).toBe(true);
		expect(refreshes).toBe(0);
		await press(input, "Enter");
		expect(writes).toHaveLength(1);
		await act(async () => resolve());
		expect(refreshes).toBe(1);
		await render({ ...original });
		expect(roleView(container)[3]).toEqual(["Тестировщик", "@new-tester"]);
		await click(container, "Edit");
		expect(roleInput(container, "taskTester").value).toBe("@new-tester");
	});

	it("shows inline failures without confirming the edit or replaying a lost response", async () => {
		const original = { ...legacyTask, taskTester: "@previous" };
		const { writes, failWith } = mockTaskWire(original);
		const { container, render } = setupModal();
		await render(original);
		failWith("write");
		await clickLabel(container, "Очистить роль «Тестировщик»");
		expect(container.querySelector('[role="alert"]')?.textContent).toBe("Не удалось записать карточку.");
		expect(roleView(container)[3]).toEqual(["Тестировщик", "@previous"]);
		expect((await apiClient.fetchTask(original.id)).taskTester).toBe("@previous");

		failWith("lost");
		const input = chipInput(container, "taskTester");
		await change(input, "@written");
		await press(input, "Enter");
		expect(writes).toEqual([
			{ method: "PUT", body: { taskTester: null } },
			{ method: "PUT", body: { taskTester: "@written" } },
		]);
		expect(container.querySelector('[role="alert"]')?.textContent).toContain("откройте карточку заново");
		const persisted = await apiClient.fetchTask(original.id);
		await render(persisted);
		expect(roleView(container)[3]).toEqual(["Тестировщик", "@previous"]);
		await render(undefined, false);
		await render(persisted);
		expect(container.querySelector('[role="alert"]')).toBeNull();
		expect(roleView(container)[3]).toEqual(["Тестировщик", "@written"]);
	});

	it("ignores a late response from a previous card and does not edit read-only roles", async () => {
		const { promise, resolve } = Promise.withResolvers<void>();
		const { writes } = mockTaskWire(legacyTask, promise);
		const { container, render } = setupModal();
		await render(legacyTask);
		const author = chipInput(container, "taskAuthor");
		await change(author, "@one");
		await press(author, "Enter");
		await render({ ...legacyTask, id: "BACK-2", source: "archived", taskAuthor: "@other" });
		const readOnlyAuthor = chipInput(container, "taskAuthor");
		expect(readOnlyAuthor.disabled).toBe(true);
		await press(readOnlyAuthor, "Enter");
		await act(async () => resolve());
		expect(roleView(container)[0]).toEqual(["Автор задачи", "@other"]);
		expect(writes).toHaveLength(1);
	});

	it("still saves multiple Assignees with Enter without changing roles", async () => {
		const original = { ...legacyTask, taskDeveloper: "@developer" };
		const { writes } = mockTaskWire(original);
		const { container, render } = setupModal();
		await render(original);
		const assignee = chipInput(container, "assignee");
		await change(assignee, "@second");
		await press(assignee, "Enter");
		await clickLabel(container, "Remove @demo-owner");
		expect(writes).toEqual([
			{ method: "PUT", body: { assignee: ["@demo-owner", "@second"] } },
			{ method: "PUT", body: { assignee: ["@second"] } },
		]);
		await render(undefined, false);
		await render(await apiClient.fetchTask(original.id));
		expect(roleView(container)[2]).toEqual(["Разработчик", "@developer"]);
		expect(container.querySelector('button[aria-label="Remove @second"]')).not.toBeNull();
	});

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
