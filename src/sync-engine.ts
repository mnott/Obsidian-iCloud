import * as fs from "fs";
import * as path from "path";
import { App, Notice, TFile } from "obsidian";
import {
	SyncState,
	SyncResult,
	SyncOperation,
	FileInfo,
	ICloudSyncSettings,
	DEFAULT_SYNC_STATE,
	GLOBAL_EXCLUDES,
} from "./types";
import { FolderConfigManager } from "./folder-config";
import { isExcluded, conflictName, debounce } from "./utils";

export class SyncEngine {
	private syncState: SyncState;
	private icloudWatcher: fs.FSWatcher | null = null;
	private activelySyncing = new Set<string>();
	private syncInterval: ReturnType<typeof setInterval> | null = null;
	private debouncedFullSync: (() => void) & { cancel: () => void };
	private isSyncing = false;
	private log: (msg: string) => void;

	constructor(
		private app: App,
		private vaultBasePath: string,
		private icloudBasePath: string,
		private settings: ICloudSyncSettings,
		private folderConfig: FolderConfigManager,
		private onStateChange: (state: SyncState) => Promise<void>
	) {
		this.syncState = { ...DEFAULT_SYNC_STATE };
		this.log = settings.debugMode
			? (msg: string) => console.log(`[iCloud Sync] ${msg}`)
			: () => {};
		this.debouncedFullSync = debounce(() => {
			this.fullSync();
		}, 2000);
	}

	/**
	 * Load persisted sync state and start watchers.
	 */
	async initialize(savedState?: SyncState): Promise<void> {
		if (savedState) {
			this.syncState = savedState;
		}

		// Ensure iCloud base directory exists
		if (!fs.existsSync(this.icloudBasePath)) {
			fs.mkdirSync(this.icloudBasePath, { recursive: true });
		}

		// Initial full sync
		await this.fullSync();

		// Start periodic sync for iCloud → vault changes
		this.syncInterval = setInterval(() => {
			this.fullSync();
		}, this.settings.syncIntervalSeconds * 1000);

		// Watch iCloud directory for real-time changes
		this.startICloudWatcher();
	}

	/**
	 * Full bidirectional sync: compare vault, iCloud, and sync state.
	 */
	async fullSync(): Promise<SyncResult> {
		const result: SyncResult = {
			pushed: 0,
			pulled: 0,
			conflicts: 0,
			deleted: 0,
			errors: [],
		};

		// Prevent concurrent fullSync runs
		if (this.isSyncing) {
			this.log("Sync already in progress, skipping");
			return result;
		}
		this.isSyncing = true;

		try {
			return await this.doFullSync(result);
		} finally {
			this.isSyncing = false;
		}
	}

