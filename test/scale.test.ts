import { describe, expect, it } from "vitest";
import {
  INITIAL_SCALE_DEVICE,
  INITIAL_SCALE_READING,
  SCALE_RECONNECT_INITIAL_MS,
  SCALE_RECONNECT_MAX_ATTEMPTS,
  SCALE_RECONNECT_MAX_DELAY_MS,
  parseDevicesScale,
  scaleBackoffDelay,
  scalePhase,
  scalePourNote,
  scaleReconnectDecision,
  scaleSnapshotUpdate,
  scaleView,
  stepProgress,
  type ScaleDeviceStatus,
  type ScaleReading,
} from "../server/control/index.js";

describe("scaleSnapshotUpdate", () => {
  it("captures flow or weightFlow alongside weight and batteryLevel", () => {
    const a = scaleSnapshotUpdate(INITIAL_SCALE_READING, { weight: 14.2, flow: 1.85, batteryLevel: 82 });
    expect(a).toEqual({ connected: true, weight: 14.2, weightFlow: 1.85, batteryLevel: 82 });

    const b = scaleSnapshotUpdate(a, { weight: 16.0, weightFlow: 1.92, battery: 81 });
    expect(b).toEqual({ connected: true, weight: 16.0, weightFlow: 1.92, batteryLevel: 81 });
  });

  it("does not carry stale flow when a reading omits flow, while preserving battery", () => {
    const a = scaleSnapshotUpdate(INITIAL_SCALE_READING, { weight: 10, flow: 2.1, batteryLevel: 75 });
    const b = scaleSnapshotUpdate(a, { weight: 12 });
    expect(b).toEqual({ connected: true, weight: 12, weightFlow: null, batteryLevel: 75 });
  });

  it("clears weight, weightFlow and batteryLevel on disconnect status or connected=false", () => {
    const connected = scaleSnapshotUpdate(INITIAL_SCALE_READING, { weight: 18.4, flow: 2.0, batteryLevel: 90 });
    expect(scaleSnapshotUpdate(connected, { status: "disconnected" })).toEqual(INITIAL_SCALE_READING);
    expect(scaleSnapshotUpdate(connected, { connected: false })).toEqual(INITIAL_SCALE_READING);
  });

  it("marks connected on status=connected without inventing weight", () => {
    expect(scaleSnapshotUpdate(INITIAL_SCALE_READING, { status: "connected" })).toEqual({
      connected: true,
      weight: null,
      weightFlow: null,
      batteryLevel: null,
    });
  });
});

describe("parseDevicesScale", () => {
  it("reads the scale entry from REST GET /api/v1/devices arrays", () => {
    const dev = parseDevicesScale([
      { name: "DE1", id: "m1", state: "connected", type: "machine" },
      { name: "Bookoo Mini Scale", id: "s1", state: "disconnected", type: "scale", available: false },
    ]);
    expect(dev).toEqual({
      id: "s1",
      name: "Bookoo Mini Scale",
      deviceState: "disconnected",
      scanning: false,
      phase: null,
      error: null,
    });
  });

  it("reads scanning, connectionStatus.phase and scale errors from ws/v1/devices", () => {
    const dev = parseDevicesScale({
      devices: [
        { name: "DE1", id: "m1", state: "connected", type: "machine" },
        { name: "Bookoo Mini Scale", id: "s1", state: "connecting", type: "scale", connectionRole: "primary" },
      ],
      scanning: true,
      connectionStatus: {
        phase: "connectingScale",
        error: { kind: "scaleTimeout", message: "Scale didn't answer", suggestion: "Wake the scale", timestamp: "2026-01-01T00:00:00Z" },
      },
    });
    expect(dev).toEqual({
      id: "s1",
      name: "Bookoo Mini Scale",
      deviceState: "connecting",
      scanning: true,
      phase: "connectingScale",
      error: { kind: "scaleTimeout", message: "Scale didn't answer", suggestion: "Wake the scale", timestamp: "2026-01-01T00:00:00Z" },
    });
  });

  it("ignores non-scale connection errors and clears scale info when no scale is listed", () => {
    const prev = parseDevicesScale({
      devices: [{ name: "Scale A", id: "s1", state: "connected", type: "scale" }],
      scanning: false,
      connectionStatus: { phase: "ready", error: { kind: "scaleDisconnected", message: "Lost" } },
    });
    const next = parseDevicesScale({
      devices: [{ name: "DE1", id: "m1", state: "connected", type: "machine" }],
      scanning: false,
      connectionStatus: { phase: "ready", error: { kind: "machineDisconnected", message: "Lost DE1" } },
    }, prev);
    expect(next).toEqual({ id: null, name: null, deviceState: null, scanning: false, phase: "ready", error: null });
  });
});

