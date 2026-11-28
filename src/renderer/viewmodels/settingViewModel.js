/**
 * Sky Auto Piano - Settings Page
 * Handles all settings UI interactions, theme management, tab navigation, 
 * and saving configuration to the config file.
 */

// -------------------------------------
// IMPORTS AND SETUP
// -------------------------------------
const { ipcRenderer, shell } = require("electron");
const fs = require("fs");
const path = require("path");
const appRoot = path.join(__dirname, "..", "..", "..");
const configPath = path.join(appRoot, "config", "config.json");
const dataDirectory = path.join(appRoot, "data");
const packageJson = JSON.parse(fs.readFileSync(path.join(appRoot, "package.json"), "utf8"));
const marked = require('marked');

// Load current configuration
var config = JSON.parse(fs.readFileSync(configPath));
const shortcutFieldIds = [
	"pre-shortcut-setting",
	"play-shortcut-setting",
	"next-shortcut-setting",
	"increase-speed-shortcut-setting",
	"decrease-speed-shortcut-setting",
];

function cloneValue(value) {
	return JSON.parse(JSON.stringify(value));
}

function isFiniteNumber(value) {
	return typeof value === "number" && Number.isFinite(value);
}

// Configure marked to open links in external browser
marked.setOptions({
	renderer: new marked.Renderer()
});

// Handle external links
document.addEventListener('click', (event) => {
	const target = event.target.closest('a');
	if (target && target.href && target.href.startsWith('http')) {
		event.preventDefault();
		shell.openExternal(target.href);
	}
});

// -------------------------------------
// THEME MANAGEMENT
// -------------------------------------
document.addEventListener("DOMContentLoaded", () => {
	const body = document.body;
	const lightModeBgColor = "#f7f9fc";
	const darkModeBgColor = "#1B1D1E";

	// Fetch version information
	document.getElementById("app-version").textContent = `Version: ${packageJson.version}`;
	
	/**
	 * Apply theme to the settings window
	 * @param {string} theme - 'light' or 'dark' theme name
	 */
	const applyTheme = (theme) => {
		if (theme === "dark") {
			body.classList.add("dark-mode");
			body.style.backgroundColor = darkModeBgColor;
		} else {
			body.classList.remove("dark-mode");
			body.style.backgroundColor = lightModeBgColor;
		}
	};

	// Apply saved theme or default to light
	const savedTheme = localStorage.getItem("theme");
	const initialTheme = savedTheme ? savedTheme : "light";
	applyTheme(initialTheme);
});

// -------------------------------------
// MODERN TAB NAVIGATION
// -------------------------------------
document.addEventListener('DOMContentLoaded', () => {
	const navItems = document.querySelectorAll('.nav-item');
	const tabContents = document.querySelectorAll('.tab-content');

	// Show the default active tab
	const activeTab = document.querySelector('.nav-item.active');
	if (activeTab) {
		const tabId = activeTab.getAttribute('data-tab');
		showTab(tabId);
	}

	// Set up tab switching functionality
	navItems.forEach(item => {
		item.addEventListener('click', (e) => {
			e.preventDefault();
			
			// Remove active class from all nav items
			navItems.forEach(nav => nav.classList.remove('active'));
			
			// Add active class to clicked item
			item.classList.add('active');
			
			// Show corresponding tab
			const tabId = item.getAttribute('data-tab');
			showTab(tabId);
		});
	});

	/**
	 * Show the specified tab and hide others
	 * @param {string} tabId - ID of the tab to show
	 */
	function showTab(tabId) {
		// Hide all tab contents
		tabContents.forEach(content => {
			content.classList.remove('active');
		});
		
		// Show the selected tab
		const targetTab = document.getElementById(tabId);
		if (targetTab) {
			targetTab.classList.add('active');
		}
	}
});

// -------------------------------------
// LOAD SETTINGS
// -------------------------------------
document.addEventListener('DOMContentLoaded', () => {
	applyConfigToForm(config);
		
	// Add event listener for block updates switch with confirmation dialog
	document.getElementById("switch-block-update").addEventListener("change", (event) => {
		if (event.target.checked) {
			// Show custom centered confirmation dialog when trying to enable block updates
			showBlockUpdatesDialog(() => {
				// User confirmed - keep the switch enabled
				config.update = config.update || {};
				config.update.blockUpdate = true;
			}, () => {
				// User cancelled - revert the switch
				event.target.checked = false;
			});
		} else {
			// Disabling block updates - no confirmation needed
			config.update = config.update || {};
			config.update.blockUpdate = false;
		}
	});
});

