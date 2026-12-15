import { type ReactNode, useEffect, useId, useState } from "react";
import type { TrackerAction, TrackerRole, TrackerSnapshot } from "../../core/task-tracker.ts";
import { useBrowserAccess } from "../contexts/BrowserAccessContext";
import { useI18n } from "../contexts/I18nContext";
import { useBoardTaskLabel } from "../contexts/ProjectContext";
import { ApiError } from "../lib/api";
import { TASK_HISTORY_FRAGMENT } from "../lib/task-links";
import ActionsMenu from "./ActionsMenu";
import TaskLink, { useOpenTask } from "./TaskLink";
import { Button } from "./ui";
import { ChevronRightIcon } from "./ui/icons";

const roleLabels = {
	assignee: "tracker.assignee",
	taskAuthor: "tracker.author",
	taskAnalyst: "tracker.analyst",
	taskDeveloper: "tracker.developer",
	taskTester: "tracker.tester",
} as const satisfies Record<TrackerRole, string>;

type Row = Extract<TrackerSnapshot, { login: string }>["mine"][number];

const availableStage = (snapshot: TrackerSnapshot, stage: string) =>
	snapshot.login && snapshot.mine.some((row) => row.stage === stage) ? stage : "";

function TaskRow({ row, busy, onToggle }: { row: Row; busy: boolean; onToggle: () => void }) {
	const { t } = useI18n();
	const label = useBoardTaskLabel(row);
	const openTask = useOpenTask();
	return (
		<li className="flex flex-wrap items-center justify-between gap-2 border-b border-line py-2">
			<div className="min-w-0">
				<TaskLink task={row} className="font-medium text-ink hover:underline">
					<span className="font-mono" title={row.id}>{label}</span> {row.title}
				</TaskLink>
				<div className="text-sm text-ink-2">
					{row.stage}{row.substage && ` / ${row.substage}`}
					{![row.stage, row.substage].some((value) => value?.trim().toLowerCase() === row.status.trim().toLowerCase()) && ` (${row.status})`}
					{` · ${row.responsible || t("tracker.unassigned")}`}
				</div>
				{row.roles.length > 0 && <div className="text-xs text-ink-3">{row.roles.map((role) => t(roleLabels[role])).join(", ")}</div>}
			</div>
			<div className="relative flex items-center gap-2">
				<Button disabled={busy || !row.rowToken} onClick={onToggle}>{t(row.followed ? "tracker.unfollow" : "tracker.follow")}</Button>
				<ActionsMenu label={t("common.moreActions")} actions={[{ label: t("taskHistory.title"), onSelect: () => openTask(row, TASK_HISTORY_FRAGMENT) }]}
					menuClassName="absolute right-0 top-full mt-1 w-48" />
			</div>
		</li>
	);
}

function TrackerPanel({ title, count, expanded, onToggle, children }: {
	title: string;
	count: number;
	expanded: boolean;
	onToggle: () => void;
	children: ReactNode;
}) {
	const bodyId = useId();
	const countId = `${bodyId}-count`;
	return (
		<section className="rounded-panel border border-line bg-surface" aria-label={title}>
			<h2 className="font-semibold text-ink">
				<button
					type="button"
					className="focus-ring flex w-full items-center gap-2 rounded-panel px-3 py-2 text-start hover:bg-hover"
					aria-label={title}
					aria-describedby={countId}
					aria-expanded={expanded}
					aria-controls={bodyId}
					onClick={onToggle}
				>
					<ChevronRightIcon className={`size-4 shrink-0 ${expanded ? "rotate-90" : ""}`} />
					{title}
					<span id={countId} className="rounded-chip bg-surface-2 px-1.5 font-mono text-xs text-ink-3">{count}</span>
				</button>
			</h2>
			<div id={bodyId} hidden={!expanded} className="space-y-3 px-3 pb-3">
				{expanded && children}
			</div>
		</section>
	);
}

