import packageJson from "../../package.json";

// This will be replaced at build time for compiled executables
declare const __EMBEDDED_VERSION__: string | undefined;

export function formatForkVersion(version: string): string {
	return `${version}-${packageJson.backlogForkSuffix}`;
}

export async function getVersion(): Promise<string> {
	return formatForkVersion(typeof __EMBEDDED_VERSION__ === "undefined" ? packageJson.version : __EMBEDDED_VERSION__);
}
