import { chmodSync, existsSync, mkdtempSync, mkdirSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, expect, test } from "vitest";
import { installClis, installEnv, parseClis } from "../docker/install-clis.mjs";

let dir: string, root: string, env: NodeJS.ProcessEnv;
const log = () => {};

// A stand-in npm: records what it was given and installs a file, or fails when told to.
beforeEach(() => {
  dir = mkdtempSync(path.join(tmpdir(), "crema-clis-"));
  root = path.join(dir, "cli");
  mkdirSync(path.join(dir, "bin"));
  writeFileSync(path.join(dir, "bin", "npm"), `#!/bin/sh
echo "$@" >> "${dir}/calls"
env > "${dir}/env"
[ -e "${dir}/broken" ] && { echo "registry is down" >&2; exit 1; }
mkdir -p node_modules/.bin && echo "$@" > node_modules/.bin/claude
`);
  chmodSync(path.join(dir, "bin", "npm"), 0o755);
  env = { PATH: `${path.join(dir, "bin")}:${process.env.PATH}`, HOME: dir, CLAUDE_CODE_OAUTH_TOKEN: "secret-token", GEMINI_API_KEY: "secret-key" };
});
afterEach(() => rmSync(dir, { recursive: true, force: true }));

const calls = () => (existsSync(path.join(dir, "calls")) ? readFileSync(path.join(dir, "calls"), "utf8").trim().split("\n").length : 0);
const install = (value: string | undefined, version = "0.16.1", force = false) => installClis({ value, version, root, force, env, log });

test("takes package names and versions, and nothing npm would read another way", () => {
  expect(parseClis("@anthropic-ai/claude-code @openai/codex@0.180.0")).toEqual(["@anthropic-ai/claude-code", "@openai/codex@0.180.0"]);
  expect(parseClis("  ")).toEqual([]);
  for (const bad of ["--registry=http://x", "https://x/y.tgz", "../here", "git+ssh://x", "a;b"]) expect(() => parseClis(bad)).toThrow(/isn't an npm package name/);
});

test("npm never sees Crema's keys", () => {
  expect(Object.keys(installEnv(env)).sort()).toEqual(["HOME", "PATH"]);
  install("@anthropic-ai/claude-code");
  expect(readFileSync(path.join(dir, "env"), "utf8")).not.toMatch(/secret-/);
});

test("fetches once, then again for a new release, a changed list or on request", () => {
  expect(install(undefined)).toBe("none");
  expect(install("@anthropic-ai/claude-code")).toBe("installed");
  expect(install("@anthropic-ai/claude-code")).toBe("kept");
  expect(calls()).toBe(1);
  expect(install("@anthropic-ai/claude-code", "0.17.0")).toBe("installed");
  expect(install("@openai/codex", "0.17.0")).toBe("installed");
  expect(install("@openai/codex", "0.17.0", true)).toBe("installed");
  expect(calls()).toBe(4);
  expect(readdirSync(root)).toEqual(["current"]);
});

test("a failed fetch keeps the tools already there, and the next start tries again", () => {
  install("@anthropic-ai/claude-code");
  writeFileSync(path.join(dir, "broken"), "");
  expect(() => install("@anthropic-ai/claude-code", "0.17.0")).toThrow("registry is down");
  expect(existsSync(path.join(root, "current/node_modules/.bin/claude"))).toBe(true);
  rmSync(path.join(dir, "broken"));
  expect(install("@anthropic-ai/claude-code", "0.17.0")).toBe("installed");
});