	private async doFullSync(result: SyncResult): Promise<SyncResult> {
		const syncRoots = this.folderConfig.getAllSyncRoots();
		if (syncRoots.length === 0) {
			this.log("No synced folders found");
			return result;
		}

		this.log(
			`Full sync: ${syncRoots.length} root(s): ${syncRoots.map((r) => r.folderPath).join(", ")}`
		);

		const operations: SyncOperation[] = [];

		for (const root of syncRoots) {
			const vaultDir = path.join(this.vaultBasePath, root.folderPath);
			const icloudDir = path.join(this.icloudBasePath, root.folderPath);

			// Ensure iCloud target directory exists
			if (!fs.existsSync(icloudDir)) {
				fs.mkdirSync(icloudDir, { recursive: true });
			}

			const vaultFiles = this.scanDirectory(
				vaultDir,
				root.folderPath,
				root.excludePatterns
			);
			const icloudFiles = this.scanDirectory(
				icloudDir,
				root.folderPath,
				root.excludePatterns
			);

			const vaultMap = new Map(
				vaultFiles.map((f) => [f.relativePath, f])
			);
			const icloudMap = new Map(
				icloudFiles.map((f) => [f.relativePath, f])
			);
			const allPaths = new Set([
				...vaultMap.keys(),
				...icloudMap.keys(),
			]);

			for (const relPath of allPaths) {
				// Skip files currently being synced by an event handler
				if (this.activelySyncing.has(relPath)) continue;

				const vFile = vaultMap.get(relPath);
				const iFile = icloudMap.get(relPath);
				const lastState = this.syncState.files[relPath];

				if (vFile && iFile) {
					// File exists in both — check what changed
					const vChanged =
						!lastState ||
						Math.abs(vFile.mtime - lastState.vaultMtime) > 1000;
					const iChanged =
						!lastState ||
						Math.abs(iFile.mtime - lastState.icloudMtime) > 1000;

					if (vChanged && iChanged) {
						// Check if content is actually different (mtime can drift)
						const vContent = this.readFileSafe(
							path.join(this.vaultBasePath, relPath)
						);
						const iContent = this.readFileSafe(
							path.join(this.icloudBasePath, relPath)
						);
						if (vContent !== null && iContent !== null && vContent.equals(iContent)) {
							// Same content, just update timestamps
							this.updateSyncRecord(relPath, vFile, iFile);
						} else {
							operations.push({
								type: "conflict",
								relativePath: relPath,
								reason: "both-modified",
							});
						}
					} else if (vChanged) {
						operations.push({
							type: "push",
							relativePath: relPath,
							reason: "vault-newer",
						});
					} else if (iChanged) {
						operations.push({
							type: "pull",
							relativePath: relPath,
							reason: "icloud-newer",
						});
					}
					// else: neither changed, skip
				} else if (vFile && !iFile) {
					if (lastState && lastState.icloudMtime > 0) {
						// Previously synced, now gone from iCloud → deleted on phone
						if (
							this.settings.deleteStrategy !== "never-delete"
						) {
							operations.push({
								type: "delete-vault",
								relativePath: relPath,
								reason: "deleted-from-icloud",
							});
						}
					} else {
						// New file in vault → push to iCloud
						operations.push({
							type: "push",
							relativePath: relPath,
							reason: "new-in-vault",
						});
					}
				} else if (!vFile && iFile) {
					if (lastState && lastState.vaultMtime > 0) {
						// Previously synced, now gone from vault → deleted in vault
						if (
							this.settings.deleteStrategy !== "never-delete"
						) {
							operations.push({
								type: "delete-icloud",
								relativePath: relPath,
								reason: "deleted-from-vault",
							});
						}
					} else {
						// New file in iCloud → pull to vault
						operations.push({
							type: "pull",
							relativePath: relPath,
							reason: "new-in-icloud",
						});
					}
				}
			}
		}

		// Execute all operations
		for (const op of operations) {
			try {
				await this.executeOperation(op);
				switch (op.type) {
					case "push":
						result.pushed++;
						break;
					case "pull":
						result.pulled++;
						break;
					case "conflict":
						result.conflicts++;
						break;
					case "delete-vault":
					case "delete-icloud":
						result.deleted++;
						break;
				}
			} catch (err) {
				const msg = `Failed ${op.type} ${op.relativePath}: ${err}`;
				this.log(msg);
				result.errors.push(msg);
			}
		}

		this.syncState.lastFullSync = Date.now();
		await this.onStateChange(this.syncState);

		if (
			result.pushed > 0 ||
			result.pulled > 0 ||
			result.conflicts > 0 ||
			result.deleted > 0
		) {
			this.log(
				`Sync complete: ${result.pushed} pushed, ${result.pulled} pulled, ${result.conflicts} conflicts, ${result.deleted} deleted`
			);
			if (this.settings.enableNotifications) {
				new Notice(
					`iCloud Sync: ${result.pushed}↑ ${result.pulled}↓ ${result.conflicts}⚡ ${result.deleted}🗑`
				);
			}
		}

		// Clean orphaned sync state entries
		this.cleanSyncState(syncRoots.map((r) => r.folderPath));

		return result;
	}

