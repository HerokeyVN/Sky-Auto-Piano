import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import crypto from "node:crypto";
import {
	MigrationService,
	selectInstallerRelease,
	parseVersion,
	compareVersions,
	parseAssetDigest,
	CPP_INNO_APP_ID,
} from "../src/main/services/migrationService.js";

const sha256 = (buffer) => crypto.createHash("sha256").update(buffer).digest("hex");
const INSTALLER_BYTES = Buffer.from("fake-sky-auto-piano-2-installer-bytes");
const INSTALLER_DIGEST = sha256(INSTALLER_BYTES);

function makeConfig() {
	return {
		value: { migration: {} },
		updateMigration(patch) {
			this.value.migration = { ...this.value.migration, ...patch };
		},
		save() {},
	};
}

function releasePayload({
	version = "2.0.1",
	digest = `sha256:${INSTALLER_DIGEST}`,
	assetName = `SkyAutoPiano-${version}-setup.exe`,
	size = INSTALLER_BYTES.length,
	prerelease = false,
	draft = false,
} = {}) {
	const asset = {
		name: assetName,
		browser_download_url: `https://github.com/NullVoid780/SkyAutoPianoCpp/releases/download/v${version}/${assetName}`,
		size,
	};
	if (digest !== null) asset.digest = digest;
	return { tag_name: `v${version}`, draft, prerelease, assets: [asset] };
}

function jsonResponse(payload, status = 200) {
	return {
		status,
		ok: status >= 200 && status < 300,
		headers: { get: () => null },
		json: async () => payload,
	};
}

function streamResponse(chunks, { status = 200, headers = {} } = {}) {
	return {
		status,
		ok: status >= 200 && status < 300,
		headers: { get: (name) => headers[name.toLowerCase()] ?? null },
		body: (async function* () {
			for (const chunk of chunks) yield chunk;
		})(),
	};
}

function makeService(overrides = {}) {
	const stagingDir = fs.mkdtempSync(path.join(os.tmpdir(), "migration-test-"));
	const calls = { spawned: [], shutdowns: 0, requestedUrls: [] };
	const config = makeConfig();
	const service = new MigrationService({
		configService: config,
		updateService: { isUpdating: false },
		stagingDir,
		registryReader: async () => null,
		spawnDetached: async (exePath, args) => {
			calls.spawned.push({ exePath, args });
		},
		requestShutdown: () => {
			calls.shutdowns += 1;
		},
		...overrides,
	});
	return { service, stagingDir, calls, config };
}

function fetchReturning(releases, assetHandler) {
	return async (url) => {
		if (url.includes("api.github.com")) return jsonResponse(releases);
		return assetHandler(url);
	};
}

async function makeReadyService(overrides = {}) {
	const updateService = overrides.updateService ?? { isUpdating: false };
	const context = makeService({
		fetchImpl: fetchReturning([releasePayload()], () => streamResponse([INSTALLER_BYTES])),
		...overrides,
		updateService,
	});
	// Park the post-download auto-install at the self-update gate while the
	// fixture stages the installer; each test then drives install() itself.
	const wasUpdating = updateService.isUpdating;
	updateService.isUpdating = true;
	await context.service.checkForRelease();
	await context.service.downloadAndVerify();
	updateService.isUpdating = wasUpdating;
	expect(context.service.getSnapshot().phase).toBe("ready_to_install");
	return { ...context, updateService };
}

describe("version helpers", () => {
	it("parses and compares versions numerically, not as strings", () => {
		expect(parseVersion("v2.10.0")).toEqual([2, 10, 0]);
		expect(parseVersion("2.0.1")).toEqual([2, 0, 1]);
		expect(parseVersion("not-a-version")).toBeNull();
		expect(compareVersions([2, 10, 0], [2, 9, 9])).toBeGreaterThan(0);
		expect(compareVersions([2, 0, 1], [2, 0, 1])).toBe(0);
	});

	it("parses only well-formed sha256 digests", () => {
		expect(parseAssetDigest({ digest: `sha256:${INSTALLER_DIGEST}` })).toBe(INSTALLER_DIGEST);
		expect(parseAssetDigest({ digest: "sha256:xyz" })).toBeNull();
		expect(parseAssetDigest({})).toBeNull();
		expect(parseAssetDigest(null)).toBeNull();
	});
});

