/**
 * Pure scale connection state, telemetry parsing, background reconnect backoff,
 * and plain-English UI state for every scale condition (connected, searching,
 * connecting, disconnected, paused while sleeping or pouring, cap reached, and
 * mid-shot dropout). Bundled into skin/engine.js so the app and tests share one
 * source of truth.
 */

export const SCALE_RECONNECT_INITIAL_MS = 5_000;
export const SCALE_RECONNECT_MAX_DELAY_MS = 120_000;
export const SCALE_RECONNECT_MAX_ATTEMPTS = 6;
/** Fallback duration for a scan request when Decaid never pushes scanning=true. */
export const SCALE_SCAN_GRACE_MS = 12_000;

const BUSY_STATES = new Set(["espresso", "steam", "hotWater", "flush", "steamRinse", "cleaning", "descaling"]);

export interface ScaleReading {
  connected: boolean;
  weight: number | null;
  weightFlow: number | null;
  batteryLevel: number | null;
}

export const INITIAL_SCALE_READING: ScaleReading = {
  connected: false,
  weight: null,
  weightFlow: null,
  batteryLevel: null,
};

export interface ScaleErrorInfo {
  kind: string;
  message: string;
  suggestion: string | null;
  timestamp: string | null;
}

export interface ScaleDeviceStatus {
  id: string | null;
  name: string | null;
  deviceState: string | null;
  scanning: boolean;
  phase: string | null;
  error: ScaleErrorInfo | null;
}

export const INITIAL_SCALE_DEVICE: ScaleDeviceStatus = {
  id: null,
  name: null,
  deviceState: null,
  scanning: false,
  phase: null,
  error: null,
};

export type ScalePhase = "connected" | "connecting" | "searching" | "disconnected";

function optNum(v: unknown): number | null {
  if (v == null || v === "") return null;
  const n = Number(v);
  return Number.isFinite(n) ? n : null;
}

/**
 * Apply one frame from Decaid's /ws/v1/scale/snapshot (or demo backend) to the
 * previous scale reading. Captures `weightFlow` / `flow` and `batteryLevel` /
 * `battery`, and clears all stale telemetry on disconnect.
 */
export function scaleSnapshotUpdate(
  prev: ScaleReading | null | undefined,
  frame: Record<string, unknown> | null | undefined,
): ScaleReading {
  const base: ScaleReading = prev ? { ...prev } : { ...INITIAL_SCALE_READING };
  if (!frame || typeof frame !== "object") return base;

  if (typeof frame.status === "string") {
    if (frame.status === "connected") return { ...base, connected: true };
    return { ...INITIAL_SCALE_READING };
  }
  if (frame.connected === false) {
    return { ...INITIAL_SCALE_READING };
  }

  const hasWeight = "weight" in frame;
  const hasFlow = "weightFlow" in frame || "flow" in frame;
  const hasBattery = "batteryLevel" in frame || "battery" in frame;

  const weight = hasWeight ? optNum(frame.weight) : base.weight;
  const weightFlow = hasFlow ? optNum(frame.weightFlow ?? frame.flow) : null;
  const batteryRaw = hasBattery ? optNum(frame.batteryLevel ?? frame.battery) : null;
  const batteryLevel = batteryRaw != null ? batteryRaw : base.batteryLevel;

  return { connected: true, weight, weightFlow, batteryLevel };
}

interface RawDeviceEntry {
  id?: unknown;
  name?: unknown;
  state?: unknown;
  type?: unknown;
  connectionRole?: unknown;
}

function pickScaleDevice(list: unknown[]): RawDeviceEntry | null {
  const scales = list.filter((d): d is RawDeviceEntry => !!d && typeof d === "object" && (d as RawDeviceEntry).type === "scale");
  if (!scales.length) return null;
  return (
    scales.find((d) => d.state === "connected")
    ?? scales.find((d) => d.state === "connecting")
    ?? scales.find((d) => d.connectionRole === "primary")
    ?? scales[0]
  );
}