	/**
	 * Handle a vault file change event (create, modify, delete, rename).
	 */
	async handleVaultChange(
		file: TFile,
		changeType: "create" | "modify" | "delete"
	): Promise<void> {
		const { synced, excludePatterns } = this.folderConfig.isPathSynced(
			file.path
		);
		if (!synced) return;

		// Don't re-sync files we just pulled from iCloud
		if (this.activelySyncing.has(file.path)) return;

		this.log(`Vault ${changeType}: ${file.path}`);

		const icloudPath = path.join(this.icloudBasePath, file.path);

		try {
			if (changeType === "delete") {
				if (fs.existsSync(icloudPath)) {
					fs.unlinkSync(icloudPath);
					this.log(`Deleted from iCloud: ${file.path}`);
				}
				delete this.syncState.files[file.path];
			} else {
				// create or modify — push to iCloud
				this.pushFile(file.path);
			}
			await this.onStateChange(this.syncState);
		} catch (err) {
			this.log(`Error handling vault ${changeType} for ${file.path}: ${err}`);
		}
	}

	/**
	 * Handle vault rename: delete old iCloud copy, push new one.
	 */
	async handleVaultRename(
		file: TFile,
		oldPath: string
	): Promise<void> {
		try {
			// Remove old path from iCloud
			const oldICloudPath = path.join(this.icloudBasePath, oldPath);
			if (fs.existsSync(oldICloudPath)) {
				fs.unlinkSync(oldICloudPath);
			}
			delete this.syncState.files[oldPath];

			// Push new path if it's in a synced folder
			const { synced } = this.folderConfig.isPathSynced(file.path);
			if (synced) {
				this.pushFile(file.path);
			}

			await this.onStateChange(this.syncState);
		} catch (err) {
			this.log(`Error handling vault rename for ${file.path}: ${err}`);
		}
	}

	/**
	 * Trigger a debounced full sync (e.g., after config changes).
	 */
	triggerSync(): void {
		this.debouncedFullSync();
	}

	/**
	 * Update the folder config manager (e.g., after folder note name patterns change).
	 */
	updateFolderConfig(folderConfig: FolderConfigManager): void {
		this.folderConfig = folderConfig;
	}

	/**
	 * Update settings (e.g., after user changes preferences).
	 */
	updateSettings(settings: ICloudSyncSettings): void {
		this.settings = settings;
		this.log = settings.debugMode
			? (msg: string) => console.log(`[iCloud Sync] ${msg}`)
			: () => {};

		// Restart periodic sync with new interval
		if (this.syncInterval) {
			clearInterval(this.syncInterval);
		}
		this.syncInterval = setInterval(() => {
			this.fullSync();
		}, settings.syncIntervalSeconds * 1000);
	}

	/**
	 * Shut down: stop watchers and intervals.
	 */
	destroy(): void {
		this.debouncedFullSync.cancel();
		if (this.syncInterval) {
			clearInterval(this.syncInterval);
			this.syncInterval = null;
		}
		if (this.icloudWatcher) {
			this.icloudWatcher.close();
			this.icloudWatcher = null;
		}
	}

	getSyncState(): SyncState {
		return this.syncState;
	}

	// --- Private methods ---

	private startICloudWatcher(): void {
		try {
			this.icloudWatcher = fs.watch(
				this.icloudBasePath,
				{ recursive: true },
				(_eventType, filename) => {
					if (!filename) return;
					// Normalize path separators
					const normalized = filename.replace(/\\/g, "/");
					// Skip system files and our own writes
					if (
						normalized.startsWith(".obsidian/") ||
						normalized.includes(".DS_Store") ||
						normalized.endsWith(".icloud") ||
						this.activelySyncing.has(normalized)
					) {
						return;
					}
					this.log(`iCloud change detected: ${normalized}`);
					this.debouncedFullSync();
				}
			);
		} catch (err) {
			this.log(`Failed to start iCloud watcher: ${err}`);
		}
	}