describe("selectInstallerRelease", () => {
	it("excludes drafts and prereleases", () => {
		const selected = selectInstallerRelease([
			releasePayload({ version: "2.1.0", prerelease: true }),
			releasePayload({ version: "2.2.0", draft: true }),
			releasePayload({ version: "2.0.1" }),
		]);
		expect(selected.version).toBe("2.0.1");
	});

	it("picks the newest version with numeric comparison", () => {
		const selected = selectInstallerRelease([
			releasePayload({ version: "2.9.0" }),
			releasePayload({ version: "2.10.0" }),
		]);
		expect(selected.version).toBe("2.10.0");
		expect(selected.asset.name).toBe("SkyAutoPiano-2.10.0-setup.exe");
	});

	it("rejects releases without the exact x64 setup asset", () => {
		expect(selectInstallerRelease([releasePayload({ assetName: "SkyAutoPiano-2.0.1.zip" })])).toBeNull();
		expect(selectInstallerRelease([releasePayload({ assetName: "SkyAutoPiano-2.0.1-setup-arm64.exe" })])).toBeNull();
		expect(selectInstallerRelease([])).toBeNull();
	});
});

describe("checkForRelease", () => {
	it("reports a verified-digest release as available", async () => {
		const { service } = makeService({
			fetchImpl: fetchReturning([releasePayload()], () => streamResponse([INSTALLER_BYTES])),
		});
		const snapshot = await service.checkForRelease();
		expect(snapshot.phase).toBe("available");
		expect(snapshot.release.version).toBe("2.0.1");
		expect(snapshot.release.digestMissing).toBe(false);
	});

	it("maps 403/429 to a retryable rate-limit failure", async () => {
		for (const status of [403, 429]) {
			const { service } = makeService({
				fetchImpl: async () => jsonResponse({}, status),
			});
			const snapshot = await service.checkForRelease();
			expect(snapshot.phase).toBe("failed");
			expect(snapshot.error.code).toBe("rate_limited");
			expect(snapshot.error.retryable).toBe(true);
		}
	});

	it("maps network errors to an offline failure", async () => {
		const { service } = makeService({
			fetchImpl: async () => {
				throw new TypeError("fetch failed");
			},
		});
		const snapshot = await service.checkForRelease();
		expect(snapshot.error.code).toBe("offline");
	});

	it("fails safely when no compatible release exists", async () => {
		const { service } = makeService({
			fetchImpl: fetchReturning([releasePayload({ assetName: "other.zip" })], () => streamResponse([])),
		});
		const snapshot = await service.checkForRelease();
		expect(snapshot.phase).toBe("failed");
		expect(snapshot.error.code).toBe("no_compatible_release");
	});
});

describe("downloadAndVerify", () => {
	it("stages a verified download and launches nothing while a gate blocks the automatic install", async () => {
		const { service, stagingDir, calls } = await makeReadyService();
		const staged = path.join(stagingDir, "SkyAutoPiano-2.0.1-setup.exe");
		expect(fs.existsSync(staged)).toBe(true);
		expect(fs.readFileSync(staged).equals(INSTALLER_BYTES)).toBe(true);
		expect(service.getSnapshot().installNotice).toBeTruthy();
		expect(calls.spawned).toHaveLength(0);
		expect(calls.shutdowns).toBe(0);
	});

	it("refuses to download when the release publishes no digest", async () => {
		const requested = [];
		const { service } = makeService({
			fetchImpl: async (url) => {
				requested.push(url);
				if (url.includes("api.github.com")) return jsonResponse([releasePayload({ digest: null })]);
				return streamResponse([INSTALLER_BYTES]);
			},
		});
		const check = await service.checkForRelease();
		expect(check.release.digestMissing).toBe(true);
		const snapshot = await service.downloadAndVerify();
		expect(snapshot.phase).toBe("failed");
		expect(snapshot.error.code).toBe("digest_missing");
		expect(requested.filter((url) => !url.includes("api.github.com"))).toHaveLength(0);
	});

	it("rejects a digest mismatch and removes the file", async () => {
		const wrongDigest = sha256(Buffer.from("different bytes"));
		const { service, stagingDir, calls } = makeService({
			fetchImpl: fetchReturning(
				[releasePayload({ digest: `sha256:${wrongDigest}` })],
				() => streamResponse([INSTALLER_BYTES]),
			),
		});
		await service.checkForRelease();
		const snapshot = await service.downloadAndVerify();
		expect(snapshot.phase).toBe("failed");
		expect(snapshot.error.code).toBe("digest_mismatch");
		expect(fs.existsSync(path.join(stagingDir, "SkyAutoPiano-2.0.1-setup.exe"))).toBe(false);
		expect(fs.readdirSync(stagingDir).filter((name) => name.endsWith(".part"))).toHaveLength(0);
		expect(calls.spawned).toHaveLength(0);
		expect(calls.shutdowns).toBe(0);
	});

	it("rejects a truncated download", async () => {
		const { service } = makeService({
			fetchImpl: fetchReturning(
				[releasePayload({ size: INSTALLER_BYTES.length + 10 })],
				() => streamResponse([INSTALLER_BYTES]),
			),
		});
		await service.checkForRelease();
		const snapshot = await service.downloadAndVerify();
		expect(snapshot.error.code).toBe("size_mismatch");
	});

	it("blocks redirects to hosts outside the allow-list", async () => {
		const { service } = makeService({
			fetchImpl: fetchReturning([releasePayload()], () =>
				streamResponse([], { status: 302, headers: { location: "https://evil.example/payload.exe" } }),
			),
		});
		await service.checkForRelease();
		const snapshot = await service.downloadAndVerify();
		expect(snapshot.phase).toBe("failed");
		expect(snapshot.error.code).toBe("blocked_host");
	});

	it("cancel removes the partial file and nothing is launched", async () => {
		const control = { release: false };
		const body = (async function* () {
			yield INSTALLER_BYTES.subarray(0, 4);
			while (!control.release) await new Promise((resolve) => setTimeout(resolve, 5));
			const abort = new Error("aborted");
			abort.name = "AbortError";
			throw abort;
		})();
		const { service, stagingDir, calls } = makeService({
			fetchImpl: fetchReturning([releasePayload()], () => ({
				status: 200,
				ok: true,
				headers: { get: () => null },
				body,
			})),
		});
		await service.checkForRelease();
		const pending = service.downloadAndVerify();
		await new Promise((resolve) => setTimeout(resolve, 30));
		service.cancelDownload();
		control.release = true;
		const snapshot = await pending;
		expect(snapshot.phase).toBe("canceled");
		expect(fs.readdirSync(stagingDir).filter((name) => name.endsWith(".part"))).toHaveLength(0);
		expect(calls.spawned).toHaveLength(0);
	});
});