// -------------------------------------
// UPDATE CHECK FUNCTIONALITY
// -------------------------------------
// Add click event listener to the "Check for Updates" button
document.addEventListener('DOMContentLoaded', () => {
	document.getElementById("check-update-btn").addEventListener("click", () => {
		ipcRenderer.send("check-update");
	});
});

// Function to fetch changelog from GitHub
async function fetchChangelog(version) {
	try {
		const response = await fetch(`https://api.github.com/repos/HerokeyVN/Sky-Auto-Piano/releases/tags/v${version}`);
		const data = await response.json();
		return data.body;
	} catch (error) {
		console.error('Error fetching changelog:', error);
		return null;
	}
}

// Function to parse markdown changelog to HTML
function parseChangelog(markdown) {
	const changelogHTML = marked.parse(markdown);
	return `<div class="changelog-content">${changelogHTML}</div>`;
}

// Listen for the response from the main process about update availability
ipcRenderer.on("update-check-response", async (event, data) => {
	const messageElement = document.getElementById('update-message');
	const updatePrompt = document.getElementById('update-prompt');
	const updateVersion = document.getElementById('update-version');
	const currentVersion = document.getElementById('current-version');
	const changelogContent = document.getElementById('changelog-content');
	
	// Remove any existing classes and clear any existing timeouts
	messageElement.classList.remove('show', 'success', 'error');
	if (window.fadeTimeout) {
		clearTimeout(window.fadeTimeout);
	}
	
	if (data.error) {
		console.log("Update Check: Failed to connect to update server");
		messageElement.textContent = "Failed to check for updates. Please check your internet connection.";
		messageElement.classList.add('error', 'show');
	} else {
		if (data.currentVersion && data.latestVersion) {
			console.log(`Version Check: Current v${data.currentVersion} | Latest v${data.latestVersion}`);
		}

		if (data.available) {
			// Show update prompt with versions
			currentVersion.textContent = data.currentVersion;
			updateVersion.textContent = data.latestVersion;
			
			// Fetch and display changelog
			const changelog = await fetchChangelog(data.latestVersion);
			if (changelog) {
				changelogContent.innerHTML = parseChangelog(changelog);
			} else {
				changelogContent.innerHTML = '<p class="error">Failed to load changelog</p>';
			}

			updatePrompt.classList.add('show');
			
			// Handle update now button
			document.getElementById('update-now-btn').addEventListener('click', () => {
				const updateNowBtn = document.getElementById('update-now-btn');
				const updateLaterBtn = document.getElementById('update-later-btn');
				
				// Disable buttons and show loading state
				updateNowBtn.disabled = true;
				updateLaterBtn.disabled = true;
				updateNowBtn.innerHTML = '<svg class="spinner" viewBox="0 0 50 50"><circle class="path" cx="25" cy="25" r="20" fill="none" stroke-width="5"></circle></svg> Updating...';
				
				// Send update request to main process
				ipcRenderer.send('start-update');
			});
			
			// Handle later button
			document.getElementById('update-later-btn').addEventListener('click', () => {
				updatePrompt.classList.remove('show');
			});
		} else {
			messageElement.classList.add('success', 'show');
			messageElement.textContent = `You are using the latest version! (v${data.currentVersion})`;
		}
	}

	// Set timeout to remove the show class after 3 seconds
	window.fadeTimeout = setTimeout(() => {
		messageElement.classList.remove('show');
	}, 3000);
});

// Listen for update status from main process
ipcRenderer.on('update-status', (event, data) => {
	const updatePrompt = document.getElementById('update-prompt');
	const updateNowBtn = document.getElementById('update-now-btn');
	const updateLaterBtn = document.getElementById('update-later-btn');
	
	if (data.success) {
		// Update successful - prompt will be closed by the app restart
		updatePrompt.classList.remove('show');
	} else {
		// Update failed - show error and re-enable buttons
		updateNowBtn.disabled = false;
		updateLaterBtn.disabled = false;
		updateNowBtn.innerHTML = '<i class="bi bi-download"></i><span>Update Now</span>';
		
		// Show error message
		const messageElement = document.getElementById('update-message');
		messageElement.textContent = data.error || 'Update failed. Please try again later.';
		messageElement.classList.add('error', 'show');
		
		// Hide error message after 3 seconds
		setTimeout(() => {
			messageElement.classList.remove('show');
		}, 3000);
	}
});

