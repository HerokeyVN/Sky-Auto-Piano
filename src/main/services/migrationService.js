import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import crypto from "node:crypto";
import { execFile, spawn } from "node:child_process";

/**
 * MigrationService - the v1 (Electron) -> v2 (C++) upgrade bridge.
 *
 * This service is deliberately separate from UpdateService:
 * - v1 self-update (Electron -> Electron) stays in UpdateService and uses
 *   the raw main.zip / package.json mechanism.
 * - v1-to-v2 migration (this service) downloads a *separate* C++ installer
 *   from the C++ repository's GitHub Releases, verifies it, and hands off
 *   to it. It never touches the v1 update payloads or version numbers.
 * - v2 self-update is owned by the C++ app after installation.
 *
 * Safety contract:
 * - An installer is executed only after its SHA-256 matches the digest
 *   published in the GitHub release asset metadata. No digest, no run.
 * - Downloads are staged as `.part` files and renamed only after every
 *   check passes. Partial or failed files are never executed.
 * - The installer is launched from an explicit user action: the
 *   "Download & Install" click. Once that download completes and its
 *   SHA-256 verification passes, the launch follows automatically
 *   through the same gated path; a failed verification never
 *   launches anything.
 * - Electron quits only after the installer process was created
 *   successfully, and never while an editor reports unsaved changes or
 *   while the v1 self-update is running.
 */

export const CPP_RELEASES_API_URL =
	"https://api.github.com/repos/NullVoid780/SkyAutoPianoCpp/releases?per_page=20";
export const CPP_RELEASES_PAGE_URL =
	"https://github.com/NullVoid780/SkyAutoPianoCpp/releases";
export const CPP_INNO_APP_ID = "6C2E4F7A-3B1D-4E8F-9A5C-2D7B8E1F4A60";
export const CPP_EXE_NAME = "SkyAutoPiano.exe";

const API_HOSTS = new Set(["api.github.com"]);
const DOWNLOAD_HOSTS = new Set([
	"github.com",
	"objects.githubusercontent.com",
	"release-assets.githubusercontent.com",
]);

const REMIND_LATER_MS = 7 * 24 * 60 * 60 * 1000;
const DEFAULT_DOWNLOAD_TIMEOUT_MS = 15 * 60 * 1000;
const DEFAULT_MAX_INSTALLER_BYTES = 600 * 1024 * 1024;

export class MigrationError extends Error {
	constructor(code, message, { retryable = true } = {}) {
		super(message);
		this.name = "MigrationError";
		this.code = code;
		this.retryable = retryable;
	}
}

/** Parse a release tag such as "v2.10.0" or "2.0.1" into [2, 10, 0]. */
export function parseVersion(tag) {
	if (typeof tag !== "string") return null;
	const match = /^v?(\d+)\.(\d+)\.(\d+)$/.exec(tag.trim());
	if (!match) return null;
	return [Number(match[1]), Number(match[2]), Number(match[3])];
}

/** Numeric semver comparison: returns <0, 0 or >0. */
export function compareVersions(a, b) {
	for (let i = 0; i < 3; i += 1) {
		if (a[i] !== b[i]) return a[i] - b[i];
	}
	return 0;
}

/**
 * Extract the expected SHA-256 from a GitHub release asset.
 * GitHub exposes it as `digest: "sha256:<64 hex>"`. Returns the lowercase
 * hex digest or null when missing/malformed.
 */
export function parseAssetDigest(asset) {
	if (!asset || typeof asset.digest !== "string") return null;
	const match = /^sha256:([0-9a-fA-F]{64})$/.exec(asset.digest.trim());
	return match ? match[1].toLowerCase() : null;
}

/**
 * Pick the newest stable C++ release that ships the expected Windows x64
 * installer asset. Drafts and prereleases are excluded. Returns
 * { version, versionParts, tagName, asset: { name, url, size, digest } }
 * or null when no compatible release exists.
 */
