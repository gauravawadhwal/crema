import { createHash } from "node:crypto";
import { join } from "node:path";
import { performance } from "node:perf_hooks";
import { z } from "zod";
import type { StructuredRequest, Usage } from "../../server/llm/types.js";
import { reviewShot } from "../../server/recommend/review.js";
import { SHOT_REVIEW_VERSION, type CoachReviewResult } from "../../server/recommend/review-types.js";
import { evalProviderChain, type EvalProvider } from "../lib/providers.js";
import { vendorOf, type CliPin } from "../lib/iteration/providers.js";
import { type Meter, type Vendor } from "../lib/iteration/runtime.js";
import { appendJournal, readJournal } from "./files.js";
import type { RequestRecord } from "./requests.js";

type CallVendor = Vendor;
type Stage = "CurveNarrative" | "ReviewNotes";
type MeterCall = Pick<Meter, "call">;
export type Windows = Awaited<ReturnType<ReturnType<typeof import("../lib/iteration/providers.js").makeQuotaReader>>>;

const CAPS = { codex: 170, agy: 60, claude: 50 };
const WEEKLY_CHANGE = { codex: 12, agy: 100, claude: 6 };
const SESSION_FLOOR = { codex: 0, agy: 0, claude: 25 };

type Result = { raw: unknown; usage?: Usage };
type Call =
  | { kind: "start"; key: string; attempt: number; vendor: CallVendor; at: string }
  | { kind: "success"; key: string; attempt: number; latencyMs: number; result: Result }
  | { kind: "error"; key: string; attempt: number; latencyMs: number; reason: string };
type Quota = { kind: "quota"; vendor: CallVendor; windows: Windows; at: string; weeklyUsed: number };
type Binding = { kind: "binding"; revision: string; input: string };

export const ClaudeContinuation = z.strictObject({
  id: z.string().regex(/^[a-z0-9-]+$/),
  priorCalls: z.number().int().nonnegative(),
  additionalCalls: z.number().int().min(1).max(CAPS.claude),
  sessionFloor: z.number().int().min(0).max(99),
});
export type ClaudeContinuation = z.infer<typeof ClaudeContinuation>;
type Grant = { kind: "claude-continuation"; at: string; budget: ClaudeContinuation };

export type ReviewProvenance = Omit<CliPin, "binary" | "maxCallTokens" | "tier"> & {
  reviewVersion: number;
  pipelineRevision: string;
};

export interface ReviewRecord {
  kind: "review";
  shotId: string;
  writer: string;
  reviewId: string;
  provenance: ReviewProvenance;
  status: "ready" | "unavailable";
  reason?: string;
  latencyMs: number;
  stages: { stage: Stage; usage: Usage | null; latencyMs: number; attempts: number }[];
  review?: CoachReviewResult;
}

type Entry = Call | Quota | ReviewRecord | Binding | Grant;
const at = () => new Date().toISOString();
const hash = (value: unknown) => createHash("sha256").update(JSON.stringify(value)).digest("hex");
export const readRun = (dir: string) => readJournal<Entry>(join(dir, "run.jsonl"));

class Limit extends Error {}

// All journal mutations are synchronous. Per-vendor waves are independent
// and each call reserves its place on disk before any subprocess can start.
export class ReviewRun {
  private readonly path: string;
  readonly entries: Entry[];
  private activeGrant?: Grant;
  constructor(dir: string, readonly revision: string, input: unknown) {
    this.path = join(dir, "run.jsonl");
    this.entries = readRun(dir);
    const signature = hash(input);
    const previous = this.entries.find(entry => entry.kind === "binding");
    if (previous && (previous.revision !== revision || previous.input !== signature)) {
      throw new Error("Review source or captured requests changed since this run started");
    }
    if (!previous) this.append({ kind: "binding", revision, input: signature });
  }

  private append(entry: Entry) {
    appendJournal(this.path, entry);
    this.entries.push(entry);
  }

  attempts(vendor: CallVendor) {
    return this.entries.filter(entry => entry.kind === "start" && entry.vendor === vendor).length;
  }

