import { App, TFile, TFolder } from "obsidian";
import { FolderSyncConfig } from "./types";
import { matchesPattern } from "./utils";

export class FolderConfigManager {
	private configCache = new Map<string, FolderSyncConfig | null>();

	constructor(
		private app: App,
		private folderNoteNames: string[]
	) {}

	/**
	 * Find the folder note for a given folder, checking configured name patterns.
	 */
	findFolderNote(folder: TFolder): TFile | null {
		for (const pattern of this.folderNoteNames) {
			const name = pattern.replace("{folder}", folder.name);
			const filePath =
				folder.path === "/" ? name : `${folder.path}/${name}`;
			const file = this.app.vault.getAbstractFileByPath(filePath);
			if (file instanceof TFile) return file;
		}
		return null;
	}

	/**
	 * Read sync config from a single folder's folder note frontmatter.
	 */
	private readFolderConfig(folder: TFolder): FolderSyncConfig | null {
		const folderNote = this.findFolderNote(folder);
		if (!folderNote) return null;

		const cache = this.app.metadataCache.getFileCache(folderNote);
		const fm = cache?.frontmatter;
		if (!fm) return null;

		if (fm["icloud-sync"] === true) {
			return {
				folderPath: folder.path,
				enabled: true,
				excludePatterns: Array.isArray(fm["icloud-sync-exclude"])
					? fm["icloud-sync-exclude"]
					: [],
			};
		}

		if (fm["icloud-sync"] === false) {
			return {
				folderPath: folder.path,
				enabled: false,
				excludePatterns: [],
			};
		}

		return null;
	}

	/**
	 * Get cached sync config for a folder path.
	 */
	getSyncConfig(folderPath: string): FolderSyncConfig | null {
		if (this.configCache.has(folderPath)) {
			return this.configCache.get(folderPath)!;
		}

		const folder = this.app.vault.getAbstractFileByPath(folderPath);
		if (!(folder instanceof TFolder)) {
			this.configCache.set(folderPath, null);
			return null;
		}

		const config = this.readFolderConfig(folder);
		this.configCache.set(folderPath, config);
		return config;
	}

	/**
	 * Check if a vault-relative file path is within a synced folder tree.
	 * Walks up the directory hierarchy collecting sync configs and exclude patterns.
	 */
	isPathSynced(filePath: string): {
		synced: boolean;
		syncRoot: string;
		excludePatterns: string[];
	} {
		const parts = filePath.split("/");
		let syncRoot = "";
		let allExcludes: string[] = [];
		let isSynced = false;

		// Walk each folder level from root toward the file
		let currentPath = "";
		for (let i = 0; i < parts.length - 1; i++) {
			currentPath = i === 0 ? parts[0] : `${currentPath}/${parts[i]}`;
			const config = this.getSyncConfig(currentPath);

			if (config) {
				if (config.enabled) {
					if (!isSynced) {
						// First sync root encountered walking down
						syncRoot = currentPath;
					}
					isSynced = true;
					allExcludes = [...allExcludes, ...config.excludePatterns];
				} else {
					// Explicitly disabled — overrides parent
					isSynced = false;
					syncRoot = "";
					allExcludes = [];
				}
			}
		}

		if (!isSynced) {
			return { synced: false, syncRoot: "", excludePatterns: [] };
		}

		// Check if the file matches any exclude pattern
		const relativeToRoot = filePath.substring(syncRoot.length + 1);
		for (const pattern of allExcludes) {
			if (matchesPattern(relativeToRoot, pattern)) {
				return { synced: false, syncRoot, excludePatterns: allExcludes };
			}
		}

		return { synced: true, syncRoot, excludePatterns: allExcludes };
	}

	/**
	 * Find all top-level synced folders (folders with icloud-sync: true
	 * that are not nested under another synced folder).
	 */
	getAllSyncRoots(): FolderSyncConfig[] {
		const roots: FolderSyncConfig[] = [];

		const folders = this.app.vault
			.getAllLoadedFiles()
			.filter((f): f is TFolder => f instanceof TFolder);

		for (const folder of folders) {
			const note = this.findFolderNote(folder);
			if (!note) continue;

			const cache = this.app.metadataCache.getFileCache(note);
			if (cache?.frontmatter?.["icloud-sync"] !== true) continue;

			roots.push({
				folderPath: folder.path,
				enabled: true,
				excludePatterns: Array.isArray(
					cache.frontmatter["icloud-sync-exclude"]
				)
					? cache.frontmatter["icloud-sync-exclude"]
					: [],
			});
		}

		// Filter out nested roots (a root whose path starts with another root's path + /)
		return roots.filter(
			(r) =>
				!roots.some(
					(other) =>
						other.folderPath !== r.folderPath &&
						r.folderPath.startsWith(other.folderPath + "/")
				)
		);
	}

	/**
	 * Invalidate the entire config cache (call after frontmatter changes).
	 */
	clearCache(): void {
		this.configCache.clear();
	}
}
