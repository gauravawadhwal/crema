// Decides which version a release run publishes, before anything is built. Prints it as
// `number=` and `tag=` lines for the workflow. A release starts one of two ways:
//   - a version tag pushed from a computer (git push origin v0.1.0)
//   - the Run workflow button on GitHub, which gives the version as VERSION_INPUT
// A version can be released once, whichever way comes first.
import { execFileSync } from "node:child_process";
import path from "node:path";
import { fileURLToPath } from "node:url";

const VERSION = /^\d+\.\d+\.\d+(-[0-9A-Za-z.-]+)?$/;
const parts = (version) => version.split("-")[0].split(".").map(Number);
const newer = (a, b) => { const [x, y] = [parts(a), parts(b)]; const i = [0, 1, 2].find((n) => x[n] !== y[n]); return i !== undefined && x[i] > y[i]; };

/** tags and releases are the tag names already there, such as ["v0.16.0"]. */
export function releaseVersion({ event, ref, input = "", tags, releases }) {
  const button = event === "workflow_dispatch";
  if (button && ref !== "refs/heads/main") throw new Error("Releases come from main. Pick main under Use workflow from, and run it again");
  const number = (button ? input.trim() : ref.replace(/^refs\/tags\//, "")).replace(/^v/, "");
  if (!VERSION.test(number)) throw new Error(`"${number}" isn't a version like 0.1.0`);
  const tag = `v${number}`;
  if (releases.includes(tag)) throw new Error(`${tag} is already released`);
  if (button) {
    if (tags.includes(tag)) throw new Error(`${tag} already has a tag. Use the next version`);
    // A mistyped number would otherwise become the newest release, or take servers back to an old one.
    const newest = tags.map((t) => t.replace(/^v/, "")).filter((t) => /^\d+\.\d+\.\d+$/.test(t)).reduce((a, b) => (a && !newer(b, a) ? a : b), null);
    if (newest && !newer(number, newest)) throw new Error(`${tag} isn't newer than v${newest}`);
  }
  return { number, tag };
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const repo = process.env.GITHUB_REPOSITORY;
  const list = (api, jq) => execFileSync("gh", ["api", "--paginate", `repos/${repo}/${api}`, "--jq", jq], { encoding: "utf8" }).split("\n").filter(Boolean);
  try {
    const { number, tag } = releaseVersion({
      event: process.env.GITHUB_EVENT_NAME, ref: process.env.GITHUB_REF, input: process.env.VERSION_INPUT,
      tags: list("git/matching-refs/tags/v", '.[].ref | sub("^refs/tags/"; "")'),
      releases: list("releases?per_page=100", ".[].tag_name"),
    });
    console.log(`number=${number}\ntag=${tag}`);
  } catch (e) {
    console.error(`::error::${e.message.replace(/\n/g, " ")}`);
    process.exitCode = 1;
  }
}