/**
 * Extract scale device metadata, scan activity and connection phase from
 * Decaid's `ws/v1/devices` object or `GET /api/v1/devices` array.
 */
export function parseDevicesScale(
  payload: unknown,
  prev: ScaleDeviceStatus = INITIAL_SCALE_DEVICE,
): ScaleDeviceStatus {
  if (!payload || typeof payload !== "object") return prev;
  const isArr = Array.isArray(payload);
  const obj = isArr ? null : (payload as Record<string, unknown>);
  const list = isArr ? payload : Array.isArray(obj?.devices) ? obj.devices : null;

  let { id, name, deviceState, scanning, phase, error } = prev;
  if (list) {
    const scale = pickScaleDevice(list);
    if (scale) {
      id = typeof scale.id === "string" && scale.id ? scale.id : null;
      name = typeof scale.name === "string" && scale.name ? scale.name : null;
      deviceState = typeof scale.state === "string" && scale.state ? scale.state : null;
    } else {
      id = null;
      name = null;
      deviceState = null;
    }
  }

  if (obj && typeof obj.scanning === "boolean") scanning = obj.scanning;
  if (obj && obj.connectionStatus && typeof obj.connectionStatus === "object") {
    const cs = obj.connectionStatus as Record<string, unknown>;
    if ("phase" in cs) phase = typeof cs.phase === "string" ? cs.phase : null;
    if ("error" in cs) {
      const e = cs.error as Record<string, unknown> | null;
      if (e && typeof e === "object" && typeof e.kind === "string" && /^scale/i.test(e.kind)) {
        error = {
          kind: e.kind,
          message: typeof e.message === "string" ? e.message : e.kind,
          suggestion: typeof e.suggestion === "string" ? e.suggestion : null,
          timestamp: typeof e.timestamp === "string" ? e.timestamp : null,
        };
      } else {
        error = null;
      }
    }
  }

  return { id, name, deviceState, scanning, phase, error };
}

export function scalePhase(i: {
  reading: Pick<ScaleReading, "connected">;
  snapshotSeen: boolean;
  device: Pick<ScaleDeviceStatus, "deviceState" | "scanning" | "phase">;
  scanRequested: boolean;
}): ScalePhase {
  if (i.reading.connected || (!i.snapshotSeen && i.device.deviceState === "connected")) return "connected";
  if (i.device.deviceState === "connecting" || i.device.phase === "connectingScale") return "connecting";
  if (i.device.scanning || i.device.phase === "scanning" || i.scanRequested) return "searching";
  return "disconnected";
}

/** Exponential backoff: 5 s, 10 s, 20 s, 40 s, 80 s, capped at 120 s. */
export function scaleBackoffDelay(attempts: number): number {
  const n = Math.max(0, Math.floor(attempts));
  return Math.min(SCALE_RECONNECT_MAX_DELAY_MS, SCALE_RECONNECT_INITIAL_MS * 2 ** n);
}

export interface ScaleReconnectInput {
  phase: ScalePhase;
  machineConnected: boolean | null;
  machineState: string | null | undefined;
  shotRunning: boolean;
  visible: boolean;
  attempts: number;
  exhausted: boolean;
  nextAt: number | null;
  now: number;
}

export type ScaleReconnectDecision =
  | { action: "reset"; reason: "connected" }
  | { action: "pause"; reason: "machineOffline" | "shotRunning" | "sleeping" | "machineBusy" | "hidden" }
  | { action: "wait"; reason: "searching" | "connecting" }
  | { action: "stopped"; reason: "capReached" }
  | { action: "exhaust"; reason: "capReached" }
  | { action: "schedule"; delayMs: number; nextAt: number }
  | { action: "scan"; nextAttempts: number };

/**
 * Decide what the quiet background scale reconnect loop should do now.
 * Pauses while the machine is sleeping, unlinked, pouring or busy, or when
 * the page is hidden; caps after SCALE_RECONNECT_MAX_ATTEMPTS attempts.
 */
