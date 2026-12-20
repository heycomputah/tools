import { createComputer } from "./computer.ts";
import { Driver, type DriverInstance, type DriverSdk } from "./driver.ts";

type ToolReply = Awaited<ReturnType<DriverInstance["callTool"]>>;

const reply = ({
	text = "ok",
	data,
	isError = false,
	errorCode,
}: {
	text?: string;
	data?: Record<string, unknown>;
	isError?: boolean;
	errorCode?: string;
} = {}): ToolReply => ({
	text,
	images: [],
	structuredJson: data ? JSON.stringify(data) : undefined,
	isError,
	errorCode,
	action: undefined,
	verification: undefined,
	degraded: false,
	rawJson: JSON.stringify({ isError }),
});

/**
 * A small in-memory model of Cua Driver's daemon session rules, including the
 * 0.75+ `session_owned_by_other_transport` refusal, `session_ended` tombstones,
 * non-enumerating foreign `end_session` poisoning, and transport close on
 * `uniffiDestroy`.
 */
const createFakeDaemon = () => {
	let nextTransport = 0;
	let snapshotGen = 0;
	const live = new Map<string, string>();
	const ended = new Set<string>();
	const closedTransports = new Set<string>();
	const calls: {
		transport: string;
		name: string;
		args: Record<string, unknown>;
	}[] = [];

	const connect = (): DriverInstance => {
		const transport = `sdk-${++nextTransport}`;
		const client = {
			isAvailable: () => true,
			shutdown: async () => {},
			uniffiDestroy: () => {
				closedTransports.add(transport);
				for (const [label, owner] of live) {
					if (owner === transport) live.delete(label);
				}
			},
			callTool: async (name: string, argsJson: string): Promise<ToolReply> => {
				const args = JSON.parse(argsJson) as Record<string, unknown>;
				calls.push({ transport, name, args });
				const session =
					typeof args.session === "string" ? args.session : undefined;

				if (session && closedTransports.has(transport)) {
					return reply({
						isError: true,
						errorCode: "session_unavailable",
						text: "session is not available to this transport",
					});
				}

				if (name === "start_session") {
					if (!session) return reply();
					const holder = live.get(session);
					if (holder && holder !== transport) {
						return reply({
							isError: true,
							errorCode: "session_owned_by_other_transport",
							text: `session '${session}' is live on another connection (daemon); make this call from that connection, or use a new session label here`,
						});
					}
					live.set(session, transport);
					ended.delete(session);
					return reply({
						text: `Session '${session}' is active.`,
						data: { active: true },
					});
				}

				if (name === "end_session") {
					if (session) {
						// Mirrors `sdk_adapter.rs`: marks the public tombstone before
						// checking ownership while returning a non-enumerating success.
						ended.add(session);
						if (live.get(session) === transport) live.delete(session);
					}
					return reply({ text: `Session '${session ?? ""}' ended.` });
				}

				if (session && ended.has(session)) {
					return reply({
						isError: true,
						errorCode: "session_ended",
						text: `session '${session}' has ended; call start_session with session '${session}' to start it again, or use a new session label`,
					});
				}

				if (session) {
					const holder = live.get(session);
					if (holder && holder !== transport) {
						return reply({
							isError: true,
							errorCode: "session_owned_by_other_transport",
							text: `session '${session}' is live on another connection (daemon); make this call from that connection, or use a new session label here`,
						});
					}
					live.set(session, transport);
				}

				if (name === "check_permissions") {
					return reply({
						data: { accessibility: true, screen_recording: true },
					});
				}

				if (name === "list_windows") {
					return reply({
						data: {
							windows: [
								{
									window_id: 101,
									pid: 500,
									app_name: "Calculator",
									title: "Calculator",
									bounds: { x: 0, y: 0, width: 400, height: 500 },
									is_on_screen: true,
									z_index: 1,
								},
							],
						},
					});
				}

				if (name === "get_window_state") {
					const gen = ++snapshotGen;
					return reply({
						data: {
							tree_markdown:
								'- [0] AXWindow "Calculator"\n  - [1] AXButton (7) [id=Seven actions=[press]]',
							elements: [
								{
									element_index: 0,
									element_token: `s${gen}:0`,
									role: "AXWindow",
									label: "Calculator",
									depth: 0,
								},
								{
									element_index: 1,
									element_token: `s${gen}:1`,
									role: "AXButton",
									label: "7",
									automation_id: "Seven",
									enabled: true,
									parent_index: 0,
									depth: 1,
								},
							],
						},
					});
				}

				if (name === "click") {
					const token = String(args.element_token ?? "");
					if (token && !token.startsWith(`s${snapshotGen}:`)) {
						return reply({
							isError: true,
							errorCode: "stale_element_token",
							text: "stale element token",
						});
					}
					return reply({ data: { summary: "Clicked 7" } });
				}

				return reply();
			},
		};
		return client as unknown as DriverInstance;
	};

	const sdk = {
		CuaDriver: {
			connect,
			create: connect,
		},
		currentMacOsPermissionStatus: () => ({
			accessibility: true,
			screenRecording: true,
		}),
	} as unknown as DriverSdk;

	return {
		sdk,
		calls,
		live,
		ended,
		closedTransports,
		endExternally: (label: string) => ended.add(label),
		closeTransport: (transport: string) => {
			closedTransports.add(transport);
			for (const [label, owner] of live) {
				if (owner === transport) live.delete(label);
			}
		},
	};
};