// -------------------------------------
// EVENT HANDLERS
// -------------------------------------
/**
 * Shortcut key input handling
 * Allows capturing keyboard combinations and formatting them
 */
let keyup = true;

const keyMap = {
	"numpad0": "Num0",
	"numpad1": "Num1",
	"numpad2": "Num2",
	"numpad3": "Num3",
	"numpad4": "Num4",
	"numpad5": "Num5",
	"numpad6": "Num6",
	"numpad7": "Num7",
	"numpad8": "Num8",
	"numpad9": "Num9",
	"numpadadd": "NumAdd",
	"numpadsubtract": "NumSub",
	"numpadmultiply": "NumMult",
	"numpaddivide": "NumDiv",
	"numpaddecimal": "NumDec",
	"numpadcomma": "NumComma",
	"control": "Ctrl",
	"controlleft": "Ctrl",
	"controlright": "Ctrl",
	"altleft": "Alt",
	"altright": "Alt",
	"shiftleft": "Shift",
	"shiftright": "Shift",
	"meta": "Win",
	"metaleft": "Win",
	"metaright": "Win",
	"arrowleft": "Left",
	"arrowup": "Up",
	"arrowright": "Right",
	"arrowdown": "Down",
	"backquote": "`",
	"backslash": "\\",
	"semicolon": ";",
	"quote": "'",
	"comma": ",",
	"period": ".",
	"slash": "/",
	"minus": "-",
	"equal": "=",
	"bracketleft": "[",
	"bracketright": "]"
};

const keyboardKeyAliases = {
	KeyA: { value: "a", label: "A" },
	KeyB: { value: "b", label: "B" },
	KeyC: { value: "c", label: "C" },
	KeyD: { value: "d", label: "D" },
	KeyE: { value: "e", label: "E" },
	KeyF: { value: "f", label: "F" },
	KeyG: { value: "g", label: "G" },
	KeyH: { value: "h", label: "H" },
	KeyI: { value: "i", label: "I" },
	KeyJ: { value: "j", label: "J" },
	KeyK: { value: "k", label: "K" },
	KeyL: { value: "l", label: "L" },
	KeyM: { value: "m", label: "M" },
	KeyN: { value: "n", label: "N" },
	KeyO: { value: "o", label: "O" },
	KeyP: { value: "p", label: "P" },
	KeyQ: { value: "q", label: "Q" },
	KeyR: { value: "r", label: "R" },
	KeyS: { value: "s", label: "S" },
	KeyT: { value: "t", label: "T" },
	KeyU: { value: "u", label: "U" },
	KeyV: { value: "v", label: "V" },
	KeyW: { value: "w", label: "W" },
	KeyX: { value: "x", label: "X" },
	KeyY: { value: "y", label: "Y" },
	KeyZ: { value: "z", label: "Z" },
	Digit0: { value: "0", label: "0" },
	Digit1: { value: "1", label: "1" },
	Digit2: { value: "2", label: "2" },
	Digit3: { value: "3", label: "3" },
	Digit4: { value: "4", label: "4" },
	Digit5: { value: "5", label: "5" },
	Digit6: { value: "6", label: "6" },
	Digit7: { value: "7", label: "7" },
	Digit8: { value: "8", label: "8" },
	Digit9: { value: "9", label: "9" },
	Numpad0: { value: "num0", label: "N0" },
	Numpad1: { value: "num1", label: "N1" },
	Numpad2: { value: "num2", label: "N2" },
	Numpad3: { value: "num3", label: "N3" },
	Numpad4: { value: "num4", label: "N4" },
	Numpad5: { value: "num5", label: "N5" },
	Numpad6: { value: "num6", label: "N6" },
	Numpad7: { value: "num7", label: "N7" },
	Numpad8: { value: "num8", label: "N8" },
	Numpad9: { value: "num9", label: "N9" },
	NumpadAdd: { value: "num+", label: "N+" },
	NumpadSubtract: { value: "num-", label: "N-" },
	NumpadMultiply: { value: "num*", label: "N*" },
	NumpadDivide: { value: "num/", label: "N/" },
	NumpadDecimal: { value: "num.", label: "N." },
	Space: { value: "space", label: "Spc" },
	Enter: { value: "enter", label: "Ent" },
	Escape: { value: "escape", label: "Esc" },
	Backspace: { value: "backspace", label: "Bksp" },
	Delete: { value: "delete", label: "Del" },
	Insert: { value: "insert", label: "Ins" },
	Home: { value: "home", label: "Home" },
	End: { value: "end", label: "End" },
	PageUp: { value: "pageUp", label: "PgU" },
	PageDown: { value: "pageDown", label: "PgD" },
	ArrowUp: { value: "up", label: "Up" },
	ArrowDown: { value: "down", label: "Dn" },
	ArrowLeft: { value: "left", label: "Lt" },
	ArrowRight: { value: "right", label: "Rt" },
	Minus: { value: "-", label: "-" },
	Equal: { value: "=", label: "=" },
	BracketLeft: { value: "[", label: "[" },
	BracketRight: { value: "]", label: "]" },
	Backslash: { value: "\\", label: "\\" },
	Semicolon: { value: ";", label: ";" },
	Quote: { value: "'", label: "'" },
	Comma: { value: ",", label: "," },
	Period: { value: ".", label: "." },
	Slash: { value: "/", label: "/" },
	Backquote: { value: "`", label: "`" },
};

