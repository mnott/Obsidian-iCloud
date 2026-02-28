import { App, PluginSettingTab, Setting } from "obsidian";
import type ICloudSyncPlugin from "./main";

export class ICloudSyncSettingTab extends PluginSettingTab {
	constructor(
		app: App,
		private plugin: ICloudSyncPlugin
	) {
		super(app, plugin);
	}

	display(): void {
		const { containerEl } = this;
		containerEl.empty();
		containerEl.addClass("icloud-sync-settings");

		containerEl.createEl("h2", { text: "iCloud Selective Sync" });

		// --- Paths ---
		new Setting(containerEl)
			.setName("iCloud vault path")
			.setDesc(
				"Absolute path to the iCloud Obsidian vault. Auto-detected if left empty."
			)
			.addText((text) =>
				text
					.setPlaceholder("Auto-detect")
					.setValue(this.plugin.settings.icloudBasePath)
					.onChange(async (value) => {
						this.plugin.settings.icloudBasePath = value;
						await this.plugin.saveSettings();
					})
			);

		// --- Sync behavior ---
		containerEl.createEl("h3", { text: "Sync behavior" });

		new Setting(containerEl)
			.setName("Sync interval")
			.setDesc(
				"How often to check iCloud for changes (in seconds). Lower = more responsive, higher = less CPU."
			)
			.addSlider((slider) =>
				slider
					.setLimits(10, 300, 10)
					.setValue(this.plugin.settings.syncIntervalSeconds)
					.setDynamicTooltip()
					.onChange(async (value) => {
						this.plugin.settings.syncIntervalSeconds = value;
						await this.plugin.saveSettings();
					})
			);

		new Setting(containerEl)
			.setName("Conflict strategy")
			.setDesc("How to handle files changed on both sides.")
			.addDropdown((drop) =>
				drop
					.addOption("keep-both", "Keep both versions (safest)")
					.addOption("newest-wins", "Newest file wins")
					.addOption("vault-wins", "Vault always wins")
					.addOption("icloud-wins", "iCloud always wins")
					.setValue(this.plugin.settings.conflictStrategy)
					.onChange(async (value) => {
						this.plugin.settings.conflictStrategy = value as
							| "keep-both"
							| "newest-wins"
							| "vault-wins"
							| "icloud-wins";
						await this.plugin.saveSettings();
					})
			);

		new Setting(containerEl)
			.setName("Delete strategy")
			.setDesc(
				"What happens when a file is deleted on one side."
			)
			.addDropdown((drop) =>
				drop
					.addOption(
						"trash-on-delete",
						"Move to trash (safest)"
					)
					.addOption(
						"sync-deletes",
						"Delete permanently"
					)
					.addOption("never-delete", "Never delete")
					.setValue(this.plugin.settings.deleteStrategy)
					.onChange(async (value) => {
						this.plugin.settings.deleteStrategy = value as
							| "trash-on-delete"
							| "sync-deletes"
							| "never-delete";
						await this.plugin.saveSettings();
					})
			);

		// --- Folder notes ---
		containerEl.createEl("h3", { text: "Folder notes" });

		new Setting(containerEl)
			.setName("Folder note filenames")
			.setDesc(
				"Comma-separated patterns for folder notes. Use {folder} for the folder name. " +
					"Example: {folder}.md,index.md"
			)
			.addText((text) =>
				text
					.setPlaceholder("{folder}.md,index.md")
					.setValue(
						this.plugin.settings.folderNoteNames.join(",")
					)
					.onChange(async (value) => {
						this.plugin.settings.folderNoteNames = value
							.split(",")
							.map((s) => s.trim())
							.filter((s) => s.length > 0);
						await this.plugin.saveSettings();
					})
			);

		// --- UI ---
		containerEl.createEl("h3", { text: "Interface" });

		new Setting(containerEl)
			.setName("Show status bar")
			.setDesc("Show sync status in the bottom status bar.")
			.addToggle((toggle) =>
				toggle
					.setValue(this.plugin.settings.showStatusBar)
					.onChange(async (value) => {
						this.plugin.settings.showStatusBar = value;
						await this.plugin.saveSettings();
					})
			);

		new Setting(containerEl)
			.setName("Notifications")
			.setDesc("Show notifications after each sync.")
			.addToggle((toggle) =>
				toggle
					.setValue(this.plugin.settings.enableNotifications)
					.onChange(async (value) => {
						this.plugin.settings.enableNotifications = value;
						await this.plugin.saveSettings();
					})
			);

		new Setting(containerEl)
			.setName("Debug logging")
			.setDesc(
				"Log detailed sync activity to the developer console."
			)
			.addToggle((toggle) =>
				toggle
					.setValue(this.plugin.settings.debugMode)
					.onChange(async (value) => {
						this.plugin.settings.debugMode = value;
						await this.plugin.saveSettings();
					})
			);

		// --- Usage instructions ---
		containerEl.createEl("h3", { text: "How to use" });

		const instructions = containerEl.createDiv();
		instructions.innerHTML = `
			<p>Add <code>icloud-sync: true</code> to any folder note's YAML frontmatter to sync that folder to iCloud.</p>
			<pre><code>---
icloud-sync: true
---</code></pre>
			<p>To exclude files or subfolders within a synced folder, add <code>icloud-sync-exclude</code> to a folder note:</p>
			<pre><code>---
icloud-sync: true
icloud-sync-exclude:
  - "drafts/"
  - "*.tmp"
  - "private.md"
---</code></pre>
			<p>To stop syncing a subfolder entirely, set <code>icloud-sync: false</code> in its folder note.</p>
		`;
	}
}
