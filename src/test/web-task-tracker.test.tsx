import { afterEach, expect, it, spyOn } from "bun:test";
import { JSDOM } from "jsdom";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { MemoryRouter, useLocation } from "react-router-dom";
import type { TrackerSnapshot } from "../core/task-tracker.ts";
import TrackerPage from "../web/components/TrackerPage.tsx";
import { ProjectProvider } from "../web/contexts/ProjectContext.tsx";
import { ApiError, apiClient } from "../web/lib/api.ts";

const globals = ["window", "document", "navigator", "localStorage", "IS_REACT_ACT_ENVIRONMENT"];
const saved = new Map(globals.map((name) => [name, Object.getOwnPropertyDescriptor(globalThis, name)]));
let dom: JSDOM | undefined;
let root: Root | undefined;

afterEach(() => {
	act(() => root?.unmount());
	root = undefined;
	dom?.window.close();
	for (const [name, descriptor] of saved) {
		if (descriptor) Object.defineProperty(globalThis, name, descriptor);
		else Reflect.deleteProperty(globalThis, name);
	}
});

async function render() {
	dom = new JSDOM("<div id='root'></div>", { url: "http://localhost/tracker" });
	Object.defineProperty(globalThis, "IS_REACT_ACT_ENVIRONMENT", { configurable: true, value: true });
	Object.defineProperty(globalThis, "window", { configurable: true, value: dom.window });
	Object.defineProperty(globalThis, "document", { configurable: true, value: dom.window.document });
	Object.defineProperty(globalThis, "navigator", { configurable: true, value: dom.window.navigator });
	Object.defineProperty(globalThis, "localStorage", { configurable: true, value: dom.window.localStorage });
	const container = document.getElementById("root");
	if (!container) throw new Error("Missing test root.");
	root = createRoot(container);
	await act(async () => root?.render(
		<MemoryRouter initialEntries={["/tracker"]}>
			<RouteProbe />
			<ProjectProvider config={{
				projectName: "Sample board", statuses: ["Outline", "UAT", "Done"], labels: [], dateFormat: "yyyy-mm-dd",
				boardProjects: [{ key: "alpha", name: "Sample Alpha", code: "ALP" }],
			}}>
				<TrackerPage />
			</ProjectProvider>
		</MemoryRouter>,
	));
	return container;
}

function RouteProbe() {
	const { pathname, search, hash } = useLocation();
	return <output data-route={`${pathname}${search}${hash}`} />;
}

function labelInput(container: HTMLElement, label: string) {
	const input = [...container.querySelectorAll("label")]
		.find((candidate) => candidate.textContent?.trim() === label)?.querySelector("input");
	if (!input) throw new Error(`Missing input: ${label}`);
	return input;
}

function trackerPanel(container: HTMLElement, title: string) {
	const section = container.querySelector(`section[aria-label="${title}"]`);
	const button = section?.querySelector<HTMLButtonElement>(`button[aria-label="${title}"][type="button"]`);
	const body = document.getElementById(button?.getAttribute("aria-controls") ?? "");
	const count = document.getElementById(button?.getAttribute("aria-describedby") ?? "");
	if (!section || !button || !body || !count || !section.contains(body)) throw new Error(`Missing tracker panel: ${title}`);
	return { section, button, body, count, toggle: () => act(async () => button.click()) };
}

