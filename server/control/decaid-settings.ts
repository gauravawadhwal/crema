/**
 * Pure validation and formatting for Decaid's /api/v1/settings scale and
 * tablet power controls. Every write is bounds-checked and produces a single-key
 * partial patch so Crema never writes unedited settings or invented defaults.
 * Bundled into skin/engine.js.
 */

export const SCALE_POWER_MODES = ["disabled", "displayOff", "disconnect"] as const;
export type ScalePowerMode = (typeof SCALE_POWER_MODES)[number];

export const CHARGING_MODES = ["disabled", "longevity", "balanced", "highAvailability"] as const;
export type ChargingMode = (typeof CHARGING_MODES)[number];

export const NIGHT_MINUTE_MIN = 0;
export const NIGHT_MINUTE_MAX = 1439;

const BOOLEAN_KEYS = new Set([
  "stopHotWaterAtWeight",
  "blockOnNoScale",
  "blockTareDuringShot",
  "nightModeEnabled",
  "keepAwake",
  "lowBatteryBrightnessLimit",
]);

const TIME_MINUTE_KEYS = new Set([
  "nightModeSleepTime",
  "nightModeMorningTime",
]);

export const DECAID_SETTING_KEYS = [
  "stopHotWaterAtWeight",
  "blockOnNoScale",
  "blockTareDuringShot",
  "scalePowerMode",
  "chargingMode",
  "nightModeEnabled",
  "nightModeSleepTime",
  "nightModeMorningTime",
  "keepAwake",
  "lowBatteryBrightnessLimit",
] as const;

export type DecaidSettingKey = (typeof DECAID_SETTING_KEYS)[number];

/** Converts minutes since midnight (integer 0..1439) to "HH:MM", or null if invalid. */
export function minutesToTime(minutes: unknown): string | null {
  if (typeof minutes !== "number" || !Number.isInteger(minutes)) return null;
  if (minutes < NIGHT_MINUTE_MIN || minutes > NIGHT_MINUTE_MAX) return null;
  const h = Math.floor(minutes / 60);
  const m = minutes % 60;
  return `${String(h).padStart(2, "0")}:${String(m).padStart(2, "0")}`;
}

/** Parses "HH:MM" (00:00..23:59) into integer minutes since midnight (0..1439), or null if invalid. */
export function timeToMinutes(value: unknown): number | null {
  if (typeof value !== "string") return null;
  const m = value.trim().match(/^(\d{2}):(\d{2})$/);
  if (!m) return null;
  const hours = Number(m[1]);
  const mins = Number(m[2]);
  if (!Number.isInteger(hours) || !Number.isInteger(mins)) return null;
  if (hours < 0 || hours > 23 || mins < 0 || mins > 59) return null;
  return hours * 60 + mins;
}

export type DecaidSettingValidation =
  | { ok: true; patch: Record<string, boolean | string | number> }
  | { ok: false; error: string };

/** Validates a single Decaid /api/v1/settings change against Decaid's schema and bounds. */
export function validateDecaidSetting(key: string, value: unknown): DecaidSettingValidation {
  if (BOOLEAN_KEYS.has(key)) {
    if (typeof value !== "boolean") return { ok: false, error: `${key} must be true or false` };
    return { ok: true, patch: { [key]: value } };
  }
  if (key === "scalePowerMode") {
    if (typeof value !== "string" || !(SCALE_POWER_MODES as readonly string[]).includes(value)) {
      return { ok: false, error: "Choose Keep on, Display off or Disconnect" };
    }
    return { ok: true, patch: { scalePowerMode: value } };
  }
  if (key === "chargingMode") {
    if (typeof value !== "string" || !(CHARGING_MODES as readonly string[]).includes(value)) {
      return { ok: false, error: "Choose a supported smart charging mode" };
    }
    return { ok: true, patch: { chargingMode: value } };
  }
  if (TIME_MINUTE_KEYS.has(key)) {
    if (typeof value !== "number" || !Number.isInteger(value) || value < NIGHT_MINUTE_MIN || value > NIGHT_MINUTE_MAX) {
      return { ok: false, error: "Enter a time between 00:00 and 23:59" };
    }
    return { ok: true, patch: { [key]: value } };
  }
  return { ok: false, error: `Unsupported setting: ${key}` };
}

const NIGHT_PHASE_LABEL: Record<string, string> = {
  sleeping: "night hold",
  hovering: "night hover",
  chargingToMax: "morning top-up",
};

/** Formats Decaid's read-only chargingState object into a concise plain-language readout. */
export function formatChargingState(state: unknown): string | null {
  if (!state || typeof state !== "object") return null;
  const s = state as Record<string, unknown>;
  const pct = typeof s.batteryPercent === "number" && Number.isFinite(s.batteryPercent)
    ? Math.max(0, Math.min(100, Math.round(s.batteryPercent)))
    : null;
  if (pct == null) return null;
  const parts = [`${pct}%`];
  if (s.isEmergency === true) {
    parts.push("emergency charging");
  } else if (typeof s.usbChargerOn === "boolean") {
    parts.push(s.usbChargerOn ? "USB charger on" : "USB charger off");
  }
  if (s.nightModeEnabled === true && typeof s.currentPhase === "string" && NIGHT_PHASE_LABEL[s.currentPhase]) {
    parts.push(NIGHT_PHASE_LABEL[s.currentPhase]);
  }
  return parts.join(" · ");
}