	private scanDirectory(
		absDir: string,
		rootRelPath: string,
		excludePatterns: string[]
	): FileInfo[] {
		const result: FileInfo[] = [];
		if (!fs.existsSync(absDir)) return result;

		const walk = (dir: string, relDir: string) => {
			let entries: fs.Dirent[];
			try {
				entries = fs.readdirSync(dir, { withFileTypes: true });
			} catch {
				return;
			}

			for (const entry of entries) {
				const relPath = relDir
					? `${relDir}/${entry.name}`
					: entry.name;
				const fullRelPath = `${rootRelPath}/${relPath}`;

				if (isExcluded(relPath, excludePatterns)) continue;

				if (entry.isDirectory()) {
					// Check for icloud-sync: false in subfolder
					const subConfig =
						this.folderConfig.getSyncConfig(fullRelPath);
					if (subConfig && !subConfig.enabled) continue;

					walk(path.join(dir, entry.name), relPath);
				} else if (entry.isFile()) {
					try {
						const stat = fs.statSync(
							path.join(dir, entry.name)
						);
						result.push({
							relativePath: fullRelPath,
							mtime: stat.mtimeMs,
							size: stat.size,
						});
					} catch {
						// File may have been deleted between readdir and stat
					}
				}
			}
		};

		walk(absDir, "");
		return result;
	}

	private async executeOperation(op: SyncOperation): Promise<void> {
		this.log(`${op.type}: ${op.relativePath} (${op.reason})`);

		switch (op.type) {
			case "push":
				this.pushFile(op.relativePath);
				break;
			case "pull":
				await this.pullFile(op.relativePath);
				break;
			case "conflict":
				await this.handleConflict(op.relativePath);
				break;
			case "delete-vault":
				await this.deleteFromVault(op.relativePath);
				break;
			case "delete-icloud":
				this.deleteFromICloud(op.relativePath);
				break;
		}
	}

	private pushFile(relativePath: string): void {
		const srcPath = path.join(this.vaultBasePath, relativePath);
		const destPath = path.join(this.icloudBasePath, relativePath);

		this.activelySyncing.add(relativePath);

		// Ensure parent directory exists
		const destDir = path.dirname(destPath);
		if (!fs.existsSync(destDir)) {
			fs.mkdirSync(destDir, { recursive: true });
		}

		fs.copyFileSync(srcPath, destPath);

		// Preserve mtime
		const srcStat = fs.statSync(srcPath);
		fs.utimesSync(destPath, srcStat.atime, srcStat.mtime);

		const destStat = fs.statSync(destPath);
		this.syncState.files[relativePath] = {
			vaultMtime: srcStat.mtimeMs,
			icloudMtime: destStat.mtimeMs,
			size: srcStat.size,
			lastSynced: Date.now(),
		};

		setTimeout(() => this.activelySyncing.delete(relativePath), 5000);
	}

	private async pullFile(relativePath: string): Promise<void> {
		const srcPath = path.join(this.icloudBasePath, relativePath);
		const destPath = path.join(this.vaultBasePath, relativePath);

		this.activelySyncing.add(relativePath);

		// Ensure parent directory exists in vault
		const destDir = path.dirname(destPath);
		if (!fs.existsSync(destDir)) {
			fs.mkdirSync(destDir, { recursive: true });
		}

		fs.copyFileSync(srcPath, destPath);

		// Preserve mtime
		const srcStat = fs.statSync(srcPath);
		fs.utimesSync(destPath, srcStat.atime, srcStat.mtime);

		const destStat = fs.statSync(destPath);
		this.syncState.files[relativePath] = {
			vaultMtime: destStat.mtimeMs,
			icloudMtime: srcStat.mtimeMs,
			size: srcStat.size,
			lastSynced: Date.now(),
		};

		setTimeout(() => this.activelySyncing.delete(relativePath), 5000);
	}

