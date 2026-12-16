import { useCallback, useEffect, useEffectEvent, useRef, useState } from "react";
import { useBrowserAccess } from "../contexts/BrowserAccessContext";
import { useI18n } from "../contexts/I18nContext";
import { useBoardTaskLabeler } from "../contexts/ProjectContext";
import { ApiError, type UuidTaskPublicationResult, type UuidTaskQueueStatus } from "../lib/api";
import { Button, PlusIcon } from "./ui";

const POLL_INTERVAL_MS = 5_000;
const INCOMING_INTERVAL_MS = 60_000;
type SyncAction = "publish" | "recover" | "retry" | "refresh";

interface Props {
	onNewUuidTask: () => void;
	onLocalApplied: () => Promise<void>;
	queueRevision: number;
}

export default function UuidTaskControls({ onNewUuidTask, onLocalApplied, queueRevision }: Props) {
	const { apiClient } = useBrowserAccess();
	const { t } = useI18n();
	const [status, setStatus] = useState<UuidTaskQueueStatus | null>(null);
	const [statusError, setStatusError] = useState<{ diagnostic: string } | { unavailable: true } | null>(null);
	const [action, setAction] = useState<SyncAction | null>(null);
	const [operationError, setOperationError] = useState<{ diagnostic: string } | { key: "board.syncReloadFailed" | "board.syncResponseLost" } | null>(null);
	const [operationResult, setOperationResult] = useState<UuidTaskPublicationResult | null>(null);
	const [refreshMessage, setRefreshMessage] = useState<string | null>(null);
	const statusRequest = useRef<AbortController | null>(null);
	const incomingRequest = useRef<Promise<{ incomingCount: number | null }> | null>(null);
	const incomingUnknown = useRef(false);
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
				if (next.incomingCount === null) incomingUnknown.current = false;
				setStatus(incomingUnknown.current ? { ...next, incomingCount: null } : next);
				setStatusError(null);
			}
		} catch (error) {
			if (statusRequest.current === request) {
				setStatus(null);
				setStatusError(error instanceof ApiError ? { diagnostic: error.message } : { unavailable: true });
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
			incomingRequest.current = null;
		};
	}, [refreshStatus]);

	// biome-ignore lint/correctness/useExhaustiveDependencies: a queue revision requests a fresh read even during a poll.
	useEffect(() => {
		void refreshStatus(true);
	}, [queueRevision, refreshStatus]);

	const busy = action !== null || status?.busy === true;
	const canOperate = !busy && status?.publicationEnabled === true;
	const refreshEnabled = status?.refreshEnabled === true;
	const canRefresh = !busy && refreshEnabled;
	const blockedReason = status?.publicationBlockedReason;
	const recovery = status?.recovery ?? "none";
	const canPublish = canOperate && !blockedReason && recovery === "none" && (status?.pendingCount ?? 0) > 0;
	const canRecover = canOperate && recovery !== "none";
	const candidate = status?.retryCandidate;
	const canRetry = canOperate && !blockedReason && Boolean(candidate);

	const checkIncoming = useEffectEvent(async () => {
		if (status?.busy || running.current || incomingRequest.current) return;
		const request = apiClient.checkBoardIncoming();
		incomingRequest.current = request;
		let count: number | null = null;
		let failed = false;
		try {
			count = (await request).incomingCount;
		} catch {
			failed = true;
		}
		if (incomingRequest.current !== request) return;
		incomingRequest.current = null;
		incomingUnknown.current = failed;
		setStatus((previous) => previous && { ...previous, incomingCount: count });
		// A pending status read may have captured the previous count. Replace it without losing outgoing updates.
		if (statusRequest.current) void refreshStatus(true);
	});

	useEffect(() => {
		if (!refreshEnabled) return;
		let timer: ReturnType<typeof setTimeout>;
		let nextCheck = 0;
		const schedule = () => {
			clearTimeout(timer);
			if (document.visibilityState === "hidden") return;
			const now = Date.now();
			if (now >= nextCheck) {
				nextCheck = now + INCOMING_INTERVAL_MS;
				void checkIncoming();
			}
			timer = setTimeout(schedule, nextCheck - now);
		};
		schedule();
		document.addEventListener("visibilitychange", schedule);
		return () => {
			clearTimeout(timer);
			document.removeEventListener("visibilitychange", schedule);
		};
	}, [refreshEnabled]);

	async function run(nextAction: SyncAction) {
		if (running.current || !status) return;
		if (nextAction === "publish" && !canPublish) return;
		if (nextAction === "recover" && !canRecover) return;
		if (nextAction === "retry" && (!canRetry || !candidate)) return;
		if (nextAction === "refresh" && !canRefresh) return;
		running.current = true;
		// The explicit action gets its own fresh state, even if the earlier HTTP response arrives late.
		incomingRequest.current = null;
		setAction(nextAction);
		setOperationError(null);
		setOperationResult(null);
		setRefreshMessage(null);
		let reload = false;
		try {
			if (nextAction === "refresh") {
				const result = await apiClient.refreshBoard();
				// Reload the backing board even when the checkout did not change during this request.
				reload = true;
				if (mounted.current) {
					incomingUnknown.current = false;
					setRefreshMessage(result.message);
					setStatus((previous) => previous && { ...previous, incomingCount: result.incomingCount });
				}
			} else {
				const result =
					nextAction === "publish"
						? await apiClient.publishUuidTasks()
						: nextAction === "retry" && candidate
							? await apiClient.retryUuidTasks(candidate)
							: await apiClient.recoverUuidTasks();
				reload = result.localApplied && (result.published.length > 0 || (result.changedFileCount ?? 0) > 0);
				if (mounted.current) {
					setOperationResult(result);
					setStatus((previous) => ({
						...(previous ?? status),
						pendingCount: result.pendingCount,
						recovery: result.recovery,
						retryCandidate: result.retryCandidate,
						recoveredFiles: result.recoveredFiles,
					}));
					setStatusError(null);
				}
			}
			if (reload) await onLocalApplied();
		} catch (error) {
			if (mounted.current) {
				if (!reload && nextAction === "refresh" && !(error instanceof ApiError && error.status === 409)) {
					// A failed request can leave an older server snapshot behind. Do not redisplay it on the next status poll.
					incomingUnknown.current = true;
					setStatus((previous) => previous && { ...previous, incomingCount: null });
				}
				setOperationError(
					reload
						? { key: "board.syncReloadFailed" }
						: error instanceof ApiError
							? { diagnostic: error.message }
							: { key: "board.syncResponseLost" },
				);
			}
		} finally {
			// Fetch a fresh status even after errors: an operation may have created a recovery record.
			await refreshStatus(true);
			running.current = false;
			if (mounted.current) setAction(null);
		}
	}

	const count = status?.pendingCount;
	const taskLabel = useBoardTaskLabeler();
	const incoming = status?.incomingCount ?? 0;
	const changedFiles = operationResult?.changedFileCount ?? 0;
	const recoveredFiles = status?.recoveredFiles ?? operationResult?.recoveredFiles ?? [];
	return (
		<>
			<Button variant="primary" className="board-new-uuid" leadingIcon={<PlusIcon />} onClick={onNewUuidTask}>
				{t("taskDetails.newUuid")}
			</Button>
			<Button disabled={!canPublish} onClick={() => void run("publish")}>
				{t("board.publishTasks")}{count === undefined ? "" : ` (${count})`}
			</Button>
			<Button disabled={!canRefresh} onClick={() => void run("refresh")}>
				{t("board.refreshData")}{incoming > 0 ? ` (${incoming})` : ""}
			</Button>
			{recovery !== "none" && (
				<Button disabled={!canRecover} onClick={() => void run("recover")}>
					{t("board.checkAgain")}
				</Button>
			)}
			{candidate && (
				<Button disabled={!canRetry} onClick={() => void run("retry")}>
					{t("board.retryBatch")}
				</Button>
			)}
			<div aria-live="polite" className="basis-full min-w-0 space-y-1 text-[13px] text-ink-2 wrap-anywhere empty:hidden">
				{busy && <p>{t(action === "refresh" ? "board.refreshingData" : "board.syncInProgress")}</p>}
				{status?.publicationEnabled === false && <p>{t("board.publicationDisabled")}</p>}
				{blockedReason && <p>{blockedReason}</p>}
				{status && !refreshEnabled && <p>{t("board.refreshNotConfigured")}</p>}
				{recovery === "unknown" && <p>{t("board.publicationUnknown")}</p>}
				{recovery === "local_apply_required" && <p>{t("board.localApplyRequired")}</p>}
				{refreshMessage && <p>{refreshMessage}</p>}
				{operationResult && operationResult.published.length > 0 && (
					<p>{t("board.publishedTasks", { ids: operationResult.published.map((record) => taskLabel(record)).join(", ") })}</p>
				)}
				{changedFiles > 0 && <p>{t("board.publishedFiles", { count: changedFiles })}</p>}
				{operationResult?.warning && <p className="text-you">{operationResult.warning}</p>}
				{recoveredFiles.length > 0 && (
					<div>
						<p>{t("board.recoveredFiles")}</p>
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
				<div role="alert" className="basis-full min-w-0 text-[13px] text-blocked wrap-anywhere">
					{statusError && <p>{"diagnostic" in statusError ? statusError.diagnostic : t("board.syncStatusFailed")}</p>}
					{operationError && <p>{"diagnostic" in operationError ? operationError.diagnostic : t(operationError.key)}</p>}
				</div>
			)}
		</>
	);
}
