import { type FormEvent, useState } from "react";
import { Link, useParams } from "react-router-dom";
import type { Release, ReleaseComponent, ReleaseDetail } from "../../types/release";
import { canonicalTaskId } from "../../utils/task-id";
import { useBrowserAccess } from "../contexts/BrowserAccessContext";
import { useI18n } from "../contexts/I18nContext";
import { releaseErrorMessage, useReleaseRead } from "../hooks/useReleaseRead";
import { ApiError, type ReleaseGenerationKind } from "../lib/api";
import { APP_PAGES } from "../lib/app-pages";
import { Breadcrumb, PageHeader } from "./PageHeader";
import { ReleaseField, releaseHttpUrl, releasePath, ReleaseReadError, ReleaseTaskPicker } from "./ReleaseForm";
import { Button, ButtonLink, INPUT_FIELD, PlusIcon } from "./ui";

const releasesPage = APP_PAGES.releases;
const displayDate = (release: Release) =>
	release.status === "completed" ? release.completedDate : release.plannedDate;
const releaseDateLabel = (release: Release) => (release.status === "completed" ? "release.actualDate" : "release.plannedDate");

function ReleaseStatus({ status }: { status: Release["status"] }) {
	const { t } = useI18n();
	return (
		<span className="w-fit rounded-chip border border-line bg-surface-2 px-2 py-0.5 text-xs text-ink-2">
			{t(status === "open" ? "release.open" : "release.completed")}
		</span>
	);
}

function ReleaseDate({ release }: { release: Release }) {
	const date = displayDate(release);
	return (
		<time dateTime={date ?? undefined} className="font-mono text-[13px]">
			{date}
		</time>
	);
}

export function ReleasesPage() {
	const { t } = useI18n();
	const { result, retry } = useReleaseRead((api) => api.fetchReleases());
	const releases =
		result.state === "ready"
			? result.value.toSorted(
					(a, b) => (displayDate(b) ?? "").localeCompare(displayDate(a) ?? "") || a.id.localeCompare(b.id),
				)
			: [];
	return (
		<>
			<PageHeader title={t(releasesPage.labelKey)}>
				<div>
					<ButtonLink to={`${releasesPage.path}/new`} variant="primary" leadingIcon={<PlusIcon />}>
						{t("release.create")}
					</ButtonLink>
				</div>
			</PageHeader>
			<div className="panel-gutter max-w-4xl py-5">
				{result.state === "loading" && (
					<p role="status" className="text-ink-3">
						{t("release.loadingList")}
					</p>
				)}
				{result.state === "error" && (
					<ReleaseReadError title={t("release.loadFailed")} message={releaseErrorMessage(result.error)} retry={retry} />
				)}
				{result.state === "ready" &&
					(releases.length === 0 ? (
						<p className="text-ink-3">{t("release.empty")}</p>
					) : (
						<ul className="overview-card divide-y divide-line-soft">
							{releases.map((release) => (
								<li key={release.id}>
									<Link
										to={releasePath(release.id)}
										className="grid items-center gap-x-4 gap-y-1 px-3 py-2 hover:bg-hover focus-ring sm:grid-cols-[minmax(0,1fr)_auto_auto]"
									>
										<span className="min-w-0 wrap-anywhere">
											<span className="font-medium text-ink">{release.project}</span>{" "}
											<span className="font-mono text-xs text-ink-3">{release.id}</span>
										</span>
										<span className="text-[13px] text-ink-2">
											{t(releaseDateLabel(release))}: <ReleaseDate release={release} />
										</span>
										<ReleaseStatus status={release.status} />
									</Link>
								</li>
							))}
						</ul>
					))}
			</div>
		</>
	);
}

function ReleaseComponents({ title, components }: { title: string; components: ReleaseComponent[] }) {
	const { t } = useI18n();
	return (
		<section className="overview-card min-w-0 space-y-2 p-3">
			<h2 className="section-caption">{title}</h2>
			{components.length ? (
				<ul className="divide-y divide-line-soft">
					{components.map(({ name, tag, rollback }, index) => (
						<li key={index} className="py-1.5 text-sm wrap-anywhere">
							<span className="font-medium">{name}</span> <code>{tag}</code>{" "}
							<span className="text-ink-2">
								({t("release.rollback")} <code>{rollback}</code>)
							</span>
						</li>
					))}
				</ul>
			) : (
				<p className="text-sm text-ink-3">{t("release.noComponents")}</p>
			)}
		</section>
	);
}

