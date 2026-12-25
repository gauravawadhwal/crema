import { expect, test } from "vitest";
import { releaseVersion } from "../scripts/release-version.mjs";

const there = { tags: ["v0.9.0", "v0.15.0", "v0.16.0", "v0.17.0-beta.1"], releases: ["v0.9.0", "v0.15.0", "v0.16.0", "v0.17.0-beta.1"] };
const button = (input: string, more = {}) => releaseVersion({ event: "workflow_dispatch", ref: "refs/heads/main", input, ...there, ...more });
const push = (tag: string, more = {}) => releaseVersion({ event: "push", ref: `refs/tags/${tag}`, ...there, tags: [...there.tags, tag], ...more });

test("the button takes a version with or without the v", () => {
  expect(button("0.16.1")).toEqual({ number: "0.16.1", tag: "v0.16.1" });
  expect(button(" v0.17.0 ")).toEqual({ number: "0.17.0", tag: "v0.17.0" });
  expect(button("1.0.0-rc.1").tag).toBe("v1.0.0-rc.1");
  expect(button("0.1.0", { tags: [], releases: [] }).tag).toBe("v0.1.0");
});

test("the button releases main only", () => {
  expect(() => button("0.16.1", { ref: "refs/heads/feat/x" })).toThrow(/come from main/);
  expect(() => button("0.16.1", { ref: "refs/tags/v0.16.0" })).toThrow(/come from main/);
});

test("neither way takes something that isn't a version", () => {
  for (const bad of ["", "0.16", "latest", "0.16.1; echo hi", "0.16.1\nnumber=9.9.9", "vv0.16.1"]) expect(() => button(bad)).toThrow(/isn't a version/);
  expect(() => push("v1")).toThrow(/isn't a version/);
});

test("a version is released once, whichever way came first", () => {
  expect(() => button("0.16.0")).toThrow("v0.16.0 is already released");
  expect(() => push("v0.16.0")).toThrow("v0.16.0 is already released");
  expect(() => button("0.16.1", { tags: [...there.tags, "v0.16.1"] })).toThrow("v0.16.1 already has a tag");
});

test("the button refuses a version that isn't newer; a pushed tag still can be", () => {
  expect(() => button("0.1.61")).toThrow("v0.1.61 isn't newer than v0.16.0");
  expect(push("v0.15.1")).toEqual({ number: "0.15.1", tag: "v0.15.1" });
});
