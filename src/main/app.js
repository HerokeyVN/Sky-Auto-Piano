import path from "node:path";
import { fileURLToPath } from "url";
import {
	app,
	Menu,
	globalShortcut,
	ipcMain,
} from "electron/main";
import { WindowController } from "./controllers/windowController.js";
import { ConfigService } from "./services/configService.js";
import { AutoPlayService } from "./services/autoPlayService.js";
import { UpdateService } from "./services/updateService.js";
import { MigrationService } from "./services/migrationService.js";
import { SkySheetStoreService } from "./services/skySheetStoreService.js";
import { registerIpcHandlers } from "./ipc/registerIpcHandlers.js";

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const appDirectory = path.join(__dirname, "..", "..");

const devMode = false;

if (!devMode) {
	Menu.setApplicationMenu(Menu.buildFromTemplate([]));
}

app.setAppUserModelId("Sky Auto Piano");
app.setName("Sky Auto Piano");

const configService = new ConfigService(appDirectory);
const autoPlayService = new AutoPlayService(configService);
const updateService = new UpdateService(appDirectory, configService);
const skySheetStoreService = new SkySheetStoreService();
const windowController = new WindowController(appDirectory, configService, autoPlayService, updateService);

let unsavedRequestSeq = 0;
const hasUnsavedEditorChanges = () =>
	new Promise((resolve) => {
		const editorWin = windowController.editorWindow;
		if (!editorWin || editorWin.isDestroyed()) {
			resolve(false);
			return;
		}
		const requestId = ++unsavedRequestSeq;
		const timer = setTimeout(() => {
			cleanup();
			resolve(true);
		}, 2000);
		const onResponse = (_, payload) => {
			if (!payload || payload.requestId !== requestId) return;
			cleanup();
			resolve(Boolean(payload.unsaved));
		};
		const cleanup = () => {
			clearTimeout(timer);
			ipcMain.removeListener("migration:unsaved-response", onResponse);
		};
		ipcMain.on("migration:unsaved-response", onResponse);
		editorWin.webContents.send("migration:check-unsaved", { requestId });
	});

const migrationService = new MigrationService({
	configService,
	updateService,
	hasUnsavedEditorChanges,
	requestShutdown: () => app.quit(),
	onStateChange: (snapshot) => {
		for (const win of [windowController.mainWindow, windowController.settingsWindow, windowController.editorWindow]) {
			if (win && !win.isDestroyed()) {
				win.webContents.send("migration-state", snapshot);
			}
		}
	},
});

registerIpcHandlers({ windowController, configService, autoPlayService, updateService, skySheetStoreService, migrationService });

const gotLock = app.requestSingleInstanceLock();
if (!gotLock) {
	app.quit();
	process.exit();
}

app.on("second-instance", () => {
	const win = windowController.mainWindow;
	if (!win) return;
	if (win.isMinimized()) win.restore();
	win.focus();
});

app.whenReady().then(async () => {
	windowController.createMainWindow();
	await updateService.initialize();

	try {
		await migrationService.initialize();
		await migrationService.checkForRelease();
		const mainWin = windowController.mainWindow;
		if (mainWin && !mainWin.isDestroyed() && migrationService.shouldPrompt()) {
			mainWin.webContents.send("migration-prompt", migrationService.getSnapshot());
		}
	} catch (error) {
		console.error("MigrationService", "Startup migration check failed", error);
	}

	app.on("activate", () => {
		if (windowController.mainWindow === null) {
			windowController.createMainWindow();
		}
	});
});

app.on("window-all-closed", () => {
	if (process.platform !== "darwin") {
		app.quit();
	}
});

app.on("will-quit", () => {
	globalShortcut.unregisterAll();
});
