export interface ICloudSyncSettings {
	icloudBasePath: string;
	syncIntervalSeconds: number;
	conflictStrategy: "keep-both" | "newest-wins" | "vault-wins" | "icloud-wins";
	deleteStrategy: "sync-deletes" | "trash-on-delete" | "never-delete";
	folderNoteNames: string[];
	showStatusBar: boolean;
	enableNotifications: boolean;
	debugMode: boolean;
}

export interface SyncState {
	files: Record<string, FileSyncRecord>;
	lastFullSync: number;
}

export interface FileSyncRecord {
	vaultMtime: number;
	icloudMtime: number;
	size: number;
	lastSynced: number;
}

export interface FileInfo {
	relativePath: string;
	mtime: number;
	size: number;
}

export interface FolderSyncConfig {
	folderPath: string;
	enabled: boolean;
	excludePatterns: string[];
}

export interface SyncOperation {
	type: "push" | "pull" | "conflict" | "delete-vault" | "delete-icloud";
	relativePath: string;
	reason: string;
}

export interface SyncResult {
	pushed: number;
	pulled: number;
	conflicts: number;
	deleted: number;
	errors: string[];
}

export interface PluginData {
	settings: ICloudSyncSettings;
	syncState: SyncState;
}

export const DEFAULT_SETTINGS: ICloudSyncSettings = {
	icloudBasePath: "",
	syncIntervalSeconds: 30,
	conflictStrategy: "keep-both",
	deleteStrategy: "trash-on-delete",
	folderNoteNames: ["{folder}.md", "index.md"],
	showStatusBar: true,
	enableNotifications: true,
	debugMode: false,
};

export const DEFAULT_SYNC_STATE: SyncState = {
	files: {},
	lastFullSync: 0,
};

export const GLOBAL_EXCLUDES = [
	".obsidian/",
	".trash/",
	".DS_Store",
	".icloud",
	"node_modules/",
];
