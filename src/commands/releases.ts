import { readFile } from "node:fs/promises";
import type { Command } from "commander";
import type { Core } from "../core/backlog.ts";
import { ReleaseError, ReleaseStore } from "../core/releases.ts";

export function registerReleaseCommands(program: Command, project: () => Promise<Core>): void {
	const release = program
		.command("release")
		.description("Manage project releases and generate release notes and checks");

	async function run(action: (store: ReleaseStore) => Promise<unknown>, text = false): Promise<void> {
		try {
			const result = await action(new ReleaseStore(await project()));
			console.log(text ? result : JSON.stringify(result, null, 2));
		} catch (error) {
			console.error(error instanceof Error ? error.message : String(error));
			if (error instanceof ReleaseError) {
				if (error.taskIds?.length) console.error(`Incomplete tasks: ${error.taskIds.join(", ")}`);
				if (error.unavailableTaskIds?.length)
					console.error(`Unavailable tasks: ${error.unavailableTaskIds.join(", ")}`);
				if (error.prompt) console.error(`\n${error.prompt}`);
			}
			process.exitCode = 1;
		}
	}

	release
		.command("list")
		.description("List all releases as JSON")
		.action(() => run((store) => store.list()));
	release
		.command("view <id>")
		.description("Show a release and the current statuses of its tasks as JSON")
		.action((id: string) => run((store) => store.view(id)));
	release
		.command("create <file>")
		.description("Create an open release from a JSON file")
		.addHelpText(
			"after",
			'\nJSON example:\n  {"project":"demo-app","deploymentUrl":"https://example.test/OPS-1","description":"Demo release","plannedDate":"2026-01-15","frontend":[{"name":"demo-web","tag":"1.4","rollback":"1.3"}],"backend":[],"taskIds":[]}\n',
		)
		.action((file: string) =>
			run(async (store) => store.create(JSON.parse((await readFile(file, "utf8")).replace(/^\uFEFF/, "")))),
		);
	release
		.command("add-tasks <id> <taskIds...>")
		.description("Add published tasks to an open release")
		.action((id: string, taskIds: string[]) => run((store) => store.addTasks(id, taskIds)));
	release
		.command("complete <id> <date>")
		.description("Complete a release with its actual date (YYYY-MM-DD)")
		.action((id: string, date: string) => run((store) => store.complete(id, date)));
	release
		.command("generate <id> <kind>")
		.description("Generate and print the release log (log) or user checks (checks)")
		.action((id: string, kind: string) => run(async (store) => (await store.generate(id, kind)).text, true));
}