describe("scalePhase", () => {
  const baseDev = (over: Partial<ScaleDeviceStatus> = {}): ScaleDeviceStatus => ({ ...INITIAL_SCALE_DEVICE, ...over });
  it("reports connected, connecting, searching and disconnected with honest precedence", () => {
    expect(scalePhase({ reading: { connected: true }, snapshotSeen: true, device: baseDev({ scanning: true }), scanRequested: true })).toBe("connected");
    // Before scale/snapshot speaks on boot, a connected scale in devices counts as connected.
    expect(scalePhase({ reading: { connected: false }, snapshotSeen: false, device: baseDev({ deviceState: "connected" }), scanRequested: false })).toBe("connected");
    // Once scale/snapshot explicitly reports disconnected, it wins over a lagging devices frame.
    expect(scalePhase({ reading: { connected: false }, snapshotSeen: true, device: baseDev({ deviceState: "connected" }), scanRequested: false })).toBe("disconnected");
    expect(scalePhase({ reading: { connected: false }, snapshotSeen: true, device: baseDev({ deviceState: "connecting" }), scanRequested: false })).toBe("connecting");
    expect(scalePhase({ reading: { connected: false }, snapshotSeen: true, device: baseDev({ phase: "connectingScale" }), scanRequested: false })).toBe("connecting");
    expect(scalePhase({ reading: { connected: false }, snapshotSeen: true, device: baseDev({ scanning: true }), scanRequested: false })).toBe("searching");
    expect(scalePhase({ reading: { connected: false }, snapshotSeen: true, device: baseDev({ phase: "scanning" }), scanRequested: false })).toBe("searching");
    expect(scalePhase({ reading: { connected: false }, snapshotSeen: true, device: baseDev(), scanRequested: true })).toBe("searching");
    expect(scalePhase({ reading: { connected: false }, snapshotSeen: true, device: baseDev(), scanRequested: false })).toBe("disconnected");
  });
});

