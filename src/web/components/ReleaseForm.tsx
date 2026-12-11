import { type FormEvent, type ReactNode, useRef, useState } from "react";
import { Navigate } from "react-router-dom";
import type { ReleaseComponent } from "../../types/release";
import { canonicalTaskId } from "../../utils/task-id";
import { useBrowserAccess } from "../contexts/BrowserAccessContext";
import { releaseErrorMessage, useReleaseRead } from "../hooks/useReleaseRead";
import type { ApiClient } from "../lib/api";
import { APP_PAGES } from "../lib/app-pages";
import { PageHeader } from "./PageHeader";
import { Button, ButtonLink, INPUT_FIELD, PlusIcon } from "./ui";

const releasesPath = APP_PAGES.releases.path;
const componentFields = { name: "Компонент", tag: "Тег", rollback: "Версия отката" } as const;
const componentKeys = ["name", "tag", "rollback"] as const;

export function releasePath(id: string) {
	return `${releasesPath}/${encodeURIComponent(id)}`;
}

export function ReleaseReadError({ title, message, retry }: { title: string; message: string; retry: () => void }) {
	return (
		<div className="space-y-2">
			<p role="alert" className="text-blocked wrap-anywhere">
				{title}: {message}
			</p>
			<Button onClick={retry}>Повторить</Button>
		</div>
	);
}

export function ReleaseField({ label, children }: { label: string; children: ReactNode }) {
	return (
		<label className="flex min-w-0 flex-col gap-1 text-[13px] font-medium text-ink-2">
			{label}
			{children}
		</label>
	);
}

async function fetchPublishedTasks(api: ApiClient) {
	const tasks = (
		await Promise.all([
			api.fetchTasks({ crossBranch: false }),
			api.fetchTasks({ crossBranch: false, state: "completed" }),
			api.fetchTasks({ crossBranch: false, state: "archived" }),
		])
	).flat();
	const byId = new Map<string, (typeof tasks)[number] | null>();
	for (const task of tasks) {
		const id = canonicalTaskId(task.id);
		byId.set(id, byId.has(id) ? null : task);
	}
	return [...byId.values()]
		.filter((task) => task !== null)
		.sort((a, b) => a.id.localeCompare(b.id, undefined, { numeric: true }));
}

export function ReleaseTaskPicker({
	selected,
	onChange,
	excluded,
}: {
	selected: string[];
	onChange: (ids: string[]) => void;
	excluded?: ReadonlySet<string>;
}) {
	const { result, retry } = useReleaseRead(fetchPublishedTasks);
	const [query, setQuery] = useState("");
	const term = query.trim().toLowerCase();
	const tasks = result.state === "ready" ? result.value.filter((task) => !excluded?.has(canonicalTaskId(task.id))) : [];
	const matches = tasks.filter((task) => `${task.id} ${task.title}`.toLowerCase().includes(term));
	return (
		<div className="space-y-2">
			{result.state === "loading" && (
				<p role="status" className="text-ink-3">
					Загрузка задач…
				</p>
			)}
			{result.state === "error" && (
				<ReleaseReadError title="Не удалось загрузить задачи" message={result.message} retry={retry} />
			)}
			{result.state === "ready" &&
				(tasks.length === 0 ? (
					<p className="text-ink-3">Нет доступных задач для выбора.</p>
				) : (
					<>
						<ReleaseField label="Поиск по ID или названию">
							<input
								type="search"
								value={query}
								onChange={(event) => setQuery(event.target.value)}
								className={INPUT_FIELD}
							/>
						</ReleaseField>
						{matches.length === 0 ? (
							<p className="text-ink-3">Задачи не найдены.</p>
						) : (
							<ul className="max-h-64 divide-y divide-line-soft overflow-y-auto rounded-control border border-line">
								{matches.map(({ id, title }) => (
									<li key={id}>
										<label className="flex min-h-9 cursor-pointer items-start gap-2 p-2 text-[13px] hover:bg-hover">
											<input
												type="checkbox"
												checked={selected.includes(id)}
												className="mt-0.5 shrink-0"
												onChange={(event) => {
													onChange(event.target.checked ? [...selected, id] : selected.filter((item) => item !== id));
												}}
											/>
											<span className="min-w-0 wrap-anywhere">
												<span className="font-mono text-ink-3">{id}</span> {title}
											</span>
										</label>
									</li>
								))}
							</ul>
						)}
					</>
				))}
			{selected.length > 0 && <p className="text-[13px] text-ink-2 wrap-anywhere">Выбраны: {selected.join(", ")}</p>}
		</div>
	);
}