describe("installed C++ detection", () => {
	function tempExe() {
		const dir = fs.mkdtempSync(path.join(os.tmpdir(), "cpp-install-"));
		const exePath = path.join(dir, "SkyAutoPiano.exe");
		fs.writeFileSync(exePath, "exe");
		return exePath;
	}

	it("accepts a validated registry executable and opens it on request", async () => {
		const exePath = tempExe();
		const { service, calls } = makeService({
			registryReader: async (appId) => {
				expect(appId).toBe(CPP_INNO_APP_ID);
				return { exePath, displayVersion: "2.0.1" };
			},
		});
		const installed = await service.detectInstalled();
		expect(installed.exePath).toBe(exePath);
		const result = await service.openInstalled();
		expect(result.ok).toBe(true);
		expect(calls.spawned).toEqual([{ exePath, args: [] }]);
	});

	it("ignores stale registry entries whose executable is gone", async () => {
		const { service } = makeService({
			registryReader: async () => ({ exePath: "C:\\nonexistent\\SkyAutoPiano.exe" }),
		});
		expect(await service.detectInstalled()).toBeNull();
	});

	it("ignores registry entries that do not point at SkyAutoPiano.exe", async () => {
		const dir = fs.mkdtempSync(path.join(os.tmpdir(), "cpp-install-"));
		const other = path.join(dir, "SomethingElse.exe");
		fs.writeFileSync(other, "exe");
		const { service } = makeService({ registryReader: async () => ({ exePath: other }) });
		expect(await service.detectInstalled()).toBeNull();
	});
});

describe("install handoff", () => {
	it("blocks while the v1 self-update is running", async () => {
		const updateService = { isUpdating: true };
		const { service, calls } = await makeReadyService({ updateService });
		const snapshot = await service.install();
		expect(snapshot.error.code).toBe("self_update_in_progress");
		expect(calls.spawned).toHaveLength(0);
		expect(calls.shutdowns).toBe(0);
	});

	it("never closes over unsaved editor changes", async () => {
		const { service, calls } = await makeReadyService({
			hasUnsavedEditorChanges: async () => true,
		});
		const snapshot = await service.install();
		expect(snapshot.error.code).toBe("unsaved_changes");
		expect(calls.spawned).toHaveLength(0);
		expect(calls.shutdowns).toBe(0);
	});

	it("keeps Electron open when the installer fails to start", async () => {
		const { service, calls } = await makeReadyService({
			spawnDetached: async () => {
				throw new Error("spawn failed");
			},
		});
		const snapshot = await service.install();
		expect(snapshot.error.code).toBe("spawn_failed");
		expect(calls.shutdowns).toBe(0);
	});

	it("hands off exactly once on success and does not claim installation success", async () => {
		const { service, calls, config } = await makeReadyService();
		const [first, second] = await Promise.all([service.install(), service.install()]);
		expect(calls.spawned).toHaveLength(1);
		expect(calls.shutdowns).toBe(1);
		const phases = [first.phase, second.phase];
		expect(phases).toContain("handoff");
		expect(config.value.migration.lastPhase).not.toBe("installed");
	});

	it("re-verifies the staged installer immediately before launching", async () => {
		const { service, stagingDir, calls } = await makeReadyService();
		fs.writeFileSync(path.join(stagingDir, "SkyAutoPiano-2.0.1-setup.exe"), "tampered");
		const snapshot = await service.install();
		expect(snapshot.error.code).toBe("staged_invalid");
		expect(calls.spawned).toHaveLength(0);
		expect(calls.shutdowns).toBe(0);
	});
});