export function scaleReconnectDecision(i: ScaleReconnectInput): ScaleReconnectDecision {
  if (i.phase === "connected") return { action: "reset", reason: "connected" };
  if (i.machineConnected !== true) return { action: "pause", reason: "machineOffline" };
  if (i.shotRunning) return { action: "pause", reason: "shotRunning" };
  if (i.machineState === "sleeping") return { action: "pause", reason: "sleeping" };
  if (i.machineState && BUSY_STATES.has(i.machineState)) return { action: "pause", reason: "machineBusy" };
  if (!i.visible) return { action: "pause", reason: "hidden" };
  if (i.phase === "searching" || i.phase === "connecting") return { action: "wait", reason: i.phase };
  if (i.exhausted) return { action: "stopped", reason: "capReached" };
  if (i.attempts >= SCALE_RECONNECT_MAX_ATTEMPTS) return { action: "exhaust", reason: "capReached" };

  const delayMs = scaleBackoffDelay(i.attempts);
  if (i.nextAt == null) return { action: "schedule", delayMs, nextAt: i.now + delayMs };
  if (i.now < i.nextAt) return { action: "schedule", delayMs: i.nextAt - i.now, nextAt: i.nextAt };
  return { action: "scan", nextAttempts: i.attempts + 1 };
}

export interface ScaleViewInput {
  phase: ScalePhase;
  weight: number | null;
  batteryLevel: number | null;
  name: string | null;
  machineReachable: boolean;
  machineState: string | null | undefined;
  shotRunning: boolean;
  droppedMidShot: boolean;
  exhausted: boolean;
  attempts: number;
}

export interface ScaleBanner {
  tone: "warn";
  title: string;
  body: string;
  action: string;
}

export interface ScaleView {
  phase: ScalePhase;
  dot: "ok" | "live" | "warn" | "bad" | "";
  canReconnect: boolean;
  chipInteractive: boolean;
  chipTone: "" | "warn" | "bad";
  chipLabel: string;
  phoneSummary: string | null;
  tileMain: string;
  tileSub: string;
  tileBtnLabel: string;
  tileBtnAria: string;
  tileBtnDisabled: boolean;
  banner: ScaleBanner | null;
  pourScaleWarn: string | null;
}

const fmtWeight = (w: number | null): string => (w == null || !Number.isFinite(w) ? "–" : w.toFixed(1));