	private async handleConflict(relativePath: string): Promise<void> {
		const vaultAbsPath = path.join(this.vaultBasePath, relativePath);
		const icloudAbsPath = path.join(this.icloudBasePath, relativePath);

		try {
			switch (this.settings.conflictStrategy) {
				case "keep-both": {
					// Save the iCloud version as a conflict copy in the vault
					const cPath = conflictName(relativePath);
					const conflictVaultPath = path.join(
						this.vaultBasePath,
						cPath
					);
					const conflictDir = path.dirname(conflictVaultPath);
					if (!fs.existsSync(conflictDir)) {
						fs.mkdirSync(conflictDir, { recursive: true });
					}
					fs.copyFileSync(icloudAbsPath, conflictVaultPath);
					// Push the vault version to iCloud
					this.pushFile(relativePath);
					// Also push the conflict copy to iCloud so it's visible on phone
					this.pushFile(cPath);
					if (this.settings.enableNotifications) {
						new Notice(
							`iCloud Sync: Conflict in ${relativePath} — both versions kept`
						);
					}
					break;
				}
				case "newest-wins": {
					const vStat = fs.statSync(vaultAbsPath);
					const iStat = fs.statSync(icloudAbsPath);
					if (vStat.mtimeMs >= iStat.mtimeMs) {
						this.pushFile(relativePath);
					} else {
						await this.pullFile(relativePath);
					}
					break;
				}
				case "vault-wins":
					this.pushFile(relativePath);
					break;
				case "icloud-wins":
					await this.pullFile(relativePath);
					break;
			}
		} catch (err) {
			this.log(`Error handling conflict for ${relativePath}: ${err}`);
		}
	}

	private async deleteFromVault(relativePath: string): Promise<void> {
		if (this.settings.deleteStrategy === "trash-on-delete") {
			// Use Obsidian's vault API to trash (supports .trash and system trash)
			const file =
				this.app.vault.getAbstractFileByPath(relativePath);
			if (file instanceof TFile) {
				this.activelySyncing.add(relativePath);
				await this.app.vault.trash(file, false);
				setTimeout(
					() => this.activelySyncing.delete(relativePath),
					2000
				);
			}
		} else if (this.settings.deleteStrategy === "sync-deletes") {
			const file =
				this.app.vault.getAbstractFileByPath(relativePath);
			if (file instanceof TFile) {
				this.activelySyncing.add(relativePath);
				await this.app.vault.delete(file);
				setTimeout(
					() => this.activelySyncing.delete(relativePath),
					5000
				);
			}
		}

		delete this.syncState.files[relativePath];
	}

	private deleteFromICloud(relativePath: string): void {
		const icloudPath = path.join(this.icloudBasePath, relativePath);
		if (fs.existsSync(icloudPath)) {
			fs.unlinkSync(icloudPath);
		}
		delete this.syncState.files[relativePath];
	}

	private updateSyncRecord(
		relativePath: string,
		vFile: FileInfo,
		iFile: FileInfo
	): void {
		this.syncState.files[relativePath] = {
			vaultMtime: vFile.mtime,
			icloudMtime: iFile.mtime,
			size: vFile.size,
			lastSynced: Date.now(),
		};
	}

	private readFileSafe(filePath: string): Buffer | null {
		try {
			return fs.readFileSync(filePath);
		} catch {
			return null;
		}
	}

	/**
	 * Remove sync state entries for files no longer in any sync root.
	 */
	private cleanSyncState(syncRootPaths: string[]): void {
		for (const relPath of Object.keys(this.syncState.files)) {
			const inRoot = syncRootPaths.some((root) =>
				relPath.startsWith(root + "/")
			);
			if (!inRoot) {
				delete this.syncState.files[relPath];
			}
		}
	}
}