const keyboardValueLabels = {
	space: "Spc",
	enter: "Ent",
	escape: "Esc",
	backspace: "Bksp",
	delete: "Del",
	insert: "Ins",
	home: "Home",
	end: "End",
	pageUp: "PgU",
	pageDown: "PgD",
	up: "Up",
	down: "Dn",
	left: "Lt",
	right: "Rt",
	num0: "N0",
	num1: "N1",
	num2: "N2",
	num3: "N3",
	num4: "N4",
	num5: "N5",
	num6: "N6",
	num7: "N7",
	num8: "N8",
	num9: "N9",
	"num+": "N+",
	"num-": "N-",
	"num*": "N*",
	"num/": "N/",
	"num.": "N.",
};

const keyboardLegacyValueAliases = {
	esc: "escape",
	pageup: "pageUp",
	pagedown: "pageDown",
	numadd: "num+",
	numsub: "num-",
	nummult: "num*",
	numdiv: "num/",
	numdec: "num.",
};

function normalizeKeyboardMappingValue(value) {
	const raw = String(value || "").trim();
	const lowered = raw.toLowerCase();
	if (!lowered) return "";
	if (keyboardLegacyValueAliases[lowered]) return keyboardLegacyValueAliases[lowered];
	const canonical = Object.keys(keyboardValueLabels).find((key) => key.toLowerCase() === lowered);
	if (canonical) return canonical;
	if (lowered.length === 1) return lowered;
	return raw;
}

function getKeyboardDisplayLabel(value) {
	const normalized = normalizeKeyboardMappingValue(value);
	if (!normalized) return "";
	if (keyboardValueLabels[normalized]) return keyboardValueLabels[normalized];
	if (normalized.length === 1) return normalized.toUpperCase();
	return normalized;
}

function applyKeyboardInputValue(input, value) {
	const normalized = normalizeKeyboardMappingValue(value);
	input.dataset.keyValue = normalized;
	input.value = getKeyboardDisplayLabel(normalized);
	input.title = normalized || "";
}

function resolveKeyboardKeyFromEvent(event) {
	return keyboardKeyAliases[event.code] || null;
}

function applyConfigToForm(nextConfig) {
	document.getElementById("switch-save-setting").checked = Boolean(nextConfig.panel.autoSave);
	document.getElementById("switch-minimize-on-play").checked = Boolean(nextConfig.panel.minimizeOnPlay);
	document.getElementById("playback-mode").value = nextConfig.panel.playbackMode || "lite";

	let i = 0;
	for (const dom of document.getElementsByClassName("keys")) {
		applyKeyboardInputValue(dom, nextConfig.keyboard.keys[i++]);
	}
	document.getElementById("switch-custom-keyboard").checked = Boolean(nextConfig.keyboard.customKeyboard);

	document.getElementById("pre-shortcut-setting").value = nextConfig.shortcut.pre;
	document.getElementById("play-shortcut-setting").value = nextConfig.shortcut.play;
	document.getElementById("next-shortcut-setting").value = nextConfig.shortcut.next;
	document.getElementById("increase-speed-shortcut-setting").value = nextConfig.shortcut.increaseSpeed;
	document.getElementById("decrease-speed-shortcut-setting").value = nextConfig.shortcut.decreaseSpeed;

	document.getElementById("switch-block-update").checked = Boolean(nextConfig.update?.blockUpdate ?? false);
}