export function selectInstallerRelease(releases) {
	if (!Array.isArray(releases)) return null;
	const candidates = [];
	for (const release of releases) {
		if (!release || release.draft || release.prerelease) continue;
		const versionParts = parseVersion(release.tag_name);
		if (!versionParts) continue;
		candidates.push({ release, versionParts });
	}
	candidates.sort((a, b) => compareVersions(b.versionParts, a.versionParts));

	for (const { release, versionParts } of candidates) {
		const version = versionParts.join(".");
		const expectedName = `SkyAutoPiano-${version}-setup.exe`;
		const assets = Array.isArray(release.assets) ? release.assets : [];
		const asset = assets.find((entry) => entry && entry.name === expectedName);
		if (!asset) continue;
		if (typeof asset.browser_download_url !== "string") continue;
		return {
			version,
			versionParts,
			tagName: release.tag_name,
			asset: {
				name: asset.name,
				url: asset.browser_download_url,
				size: Number.isFinite(asset.size) ? asset.size : null,
				digest: parseAssetDigest(asset),
			},
		};
	}
	return null;
}

function assertAllowedUrl(rawUrl, hosts) {
	let url;
	try {
		url = new URL(rawUrl);
	} catch {
		throw new MigrationError("blocked_url", `Unparseable URL: ${rawUrl}`, { retryable: false });
	}
	if (url.protocol !== "https:") {
		throw new MigrationError("blocked_url", `Refused non-HTTPS URL: ${url.protocol}//${url.hostname}`, { retryable: false });
	}
	if (!hosts.has(url.hostname)) {
		throw new MigrationError("blocked_host", `Refused redirect/host outside the allow-list: ${url.hostname}`, { retryable: false });
	}
	return url;
}

/**
 * fetch() with manual redirect handling: every hop is validated against
 * the host allow-list before the request is issued.
 */
async function fetchWithRedirects(fetchImpl, rawUrl, { hosts, headers = {}, signal, maxRedirects = 5 }) {
	let current = rawUrl;
	for (let hop = 0; hop <= maxRedirects; hop += 1) {
		assertAllowedUrl(current, hosts);
		const response = await fetchImpl(current, { redirect: "manual", headers, signal });
		if ([301, 302, 303, 307, 308].includes(response.status)) {
			const location = response.headers?.get?.("location");
			if (!location) {
				throw new MigrationError("bad_redirect", "Redirect response without a Location header.");
			}
			current = new URL(location, current).toString();
			continue;
		}
		return response;
	}
	throw new MigrationError("bad_redirect", "Too many redirects.");
}

async function* iterateBody(body) {
	if (!body) return;
	if (typeof body.getReader === "function") {
		const reader = body.getReader();
		for (;;) {
			const { done, value } = await reader.read();
			if (done) return;
			if (value) yield Buffer.isBuffer(value) ? value : Buffer.from(value);
		}
	}
	if (typeof body[Symbol.asyncIterator] === "function") {
		for await (const chunk of body) {
			yield Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
		}
		return;
	}
	throw new MigrationError("bad_response", "Response body is not readable.");
}

export function sha256File(filePath) {
	return new Promise((resolve, reject) => {
		const hash = crypto.createHash("sha256");
		const stream = fs.createReadStream(filePath);
		stream.on("data", (chunk) => hash.update(chunk));
		stream.on("error", reject);
		stream.on("end", () => resolve(hash.digest("hex")));
	});
}

function digestsEqual(a, b) {
	if (typeof a !== "string" || typeof b !== "string") return false;
	const bufA = Buffer.from(a, "hex");
	const bufB = Buffer.from(b, "hex");
	if (bufA.length !== bufB.length) return false;
	return crypto.timingSafeEqual(bufA, bufB);
}

function parseRegQueryOutput(output) {
	const values = {};
	for (const line of String(output).split(/\r?\n/)) {
		const match = /^\s+(.+?)\s+REG_(?:SZ|EXPAND_SZ|DWORD|QWORD)\s+(.*)$/.exec(line);
		if (match) values[match[1].trim()] = match[2].trim();
	}
	return values;
}

