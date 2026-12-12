import React from 'react';
import { type Task } from '../../types';
import { compareTaskIds, sortByPriority } from '../../utils/task-sorting';
import { createStatusResolver } from '../../utils/terminal-status';
import type { ReorderTaskPayload } from '../lib/api';
import type { SubtaskLevels, TaskNesting } from '../lib/task-nesting';
import { parseStoredUtcDate } from '../../utils/utc-timestamp.ts';
import { useI18n } from '../contexts/I18nContext';
import ActionsMenu from './ActionsMenu';
import CleanupButton from './CleanupButton';
import ColumnQuickAdd from './ColumnQuickAdd';
import StatusMark from './StatusMark';
import TaskCard from './TaskCard';

export const COLUMN_ACTION_BUTTON = 'inline-flex size-7 shrink-0 items-center justify-center rounded-control text-ink-3 transition-colors duration-150 hover:bg-hover hover:text-ink focus-ring aria-pressed:bg-surface aria-pressed:text-accent-text disabled:pointer-events-none disabled:opacity-50';

const SORT_BY_PRIORITY_ICON = 'M3 4h13M3 8h9m-9 4h6m4 0l4-4m0 0l4 4m-4-4v12';
const SORT_BY_DUE_DATE_ICON = 'M8 7V3m8 4V3m-9 8h10M5 21h14a2 2 0 002-2V7a2 2 0 00-2-2H5a2 2 0 00-2 2v12a2 2 0 002 2z';
const SORT_BY_OLDEST_ICON =
  'M8 7V3m8 4V3M5 11h14M7 21h10a2 2 0 002-2V7a2 2 0 00-2-2H7a2 2 0 00-2 2v12a2 2 0 002 2zm5-7v4m0 0l-2-2m2 2l2-2';
const SORT_BY_NEWEST_ICON =
  'M8 7V3m8 4V3M5 11h14M7 21h10a2 2 0 002-2V7a2 2 0 00-2-2H7a2 2 0 00-2 2v12a2 2 0 002 2zm5 11v-4m0 0l-2 2m2-2l2 2';

const SortIcon = ({ path }: { path: string }) => (
  <svg className="size-4 text-ink-3" fill="none" stroke="currentColor" viewBox="0 0 24 24" aria-hidden="true">
    <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d={path} />
  </svg>
);

interface TaskColumnProps {
  hidden?: boolean;
  /** Absent in a group summary, which is a drag source but not a destination. */
  status?: string;
  stageHeading?: { title: string; action: React.ReactNode };
  /** The configured statuses in workflow order, for the status mark of the column. */
  statuses: string[];
  tasks: Task[];
  onOpenTask: (task: Task) => void;
  /** Which tasks are subtasks of which, and the subtask levels opened on the board's cards. */
  nesting: TaskNesting;
  subtaskLevels: SubtaskLevels;
  onTaskReorder?: (payload: ReorderTaskPayload) => void;
  dragSourceStatus?: string | null;
  dragSourceLane?: string | null;
  onDragStart?: (context: { status: string; laneId?: string | null }) => void;
  onDragEnd?: () => void;
  onCleanup?: () => void;
  laneId?: string;
  targetMilestone?: string | null;
  priorityOrder?: string[];
  dateFormat?: string;
  selectedTaskIds?: string[];
  selectionAnchorId?: string | null;
  onToggleTaskSelection?: (taskId: string) => void;
  onSelectTaskRange?: (taskIds: string[]) => void;
  onBatchMove?: (targetStatus: string, targetMilestone?: string | null) => void;
  isSelectionDragging?: boolean;
  onSelectionDragChange?: (active: boolean) => void;
  onQuickCreateTask?: (status: string, title: string, targetMilestone?: string | null) => Promise<void>;
}

type CreatedDateSortDirection = 'asc' | 'desc';

const getCreatedDateTime = (task: Task): number | null => {
  const parsed = parseStoredUtcDate(task.createdDate ?? '');
  return parsed ? parsed.getTime() : null;
};

const sortByCreatedDate = (tasks: Task[], direction: CreatedDateSortDirection): Task[] => {
  return tasks.slice().sort((a, b) => {
    const aTime = getCreatedDateTime(a);
    const bTime = getCreatedDateTime(b);

    if (aTime === null && bTime === null) {
      return compareTaskIds(a.id, b.id);
    }
    if (aTime === null) {
      return 1;
    }
    if (bTime === null) {
      return -1;
    }
    if (aTime !== bTime) {
      return direction === 'asc' ? aTime - bTime : bTime - aTime;
    }
    return compareTaskIds(a.id, b.id);
  });
};

