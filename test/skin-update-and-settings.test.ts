import { describe, expect, it } from "vitest";
import {
  CHARGING_MODES,
  NIGHT_MINUTE_MAX,
  NIGHT_MINUTE_MIN,
  SCALE_POWER_MODES,
  WAKE_UPDATE_COOLDOWN_MS,
  classifySkinUpdate,
  compareVersions,
  formatChargingState,
  isNewerVersion,
  minutesToTime,
  parseSemver,
  shouldCheckUpdateOnWake,
  timeToMinutes,
  validateDecaidSetting,
} from "../server/control/index.js";

describe("skin update version comparison", () => {
  it("parses standard and v-prefixed semantic versions", () => {
    expect(parseSemver("0.10.1")).toEqual({ major: 0, minor: 10, patch: 1, pre: [] });
    expect(parseSemver("v1.2.3-rc.2+build45")).toEqual({ major: 1, minor: 2, patch: 3, pre: ["rc", 2] });
    expect(parseSemver("")).toBeNull();
    expect(parseSemver("dev")).toBeNull();
    expect(parseSemver(null)).toBeNull();
  });

  it("compares versions with SemVer 2.0.0 ordering", () => {
    expect(compareVersions("0.10.2", "0.10.1")).toBe(1);
    expect(compareVersions("0.10.1", "0.10.1")).toBe(0);
    expect(compareVersions("0.9.9", "0.10.0")).toBe(-1);
    expect(compareVersions("1.0.0", "1.0.0-rc.1")).toBe(1);
    expect(compareVersions("1.0.0-beta.2", "1.0.0-beta.10")).toBe(-1);
    expect(compareVersions("v0.11.0", "0.10.9")).toBe(1);
    expect(compareVersions("invalid", "0.10.1")).toBeNull();
  });

  it("reports isNewerVersion only when installed is strictly newer", () => {
    expect(isNewerVersion("0.10.2", "0.10.1")).toBe(true);
    expect(isNewerVersion("v0.11.0", "0.10.1")).toBe(true);
    expect(isNewerVersion("0.10.1", "0.10.1")).toBe(false);
    expect(isNewerVersion("0.9.0", "0.10.1")).toBe(false);
    expect(isNewerVersion(null, "0.10.1")).toBe(false);
  });
});

describe("wake skin update trigger", () => {
  const base = {
    prevState: "sleeping",
    state: "heating",
    canCheck: true,
    inFlight: false,
    lastCheckedAt: 0,
    now: 100_000,
  };

  it("fires when waking from sleeping to heating or idle", () => {
    expect(shouldCheckUpdateOnWake(base)).toBe(true);
    expect(shouldCheckUpdateOnWake({ ...base, state: "idle" })).toBe(true);
  });

  it("does not fire outside a sleep-to-wake transition", () => {
    expect(shouldCheckUpdateOnWake({ ...base, prevState: "idle", state: "heating" })).toBe(false);
    expect(shouldCheckUpdateOnWake({ ...base, prevState: null, state: "idle" })).toBe(false);
    expect(shouldCheckUpdateOnWake({ ...base, state: "sleeping" })).toBe(false);
    expect(shouldCheckUpdateOnWake({ ...base, state: "unknown" })).toBe(false);
  });

  it("does not fire into active operations, while in flight, disabled, or within cooldown", () => {
    expect(shouldCheckUpdateOnWake({ ...base, state: "espresso" })).toBe(false);
    expect(shouldCheckUpdateOnWake({ ...base, state: "steam" })).toBe(false);
    expect(shouldCheckUpdateOnWake({ ...base, canCheck: false })).toBe(false);
    expect(shouldCheckUpdateOnWake({ ...base, inFlight: true })).toBe(false);
    expect(shouldCheckUpdateOnWake({ ...base, lastCheckedAt: base.now - WAKE_UPDATE_COOLDOWN_MS + 1 })).toBe(false);
    expect(shouldCheckUpdateOnWake({ ...base, lastCheckedAt: base.now - WAKE_UPDATE_COOLDOWN_MS })).toBe(true);
  });
});

describe("skin update outcome classification", () => {
  it("reports update-ready when installed version is newer, even if active POST failed", () => {
    const out = classifySkinUpdate({
      currentVersion: "0.10.1",
      installedVersion: "0.10.2",
      updateError: { status: 403, message: "Forbidden" },
    });
    expect(out.status).toBe("update-ready");
    expect(out.installedVersion).toBe("0.10.2");
  });

  it("reports up-to-date when versions match and no error occurred", () => {
    const out = classifySkinUpdate({
      currentVersion: "0.10.1",
      installedVersion: "0.10.1",
      updateResponse: { results: [{ item: "crema", status: "alreadyCurrent" }] },
    });
    expect(out.status).toBe("up-to-date");
  });

  it("reports restricted on 401/403 and unsupported on 404/501", () => {
    expect(classifySkinUpdate({ currentVersion: "0.10.1", installedVersion: "0.10.1", updateError: { status: 403 } }).status).toBe("restricted");
    expect(classifySkinUpdate({ currentVersion: "0.10.1", installedVersion: "0.10.1", updateError: { status: 401 } }).status).toBe("restricted");
    expect(classifySkinUpdate({ currentVersion: "0.10.1", installedVersion: "0.10.1", updateError: { status: 404 } }).status).toBe("unsupported");
  });

  it("surfaces per-skin failure from Decaid results", () => {
    const out = classifySkinUpdate({
      currentVersion: "0.10.1",
      installedVersion: "0.10.1",
      updateResponse: { results: [{ item: "crema", status: "failed", error: "GitHub rate limit reached" }] },
    });
    expect(out.status).toBe("failed");
    expect(out.message).toContain("GitHub rate limit");
  });
});

