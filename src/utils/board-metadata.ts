import type { BacklogConfig, ParticipantRole } from "../types/index.ts";
import { resolveTaskTypeValue } from "./task-type-config.ts";

export const PARTICIPANT_ROLES = ["PO", "PM", "Analyst", "Developer", "QA"] as const;
export const isParticipantRole = (value: unknown): value is ParticipantRole =>
	PARTICIPANT_ROLES.some((role) => role === value);
export const isParticipantLogin = (value: unknown): value is string =>
	typeof value === "string" && /^@[^\s@]+$/u.test(value);
export const isTaskTypeColor = (value: unknown): value is string =>
	typeof value === "string" && /^#[\da-f]{6}$/i.test(value);

function entriesOf(value: unknown): Array<[unknown, unknown]> | undefined {
	if (value instanceof Map) return [...value];
	if (value && typeof value === "object" && !Array.isArray(value)) return Object.entries(value);
}

export function readParticipantRoles(value: unknown): Record<string, ParticipantRole> {
	return Object.fromEntries(
		(entriesOf(value) ?? []).flatMap(([login, role]) =>
			isParticipantLogin(login) && isParticipantRole(role) ? [[login.toLowerCase(), role]] : [],
		),
	);
}

export function readTaskTypeColors(
	config: Pick<BacklogConfig, "types">,
	value: unknown,
	strict = false,
): Record<string, string> {
	const entries = entriesOf(value);
	if (!entries && strict) throw new Error("Expected a mapping of task types to #RRGGBB colors.");
	const colors = new Map<string, string>();
	for (const [type, color] of entries ?? []) {
		const name = typeof type === "string" ? resolveTaskTypeValue(type, config) : undefined;
		if (name && isTaskTypeColor(color) && !colors.has(name)) colors.set(name, color.toLowerCase());
		else if (strict) throw new Error("Use only known task types, each once, with a #RRGGBB color.");
	}
	return Object.fromEntries(colors);
}

export function taskTypeBadgeStyle(color: unknown): { backgroundColor: string; color: string } | undefined {
	if (!isTaskTypeColor(color)) return undefined;
	const linear = (index: number) => {
		const channel = Number.parseInt(color.slice(index, index + 2), 16) / 255;
		return channel <= 0.04045 ? channel / 12.92 : ((channel + 0.055) / 1.055) ** 2.4;
	};
	const luminance = 0.2126 * linear(1) + 0.7152 * linear(3) + 0.0722 * linear(5);
	return { backgroundColor: color, color: luminance >= 0.179 ? "#000000" : "#ffffff" };
}