describe("scaleBackoffDelay and scaleReconnectDecision", () => {
  it("backs off exponentially from 5 s up to 120 s", () => {
    expect(scaleBackoffDelay(0)).toBe(SCALE_RECONNECT_INITIAL_MS);
    expect([0, 1, 2, 3, 4, 5, 6].map(scaleBackoffDelay)).toEqual([5_000, 10_000, 20_000, 40_000, 80_000, SCALE_RECONNECT_MAX_DELAY_MS, SCALE_RECONNECT_MAX_DELAY_MS]);
  });

  const decide = (over: Partial<Parameters<typeof scaleReconnectDecision>[0]> = {}) => scaleReconnectDecision({
    phase: "disconnected",
    machineConnected: true,
    machineState: "idle",
    shotRunning: false,
    visible: true,
    attempts: 0,
    exhausted: false,
    nextAt: null,
    now: 1000,
    ...over,
  });

  it("resets when connected, pauses when sleeping, pouring, busy, offline or hidden, and waits while searching", () => {
    expect(decide({ phase: "connected" })).toEqual({ action: "reset", reason: "connected" });
    expect(decide({ machineState: "sleeping" })).toEqual({ action: "pause", reason: "sleeping" });
    expect(decide({ shotRunning: true })).toEqual({ action: "pause", reason: "shotRunning" });
    expect(decide({ machineState: "steam" })).toEqual({ action: "pause", reason: "machineBusy" });
    expect(decide({ machineConnected: false })).toEqual({ action: "pause", reason: "machineOffline" });
    expect(decide({ machineConnected: null })).toEqual({ action: "pause", reason: "machineOffline" });
    expect(decide({ visible: false })).toEqual({ action: "pause", reason: "hidden" });
    expect(decide({ phase: "searching" })).toEqual({ action: "wait", reason: "searching" });
    expect(decide({ phase: "connecting" })).toEqual({ action: "wait", reason: "connecting" });
  });

  it("schedules, fires when due, and stops at the cap", () => {
    expect(decide({ attempts: 0, nextAt: null, now: 1000 })).toEqual({ action: "schedule", delayMs: 5000, nextAt: 6000 });
    expect(decide({ attempts: 0, nextAt: 6000, now: 3000 })).toEqual({ action: "schedule", delayMs: 3000, nextAt: 6000 });
    expect(decide({ attempts: 0, nextAt: 6000, now: 6000 })).toEqual({ action: "scan", nextAttempts: 1 });
    expect(decide({ attempts: SCALE_RECONNECT_MAX_ATTEMPTS, exhausted: false })).toEqual({ action: "exhaust", reason: "capReached" });
    expect(decide({ attempts: SCALE_RECONNECT_MAX_ATTEMPTS, exhausted: true })).toEqual({ action: "stopped", reason: "capReached" });
  });
});