function ReleaseOverview({ release }: { release: Release }) {
	const { t } = useI18n();
	const url = releaseHttpUrl(release.deploymentUrl);
	return (
		<>
			<div className="flex flex-wrap items-center gap-x-4 gap-y-1">
				<ReleaseStatus status={release.status} />
				<span className="text-sm text-ink-2">
					{t(releaseDateLabel(release))}: <ReleaseDate release={release} />
				</span>
			</div>
			<dl className="space-y-3 text-sm">
				<div>
					<dt className="font-medium text-ink-2">{t("release.deploymentUrl")}</dt>
					<dd className="wrap-anywhere">
						{url ? (
							<a href={url} className="rounded-sm underline focus-ring">
								{url}
							</a>
						) : (
							release.deploymentUrl
						)}
					</dd>
				</div>
				<div>
					<dt className="font-medium text-ink-2">{t("release.description")}</dt>
					<dd className="whitespace-pre-wrap wrap-anywhere">{release.description}</dd>
				</div>
			</dl>
			<div className="grid gap-3 sm:grid-cols-2">
				<ReleaseComponents title={t("release.frontend")} components={release.frontend} />
				<ReleaseComponents title={t("release.backend")} components={release.backend} />
			</div>
		</>
	);
}

type GenerationFailure = { message: string; taskIds?: string[]; unavailableTaskIds?: string[]; prompt?: string };

function generationFailure(error: unknown): GenerationFailure {
	const message = releaseErrorMessage(error);
	if (!(error instanceof ApiError) || error.status !== 422 || typeof error.data !== "object" || !error.data)
		return { message };
	const { taskIds, unavailableTaskIds, prompt } = error.data as Omit<GenerationFailure, "message">;
	return { message, taskIds, unavailableTaskIds, prompt };
}

const generationLabels = {
	log: {
		title: "release.logTitle",
		action: "release.generateLog",
		empty: "release.logEmpty",
		copy: "release.copyLog",
		missing: "release.missingJira",
	},
	checks: {
		title: "release.checksTitle",
		action: "release.generateChecks",
		empty: "release.checksEmpty",
		copy: "release.copyChecks",
		missing: "release.missingChecks",
	},
} as const;

function CopyText({ text, action }: { text: string; action: string }) {
	const { t } = useI18n();
	const [notice, setNotice] = useState<{ ok: boolean; text: string } | null>(null);
	async function copy() {
		try {
			await navigator.clipboard.writeText(text);
			setNotice({ ok: true, text });
		} catch {
			setNotice({ ok: false, text });
		}
	}
	return (
		<div className="space-y-2">
			<pre className="rounded-control bg-surface-2 p-3 font-mono text-xs whitespace-pre-wrap wrap-anywhere">{text}</pre>
			<div className="flex flex-wrap items-center gap-2">
				<Button size="sm" onClick={() => void copy()}>
					{action}
				</Button>
				{notice?.text === text &&
					(notice.ok ? (
						<span role="status" className="text-sm text-ink-2">
							{t("release.copied")}
						</span>
					) : (
						<span role="alert" className="text-sm text-blocked">
							{t("release.copyFailed")}
						</span>
					))}
			</div>
		</div>
	);
}

function GeneratedText({
	kind,
	text,
	failure,
	pending,
	disabled,
	onGenerate,
}: {
	kind: ReleaseGenerationKind;
	text: string | null;
	failure?: GenerationFailure;
	pending: boolean;
	disabled: boolean;
	onGenerate: () => void;
}) {
	const { t } = useI18n();
	const labels = generationLabels[kind];
	return (
		<section aria-label={t(labels.title)} className="overview-card min-w-0 space-y-3 p-3">
			<div className="flex flex-wrap items-center justify-between gap-2">
				<h2 className="section-caption">{t(labels.title)}</h2>
				<Button disabled={disabled} onClick={onGenerate}>
					{t(pending ? "release.generating" : labels.action)}
				</Button>
			</div>
			{text === null ? (
				<p className="text-sm text-ink-3">{t(labels.empty)}</p>
			) : (
				<CopyText text={text} action={t(labels.copy)} />
			)}
			{failure && (
				<div className="space-y-2">
					<div role="alert" className="text-sm text-blocked wrap-anywhere">
						<p>{failure.message}</p>
						{!!failure.taskIds?.length && (
							<p>
								{t(labels.missing)}: {failure.taskIds.join(", ")}
							</p>
						)}
						{!!failure.unavailableTaskIds?.length && <p>{t("release.unavailableTasks", { ids: failure.unavailableTaskIds.join(", ") })}</p>}
					</div>
					{kind === "checks" && failure.prompt && <CopyText text={failure.prompt} action={t("release.copyPrompt")} />}
				</div>
			)}
		</section>
	);
}

