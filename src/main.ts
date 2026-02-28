import {
	Plugin,
	TFile,
	TAbstractFile,
	FileSystemAdapter,
	Notice,
} from "obsidian";
import {
	ICloudSyncSettings,
	SyncState,
	PluginData,
	DEFAULT_SETTINGS,
	DEFAULT_SYNC_STATE,
} from "./types";
import { FolderConfigManager } from "./folder-config";
import { SyncEngine } from "./sync-engine";
import { ICloudSyncSettingTab } from "./settings";
import { detectICloudPath } from "./utils";

export default class ICloudSyncPlugin extends Plugin {
	settings: ICloudSyncSettings = { ...DEFAULT_SETTINGS };
	private syncEngine: SyncEngine | null = null;
	private folderConfig: FolderConfigManager | null = null;
	private statusBarEl: HTMLElement | null = null;
	private syncState: SyncState = { ...DEFAULT_SYNC_STATE };

	async onload(): Promise<void> {
		await this.loadSettings();

		// Settings tab
		this.addSettingTab(new ICloudSyncSettingTab(this.app, this));

		// Status bar
		if (this.settings.showStatusBar) {
			this.statusBarEl = this.addStatusBarItem();
			this.updateStatusBar("idle");
		}

		// Ribbon icon for manual sync
		this.addRibbonIcon("refresh-cw", "iCloud Sync: Sync now", () => {
			this.manualSync();
		});

		// Command palette
		this.addCommand({
			id: "sync-now",
			name: "Sync now",
			callback: () => this.manualSync(),
		});

		this.addCommand({
			id: "full-resync",
			name: "Full resync (reset state)",
			callback: () => this.fullResync(),
		});

		// Initialize sync after layout is ready
		this.app.workspace.onLayoutReady(() => {
			this.initializeSync();
		});
	}

	async onunload(): Promise<void> {
		if (this.syncEngine) {
			this.syncEngine.destroy();
			this.syncEngine = null;
		}
	}

	async loadSettings(): Promise<void> {
		const data = (await this.loadData()) as PluginData | null;
		this.settings = Object.assign(
			{},
			DEFAULT_SETTINGS,
			data?.settings ?? {}
		);
		this.syncState = Object.assign(
			{},
			DEFAULT_SYNC_STATE,
			data?.syncState ?? {}
		);
	}

	async saveSettings(): Promise<void> {
		const data: PluginData = {
			settings: this.settings,
			syncState: this.syncState,
		};
		await this.saveData(data);

		// Propagate changes to sync engine and folder config
		if (this.folderConfig) {
			this.folderConfig = new FolderConfigManager(
				this.app,
				this.settings.folderNoteNames
			);
			if (this.syncEngine) {
				this.syncEngine.updateFolderConfig(this.folderConfig);
			}
		}
		if (this.syncEngine) {
			this.syncEngine.updateSettings(this.settings);
		}
	}

