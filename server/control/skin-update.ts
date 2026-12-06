/**
 * Pure logic for checking whether Decaid has installed a newer release of the
 * Crema skin, deciding when a machine wake should trigger a quiet check, and
 * classifying the outcome for the UI. Bundled into skin/engine.js.
 */

export interface Semver {
  major: number;
  minor: number;
  patch: number;
  pre: Array<number | string>;
}

const SEMVER_RE = /^v?(\d+)\.(\d+)\.(\d+)(?:-([0-9A-Za-z.-]+))?(?:\+[0-9A-Za-z.-]+)?$/;
const ACTIVE_OP_STATES = new Set([
  "espresso",
  "steam",
  "hotWater",
  "flush",
  "steamRinse",
  "cleaning",
  "descaling",
  "fwUpgrade",
]);

/** Parses a semantic version string (optional leading `v`, optional pre-release/build). */
export function parseSemver(raw: unknown): Semver | null {
  if (typeof raw !== "string") return null;
  const m = raw.trim().match(SEMVER_RE);
  if (!m) return null;
  const major = Number(m[1]);
  const minor = Number(m[2]);
  const patch = Number(m[3]);
  if (!Number.isSafeInteger(major) || !Number.isSafeInteger(minor) || !Number.isSafeInteger(patch)) return null;
  const pre = m[4]
    ? m[4].split(".").map((part) => (/^\d+$/.test(part) ? Number(part) : part))
    : [];
  if (pre.some((part) => part === "")) return null;
  return { major, minor, patch, pre };
}

/** Standard SemVer 2.0.0 comparison: -1 if a < b, 0 if equal, 1 if a > b, null if either is unparseable. */
export function compareVersions(a: unknown, b: unknown): -1 | 0 | 1 | null {
  const va = parseSemver(a);
  const vb = parseSemver(b);
  if (!va || !vb) return null;
  for (const [x, y] of [[va.major, vb.major], [va.minor, vb.minor], [va.patch, vb.patch]] as const) {
    if (x !== y) return x < y ? -1 : 1;
  }
  if (!va.pre.length && !vb.pre.length) return 0;
  if (!va.pre.length) return 1;
  if (!vb.pre.length) return -1;
  const len = Math.max(va.pre.length, vb.pre.length);
  for (let i = 0; i < len; i++) {
    const x = va.pre[i];
    const y = vb.pre[i];
    if (x === undefined) return -1;
    if (y === undefined) return 1;
    if (x === y) continue;
    if (typeof x === "number" && typeof y === "number") return x < y ? -1 : 1;
    if (typeof x === "number") return -1;
    if (typeof y === "number") return 1;
    return x < y ? -1 : 1;
  }
  return 0;
}

/** True only when both versions are valid semver and installed is strictly newer than current. */
export function isNewerVersion(installed: unknown, current: unknown): boolean {
  return compareVersions(installed, current) === 1;
}

export const WAKE_UPDATE_COOLDOWN_MS = 60_000;

/**
 * Decides whether a machine state transition should trigger a quiet skin update
 * check. Fires only on a transition out of `sleeping` into a non-active state,
 * when update checks are supported, none is in flight, and cooldown has elapsed.
 */
export function shouldCheckUpdateOnWake(input: {
  prevState?: string | null;
  state?: string | null;
  canCheck: boolean;
  inFlight: boolean;
  lastCheckedAt: number;
  now: number;
  cooldownMs?: number;
}): boolean {
  if (!input.canCheck || input.inFlight) return false;
  if (input.prevState !== "sleeping") return false;
  if (!input.state || input.state === "sleeping" || input.state === "unknown") return false;
  if (ACTIVE_OP_STATES.has(input.state)) return false;
  const cooldown = input.cooldownMs ?? WAKE_UPDATE_COOLDOWN_MS;
  if (input.lastCheckedAt > 0 && input.now - input.lastCheckedAt < cooldown) return false;
  return true;
}

export interface SkinUpdateResultItem {
  item?: string;
  status?: string;
  error?: string;
}

export interface SkinUpdateOutcome {
  status: "update-ready" | "up-to-date" | "restricted" | "unsupported" | "failed" | "unknown";
  currentVersion: string | null;
  installedVersion: string | null;
  message: string;
}

/** Normalizes an optional version string without inventing one. */
function cleanVersion(v: unknown): string | null {
  if (typeof v !== "string") return null;
  const trimmed = v.trim().replace(/^v/i, "");
  return trimmed || null;
}

/**
 * Classifies the combined result of POST /api/v1/webui/skins/update and
 * GET /api/v1/webui/skins/crema into a single UI outcome. If Decaid already has
 * a newer version installed on disk, update-ready takes precedence even when
 * the active update trigger was restricted or unavailable.
 */
export function classifySkinUpdate(input: {
  currentVersion?: unknown;
  installedVersion?: unknown;
  updateResponse?: { results?: SkinUpdateResultItem[] } | null;
  updateError?: { status?: number; message?: string } | null;
  skinId?: string;
}): SkinUpdateOutcome {
  const currentVersion = cleanVersion(input.currentVersion);
  const installedVersion = cleanVersion(input.installedVersion);
  const skinId = (input.skinId ?? "crema").toLowerCase();

  if (installedVersion && currentVersion && isNewerVersion(installedVersion, currentVersion)) {
    return {
      status: "update-ready",
      currentVersion,
      installedVersion,
      message: `Crema v${installedVersion} is installed. Reload to use it.`,
    };
  }

  if (input.updateError) {
    const code = Number(input.updateError.status ?? 0);
    if (code === 401 || code === 403) {
      return {
        status: "restricted",
        currentVersion,
        installedVersion,
        message: "Decaid blocked the update check from this page. Open Decaid on the tablet to check for updates.",
      };
    }
    if (code === 404 || code === 405 || code === 501) {
      return {
        status: "unsupported",
        currentVersion,
        installedVersion,
        message: "This version of Decaid doesn't support in-app skin update checks.",
      };
    }
    return {
      status: "failed",
      currentVersion,
      installedVersion,
      message: input.updateError.message?.trim() || "Couldn't check for updates.",
    };
  }

  const results = Array.isArray(input.updateResponse?.results) ? input.updateResponse.results : [];
  const cremaEntry = results.find((r) => typeof r?.item === "string" && r.item.toLowerCase().includes(skinId));
  if (cremaEntry?.status === "failed") {
    return {
      status: "failed",
      currentVersion,
      installedVersion,
      message: cremaEntry.error?.trim() || "Couldn't check for updates.",
    };
  }

  if (!currentVersion || !installedVersion) {
    return {
      status: "unknown",
      currentVersion,
      installedVersion,
      message: installedVersion
        ? `Crema v${installedVersion} is installed on Decaid.`
        : "Update check finished, but the installed version isn't reported.",
    };
  }

  return {
    status: "up-to-date",
    currentVersion,
    installedVersion,
    message: `Crema v${currentVersion} is up to date.`,
  };
}