  useClaudeContinuation(budget: ClaudeContinuation) {
    const previous = this.entries.find((entry): entry is Grant => entry.kind === "claude-continuation");
    if (previous && hash(previous.budget) !== hash(budget)) throw new Error("The authorized Claude budget differs from the journal");
    if (!previous && this.attempts("claude") !== budget.priorCalls) throw new Error("The Claude attempt count differs from the authorization");
    this.activeGrant = previous ?? { kind: "claude-continuation", at: at(), budget };
    if (!previous) this.append(this.activeGrant);
  }

  ceiling(vendor: CallVendor) {
    if (vendor !== "claude" || !this.activeGrant) return CAPS[vendor];
    const { priorCalls, additionalCalls } = this.activeGrant.budget;
    return priorCalls + additionalCalls;
  }

  private currentRound(vendor: CallVendor) {
    return vendor === "claude" && this.activeGrant ? this.entries.slice(this.entries.indexOf(this.activeGrant) + 1) : this.entries;
  }

  claudeFinished(shotId: string, writer: string) {
    const matches = (entry: Entry): entry is ReviewRecord => entry.kind === "review" && entry.shotId === shotId &&
      entry.writer === writer && entry.provenance.provider === "claude-cli";
    return this.entries.some(entry => matches(entry) && entry.status === "ready") ||
      this.currentRound("claude").some(matches);
  }

  quota(vendor: CallVendor, windows: Windows) {
    if (vendor === "claude" && !this.activeGrant && this.entries.some(entry => entry.kind === "claude-continuation")) {
      throw new Limit("Supply the authorized Claude continuation to resume");
    }
    const previous = this.currentRound(vendor).findLast((entry): entry is Quota => entry.kind === "quota" && entry.vendor === vendor);
    const weekly = windows.filter(window => window.kind === "weekly");
    const previousWeekly = previous?.windows.filter(window => window.kind === "weekly") ?? [];
    if (previous && weekly.some(window => {
      const old = previousWeekly.find(other => other.id === window.id);
      if (!old) return true;
      if (!old.resetsAt) return old.percentRemaining < 100 && !!window.resetsAt;
      return !window.resetsAt || Math.abs(Date.parse(old.resetsAt) - Date.parse(window.resetsAt)) > 1000;
    })) throw new Limit("Weekly quota window changed during this dataset");
    const delta = Math.max(0, ...weekly.map(window => {
      const old = previousWeekly.find(other => other.id === window.id);
      return (old?.percentRemaining ?? window.percentRemaining) - window.percentRemaining;
    }));
    const weeklyUsed = (previous?.weeklyUsed ?? 0) + delta;
    this.append({ kind: "quota", vendor, windows, at: at(), weeklyUsed });
    const reserve = 1;
    const floor = vendor === "claude" ? this.activeGrant?.budget.sessionFloor ?? SESSION_FLOOR.claude : SESSION_FLOOR[vendor];
    if (!weekly.length || weeklyUsed >= WEEKLY_CHANGE[vendor] - reserve ||
        windows.some(window => window.percentRemaining <= reserve + (window.kind === "session" ? floor : 0))) {
      throw new Limit("Quota ceiling or reserve reached");
    }
  }

  private stage(key: string) {
    const events = this.entries.filter((event): event is Call => "key" in event && event.key === key);
    return {
      started: events.filter(event => event.kind === "start").length,
      result: events.findLast((event): event is Extract<Call, { kind: "success" }> => event.kind === "success"),
      errors: events.filter(event => event.kind === "error"),
    };
  }