	private async initializeSync(): Promise<void> {
		// Resolve paths
		const adapter = this.app.vault.adapter;
		if (!(adapter instanceof FileSystemAdapter)) {
			new Notice(
				"iCloud Sync: This plugin only works on desktop."
			);
			return;
		}

		const vaultBasePath = adapter.getBasePath();
		const vaultName = this.app.vault.getName();

		let icloudBasePath = this.settings.icloudBasePath;
		if (!icloudBasePath) {
			icloudBasePath = detectICloudPath(vaultName);
			this.log(
				`Auto-detected iCloud path: ${icloudBasePath}`
			);
		}

		// Verify iCloud directory is accessible
		const { existsSync, mkdirSync } = require("fs");
		if (!existsSync(icloudBasePath)) {
			try {
				mkdirSync(icloudBasePath, { recursive: true });
			} catch (err) {
				new Notice(
					`iCloud Sync: Cannot create iCloud directory at ${icloudBasePath}. Check settings.`
				);
				console.error("[iCloud Sync] Cannot create iCloud dir:", err);
				return;
			}
		}

		// Create folder config manager
		this.folderConfig = new FolderConfigManager(
			this.app,
			this.settings.folderNoteNames
		);

		// Create sync engine
		this.syncEngine = new SyncEngine(
			this.app,
			vaultBasePath,
			icloudBasePath,
			this.settings,
			this.folderConfig,
			async (state) => {
				this.syncState = state;
				await this.saveData({
					settings: this.settings,
					syncState: this.syncState,
				} as PluginData);
			}
		);

		// Register vault events
		this.registerEvent(
			this.app.vault.on("create", (file: TAbstractFile) => {
				if (file instanceof TFile) {
					this.syncEngine?.handleVaultChange(file, "create");
				}
			})
		);

		this.registerEvent(
			this.app.vault.on("modify", (file: TAbstractFile) => {
				if (file instanceof TFile) {
					this.syncEngine?.handleVaultChange(file, "modify");
				}
			})
		);

		this.registerEvent(
			this.app.vault.on("delete", (file: TAbstractFile) => {
				if (file instanceof TFile) {
					this.syncEngine?.handleVaultChange(file, "delete");
				}
			})
		);

		this.registerEvent(
			this.app.vault.on(
				"rename",
				(file: TAbstractFile, oldPath: string) => {
					if (file instanceof TFile) {
						this.syncEngine?.handleVaultRename(file, oldPath);
					}
				}
			)
		);

		// Watch for frontmatter changes (new sync configs)
		this.registerEvent(
			this.app.metadataCache.on("changed", (file: TFile) => {
				// If a folder note's frontmatter changed, clear cache and re-evaluate
				if (this.folderConfig && this.isFolderNote(file)) {
					this.folderConfig.clearCache();
					this.syncEngine?.triggerSync();
				}
			})
		);

		// Start the engine
		this.updateStatusBar("syncing");
		try {
			await this.syncEngine.initialize(this.syncState);
			this.updateStatusBar("idle");
		} catch (err) {
			console.error("[iCloud Sync] Initialization error:", err);
			this.updateStatusBar("error");
			new Notice(
				`iCloud Sync: Initialization failed. Check console for details.`
			);
		}
	}

	private isFolderNote(file: TFile): boolean {
		if (!file.parent) return false;

		for (const pattern of this.settings.folderNoteNames) {
			const expectedName = pattern.replace(
				"{folder}",
				file.parent.name
			);
			if (file.name === expectedName) return true;
		}
		return false;
	}

	private async manualSync(): Promise<void> {
		if (!this.syncEngine) {
			new Notice("iCloud Sync: Not initialized yet.");
			return;
		}

		this.updateStatusBar("syncing");
		new Notice("iCloud Sync: Syncing...");

		try {
			const result = await this.syncEngine.fullSync();
			this.updateStatusBar("idle");

			if (
				result.pushed === 0 &&
				result.pulled === 0 &&
				result.conflicts === 0 &&
				result.deleted === 0
			) {
				new Notice("iCloud Sync: Everything up to date.");
			}
		} catch (err) {
			this.updateStatusBar("error");
			console.error("[iCloud Sync] Manual sync error:", err);
			new Notice("iCloud Sync: Sync failed. Check console.");
		}
	}

	private async fullResync(): Promise<void> {
		if (!this.syncEngine) {
			new Notice("iCloud Sync: Not initialized yet.");
			return;
		}

		// Reset sync state to force full comparison
		this.syncState = { ...DEFAULT_SYNC_STATE };
		await this.saveData({
			settings: this.settings,
			syncState: this.syncState,
		} as PluginData);

		this.updateStatusBar("syncing");
		new Notice("iCloud Sync: Full resync started...");

		try {
			await this.syncEngine.initialize(this.syncState);
			this.updateStatusBar("idle");
		} catch (err) {
			this.updateStatusBar("error");
			console.error("[iCloud Sync] Full resync error:", err);
			new Notice("iCloud Sync: Resync failed. Check console.");
		}
	}

	private updateStatusBar(
		state: "idle" | "syncing" | "error"
	): void {
		if (!this.statusBarEl) return;

		this.statusBarEl.empty();
		this.statusBarEl.addClass("icloud-sync-status");
		this.statusBarEl.removeClass("syncing");

		const icon = this.statusBarEl.createSpan({
			cls: "sync-icon",
		});
		const text = this.statusBarEl.createSpan();

		switch (state) {
			case "idle":
				icon.setText("\u2601"); // cloud
				text.setText("iCloud");
				break;
			case "syncing":
				icon.setText("\u21BB"); // refresh
				text.setText("Syncing...");
				this.statusBarEl.addClass("syncing");
				break;
			case "error":
				icon.setText("\u26A0"); // warning
				text.setText("Sync error");
				break;
		}
	}

	private log(msg: string): void {
		if (this.settings.debugMode) {
			console.log(`[iCloud Sync] ${msg}`);
		}
	}
}
