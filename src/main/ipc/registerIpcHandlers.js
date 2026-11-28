import fs from "fs";
import path from "node:path";
import { ipcMain, dialog, shell } from "electron/main";

/**
 * Register IPC handlers for the main process.
 * @param {Object} deps dependencies
 * @param {import("../controllers/windowController.js").WindowController} deps.windowController
 * @param {import("../services/configService.js").ConfigService} deps.configService
 * @param {import("../services/autoPlayService.js").AutoPlayService} deps.autoPlayService
 * @param {import("../services/updateService.js").UpdateService} deps.updateService
 * @param {import("../services/skySheetStoreService.js").SkySheetStoreService} deps.skySheetStoreService
 * @param {import("../services/migrationService.js").MigrationService} deps.migrationService
 */
export function registerIpcHandlers({ windowController, configService, autoPlayService, updateService, skySheetStoreService, migrationService }) {
	const appDirectory = windowController.appDirectory;

	if (migrationService) {
		const replySnapshot = (event) => {
			event.reply("migration:snapshot", migrationService.getSnapshot());
		};

		ipcMain.on("migration:get-snapshot", (event) => replySnapshot(event));

		ipcMain.on("migration:check", async (event) => {
			await migrationService.checkForRelease();
			replySnapshot(event);
		});

		ipcMain.on("migration:download", async (event) => {
			await migrationService.downloadAndVerify();
			replySnapshot(event);
		});

		ipcMain.on("migration:cancel-download", (event) => {
			migrationService.cancelDownload();
			replySnapshot(event);
		});

		ipcMain.on("migration:install", async (event) => {
			await migrationService.install();
			replySnapshot(event);
		});

		ipcMain.on("migration:open-installed", async (event) => {
			await migrationService.openInstalled();
			replySnapshot(event);
		});

		ipcMain.on("migration:dismiss", (event, choice) => {
			migrationService.dismiss(choice);
			replySnapshot(event);
		});

		ipcMain.on("migration:open-releases-page", () => {
			shell.openExternal("https://github.com/NullVoid780/SkyAutoPianoCpp/releases");
		});

		ipcMain.on("migration:locate-installed", async (event) => {
			const result = await dialog.showOpenDialog({
				title: "Locate SkyAutoPiano.exe (Sky Auto Piano 2)",
				properties: ["openFile"],
				filters: [{ name: "Sky Auto Piano 2", extensions: ["exe"] }],
			});
			if (!result.canceled && result.filePaths.length > 0) {
				migrationService.setManualInstalledPath(result.filePaths[0]);
			}
			replySnapshot(event);
		});
	}

	ipcMain.on("changeSetting", () => {
		const updatedConfig = configService.reloadFromDisk();
		const { mainWindow, editorWindow, settingsWindow } = windowController;

		for (const win of [mainWindow, editorWindow, settingsWindow]) {
			if (win && !win.isDestroyed()) {
				win.webContents.send("config-updated", updatedConfig);
			}
		}
	});

	ipcMain.on("set-theme", (_, theme) => {
		configService.setTheme(theme);

		if (windowController.editorWindow && !windowController.editorWindow.isDestroyed()) {
			windowController.editorWindow.webContents.send("theme-changed", theme);
		}
	});

	ipcMain.on("play", (event, data) => {
		const win = windowController.mainWindow;
		if (!win || win.isDestroyed()) return;

		if (data.isPlay && configService.value.panel.minimizeOnPlay) {
			win.minimize();
		}

		autoPlayService.handlePlayRequest(win, data);
	});

	ipcMain.on("longPressMode", (_, value) => {
		configService.updatePanel({ longPressMode: Boolean(value) });
	});

	ipcMain.on("changeSpeed", (_, value) => {
		configService.updatePanel({ speed: Number(value) });
	});

	ipcMain.on("changeDelayNext", (_, value) => {
		configService.updatePanel({ delayNext: Number(value) });
	});

	ipcMain.on("openSetting", () => {
		windowController.openSettingsWindow();
	});

	ipcMain.on("openSheetEditor", (_, args) => {
		windowController.openSheetEditor(args?.sheetIndex ?? 0);
	});

	ipcMain.on("set-shortcuts-suspended", (_, suspended) => {
		if (suspended) {
			windowController.suspendShortcuts();
			return;
		}
		windowController.resumeShortcuts();
	});

	ipcMain.on("check-update", async (event) => {
		try {
			const info = await updateService.getVersionInfo();
			event.reply("update-check-response", {
				available: info.currentVersion !== info.latestVersion,
				currentVersion: info.currentVersion,
				latestVersion: info.latestVersion,
			});
		} catch (error) {
			event.reply("update-check-response", {
				available: false,
				error: true,
			});
		}
	});

	ipcMain.on("start-update", async (event) => {
		try {
			const metadata = await updateService.getPackageMetadata();
			const moduleUpdateNeeded =
				metadata.remote.module_version !== metadata.local.module_version ||
				!fs.existsSync(path.join(appDirectory, "node_modules", ".bin"));

			if (moduleUpdateNeeded) {
				await updateService.performModuleUpdate(metadata.remote);
			}

			const result = await updateService.performUpdate({ isManualUpdate: true });
			event.reply("update-status", {
				success: result,
				moduleUpdated: moduleUpdateNeeded,
			});
		} catch (error) {
			console.error("IPC", "Manual update failed", error);
			event.reply("update-status", {
				success: false,
				error: "Failed to complete update. Please try again later.",
			});
		}
	});

	ipcMain.on("update-sheet-list", (_, { index, data }) => {
		try {
			const listSheetPath = path.join(appDirectory, "data", "listSheet.json");
			const sheets = JSON.parse(fs.readFileSync(listSheetPath, "utf-8"));
			sheets[index] = data;
			fs.writeFileSync(listSheetPath, JSON.stringify(sheets, null, 4));

			const win = windowController.mainWindow;
			if (win && !win.isDestroyed()) {
				win.webContents.send("sheet-list-updated", { index, data });
			}
		} catch (error) {
			console.error("IPC", "Failed to update sheet list", error);
		}
	});

	ipcMain.on("keymap-updated", (_, { index }) => {
		const win = windowController.mainWindow;
		if (win && !win.isDestroyed()) {
			win.webContents.send("keymap-updated", { index });
		}
	});

	ipcMain.handle("show-export-dialog", async () => {
		const win = windowController.editorWindow ?? windowController.mainWindow;
		const result = await dialog.showSaveDialog(win, {
			filters: [{ name: "Sky Sheet", extensions: ["json", "txt"] }],
		});
		return result;
	});

	ipcMain.handle("save-exported-file", async (_, { filePath, content }) => {
		try {
			fs.writeFileSync(filePath, content, "utf-8");
			return { success: true };
		} catch (error) {
			return { success: false, error: error.message };
		}
	});

	ipcMain.handle("show-settings-export-dialog", async (_, args = {}) => {
		const win = windowController.settingsWindow ?? windowController.mainWindow;
		return dialog.showSaveDialog(win, {
			defaultPath: args.defaultPath,
			filters: [{ name: "JSON File", extensions: ["json"] }],
		});
	});

	ipcMain.handle("show-settings-import-dialog", async () => {
		const win = windowController.settingsWindow ?? windowController.mainWindow;
		return dialog.showOpenDialog(win, {
			properties: ["openFile"],
			filters: [{ name: "JSON File", extensions: ["json"] }],
		});
	});

	ipcMain.handle("sky-sheet-store:list", async (_, args = {}) => {
		try {
			return await skySheetStoreService.listSheets(args);
		} catch (error) {
			console.error("IPC", "Failed to list Sky Sheet Store sheets", error);
			throw normalizeIpcError(error, "Unable to connect to Sky Sheet Store.");
		}
	});

	ipcMain.handle("sky-sheet-store:get-player-sheet", async (_, { id, sourceType }) => {
		try {
			return await skySheetStoreService.getPlayerSheet(id, sourceType);
		} catch (error) {
			console.error("IPC", "Failed to fetch Sky Sheet Store player sheet", error);
			throw normalizeIpcError(error, "Unable to load this sheet. Please try again.");
		}
	});

	ipcMain.handle("sky-sheet-store:record-player-start", async (_, { id, sourceType }) => {
		try {
			return await skySheetStoreService.recordPlayerStart(id, sourceType);
		} catch (error) {
			console.warn("IPC", "Failed to record Sky Sheet Store player start", error);
			return { tracked: false, reason: error?.code || "track_player_start_failed" };
		}
	});

	ipcMain.handle("sky-sheet-store:record-download", async (_, { id, sourceType }) => {
		try {
			return await skySheetStoreService.recordDownload(id, sourceType);
		} catch (error) {
			console.warn("IPC", "Failed to record Sky Sheet Store download", error);
			return { tracked: false, reason: error?.code || "track_download_failed" };
		}
	});
}

function normalizeIpcError(error, fallbackMessage) {
	const normalized = new Error(error?.message || fallbackMessage);
	normalized.code = error?.code || "unknown_error";
	normalized.status = error?.status || 500;
	return normalized;
}