function extractExePath(raw) {
	if (!raw) return null;
	const trimmed = raw.trim().replace(/^"(.*)"$/, "$1");
	const quoted = /^"([^"]+\.exe)"/i.exec(raw.trim());
	if (quoted) return quoted[1];
	const firstToken = trimmed.split(/\s+/)[0];
	return /\.exe$/i.test(firstToken) ? firstToken : null;
}

/**
 * Default registry reader for the C++ Inno uninstall entry. Returns a raw
 * candidate { exePath, installLocation, displayVersion } or null. The
 * service validates the candidate before trusting it.
 */
export async function defaultRegistryReader(appId) {
	const keyName = `{${appId}}_is1`;
	const roots = [
		`HKCU\\Software\\Microsoft\\Windows\\CurrentVersion\\Uninstall\\${keyName}`,
		`HKLM\\Software\\Microsoft\\Windows\\CurrentVersion\\Uninstall\\${keyName}`,
		`HKLM\\Software\\WOW6432Node\\Microsoft\\Windows\\CurrentVersion\\Uninstall\\${keyName}`,
	];
	for (const root of roots) {
		const values = await new Promise((resolve) => {
			execFile("reg", ["query", root], { windowsHide: true }, (error, stdout) => {
				resolve(error ? null : parseRegQueryOutput(stdout));
			});
		});
		if (!values) continue;
		const installLocation = values.InstallLocation || null;
		let exePath = null;
		if (installLocation) exePath = path.join(installLocation, CPP_EXE_NAME);
		if (!exePath) exePath = extractExePath(values.DisplayIcon);
		if (!exePath) {
			const uninstallExe = extractExePath(values.UninstallString);
			if (uninstallExe) exePath = path.join(path.dirname(uninstallExe), CPP_EXE_NAME);
		}
		if (exePath) {
			return { exePath, installLocation, displayVersion: values.DisplayVersion || null };
		}
	}
	return null;
}

export function defaultSpawnDetached(exePath, args = []) {
	return new Promise((resolve, reject) => {
		const child = spawn(exePath, args, {
			detached: true,
			stdio: "ignore",
			shell: false,
			windowsHide: false,
		});
		child.once("error", reject);
		child.once("spawn", () => {
			child.unref();
			resolve();
		});
	});
}

const BUSY_PHASES = new Set(["checking_release", "downloading", "verifying", "preparing_shutdown", "launching_installer"]);

export class MigrationService {
	constructor({
		configService,
		updateService = null,
		stagingDir = path.join(os.tmpdir(), "SkyAutoPiano-Migration"),
		fetchImpl = (...args) => globalThis.fetch(...args),
		registryReader = defaultRegistryReader,
		spawnDetached = defaultSpawnDetached,
		hasUnsavedEditorChanges = async () => false,
		requestShutdown = () => {},
		onStateChange = () => {},
		now = () => Date.now(),
		downloadTimeoutMs = DEFAULT_DOWNLOAD_TIMEOUT_MS,
		maxInstallerBytes = DEFAULT_MAX_INSTALLER_BYTES,
	} = {}) {
		if (!configService) throw new Error("MigrationService requires a configService.");
		this.configService = configService;
		this.updateService = updateService;
		this.stagingDir = stagingDir;
		this.fetchImpl = fetchImpl;
		this.registryReader = registryReader;
		this.spawnDetached = spawnDetached;
		this.hasUnsavedEditorChanges = hasUnsavedEditorChanges;
		this.requestShutdown = requestShutdown;
		this.onStateChange = onStateChange;
		this.now = now;
		this.downloadTimeoutMs = downloadTimeoutMs;
		this.maxInstallerBytes = maxInstallerBytes;

		this.phase = "idle";
		this.release = null;
		this.progress = 0;
		this.error = null;
		this.installed = null;
		this.stagedPath = null;
		this.activeDownload = null;
		this.launchInFlight = false;
		this.installNotice = null;
	}

