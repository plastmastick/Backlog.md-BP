import packageJson from "../../package.json";

// This will be replaced at build time for compiled executables
declare const __EMBEDDED_VERSION__: string | undefined;

export function formatForkVersion(version: string): string {
	const separator = version.includes("+") ? "." : "+";
	return `${version}${separator}${packageJson.backlogForkSuffix}`;
}

export async function getVersion(): Promise<string> {
	// If this is a compiled executable with embedded version, use that
	if (typeof __EMBEDDED_VERSION__ !== "undefined") {
		return formatForkVersion(String(__EMBEDDED_VERSION__));
	}

	// In development, read from package.json
	try {
		const manifest = await Bun.file("package.json").json();
		return formatForkVersion(manifest.version || "0.0.0");
	} catch {
		return formatForkVersion("0.0.0");
	}
}
