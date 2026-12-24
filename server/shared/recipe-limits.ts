/**
 * The numbers a recipe may hold: the ranges of the value sheet, applied to every recipe
 * whoever wrote it (typed, saved, from a roaster or from an AI model). A value outside
 * them is refused, not rounded: 201 is a mistake (°F, most likely), and 100 °C would be
 * a guess at what was meant. Pure, with no zod, so the web app uses it too.
 */
export const RECIPE_LIMITS = {
  dose: { field: "doseG", min: 5, max: 30 },
  yield: { field: "yieldG", min: 10, max: 1000 },
  temp: { field: "tempC", min: 60, max: 100 },
} as const;
export type RecipeValue = keyof typeof RECIPE_LIMITS;

const WORDS: Record<RecipeValue, { name: string; unit: string }> = {
  dose: { name: "dose", unit: "g" }, yield: { name: "yield", unit: "g" }, temp: { name: "temperature", unit: "°C" },
};

export const withinLimits = (key: RecipeValue, value: unknown): value is number =>
  typeof value === "number" && value >= RECIPE_LIMITS[key].min && value <= RECIPE_LIMITS[key].max;

/**
 * What is wrong with a recipe's numbers, as a sentence for the screen, or null.
 * `manualStop`: the yield may go down to 0 (stop it by hand), as the value sheet allows
 * for a profile someone picked themselves. A recommendation never does.
 */
export function recipeProblem(recipe: { doseG?: unknown; yieldG?: unknown; tempC?: unknown }, { manualStop = false } = {}): string | null {
  for (const key of Object.keys(RECIPE_LIMITS) as RecipeValue[]) {
    const { field, max } = RECIPE_LIMITS[key], { name, unit } = WORDS[key], value = recipe[field];
    const min = manualStop && key === "yield" ? 0 : RECIPE_LIMITS[key].min;
    if (typeof value === "number" && value >= min && value <= max) continue;
    return typeof value === "number" && Number.isFinite(value)
      ? `the ${name} is ${Math.round(value * 10) / 10} ${unit}, outside ${min} to ${max} ${unit}`
      : `the ${name} is missing`;
  }
  return null;
}