	// ---------------------------------------------------------------
	// Preferences (stored under config.migration, independent of
	// update.blockUpdate on purpose)
	// ---------------------------------------------------------------
	getPrefs() {
		const migration = this.configService.value?.migration;
		return migration && typeof migration === "object" ? migration : {};
	}

	setPrefs(patch) {
		if (typeof this.configService.updateMigration === "function") {
			this.configService.updateMigration(patch);
			return;
		}
		const value = this.configService.value;
		value.migration = { ...(value.migration || {}), ...patch };
		if (typeof this.configService.save === "function") this.configService.save();
	}

	getSnapshot() {
		return {
			phase: this.phase,
			release: this.release
				? {
						version: this.release.version,
						tagName: this.release.tagName,
						assetName: this.release.asset.name,
						size: this.release.asset.size,
						digestMissing: !this.release.asset.digest,
					}
				: null,
			progress: this.progress,
			error: this.error,
			installNotice: this.installNotice,
			installed: this.installed,
			promotionDisabled: Boolean(this.getPrefs().promotionDisabled),
			releasesPageUrl: CPP_RELEASES_PAGE_URL,
		};
	}

	#setPhase(phase, error = null) {
		this.phase = phase;
		this.error = error;
		if (phase !== "ready_to_install") this.installNotice = null;
		if (phase !== "downloading") this.progress = phase === "ready_to_install" || phase === "handoff" ? 100 : this.progress;
		this.setPrefs({ lastPhase: phase, lastVersion: this.release?.version ?? this.getPrefs().lastVersion ?? null });
		this.onStateChange(this.getSnapshot());
	}

	#fail(code, message, retryable = true) {
		this.#setPhase("failed", { code, message, retryable });
		return this.getSnapshot();
	}

	// ---------------------------------------------------------------
	// Installed C++ detection
	// ---------------------------------------------------------------
	#validateInstalledCandidate(candidate) {
		if (!candidate || typeof candidate.exePath !== "string") return null;
		const exePath = candidate.exePath;
		if (path.basename(exePath).toLowerCase() !== CPP_EXE_NAME.toLowerCase()) return null;
		try {
			if (!fs.existsSync(exePath) || !fs.statSync(exePath).isFile()) return null;
		} catch {
			return null;
		}
		return { exePath, version: candidate.displayVersion || candidate.version || null };
	}

	async detectInstalled() {
		let candidate = null;
		try {
			candidate = await this.registryReader(CPP_INNO_APP_ID);
		} catch {
			candidate = null;
		}
		this.installed = this.#validateInstalledCandidate(candidate);
		if (!this.installed) {
			const manual = this.getPrefs().manualExePath;
			if (manual) {
				this.installed = this.#validateInstalledCandidate({ exePath: manual });
			}
		}
		this.onStateChange(this.getSnapshot());
		return this.installed;
	}

	setManualInstalledPath(exePath) {
		const validated = this.#validateInstalledCandidate({ exePath });
		if (!validated) {
			return { ok: false, error: "The selected file is not a valid SkyAutoPiano.exe." };
		}
		this.setPrefs({ manualExePath: validated.exePath });
		this.installed = validated;
		this.onStateChange(this.getSnapshot());
		return { ok: true, installed: validated };
	}

	async openInstalled() {
		const installed = await this.detectInstalled();
		if (!installed) return { ok: false, error: "Sky Auto Piano 2 is not installed." };
		await this.spawnDetached(installed.exePath, []);
		return { ok: true };
	}

	// ---------------------------------------------------------------
	// Startup: clean interrupted state, revalidate any staged file
	// ---------------------------------------------------------------
	async initialize() {
		try {
			fs.mkdirSync(this.stagingDir, { recursive: true });
			for (const entry of fs.readdirSync(this.stagingDir)) {
				if (entry.endsWith(".part")) {
					try { fs.unlinkSync(path.join(this.stagingDir, entry)); } catch { /* best effort */ }
				}
			}
		} catch (error) {
			console.error("MigrationService", "Failed to prepare staging directory", error);
		}

		const prefs = this.getPrefs();
		if (prefs.lastPhase === "ready_to_install" && prefs.lastVersion) {
			const staged = path.join(this.stagingDir, `SkyAutoPiano-${prefs.lastVersion}-setup.exe`);
			if (fs.existsSync(staged)) {
				this.stagedPath = staged;
				this.release = {
					version: prefs.lastVersion,
					versionParts: parseVersion(prefs.lastVersion),
					tagName: prefs.lastVersion,
					asset: { name: path.basename(staged), url: null, size: null, digest: prefs.lastDigest || null },
				};
				// A cached installer is only offered again after its hash is
				// re-verified against the digest recorded at download time.
				if (this.release.asset.digest) {
					const actual = await sha256File(staged).catch(() => null);
					if (actual && digestsEqual(actual, this.release.asset.digest)) {
						this.#setPhase("ready_to_install");
					} else {
						this.#discardStaged();
						this.#setPhase("idle");
					}
				} else {
					this.#discardStaged();
					this.#setPhase("idle");
				}
			}
		}
		await this.detectInstalled();
		return this.getSnapshot();
	}

	#discardStaged() {
		if (this.stagedPath) {
			try { if (fs.existsSync(this.stagedPath)) fs.unlinkSync(this.stagedPath); } catch { /* best effort */ }
		}
		this.stagedPath = null;
	}

	// ---------------------------------------------------------------
	// Release check
	// ---------------------------------------------------------------
	async checkForRelease() {
		if (BUSY_PHASES.has(this.phase)) return this.getSnapshot();
		this.#setPhase("checking_release");
		let response;
		try {
			response = await fetchWithRedirects(this.fetchImpl, CPP_RELEASES_API_URL, {
				hosts: API_HOSTS,
				headers: {
					Accept: "application/vnd.github+json",
					"User-Agent": "SkyAutoPiano-Electron-Migration",
				},
			});
		} catch (error) {
			if (error instanceof MigrationError) return this.#fail(error.code, error.message, error.retryable);
			return this.#fail("offline", "Could not reach GitHub. Check your internet connection and try again.");
		}
		if (response.status === 403 || response.status === 429) {
			return this.#fail("rate_limited", "GitHub rate limit reached. Please try again later.");
		}
		if (!response.ok) {
			return this.#fail("http_error", `GitHub returned HTTP ${response.status} while checking for Sky Auto Piano 2.`);
		}
		let payload;
		try {
			payload = await response.json();
		} catch {
			return this.#fail("malformed_response", "GitHub returned an unreadable release list.");
		}
		const selected = selectInstallerRelease(payload);
		if (!selected) {
			return this.#fail("no_compatible_release", "No compatible Sky Auto Piano 2 installer is published yet.", false);
		}
		this.release = selected;
		this.progress = 0;
		this.#setPhase("available");
		return this.getSnapshot();
	}

	// ---------------------------------------------------------------
	// Download + verify
	// ---------------------------------------------------------------
	async downloadAndVerify() {
		if (this.activeDownload || BUSY_PHASES.has(this.phase)) return this.getSnapshot();
		if (!this.release) {
			return this.#fail("no_release", "Check for a Sky Auto Piano 2 release first.", false);
		}
		if (!this.release.asset.digest) {
			// Without a trusted digest the file must never be executed, so
			// there is no point downloading it through the bridge.
			return this.#fail(
				"digest_missing",
				"This release does not publish a SHA-256 digest for its installer, so the bridge cannot verify it. Download it manually from the official releases page instead.",
				false,
			);
		}

		const asset = this.release.asset;
		const finalPath = path.join(this.stagingDir, asset.name);
		const partPath = `${finalPath}.part`;
		if (path.basename(asset.name) !== asset.name || asset.name.includes("..")) {
			return this.#fail("bad_asset_name", "The release asset name is not safe to stage.", false);
		}

		try {
			fs.mkdirSync(this.stagingDir, { recursive: true });
			if (typeof fs.statfsSync === "function" && asset.size) {
				const stats = fs.statfsSync(this.stagingDir);
				const freeBytes = stats.bavail * stats.bsize;
				if (freeBytes < asset.size * 1.2) {
					return this.#fail("insufficient_disk", "Not enough free disk space to download the installer.", false);
				}
			}
		} catch (error) {
			if (error instanceof MigrationError) return this.#fail(error.code, error.message, error.retryable);
			// A failed space probe must not block an otherwise valid download.
		}

		const controller = new AbortController();
		const timeout = setTimeout(() => controller.abort(), this.downloadTimeoutMs);
		this.activeDownload = { controller, partPath };
		this.progress = 0;
		this.#setPhase("downloading");

		try {
			const response = await fetchWithRedirects(this.fetchImpl, asset.url, {
				hosts: DOWNLOAD_HOSTS,
				headers: { "User-Agent": "SkyAutoPiano-Electron-Migration" },
				signal: controller.signal,
			});
			if (!response.ok) {
				throw new MigrationError(
					response.status === 403 || response.status === 429 ? "rate_limited" : "http_error",
					`Download failed with HTTP ${response.status}.`,
				);
			}
			const writer = fs.createWriteStream(partPath);
			let received = 0;
			try {
				for await (const chunk of iterateBody(response.body)) {
					received += chunk.length;
					if (received > this.maxInstallerBytes) {
						throw new MigrationError("too_large", "The installer is larger than the safety limit.", false);
					}
					if (!writer.write(chunk)) {
						await new Promise((resolve) => writer.once("drain", resolve));
					}
					if (asset.size) {
						const progress = Math.min(100, Math.round((received / asset.size) * 100));
						if (progress !== this.progress) {
							this.progress = progress;
							this.onStateChange(this.getSnapshot());
						}
					}
				}
			} finally {
				await new Promise((resolve) => writer.end(resolve));
			}

			if (controller.signal.aborted && this.phase === "canceled") {
				throw new MigrationError("canceled", "Download canceled.");
			}
			if (asset.size && received !== asset.size) {
				throw new MigrationError("size_mismatch", `Download was truncated (${received} of ${asset.size} bytes).`);
			}

			this.#setPhase("verifying");
			const actualDigest = await sha256File(partPath);
			if (!digestsEqual(actualDigest, asset.digest)) {
				throw new MigrationError(
					"digest_mismatch",
					"The downloaded installer's SHA-256 does not match the digest published with the release. It will not be run.",
					false,
				);
			}

			fs.renameSync(partPath, finalPath);
			this.stagedPath = finalPath;
			this.setPrefs({ lastDigest: asset.digest });
			this.#setPhase("ready_to_install");
			// The Download & Install click is the user's explicit go-ahead:
			// a verified download proceeds to the launch without a second
			// click. Gate blocks are reported, never forced.
			return this.#autoInstall();
		} catch (error) {
			try { if (fs.existsSync(partPath)) fs.unlinkSync(partPath); } catch { /* best effort */ }
			if (this.phase === "canceled" || error?.code === "canceled") {
				this.#setPhase("canceled", null);
				return this.getSnapshot();
			}
			if (error?.name === "AbortError") {
				return this.#fail("timeout", "The download timed out. Please try again.");
			}
			if (error instanceof MigrationError) return this.#fail(error.code, error.message, error.retryable);
			console.error("MigrationService", "Download failed", error);
			return this.#fail("download_failed", "The download failed. Please try again.");
		} finally {
			clearTimeout(timeout);
			this.activeDownload = null;
		}
	}

	cancelDownload() {
		if (!this.activeDownload) return this.getSnapshot();
		this.#setPhase("canceled", null);
		this.activeDownload.controller.abort();
		return this.getSnapshot();
	}

	/**
	 * Automatic launch attempt right after a user-requested download has
	 * been verified. Mirrors the gates of install() without failing the
	 * phase when one blocks: the service stays in ready_to_install, the
	 * reason is exposed as installNotice for the UI, and the manual
	 * install action remains available. The staged file is re-verified
	 * inside install() before anything is executed.
	 */
	async #autoInstall() {
		if (this.updateService?.isUpdating) {
			this.installNotice =
				"A Sky Auto Piano update is already running. Finish it, then start the installation.";
			this.onStateChange(this.getSnapshot());
			return this.getSnapshot();
		}
		const unsaved = await this.hasUnsavedEditorChanges().catch(() => true);
		if (unsaved) {
			this.installNotice =
				"The sheet editor has unsaved changes. Save or discard them in the editor, then start the installation.";
			this.onStateChange(this.getSnapshot());
			return this.getSnapshot();
		}
		this.installNotice = null;
		return this.install();
	}

	// ---------------------------------------------------------------
	// Install handoff
	// ---------------------------------------------------------------
	async install() {
		if (this.launchInFlight) return this.getSnapshot();
		if (this.phase !== "ready_to_install" || !this.stagedPath) {
			return this.#fail("not_ready", "The installer is not downloaded and verified yet.", false);
		}
		if (this.updateService?.isUpdating) {
			return this.#fail("self_update_in_progress", "A Sky Auto Piano update is already running. Finish it before starting the migration.");
		}
		this.launchInFlight = true;
		try {
			this.#setPhase("preparing_shutdown");
			const unsaved = await this.hasUnsavedEditorChanges().catch(() => true);
			if (unsaved) {
				return this.#fail(
					"unsaved_changes",
					"The sheet editor has unsaved changes. Save or discard them in the editor, then start the installation again.",
				);
			}

			// Re-verify the staged installer immediately before execution:
			// a cached file is never trusted on age alone.
			const expected = this.release?.asset?.digest;
			if (!expected || !fs.existsSync(this.stagedPath)) {
				this.#discardStaged();
				return this.#fail("staged_invalid", "The staged installer is missing. Download it again.", false);
			}
			const actual = await sha256File(this.stagedPath).catch(() => null);
			if (!actual || !digestsEqual(actual, expected)) {
				this.#discardStaged();
				return this.#fail("staged_invalid", "The staged installer failed re-verification and was removed. Download it again.", false);
			}

			this.#setPhase("launching_installer");
			try {
				await this.spawnDetached(this.stagedPath, []);
			} catch (error) {
				console.error("MigrationService", "Failed to launch installer", error);
				return this.#fail("spawn_failed", "The installer could not be started. Sky Auto Piano stays open.");
			}

			// Handoff only records that the installer was launched. Whether
			// the user completed it is detected honestly on the next start
			// via detectInstalled(), never assumed here.
			this.#setPhase("handoff");
			this.requestShutdown();
			return this.getSnapshot();
		} finally {
			this.launchInFlight = false;
		}
	}

	// ---------------------------------------------------------------
	// Promotion preferences
	// ---------------------------------------------------------------
	dismiss(choice) {
		if (choice === "keep") {
			this.setPrefs({ promotionDisabled: true });
		} else if (choice === "later") {
			this.setPrefs({ remindLaterUntil: this.now() + REMIND_LATER_MS });
		}
		this.onStateChange(this.getSnapshot());
		return this.getSnapshot();
	}

	shouldPrompt() {
		const prefs = this.getPrefs();
		if (prefs.promotionDisabled) return false;
		if (prefs.remindLaterUntil && this.now() < prefs.remindLaterUntil) return false;
		return Boolean(this.installed) || this.phase === "available" || this.phase === "ready_to_install";
	}
}
