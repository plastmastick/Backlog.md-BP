import type { BoardProject } from "../../types";
import { useI18n } from "../contexts/I18nContext";

export default function BoardProjectSelect({
	projects,
	value,
	onChange,
	required = false,
}: {
	projects: readonly BoardProject[];
	value: string;
	onChange: (value: string) => void;
	required?: boolean;
}) {
	const { t } = useI18n();
	return (
		<select
			aria-label={t("boardProject.label")}
			className="property-field w-full min-w-0 text-ink"
			value={value}
			required={required}
			onChange={(event) => onChange(event.target.value)}
		>
			<option value="">{t(required ? "boardProject.choose" : "boardProject.none")}</option>
			{projects.map(({ key, name, code }) => (
				<option key={key} value={key}>{name} ({code})</option>
			))}
		</select>
	);
}
