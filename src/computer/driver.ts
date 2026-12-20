import { spawn } from "node:child_process";
import { readFileSync } from "node:fs";
import { mkdtemp, rm } from "node:fs/promises";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import type { Image, InstallOptions, InstallResult } from "../core/grammar.ts";
import {
	exec as defaultExec,
	download,
	type Exec,
	Paths,
} from "../core/process.ts";
import { errorMessage, sleep } from "../core/run.ts";
import type { ComputerMode } from "./schema.ts";

/** The `@trycua/cua-driver` module, as loaded or as a consumer passed it in. */
export type DriverSdk = typeof import("@trycua/cua-driver");
/** A driver as the SDK hands one out, however it was made. */
export type DriverInstance = ReturnType<DriverSdk["CuaDriver"]["connect"]>;

/**
 * Which driver to use.
 * - `auto` (default): the Cua Driver app's service where it is installed,
 *   reachable and permitted (it draws the virtual cursor), else in-process.
 * - `in-process` / `app`: that one, or fail.
 * - `{ binaryPath }`: start that `cua-driver` as a child of this process, so
 *   it runs under the host's own permissions and still draws the cursor.
 * - `{ socketPath }`: a driver service already listening there.
 * - `{ instance }`: a driver the consumer made with the SDK.
 */
export type DriverChoice =
	| "auto"
	| "in-process"
	| "app"
	| {
			binaryPath: string;
			bundleId?: string;
			environment?: Record<string, string>;
	  }
	| { socketPath: string }
	| { instance: DriverInstance };

/** What a driver tool answered, whatever it was. */
export interface ToolOutput {
	text: string;
	/** Its structured result, or an empty object where it had none. */
	data: Record<string, unknown>;
	images: Image[];
	isError: boolean;
	/** The driver's own code for a refusal: `stale_element_token`, … */
	code?: string;
}

export interface DriverHandle {
	mode: ComputerMode;
	/** Advances whenever a session starts or revives, retiring cached tokens. */
	readonly epoch: number;
	call: (
		name: string,
		args?: Record<string, unknown>,
		signal?: AbortSignal,
	) => Promise<ToolOutput>;
	close: () => Promise<void>;
}

const APP_NAME = "CuaDriver";
/** How many numbered labels a session tries before falling back to random ones. */
const MAX_LABELS = 50;
const FALLBACK_LABELS = 3;
const INSTALLER = "https://cua.ai/driver/install.sh";
const INSTALLER_WINDOWS = "https://cua.ai/driver/install.ps1";

/**
 * Tools that neither select nor require a session. Leaving `session` off them
 * keeps status and permission probes from claiming a cursor label before the
 * host ever acts, and from tripping the daemon's ended-session gate.
 */
const SESSIONLESS_TOOLS = new Set([
	"check_permissions",
	"health_report",
	"get_guide",
]);

const SESSION_REFUSAL_CODES = new Set([
	"session_ended",
	"session_unavailable",
	"session_owned_by_other_transport",
	"session_policy_conflict",
	"session_cleanup_pending",
	"session_cleanup_partial",
]);

const isSessionRefusal = (code: string | undefined, text: string) =>
	(!!code && SESSION_REFUSAL_CODES.has(code)) ||
	/not available to this transport|live on another connection|has ended|is ending|cleanup is incomplete|could not be revived|already uses capture_scope/i.test(
		text,
	);

const isTransportError = (text: string) =>
	/daemon transport error|connection refused|no such file or directory|broken pipe|socket.*not.*listen/i.test(
		text,
	);

/**
 * Where `install.ps1` puts `cua-driver.exe`: its bin directory on the user's
 * PATH (a junction to the active release), the release junction under its
 * package home, and the older `trycua` layout. PATH itself is read
 * when this process started, so a driver installed since is only found here.
 */
const windowsPaths = (home: string) => {
	const local = process.env.LOCALAPPDATA ?? join(home, "AppData", "Local");
	const packages = process.env.CUA_DRIVER_RS_HOME ?? join(home, ".cua-driver");
	return [
		process.env.CUA_DRIVER_RS_INSTALL_DIR &&
			join(process.env.CUA_DRIVER_RS_INSTALL_DIR, "cua-driver.exe"),
		join(local, "Programs", "Cua", "cua-driver", "bin", "cua-driver.exe"),
		join(packages, "packages", "current", "cua-driver.exe"),
		join(local, "Programs", "trycua", "cua-driver-rs", "bin", "cua-driver.exe"),
	];
};