export function scaleView(i: ScaleViewInput): ScaleView {
  const { phase, weight, batteryLevel, name, machineReachable, machineState, shotRunning, droppedMidShot, exhausted, attempts } = i;
  const sleeping = machineState === "sleeping";
  const canReconnect = phase === "disconnected" && !shotRunning && machineReachable;

  if (phase === "connected") {
    return {
      phase,
      dot: "ok",
      canReconnect: false,
      chipInteractive: false,
      chipTone: "",
      chipLabel: `${fmtWeight(weight)} g`,
      phoneSummary: null,
      tileMain: `${fmtWeight(weight)} g`,
      tileSub: batteryLevel != null ? `Scale · ${Math.round(batteryLevel)}%` : (name || "Scale"),
      tileBtnLabel: "Tare",
      tileBtnAria: "Tare scale",
      tileBtnDisabled: false,
      banner: null,
      pourScaleWarn: null,
    };
  }

  if (phase === "connecting") {
    return {
      phase,
      dot: "live",
      canReconnect: false,
      chipInteractive: false,
      chipTone: "",
      chipLabel: "Connecting scale…",
      phoneSummary: "Connecting scale",
      tileMain: "Connecting…",
      tileSub: name || "Preferred scale",
      tileBtnLabel: "Reconnect",
      tileBtnAria: "Connecting to scale",
      tileBtnDisabled: true,
      banner: null,
      pourScaleWarn: null,
    };
  }

  if (phase === "searching") {
    return {
      phase,
      dot: "live",
      canReconnect: false,
      chipInteractive: false,
      chipTone: "",
      chipLabel: "Searching for scale…",
      phoneSummary: "Searching scale",
      tileMain: "Searching…",
      tileSub: name ? `Looking for ${name}` : "Looking for scale",
      tileBtnLabel: "Reconnect",
      tileBtnAria: "Searching for scale",
      tileBtnDisabled: true,
      banner: null,
      pourScaleWarn: null,
    };
  }

  // Disconnected
  if (shotRunning && droppedMidShot) {
    return {
      phase,
      dot: "bad",
      canReconnect: false,
      chipInteractive: false,
      chipTone: "bad",
      chipLabel: "Scale dropped",
      phoneSummary: "Scale dropped",
      tileMain: "No scale",
      tileSub: "Stopped reporting",
      tileBtnLabel: "Reconnect",
      tileBtnAria: "Reconnect unavailable during a shot",
      tileBtnDisabled: true,
      banner: null,
      pourScaleWarn: "Your scale stopped reporting during the shot. Stop manually when ready — final cup weight won't be recorded.",
    };
  }

  if (shotRunning) {
    return {
      phase,
      dot: "",
      canReconnect: false,
      chipInteractive: false,
      chipTone: "",
      chipLabel: "No scale",
      phoneSummary: "No scale",
      tileMain: "No scale",
      tileSub: "Disconnected",
      tileBtnLabel: "Reconnect",
      tileBtnAria: "Reconnect unavailable during a shot",
      tileBtnDisabled: true,
      banner: null,
      pourScaleWarn: null,
    };
  }

  const showCapBanner = exhausted && machineReachable && !sleeping;
  const tileSub = !machineReachable
    ? "Machine offline"
    : sleeping
      ? "Paused while asleep"
      : exhausted
        ? "Not found"
        : attempts > 0
          ? "Retrying quietly"
          : "Disconnected";

  return {
    phase,
    dot: showCapBanner ? "warn" : "",
    canReconnect,
    chipInteractive: canReconnect,
    chipTone: showCapBanner ? "warn" : "",
    chipLabel: showCapBanner
      ? (canReconnect ? "Scale not found · Reconnect" : "Scale not found")
      : (canReconnect ? "No scale · Reconnect" : "No scale"),
    phoneSummary: showCapBanner ? "Scale not found" : "No scale",
    tileMain: "No scale",
    tileSub,
    tileBtnLabel: "Reconnect",
    tileBtnAria: canReconnect ? "Reconnect scale" : "Reconnect unavailable",
    tileBtnDisabled: !canReconnect,
    banner: showCapBanner
      ? {
          tone: "warn",
          title: "Couldn't find your scale.",
          body: "Automatic reconnect stopped after several tries. Turn the scale on and tap Reconnect.",
          action: "Reconnect",
        }
      : null,
    pourScaleWarn: null,
  };
}

/** Honest note above Stop on tablet pour mode. */
export function scalePourNote(i: {
  linkDown: boolean;
  scaleConnected: boolean;
  droppedMidShot: boolean;
  targetYieldG: number | null | undefined;
}): string {
  if (i.linkDown) return "No link, still pouring. Stop stays available.";
  if (i.droppedMidShot && !i.scaleConnected) {
    return "Your scale stopped reporting during the shot. Stop manually when ready — final cup weight won't be recorded.";
  }
  const target = i.targetYieldG != null && Number.isFinite(i.targetYieldG) && i.targetYieldG > 0 ? i.targetYieldG : null;
  if (target != null && i.scaleConnected) {
    return `At ${target.toFixed(1)} g on the scale. Changes you make now load when this shot ends.`;
  }
  if (target != null && !i.scaleConnected) {
    return `No scale connected — won't stop at ${target.toFixed(1)} g. Stop manually when ready. Changes you make now load when this shot ends.`;
  }
  return "Stops when the profile finishes or when you tap Stop. Changes you make now load when this shot ends.";
}