function buildConfigFromForm() {
	const nextConfig = cloneValue(config);

	nextConfig.panel.autoSave = document.getElementById("switch-save-setting").checked;
	nextConfig.panel.minimizeOnPlay = document.getElementById("switch-minimize-on-play").checked;
	nextConfig.panel.playbackMode = document.getElementById("playback-mode").value;

	let i = 0;
	for (const dom of document.getElementsByClassName("keys")) {
		nextConfig.keyboard.keys[i++] = normalizeKeyboardMappingValue(dom.dataset.keyValue || dom.value);
	}
	nextConfig.keyboard.customKeyboard = document.getElementById("switch-custom-keyboard").checked;

	nextConfig.shortcut.pre = document.getElementById("pre-shortcut-setting").value.trim();
	nextConfig.shortcut.play = document.getElementById("play-shortcut-setting").value.trim();
	nextConfig.shortcut.next = document.getElementById("next-shortcut-setting").value.trim();
	nextConfig.shortcut.increaseSpeed = document.getElementById("increase-speed-shortcut-setting").value.trim();
	nextConfig.shortcut.decreaseSpeed = document.getElementById("decrease-speed-shortcut-setting").value.trim();

	nextConfig.update = nextConfig.update || {};
	nextConfig.update.blockUpdate = document.getElementById("switch-block-update").checked;

	return nextConfig;
}

function validateShortcutConfig(shortcutConfig) {
	const seen = new Set();
	for (const key of Object.keys(shortcutConfig)) {
		const value = String(shortcutConfig[key] || "").trim();
		if (!value) {
			return { ok: false, message: "Unable to save the settings, a shortcut is empty!" };
		}
		if (seen.has(value)) {
			return { ok: false, message: "Unable to save the settings, the shortcut has been duplicated!" };
		}
		seen.add(value);
	}
	return { ok: true };
}

function normalizeImportedConfig(importedConfig) {
	if (!importedConfig || typeof importedConfig !== "object" || Array.isArray(importedConfig)) {
		throw new Error("The selected settings file is invalid.");
	}

	const nextConfig = cloneValue(config);

	if (importedConfig.panel && typeof importedConfig.panel === "object" && !Array.isArray(importedConfig.panel)) {
		const panel = importedConfig.panel;
		if (typeof panel.longPressMode === "boolean") nextConfig.panel.longPressMode = panel.longPressMode;
		if (isFiniteNumber(panel.speed) && panel.speed >= 0.1 && panel.speed <= 5) nextConfig.panel.speed = panel.speed;
		if (isFiniteNumber(panel.delayNext) && panel.delayNext >= 0) nextConfig.panel.delayNext = panel.delayNext;
		if (typeof panel.autoSave === "boolean") nextConfig.panel.autoSave = panel.autoSave;
		if (typeof panel.minimizeOnPlay === "boolean") nextConfig.panel.minimizeOnPlay = panel.minimizeOnPlay;
		if (["lite", "strict"].includes(panel.playbackMode)) nextConfig.panel.playbackMode = panel.playbackMode;
	}

	if (importedConfig.keyboard && typeof importedConfig.keyboard === "object" && !Array.isArray(importedConfig.keyboard)) {
		const keyboard = importedConfig.keyboard;
		if (typeof keyboard.customKeyboard === "boolean") nextConfig.keyboard.customKeyboard = keyboard.customKeyboard;
		if (Array.isArray(keyboard.keys)) {
			nextConfig.keyboard.keys = nextConfig.keyboard.keys.map((fallback, index) => {
				const incoming = keyboard.keys[index];
				return incoming === undefined ? fallback : normalizeKeyboardMappingValue(incoming) || fallback;
			});
		}
	}

	if (importedConfig.shortcut && typeof importedConfig.shortcut === "object" && !Array.isArray(importedConfig.shortcut)) {
		const shortcut = importedConfig.shortcut;
		for (const key of ["pre", "play", "next", "increaseSpeed", "decreaseSpeed"]) {
			if (typeof shortcut[key] === "string" && shortcut[key].trim()) {
				nextConfig.shortcut[key] = shortcut[key].trim();
			}
		}
	}

	if (importedConfig.update && typeof importedConfig.update === "object" && !Array.isArray(importedConfig.update)) {
		if (typeof importedConfig.update.blockUpdate === "boolean") {
			nextConfig.update.blockUpdate = importedConfig.update.blockUpdate;
		}
	}

	if (typeof importedConfig.appTheme === "string" && ["light", "dark"].includes(importedConfig.appTheme)) {
		nextConfig.appTheme = importedConfig.appTheme;
	}

	return nextConfig;
}

