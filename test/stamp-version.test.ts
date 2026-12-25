import { readFileSync } from "node:fs";
import { expect, test } from "vitest";
import { stampVersion, versionMeta } from "../docker/stamp-version.mjs";

const page = readFileSync("skin/index.html", "utf8");
const count = (html: string) => html.match(/name="crema-version"/g)?.length ?? 0;

test("puts the version in the page's head, once, and changes nothing else", () => {
  expect(count(page)).toBe(0);
  const out = stampVersion(page, "1.2.3");
  expect(out).toContain(`${versionMeta("1.2.3")}\n</head>`);
  expect(out.replace(`${versionMeta("1.2.3")}\n`, "")).toBe(page);
});

test("a second stamp replaces the first", () => {
  const out = stampVersion(stampVersion(page, "1.2.3"), "1.2.4");
  expect(count(out)).toBe(1);
  expect(out).toContain(versionMeta("1.2.4"));
});

test("stops instead of shipping a page with no version", () => {
  expect(() => stampVersion("<html><body></body></html>", "1.2.3")).toThrow(/no <\/head>/);
});

test("the server image is built with the version in its page", () => {
  expect(readFileSync("Dockerfile", "utf8")).toMatch(/COPY skin \.\/skin\n(?:#.*\n)*RUN node docker\/stamp-version\.mjs skin\/index\.html/);
});