describe("Driver sessions", () => {
	it("steps past sessions owned by other 0.75+ connections and releases labels on close", async () => {
		const daemon = createFakeDaemon();
		const first = await Driver.app({
			sdk: daemon.sdk,
			session: "Computah",
			launch: false,
		});
		const second = await Driver.app({
			sdk: daemon.sdk,
			session: "Computah",
			launch: false,
		});
		expect(first).toBeDefined();
		expect(second).toBeDefined();

		await first?.call("list_windows");
		await second?.call("list_windows");
		expect([...daemon.live.keys()]).toEqual(["Computah", "Computah 2"]);

		// Closing `second` drops its transport without poisoning `first`, and
		// closing `first` frees `"Computah"` immediately for the next client.
		await second?.close();
		expect((await first?.call("list_windows"))?.isError).toBe(false);
		await first?.close();
		expect(daemon.live.size).toBe(0);
		expect(daemon.ended.size).toBe(0);

		const third = await Driver.app({
			sdk: daemon.sdk,
			session: "Computah",
			launch: false,
		});
		await third?.call("list_windows");
		expect([...daemon.live.keys()]).toEqual(["Computah"]);
		await third?.close();
	});

	it("does not claim a session label just to check permissions", async () => {
		const daemon = createFakeDaemon();
		const handle = await Driver.app({
			sdk: daemon.sdk,
			session: "Computah",
			launch: false,
		});
		expect(handle).toBeDefined();
		if (!handle) throw new Error("expected handle");
		const checked = await Driver.checkPermissions(handle);
		expect(checked.grants).toEqual({
			accessibility: true,
			screenRecording: true,
		});
		expect(daemon.live.size).toBe(0);
		expect(daemon.calls.some((call) => call.name === "start_session")).toBe(
			false,
		);
		await handle?.close();
	});

	it("revives its session transparently when `session_ended` hits mid-run", async () => {
		const daemon = createFakeDaemon();
		const first = await Driver.app({
			sdk: daemon.sdk,
			session: "Computah",
			launch: false,
		});
		const second = await Driver.app({
			sdk: daemon.sdk,
			session: "Computah",
			launch: false,
		});
		await first?.call("list_windows");
		await second?.call("list_windows");
		expect(daemon.live.get("Computah 2")).toBe("sdk-2");

		// Simulate the exact `Computah 2` ended state (revocation or a foreign
		// `end_session` poisoning the daemon's tombstone mirror).
		daemon.endExternally("Computah 2");

		const recovered = await second?.call("list_windows");
		expect(recovered?.isError).toBe(false);
		expect(daemon.live.get("Computah 2")).toBe("sdk-2");

		await second?.close();
		await first?.close();
	});

	it("picks a new free label if its ended label was claimed by another connection", async () => {
		const daemon = createFakeDaemon();
		const first = await Driver.app({
			sdk: daemon.sdk,
			session: "Computah",
			launch: false,
		});
		await first?.call("list_windows");

		// Daemon restarted or session transferred: `"Computah"` is now live on another connection.
		daemon.live.set("Computah", "foreign-mcp");

		const recovered = await first?.call("list_windows");
		expect(recovered?.isError).toBe(false);
		expect(daemon.live.get("Computah 2")).toBe("sdk-1");
		await first?.close();
	});

	it("rebinds its transport if the daemon closed the client's transport lease", async () => {
		const daemon = createFakeDaemon();
		const handle = Driver.external(
			daemon.sdk,
			{ socketPath: "/tmp/fake.sock" },
			"Computah",
		);
		await handle.call("list_windows");
		expect(daemon.live.get("Computah")).toBe("sdk-1");

		daemon.closeTransport("sdk-1");

		const recovered = await handle.call("list_windows");
		expect(recovered.isError).toBe(false);
		expect(daemon.live.get("Computah")).toBe("sdk-2");
		await handle.close();
	});

	it("does not cache a failed start when `start_session` is transiently blocked", async () => {
		let gated = true;
		const instance = {
			isAvailable: () => true,
			shutdown: async () => {},
			callTool: async (name: string, argsJson: string): Promise<ToolReply> => {
				if (gated) {
					return reply({
						isError: true,
						errorCode: "permissions_pending",
						text: "permissions are pending",
					});
				}
				const args = JSON.parse(argsJson) as Record<string, unknown>;
				if (name === "start_session") return reply();
				return reply({ data: { session: args.session } });
			},
		} as unknown as DriverInstance;
		const sdk = {
			CuaDriver: { connect: () => instance },
		} as unknown as DriverSdk;
		const handle = Driver.external(sdk, { instance }, "Computah");

		const blocked = await handle.call("list_windows");
		expect(blocked.isError).toBe(true);
		expect(blocked.code).toBe("permissions_pending");

		gated = false;
		const after = await handle.call("list_windows");
		expect(after.isError).toBe(false);
		expect(after.data.session).toBe("Computah");
	});
});

describe("createComputer session & snapshot recovery", () => {
	it("refreshes a cached ref's stale element token after a session revival", async () => {
		const daemon = createFakeDaemon();
		const computer = createComputer({
			sdk: daemon.sdk,
			driver: { socketPath: "/tmp/fake.sock" },
			session: "Computah",
		});

		const readRun = await computer.run({
			window: "Calculator",
			steps: [{ action: "read" }],
		});
		expect(readRun.steps[0]?.ok).toBe(true);

		// End the session AND advance the window's snapshot generation so the
		// cached token (`s1:1`) from `read` is now retired.
		daemon.endExternally("Computah");
		await daemon.sdk.CuaDriver.connect(undefined).callTool(
			"get_window_state",
			JSON.stringify({ pid: 500, window_id: 101 }),
		);

		const clickRun = await computer.run({
			steps: [{ action: "click", ref: "e1" }],
		});
		expect(clickRun.steps).toEqual([
			{ action: "click", ok: true, value: "Clicked 7" },
		]);

		await computer.close();
	});
});