function ComponentFields({ side, label }: { side: "frontend" | "backend"; label: string }) {
	const [rows, setRows] = useState<number[]>([]);
	const nextRow = useRef(0);
	return (
		<fieldset className="min-w-0 space-y-3 rounded-control border border-line p-3">
			<legend className="px-1 text-sm font-medium">{label}</legend>
			{rows.map((id, index) => (
				<div key={id} className="grid gap-2 border-b border-line-soft pb-3 sm:grid-cols-3">
					{componentKeys.map((key) => (
						<ReleaseField key={key} label={componentFields[key]}>
							<input name={`${side}.${key}`} className={INPUT_FIELD} />
						</ReleaseField>
					))}
					<div className="sm:col-span-3">
						<Button
							size="sm"
							variant="quiet"
							aria-label={`${label}: удалить строку ${index + 1}`}
							onClick={() => setRows(rows.filter((row) => row !== id))}
						>
							Удалить строку
						</Button>
					</div>
				</div>
			))}
			<Button size="sm" leadingIcon={<PlusIcon />} onClick={() => setRows([...rows, nextRow.current++])}>
				Добавить компонент
			</Button>
		</fieldset>
	);
}

function componentRows(form: FormData, side: "frontend" | "backend", label: string): ReleaseComponent[] {
	const names = form.getAll(`${side}.name`);
	const tags = form.getAll(`${side}.tag`);
	const rollbacks = form.getAll(`${side}.rollback`);
	return names.flatMap((name, index) => {
		const row = {
			name: String(name).trim(),
			tag: String(tags[index]).trim(),
			rollback: String(rollbacks[index]).trim(),
		};
		if (!row.name && !row.tag && !row.rollback) return [];
		if (!row.name || !row.tag || !row.rollback) {
			throw new Error(`${label}, строка ${index + 1}: укажите компонент, тег и версию отката.`);
		}
		return [row];
	});
}

export function releaseHttpUrl(value: string) {
	if (!/^https?:\/\//i.test(value)) return null;
	return URL.canParse(value) ? value : null;
}

export function ReleaseCreatePage() {
	const { apiClient } = useBrowserAccess();
	const [taskIds, setTaskIds] = useState<string[]>([]);
	const [busy, setBusy] = useState(false);
	const [error, setError] = useState<string | null>(null);
	const [createdId, setCreatedId] = useState<string | null>(null);

	async function submit(event: FormEvent<HTMLFormElement>) {
		event.preventDefault();
		if (busy) return;
		const form = new FormData(event.currentTarget);
		const value = (name: string) => String(form.get(name) ?? "").trim();
		const project = value("project");
		const deploymentUrl = value("deploymentUrl");
		const description = value("description");
		const plannedDate = value("plannedDate");
		setError(null);
		try {
			if (!project || !deploymentUrl || !description || !plannedDate)
				throw new Error("Заполните все обязательные поля.");
			if (!releaseHttpUrl(deploymentUrl))
				throw new Error("Введите абсолютный URL выкатки с протоколом HTTP или HTTPS.");
			const frontend = componentRows(form, "frontend", "Фронт");
			const backend = componentRows(form, "backend", "Бэк");
			setBusy(true);
			const created = await apiClient.createRelease({
				project,
				deploymentUrl,
				description,
				plannedDate,
				frontend,
				backend,
				taskIds,
			});
			setCreatedId(created.id);
		} catch (reason) {
			setError(releaseErrorMessage(reason));
		} finally {
			setBusy(false);
		}
	}

	if (createdId) return <Navigate to={releasePath(createdId)} replace />;
	return (
		<>
			<PageHeader title="Создать релиз">
				<ButtonLink to={releasesPath}>К списку релизов</ButtonLink>
			</PageHeader>
			<form onSubmit={submit} className="panel-gutter max-w-4xl py-5">
				<fieldset disabled={busy} className="min-w-0 space-y-4">
					<div className="grid gap-3 sm:grid-cols-2">
						<ReleaseField label="Проект">
							<input name="project" required className={INPUT_FIELD} />
						</ReleaseField>
						<ReleaseField label="URL выкатки">
							<input name="deploymentUrl" type="url" required className={INPUT_FIELD} />
						</ReleaseField>
						<ReleaseField label="Плановая дата">
							<input
								name="plannedDate"
								type="date"
								min="0001-01-01"
								max="9999-12-31"
								required
								className={INPUT_FIELD}
							/>
						</ReleaseField>
					</div>
					<ReleaseField label="Краткое описание">
						<textarea name="description" required rows={3} className={`${INPUT_FIELD} h-auto py-2`} />
					</ReleaseField>
					<ComponentFields side="frontend" label="Фронт" />
					<ComponentFields side="backend" label="Бэк" />
					<fieldset className="min-w-0 space-y-2 rounded-control border border-line p-3">
						<legend className="px-1 text-sm font-medium">Задачи релиза</legend>
						<ReleaseTaskPicker selected={taskIds} onChange={setTaskIds} />
					</fieldset>
					{error && (
						<p role="alert" className="text-blocked wrap-anywhere">
							{error}
						</p>
					)}
					<Button type="submit" variant="primary">
						{busy ? "Сохранение…" : "Создать релиз"}
					</Button>
				</fieldset>
			</form>
		</>
	);
}
