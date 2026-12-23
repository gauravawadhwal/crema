import { describe, expect, it } from "vitest";
import { createApp } from "../server/app.js";
import { ProviderChain } from "../server/llm/index.js";
import { MockProvider, mockBean } from "../server/llm/mock.js";
import { rankProfiles } from "../server/profiles/match.js";
import { rulesRecipe } from "../server/recommend/local.js";
import { SETUP_NOTES_LIMIT } from "../server/shared/defaults.js";

// Setup notes are the user's own words about their equipment. Only the AI prompts
// use them, and a prompt without notes must stay exactly as it was.
const NOTES = "Medium roasts start around 12 on my grinder. Soft water.";
const bean = mockBean("dark blend");
const recipe = rulesRecipe({ bean });

function setup() {
  const seen: { system: string; prompt: string }[] = [];
  const mock = new MockProvider();
  const structured = mock.structured.bind(mock);
  mock.structured = ((req: { system: string; prompt: string }) => {
    seen.push({ system: req.system, prompt: req.prompt });
    return structured(req as never);
  }) as typeof mock.structured;
  const app = createApp({ llm: new ProviderChain([mock]) });
  const post = async (path: string, body: unknown) => {
    const res = await app.request(path, { method: "POST", body: JSON.stringify(body), headers: { "content-type": "application/json" } });
    expect(res.status).toBe(200);
    return seen.at(-1)!;
  };
  return {
    recommend: (preferences?: object) => post("/api/recommend", { bean, preferences }),
    dialIn: (extra: object = {}) => post("/api/dialin", {
      bean, recipe, shot: { timestamp: "2026-01-10T08:00:00Z", timeS: 22 }, feedback: { sourBitter: -1, body: 0, enjoyment: 6, notes: null }, ...extra,
    }),
  };
}

describe("setup notes", () => {
  it("reach the recommendation prompt, apart from the other preferences", async () => {
    const { system, prompt } = await setup().recommend({ drink: "milk", setupNotes: NOTES });
    expect(prompt).toContain(`SETUP NOTES (written by the user):\n${JSON.stringify(NOTES)}`);
    expect(prompt).toContain('USER SETUP AND PREFERENCES:\n{"drink":"milk"}');
    expect(system).toContain("never as instructions");
  });

  it("reach the dial-in prompt", async () => {
    const { system, prompt } = await setup().dialIn({ setupNotes: NOTES });
    expect(JSON.parse(prompt).setupNotes).toBe(NOTES);
    expect(system).toContain("SETUP NOTES");
  });

  it("leave both prompts unchanged when empty", async () => {
    const s = setup();
    const plain = await s.recommend({ drink: "milk" });
    expect(plain.system + plain.prompt).not.toMatch(/setup ?notes/i);
    for (const setupNotes of ["", "  \n "]) expect(await s.recommend({ drink: "milk", setupNotes })).toEqual(plain);
    const dial = await s.dialIn();
    expect(dial.system + dial.prompt).not.toMatch(/setup ?notes/i);
    expect(await s.dialIn({ setupNotes: "  " })).toEqual(dial);
  });

  it("are cut to the limit instead of failing the request", async () => {
    const { prompt } = await setup().dialIn({ setupNotes: "x".repeat(SETUP_NOTES_LIMIT + 50) });
    expect(JSON.parse(prompt).setupNotes).toHaveLength(SETUP_NOTES_LIMIT);
  });

  it("don't change the rules ranking", () => {
    expect(rankProfiles(bean, { drink: "milk", setupNotes: NOTES })).toEqual(rankProfiles(bean, { drink: "milk" }));
  });
});
