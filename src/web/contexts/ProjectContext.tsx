import { createContext, type ReactNode, useContext, useMemo } from "react";
import { isDraftTaskRecord } from "../../core/task-lifecycle";
import { type BacklogConfig, type BoardProject, EntityType, type Task } from "../../types";
import { getPrefixForType } from "../../utils/prefix-config";
import { isNumericTaskId } from "../../utils/task-id";
import { projectPageBase } from "../lib/workspace";
import { useBrowserAccess } from "./BrowserAccessContext";
import { useOverviewTaskProject, useWorkspace } from "./WorkspaceContext";

/** The project a page belongs to, as the page's header names it. */
export interface PageProject {
	/** Its key in the workspace file, which picks the color of its mark; none without a workspace file. */
	id?: string;
	name: string;
	/** As configured, empty until the project's configuration has loaded. */
	taskPrefix: string;
	/** Where the project's name leads: its start page, in this page's router, or from the Overview a page of its own. */
	startPage: { to: string; reloadDocument: boolean };
}

/** The name and task prefix a project's configuration gives, or "loading" until the configuration has loaded. */
type ConfiguredProject = { name: string; taskPrefix: string; boardProjects?: BoardProject[]; typeConfig: Pick<BacklogConfig, "types" | "taskTypeColors"> } | "loading";
const ConfiguredProjectContext = createContext<ConfiguredProject | null>(null);
const BoardCopyContext = createContext<string | null>(null);
const EMPTY_BOARD_PROJECTS: readonly BoardProject[] = [];

/** The pages of a project (AppContent) share the name and the task prefix of the configuration they loaded. */
export function ProjectProvider({ config, children, boardCopyKey = null }: {
	config: BacklogConfig | null;
	children: ReactNode;
	boardCopyKey?: string | null;
}) {
	const configured = useMemo<ConfiguredProject>(
		() => (config ? {
			name: config.projectName,
			taskPrefix: getPrefixForType(EntityType.Task, config),
			boardProjects: config.boardProjects,
			typeConfig: { types: config.types, taskTypeColors: config.taskTypeColors },
		} : "loading"),
		[config],
	);
	return (
		<ConfiguredProjectContext.Provider value={configured}>
			<BoardCopyContext.Provider value={boardCopyKey}>{children}</BoardCopyContext.Provider>
		</ConfiguredProjectContext.Provider>
	);
}

export function useTaskTypeConfig() {
	const configured = useContext(ConfiguredProjectContext);
	return configured === "loading" ? undefined : configured?.typeConfig;
}

export function useBoardCopyKey(): string | null {
	return useContext(BoardCopyContext);
}

export function useBoardProjects(): readonly BoardProject[] {
	const configured = useContext(ConfiguredProjectContext);
	const { canWrite } = useBrowserAccess();
	return canWrite && configured && configured !== "loading"
		? (configured.boardProjects ?? EMPTY_BOARD_PROJECTS)
		: EMPTY_BOARD_PROJECTS;
}

export function useBoardTaskLabeler() {
	const projects = useBoardProjects();
	return (task: Pick<Task, "id" | "filePath" | "projectKey">, isDraft?: boolean): string => {
		const code = projects.find(({ key }) => key === task.projectKey)?.code;
		if (!code || isDraftTaskRecord(task, isDraft) || !isNumericTaskId(task.id)) return task.id;
		return `${code}-${task.id.replace(/^[a-zA-Z]+-/, "")}`;
	};
}

export function useBoardTaskLabel(task: Pick<Task, "id" | "filePath" | "projectKey">, isDraft?: boolean): string {
	return useBoardTaskLabeler()(task, isDraft);
}

/**
 * What the page belongs to, as its header names it: a project, "loading" while the name of a project without a
 * workspace file is still on its way with the configuration, the workspace on the workspace's own documents and
 * decisions, or null on the Overview, which belongs to no project.
 */
export function usePageOwner(): PageProject | "loading" | "workspace" | null {
	const project = useProject();
	return useBrowserAccess().workspaceRecords ? "workspace" : project;
}

/** The project the page belongs to, or null outside one: in a workspace, the Overview and the workspace's records. */
function useProject(): PageProject | "loading" | null {
	const { projectId } = useBrowserAccess();
	const workspace = useWorkspace();
	const overviewProject = useOverviewTaskProject();
	const configured = useContext(ConfiguredProjectContext);
	const loaded = configured === "loading" ? null : configured;
	// In a workspace the project keeps the name the sidebar gives it, known from the first paint.
	const listed = projectId === undefined ? undefined : workspace?.projects.find((project) => project.id === projectId);
	const name = listed?.name ?? loaded?.name;
	if (name === undefined) return configured === "loading" ? "loading" : null;
	return {
		id: projectId,
		name,
		taskPrefix: loaded?.taskPrefix ?? "",
		// From the Overview the project's pages are another page of the browser, as in the sidebar's list of projects.
		startPage: overviewProject
			? { to: projectPageBase(overviewProject), reloadDocument: true }
			: { to: "/", reloadDocument: false },
	};
}
