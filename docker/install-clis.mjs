// Fetches the AI command-line tools named in AI_CLIS (Claude Code, Codex) into the /data
// volume when the container starts. They aren't part of the image: Claude Code's licence
// doesn't let anyone pass copies on, and most people need one of them or neither.
//
//   AI_CLIS="@anthropic-ai/claude-code @openai/codex"
//
// They're fetched again when AI_CLIS changes or a new Crema release starts. If that fails,
// the ones already there stay in use. To fetch them again by hand:
//   docker compose exec crema node docker/install-clis.mjs --force
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const PACKAGE = /^(@[a-z0-9][a-z0-9._-]*\/)?[a-z0-9][a-z0-9._-]*(@[a-z0-9^~][a-z0-9._^~-]*)?$/i;

/** npm package names, with an optional version. Anything else (an option, a URL, a path) is refused. */
export function parseClis(value = "") {
  const names = value.split(/[\s,]+/).filter(Boolean);
  const bad = names.find((name) => !PACKAGE.test(name));
  if (bad) throw new Error(`AI_CLIS has "${bad}", which isn't an npm package name`);
  return names;
}

/** What npm and the packages' install scripts get to see: never Crema's keys or tokens. */
export function installEnv(env) {
  const keep = /^(PATH|HOME|LANG|TZ|(HTTPS?|NO|ALL)_PROXY|NODE_EXTRA_CA_CERTS|SSL_CERT_FILE|NPM_CONFIG_REGISTRY)$/i;
  return Object.fromEntries(Object.entries(env).filter(([key]) => keep.test(key)));
}

export function installClis({ value, version, root, force = false, env = process.env, log = console.log }) {
  const names = parseClis(value);
  if (!names.length) return "none";
  const current = path.join(root, "current"), next = path.join(root, "next"), old = path.join(root, "old");
  const stamp = JSON.stringify({ names, crema: version });
  const installed = existsSync(path.join(current, "stamp.json")) ? readFileSync(path.join(current, "stamp.json"), "utf8") : null;
  if (installed === stamp && !force) { log(`AI tools ready: ${names.join(", ")}`); return "kept"; }

  log(`Fetching the AI tools: ${names.join(", ")}`);
  for (const dir of [next, old]) rmSync(dir, { recursive: true, force: true });
  mkdirSync(next, { recursive: true });
  writeFileSync(path.join(next, "package.json"), "{}");
  const npm = spawnSync("npm", ["install", "--no-audit", "--no-fund", "--no-update-notifier", "--loglevel=error", "--cache", path.join(next, "cache"), "--", ...names],
    { cwd: next, env: installEnv(env), encoding: "utf8", timeout: 15 * 60_000 });
  if (npm.status !== 0) {
    rmSync(next, { recursive: true, force: true });
    throw new Error((npm.stderr || npm.error?.message || "npm failed").trim().slice(0, 1000));
  }
  rmSync(path.join(next, "cache"), { recursive: true, force: true });
  writeFileSync(path.join(next, "stamp.json"), stamp);
  if (existsSync(current)) renameSync(current, old);
  renameSync(next, current);
  rmSync(old, { recursive: true, force: true });
  log(`AI tools ready: ${names.join(", ")}`);
  return "installed";
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  try {
    const { version } = JSON.parse(readFileSync(new URL("../package.json", import.meta.url), "utf8"));
    installClis({ value: process.env.AI_CLIS, version, root: "/data/cli", force: process.argv.includes("--force") });
  } catch (e) {
    console.error(`Couldn't fetch the AI tools, so any already in /data stay in use: ${e.message}`);
    process.exitCode = 1;
  }
}