type DetailReadStatus = { state: "loading" } | { state: "error"; error: unknown };

function isCompletedReleaseConflict(error: unknown): boolean {
	// This endpoint has no machine-readable cause; other 409 responses may come from the route guard.
	return error instanceof ApiError && error.status === 409 && error.message === "Релиз уже завершён.";
}

function ReleaseDetailContent({ initial }: { initial: ReleaseDetail }) {
	const { t } = useI18n();
	const { apiClient } = useBrowserAccess();
	const [release, setRelease] = useState(initial);
	const [refresh, setRefresh] = useState<DetailReadStatus | null>(null);
	const [editing, setEditing] = useState<"tasks" | "complete" | null>(null);
	const [taskIds, setTaskIds] = useState<string[]>([]);
	const [pending, setPending] = useState<"tasks" | "complete" | ReleaseGenerationKind | null>(null);
	const [editError, setEditError] = useState<{ error: unknown } | null>(null);
	const [failures, setFailures] = useState<Partial<Record<ReleaseGenerationKind, GenerationFailure>>>({});
	const { id, tasks } = release;

	async function refreshDetail() {
		setRefresh({ state: "loading" });
		try {
			const updated = await apiClient.fetchRelease(id);
			if (updated.members.length !== release.members.length) setFailures({});
			setRelease(updated);
			setRefresh(null);
		} catch (error) {
			setRefresh({ state: "error", error });
		}
	}

	async function addTasks(event: FormEvent<HTMLFormElement>) {
		event.preventDefault();
		if (pending || taskIds.length === 0) return;
		setEditError(null);
		setPending("tasks");
		try {
			await apiClient.addReleaseTasks(id, taskIds);
			setTaskIds([]);
			setEditing(null);
			await refreshDetail();
		} catch (error) {
			setEditError({ error });
		} finally {
			setPending(null);
		}
	}

	async function complete(event: FormEvent<HTMLFormElement>) {
		event.preventDefault();
		if (pending) return;
		const date = String(new FormData(event.currentTarget).get("date") ?? "");
		setEditError(null);
		setPending("complete");
		try {
			await apiClient.completeRelease(id, date);
			setEditing(null);
			await refreshDetail();
		} catch (error) {
			setEditError({ error });
		} finally {
			setPending(null);
		}
	}

	async function generate(kind: ReleaseGenerationKind) {
		if (pending) return;
		setPending(kind);
		setFailures((current) => ({ ...current, [kind]: undefined }));
		try {
			await apiClient.generateRelease(id, kind);
			await refreshDetail();
		} catch (error) {
			if (error instanceof ApiError && error.status === 422) setRelease((current) => ({ ...current, [kind]: null }));
			setFailures((current) => ({ ...current, [kind]: generationFailure(error) }));
		} finally {
			setPending(null);
		}
	}

	if (refresh) {
		return <ReleaseDetailReadStatus id={id} result={refresh} retry={() => void refreshDetail()} />;
	}

	return (
		<>
			<PageHeader title={release.project}>
				<Breadcrumb page={{ label: t(releasesPage.labelKey), to: releasesPage.path }} recordId={id} />
			</PageHeader>
			<div className="panel-gutter max-w-4xl space-y-5 py-5">
				<ReleaseOverview release={release} />
				<section className="overview-card space-y-3 p-3">
					<div className="flex flex-wrap items-center justify-between gap-2">
						<h2 className="section-caption">{t("release.members")}</h2>
						{release.status === "open" && editing === null && (
							<div className="flex flex-wrap gap-2">
								<Button disabled={pending !== null} onClick={() => setEditing("tasks")}>
									{t("release.addTasks")}
								</Button>
								<Button variant="primary" disabled={pending !== null} onClick={() => setEditing("complete")}>
									{t("release.complete")}
								</Button>
							</div>
						)}
					</div>
					{tasks.length === 0 ? (
						<p className="text-sm text-ink-3">{t("release.noMembers")}</p>
					) : (
						<ul className="divide-y divide-line-soft">
							{tasks.map(({ id: taskId, title, status }) => (
								<li key={taskId} className="grid gap-x-3 gap-y-1 py-2 text-sm sm:grid-cols-[auto_minmax(0,1fr)_auto]">
									<span className="font-mono text-xs text-ink-2">{taskId}</span>
									{title === null ? (
										<span className="text-ink-3">{t("release.taskUnavailable")}</span>
									) : (
										<span className="wrap-anywhere">{title}</span>
									)}
									{status !== null && <span className="text-ink-2 wrap-anywhere">{status}</span>}
								</li>
							))}
						</ul>
					)}
					{editing !== null && (
						<form onSubmit={editing === "tasks" ? addTasks : complete} className="border-t border-line-soft pt-3">
							<fieldset disabled={pending !== null} className="min-w-0 space-y-2">
								<legend className="pb-2 text-sm font-medium">
									{t(editing === "tasks" ? "release.addTasks" : "release.complete")}
								</legend>
								{editing === "tasks" ? (
									<ReleaseTaskPicker
										selected={taskIds}
										onChange={setTaskIds}
										excluded={new Set(release.members.map((member) => canonicalTaskId(member.id)))}
									/>
								) : (
									<ReleaseField label={t("release.actualDate")}>
										<input
											name="date"
											type="date"
											min="0001-01-01"
											max="9999-12-31"
											required
											className={`${INPUT_FIELD} max-w-64`}
										/>
									</ReleaseField>
								)}
								{editError && (
									<p role="alert" className="text-sm text-blocked wrap-anywhere">
										{isCompletedReleaseConflict(editError.error)
											? t("release.alreadyCompleted") : releaseErrorMessage(editError.error)}
									</p>
								)}
								<div className="flex flex-wrap gap-2">
									<Button type="submit" variant="primary" disabled={editing === "tasks" && taskIds.length === 0}>
										{t(pending === editing
											? "common.savingEllipsis"
											: editing === "tasks"
												? "release.addSelected"
												: "release.confirmComplete")}
									</Button>
									<Button
										variant="quiet"
										onClick={() => {
											setEditing(null);
											setEditError(null);
											setTaskIds([]);
										}}
									>
										{t("common.cancel")}
									</Button>
								</div>
							</fieldset>
						</form>
					)}
				</section>
				{(["log", "checks"] as const).map((kind) => (
					<GeneratedText
						key={kind}
						kind={kind}
						text={release[kind]}
						failure={failures[kind]}
						pending={pending === kind}
						disabled={pending !== null}
						onGenerate={() => void generate(kind)}
					/>
				))}
			</div>
		</>
	);
}

function ReleaseDetailReadStatus({ id, result, retry }: { id: string; result: DetailReadStatus; retry: () => void }) {
	const { t } = useI18n();
	return (
		<>
			<PageHeader title={t("release.title")}>
				<Breadcrumb page={{ label: t(releasesPage.labelKey), to: releasesPage.path }} recordId={id} />
			</PageHeader>
			<div className="panel-gutter py-5">
				{result.state === "loading" ? (
					<p role="status" className="text-ink-3">
						{t("release.loadingDetail")}
					</p>
				) : (
					<ReleaseReadError title={t("release.openFailed")}
						message={result.error instanceof ApiError && result.error.status === 404 ? t("release.notFound") : releaseErrorMessage(result.error)}
						retry={retry} />
				)}
			</div>
		</>
	);
}

function ReleaseDetailReader({ id }: { id: string }) {
	const { result, retry } = useReleaseRead((api) => api.fetchRelease(id));
	if (result.state === "ready") return <ReleaseDetailContent initial={result.value} />;
	return <ReleaseDetailReadStatus id={id} result={result} retry={retry} />;
}

export function ReleaseDetailPage() {
	const { id = "" } = useParams();
	return <ReleaseDetailReader key={id} id={id} />;
}
