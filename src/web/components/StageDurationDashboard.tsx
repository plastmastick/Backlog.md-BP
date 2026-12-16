import { useEffect, useState } from "react";
import type { StageDurationSnapshot, StageDurationTask } from "../../utils/stage-durations";
import { useBrowserAccess } from "../contexts/BrowserAccessContext";
import { type TranslateFn, useI18n } from "../contexts/I18nContext";
import { SuggestionInput } from "./ChipInput";
import TaskLink from "./TaskLink";
import { IDEA_INTERVALS, StageDurationRow, TaskStageMetrics } from "./TaskStageDurations";
import { Button, INPUT_FIELD } from "./ui";

export const STAGE_DURATIONS_TAB = { id: "stage-durations" } as const;

const GUIDE_STEPS = ["stageDurations.guideFilter", "stageDurations.guideTask", "stageDurations.guideHistory"] as const;

const taskLabel = (task: StageDurationTask) => `${task.id} · ${task.title}`;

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
	const [taskQuery, setTaskQuery] = useState<string | null>(null);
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
	const taskChoices = new Map(tasks.map((task) => [taskLabel(task), task.id]));

	return (
		<div className="grid items-start gap-4 panel-gutter pt-4 pb-10 lg:grid-cols-2">
			<div className="overview-card min-w-0 space-y-2 p-3 lg:col-span-2">
				<p className="text-sm text-ink-2">{t("stageDurations.description")}</p>
				<details>
					<summary className="w-fit cursor-pointer text-sm font-medium text-ink hover:text-accent-text focus-ring">
						{t("stageDurations.guide")}
					</summary>
					<ol className="mt-2 list-decimal space-y-1 ps-5 text-sm text-ink-2">
						{GUIDE_STEPS.map((key) => <li key={key}>{t(key)}</li>)}
					</ol>
				</details>
			</div>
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
			<section
				aria-label={t("stageDurations.taskMetrics")}
				className="overview-card overview-card--task-metrics min-w-0 space-y-3 p-3"
			>
				<h2 className="section-caption">{t("stageDurations.taskMetrics")}</h2>
				<div className="min-w-0 space-y-1">
					<label htmlFor="stage-duration-task" className="block text-xs font-medium text-ink-2">
						{t("stageDurations.task")}
					</label>
					<div className="flex items-start gap-2">
						<div className="relative min-w-0 flex-1" onBlur={() => setTaskQuery(null)}>
							<SuggestionInput
								id="stage-duration-task"
								className={`${INPUT_FIELD} min-w-0`}
								label={t("stageDurations.task")}
								placeholder={t(tasks.length === 0 ? "stats.noTasks" : "stageDurations.searchTask")}
								emptyMessage={t("stageDurations.noMatchingTasks")}
								autoComplete="off"
								disabled={tasks.length === 0}
								suggestOnFocus
								suggestions={[...taskChoices.keys()]}
								value={taskQuery ?? (selectedTask ? taskLabel(selectedTask) : "")}
								onChange={setTaskQuery}
								onFocus={(event) => event.currentTarget.select()}
								onChoose={(label) => {
									const id = taskChoices.get(label);
									if (id) setSelectedTaskId(id);
									setTaskQuery(null);
								}}
							/>
						</div>
						{selectedTask && (
							<Button onClick={() => setSelectedTaskId("")}>{t("stageDurations.clearTask")}</Button>
						)}
					</div>
				</div>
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
