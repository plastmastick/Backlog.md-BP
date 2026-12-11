import { useEffect, useState } from "react";
import type { StageDurationSnapshot, StageDurationTask } from "../../utils/stage-durations";
import { useBrowserAccess } from "../contexts/BrowserAccessContext";
import { type TranslateFn, useI18n } from "../contexts/I18nContext";
import TaskLink from "./TaskLink";
import { IDEA_INTERVALS, StageDurationRow, TaskStageMetrics } from "./TaskStageDurations";
import { Button, INPUT_FIELD } from "./ui";

export const STAGE_DURATIONS_TAB = { id: "stage-durations" } as const;

const ROLE_FILTERS = [
	{ field: "assignee", labelKey: "common.assignee" },
	{ field: "taskAnalyst", labelKey: "stageDurations.analyst" },
	{ field: "taskDeveloper", labelKey: "stageDurations.developer" },
	{ field: "taskTester", labelKey: "stageDurations.tester" },
] as const;

type Role = (typeof ROLE_FILTERS)[number]["field"];
type RoleFilters = Partial<Record<Role, string>>;
type Totals = { milliseconds: number; count: number; incomplete: number };

function namesForRole(task: StageDurationTask, role: Role): string[] {
	if (role === "assignee") return task.assignee;
	const name = task[role];
	return name ? [name] : [];
}

function roleOptions(tasks: StageDurationTask[], role: Role): Map<string, string> {
	const options = new Map<string, string>();
	for (const task of tasks) {
		for (const name of namesForRole(task, role)) {
			const key = name.toLowerCase();
			if (name.trim() && !options.has(key)) options.set(key, name);
		}
	}
	return options;
}

function addMeasurement(totals: Totals, milliseconds: number | null, incomplete: boolean) {
	if (milliseconds !== null) {
		totals.count++;
		totals.milliseconds += milliseconds;
		if (incomplete) totals.incomplete++;
	}
}

function calculateAverages(snapshot: StageDurationSnapshot, filters: RoleFilters, t: TranslateFn) {
	const emptyTotals = (): Totals => ({ milliseconds: 0, count: 0, incomplete: 0 });
	const stages = snapshot.statuses.map((label) => ({ key: `status:${label}`, label, totals: emptyTotals() }));
	const byStatus = new Map(stages.map(({ label, totals }) => [label.toLowerCase(), totals]));
	const intervals = { ideaToStart: emptyTotals(), ideaToFinish: emptyTotals() };
	for (const task of snapshot.tasks) {
		const included = ROLE_FILTERS.every(({ field }) => {
			const selected = filters[field];
			return !selected || namesForRole(task, field).some((name) => name.toLowerCase() === selected);
		});
		if (!included) continue;
		const { closed, incompleteHistory } = task.metrics;
		for (const { status, milliseconds } of closed) {
			const totals = byStatus.get(status.toLowerCase());
			if (totals) addMeasurement(totals, milliseconds, incompleteHistory);
		}
		for (const { key } of IDEA_INTERVALS) addMeasurement(intervals[key], task.metrics[key], incompleteHistory);
	}
	return [
		...stages,
		...IDEA_INTERVALS.map(({ key, labelKey }) => ({ key, label: t(labelKey), totals: intervals[key] })),
	];
}

type SnapshotRead = { state: "loading" } | { state: "error" } | { state: "ready"; snapshot: StageDurationSnapshot };

