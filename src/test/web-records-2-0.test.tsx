import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import { JSDOM } from "jsdom";
import { act, type ReactNode, useState } from "react";
import { createRoot, type Root } from "react-dom/client";
import { renderToString } from "react-dom/server";
import { MemoryRouter, Route, Routes } from "react-router-dom";
import { type TaskDetail, toTaskDetail } from "../core/task-detail.ts";
import type { Decision, Document, Task } from "../types/index.ts";
import { AppContent } from "../web/App.tsx";
import DecisionDetail from "../web/components/DecisionDetail.tsx";
import DecisionLog from "../web/components/DecisionLog.tsx";
import DocumentationDetail from "../web/components/DocumentationDetail.tsx";
import DocumentationIndex from "../web/components/DocumentationIndex.tsx";
import MarkdownEditor from "../web/components/MarkdownEditor.tsx";
import MermaidMarkdown from "../web/components/MermaidMarkdown.tsx";
import TaskDetails from "../web/components/TaskDetails.tsx";
import { BrowserAccessProvider } from "../web/contexts/BrowserAccessContext.tsx";
import { I18nProvider } from "../web/contexts/I18nContext.tsx";
import { TaskIdIndexProvider } from "../web/contexts/TaskIdIndexContext.tsx";
import { ThemeProvider } from "../web/contexts/ThemeContext.tsx";
import type { DecisionWithDetail, DocumentWithDetail } from "../web/lib/api.ts";
import { setNativeInputValue } from "./react-dom-input.ts";

const originalFetch = globalThis.fetch;
const globals = [
	"window",
	"document",
	"navigator",
	"localStorage",
	"Element",
	"Node",
	"HTMLElement",
	"HTMLInputElement",
	"HTMLTextAreaElement",
	"HTMLSelectElement",
	"Event",
	"CustomEvent",
	"WebSocket",
	"requestAnimationFrame",
	"cancelAnimationFrame",
	"IS_REACT_ACT_ENVIRONMENT",
] as const;
const savedGlobals = new Map<string, PropertyDescriptor | undefined>();

let dom: JSDOM | undefined;
let root: Root | undefined;
let container: HTMLElement;
let socket: TestWebSocket | undefined;

class TestWebSocket {
	onmessage: ((message: { data: string }) => void) | null = null;

	constructor() { socket = this; }
	close() {}
}

beforeEach(() => {
	dom = new JSDOM("<!doctype html><html><body><div id='root'></div></body></html>", {
		url: "http://localhost",
	});
	const { window } = dom;
	Object.assign(window.HTMLElement.prototype, {
		attachEvent() {},
		detachEvent() {},
		scrollIntoView() {},
	});
	if (!window.matchMedia) {
		window.matchMedia = (() => ({ matches: false, addEventListener() {}, removeEventListener() {} })) as never;
	}
	const bindings: Record<string, unknown> = {
		window,
		document: window.document,
		navigator: window.navigator,
		localStorage: window.localStorage,
		Element: window.Element,
		Node: window.Node,
		HTMLElement: window.HTMLElement,
		HTMLInputElement: window.HTMLInputElement,
		HTMLTextAreaElement: window.HTMLTextAreaElement,
		HTMLSelectElement: window.HTMLSelectElement,
		Event: window.Event,
		CustomEvent: window.CustomEvent,
		WebSocket: TestWebSocket,
		requestAnimationFrame: (cb: FrameRequestCallback) => window.setTimeout(cb, 0),
		cancelAnimationFrame: (id: number) => window.clearTimeout(id),
		IS_REACT_ACT_ENVIRONMENT: true,
	};
	for (const key of globals) {
		savedGlobals.set(key, Object.getOwnPropertyDescriptor(globalThis, key));
		Object.defineProperty(globalThis, key, { configurable: true, writable: true, value: bindings[key] });
	}
	container = window.document.getElementById("root")!;
	root = createRoot(container);
});

afterEach(() => {
	act(() => root?.unmount());
	root = undefined;
	socket = undefined;
	dom?.window.close();
	dom = undefined;
	globalThis.fetch = originalFetch;
	for (const [key, descriptor] of savedGlobals) {
		if (descriptor) Object.defineProperty(globalThis, key, descriptor);
		else Reflect.deleteProperty(globalThis, key);
	}
	savedGlobals.clear();
});

