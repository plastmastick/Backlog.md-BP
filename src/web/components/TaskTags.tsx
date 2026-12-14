import { useI18n } from "../contexts/I18nContext";
import type { Task } from "../../types";
import { taskTypeBadgeStyle } from "../../utils/board-metadata";
import { resolveTaskTypeValue } from "../../utils/task-type-config";
import { useTaskTypeConfig } from "../contexts/ProjectContext";

interface TaskTagsProps {
	task: Pick<Task, "type" | "labels">;
}

const MAX_LABELS = 3;
const CHIP = "inline-block max-w-40 truncate rounded-chip px-1.5 py-0.5 text-[11.5px] font-medium leading-4 text-ink-2";
const OUTLINED_CHIP = `${CHIP} ring-1 ring-line ring-inset`;

export function TaskTypeBadge({ type, className = OUTLINED_CHIP }: { type: string; className?: string }) {
	const { t } = useI18n();
	const config = useTaskTypeConfig();
	const canonical = resolveTaskTypeValue(type, config);
	const colors = config?.taskTypeColors;
	const style = canonical && colors && Object.hasOwn(colors, canonical) ? taskTypeBadgeStyle(colors[canonical]) : undefined;
	return <span data-task-type={type} title={t("tasks.typeTooltip", { type })} className={className} style={style}>
		<span className="sr-only">{t("common.type")}: </span>{type}
	</span>;
}

/**
 * The type, project and labels of a task as quiet chips: type and project outlined, labels filled, at most three
 * labels and a count of the rest. Rows of the list and cards of the board both show them through this component.
 */
export default function TaskTags({ task }: TaskTagsProps) {
	const type = task.type?.trim();
	const shownLabels = task.labels.slice(0, MAX_LABELS);
	const hiddenLabels = task.labels.slice(MAX_LABELS);

	return (
		<>
			{type && <TaskTypeBadge type={type} />}
			{shownLabels.map((label) => (
				<span key={label} title={label} className={`${CHIP} bg-surface-2`}>
					{label}
				</span>
			))}
			{hiddenLabels.length > 0 && (
				<span title={hiddenLabels.join(", ")} className="font-mono text-[11.5px] text-ink-3">
					+{hiddenLabels.length}
				</span>
			)}
		</>
	);
}
