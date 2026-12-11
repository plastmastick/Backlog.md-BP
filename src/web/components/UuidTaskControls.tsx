import { useCallback, useEffect, useRef, useState } from "react";
import { ApiError, apiClient, type UuidTaskPublicationResult, type UuidTaskQueueStatus } from "../lib/api";

const POLL_INTERVAL_MS = 4_000;
const CREATE_BUTTON_CLASS =
	"inline-flex items-center px-4 py-2 bg-blue-500 dark:bg-blue-600 text-white text-sm font-medium rounded-md hover:bg-blue-600 dark:hover:bg-blue-700 focus:outline-none focus:ring-2 focus:ring-offset-2 focus:ring-blue-400 dark:focus:ring-blue-500 focus:ring-offset-gray-800 transition-colors duration-200";
const BUTTON_CLASS =
	"rounded-md border border-gray-300 px-3 py-2 text-sm font-medium text-gray-800 hover:bg-gray-100 focus-visible:outline-blue-500 disabled:cursor-not-allowed disabled:opacity-50 dark:border-gray-600 dark:text-gray-100 dark:hover:bg-gray-800";

type PublicationAction = "publish" | "recover" | "retry";

interface Props {
	onNewUuidTask: () => void;
	onLocalApplied?: () => Promise<void>;
	queueRevision: number;
}

export default function UuidTaskControls({ onNewUuidTask, onLocalApplied, queueRevision }: Props) {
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
	}, []);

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

	useEffect(() => {
		// Mount and create from the board both require a fresh read, even during a periodic request.
		void refreshStatus(true);
	}, [queueRevision, refreshStatus]);

	const busy = action !== null || status?.busy === true;
	const canOperate = !busy && status?.publicationEnabled === true;
	const recovery = status?.recovery ?? "none";
	const canPublish = canOperate && recovery === "none" && (status?.pendingCount ?? 0) > 0;
	const canRecover = canOperate && recovery !== "none";
	const candidate = status?.retryCandidate;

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
					await onLocalApplied?.();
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
				<button type="button" className={CREATE_BUTTON_CLASS} onClick={onNewUuidTask}>
					Новая задача с UUID
				</button>
				<button type="button" className={BUTTON_CLASS} disabled={!canPublish} onClick={() => void run("publish")}>
					Зафиксировать задачи ({count})
				</button>
				{recovery !== "none" && (
					<button type="button" className={BUTTON_CLASS} disabled={!canRecover} onClick={() => void run("recover")}>
						Повторить проверку
					</button>
				)}
				{candidate && recovery === "unknown" && (
					<button type="button" className={BUTTON_CLASS} disabled={!canRecover} onClick={() => void run("retry")}>
						Повторить отправку этой партии
					</button>
				)}
			</div>
			<div aria-live="polite" className="space-y-1 text-sm text-gray-600 dark:text-gray-300">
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
								<li key={path} className="break-all">
									<code>{path}</code> ({id})
								</li>
							))}
						</ul>
					</div>
				)}
			</div>
			{(statusError || operationError) && (
				<div role="alert" className="text-sm text-red-700 dark:text-red-300">
					{statusError && <p>{statusError}</p>}
					{operationError && <p>{operationError}</p>}
				</div>
			)}
		</div>
	);
}