const sortByDueDate = (tasks: Task[]): Task[] => {
  return tasks.slice().sort((a, b) => {
    const aDue = a.dueDate?.trim() || null;
    const bDue = b.dueDate?.trim() || null;
    if (aDue === null && bDue === null) return compareTaskIds(a.id, b.id);
    if (aDue === null) return 1;
    if (bDue === null) return -1;
    if (aDue !== bDue) return aDue.localeCompare(bDue);
    return compareTaskIds(a.id, b.id);
  });
};

const TaskColumn: React.FC<TaskColumnProps> = ({
  hidden,
  status,
  stageHeading,
  statuses,
  tasks,
  onOpenTask,
  nesting,
  subtaskLevels,
  onTaskReorder,
  dragSourceStatus,
  dragSourceLane,
  onDragStart,
  onDragEnd,
  onCleanup,
  laneId,
  targetMilestone,
  priorityOrder,
  dateFormat,
  selectedTaskIds,
  selectionAnchorId,
  onToggleTaskSelection,
  onSelectTaskRange,
  onBatchMove,
  isSelectionDragging,
  onSelectionDragChange,
  onQuickCreateTask,
}) => {
  const [isDragOver, setIsDragOver] = React.useState(false);
  const [isQuickAdding, setIsQuickAdding] = React.useState(false);
  const { t } = useI18n();
  const [draggedTaskId, setDraggedTaskId] = React.useState<string | null>(null);
  const [dropPosition, setDropPosition] = React.useState<{ index: number; position: 'before' | 'after' | 'self' } | null>(null);
  const headingId = React.useId();
  const title = stageHeading?.title ?? status;
  const resolveSummaryStatus = status === undefined ? createStatusResolver(statuses) : null;
  const canDropTask = status !== undefined && Boolean(onTaskReorder || onBatchMove);
  const canReorderColumn = canDropTask && Boolean(onTaskReorder) && tasks.length > 1 && tasks.every(task => !task.branch);

  const emitColumnReorder = (orderedTaskIds: string[]) => {
    if (status === undefined || !onTaskReorder || !canReorderColumn) {
      return;
    }

    const currentIds = tasks.map(t => t.id);
    const hasChanged = orderedTaskIds.some((id, index) => id !== currentIds[index]);
    const leadTaskId = orderedTaskIds[0];

    if (hasChanged && leadTaskId) {
      onTaskReorder({
        taskId: leadTaskId,
        targetStatus: status,
        orderedTaskIds,
        ...(targetMilestone !== undefined ? { targetMilestone } : {}),
      });
    }
  };

  const handleSortByPriority = () => {
    emitColumnReorder(sortByPriority(tasks, priorityOrder).map(t => t.id));
  };

  const handleSortByCreatedDate = (direction: CreatedDateSortDirection) => {
    emitColumnReorder(sortByCreatedDate(tasks, direction).map(t => t.id));
  };

  const handleSortByDueDate = () => {
    emitColumnReorder(sortByDueDate(tasks).map(t => t.id));
  };

  const handleDrop = (e: React.DragEvent, positionOnCard?: NonNullable<typeof dropPosition>) => {
    if (status === undefined) return;
    e.preventDefault();
    setIsDragOver(false);
    setDropPosition(null);
    
    const droppedTaskId = e.dataTransfer.getData('text/plain');
    const sourceStatus = e.dataTransfer.getData('text/status');
    
    if (!droppedTaskId) return;
    // The source may unmount on a confirmed move before its native dragend arrives.
    onDragEnd?.();

    // Dragging one card of a selection moves the whole selection, so the drop skips reordering.
    // The lane travels with the column exactly as it does for a single-card drop below, so a batch
    // dropped into a milestone lane lands in that milestone too.
    if (onBatchMove && selectedTaskIds && selectedTaskIds.length > 1 && selectedTaskIds.includes(droppedTaskId)) {
      onBatchMove(status, targetMilestone);
      return;
    }

    if (!onTaskReorder) {
      return;
    }

    const columnWithoutDropped = tasks.filter((task) => task.id !== droppedTaskId);

    let insertIndex = columnWithoutDropped.length;
    if (positionOnCard) {
      // 'self' resolves to the card's own spot, so releasing a lifted card in place falls through
      // to the unchanged-order guard below instead of appending it to the end of the column.
      const { index, position } = positionOnCard;
      const baseIndex = position === 'after' ? index + 1 : index;
      let count = 0;
      for (let i = 0; i < Math.min(baseIndex, tasks.length); i += 1) {
        if (tasks[i]?.id === droppedTaskId) {
          continue;
        }
        count += 1;
      }
      insertIndex = count;
    }

    const orderedTaskIds = columnWithoutDropped.map((task) => task.id);
    orderedTaskIds.splice(insertIndex, 0, droppedTaskId);

    const isSameColumn = sourceStatus === status;
    const isOrderUnchanged =
      isSameColumn &&
      orderedTaskIds.length === tasks.length &&
      orderedTaskIds.every((taskId, idx) => taskId === tasks[idx]?.id);

    if (isOrderUnchanged) {
      return;
    }

    onTaskReorder({
      taskId: droppedTaskId,
      targetStatus: status,
      orderedTaskIds,
      ...(targetMilestone !== undefined ? { targetMilestone } : {}),
    });
  };

  const handleDragEnter = (e: React.DragEvent) => {
    e.preventDefault();
    setIsDragOver(true);
  };

  const handleDragLeave = (e: React.DragEvent) => {
    e.preventDefault();
    // Only set to false if we're leaving the column entirely
    if (!e.currentTarget.contains(e.relatedTarget as Node)) {
      setIsDragOver(false);
      setDropPosition(null);
    }
  };
  
  const handleDragOverColumn = (e: React.DragEvent) => {
    e.preventDefault();
    setDropPosition(null);
  };

  const isEmpty = tasks.length === 0;
  const dropEvents = canDropTask ? {
    onDrop: handleDrop,
    onDragOver: handleDragOverColumn,
    onDragEnter: handleDragEnter,
    onDragLeave: handleDragLeave,
  } : undefined;

  const handleCardDragOver = (event: React.DragEvent, taskId: string, index: number) => {
    if (!draggedTaskId) return;
    // Batch moves ignore the insertion position.
    if (selectedTaskIds && selectedTaskIds.length > 1 && selectedTaskIds.includes(draggedTaskId)) return;

    event.preventDefault();
    event.stopPropagation();
    if (draggedTaskId === taskId) {
      setDropPosition({ index, position: 'self' });
      return;
    }

    const { top, height } = event.currentTarget.getBoundingClientRect();
    setDropPosition({ index, position: event.clientY - top < height / 2 ? 'before' : 'after' });
  };

  const startTaskDrag = (taskId: string, taskStatus: string) => {
    setDraggedTaskId(taskId);
    onDragStart?.({ status: taskStatus, laneId: laneId ?? null });
  };

  const finishTaskDrag = () => {
    setDraggedTaskId(null);
    setDropPosition(null);
    onDragEnd?.();
  };

  const taskSelectionHandler = (taskId: string, index: number) => {
    if (!onToggleTaskSelection) return undefined;

    return ({ shiftKey }: { shiftKey: boolean }) => {
      const anchorIndex = shiftKey && selectionAnchorId
        ? tasks.findIndex((candidate) => candidate.id === selectionAnchorId)
        : -1;
      if (!onSelectTaskRange || anchorIndex === -1) {
        onToggleTaskSelection(taskId);
        return;
      }

      const from = Math.min(anchorIndex, index);
      const to = Math.max(anchorIndex, index);
      // Skip read-only cross-branch cards, just as a direct click does.
      const taskIds = tasks
        .slice(from, to + 1)
        .filter((candidate) => !candidate.branch)
        .map((candidate) => candidate.id);
      onSelectTaskRange(taskIds);
    };
  };

  const isDropTarget = isDragOver && (dragSourceStatus !== status || (dragSourceLane ?? null) !== (laneId ?? null));

  return (
    <div
      role={status !== undefined ? 'group' : undefined}
      aria-labelledby={status !== undefined ? headingId : undefined}
      hidden={hidden}
      className={status === undefined ? 'flex min-h-16 min-w-0 flex-col gap-2' : `flex min-h-24 min-w-0 flex-col gap-2 rounded-panel border p-2 transition-colors duration-200 ${
        isDropTarget
          ? 'border-accent-strong bg-hover'
          : 'border-line-soft bg-surface-2/70'
      }`}
      {...dropEvents}
    >
      {status !== undefined && title !== undefined && <div className={`relative flex ${stageHeading ? 'min-h-8' : 'h-8'} items-center gap-1.5 px-1`}>
        <StatusMark status={status} statuses={statuses} decorative />
        <h3 id={headingId} className="min-w-0 text-[13px] font-semibold text-ink wrap-anywhere">
          {title}
        </h3>
        <span className="rounded-chip border border-line-soft bg-surface px-1.5 py-0.5 font-mono text-[11px] font-medium leading-none text-ink-3">
          {tasks.length}
        </span>

        <span className="ml-auto flex items-center gap-0.5">
          {stageHeading?.action}
          {onQuickCreateTask && (
            <button
              type="button"
              onClick={() => setIsQuickAdding(true)}
              aria-label={t('board.addTaskToColumn', { status: title })}
              title={t('board.addTaskToColumn', { status: title })}
              className={COLUMN_ACTION_BUTTON}
            >
              <svg viewBox="0 0 16 16" className="size-3.5" fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" aria-hidden="true">
                <path d="M8 3.5v9M3.5 8h9" />
              </svg>
            </button>
          )}
          {onCleanup && tasks.length > 0 && <CleanupButton onClick={onCleanup} />}
          {canReorderColumn && (
            <ActionsMenu
              label={t('board.columnActions')}
              // As wide as the column header it opens under, so the board's scroll area never cuts it off.
              menuClassName="absolute inset-x-0 top-full"
              actions={[
                { label: t('board.sortByPriority'), icon: <SortIcon path={SORT_BY_PRIORITY_ICON} />, onSelect: handleSortByPriority },
                { label: t('board.sortByDueDate'), icon: <SortIcon path={SORT_BY_DUE_DATE_ICON} />, onSelect: handleSortByDueDate },
                {
                  label: t('board.sortByCreatedOldest'),
                  icon: <SortIcon path={SORT_BY_OLDEST_ICON} />,
                  onSelect: () => handleSortByCreatedDate('asc'),
                },
                {
                  label: t('board.sortByCreatedNewest'),
                  icon: <SortIcon path={SORT_BY_NEWEST_ICON} />,
                  onSelect: () => handleSortByCreatedDate('desc'),
                },
              ]}
            />
          )}
        </span>
      </div>}

      <div className="space-y-2">
        {tasks.map((task, index) => {
          const taskStatus = status ?? resolveSummaryStatus?.(task.status) ?? task.status;
          return <div
            key={task.id}
            className="relative"
            onDragOver={canDropTask && onTaskReorder ? (event) => handleCardDragOver(event, task.id, index) : undefined}
            onDrop={canDropTask && onTaskReorder ? (event) => {
              // Only an actual drop on this card may use its insertion position. All column gaps append.
              event.stopPropagation();
              handleDrop(event, dropPosition?.index === index ? dropPosition : undefined);
            } : undefined}
          >
            {/* Drop indicator for before this task */}
            {dropPosition?.index === index && dropPosition.position === 'before' && (
              <div data-drop-indicator className="mb-2 h-1 animate-pulse rounded-circle bg-accent-strong" />
            )}

            <TaskCard
              task={task}
              onOpenTask={onOpenTask}
              nesting={nesting}
              statuses={statuses}
              subtaskLevels={subtaskLevels}
              isSelected={selectedTaskIds?.includes(task.id) ?? false}
              selectionCount={selectedTaskIds?.length ?? 0}
              isSelectionDragging={isSelectionDragging}
              onSelectionDragChange={onSelectionDragChange}
              onSelect={taskSelectionHandler(task.id, index)}
              onDragStart={onDragStart ? () => startTaskDrag(task.id, taskStatus) : undefined}
              onDragEnd={onDragStart ? finishTaskDrag : undefined}
              status={taskStatus}
              laneId={laneId}
              priorities={priorityOrder}
              dateFormat={dateFormat}
            />

            {/* Drop indicator for after this task */}
            {dropPosition?.index === index && dropPosition.position === 'after' && (
              <div data-drop-indicator className="mt-2 h-1 animate-pulse rounded-circle bg-accent-strong" />
            )}
          </div>;
        })}

        {/* Drop zone indicator - only show in different columns */}
        {isDragOver && dragSourceStatus !== status && (
          <div className="rounded-control border-2 border-dashed border-accent-strong p-4 text-center text-sm font-medium text-accent-text transition-colors duration-200">
            {t('board.dropHereToChangeStatus')}
          </div>
        )}

        {isEmpty && !isDragOver && !isQuickAdding && (
          <div className="py-2 text-center text-xs text-ink-3 transition-colors duration-200">
            {canDropTask && dragSourceStatus && dragSourceStatus !== status
              ? t('board.dropToMove')
              : t('board.emptyColumn')}
          </div>
        )}
      </div>

      {status !== undefined && title !== undefined && onQuickCreateTask && (
        <ColumnQuickAdd
          columnTitle={title}
          isOpen={isQuickAdding}
          onOpen={() => setIsQuickAdding(true)}
          onClose={() => setIsQuickAdding(false)}
          onSubmit={(draftTitle) => onQuickCreateTask(status, draftTitle, targetMilestone)}
        />
      )}
    </div>
  );
};

export default TaskColumn;
