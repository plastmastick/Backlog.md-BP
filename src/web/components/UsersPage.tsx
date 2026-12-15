import { useEffect, useState } from "react";
import type { ParticipantRole } from "../../types";
import { isParticipantRole, PARTICIPANT_ROLES } from "../../utils/board-metadata";
import { useBrowserAccess } from "../contexts/BrowserAccessContext";
import { useI18n } from "../contexts/I18nContext";

export default function UsersPage() {
	const { apiClient, canWrite } = useBrowserAccess();
	const { t } = useI18n();
	const [entries, setEntries] = useState<Array<{ login: string; role: ParticipantRole | null }>>();
	const [pending, setPending] = useState(false);
	const [error, setError] = useState<"boardMetadata.usersReadError" | "boardMetadata.roleSaveError">();
	useEffect(() => {
		let current = true;
		void apiClient.fetchParticipantRoles().then(
			(users) => { if (current) setEntries(users); },
			() => { if (current) setError("boardMetadata.usersReadError"); },
		);
		return () => { current = false; };
	}, [apiClient]);

	async function save(login: string, value: string) {
		if (!canWrite || pending || (value !== "" && !isParticipantRole(value))) return;
		const role = isParticipantRole(value) ? value : null;
		setPending(true);
		setError(undefined);
		try {
			await apiClient.updateParticipantRole(login, role);
			setEntries((previous) => previous?.map((row) => row.login.toLowerCase() === login.toLowerCase() ? { ...row, role } : row));
		} catch {
			setError("boardMetadata.roleSaveError");
		} finally {
			setPending(false);
		}
	}

	return <main className="mx-auto grid max-w-3xl gap-4 p-4 sm:p-6">
		<h1 className="text-xl font-semibold text-ink">{t("boardMetadata.users")}</h1>
		<p className="text-sm text-ink-2">{t("boardMetadata.rolesHelp")}</p>
		{error && <p role="alert" className="text-sm text-blocked">{t(error)}</p>}
		{!entries && !error && <p role="status">{t("common.loading")}</p>}
		{entries?.length === 0 && <p>{t("boardMetadata.noUsers")}</p>}
		{Boolean(entries?.length) && <ul aria-busy={pending} className="divide-y divide-line rounded-control border border-line px-3">
			{entries?.map(({ login, role }, index) => <li key={`${login}:${index}`} className="flex flex-wrap items-center justify-between gap-2 py-2">
				<span className="font-mono text-sm wrap-anywhere">{login}</span>
				{canWrite ? <select aria-label={t("boardMetadata.roleFor", { login })} disabled={pending}
					className="property-field min-w-32 [&_option]:bg-[Canvas] [&_option]:text-[CanvasText] [&_option:checked]:bg-[Highlight] [&_option:checked]:text-[HighlightText]"
					value={role ?? ""} onChange={(event) => void save(login, event.target.value)}>
					<option value="">{t("common.none")}</option>
					{PARTICIPANT_ROLES.map((name) => <option key={name}>{name}</option>)}
				</select> : <span>{role ?? t("common.none")}</span>}
			</li>)}
		</ul>}
	</main>;
}
