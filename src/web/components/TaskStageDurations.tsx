import { useMemo } from "react";
import type { Task } from "../../types";
import { calculateStageDurations, type StageDurations } from "../../utils/stage-durations";
import { type TranslateFn, useI18n } from "../contexts/I18nContext";

export const IDEA_INTERVALS = [
	{ key: "ideaToStart", labelKey: "stageDurations.ideaToStart" },
	{ key: "ideaToFinish", labelKey: "stageDurations.ideaToFinish" },
] as const;

function durationLabel(milliseconds: number | null, t: TranslateFn): string {
	if (milliseconds === null) return t("stageDurations.noData");
	const totalMinutes = Math.floor(milliseconds / 60_000);
	if (totalMinutes === 0 && milliseconds > 0) return t("stageDurations.underMinute");
	const hours = Math.floor(totalMinutes / 60);
	const minutes = totalMinutes % 60;
	if (hours === 0) return t("stageDurations.minutes", { minutes });
	return minutes === 0 ? t("stageDurations.hours", { hours }) : t("stageDurations.hoursAndMinutes", { hours, minutes });
}

export function StageDurationRow({
	label,
	milliseconds,
	sample,
}: {
	label: string;
	milliseconds: number | null;
	sample?: { count: number; incomplete: number };
}) {
	const { t } = useI18n();
	return (
		<div className="flex items-baseline justify-between gap-3 border-b border-line-soft py-1.5 last:border-0">
			<dt className="min-w-0 wrap-anywhere text-ink-2">{label}</dt>
			<dd className="max-w-[55%] shrink-0 text-right">
				<span className={milliseconds === null ? "text-ink-3" : "font-mono font-medium text-ink"}>
					{durationLabel(milliseconds, t)}
				</span>
				{sample && (
					<div className="text-[11px] text-ink-3">
						{t(sample.incomplete > 0 ? "stageDurations.sampleIncomplete" : "stageDurations.sample", sample)}
					</div>
				)}
			</dd>
		</div>
	);
}

export function TaskStageMetrics({ metrics }: { metrics: StageDurations }) {
	const { t } = useI18n();
	return (
		<div className="space-y-2 text-sm">
			{metrics.incompleteHistory && (
				<p className="w-fit rounded-chip bg-you-bg px-2 py-0.5 text-xs font-medium text-you">
					{t("stageDurations.incompleteHistory")}
				</p>
			)}
			<div>
				<p className="font-medium text-ink">{t("stageDurations.completedStages")}</p>
				{metrics.closed.length > 0 ? (
					<dl>
						{metrics.closed.map(({ status, milliseconds }) => (
							<StageDurationRow key={status} label={status} milliseconds={milliseconds} />
						))}
					</dl>
				) : (
					<p className="py-1.5 text-ink-3">{t("stageDurations.noData")}</p>
				)}
			</div>
			<dl>
				{metrics.current && (
					<StageDurationRow
						label={t("stageDurations.currentStage", { status: metrics.current.status })}
						milliseconds={metrics.current.milliseconds}
					/>
				)}
				{IDEA_INTERVALS.map(({ key, labelKey }) => (
					<StageDurationRow key={key} label={t(labelKey)} milliseconds={metrics[key]} />
				))}
			</dl>
		</div>
	);
}

export function TaskStageDurations({ task }: { task: Pick<Task, "status" | "createdDate" | "statusHistory"> }) {
	const { t } = useI18n();
	const { status, createdDate, statusHistory } = task;
	const metrics = useMemo(
		() => calculateStageDurations({ status, createdDate, statusHistory }),
		[status, createdDate, statusHistory],
	);
	return (
		<details className="rounded-control border border-line bg-surface px-3 py-2">
			<summary className="cursor-pointer text-sm font-medium text-ink hover:text-accent-text focus-ring">
				{t("stageDurations.title")}
			</summary>
			<div className="mt-2 border-t border-line-soft pt-2">
				<TaskStageMetrics metrics={metrics} />
			</div>
		</details>
	);
}