function persistConfig(nextConfig, successMessage) {
	const shortcutValidation = validateShortcutConfig(nextConfig.shortcut);
	if (!shortcutValidation.ok) {
		notie.alert({
			type: 3,
			text: shortcutValidation.message,
		});
		return false;
	}

	try {
		fs.writeFileSync(configPath, JSON.stringify(nextConfig, null, 4));
		config = nextConfig;
		applyConfigToForm(config);
		notie.alert({
			type: 1,
			text: successMessage,
		});
		ipcRenderer.send("changeSetting");
		return true;
	} catch (err) {
		console.log(err);
		notie.alert({
			type: 3,
			text: "Can't save the settings!",
		});
		return false;
	}
}

// Function to convert shortcut to keysender format
function convertToKeysenderFormat(shortcut) {
	return shortcut.split("+").map(key => {
		// Check if it's a special key that needs mapping
		if (keyMap[key]) {
			return keyMap[key];
		}
		// For regular keys, just return lowercase
		return key.toLowerCase();
	}).join("+");
}

document.addEventListener('DOMContentLoaded', () => {
	for (const input of document.getElementsByClassName("keys")) {
		input.readOnly = true;
		input.addEventListener("keydown", (event) => {
			const resolved = resolveKeyboardKeyFromEvent(event);
			if (!resolved) return;

			event.preventDefault();
			applyKeyboardInputValue(input, resolved.value);
		});
	}

	for (let id of shortcutFieldIds) {
		// Handle key release - format the shortcut string
		document.getElementById(id).addEventListener("keyup", (data) => {
			let dom = document.getElementById(id);
			dom.value = dom.value
				.split("+")
				.sort((a, b) => {
					// Sort modifier keys first, then regular keys
					if (a.length == 1 && b.length > 1) return 1;
					if (b.length == 1 && a.length > 1) return -1;
					if (a < b) return -1;
					if (a > b) return 1;
					return 0;
				})
				.join("+");
			keyup = true;
		});

		// Handle key press - build the shortcut string
		document.getElementById(id).addEventListener("keydown", (data) => {
			let dom = document.getElementById(id);
			if (keyup) {
				dom.value = "";
				keyup = false;
			}

			let key = data.code; // Use code instead of key to detect numpad keys
			
			// Map special keys using keyMap
			if (keyMap[key.toLocaleLowerCase()]) {
				key = keyMap[key.toLocaleLowerCase()];
			}
			
			// Remove 'Key' prefix from regular keys
			if (key.startsWith("Key")) {
				key = key.substring(3);
			}
			// Remove 'Digit' prefix from digit keys
			if (key.startsWith("Digit")) {
				key = key.substring(5);
			}

			// Avoid duplicates in combination
			if (dom.value.split("+").indexOf(key) != -1) return;

			// Add key to combination
			if (dom.value != "") dom.value += "+";
			dom.value += key;
		});
	}
});

/**
 * Save settings button handler
 * Validates and saves all settings to the config file
 */
document.addEventListener('DOMContentLoaded', () => {
	document.getElementById("btn-save-setting").addEventListener("click", () => {
		persistConfig(buildConfigFromForm(), "Settings saved and applied.");
	});

	document.getElementById("btn-export-setting").addEventListener("click", async () => {
		const nextConfig = buildConfigFromForm();
		const shortcutValidation = validateShortcutConfig(nextConfig.shortcut);
		if (!shortcutValidation.ok) {
			notie.alert({
				type: 3,
				text: shortcutValidation.message,
			});
			return;
		}

		const { filePath, canceled } = await ipcRenderer.invoke("show-settings-export-dialog", {
			defaultPath: `sky-auto-piano-settings-v${packageJson.version}.json`,
		});
		if (canceled || !filePath) return;

		const result = await ipcRenderer.invoke("save-exported-file", {
			filePath,
			content: JSON.stringify(nextConfig, null, 4),
		});

		if (!result?.success) {
			notie.alert({
				type: 3,
				text: result?.error || "Can't export the settings!",
			});
			return;
		}

		notie.alert({
			type: 1,
			text: "Settings exported successfully.",
		});
	});

	document.getElementById("btn-import-setting").addEventListener("click", async () => {
		const { canceled, filePaths } = await ipcRenderer.invoke("show-settings-import-dialog");
		if (canceled || !Array.isArray(filePaths) || !filePaths[0]) return;

		try {
			const rawContent = fs.readFileSync(filePaths[0], "utf8");
			const importedConfig = JSON.parse(rawContent);
			const normalizedConfig = normalizeImportedConfig(importedConfig);
			persistConfig(normalizedConfig, "Settings imported and applied.");
		} catch (error) {
			console.error("Failed to import settings:", error);
			notie.alert({
				type: 3,
				text: "The selected settings file is invalid.",
			});
		}
	});
});

