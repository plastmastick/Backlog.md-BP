import { useEffect, useEffectEvent, useReducer, useState } from "react";
import { useBrowserAccess } from "../contexts/BrowserAccessContext";
import type { ApiClient } from "../lib/api";

type ReleaseRead<T> = { state: "loading" } | { state: "error"; message: string } | { state: "ready"; value: T };

export function releaseErrorMessage(error: unknown): string {
	return error instanceof Error ? error.message : String(error);
}

export function useReleaseRead<T>(read: (api: ApiClient) => Promise<T>) {
	const { apiClient } = useBrowserAccess();
	const [result, setResult] = useState<ReleaseRead<T>>({ state: "loading" });
	const [attempt, retry] = useReducer((current) => current + 1, 0);
	const load = useEffectEvent(read);
	// biome-ignore lint/correctness/useExhaustiveDependencies: a retry starts a new read of the same endpoint
	useEffect(() => {
		let active = true;
		setResult({ state: "loading" });
		void load(apiClient).then(
			(value) => {
				if (active) setResult({ state: "ready", value });
			},
			(error) => {
				if (active) setResult({ state: "error", message: releaseErrorMessage(error) });
			},
		);
		return () => {
			active = false;
		};
	}, [apiClient, attempt]);
	return { result, retry };
}