export default function TrackerPage() {
	const { apiClient } = useBrowserAccess();
	const { t } = useI18n();
	const [snapshot, setSnapshot] = useState<TrackerSnapshot>();
	const [busy, setBusy] = useState(true);
	const [error, setError] = useState<"tracker.error" | "tracker.invalidTaskId" | "tracker.contextChanged">();
	const [showDone, setShowDone] = useState(false);
	const [roles, setRoles] = useState<TrackerRole[]>([]);
	const [stage, setStage] = useState("");
	const [taskId, setTaskId] = useState("");
	const [mineExpanded, setMineExpanded] = useState(true);
	const [followedExpanded, setFollowedExpanded] = useState(true);

	useEffect(() => {
		let current = true;
		void apiClient.syncTracker().then(
			(data) => { if (current) { setSnapshot(data); setStage((previous) => availableStage(data, previous)); setBusy(false); } },
			() => { if (current) { setError("tracker.error"); setBusy(false); } },
		);
		return () => { current = false; };
	}, [apiClient]);

	function accept(data: TrackerSnapshot) {
		setSnapshot(data);
		setStage((previous) => availableStage(data, previous));
	}

	async function update(action?: Omit<TrackerAction, "context">, clearInput = false) {
		if (action && !snapshot?.login) return;
		setBusy(true);
		setError(undefined);
		try {
			accept(await apiClient.syncTracker(action && snapshot?.login ? { ...action, context: snapshot.context } : undefined));
			if (clearInput) setTaskId("");
		} catch (failure) {
			if (action && failure instanceof ApiError && failure.status === 409) {
				setSnapshot(undefined);
				setError("tracker.contextChanged");
				try {
					accept(await apiClient.syncTracker());
				} catch {
					setError("tracker.error");
				}
			} else {
				setError(action && failure instanceof ApiError && failure.status === 404 ? "tracker.invalidTaskId" : "tracker.error");
			}
		} finally {
			setBusy(false);
		}
	}

	const mine = snapshot?.login ? snapshot.mine : [];
	const stages = [...new Set(mine.map((row) => row.stage))];
	const visibleMine = mine.filter((row) => (showDone || !row.done) && (!stage || row.stage === stage) &&
		(!roles.length || row.roles.some((role) => roles.includes(role))));
	const visibleFollowed = snapshot?.login ? snapshot.followed.filter((row) => showDone || !row.done) : [];
	const list = (rows: Row[]) => rows.length ? (
		<ul>{rows.map((row) => <TaskRow key={row.id} row={row} busy={busy} onToggle={() => {
			if (row.rowToken) void update({ taskId: row.id, follow: !row.followed, rowToken: row.rowToken });
		}} />)}</ul>
	) : <p className="text-sm text-ink-2">{t("tracker.empty")}</p>;

	return (
		<div className="mx-auto grid max-w-6xl gap-5 p-4 sm:p-6">
			<header className="flex flex-wrap items-center justify-between gap-2">
				<h1 className="text-xl font-semibold text-ink">{t("tracker.title")}</h1>
				<Button disabled={busy} onClick={() => void update()}>{t("tracker.refresh")}</Button>
			</header>
			{busy && !snapshot && <p role="status">{t("common.loading")}</p>}
			{error && <p role="alert">{t(error)}</p>}
			{snapshot?.login === null && <p>{t("tracker.noLogin")}</p>}
			{snapshot?.login && <>
				<div className="flex flex-wrap items-center gap-4">
					<span className="font-mono">{snapshot.login}</span>
					<label className="flex items-center gap-2"><input type="checkbox" checked={showDone} onChange={(event) => setShowDone(event.target.checked)} />{t("tracker.showDone")}</label>
				</div>
				<TrackerPanel title={t("tracker.mine")} count={visibleMine.length} expanded={mineExpanded}
					onToggle={() => setMineExpanded((expanded) => !expanded)}>
					<div className="flex flex-wrap items-end gap-3">
						<fieldset className="flex flex-wrap gap-2">
							<legend className="mb-1 text-sm">{t("tracker.roles")}</legend>
							{(Object.keys(roleLabels) as TrackerRole[]).map((role) => <label key={role} className="flex items-center gap-1">
								<input type="checkbox" checked={roles.includes(role)} onChange={(event) => setRoles(event.target.checked ? [...roles, role] : roles.filter((value) => value !== role))} />
								{t(roleLabels[role])}
							</label>)}
						</fieldset>
						<label className="flex items-center gap-2">{t("tracker.stage")}<select className="property-field" value={stage} onChange={(event) => setStage(event.target.value)}>
							<option value="">{t("tracker.allStages")}</option>
							{stages.map((value) => <option key={value}>{value}</option>)}
						</select></label>
					</div>
					{list(visibleMine)}
				</TrackerPanel>
				<TrackerPanel title={t("tracker.followed")} count={visibleFollowed.length} expanded={followedExpanded}
					onToggle={() => setFollowedExpanded((expanded) => !expanded)}>
					<form className="flex flex-wrap items-end gap-2" onSubmit={(event) => {
						event.preventDefault();
						if (!busy && taskId.trim()) void update({ taskId: taskId.trim(), follow: true }, true);
					}}>
						<label className="grid gap-1 text-sm">{t("tracker.taskId")}
							<input className="property-field" value={taskId} onChange={(event) => setTaskId(event.target.value)} />
						</label>
						<Button type="submit" disabled={busy || !taskId.trim()}>{t("tracker.follow")}</Button>
					</form>
					{list(visibleFollowed)}
				</TrackerPanel>
			</>}
		</div>
	);
}
