import { useCallback, useEffect, useRef, useState } from "react";
import { useBrowserAccess } from "../contexts/BrowserAccessContext";
import { ApiError, type UuidTaskPublicationResult, type UuidTaskQueueStatus } from "../lib/api";
import { Button, PlusIcon } from "./ui";

const POLL_INTERVAL_MS = 4_000;
type PublicationAction = "publish" | "recover" | "retry";

interface Props {
	onNewUuidTask: () => void;
	onLocalApplied: () => Promise<void>;
	queueRevision: number;
}

export default function UuidTaskControls({ onNewUuidTask, onLocalApplied, queueRevision }: Props) {
	const { apiClient } = useBrowserAccess();
	const [status, setStatus] = useState<UuidTaskQueueStatus | null>(null);
	const [statusError, setStatusError] = useState<string | null>(null);
	const [action, setAction] = useState<PublicationAction | null>(null);
	const [operationError, setOperationError] = useState<string | null>(null);
	const [operationResult, setOperationResult] = useState<UuidTaskPublicationResult | null>(null);
	const statusRequest = useRef<AbortController | null>(null);
	const running = useRef(false);
	const mounted = useRef(false);

	const refreshStatus = useCallback(async (replace = false) => {
		if (!mounted.current || (statusRequest.current && !replace)) return;
		statusRequest.current?.abort();
		const request = new AbortController();
		statusRequest.current = request;
		const timeout = setTimeout(() => request.abort(), POLL_INTERVAL_MS);
		try {
			const next = await apiClient.fetchUuidTaskStatus(request.signal);
			if (statusRequest.current === request) {
				setStatus(next);
				setStatusError(null);
			}
		} catch (error) {
			if (statusRequest.current === request) {
				setStatus(null);
				setStatusError(error instanceof ApiError ? error.message : "Не удалось прочитать очередь UUID-задач.");
			}
		} finally {
			clearTimeout(timeout);
			if (statusRequest.current === request) statusRequest.current = null;
		}
	}, [apiClient]);

	useEffect(() => {
		mounted.current = true;
		const refreshVisible = () => {
			if (document.visibilityState !== "hidden") void refreshStatus();
		};
		const interval = setInterval(refreshVisible, POLL_INTERVAL_MS);
		document.addEventListener("visibilitychange", refreshVisible);
		return () => {
			mounted.current = false;
			clearInterval(interval);
			document.removeEventListener("visibilitychange", refreshVisible);
			statusRequest.current?.abort();
			statusRequest.current = null;
		};
	}, [refreshStatus]);

	// biome-ignore lint/correctness/useExhaustiveDependencies: a queue revision requests a fresh read even during a poll.
	useEffect(() => {
		void refreshStatus(true);
	}, [queueRevision, refreshStatus]);

	const busy = action !== null || status?.busy === true;
	const canOperate = !busy && status?.publicationEnabled === true;
	const recovery = status?.recovery ?? "none";
	const canPublish = canOperate && recovery === "none" && (status?.pendingCount ?? 0) > 0;
	const canRecover = canOperate && recovery !== "none";
	const candidate = recovery === "unknown" ? status?.retryCandidate : null;

	async function run(nextAction: PublicationAction) {
		if (running.current || !status) return;
		if (nextAction === "publish" ? !canPublish : !canRecover) return;
		if (nextAction === "retry" && !candidate) return;
		running.current = true;
		setAction(nextAction);
		setOperationError(null);
		setOperationResult(null);
		try {
			const result =
				nextAction === "publish"
					? await apiClient.publishUuidTasks()
					: nextAction === "retry" && candidate
						? await apiClient.retryUuidTasks(candidate)
						: await apiClient.recoverUuidTasks();
			if (mounted.current) {
				setOperationResult(result);
				setStatus((previous) => ({
					publicationEnabled: previous?.publicationEnabled ?? status.publicationEnabled,
					busy: previous?.busy ?? false,
					pendingCount: result.pendingCount,
					recovery: result.recovery,
					retryCandidate: result.retryCandidate,
					recoveredFiles: result.recoveredFiles,
				}));
				setStatusError(null);
			}
			if (result.localApplied && result.published.length > 0) {
				try {
					await onLocalApplied();
				} catch {
					if (mounted.current) setOperationError("Публикация подтверждена. Перезагрузите доску, чтобы увидеть задачи.");
				}
			}
		} catch (error) {
			if (mounted.current) {
				setOperationError(
					error instanceof ApiError
						? error.message
						: "Ответ операции не получен. Проверьте состояние очереди перед повтором.",
				);
			}
		} finally {
			// Fetch a fresh status even after errors: an operation may have created a recovery record.
			await refreshStatus(true);
			running.current = false;
			if (mounted.current) setAction(null);
		}
	}

	const count = status?.pendingCount ?? (statusError ? "ошибка" : "загрузка…");
	const recoveredFiles = status?.recoveredFiles ?? operationResult?.recoveredFiles ?? [];
	return (
		<div className="space-y-2 sm:text-right">
			<div className="flex flex-wrap items-center gap-2 sm:justify-end">
				<Button
					variant="primary"
					className="border-blue-700! bg-blue-700! text-white! dark:border-blue-600! dark:bg-blue-600!"
					leadingIcon={<PlusIcon />}
					onClick={onNewUuidTask}
				>
					Новая задача с UUID
				</Button>
				<Button disabled={!canPublish} onClick={() => void run("publish")}>
					Зафиксировать задачи ({count})
				</Button>
				{recovery !== "none" && (
					<Button disabled={!canRecover} onClick={() => void run("recover")}>
						Повторить проверку
					</Button>
				)}
				{candidate && (
					<Button disabled={!canRecover} onClick={() => void run("retry")}>
						Повторить отправку этой партии
					</Button>
				)}
			</div>
			<div aria-live="polite" className="space-y-1 text-[13px] text-ink-2">
				{busy && <p>Выполняется операция с UUID-задачами…</p>}
				{status?.publicationEnabled === false && <p>Публикация отключена. Настройка проекта: uuid_task_publication.</p>}
				{recovery === "unknown" && <p>Исход отправки не подтверждён. Сначала повторите проверку.</p>}
				{recovery === "local_apply_required" && <p>Публикация подтверждена, но локальное обновление не завершено.</p>}
				{operationResult && operationResult.published.length > 0 && (
					<p>Опубликованы: {operationResult.published.map(({ id }) => id).join(", ")}.</p>
				)}
				{operationResult?.warning && <p className="text-amber-800 dark:text-amber-300">{operationResult.warning}</p>}
				{recoveredFiles.length > 0 && (
					<div>
						<p>Перенесите сохранённые правки в числовые карточки вручную:</p>
						<ul>
							{recoveredFiles.map(({ path, id }) => (
								<li key={path} className="wrap-anywhere">
									<code>{path}</code> ({id})
							</li>
							))}
						</ul>
					</div>
				)}
			</div>
			{(statusError || operationError) && (
				<div role="alert" className="text-[13px] text-blocked">
					{statusError && <p>{statusError}</p>}
					{operationError && <p>{operationError}</p>}
				</div>
			)}
		</div>
	);
}
