import { lstat, mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { join, relative } from "node:path";
import type { FileSystem } from "../file-system/operations.ts";
import { serializeTask } from "../markdown/serializer.ts";
import type { BacklogConfig, Task } from "../types/index.ts";
import { installFileNoReplace } from "./duplicate-task-repair.ts";

const QUEUE_PATH = "backlog/task-uuid";
const UUID_V4 = "[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}";
const TASK_ID_PATTERN = new RegExp(`^TASK-${UUID_V4}$`);
const UUID_REFERENCE_PATTERN = new RegExp(
	`^(?:(?:TASK-)?${UUID_V4}|(?:\\./)?${QUEUE_PATH}/TASK-${UUID_V4}\\.md(?:#.*)?)$`,
	"i",
);

export class UuidTaskWriteError extends Error {}

export function assertUuidTaskLayout(filesystem: FileSystem, config: BacklogConfig | null): void {
	const root = filesystem.rootDir;
	if (
		!config ||
		config.projects?.length ||
		(config.prefixes?.task ?? "task").toLowerCase() !== "task" ||
		relative(join(root, "backlog", "config.yml"), filesystem.configFilePath) ||
		relative(join(root, "backlog", "tasks"), filesystem.tasksDir)
	) {
		throw new Error(
			"UUID tasks require a standalone project with backlog/config.yml, backlog/tasks, and the TASK prefix.",
		);
	}
}

export function isUuidTaskReference(value: string): boolean {
	return UUID_REFERENCE_PATTERN.test(value.trim().replaceAll("\\", "/"));
}

export async function writeUuidTask(root: string, task: Task): Promise<{ id: string; path: string }> {
	if (!TASK_ID_PATTERN.test(task.id)) throw new Error("Expected a lowercase TASK UUIDv4.");
	const backlog = join(root, "backlog");
	const queue = join(root, QUEUE_PATH);
	const path = `${QUEUE_PATH}/${task.id}.md`;
	const content = serializeTask(task);
	let temporaryDirectory: string | undefined;
	try {
		// Do not redirect this fixed project path through a symlink or junction.
		for (const directory of [backlog, queue]) {
			await mkdir(directory, { recursive: true });
			if (!(await lstat(directory)).isDirectory()) throw new Error("Expected a real directory, not a link.");
		}
		temporaryDirectory = await mkdtemp(join(queue, ".create-"));
		const temporaryFile = join(temporaryDirectory, "card");
		await writeFile(temporaryFile, content, { flag: "wx" });
		await installFileNoReplace(temporaryFile, join(root, path));
	} catch (error) {
		const reason = error instanceof Error ? error.message : String(error);
		throw new UuidTaskWriteError(`Could not save UUID task at ${path}: ${reason}`, { cause: error });
	} finally {
		// A failed cleanup must not report a successfully installed card as unsaved.
		if (temporaryDirectory) await rm(temporaryDirectory, { recursive: true, force: true }).catch(() => undefined);
	}
	return { id: task.id, path };
}