/**
 * The `cua-driver` binaries started for this process, by process id. Each
 * should end once this process does (it watches a pipe from it), but on macOS
 * 0.46.1 stops serving and then waits on its cursor overlay forever, outliving
 * the host. So they are killed outright: SIGTERM does not end them either.
 */
const children = new Set<number>();
/**
 * Owned daemon clients (`CuaDriver.connect`), whose UniFFI destructor sends
 * `session_end` synchronously so the daemon drops their cursor and frees their
 * session label as soon as this process exits.
 */
const daemonClients = new Set<DriverInstance>();

const destroy = (object: unknown) => {
	try {
		(object as { uniffiDestroy?: () => void }).uniffiDestroy?.();
	} catch {}
};

const kill = (pid: number) => {
	try {
		process.kill(pid, "SIGKILL");
	} catch {}
	children.delete(pid);
};

const cleanupProcesses = () => {
	for (const client of daemonClients) {
		daemonClients.delete(client);
		destroy(client);
	}
	for (const pid of children) kill(pid);
};

let cleanupOnExit = false;
const ensureExitCleanup = () => {
	if (cleanupOnExit) return;
	cleanupOnExit = true;
	process.once("exit", cleanupProcesses);
};

const parse = (json: string | undefined): Record<string, unknown> => {
	if (!json) return {};
	try {
		const value: unknown = JSON.parse(json);
		return value && typeof value === "object" && !Array.isArray(value)
			? (value as Record<string, unknown>)
			: {};
	} catch {
		return {};
	}
};

/** A driver's errors carry their detail in more than one place. */
const describe = (error: unknown) => {
	const inner = (error as { inner?: unknown })?.inner;
	if (inner && typeof inner === "object") {
		const message = (inner as { message?: unknown }).message;
		if (typeof message === "string" && message) return message;
		const [first] = Object.values(inner);
		if (typeof first === "string" && first) return first;
	}
	return errorMessage(error);
};

const toOutput = (
	result: Awaited<ReturnType<DriverInstance["callTool"]>>,
): ToolOutput => ({
	text: result.text,
	data: parse(result.structuredJson),
	images: result.images.map((image) => ({
		mime: image.mimeType,
		data: image.dataBase64,
	})),
	isError: result.isError,
	...(result.errorCode ? { code: result.errorCode } : {}),
});

const launchAppDaemon = async ({
	instance,
	app,
	timeout,
	signal,
}: {
	instance: DriverInstance;
	app: string;
	timeout: number;
	signal?: AbortSignal;
}) => {
	if (instance.isAvailable()) return true;
	// Through LaunchServices, so the service runs as the app and under the
	// app's own permissions rather than this process's.
	const opened = await new Promise<boolean>((resolve) => {
		const child = spawn(
			"/usr/bin/open",
			["-n", "-g", "-a", app, "--args", "serve"],
			{
				stdio: "ignore",
			},
		);
		child.on("error", () => resolve(false));
		child.on("close", (code) => resolve(code === 0));
	});
	const deadline = Date.now() + timeout;
	while (opened && Date.now() < deadline) {
		if (instance.isAvailable()) return true;
		await sleep(250, signal);
	}
	return instance.isAvailable();
};

