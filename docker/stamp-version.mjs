// Writes Crema's version into the web app's index.html, where Settings reads it.
// The source copy carries none, so each way of shipping the app stamps its own:
// scripts/package-skin.mjs for the tablet's ZIP, and the Dockerfile for the phone page.
//
//   node docker/stamp-version.mjs skin/index.html
import { readFileSync, writeFileSync } from "node:fs";
import { fileURLToPath } from "node:url";

export const versionMeta = (version) => `<meta name="crema-version" content="${version}">`;

/** The page with this version in its head, replacing any it already had. */
export function stampVersion(html, version) {
  const clean = html.replace(/<meta name="crema-version"[^>]*>\n?/g, "");
  if (!clean.includes("</head>")) throw new Error("index.html has no </head> to put Crema's version in");
  return clean.replace("</head>", () => `${versionMeta(version)}\n</head>`);
}

export function stampFile(file, version) {
  writeFileSync(file, stampVersion(readFileSync(file, "utf8"), version));
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const { version } = JSON.parse(readFileSync("package.json", "utf8"));
  stampFile(process.argv[2], version);
  console.log(`${process.argv[2]} is version ${version}`);
}