it("hides Done in both lists, intersects stage with an OR of roles, and uses masked labels with canonical links", async () => {
	const base = { projectKey: "alpha", done: false, followed: true, responsible: "@sample-a \\ @sample-b", rowToken: "fixture-token" };
	const mine: Extract<TrackerSnapshot, { login: string }>["mine"] = [
		{ ...base, id: "SAMPLE-1.1", title: "One", status: "Outline", stage: "Analysis", substage: "Explore", roles: ["taskAuthor", "taskAnalyst"] },
		{ ...base, id: "SAMPLE-2", title: "Two", status: "UAT", stage: "UAT", roles: ["taskDeveloper"] },
		{ ...base, id: "SAMPLE-3", title: "Three", status: "Outline", stage: "Analysis", roles: ["taskTester"] },
		{ ...base, id: "SAMPLE-4", title: "Four", status: "Done", stage: "Done", roles: ["assignee"], done: true },
	];
	const sync = spyOn(apiClient, "syncTracker").mockResolvedValue({ login: "@sample-a", context: "old", mine, followed: mine });
	try {
		const container = await render();
		const minePanel = trackerPanel(container, "My tasks");
		const followedPanel = trackerPanel(container, "Followed tasks");
		const { section: mineSection } = minePanel;
		const { section: followedSection } = followedPanel;
		const shown = (section: Element) => [...section.querySelectorAll("li a span")].map((span) => span.textContent);
		const counts = () => [minePanel.count.textContent, followedPanel.count.textContent];
		for (const panel of [minePanel, followedPanel]) {
			expect(panel.button.getAttribute("aria-expanded")).toBe("true");
			expect(panel.body.hidden).toBe(false);
		}
		expect(counts()).toEqual(["3", "3"]);
		for (const section of [mineSection, followedSection]) {
			expect(shown(section)).toEqual(["ALP-1.1", "ALP-2", "ALP-3"]);
			expect(section.querySelector("li a")?.getAttribute("href")).toMatch(/^\/(board|tasks)\/sample-1\.1\b/i);
			expect(section.querySelector("li")?.textContent).toContain("Analysis / Explore (Outline) · @sample-a \\ @sample-b");
		}
		await act(async () => labelInput(container, "Show Done").click());
		expect(counts()).toEqual(["4", "4"]);
		for (const section of [mineSection, followedSection]) expect(shown(section)).toContain("ALP-4");
		await act(async () => labelInput(container, "Author").click());
		await act(async () => labelInput(container, "Developer").click());
		expect(shown(mineSection)).toEqual(["ALP-1.1", "ALP-2"]);
		const select = container.querySelector("select");
		if (!select || !dom) throw new Error("Missing stage filter.");
		const event = new dom.window.Event("change", { bubbles: true });
		await act(async () => { select.value = "Analysis"; select.dispatchEvent(event); });
		expect(shown(mineSection)).toEqual(["ALP-1.1"]);
		expect(shown(followedSection)).toHaveLength(4);
		minePanel.button.focus();
		await minePanel.toggle();
		expect(minePanel.button.getAttribute("aria-expanded")).toBe("false");
		expect(minePanel.body.hidden).toBe(true);
		expect(minePanel.body.querySelector("select, input, button, a")).toBeNull();
		expect(document.activeElement).toBe(minePanel.button);
		expect(shown(followedSection)).toHaveLength(4);
		await followedPanel.toggle();
		expect(followedPanel.button.getAttribute("aria-expanded")).toBe("false");
		expect(followedPanel.body.hidden).toBe(true);
		expect(followedPanel.body.querySelector("input, button, a")).toBeNull();
		expect(counts()).toEqual(["1", "4"]);
		await act(async () => labelInput(container, "Show Done").click());
		expect(counts()).toEqual(["1", "3"]);
		await followedPanel.toggle();
		expect(shown(followedSection)).toHaveLength(3);
		expect(minePanel.body.hidden).toBe(true);
		await minePanel.toggle();
		expect(minePanel.body.querySelector("select")?.value).toBe("Analysis");
		expect(labelInput(minePanel.body, "Author").checked).toBe(true);
		expect(labelInput(minePanel.body, "Developer").checked).toBe(true);
		expect(shown(mineSection)).toEqual(["ALP-1.1"]);
		expect(sync.mock.calls).toEqual([[]]);
		await act(async () => mineSection.querySelector<HTMLButtonElement>("li button")?.click());
		expect(sync).toHaveBeenLastCalledWith({ taskId: "SAMPLE-1.1", follow: false, context: "old", rowToken: base.rowToken });
	} finally {
		sync.mockRestore();
	}
});

it("refreshes a replaced row after a conflict without replaying the old unfollow", async () => {
	const old = { id: "SAMPLE-1", title: "Sample old row", status: "Outline", stage: "Analysis", done: false, followed: true,
		responsible: "@sample-a", roles: ["assignee"] as const, rowToken: "old-generation" };
	const row = { ...old, roles: [...old.roles] };
	const sync = spyOn(apiClient, "syncTracker").mockResolvedValueOnce({ login: "@sample-a", context: "same-context", mine: [row], followed: [row] });
	try {
		const container = await render();
		const newRow = { ...row, title: "Sample replacement", rowToken: "new-generation" };
		sync.mockRejectedValueOnce(new ApiError("Refresh the tracker before changing a subscription.", 409))
			.mockResolvedValueOnce({ login: "@sample-a", context: "same-context", mine: [newRow], followed: [newRow] });
		await act(async () => container.querySelector<HTMLButtonElement>("li button")?.click());
		expect(sync.mock.calls).toEqual([[], [{ taskId: row.id, follow: false, context: "same-context", rowToken: row.rowToken }], []]);
		expect(container.textContent).not.toContain(row.title);
		expect(container.textContent).toContain(newRow.title);
		expect(container.querySelector('[aria-label="Followed tasks"] li button')?.textContent).toBe("Unfollow");
		expect(container.querySelector('[role="alert"]')?.textContent).toContain("Review the refreshed list");
	} finally {
		sync.mockRestore();
	}
});

it("shows the local login hint without exposing either list when identity is not confirmed", async () => {
	const sync = spyOn(apiClient, "syncTracker").mockResolvedValue({ login: null });
	try {
		const container = await render();
		expect(container.textContent).toContain("--tracker-login");
		expect(container.querySelector("section")).toBeNull();
		expect(container.querySelector("form")).toBeNull();
	} finally {
		sync.mockRestore();
	}
});