const wrap = (
	initialInstance: DriverInstance,
	mode: ComputerMode,
	{
		session,
		owned,
		relaunch,
		rebind,
		onClose,
	}: {
		session?: string;
		owned: boolean;
		relaunch?: (
			instance: DriverInstance,
			signal?: AbortSignal,
		) => Promise<boolean>;
		rebind?: () => DriverInstance;
		onClose?: () => Promise<void>;
	},
): DriverHandle => {
	let instance = initialInstance;
	const daemonBacked = owned && mode !== "in-process";
	if (daemonBacked) {
		daemonClients.add(instance);
		ensureExitCleanup();
	}

	const replaceInstance = (next: DriverInstance) => {
		const previous = instance;
		instance = next;
		if (daemonBacked) {
			daemonClients.delete(previous);
			daemonClients.add(next);
			ensureExitCleanup();
		}
		destroy(previous);
	};

	/**
	 * A live session belongs to the connection that holds it; an ended one
	 * stays refused on ordinary calls until `start_session` revives it, or
	 * another free label (`label 2`, `label 3`, …) is claimed. If a session
	 * later ends or is revoked under this handle, `reclaim` revives it or
	 * moves to a free label transparently.
	 */
	let epoch = 0;
	let active: string | undefined;
	let unsupported = false;
	let starting: Promise<string | undefined> | undefined;
	let closed = false;

	const candidates = (preferred?: string) => {
		if (!session) return [];
		const names: string[] = [];
		if (preferred) names.push(preferred);
		for (let attempt = 1; attempt <= MAX_LABELS; attempt++) {
			const name = attempt === 1 ? session : `${session} ${attempt}`;
			if (name !== preferred) names.push(name);
		}
		for (let extra = 0; extra < FALLBACK_LABELS; extra++) {
			const suffix = Math.random().toString(36).slice(2, 6);
			const name = `${session} ${suffix}`;
			if (!names.includes(name)) names.push(name);
		}
		return names;
	};

	const tryCandidates = async (preferred?: string, signal?: AbortSignal) => {
		for (const name of candidates(preferred)) {
			signal?.throwIfAborted();
			const result = await instance.callTool(
				"start_session",
				JSON.stringify({ session: name }),
				signal ? { signal } : undefined,
			);
			if (!result.isError) {
				epoch++;
				active = name;
				return { ok: true as const, name };
			}
			if (/unknown tool/i.test(result.text)) {
				unsupported = true;
				active = session;
				return { ok: true as const, name: session };
			}
			if (isSessionRefusal(result.errorCode, result.text)) continue;
			// Refused for a reason unrelated to the label (`permissions_pending`,
			// say): leave `active` unset so the next call tries again.
			return { ok: false as const, exhausted: false };
		}
		return { ok: false as const, exhausted: true };
	};

	const acquire = async (
		preferred?: string,
		signal?: AbortSignal,
	): Promise<string | undefined> => {
		if (!session || closed) return undefined;
		if (unsupported) return session;
		if (relaunch && !instance.isAvailable()) {
			await relaunch(instance, signal);
		}
		let outcome: Awaited<ReturnType<typeof tryCandidates>>;
		try {
			outcome = await tryCandidates(preferred, signal);
		} catch (error) {
			if (signal?.aborted) throw signal.reason;
			if (
				relaunch &&
				!instance.isAvailable() &&
				isTransportError(describe(error)) &&
				(await relaunch(instance, signal))
			) {
				outcome = await tryCandidates(undefined, signal);
			} else {
				throw error;
			}
		}
		if (!outcome.ok && outcome.exhausted && rebind && !closed) {
			// Every label was refused as unavailable: this client's own
			// transport id was closed on the daemon. Mint a fresh one.
			replaceInstance(rebind());
			outcome = await tryCandidates(undefined, signal);
		}
		return outcome.ok ? outcome.name : undefined;
	};

	const ensureSession = (signal?: AbortSignal, preferred?: string) => {
		if (active !== undefined) return Promise.resolve(active);
		if (!starting) {
			const run = acquire(preferred, signal).finally(() => {
				if (starting === run) starting = undefined;
			});
			starting = run;
		}
		return starting;
	};

	const reclaim = (stale: string | undefined, signal?: AbortSignal) => {
		if (active === stale) active = undefined;
		return ensureSession(signal, stale);
	};

	return {
		mode,
		get epoch() {
			return epoch;
		},
		call: async (name, args = {}, signal) => {
			signal?.throwIfAborted();
			const usesSession =
				!!session &&
				args.session === undefined &&
				!SESSIONLESS_TOOLS.has(name) &&
				name !== "start_session" &&
				name !== "end_session";
			const invoke = (label: string | undefined) =>
				instance.callTool(
					name,
					JSON.stringify(label ? { session: label, ...args } : args),
					signal ? { signal } : undefined,
				);
			try {
				let used = usesSession ? await ensureSession(signal) : undefined;
				let result: Awaited<ReturnType<DriverInstance["callTool"]>>;
				try {
					result = await invoke(used);
				} catch (error) {
					if (signal?.aborted) throw signal.reason;
					if (
						relaunch &&
						!instance.isAvailable() &&
						isTransportError(describe(error)) &&
						(await relaunch(instance, signal))
					) {
						active = undefined;
						used = usesSession ? await ensureSession(signal) : undefined;
						result = await invoke(used);
					} else {
						throw error;
					}
				}
				if (
					usesSession &&
					result.isError &&
					isSessionRefusal(result.errorCode, result.text)
				) {
					const revived = await reclaim(used, signal);
					if (revived !== undefined) {
						result = await invoke(revived);
					}
				}
				return toOutput(result);
			} catch (error) {
				if (signal?.aborted) throw signal.reason;
				return { text: describe(error), data: {}, images: [], isError: true };
			}
		},
		close: async () => {
			closed = true;
			const claimed = active;
			active = undefined;
			starting = undefined;
			if (owned) {
				if (daemonBacked) {
					// Destroying a daemon client drops `DaemonBackend`, which
					// sends `session_end` for this connection's own transport
					// id: its cursor is removed and its label is released to
					// the next connection without touching any other owner's
					// session or leaving an explicit-end tombstone behind.
					daemonClients.delete(instance);
					await instance.shutdown().catch(() => {});
					destroy(instance);
				} else {
					if (claimed && !unsupported) {
						await instance
							.callTool("end_session", JSON.stringify({ session: claimed }))
							.catch(() => {});
					}
					await instance.shutdown().catch(() => {});
					destroy(instance);
				}
			}
			await onClose?.();
		},
	};
};

