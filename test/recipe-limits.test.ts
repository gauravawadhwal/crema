import { describe, expect, it, vi } from "vitest";
import { ProviderChain } from "../server/llm/index.js";
import { mockBean } from "../server/llm/mock.js";
import { jsonSchemaFor, type LlmProvider } from "../server/llm/types.js";
import { CATALOG } from "../server/profiles/catalog.js";
import { rankProfiles, suggestRecipe } from "../server/profiles/match.js";
import { recommend, rulesRecipe } from "../server/recommend/index.js";
import { Recipe, RecommendedRecipe, type BeanInfo } from "../server/schema.js";
import { recipeProblem } from "../server/shared/recipe-limits.js";

const roasters = (recipe: Partial<NonNullable<BeanInfo["roasterRecipe"]>>): BeanInfo =>
  ({ ...mockBean("dark house blend"), roasterRecipe: { doseG: 18, yieldG: 38, timeS: 30, tempC: 92, text: null, ...recipe } });
const flat = CATALOG.find((p) => p.style === "flat-pressure")!;

describe("recipeProblem", () => {
  it("names the number that is off", () => {
    expect(recipeProblem({ doseG: 18, yieldG: 36, tempC: 201 })).toBe("the temperature is 201 °C, outside 60 to 100 °C");
    expect(recipeProblem({ doseG: 60, yieldG: 36, tempC: 93 })).toMatch(/dose is 60 g/);
    expect(recipeProblem({ doseG: 18, yieldG: 1001, tempC: 93 })).toMatch(/yield is 1001 g/);
    expect(recipeProblem({ doseG: 18, yieldG: 36, tempC: Number.NaN })).toBe("the temperature is missing");
    expect(recipeProblem({ doseG: 18, yieldG: "36", tempC: 93 })).toBe("the yield is missing");
  });
  it("takes everything the value sheet can set, edges included", () => {
    for (const doseG of [5, 30]) for (const yieldG of [10, 1000]) for (const tempC of [60, 100]) expect(recipeProblem({ doseG, yieldG, tempC })).toBeNull();
  });
  it("takes a yield under 10 g only where someone set it, down to 0 for stopping by hand", () => {
    for (const yieldG of [0, 6]) expect(recipeProblem({ doseG: 18, yieldG, tempC: 88 }, { manualStop: true })).toBeNull();
    expect(recipeProblem({ doseG: 18, yieldG: -1, tempC: 88 }, { manualStop: true })).toMatch(/outside 0 to 1000 g/);
    expect(recipeProblem({ doseG: 18, yieldG: 0, tempC: 88 })).toMatch(/yield/);
    expect(recipeProblem({ doseG: 0, yieldG: 0, tempC: 88 }, { manualStop: true })).toMatch(/dose/);
  });
});

describe("a roaster's recipe", () => {
  it("is used as it stands when it is one Crema can load", () => {
    expect(suggestRecipe(flat, roasters({}))).toMatchObject({ doseG: 18, yieldG: 38 });
  });
  it("loses a temperature that isn't in °C, and says so", () => {
    const plain = suggestRecipe(flat, roasters({ tempC: null })), odd = suggestRecipe(flat, roasters({ tempC: 201 }));
    expect(odd).toMatchObject({ doseG: 18, yieldG: 38, tempC: plain.tempC });
    expect(odd.basis).toMatch(/without its 201 °C/);
  });
  it("is left out when its dose or yield isn't an espresso's", () => {
    const own = suggestRecipe(flat, roasters({ doseG: null })), filter = suggestRecipe(flat, roasters({ doseG: 60, yieldG: 1000 }));
    expect(filter).toMatchObject({ doseG: own.doseG, yieldG: own.yieldG });
    expect(filter.basis).toMatch(/60 g → 1000 g is outside/);
  });
  it("at the edge of the range isn't carried past it", () => {
    expect(suggestRecipe(flat, roasters({ tempC: 60 })).tempC).toBe(60);
  });
  it("never makes a recipe the machine wouldn't be sent", () => {
    for (const recipe of [{}, { tempC: 201 }, { doseG: 300 }, { yieldG: 1 }, { tempC: 1 }, { tempC: 60 }, { tempC: 100 }]) {
      const bean = roasters(recipe);
      for (const c of rankProfiles(bean)) expect(recipeProblem(c.recipe), c.title).toBeNull();
      expect(recipeProblem(rulesRecipe({ bean }))).toBeNull();
    }
  });
});

it("every profile in the guide is within the limits as written", () => {
  for (const p of CATALOG) expect(recipeProblem(p.recipe), p.title).toBeNull();
});

describe("an AI recipe", () => {
  const provider = (tempC: number): LlmProvider => ({
    id: "mock", billing: "free",
    structured: async (req) => req.schema.parse({
      profileTitle: "Default", profileId: null, doseG: 18, yieldG: 36, tempC, targetTimeS: [25, 35], grindHint: "", restAdvice: null, dialIn: "", rationale: [], alternatives: [],
    }) as never,
  });
  const input = { bean: mockBean("dark house blend"), profileTitles: ["Default", "Londonium"] };

  it("within the limits is used", async () => {
    expect(await recommend(new ProviderChain([provider(92)]), input)).toMatchObject({ source: "mock", recipe: { tempC: 92 } });
  });
  it("outside them falls back: to the next provider, then to the rules", async () => {
    vi.spyOn(console, "warn").mockImplementation(() => {});
    expect((await recommend(new ProviderChain([provider(201), provider(93)]), input)).recipe.tempC).toBe(93);
    const out = await recommend(new ProviderChain([provider(201)]), input);
    expect(out.source).toMatch(/^rules/);
    expect(recipeProblem(out.recipe)).toBeNull();
    vi.restoreAllMocks();
  });
  it("asks the model for the same shape as before, and still reads an older saved recipe", () => {
    expect(jsonSchemaFor(RecommendedRecipe)).toEqual(jsonSchemaFor(Recipe));
    const old = { ...rulesRecipe(input), tempC: 201 };
    expect(Recipe.safeParse(old).success).toBe(true);
    expect(RecommendedRecipe.safeParse(old).success).toBe(false);
  });
});