describe("scaleView and scalePourNote", () => {
  const view = (over: Partial<Parameters<typeof scaleView>[0]> = {}) => scaleView({
    phase: "disconnected",
    weight: null,
    batteryLevel: null,
    name: "Bookoo Mini Scale",
    machineReachable: true,
    machineState: "idle",
    shotRunning: false,
    droppedMidShot: false,
    exhausted: false,
    attempts: 0,
    ...over,
  });

  it("produces honest labels and controls for connected, searching, connecting and disconnected states", () => {
    const conn = view({ phase: "connected", weight: 18.2, batteryLevel: 84 });
    expect(conn).toMatchObject({ dot: "ok", chipInteractive: false, tileMain: "18.2 g", tileSub: "Scale · 84%", tileBtnLabel: "Tare", tileBtnDisabled: false, banner: null, phoneSummary: null });

    const search = view({ phase: "searching" });
    expect(search).toMatchObject({ dot: "live", chipInteractive: false, chipLabel: "Searching for scale…", tileMain: "Searching…", tileBtnLabel: "Reconnect", tileBtnDisabled: true, banner: null });

    const connecting = view({ phase: "connecting" });
    expect(connecting).toMatchObject({ dot: "live", chipInteractive: false, chipLabel: "Connecting scale…", tileMain: "Connecting…", tileBtnDisabled: true });

    const disc = view({ phase: "disconnected" });
    expect(disc).toMatchObject({ dot: "", chipInteractive: true, chipLabel: "No scale · Reconnect", tileMain: "No scale", tileSub: "Disconnected", tileBtnLabel: "Reconnect", tileBtnDisabled: false, banner: null });

    const sleeping = view({ phase: "disconnected", machineState: "sleeping" });
    expect(sleeping.tileSub).toBe("Paused while asleep");
    expect(sleeping.banner).toBeNull();

    const offline = view({ phase: "disconnected", machineReachable: false });
    expect(offline).toMatchObject({ chipInteractive: false, tileSub: "Machine offline", tileBtnDisabled: true });
  });

  it("surfaces a clear banner and status when background reconnect hits its cap", () => {
    const capped = view({ phase: "disconnected", exhausted: true, attempts: SCALE_RECONNECT_MAX_ATTEMPTS });
    expect(capped.dot).toBe("warn");
    expect(capped.chipTone).toBe("warn");
    expect(capped.chipInteractive).toBe(true);
    expect(capped.tileSub).toBe("Not found");
    expect(capped.banner).toMatchObject({
      tone: "warn",
      title: "Couldn't find your scale.",
      action: "Reconnect",
    });
    expect(capped.banner!.body).toMatch(/Automatic reconnect stopped/);
  });

  it("handles mid-shot scale dropout honestly and consistently with shot review wording", () => {
    const dropped = view({ phase: "disconnected", shotRunning: true, droppedMidShot: true });
    expect(dropped).toMatchObject({ dot: "bad", chipInteractive: false, chipTone: "bad", chipLabel: "Scale dropped", tileBtnDisabled: true, banner: null });
    expect(dropped.pourScaleWarn).toMatch(/scale stopped reporting during the shot/i);
    expect(dropped.pourScaleWarn).toMatch(/final cup weight/i);

    const note = scalePourNote({ linkDown: false, scaleConnected: false, droppedMidShot: true, targetYieldG: 36 });
    expect(note).toMatch(/scale stopped reporting during the shot/i);

    const noScaleWithTarget = scalePourNote({ linkDown: false, scaleConnected: false, droppedMidShot: false, targetYieldG: 36 });
    expect(noScaleWithTarget).toMatch(/won't stop at 36\.0 g/i);

    const normalTarget = scalePourNote({ linkDown: false, scaleConnected: true, droppedMidShot: false, targetYieldG: 36 });
    expect(normalTarget).toMatch(/At 36\.0 g on the scale/);
  });
});

describe("scale reconnect state machine against a mocked Decaid", () => {
  interface MockScan { via: "ws" | "rest"; command: string; connect: boolean; connectPreferredScaleEarly: boolean; at: number }

  function createHarness() {
    let now = 0;
    let machineConnected: boolean | null = true;
    let machineState = "idle";
    let shotRunning = false;
    let visible = true;
    let reading: ScaleReading = { ...INITIAL_SCALE_READING };
    let snapshotSeen = false;
    let device: ScaleDeviceStatus = { ...INITIAL_SCALE_DEVICE };
    let attempts = 0;
    let exhausted = false;
    let nextAt: number | null = null;
    let scanRequested = false;
    let shotScaleSeen = false;
    let droppedMidShot = false;
    let wsOpen = true;
    let scaleFindable = true;
    const scans: MockScan[] = [];

    const phase = () => scalePhase({ reading, snapshotSeen, device, scanRequested });
    const sendScan = () => {
      scans.push({ via: wsOpen ? "ws" : "rest", command: "scan", connect: true, connectPreferredScaleEarly: true, at: now });
      scanRequested = true;
      // Mock Decaid immediately broadcasts scanning=true on ws/v1/devices.
      device = parseDevicesScale({
        devices: [{ name: "Bookoo Mini Scale", id: "s1", state: "disconnected", type: "scale" }],
        scanning: true,
        connectionStatus: { phase: "scanning", error: null },
      }, device);
    };
    const finishMockScan = () => {
      scanRequested = false;
      if (scaleFindable) {
        device = parseDevicesScale({
          devices: [{ name: "Bookoo Mini Scale", id: "s1", state: "connecting", type: "scale" }],
          scanning: false,
          connectionStatus: { phase: "connectingScale", error: null },
        }, device);
      } else {
        device = parseDevicesScale({
          devices: [{ name: "Bookoo Mini Scale", id: "s1", state: "disconnected", type: "scale" }],
          scanning: false,
          connectionStatus: { phase: "ready", error: null },
        }, device);
      }
    };
    const completeMockConnect = (weight = 0, flow = 0) => {
      device = parseDevicesScale({
        devices: [{ name: "Bookoo Mini Scale", id: "s1", state: "connected", type: "scale" }],
        scanning: false,
        connectionStatus: { phase: "ready", error: null },
      }, device);
      reading = scaleSnapshotUpdate(reading, { status: "connected" });
      reading = scaleSnapshotUpdate(reading, { weight, flow, batteryLevel: 85 });
      snapshotSeen = true;
      if (shotRunning) { shotScaleSeen = true; droppedMidShot = false; }
      step();
    };
    const disconnectScale = () => {
      const was = reading.connected;
      reading = scaleSnapshotUpdate(reading, { status: "disconnected" });
      snapshotSeen = true;
      device = parseDevicesScale({
        devices: [{ name: "Bookoo Mini Scale", id: "s1", state: "disconnected", type: "scale" }],
        scanning: false,
        connectionStatus: { phase: "ready", error: null },
      }, device);
      if (shotRunning && (was || shotScaleSeen)) droppedMidShot = true;
    };
    const step = () => {
      const d = scaleReconnectDecision({ phase: phase(), machineConnected, machineState, shotRunning, visible, attempts, exhausted, nextAt, now });
      if (d.action === "reset") { attempts = 0; exhausted = false; nextAt = null; scanRequested = false; }
      else if (d.action === "pause") { nextAt = null; }
      else if (d.action === "exhaust") { exhausted = true; nextAt = null; }
      else if (d.action === "schedule") { nextAt = d.nextAt; }
      else if (d.action === "scan") { attempts = d.nextAttempts; nextAt = null; sendScan(); }
      return d;
    };
    const advance = (ms: number) => { now += ms; return step(); };
    const manualReconnect = () => { attempts = 0; exhausted = false; nextAt = null; sendScan(); };
    const wake = () => { machineState = "idle"; attempts = 0; exhausted = false; nextAt = null; return step(); };

    return {
      scans,
      phase,
      step,
      advance,
      finishMockScan,
      completeMockConnect,
      disconnectScale,
      manualReconnect,
      wake,
      setState: (s: { machineState?: string; shotRunning?: boolean; scaleFindable?: boolean; wsOpen?: boolean; visible?: boolean; machineConnected?: boolean | null }) => {
        if (s.machineState !== undefined) machineState = s.machineState;
        if (s.shotRunning !== undefined) {
          shotRunning = s.shotRunning;
          if (shotRunning) { shotScaleSeen = reading.connected; droppedMidShot = false; }
        }
        if (s.scaleFindable !== undefined) scaleFindable = s.scaleFindable;
        if (s.wsOpen !== undefined) wsOpen = s.wsOpen;
        if (s.visible !== undefined) visible = s.visible;
        if (s.machineConnected !== undefined) machineConnected = s.machineConnected;
        return step();
      },
      get state() {
        return {
          now, attempts, exhausted, nextAt, reading, device, droppedMidShot,
          phase: phase(),
          view: scaleView({
            phase: phase(),
            weight: reading.weight,
            batteryLevel: reading.batteryLevel,
            name: device.name,
            machineReachable: machineConnected !== null,
            machineState,
            shotRunning,
            droppedMidShot,
            exhausted,
            attempts,
          }),
        };
      },
    };
  }

  it("reconnects in the background with connectPreferredScaleEarly and feeds live flow into pour ETA", () => {
    const h = createHarness();
    h.disconnectScale();
    expect(h.step()).toEqual({ action: "schedule", delayMs: 5000, nextAt: 5000 });
    expect(h.advance(5000)).toEqual({ action: "scan", nextAttempts: 1 });
    expect(h.scans).toHaveLength(1);
    expect(h.scans[0]).toMatchObject({ via: "ws", command: "scan", connect: true, connectPreferredScaleEarly: true });
    expect(h.state.phase).toBe("searching");

    h.finishMockScan();
    expect(h.state.phase).toBe("connecting");
    h.completeMockConnect(12, 1.5);
    expect(h.state.phase).toBe("connected");
    expect(h.state.attempts).toBe(0);
    expect(h.state.reading.weightFlow).toBe(1.5);

    // Captured weightFlow agrees with cup weight rate and produces live ETA.
    const pts = Array.from({ length: 13 }, (_, i) => ({ t: 10 + i * 0.25, w: 6 + i * 0.375, p: 9, f: 2, frame: 0 }));
    const prog = stepProgress({ steps: [{ name: "Pour", pump: "pressure", pressure: "9", seconds: "30" }], points: pts, targetYieldG: 36, weightFlow: h.state.reading.weightFlow, hasScale: h.state.reading.connected });
    expect(prog.etaS).toBeCloseTo(17, 1);
  });

  it("backs off exponentially and stops after the cap with a clear message until manual reconnect", () => {
    const h = createHarness();
    h.setState({ scaleFindable: false });
    h.disconnectScale();

    const expectedDelays = [5_000, 10_000, 20_000, 40_000, 80_000, 120_000];
    for (let i = 0; i < SCALE_RECONNECT_MAX_ATTEMPTS; i++) {
      const sched = h.step();
      expect(sched).toMatchObject({ action: "schedule", delayMs: expectedDelays[i] });
      const fired = h.advance(expectedDelays[i]);
      expect(fired).toEqual({ action: "scan", nextAttempts: i + 1 });
      h.finishMockScan();
    }
    expect(h.scans).toHaveLength(SCALE_RECONNECT_MAX_ATTEMPTS);
    expect(h.step()).toEqual({ action: "exhaust", reason: "capReached" });
    expect(h.state.exhausted).toBe(true);
    expect(h.state.view.banner?.title).toBe("Couldn't find your scale.");

    // Further time passes with zero extra scans.
    expect(h.advance(600_000)).toEqual({ action: "stopped", reason: "capReached" });
    expect(h.scans).toHaveLength(SCALE_RECONNECT_MAX_ATTEMPTS);

    // Manual reconnect clears the cap and scans immediately (falling back to REST if WS is down).
    h.setState({ wsOpen: false, scaleFindable: true });
    h.manualReconnect();
    expect(h.scans).toHaveLength(SCALE_RECONNECT_MAX_ATTEMPTS + 1);
    expect(h.scans.at(-1)?.via).toBe("rest");
    expect(h.state.exhausted).toBe(false);
    h.finishMockScan();
    h.completeMockConnect(0, 0);
    expect(h.state.phase).toBe("connected");
  });

  it("pauses while sleeping and during a shot, and handles mid-shot dropout honestly", () => {
    const h = createHarness();
    h.setState({ scaleFindable: false });
    h.disconnectScale();
    expect(h.step().action).toBe("schedule");

    // Sleeping pauses reconnect without firing any scans.
    expect(h.setState({ machineState: "sleeping" })).toEqual({ action: "pause", reason: "sleeping" });
    expect(h.advance(60_000)).toEqual({ action: "pause", reason: "sleeping" });
    expect(h.scans).toHaveLength(0);

    // Waking resets backoff to 5 s.
    expect(h.wake()).toEqual({ action: "schedule", delayMs: 5_000, nextAt: h.state.now + 5_000 });

    // Reconnect before a shot, start pouring, then drop the scale mid-shot.
    h.completeMockConnect(0, 0);
    h.setState({ shotRunning: true });
    h.disconnectScale();
    expect(h.state.droppedMidShot).toBe(true);
    expect(h.state.reading.weight).toBeNull();
    expect(h.state.reading.weightFlow).toBeNull();
    expect(h.state.view.chipLabel).toBe("Scale dropped");
    expect(h.state.view.pourScaleWarn).toMatch(/stopped reporting during the shot/i);

    // No background scan fires while the shot is running.
    expect(h.advance(30_000)).toEqual({ action: "pause", reason: "shotRunning" });
    expect(h.scans).toHaveLength(0);

    // Once the shot ends, quiet reconnect schedules cleanly.
    expect(h.setState({ shotRunning: false })).toEqual({ action: "schedule", delayMs: 5_000, nextAt: h.state.now + 5_000 });
  });
});
