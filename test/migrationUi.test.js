import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const appRoot = path.join(path.dirname(fileURLToPath(import.meta.url)), "..");
const readAppFile = (relative) => fs.readFileSync(path.join(appRoot, relative), "utf8");

describe("migration prompt legibility", () => {
	it("colors the migration message and status text with the theme font color", () => {
		const css = readAppFile("src/renderer/assets/styles/style.css");
		expect(css).toMatch(/#migration-message,\s*\n#migration-status-text\s*\{[^}]*color:\s*var\(--font-color\)/);
		expect(css).toMatch(/#migration-prompt \.update-prompt-content\s*\{[^}]*color:\s*var\(--font-color\)/);
	});
});

describe("Sky Auto Piano 2 settings section", () => {
	it("exposes only the Download & Install action", () => {
		const html = readAppFile("src/renderer/views/setting.html");
		expect(html).toContain('id="migration-download-btn"');
		expect(html).toContain('id="migration-settings-status"');
		for (const removed of ["migration-check-btn", "migration-open-btn", "migration-locate-btn", "migration-releases-btn"]) {
			expect(html).not.toContain(removed);
		}
	});

	it("wires only the Download & Install button in the settings viewmodel", () => {
		const viewModel = readAppFile("src/renderer/viewmodels/settingViewModel.js");
		expect(viewModel).toContain('getElementById("migration-download-btn")');
		for (const removed of ["migration-check-btn", "migration-open-btn", "migration-locate-btn", "migration-releases-btn"]) {
			expect(viewModel).not.toContain(removed);
		}
	});
});
