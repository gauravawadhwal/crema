import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { rulesReviewResult } from "../../../server/recommend/review-local.js";
import { appendJournal, privateDirectory, readJson, writeJson } from "../files.js";
import { buildRequests, type Dataset, type Snapshot } from "../requests.js";
import type { ReviewRecord } from "../runner.js";

export const fixtureSnapshot = () => readJson<Snapshot>(fileURLToPath(new URL("./decaid.json", import.meta.url)));

export function fixtureReviews(dataset: Dataset): ReviewRecord[] {
  return dataset.usable.flatMap(({ shot, request }) => {
    const { fullTrace, ...input } = request;
    return ["terra", "luna", "sol", "gemini", "sonnet"].map(writer => {
      const review = rulesReviewResult(input, fullTrace);
      review.sourceDetails = { provider: "codex-cli", model: `fixture-${writer}`, reasoningEffort: "medium" };
      return {
        kind: "review", shotId: shot.id, writer, reviewId: `${shot.id}-${writer}`,
        provenance: { provider: "codex-cli", model: `fixture-${writer}`, effort: "medium", cliVersion: "fixture 1",
          reviewVersion: 4, pipelineRevision: "fixture" },
        status: "ready", latencyMs: 0, stages: [], review,
      };
    });
  });
}

if (import.meta.main) {
  const dir = privateDirectory(process.argv[2] ?? "");
  const dataset = await buildRequests(fixtureSnapshot());
  writeJson(join(dir, "requests.json"), dataset);
  for (const review of fixtureReviews(dataset)) appendJournal(join(dir, "run.jsonl"), review);
}