export const Driver = {
	/** The SDK, or why it cannot be loaded here (no native library for this platform, say). */
	load: async (
		sdk?: DriverSdk,
	): Promise<{ sdk?: DriverSdk; error?: string }> => {
		if (sdk) return { sdk };
		try {
			return { sdk: await import("@trycua/cua-driver") };
		} catch (error) {
			return { error: describe(error) };
		}
	},

	/**
	 * The Cua Driver app and its command line, wherever they were installed.
	 * Nothing is run to find them.
	 */
	discover: ({
		app,
		cli,
	}: {
		app?: string;
		cli?: string;
	} = {}): { app?: string; cli?: string; version?: string } => {
		const home = homedir();
		const bundle =
			app ??
			(process.platform === "darwin"
				? [
						`/Applications/${APP_NAME}.app`,
						join(home, "Applications", `${APP_NAME}.app`),
					].find(Paths.exists)
				: undefined);
		const executable =
			cli ??
			[
				process.env.CUA_DRIVER_PATH,
				Paths.which("cua-driver", Paths.common()),
				bundle && join(bundle, "Contents", "MacOS", "cua-driver"),
				...(process.platform === "win32" ? windowsPaths(home) : []),
			].find((file): file is string => !!file && Paths.isExecutable(file));

		let version: string | undefined;
		if (bundle) {
			try {
				version =
					/<key>CFBundleShortVersionString<\/key>\s*<string>([^<]+)/.exec(
						readFileSync(join(bundle, "Contents", "Info.plist"), "utf8"),
					)?.[1];
			} catch {}
		}
		return {
			...(bundle ? { app: bundle } : {}),
			...(executable ? { cli: executable } : {}),
			...(version ? { version } : {}),
		};
	},

	/** A driver inside this process, under this process's own permissions. */
	inProcess: (sdk: DriverSdk, session?: string): DriverHandle =>
		wrap(
			// `embedded` keeps the SDK from looking for the app's service itself.
			sdk.CuaDriver.create({ embedded: true, claudeCodeCompatibility: false }),
			"in-process",
			{ session, owned: true },
		),

	/**
	 * The Cua Driver app's service, started if it is installed and not yet
	 * running. Undefined where it cannot be reached.
	 */
	app: async ({
		sdk,
		app,
		session,
		launch = true,
		timeout = 15_000,
		signal,
	}: {
		sdk: DriverSdk;
		app?: string;
		session?: string;
		launch?: boolean;
		timeout?: number;
		signal?: AbortSignal;
	}): Promise<DriverHandle | undefined> => {
		const instance = sdk.CuaDriver.connect(undefined);
		const canLaunch = launch && !!app && process.platform === "darwin";
		const relaunch = canLaunch
			? (target: DriverInstance, sig?: AbortSignal) =>
					launchAppDaemon({ instance: target, app, timeout, signal: sig })
			: undefined;
		if (
			instance.isAvailable() ||
			(relaunch && (await relaunch(instance, signal)))
		) {
			return wrap(instance, "app", {
				session,
				owned: true,
				relaunch,
				rebind: () => sdk.CuaDriver.connect(undefined),
			});
		}
		destroy(instance);
		return undefined;
	},

	/**
	 * A `cua-driver` binary run as this process's child: the host's own
	 * permissions apply to it, and it can still draw the virtual cursor.
	 */
	embedded: async ({
		sdk,
		binaryPath,
		bundleId = "",
		environment = {},
		session,
	}: {
		sdk: DriverSdk;
		binaryPath: string;
		bundleId?: string;
		environment?: Record<string, string>;
		session?: string;
	}): Promise<DriverHandle> => {
		// The SDK's checks are Unix-shaped on Windows: a path is only absolute
		// with forward slashes (`C:/…`), and a host needs some id, where a
		// Windows process has no bundle to name.
		const windows = process.platform === "win32";
		const options = () =>
			sdk.EmbeddedDriverHostOptions.create({
				binaryPath: windows ? binaryPath.replaceAll("\\", "/") : binaryPath,
				hostBundleId: windows && !bundleId.trim() ? "computah-tools" : bundleId,
				approveCapabilityManifest: false,
				approveSessionPolicy: false,
				dangerouslyBypassApprovals: false,
				environment: Object.entries(environment).map(([name, value]) => ({
					name,
					value,
				})),
				inheritStderr: false,
				noOverlay: false,
				captureStderr: true,
			});
		let host: ReturnType<typeof sdk.EmbeddedCuaDriverHost.withOptions>;
		try {
			// Options it refuses throw here, before there is a host to ask why.
			host = sdk.EmbeddedCuaDriverHost.withOptions(options());
		} catch (error) {
			throw new Error(
				`The driver at ${binaryPath} could not be started: ${describe(error)}`,
			);
		}
		try {
			const connection = await host.start();
			children.add(connection.pid);
			ensureExitCleanup();
			return wrap(sdk.CuaDriver.connect(connection.socketPath), "embedded", {
				session,
				owned: true,
				rebind: () => sdk.CuaDriver.connect(connection.socketPath),
				onClose: async () => {
					await host.stop().catch(() => {});
					destroy(host);
					kill(connection.pid);
				},
			});
		} catch (error) {
			const detail = host.lastDiagnostics()?.stderrTail.trim();
			const pid = host.connection()?.pid;
			await host.stop().catch(() => {});
			if (pid) kill(pid);
			destroy(host);
			throw new Error(
				`The driver at ${binaryPath} could not be started: ${describe(error)}${detail ? `\n${detail.slice(-1_000)}` : ""}`,
			);
		}
	},

	/**
	 * Ends every `cua-driver` started by {@link Driver.embedded} and releases
	 * every owned daemon session at once, synchronously, for a host about to
	 * exit some way Node's `exit` event does not see (a native quit, say).
	 * Plain exits already do this.
	 */
	killEmbedded: () => cleanupProcesses(),

	/** A driver made elsewhere: left running when this one is closed. */
	external: (
		sdk: DriverSdk,
		choice: { socketPath: string } | { instance: DriverInstance },
		session?: string,
	): DriverHandle =>
		"instance" in choice
			? wrap(choice.instance, "external", { session, owned: false })
			: wrap(sdk.CuaDriver.connect(choice.socketPath), "external", {
					session,
					owned: true,
					rebind: () => sdk.CuaDriver.connect(choice.socketPath),
				}),

	/**
	 * The host's own grants, read without asking for any. Only macOS gates
	 * these behind permissions; elsewhere there is nothing to grant.
	 */
	hostPermissions: (sdk: DriverSdk) => {
		if (process.platform !== "darwin") {
			return { accessibility: true, screenRecording: true };
		}
		return sdk.currentMacOsPermissionStatus();
	},

	/**
	 * Raises macOS's prompts for whichever of the host's grants are missing.
	 * They name the app this process belongs to (a terminal, for a CLI), and
	 * a grant made while the process runs only counts once it is restarted.
	 */
	requestHostPermissions: (
		sdk: DriverSdk,
		{ settings = false }: { settings?: boolean } = {},
	) => {
		if (process.platform !== "darwin") {
			return { accessibility: true, screenRecording: true };
		}
		const status = sdk.requestMacOsPermissions();
		// Some macOS releases will not raise the Screen Recording prompt, and
		// none raise it twice: the settings pane is the way in then.
		if (settings && !status.screenRecording) {
			try {
				sdk.openMacOsScreenRecordingSettings();
			} catch {}
		}
		return status;
	},

	/** A driver's own view of its grants: the app's, for the app's service. */
	permissions: async (handle: DriverHandle, signal?: AbortSignal) =>
		(await Driver.checkPermissions(handle, signal)).grants,

	/**
	 * {@link Driver.permissions}, with why it could not tell where it could
	 * not: an app too old (or too new) for this SDK refuses every call, and
	 * that is not the same as lacking a grant.
	 */
	checkPermissions: async (
		handle: DriverHandle,
		signal?: AbortSignal,
	): Promise<{
		grants?: { accessibility: boolean; screenRecording: boolean };
		error?: string;
		incompatible?: boolean;
	}> => {
		const { data, isError, text } = await handle.call(
			"check_permissions",
			{ prompt: false },
			signal,
		);
		if (isError) {
			return {
				error: text,
				...(/incompatible daemon|contract version/i.test(text)
					? { incompatible: true }
					: {}),
			};
		}
		return {
			grants: {
				accessibility: data.accessibility === true,
				screenRecording: data.screen_recording === true,
			},
		};
	},

	/**
	 * Has the Cua Driver app ask for its own grants: through its service
	 * where that agrees to, else by running its `permissions grant`, which
	 * opens its guide and waits there for the user.
	 */
	requestAppPermissions: async ({
		handle,
		cli,
	}: {
		handle?: DriverHandle;
		cli?: string;
	}): Promise<boolean> => {
		if (handle) {
			const { isError } = await handle.call("check_permissions", {
				prompt: true,
			});
			if (!isError) return true;
		}
		if (!cli) return false;
		return await new Promise<boolean>((resolve) => {
			const child = spawn(cli, ["permissions", "grant"], {
				stdio: "ignore",
				detached: true,
			});
			child.on("error", () => resolve(false));
			child.on("spawn", () => {
				child.unref();
				resolve(true);
			});
		});
	},

	/**
	 * Installs the Cua Driver app with its publisher's installer, pinned to
	 * the version this SDK speaks to. The installer is asked for nothing but
	 * the app: no agent configuration, no shell profile edits, no self-test.
	 */
	install: async ({
		version,
		exec = defaultExec,
		signal,
		onProgress,
	}: InstallOptions & {
		/** A release such as `0.46.1`, or `latest`. */
		version?: string;
		exec?: Exec;
	} = {}): Promise<InstallResult> => {
		const windows = process.platform === "win32";
		const dir = await mkdtemp(join(tmpdir(), "computah-driver-"));
		const script = join(dir, windows ? "install.ps1" : "install.sh");
		const command = windows
			? `irm ${INSTALLER_WINDOWS} | iex`
			: `/bin/bash -c "$(curl -fsSL ${INSTALLER})"`;
		try {
			await download({
				url: windows ? INSTALLER_WINDOWS : INSTALLER,
				file: script,
				signal,
				onProgress,
			});
			onProgress?.({ phase: "install", message: "Installing Cua Driver" });
			const result = await exec({
				program: windows ? "powershell.exe" : "/bin/bash",
				args: windows
					? ["-NoProfile", "-ExecutionPolicy", "Bypass", "-File", script]
					: [script, "--no-connect", "--no-test", "--no-modify-path"],
				env: {
					CUA_DRIVER_NO_CONNECT: "1",
					CUA_DRIVER_NO_TEST: "1",
					CUA_DRIVER_NO_MODIFY_PATH: "1",
					...(version && version !== "latest"
						? { CUA_DRIVER_RS_VERSION: version }
						: {}),
				},
				signal,
				onOutput: (chunk) =>
					onProgress?.({ phase: "install", message: chunk.trimEnd() }),
			});
			const output = `${result.stdout}${result.stderr}`.trim().slice(-4_000);
			const found = Driver.discover();
			const ok = result.code === 0 && !!(found.app ?? found.cli);
			return {
				ok,
				installed: ok
					? [`cua-driver${found.version ? `@${found.version}` : ""}`]
					: [],
				...(ok
					? {}
					: { error: "The Cua Driver installer did not finish.", command }),
				output,
			};
		} catch (error) {
			return { ok: false, installed: [], error: errorMessage(error), command };
		} finally {
			await rm(dir, { recursive: true, force: true }).catch(() => {});
		}
	},
} as const;