export function StageDurationDashboard({ refreshVersion }: { refreshVersion?: number }) {
	const { apiClient } = useBrowserAccess();
	const { t } = useI18n();
	const [read, setRead] = useState<SnapshotRead>({ state: "loading" });
	const [request, setRequest] = useState(0);
	const [filters, setFilters] = useState<RoleFilters>({});
	const [selectedTaskId, setSelectedTaskId] = useState("");
	// biome-ignore lint/correctness/useExhaustiveDependencies: Board refreshes and explicit retries each request a new snapshot.
	useEffect(() => {
		let active = true;
		void apiClient.fetchStageDurations().then(
			(snapshot) => {
				if (active) setRead({ state: "ready", snapshot });
			},
			() => {
				if (active) setRead({ state: "error" });
			},
		);
		return () => {
			active = false;
		};
	}, [apiClient, refreshVersion, request]);

	if (read.state === "loading") {
		return (
			<p role="status" className="panel-gutter py-4 text-sm text-ink-2">
				{t("stageDurations.loading")}
			</p>
		);
	}
	if (read.state === "error") {
		return (
			<div role="alert" className="flex flex-wrap items-center gap-3 panel-gutter py-4 text-sm text-ink-2">
				<p>{t("stageDurations.loadFailed")}</p>
				<Button
					onClick={() => {
						setRead({ state: "loading" });
						setRequest((count) => count + 1);
					}}
				>
					{t("common.retry")}
				</Button>
			</div>
		);
	}

	const { snapshot } = read;
	const tasks = snapshot.tasks.toSorted((a, b) => a.id.localeCompare(b.id, undefined, { numeric: true }));
	const roleChoices = ROLE_FILTERS.map((role) => ({ ...role, options: roleOptions(tasks, role.field) }));
	const activeFilters: RoleFilters = {};
	for (const { field, options } of roleChoices) {
		const value = filters[field];
		if (value && options.has(value)) activeFilters[field] = value;
	}
	const averages = calculateAverages(snapshot, activeFilters, t);
	const selectedTask = tasks.find((task) => task.id === selectedTaskId);

	return (
		<div className="grid items-start gap-4 panel-gutter pt-4 pb-10 lg:grid-cols-2">
			<section aria-label={t("stageDurations.averages")} className="overview-card min-w-0 space-y-3 p-3">
				<div className="flex flex-wrap items-baseline justify-between gap-x-2 gap-y-1">
					<h2 className="section-caption">{t("stageDurations.averages")}</h2>
					<span className="text-xs text-ink-3">{t("stageDurations.allHistory")}</span>
				</div>
				<div className="grid gap-2 sm:grid-cols-2">
					{roleChoices.map(({ field, labelKey, options }) => (
						<label key={field} className="block min-w-0 space-y-1 text-xs font-medium text-ink-2">
							<span>{t(labelKey)}</span>
							<select
								className={`${INPUT_FIELD} min-w-0`}
								value={activeFilters[field] ?? ""}
								onChange={(event) => setFilters({ ...filters, [field]: event.target.value })}
							>
								<option value="">{t("common.all")}</option>
								{[...options].map(([value, name]) => (
									<option key={value} value={value}>
										{name}
									</option>
								))}
							</select>
						</label>
					))}
				</div>
				<dl className="border-t border-line-soft text-sm">
					{averages.map(({ key, label, totals }) => (
						<StageDurationRow
							key={key}
							label={label}
							milliseconds={totals.count ? totals.milliseconds / totals.count : null}
							sample={totals}
						/>
					))}
				</dl>
			</section>
			<section aria-label={t("stageDurations.taskMetrics")} className="overview-card min-w-0 space-y-3 p-3">
				<h2 className="section-caption">{t("stageDurations.taskMetrics")}</h2>
				<label className="block min-w-0 space-y-1 text-xs font-medium text-ink-2">
					<span>{t("stageDurations.task")}</span>
					<select
						className={`${INPUT_FIELD} min-w-0`}
						disabled={tasks.length === 0}
						value={selectedTask?.id ?? ""}
						onChange={(event) => setSelectedTaskId(event.target.value)}
					>
						<option value="">{t(tasks.length === 0 ? "stats.noTasks" : "stageDurations.selectTask")}</option>
						{tasks.map((task) => (
							<option key={task.id} value={task.id}>{`${task.id} · ${task.title}`}</option>
						))}
					</select>
				</label>
				{selectedTask && (
					<>
						<TaskLink
							task={selectedTask}
							className="inline-block text-sm font-medium text-accent-text hover:underline focus-ring"
						>
							{t("common.openId", { id: selectedTask.id })}
						</TaskLink>
						<div className="border-t border-line-soft pt-2">
							<TaskStageMetrics metrics={selectedTask.metrics} />
						</div>
					</>
				)}
			</section>
		</div>
	);
}
