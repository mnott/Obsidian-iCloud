import * as os from "os";
import * as path from "path";
import { GLOBAL_EXCLUDES } from "./types";

/**
 * Check if a relative path matches an exclude pattern.
 * Patterns: "folder/" matches directory names, "*.ext" matches globs, "name" matches exact filenames.
 */
export function matchesPattern(
	relativePath: string,
	pattern: string
): boolean {
	// Folder pattern (ends with /)
	if (pattern.endsWith("/")) {
		const folderName = pattern.slice(0, -1);
		return (
			relativePath.startsWith(folderName + "/") ||
			relativePath.includes("/" + folderName + "/") ||
			relativePath === folderName
		);
	}

	// Glob pattern (contains *)
	if (pattern.includes("*")) {
		const regexStr = pattern
			.replace(/\./g, "\\.")
			.replace(/\*\*/g, "{{DOUBLESTAR}}")
			.replace(/\*/g, "[^/]*")
			.replace(/\{\{DOUBLESTAR\}\}/g, ".*");
		const regex = new RegExp(`(^|/)${regexStr}$`);
		return regex.test(relativePath);
	}

	// Exact match on filename or path
	const fileName = relativePath.split("/").pop() || "";
	return fileName === pattern || relativePath === pattern;
}

/**
 * Check if a path should be excluded based on global and custom patterns.
 */
export function isExcluded(
	relativePath: string,
	customExcludes: string[]
): boolean {
	const allExcludes = [...GLOBAL_EXCLUDES, ...customExcludes];
	return allExcludes.some((pattern) => matchesPattern(relativePath, pattern));
}

/**
 * Get a timestamp string for conflict file naming.
 */
export function conflictTimestamp(): string {
	const now = new Date();
	const pad = (n: number) => n.toString().padStart(2, "0");
	return `${now.getFullYear()}${pad(now.getMonth() + 1)}${pad(now.getDate())}-${pad(now.getHours())}${pad(now.getMinutes())}${pad(now.getSeconds())}`;
}

/**
 * Add conflict suffix to a filename: "note.md" → "note.conflict-20260228-143022.md"
 */
export function conflictName(filePath: string): string {
	const lastDot = filePath.lastIndexOf(".");
	const ts = conflictTimestamp();
	if (lastDot === -1) {
		return `${filePath}.conflict-${ts}`;
	}
	return `${filePath.substring(0, lastDot)}.conflict-${ts}${filePath.substring(lastDot)}`;
}

/**
 * Detect iCloud default path for an Obsidian vault.
 */
export function detectICloudPath(vaultName: string): string {
	return path.join(
		os.homedir(),
		"Library",
		"Mobile Documents",
		"iCloud~md~obsidian",
		"Documents",
		vaultName
	);
}

/**
 * Simple debounce: returns a function that delays invoking fn until after wait ms have
 * elapsed since the last invocation.
 */
export function debounce<T extends (...args: unknown[]) => void>(
	fn: T,
	wait: number
): T & { cancel: () => void } {
	let timer: ReturnType<typeof setTimeout> | null = null;
	const debounced = (...args: unknown[]) => {
		if (timer) clearTimeout(timer);
		timer = setTimeout(() => {
			timer = null;
			fn(...args);
		}, wait);
	};
	debounced.cancel = () => {
		if (timer) {
			clearTimeout(timer);
			timer = null;
		}
	};
	return debounced as T & { cancel: () => void };
}