  async review(record: RequestRecord, writer: string, pin: CliPin,
    makeProvider: (meter: MeterCall) => EvalProvider, callLimit = this.ceiling(vendorOf(pin))): Promise<ReviewRecord | null> {
    const { shot, request } = record;
    const { binary: _binary, maxCallTokens: _tokens, tier: _tier, ...settings } = pin;
    const provenance = { ...settings, reviewVersion: SHOT_REVIEW_VERSION, pipelineRevision: this.revision };
    const reviewId = hash([shot.id, writer, provenance]);
    const vendor = vendorOf(pin);
    const grantId = vendor === "claude" ? this.activeGrant?.budget.id : undefined;
    const saved = this.entries.find((entry): entry is ReviewRecord => entry.kind === "review" && entry.reviewId === reviewId && entry.status === "ready") ??
      this.currentRound(vendor).find((entry): entry is ReviewRecord => entry.kind === "review" && entry.reviewId === reviewId);
    if (saved) return saved;
    const stageKey = (stage: Stage) => grantId ? `${reviewId}:${grantId}:${stage}` : `${reviewId}:${stage}`;
    const priorTerminal = grantId && this.entries.some(entry => entry.kind === "review" && entry.reviewId === reviewId);
    const stageState = (stage: Stage) => {
      const current = this.stage(stageKey(stage));
      if (!grantId || priorTerminal || current.started) return current;
      const prior = this.stage(`${reviewId}:${stage}`);
      return prior.result ? prior : current;
    };
    const started = performance.now();
    const stages = new Set<Stage>();
    let limited = false;
    let stageFailed = false;
    const provider: EvalProvider = {
      id: pin.provider, billing: "metered subscription", model: pin.model, reasoningEffort: pin.effort,
      structured: async <T extends z.ZodType>(req: StructuredRequest<T>): Promise<z.infer<T>> => {
        const stage = req.schemaName;
        if (stage !== "CurveNarrative" && stage !== "ReviewNotes") throw new Error("Unexpected review stage");
        if (limited) throw new Limit("Call ceiling reached");
        stages.add(stage);
        const key = stageKey(stage);
        const ready = stageState(stage);
        if (ready.result) {
          if (ready.result.result.usage) req.onUsage?.(ready.result.result.usage);
          return req.schema.parse(ready.result.result.raw);
        }
        const meter: MeterCall = {
          call: async <R>(actualVendor: Vendor, _tokens: number, run: () => Promise<{ value: R; tokens: number }>) => {
            if (actualVendor !== vendor) throw new Error("Unexpected provider");
            for (let attempt = ready.started + 1; attempt <= 2; attempt++) {
              if (this.attempts(vendor) >= Math.min(callLimit, this.ceiling(vendor))) {
                limited = true;
                throw new Limit("Call ceiling reached");
              }
              this.append({ kind: "start", key, attempt, vendor, at: at() });
              const before = performance.now();
              try {
                const { value } = await run();
                const result = value as Result;
                req.schema.parse(result.raw);
                this.append({ kind: "success", key, attempt, latencyMs: Math.round(performance.now() - before), result });
                return value;
              } catch (error) {
                const message = error instanceof Error ? error.message : "";
                const reason = /time.?out|timed out/i.test(message) ? "Timeout" : /quota|rate limit/i.test(message) ? "Provider quota"
                  : /authenticat|unauthorized/i.test(message) ? "Provider authentication" : "Provider or response error";
                this.append({ kind: "error", key, attempt, latencyMs: Math.round(performance.now() - before), reason });
                if (reason === "Provider quota" || reason === "Provider authentication") {
                  stageFailed = true;
                  throw new Error(reason);
                }
              }
            }
            stageFailed = true;
            throw new Error("Review stage did not return a valid answer in two attempts");
          },
        };
        return makeProvider(meter).structured(req);
      },
    };
    const { fullTrace, ...input } = request;
    const review = await reviewShot(evalProviderChain(provider), input, fullTrace);
    if (limited) return null;
    const report = [...stages].map(stage => {
      const state = stageState(stage);
      return { stage, usage: state.result?.result.usage ?? null,
        latencyMs: (state.result?.latencyMs ?? 0) + state.errors.reduce((sum, error) => sum + error.latencyMs, 0),
        attempts: state.started };
    });
    const status = review.sourceDetails.provider !== "rules" && review.curve.narrative ? "ready" : "unavailable";
    const result: ReviewRecord = { kind: "review", shotId: shot.id, reviewId, writer, provenance, status,
      latencyMs: Math.round(performance.now() - started), stages: report,
      ...(status === "ready" ? { review, ...(stageFailed ? { reason: "Taste interpretation fell back to saved notes" } : {}) }
        : { reason: stageFailed ? "Mechanical review failed" : "No model-written mechanical narrative" }),
    };
    this.append(result);
    return result;
  }
}

export { CAPS, Limit };
