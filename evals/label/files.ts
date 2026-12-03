import { randomUUID } from "node:crypto";
import { chmodSync, closeSync, constants, existsSync, fsyncSync, lstatSync, mkdirSync, openSync, readFileSync, readSync, realpathSync, renameSync, statSync, unlinkSync, writeFileSync } from "node:fs";
import { dirname, isAbsolute, relative, resolve, sep } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { fileURLToPath } from "node:url";

const repo = realpathSync(fileURLToPath(new URL("../../", import.meta.url)));

export function privateDirectory(path: string) {
  if (!isAbsolute(path)) throw new Error("Use an absolute data directory outside the checkout");
  function assertOutside(location: string) {
    const rel = relative(repo, location);
    if (rel === "" || (!rel.startsWith(`..${sep}`) && rel !== ".." && !isAbsolute(rel))) {
      throw new Error("Use a data directory outside the checkout");
    }
  }
  let existing = resolve(path);
  while (!existsSync(existing)) existing = dirname(existing);
  assertOutside(resolve(realpathSync(existing), relative(existing, path)));
  mkdirSync(path, { recursive: true, mode: 0o700 });
  const dir = realpathSync(path);
  assertOutside(dir);
  const info = statSync(dir);
  if (!info.isDirectory() || info.uid !== process.getuid?.() || (info.mode & 0o077)) {
    throw new Error("Use a data directory you own with permissions 0700");
  }
  return dir;
}

export function readJson<T>(path: string): T {
  return JSON.parse(readFileSync(path, "utf8")) as T;
}

function syncDirectory(file: string) {
  const fd = openSync(dirname(file), "r");
  try { fsyncSync(fd); } finally { closeSync(fd); }
}

export function writeJson(file: string, value: unknown) {
  const temp = `${file}.${randomUUID()}.tmp`;
  const fd = openSync(temp, "wx", 0o600);
  try {
    writeFileSync(fd, JSON.stringify(value) + "\n");
    fsyncSync(fd);
    closeSync(fd);
    renameSync(temp, file);
    syncDirectory(file);
  } finally {
    if (existsSync(temp)) {
      try { closeSync(fd); } catch { /* Closed before rename. */ }
      unlinkSync(temp);
    }
  }
}

export function readJournal<T>(file: string): T[] {
  if (!existsSync(file)) return [];
  const contents = readFileSync(file, "utf8");
  // An unterminated record may be a partial write from a crash. Keep its bytes
  // for audit and ignore it now and after the next append.
  const lines = contents.split("\n").slice(0, -1);
  return lines.flatMap(line => line.endsWith("\r") || !line ? [] : [JSON.parse(line) as T]);
}

export function appendJournal(file: string, value: unknown) {
  const existing = existsSync(file);
  const fd = openSync(file, constants.O_RDWR | constants.O_CREAT | constants.O_APPEND | constants.O_NOFOLLOW, 0o600);
  try {
    const size = lstatSync(file).size;
    if (size) {
      const last = Buffer.alloc(1);
      // O_APPEND applies to writes only.
      readSync(fd, last, 0, 1, size - 1);
      if (last[0] !== 10) writeFileSync(fd, "\r\n");
    }
    chmodSync(file, 0o600);
    writeFileSync(fd, JSON.stringify(value) + "\n");
    fsyncSync(fd);
    if (!existing) syncDirectory(file);
  } finally { closeSync(fd); }
}

// SQLite supplies a process-scoped lock and releases it on exit or crash.
export function lockWriter(file: string) {
  const db = new DatabaseSync(file, { timeout: 0 });
  try {
    chmodSync(file, 0o600);
    db.exec("BEGIN EXCLUSIVE");
  } catch (error) {
    db.close();
    if ((error as { errcode?: number }).errcode === 5) throw new Error("This directory already has an active writer");
    throw error;
  }
  return () => db.close();
}