describe("Decaid scale and tablet power settings validation", () => {
  it("converts minutes since midnight to HH:MM and back within 0..1439", () => {
    expect(minutesToTime(0)).toBe("00:00");
    expect(minutesToTime(420)).toBe("07:00");
    expect(minutesToTime(1320)).toBe("22:00");
    expect(minutesToTime(1439)).toBe("23:59");
    expect(minutesToTime(-1)).toBeNull();
    expect(minutesToTime(1440)).toBeNull();
    expect(minutesToTime(12.5)).toBeNull();
    expect(minutesToTime("420")).toBeNull();

    expect(timeToMinutes("00:00")).toBe(0);
    expect(timeToMinutes("07:00")).toBe(420);
    expect(timeToMinutes("22:00")).toBe(1320);
    expect(timeToMinutes("23:59")).toBe(1439);
    expect(timeToMinutes("24:00")).toBeNull();
    expect(timeToMinutes("12:60")).toBeNull();
    expect(timeToMinutes("7:00")).toBeNull();
    expect(timeToMinutes("")).toBeNull();
  });

  it("validates boolean, enum, and minute-range settings strictly", () => {
    for (const key of [
      "stopHotWaterAtWeight",
      "blockOnNoScale",
      "blockTareDuringShot",
      "nightModeEnabled",
      "keepAwake",
      "lowBatteryBrightnessLimit",
    ]) {
      expect(validateDecaidSetting(key, true)).toEqual({ ok: true, patch: { [key]: true } });
      expect(validateDecaidSetting(key, false)).toEqual({ ok: true, patch: { [key]: false } });
      expect(validateDecaidSetting(key, "true").ok).toBe(false);
      expect(validateDecaidSetting(key, 1).ok).toBe(false);
    }

    for (const mode of SCALE_POWER_MODES) {
      expect(validateDecaidSetting("scalePowerMode", mode)).toEqual({ ok: true, patch: { scalePowerMode: mode } });
    }
    expect(validateDecaidSetting("scalePowerMode", "sleep").ok).toBe(false);

    for (const mode of CHARGING_MODES) {
      expect(validateDecaidSetting("chargingMode", mode)).toEqual({ ok: true, patch: { chargingMode: mode } });
    }
    expect(validateDecaidSetting("chargingMode", "fast").ok).toBe(false);

    expect(validateDecaidSetting("nightModeSleepTime", NIGHT_MINUTE_MIN)).toEqual({ ok: true, patch: { nightModeSleepTime: 0 } });
    expect(validateDecaidSetting("nightModeMorningTime", NIGHT_MINUTE_MAX)).toEqual({ ok: true, patch: { nightModeMorningTime: 1439 } });
    expect(validateDecaidSetting("nightModeSleepTime", -1).ok).toBe(false);
    expect(validateDecaidSetting("nightModeMorningTime", 1440).ok).toBe(false);
    expect(validateDecaidSetting("nightModeSleepTime", 420.5).ok).toBe(false);
    expect(validateDecaidSetting("nightModeSleepTime", NaN).ok).toBe(false);

    // Rejects unrelated or extension-gated Decaid keys
    expect(validateDecaidSetting("automaticUpdateCheck", true).ok).toBe(false);
    expect(validateDecaidSetting("defaultSkinId", "other").ok).toBe(false);
    expect(validateDecaidSetting("unknownKey", true).ok).toBe(false);
  });

  it("formats read-only chargingState cleanly", () => {
    expect(formatChargingState({ batteryPercent: 31, usbChargerOn: true, nightModeEnabled: false, currentPhase: "inactive", isEmergency: false }))
      .toBe("31% · USB charger on");
    expect(formatChargingState({ batteryPercent: 52, usbChargerOn: false, nightModeEnabled: true, currentPhase: "sleeping", isEmergency: false }))
      .toBe("52% · USB charger off · night hold");
    expect(formatChargingState({ batteryPercent: 12, usbChargerOn: true, isEmergency: true }))
      .toBe("12% · emergency charging");
    expect(formatChargingState(null)).toBeNull();
    expect(formatChargingState({})).toBeNull();
  });
});