it("keeps canonical task and history navigation after reopening either panel", async () => {
	const base = { projectKey: "alpha", status: "Draft", stage: "Analysis", done: false, followed: true, responsible: "" };
	const sync = spyOn(apiClient, "syncTracker").mockResolvedValue({ login: "@sample-a", context: "old",
		mine: [{ ...base, id: "DRAFT-1", title: "One", roles: ["taskAuthor"] }],
		followed: [{ ...base, id: "SAMPLE-2", title: "Two", roles: [] }],
	});
	try {
		const container = await render();
		for (const [label, id, mask] of [["My tasks", "DRAFT-1", "ALP-1"], ["Followed tasks", "SAMPLE-2", "ALP-2"]] as const) {
			const panel = trackerPanel(container, label);
			await panel.toggle();
			await panel.toggle();
			const link = panel.body.querySelector<HTMLAnchorElement>("li a");
			expect(link?.getAttribute("href")).toMatch(new RegExp(`^/(board|tasks)/${id}\\b`, "i"));
			expect(link?.textContent).toContain(mask);
			await act(async () => link?.click());
			expect(container.querySelector("output")?.getAttribute("data-route")).toBe(`/tracker?task=${id}`);
			const menu = panel.body.querySelector<HTMLButtonElement>('button[aria-label="More actions"]');
			if (!menu) throw new Error("Missing row menu");
			await act(async () => menu.click());
			const item = container.querySelector<HTMLButtonElement>('[role="menuitem"]');
			if (!item) throw new Error("Missing history action");
			expect(item.textContent?.trim()).toBe("Task history");
			await act(async () => item.click());
			expect(container.querySelector("output")?.getAttribute("data-route")).toBe(`/tracker?task=${id}#history`);
		}
	} finally {
		sync.mockRestore();
	}
});

it("keeps panel state and form input on refresh, and clears a missing stage after a stale context", async () => {
	const base = { id: "SAMPLE-1", title: "One", status: "Outline", done: false, followed: true, responsible: "", roles: [] };
	const sync = spyOn(apiClient, "syncTracker").mockResolvedValue({ login: "@sample-a", context: "old", mine: [{ ...base, stage: "Analysis" }], followed: [] });
	try {
		const container = await render();
		const minePanel = trackerPanel(container, "My tasks");
		const followedPanel = trackerPanel(container, "Followed tasks");
		const select = container.querySelector("select");
		const input = labelInput(container, "Canonical task ID");
		if (!dom || !select) throw new Error("Missing tracker controls");
		const { window } = dom;
		expect(container.textContent).toContain("Unassigned");
		await act(async () => {
			select.value = "Analysis";
			select.dispatchEvent(new window.Event("change", { bubbles: true }));
			Object.getOwnPropertyDescriptor(window.HTMLInputElement.prototype, "value")?.set?.call(input, "SAMPLE-1");
			input.dispatchEvent(new window.Event("input", { bubbles: true }));
		});
		const emptyText = followedPanel.body.querySelector("p")?.textContent;
		expect(emptyText).toBeTruthy();
		await followedPanel.toggle();
		expect(followedPanel.body.hidden).toBe(true);
		expect(followedPanel.body.querySelector("form, p")).toBeNull();
		expect(followedPanel.count.textContent).toBe("0");
		expect(minePanel.body.hidden).toBe(false);
		expect(sync.mock.calls).toEqual([[]]);
		sync.mockResolvedValueOnce({ login: "@sample-a", context: "fresh", mine: [
			{ ...base, stage: "Analysis" }, { ...base, id: "SAMPLE-2", stage: "Analysis" },
		], followed: [] });
		await act(async () => container.querySelector<HTMLButtonElement>("header button")?.click());
		expect(sync.mock.calls).toEqual([[], [undefined]]);
		expect(followedPanel.button.getAttribute("aria-expanded")).toBe("false");
		expect(followedPanel.body.hidden).toBe(true);
		expect(minePanel.button.getAttribute("aria-expanded")).toBe("true");
		expect(minePanel.count.textContent).toBe("2");
		expect(select.value).toBe("Analysis");
		await followedPanel.toggle();
		expect(followedPanel.body.querySelector("p")?.textContent).toBe(emptyText);
		const restoredInput = labelInput(container, "Canonical task ID");
		expect(restoredInput.value).toBe("SAMPLE-1");
		const form = restoredInput.form;
		if (!form) throw new Error("Missing subscription form");
		const submit = () => act(async () => form.dispatchEvent(new window.Event("submit", { bubbles: true, cancelable: true })));
		for (const [status, message] of [[404, "No unambiguous task"], [500, "Could not update the tracker"]] as const) {
			sync.mockRejectedValueOnce(new ApiError("Rejected", status));
			await submit();
			expect(container.querySelector('[role="alert"]')?.textContent).toContain(message);
			expect(restoredInput.value).toBe("SAMPLE-1");
		}
		const before = sync.mock.calls.length;
		sync.mockRejectedValueOnce(new ApiError("Expired", 409)).mockResolvedValueOnce({ login: "@sample-b", context: "new", mine: [{ ...base, stage: "QA" }], followed: [] });
		await submit();
		expect(sync.mock.calls.slice(before)).toEqual([[{ taskId: "SAMPLE-1", follow: true, context: "fresh" }], []]);
		expect(container.textContent).toContain("@sample-b");
		expect(container.querySelector("select")?.value).toBe("");
		expect(labelInput(container, "Canonical task ID").value).toBe("SAMPLE-1");
	} finally {
		sync.mockRestore();
	}
});