// -------------------------------------
// UTILITY FUNCTIONS
// -------------------------------------

/**
 * Show custom centered dialog for block updates confirmation
 * @param {Function} onConfirm - Callback when user confirms
 * @param {Function} onCancel - Callback when user cancels
 */
function showBlockUpdatesDialog(onConfirm, onCancel) {
	// Create dialog container
	const dialogOverlay = document.createElement('div');
	dialogOverlay.className = 'block-updates-dialog-overlay';
	dialogOverlay.id = 'block-updates-dialog';
	
	// Create dialog content
	dialogOverlay.innerHTML = `
		<div class="block-updates-dialog">
			<div class="dialog-header">
				<div class="dialog-icon">
					<i class="bi bi-exclamation-triangle"></i>
				</div>
				<h2>Block Automatic Updates?</h2>
			</div>
			<div class="dialog-content">
				<p>Are you sure you want to block automatic updates?</p>
				<div class="warning-details">
					<div class="warning-item">
						<i class="bi bi-bug"></i>
						<span>Bug fixes and improvements will be missed</span>
					</div>
					<div class="warning-item">
						<i class="bi bi-lightbulb"></i>
						<span>New features won't be available automatically</span>
					</div>
				</div>
				<p class="note">You can still manually check for updates in the Updates tab.</p>
			</div>
			<div class="dialog-buttons">
				<button class="dialog-btn cancel-btn" id="block-updates-cancel">
					<i class="bi bi-x-circle"></i>
					<span>Cancel</span>
				</button>
				<button class="dialog-btn confirm-btn" id="block-updates-confirm">
					<i class="bi bi-shield-check"></i>
					<span>Yes, Block Updates</span>
				</button>
			</div>
		</div>
	`;
	
	// Add to document
	document.body.appendChild(dialogOverlay);
	
	// Add event listeners
	document.getElementById('block-updates-cancel').addEventListener('click', () => {
		closeBlockUpdatesDialog();
		onCancel();
	});
	
	document.getElementById('block-updates-confirm').addEventListener('click', () => {
		closeBlockUpdatesDialog();
		onConfirm();
	});
	
	// Close on overlay click
	dialogOverlay.addEventListener('click', (e) => {
		if (e.target === dialogOverlay) {
			closeBlockUpdatesDialog();
			onCancel();
		}
	});
	
	// Close on Escape key
	document.addEventListener('keydown', handleEscapeKey);
	
	// Show dialog with animation
	setTimeout(() => {
		dialogOverlay.classList.add('show');
	}, 10);
}

/**
 * Close the block updates dialog
 */
function closeBlockUpdatesDialog() {
	const dialog = document.getElementById('block-updates-dialog');
	if (dialog) {
		dialog.classList.remove('show');
		setTimeout(() => {
			if (dialog.parentNode) {
				dialog.parentNode.removeChild(dialog);
			}
		}, 300);
	}
	document.removeEventListener('keydown', handleEscapeKey);
}

/**
 * Handle Escape key for dialog
 */
function handleEscapeKey(e) {
	if (e.key === 'Escape') {
		const dialog = document.getElementById('block-updates-dialog');
		if (dialog) {
			closeBlockUpdatesDialog();
			// Trigger cancel callback
			const cancelBtn = document.getElementById('block-updates-cancel');
			if (cancelBtn) {
				cancelBtn.click();
			}
		}
	}
}