async function mount(node: ReactNode, initialEntry = "/") {
	await act(async () => {
		root?.render(
			<ThemeProvider>
				<BrowserAccessProvider>
					<MemoryRouter key={initialEntry} initialEntries={[initialEntry]}>{node}</MemoryRouter>
				</BrowserAccessProvider>
			</ThemeProvider>,
		);
	});
}

function findButton(label: string): HTMLButtonElement | undefined {
	return Array.from(container.querySelectorAll("button")).find(
		(btn) => btn.textContent?.trim() === label,
	) as HTMLButtonElement | undefined;
}

describe("Backlog 2.0 Web UI docs, decisions, assets, and governance", () => {
	it("masks only the document's own leading ID and the task-materials segment, without changing either href", async () => {
		const config = {
			projectName: "Example board",
			prefixes: { task: "item" },
			statuses: ["To Do", "Done"],
			boardProjects: [
				{ key: "sample", name: "Sample", code: "SMP" },
				{ key: "other", name: "Other sample", code: "OTH" },
			],
		};
		const task = (id: string, extra: Partial<Task> = {}): Task => ({
			id, title: "Sample task", status: "To Do", assignee: [], labels: [], dependencies: [],
			createdDate: "2026-01-01", projectKey: "sample", ...extra,
		});
		const file = (path: string, title: string) => ({
			id: "", kind: "file", path, title, createdDate: "2026-01-01", rawContent: "",
		}) satisfies DocumentWithDetail;
		const managed = {
			...file("task-materials/item-009.02/notes/doc-21.md", "[ITEM-9.2] Managed ITEM-10"),
			kind: "managed" as const,
			id: "doc-21",
		};
		const ordinary = file("task-materials/ITEM-10/extra notes.md", "ITEM-010: Plain ITEM-9.2");
		const collision = file("task-materials/ITEM-12/collision.md", "[ITEM-12] Canonical collision");
		const foreignPrefix = file("task-materials/OTHER-16/nested/context.md", "[ITEM-16] Different prefix");
		const moving = file("task-materials/ITEM-16/move.md", "[ITEM-16] Moved task");
		const exactA = file("task-materials/ITEM-18/first.md", "[ITEM-18] First exact collision");
		const exactB = file("task-materials/ITEM-19/second.md", "[ITEM-19] Second exact collision");
		const docs = [
			managed,
			ordinary,
			collision,
			foreignPrefix,
			moving,
			exactA,
			exactB,
			file("task-materials/ITEM-10/conflict.md", "[ITEM-9.2] Different task"),
			file("task-materials/ITEM-10/no-token.md", "Notes for ITEM-10"),
			file("task-materials/ITEM-10/legacy.md", "ITEM-10-extra: Not an ID token"),
			file("task-materials/ITEM-11/missing.md", "ITEM-11: Missing task"),
			file("task-materials/ITEM-11/mismatch.md", "ITEM-10: Different even if path is missing"),
			file("task-materials/ITEM-13/unknown.md", "ITEM-13: Unknown key"),
			file("task-materials/ITEM-14/archive.md", "ITEM-14: Archived task"),
			file("task-materials/ITEM-15/draft.md", "ITEM-15: True draft"),
			file("task-materials/ITEM-16-suffix/ITEM-16/segment.md", "ITEM-16"),
			file("task-materials/ITEM-17/archive-flag.md", "ITEM-17: Archived flag only"),
		];
		let activeTasks = [
			task("ITEM-009.02"), task("ITEM-12"), task("ITEM-13", { projectKey: "unknown" }),
			task("ITEM-14", { source: "archived" }), task("ITEM-15", { filePath: "backlog/drafts/item-15.md" }),
			task("ITEM-16"), { ...task("ITEM-17"), archived: true },
			task("ITEM-18", { title: "First active sample", filePath: "backlog/tasks/item-18-active.md" }),
			task("ITEM-19", { title: "Second active sample", filePath: "backlog/tasks/item-19-active.md", projectKey: "other" }),
		];
		const completed = (id: string, extra?: Partial<Task>) => ({
			...task(id, { status: "Done", source: "archived", ...extra }), archived: true,
		});
		const completedTasks = [
			completed("ITEM-10"), completed("ITEM-012"),
			completed("ITEM-18", { title: "First independent history", filePath: "backlog/completed/item-18-history.md", projectKey: "other" }),
			completed("ITEM-19", { title: "Second independent history", filePath: "backlog/completed/item-19-history.md" }),
		];
		const completedPath = "/api/tasks?state=completed";
		const completedReads: Array<ReturnType<typeof Promise.withResolvers<Response>>> = [];
		const unavailable = () => Response.json({ error: "Supplement unavailable" }, { status: 403 });
		const requests: string[] = [];
		globalThis.fetch = (async (input) => {
			const { pathname: path, search } = new URL(String(input), "http://localhost");
			requests.push(`${path}${search}`);
			if (`${path}${search}` === completedPath) {
				const request = Promise.withResolvers<Response>();
				completedReads.push(request);
				return request.promise;
			}
			if (path === "/api/status") return Response.json({ initialized: true });
			if (path === "/api/config") return Response.json(config);
			if (path === "/api/statuses") return Response.json(config.statuses);
			if (path === "/api/search") return Response.json([
				...activeTasks.map((task) => ({ type: "task", task })),
				...docs.map((document) => ({ type: "document", document })),
			]);
			return Response.json([]);
		}) as typeof fetch;
		await mount(<I18nProvider initialPreference="en"><AppContent onDependencyCleanup={() => {}} /></I18nProvider>, "/documentation");
		const managedLink = () => container.querySelector('a[href="/documentation/21/item-92-managed-item-10"]');
		const linkFor = (path: string) => container.querySelector(`a[href="/documentation/file?${new URLSearchParams({ path })}"]`);
		const refresh = () => act(async () => socket?.onmessage?.({ data: "tasks-updated" }));
		const finish = (index: number, response: Response) => act(async () => completedReads[index]!.resolve(response));
		expect(managedLink()?.textContent).toContain("[ITEM-9.2] Managed ITEM-10");
		expect(linkFor(ordinary.path)?.textContent).toContain("ITEM-010: Plain ITEM-9.2");
		await finish(0, unavailable());
		expect(managedLink()?.textContent).toContain("[ITEM-9.2] Managed ITEM-10");
		expect(container.querySelector('[role="alert"]')).toBeNull();
		await refresh();
		await finish(1, Response.json(completedTasks));
		expect(managedLink()?.textContent).toContain("[SMP-9.2] Managed ITEM-10");
		expect(linkFor(ordinary.path)?.textContent).toContain("SMP-010: Plain ITEM-9.2");
		expect(linkFor(collision.path)?.textContent).toContain("[ITEM-12] Canonical collision");
		expect(linkFor(foreignPrefix.path)?.textContent).toContain("[ITEM-16] Different prefix");
		expect(linkFor(moving.path)?.textContent).toContain("[SMP-16] Moved task");
		expect(linkFor(exactA.path)?.textContent).toContain("[ITEM-18] First exact collision");
		expect(linkFor(exactB.path)?.textContent).toContain("[ITEM-19] Second exact collision");
		const folder = [...container.querySelectorAll("h3 button")].find((item) => item.textContent?.includes("task-materials/SMP-009.02/notes"));
		expect(folder).toBeDefined();
		await act(async () => (folder as HTMLButtonElement).click());
		expect(managedLink()?.closest("ul")?.hidden).toBe(true);
		await act(async () => (folder as HTMLButtonElement).click());
		expect(managedLink()?.closest("ul")?.hidden).toBe(false);
		for (const label of [
			"task-materials/SMP-10", "[ITEM-9.2] Different task", "Notes for ITEM-10", "ITEM-10-extra: Not an ID token",
			"ITEM-11: Missing task", "ITEM-10: Different even if path is missing", "task-materials/OTHER-16/nested",
			"ITEM-13: Unknown key", "ITEM-14: Archived task", "ITEM-15: True draft", "task-materials/ITEM-16-suffix/ITEM-16",
			"ITEM-17: Archived flag only", "SMP-16",
		]) expect(container.textContent).toContain(label);
		expect(container.textContent).not.toMatch(/task-materials\/(?:SMP-(?:11|12|13|14|15|17|18|19|16\/nested)|OTH-19)/);
		const search = container.querySelector<HTMLInputElement>('input[aria-label="Search docs"]')!;
		await act(async () => setNativeInputValue(search, "ITEM-010: Plain"));
		expect(container.textContent).toContain("SMP-010: Plain");
		await act(async () => setNativeInputValue(search, "SMP-010: Plain"));
		expect(container.textContent).not.toContain("Plain ITEM-9.2");
		await act(async () => setNativeInputValue(search, ""));
		const taskListReads = () => requests.filter((url) => url === "/api/tasks" || url.startsWith("/api/tasks?"));
		expect(taskListReads()).toEqual([completedPath, completedPath]);

		// The same card may temporarily appear in both sources during a move.
		const afterMove = [...completedTasks, completed("ITEM-16")];
		await refresh();
		await finish(2, Response.json(afterMove));
		expect(linkFor(moving.path)?.textContent).toContain("[ITEM-16] Moved task");
		activeTasks = activeTasks.filter(({ id }) => id !== "ITEM-16");
		await refresh();
		expect(linkFor(moving.path)?.textContent).toContain("[ITEM-16] Moved task");
		await finish(3, Response.json(afterMove));
		expect(linkFor(moving.path)?.textContent).toContain("[SMP-16] Moved task");

		// Neither an in-flight read nor a failed read may turn a known collision into a match.
		await refresh();
		expect(taskListReads()).toEqual(Array(5).fill(completedPath));
		expect(managedLink()?.textContent).toContain("[ITEM-9.2] Managed ITEM-10");
		expect(linkFor(exactA.path)?.textContent).toContain("[ITEM-18] First exact collision");
		expect(linkFor(exactB.path)?.textContent).toContain("[ITEM-19] Second exact collision");
		await refresh();
		expect(taskListReads()).toEqual(Array(6).fill(completedPath));
		await finish(5, unavailable());
		// A successful but superseded response does not restore masks after the newer failure.
		await finish(4, Response.json([]));
		expect(container.querySelector('[role="alert"]')).toBeNull();
		expect(linkFor(ordinary.path)?.textContent).toContain("ITEM-010: Plain ITEM-9.2");
		expect(managedLink()?.textContent).toContain("[ITEM-9.2] Managed ITEM-10");
		expect(linkFor(exactA.path)?.textContent).toContain("[ITEM-18] First exact collision");
		expect(linkFor(exactB.path)?.textContent).toContain("[ITEM-19] Second exact collision");
	});

	it("localizes the empty documents list and distinguishes a missing document from a server error", async () => {
		let status = 404;
		globalThis.fetch = (async () => Response.json({ error: "Sample diagnostic" }, { status })) as unknown as typeof fetch;
		await mount(<I18nProvider initialPreference="ru"><Routes>
			<Route path="/documentation" element={<DocumentationIndex docs={[]} isLoading={false} onRetry={() => {}} />} />
		</Routes></I18nProvider>, "/documentation");
		expect(container.textContent).toContain("Документов пока нет");
		await mount(<I18nProvider initialPreference="ru"><Routes>
			<Route path="/documentation/:id" element={<DocumentationDetail refreshVersion={0} onRefreshData={async () => {}} />} />
		</Routes></I18nProvider>, "/documentation/doc-980");
		expect(container.querySelector('[role="alert"]')?.textContent).toBe("Документ doc-980 не найден");
		status = 403;
		await mount(<I18nProvider initialPreference="ru"><Routes>
			<Route path="/documentation/:id" element={<DocumentationDetail refreshVersion={1} onRefreshData={async () => {}} />} />
		</Routes></I18nProvider>, "/documentation/doc-980");
		expect(container.querySelector('[role="alert"]')?.textContent).toBe("Sample diagnostic");
		expect(findButton("Повторить")).toBeDefined();
	});

	it("auto-links doc-N and decision-N references outside code/paths and rewrites workspace/standalone asset URLs", () => {
		const docs: Document[] = [
			{
				id: "doc-1",
				title: "Architecture Guide",
				createdDate: "2026-01-01",
				rawContent: "",
				path: "doc-1.md",
			},
		];
		const decisions: Decision[] = [
			{
				id: "decision-4",
				title: "Use Postgres",
				date: "2026-01-02",
				status: "accepted",
				context: "",
				decision: "",
				consequences: "",
				rawContent: "",
			},
		];

		const html = renderToString(
			<MemoryRouter basename="/workspace" initialEntries={["/workspace/documentation/1"]}>
				<BrowserAccessProvider workspaceRecords>
					<TaskIdIndexProvider tasks={[]} docs={docs} decisions={decisions}>
						<MermaidMarkdown
							source={
								"Read doc-1 and DECISION-04 (`doc-1` in code and backlog/docs/doc-1.md stay plain).\n\n![Diagram](assets/arch.png)"
							}
						/>
					</TaskIdIndexProvider>
				</BrowserAccessProvider>
			</MemoryRouter>,
		);
		const parsed = new JSDOM(html).window.document;
		const hrefs = Array.from(parsed.querySelectorAll("a"), (a) => a.getAttribute("href"));
		expect(hrefs).toEqual([
			"/workspace/documentation/1/architecture-guide",
			"/workspace/decisions/4/use-postgres",
		]);
		expect(parsed.querySelector("img")?.getAttribute("src")).toBe("/workspace/assets/arch.png");

		const standaloneHtml = renderToString(
			<MemoryRouter initialEntries={["/documentation/1/architecture-guide"]}>
				<BrowserAccessProvider>
					<MermaidMarkdown source="![Local](assets/local.png)" />
				</BrowserAccessProvider>
			</MemoryRouter>,
		);
		const standaloneDoc = new JSDOM(standaloneHtml).window.document;
		expect(standaloneDoc.querySelector("img")?.getAttribute("src")).toBe("/assets/local.png");
	});

	it("uploads pasted images into MarkdownEditor, toggles Write/Split/Preview, and guards dirty beforeunload", async () => {
		let uploads = 0;
		globalThis.fetch = (async (input) => {
			if (String(input).endsWith("/api/assets")) {
				uploads += 1;
				return Response.json(
					{
						filename: "sketch.png",
						relativePath: "assets/sketch.png",
						absolutePath: "/tmp/assets/sketch.png",
						mimeType: "image/png",
						size: 4,
						markdown: "![sketch](assets/sketch.png)",
						deduplicated: false,
					},
					{ status: 201 },
				);
			}
			return Response.json({}, { status: 404 });
		}) as typeof fetch;

		function Harness() {
			const [value, setValue] = useState("Intro");
			return <MarkdownEditor value={value} onChange={setValue} height={240} label="Body" />;
		}

		await mount(<Harness />);
		const textarea = container.querySelector<HTMLTextAreaElement>('textarea[aria-label="Body"]')!;
		expect(textarea.value).toBe("Intro");

		const file = new File([new Uint8Array([1, 2, 3, 4])], "sketch.png", { type: "image/png" });
		await act(async () => {
			const pasteEvent = new window.Event("paste", { bubbles: true, cancelable: true });
			Object.defineProperty(pasteEvent, "clipboardData", {
				value: { files: [file], items: [] },
			});
			textarea.dispatchEvent(pasteEvent);
		});

		expect(uploads).toBe(1);
		expect(container.querySelector<HTMLTextAreaElement>('textarea[aria-label="Body"]')?.value).toContain(
			"![sketch](assets/sketch.png)",
		);

		// Switch to Preview mode and verify the uploaded asset renders as an <img> with /assets/sketch.png
		await act(async () => findButton("Preview")?.click());
		expect(container.querySelector("img")?.getAttribute("src")).toBe("/assets/sketch.png");

		// Verify beforeunload listener prevents accidental unload while dirty
		const unloadEvent = new window.Event("beforeunload", { cancelable: true });
		window.dispatchEvent(unloadEvent);
		expect(unloadEvent.defaultPrevented).toBe(true);
	});

	it("renders document backlinks, adopts an unmanaged file, and restores/deletes archived documents", async () => {
		let adoptedCalled = false;
		let restoredCalled = false;
		window.confirm = () => true;

		const unmanagedFile: DocumentWithDetail = {
			id: "",
			kind: "file",
			path: "notes.md",
			title: "Notes",
			createdDate: "2026-01-01",
			rawContent: "Plain notes.",
			capabilities: {
				canEdit: true,
				canEditMetadata: false,
				canAdopt: true,
				canArchive: false,
				canRestore: false,
				canDelete: false,
			},
		};
		const adoptedDoc: DocumentWithDetail = {
			id: "doc-7",
			title: "Notes",
			path: "doc-7 - Notes.md",
			createdDate: "2026-01-01",
			rawContent: "Plain notes.",
			capabilities: {
				canEdit: true,
				canEditMetadata: true,
				canAdopt: false,
				canArchive: true,
				canRestore: false,
				canDelete: false,
			},
			referencedBy: {
				tasks: [{ id: "TASK-3", title: "Write notes", status: "In Progress", relation: "explicit" }],
				documents: [],
				decisions: [],
			},
		};

		globalThis.fetch = (async (input, init) => {
			const url = String(input);
			if (url.includes("/api/document-files/adopt") && init?.method === "POST") {
				adoptedCalled = true;
				return Response.json({ success: true, ...adoptedDoc });
			}
			if (url.includes("/api/document-files")) {
				return Response.json(unmanagedFile);
			}
			if (url.endsWith("/api/docs/doc-7/restore") && init?.method === "POST") {
				restoredCalled = true;
				return Response.json({ success: true });
			}
			if (url.endsWith("/api/docs/doc-7")) {
				return Response.json(
					restoredCalled || adoptedCalled
						? adoptedDoc
						: {
								...adoptedDoc,
								archived: true,
								capabilities: {
									canEdit: false,
									canEditMetadata: false,
									canAdopt: false,
									canArchive: false,
									canRestore: true,
									canDelete: true,
								},
							},
				);
			}
			return Response.json({}, { status: 404 });
		}) as typeof fetch;

		await mount(
			<Routes>
				<Route
					path="/documentation/:id/:title?"
					element={<DocumentationDetail refreshVersion={0} onRefreshData={async () => {}} />}
				/>
			</Routes>,
			"/documentation/file?path=notes.md",
		);

		expect(findButton("Adopt as doc")).toBeTruthy();
		await act(async () => findButton("Adopt as doc")?.click());
		expect(adoptedCalled).toBe(true);
		expect(container.textContent).toContain("doc-7");
		expect(container.querySelector('section[aria-label="Referenced by"]')?.textContent).toContain("TASK-3");

		// Now open an archived doc-7 in a fresh router instance and restore it in place
		adoptedCalled = false;
		await mount(
			<Routes key="archived-session">
				<Route
					path="/documentation/:id/:title?"
					element={<DocumentationDetail key="archived-doc" refreshVersion={1} onRefreshData={async () => {}} />}
				/>
			</Routes>,
			"/documentation/7/notes",
		);
		expect(findButton("Restore")).toBeTruthy();
		expect(findButton("Delete")).toBeTruthy();
		await act(async () => findButton("Restore")?.click());
		expect(restoredCalled).toBe(true);
	});

	it("renders decision lineage, supersedes via modal, and filters workspace project scopes", async () => {
		let supersedePayload: unknown = null;
		const oldDecision: DecisionWithDetail = {
			id: "decision-1",
			title: "Use SQLite",
			date: "2026-01-01",
			status: "accepted",
			context: "Small app",
			decision: "SQLite",
			consequences: "Single node",
			rawContent: "## Context\n\nSmall app\n\n## Decision\n\nSQLite\n\n## Consequences\n\nSingle node",
			capabilities: {
				canEdit: true,
				canAccept: false,
				canReject: true,
				canSupersede: true,
				canArchive: true,
				canRestore: false,
				canDelete: false,
				acceptedStatus: "accepted",
				rejectedStatus: "rejected",
				supersededStatus: "superseded",
			},
			lineage: {
				supersedes: [{ id: "decision-0", title: "Flat files", status: "superseded" }],
			},
			referencedBy: {
				tasks: [],
				documents: [{ id: "doc-2", selector: "doc-2", title: "Storage Spec" }],
				decisions: [],
			},
		};
		const newDecision: DecisionWithDetail = {
			id: "decision-2",
			title: "Use Postgres",
			date: "2026-02-01",
			status: "accepted",
			context: "Multi-node",
			decision: "Postgres",
			consequences: "Managed DB",
			rawContent: "## Context\n\nMulti-node\n\n## Decision\n\nPostgres\n\n## Consequences\n\nManaged DB",
		};

		globalThis.fetch = (async (input, init) => {
			const url = String(input);
			if (url.endsWith("/api/decision-statuses")) {
				return Response.json(["proposed", "accepted", "rejected", "superseded"]);
			}
			if (url.endsWith("/api/decisions/decision-1/supersede") && init?.method === "POST") {
				supersedePayload = JSON.parse(String(init.body));
				return Response.json({
					superseded: { ...oldDecision, status: "superseded", supersededBy: "decision-2" },
					successor: newDecision,
					createdSuccessor: true,
				});
			}
			if (url.endsWith("/api/decisions/decision-2")) {
				return Response.json(newDecision);
			}
			return Response.json(oldDecision);
		}) as typeof fetch;

		await mount(
			<Routes>
				<Route
					path="/decisions/:id/:title?"
					element={<DecisionDetail decisions={[oldDecision]} onRefreshData={async () => {}} />}
				/>
			</Routes>,
			"/decisions/1/use-sqlite",
		);

		expect(container.textContent).toContain("Supersedes");
		expect(container.textContent).toContain("decision-0");
		expect(container.querySelector('section[aria-label="Referenced by"]')?.textContent).toContain("Storage Spec");

		const moreActions = container.querySelector<HTMLButtonElement>('button[aria-label="More actions"]')!;
		await act(async () => moreActions.click());
		await act(async () => findButton("Supersede")?.click());

		const modalInput = container.querySelector<HTMLInputElement>('form#supersede-decision-form input[type="text"]')!;
		await act(async () => setNativeInputValue(modalInput, "Use Postgres"));
		const submitBtn = Array.from(container.querySelectorAll("button")).find(
			(btn) => btn.getAttribute("form") === "supersede-decision-form",
		)!;
		await act(async () => submitBtn.click());

		expect(supersedePayload).toEqual({ title: "Use Postgres" });
		expect(container.querySelector("h1")?.textContent).toBe("Use Postgres");

		// Verify workspace project scope filtering on DocumentationIndex and DecisionLog
		const scopedDocs: DocumentWithDetail[] = [
			{
				id: "doc-1",
				title: "Workspace Charter",
				createdDate: "2026-01-01",
				rawContent: "",
				projectScope: { id: ".", treePath: ".", projectName: "Workspace" },
			},
			{
				id: "doc-1",
				title: "API Guide",
				createdDate: "2026-01-02",
				rawContent: "",
				projectScope: { id: "api", treePath: "api", projectName: "API Service" },
			},
		];
		await mount(<DocumentationIndex docs={scopedDocs} isLoading={false} onRetry={() => {}} />, "/documentation");
		const scopeSelect = container.querySelector<HTMLSelectElement>('select[aria-label="Project scope"]')!;
		expect(scopeSelect).toBeTruthy();
		expect(container.querySelector('a[href^="/projects/api/documentation/1"]')).toBeTruthy();

		const scopedDecisions: DecisionWithDetail[] = [
			{ ...oldDecision, projectScope: { id: ".", treePath: ".", projectName: "Workspace" } },
			{ ...newDecision, projectScope: { id: "api", treePath: "api", projectName: "API Service" } },
		];
		await mount(
			<DecisionLog decisions={scopedDecisions} statuses={["proposed", "accepted", "superseded"]} />,
			"/decisions",
		);
		expect(container.querySelector('select[aria-label="Project scope"]')).toBeTruthy();
		expect(container.querySelector('a[href^="/projects/api/decisions/2"]')).toBeTruthy();
	});

	it("surfaces governing decisions and supersession warnings with active successor link on TaskDetails", async () => {
		const baseTask: Task = {
			id: "TASK-12",
			title: "Migrate storage layer",
			status: "In Progress",
			assignee: [],
			createdDate: "2026-01-10",
			labels: [],
			dependencies: [],
			decisions: ["decision-1"],
		};
		const task: TaskDetail = {
			...toTaskDetail(baseTask, {
				tasks: [baseTask],
				archivedTasks: [],
				statuses: ["To Do", "In Progress", "Done"],
			}),
			resolvedDecisions: [{ id: "decision-1", title: "Use SQLite", status: "superseded" }],
			decisionNotices: [
				{
					decisionId: "decision-1",
					title: "Use SQLite",
					status: "superseded",
					supersededBy: "decision-2",
					activeSuccessorId: "decision-3",
					activeSuccessorTitle: "Use Managed Postgres",
				},
			],
		};

		await mount(<TaskDetails task={task} onClose={() => {}} />, "/tasks/TASK-12");
		expect(container.textContent).toContain("Governing decision decision-1 was superseded.");
		expect(container.textContent).toContain("Use Managed Postgres");
		expect(container.querySelector('a[href="/decisions/3"]')?.textContent).toBe("decision-3");
		expect(container.textContent).toContain("Use SQLite");
	});
});
