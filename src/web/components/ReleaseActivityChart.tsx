import type { Release } from "../../types/release";
import { useReleaseRead } from "../hooks/useReleaseRead";
import { ReleaseReadError } from "./ReleaseForm";

function completedCounts(releases: Release[]) {
	const counts = new Map<string, number>();
	for (const release of releases) {
		if (release.status !== "completed" || release.completedDate === null) continue;
		const count = release.members.filter((member) => member.isTopLevel).length;
		counts.set(release.completedDate, (counts.get(release.completedDate) ?? 0) + count);
	}
	return [...counts].sort(([left], [right]) => left.localeCompare(right));
}

function ReleaseBars({ points }: { points: [date: string, count: number][] }) {
	const max = points.reduce((largest, [, count]) => Math.max(largest, count), 1);
	return (
		<div className="overview-card min-w-0 space-y-2 p-3">
			<p className="text-xs text-ink-2">Число включений</p>
			<div className="flex items-start gap-2 font-mono text-xs">
				<div aria-hidden="true" className="flex h-32 shrink-0 flex-col justify-between text-ink-3">
					<span>{max}</span>
					<span>0</span>
				</div>
				<div
					role="region"
					aria-label="Включения по фактическим датам"
					tabIndex={0}
					className="min-w-0 flex-1 overflow-x-auto focus-ring"
				>
					<ul className="flex w-max min-w-full">
						{points.map(([date, count]) => (
							<li key={date} className="min-w-24 flex-1">
								<div role="img" aria-label={`${date}: ${count}`}>
									<div aria-hidden="true" className="relative h-32 border-x-0 border-y border-line">
										<div
											className="absolute bottom-0 left-1/2 w-9 -translate-x-1/2 rounded-t-sm bg-accent-strong"
											style={{ height: `${(count / max) * 100}%` }}
										/>
										<span
											className="absolute left-1/2 -translate-x-1/2 rounded-sm bg-surface px-1 text-ink"
											style={{ bottom: `min(calc(100% - 1rem), ${(count / max) * 100}%)` }}
										>
											{count}
										</span>
									</div>
									<time aria-hidden="true" dateTime={date} className="mt-1 block text-center text-ink-2">
										{date}
									</time>
								</div>
							</li>
						))}
					</ul>
				</div>
			</div>
			<p className="text-center text-xs text-ink-2">Фактическая дата</p>
		</div>
	);
}

export function ReleaseActivityChart() {
	const { result, retry } = useReleaseRead((api) => api.fetchReleases());
	const points = result.state === "ready" ? completedCounts(result.value) : [];
	return (
		<section aria-label="Задачи в релизах" className="flex min-w-0 flex-col gap-2">
			<h2 className="section-caption">Задачи в релизах</h2>
			{result.state === "loading" && (
				<p role="status" className="text-ink-3">
					Загрузка релизов…
				</p>
			)}
			{result.state === "error" && (
				<ReleaseReadError title="Не удалось загрузить данные релизов" message={result.message} retry={retry} />
			)}
			{result.state === "ready" &&
				(points.length ? <ReleaseBars points={points} /> : <p className="text-ink-3">Завершённых релизов пока нет.</p>)}
		</section>
	);
}