// Function to show changelog dialog
async function showChangelog(version) {
	const updatePrompt = document.getElementById('update-prompt');
	const currentVersion = document.getElementById('current-version');
	const updateVersion = document.getElementById('update-version');
	const changelogContent = document.getElementById('changelog-content');

	try {
		// Fetch and display changelog
		const changelog = await fetchChangelog(version);
		if (changelog) {
			// Update version display
			currentVersion.textContent = version;
			updateVersion.style.display = 'none'; // Hide the arrow and new version for post-update display
			
			// Update title and content
			const titleElement = updatePrompt.querySelector('h2');
			titleElement.textContent = 'What\'s New';
			
			// Display changelog
			changelogContent.innerHTML = parseChangelog(changelog);
			
			// Update buttons
			const buttonsContainer = updatePrompt.querySelector('.update-prompt-buttons');
			buttonsContainer.innerHTML = '<button id="close-changelog-btn" class="update-btn primary"><i class="bi bi-check-lg"></i><span>Got it!</span></button>';
			
			// Show the dialog
			updatePrompt.classList.add('show');
			
			// Handle close button
			document.getElementById('close-changelog-btn').addEventListener('click', () => {
				updatePrompt.classList.remove('show');
				// Mark changelog as viewed
				const updateInfoPath = path.join(appRoot, 'config', 'update-info.json');
				if (fs.existsSync(updateInfoPath)) {
					const updateInfo = JSON.parse(fs.readFileSync(updateInfoPath));
					updateInfo.showChangelog = false;
					fs.writeFileSync(updateInfoPath, JSON.stringify(updateInfo, null, 2));
				}
			});
		}
	} catch (error) {
		console.error('Error showing changelog:', error);
	}
}

// Check for post-update changelog on page load
document.addEventListener('DOMContentLoaded', () => {
	const updateInfoPath = path.join(appRoot, 'config', 'update-info.json');
	if (fs.existsSync(updateInfoPath)) {
		try {
			const updateInfo = JSON.parse(fs.readFileSync(updateInfoPath));
			if (updateInfo.showChangelog) {
				showChangelog(updateInfo.newVersion);
			}
		} catch (error) {
			console.error('Error reading update info:', error);
		}
	}
});




// -------------------------------------
// SKY AUTO PIANO 2 MIGRATION
// -------------------------------------
let migrationSettingsSnapshot = null;

function renderMigrationSettings(snapshot) {
	const status = document.getElementById("migration-settings-status");
	if (!status || !snapshot) return;
	migrationSettingsSnapshot = snapshot;
	const { phase, release, installed, progress, error, installNotice } = snapshot;
	if (installed) {
		status.textContent = `Sky Auto Piano 2 is installed${installed.version ? ` (v${installed.version})` : ""}: ${installed.exePath}`;
		return;
	}
	switch (phase) {
		case "checking_release":
			status.textContent = "Checking for Sky Auto Piano 2...";
			break;
		case "available":
			status.textContent = release && release.digestMissing
				? `Sky Auto Piano 2 v${release.version} is available, but its release publishes no checksum, so it cannot be installed from here. Use the official releases page instead.`
				: `Sky Auto Piano 2 v${release ? release.version : ""} is available. The installer is verified with SHA-256 before it runs.`;
			break;
		case "downloading":
			status.textContent = `Downloading the Sky Auto Piano 2 installer... ${progress || 0}%`;
			break;
		case "verifying":
			status.textContent = "Verifying the installer checksum...";
			break;
		case "ready_to_install":
			status.textContent = installNotice || "The installer is downloaded and verified and starts automatically. If it does not, click Download & Install to start it.";
			break;
		case "failed":
			status.textContent = error ? error.message : "The migration check failed.";
			break;
		case "canceled":
			status.textContent = "Download canceled.";
			break;
		default:
			status.textContent = "Sky Auto Piano 2 is not installed yet.";
	}
}

document.addEventListener('DOMContentLoaded', () => {
	const checkBtn = document.getElementById("migration-check-btn");
	if (!checkBtn) return;
	ipcRenderer.send("migration:get-snapshot");
	checkBtn.addEventListener("click", () => ipcRenderer.send("migration:check"));
	document.getElementById("migration-download-btn").addEventListener("click", () => {
		const snapshot = migrationSettingsSnapshot;
		if (!snapshot || snapshot.phase === "idle" || (snapshot.phase === "failed" && !snapshot.release)) {
			ipcRenderer.send("migration:check");
		} else if (snapshot.phase === "ready_to_install") {
			ipcRenderer.send("migration:install");
		} else {
			ipcRenderer.send("migration:download");
		}
	});
	document.getElementById("migration-open-btn").addEventListener("click", () => ipcRenderer.send("migration:open-installed"));
	document.getElementById("migration-locate-btn").addEventListener("click", () => ipcRenderer.send("migration:locate-installed"));
	document.getElementById("migration-releases-btn").addEventListener("click", () => ipcRenderer.send("migration:open-releases-page"));
});

ipcRenderer.on("migration:snapshot", (event, snapshot) => renderMigrationSettings(snapshot));
ipcRenderer.on("migration-state", (event, snapshot) => renderMigrationSettings(snapshot));
