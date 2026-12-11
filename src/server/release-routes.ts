import type { Core } from "../core/backlog.ts";
import { ReleaseError, ReleaseStore } from "../core/releases.ts";

type ReleaseRequest = Request & { params: { id: string } };

async function releaseResponse(run: () => Promise<unknown>, status = 200): Promise<Response> {
	try {
		return Response.json(await run(), { status });
	} catch (error) {
		if (error instanceof ReleaseError) {
			return Response.json(
				{
					error: error.message,
					taskIds: error.taskIds,
					unavailableTaskIds: error.unavailableTaskIds,
					prompt: error.prompt,
				},
				{ status: error.status },
			);
		}
		console.error("Release request failed:", error);
		return Response.json({ error: "Release request failed." }, { status: 500 });
	}
}

function postRelease(run: (req: ReleaseRequest, body: Record<string, unknown>) => Promise<unknown>, status = 200) {
	return async (req: ReleaseRequest): Promise<Response> => {
		const body: unknown = await req.json().catch(() => null);
		if (body === null || typeof body !== "object" || Array.isArray(body)) {
			return Response.json({ error: "Expected a JSON object." }, { status: 400 });
		}
		return releaseResponse(() => run(req, body as Record<string, unknown>), status);
	};
}

export function browserReleaseRoutes(core: Core) {
	const store = new ReleaseStore(core);
	const list = () => releaseResponse(() => store.list());
	const view = (req: ReleaseRequest) => releaseResponse(() => store.view(req.params.id));
	return {
		"/api/releases": {
			GET: list,
			POST: postRelease((_req, body) => store.create(body), 201),
		},
		"/api/releases/:id": {
			GET: view,
		},
		"/api/releases/:id/tasks": {
			POST: postRelease((req, body) => store.addTasks(req.params.id, body.taskIds)),
		},
		"/api/releases/:id/complete": {
			POST: postRelease((req, body) => store.complete(req.params.id, body.date)),
		},
		"/api/releases/:id/generate": {
			POST: postRelease((req, body) => store.generate(req.params.id, body.kind)),
		},
	};
}
