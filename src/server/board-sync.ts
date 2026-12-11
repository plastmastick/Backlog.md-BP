import { execFile } from "node:child_process";
import { isAbsolute } from "node:path";
import { promisify } from "node:util";

const runFile = promisify(execFile);

export interface BoardSyncResult {
	outcome: "updated" | "current" | "fetched_only" | "busy";
	message: string;
	incomingCount: number | null;
}

export class BoardSyncWorker {
	private readonly node = process.env.BACKLOG_BOARD_REFRESH_NODE;
	private readonly script = process.env.BACKLOG_BOARD_REFRESH_SCRIPT;

	constructor(private readonly root: string) {}

	isConfigured(): boolean {
		return Boolean(this.node && isAbsolute(this.node) && this.script && isAbsolute(this.script));
	}

	async run(fetchOnly: boolean): Promise<BoardSyncResult> {
		if (!this.node || !this.script || !this.isConfigured()) throw new Error("Board sync is not configured");
		const args = [this.script, "--json", ...(fetchOnly ? ["--fetch-only"] : [])];
		const { stdout, code } = await runFile(this.node, args, { cwd: this.root, windowsHide: true }).then(
			({ stdout }) => ({ stdout, code: 0 }),
			(error: { stdout?: string; code?: number }) => ({ stdout: error.stdout, code: error.code }),
		);
		const payload: Partial<BoardSyncResult> = JSON.parse(stdout ?? "null") ?? {};
		const { outcome, message, incomingCount } = payload;
		const validOutcome =
			(!fetchOnly && code === 0 && (outcome === "updated" || outcome === "current")) ||
			(code === 2 && outcome === "fetched_only") ||
			(code === 3 && outcome === "busy");
		if (
			!validOutcome ||
			!outcome ||
			typeof message !== "string" ||
			(incomingCount !== null &&
				(typeof incomingCount !== "number" || !Number.isSafeInteger(incomingCount) || incomingCount < 0))
		) {
			throw new Error("Board sync worker did not report a valid result");
		}
		return { outcome, message, incomingCount };
	}
}