describe("auto-install after a verified download", () => {
	it("launches the verified installer automatically, without a second action", async () => {
		const { service, stagingDir, calls } = makeService({
			fetchImpl: fetchReturning([releasePayload()], () => streamResponse([INSTALLER_BYTES])),
		});
		await service.checkForRelease();
		const snapshot = await service.downloadAndVerify();
		expect(snapshot.phase).toBe("handoff");
		expect(calls.spawned).toEqual([
			{ exePath: path.join(stagingDir, "SkyAutoPiano-2.0.1-setup.exe"), args: [] },
		]);
		expect(calls.shutdowns).toBe(1);
	});

	it("stays ready with the reason shown when the editor has unsaved changes, and the manual install still works", async () => {
		let unsaved = true;
		const { service, calls } = makeService({
			fetchImpl: fetchReturning([releasePayload()], () => streamResponse([INSTALLER_BYTES])),
			hasUnsavedEditorChanges: async () => unsaved,
		});
		await service.checkForRelease();
		const blocked = await service.downloadAndVerify();
		expect(blocked.phase).toBe("ready_to_install");
		expect(blocked.installNotice).toMatch(/unsaved changes/i);
		expect(calls.spawned).toHaveLength(0);
		expect(calls.shutdowns).toBe(0);
		unsaved = false;
		const launched = await service.install();
		expect(launched.phase).toBe("handoff");
		expect(calls.spawned).toHaveLength(1);
		expect(calls.shutdowns).toBe(1);
	});

	it("stays ready with the reason shown while the v1 self-update runs, and the manual install still works", async () => {
		const updateService = { isUpdating: true };
		const { service, calls } = makeService({
			fetchImpl: fetchReturning([releasePayload()], () => streamResponse([INSTALLER_BYTES])),
			updateService,
		});
		await service.checkForRelease();
		const blocked = await service.downloadAndVerify();
		expect(blocked.phase).toBe("ready_to_install");
		expect(blocked.installNotice).toMatch(/update is already running/i);
		expect(calls.spawned).toHaveLength(0);
		expect(calls.shutdowns).toBe(0);
		updateService.isUpdating = false;
		const launched = await service.install();
		expect(launched.phase).toBe("handoff");
		expect(calls.spawned).toHaveLength(1);
	});
});

describe("startup recovery and prompt preferences", () => {
	it("drops a tampered cached installer on initialize", async () => {
		const context = await makeReadyService();
		fs.writeFileSync(path.join(context.stagingDir, "SkyAutoPiano-2.0.1-setup.exe"), "tampered");
		const revived = new MigrationService({
			configService: context.config,
			updateService: { isUpdating: false },
			stagingDir: context.stagingDir,
			registryReader: async () => null,
			spawnDetached: async () => {},
		});
		const snapshot = await revived.initialize();
		expect(snapshot.phase).toBe("idle");
		expect(fs.existsSync(path.join(context.stagingDir, "SkyAutoPiano-2.0.1-setup.exe"))).toBe(false);
	});

	it("restores an intact cached installer as ready after re-verification", async () => {
		const context = await makeReadyService();
		const revived = new MigrationService({
			configService: context.config,
			updateService: { isUpdating: false },
			stagingDir: context.stagingDir,
			registryReader: async () => null,
			spawnDetached: async () => {},
		});
		const snapshot = await revived.initialize();
		expect(snapshot.phase).toBe("ready_to_install");
	});

	it("respects Keep Using This Version and Remind Me Later", async () => {
		let now = 1_000_000;
		const { service } = makeService({
			now: () => now,
			fetchImpl: fetchReturning([releasePayload()], () => streamResponse([INSTALLER_BYTES])),
		});
		await service.checkForRelease();
		expect(service.shouldPrompt()).toBe(true);
		service.dismiss("later");
		expect(service.shouldPrompt()).toBe(false);
		now += 8 * 24 * 60 * 60 * 1000;
		expect(service.shouldPrompt()).toBe(true);
		service.dismiss("keep");
		expect(service.shouldPrompt()).toBe(false);
	});
});
