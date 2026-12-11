export interface ReleaseComponent {
	name: string;
	tag: string;
	rollback: string;
}

export interface Release {
	id: string;
	project: string;
	deploymentUrl: string;
	description: string;
	plannedDate: string;
	completedDate: string | null;
	status: "open" | "completed";
	frontend: ReleaseComponent[];
	backend: ReleaseComponent[];
	members: { id: string; isTopLevel: boolean }[];
	log: string | null;
	checks: string | null;
}

export interface ReleaseDetail extends Release {
	tasks: { id: string; title: string | null; status: string | null }[];
}
