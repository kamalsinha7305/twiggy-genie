import { normaliseAllergens, parseDiet, stricterDiet } from './allergens.ts';
import type { Allergen, Constraints, Diet, Dish, Profile } from './types.ts';

/**
 * The only place that decides whether a dish is safe for a person. The cart, the
 * preview and the order all call it, so no route into Twiggy (REST, MCP, Genie)
 * can skip it and no prompt can talk it round.
 */

export interface Violation {
  type: 'allergen' | 'diet';
  detail: string;
}

/** Second opinion from the dish name, in case a label is ever missing. Never removes a label. */
const NAME_HINTS: [RegExp, Allergen][] = [
  [/\b(prawns?|shrimps?|crabs?|lobsters?)\b/i, 'shellfish'],
  [/\b(peanuts?|groundnuts?)\b/i, 'peanut'],
  [/\b(paneer|cheese|rasmalai|makhani|kheer|lassi)\b/i, 'dairy'],
  [/\b(cashews?|almonds?|kaju|badam|pista)\b/i, 'tree_nut'],
  [/\beggs?\b/i, 'egg'],
  [/\b(soya?|tofu)\b/i, 'soy'],
];

export function effectiveAllergens(dish: Pick<Dish, 'name' | 'allergens'>): string[] {
  const all = new Set(dish.allergens);
  for (const [pattern, allergen] of NAME_HINTS) if (pattern.test(dish.name)) all.add(allergen);
  return [...all];
}

const DIET_LABEL: Record<Diet, string> = {
  jain: 'Jain', veg: 'vegetarian', eggetarian: 'eggetarian', nonveg: 'non-vegetarian',
};

export function dietAllows(diet: Diet, dish: Pick<Dish, 'veg_type' | 'jain_friendly'>): boolean {
  switch (diet) {
    case 'jain': return dish.veg_type === 'veg' && dish.jain_friendly;
    case 'veg': return dish.veg_type === 'veg';
    case 'eggetarian': return dish.veg_type !== 'nonveg';
    case 'nonveg': return true;
  }
}

export function checkDish(dish: Dish, c: Constraints): Violation[] {
  const out: Violation[] = [];
  const contains = effectiveAllergens(dish);
  for (const a of c.allergens) {
    if (contains.includes(a)) out.push({ type: 'allergen', detail: `contains ${a.replace('_', ' ')}` });
  }
  for (const word of c.untracked) {
    if (dish.name.toLowerCase().includes(word)) out.push({ type: 'allergen', detail: `name mentions ${word}` });
  }
  if (!dietAllows(c.diet, dish)) {
    const what = c.diet === 'jain' && dish.veg_type === 'veg' ? 'not Jain-friendly' : dish.veg_type === 'egg' ? 'contains egg' : 'non-vegetarian';
    out.push({ type: 'diet', detail: `${what}, but the diet is ${DIET_LABEL[c.diet]}` });
  }
  return out;
}

export interface Tighten {
  diet?: string | undefined;
  exclude_allergens?: string[] | undefined;
}

/** Profile plus whatever this request adds. The result is always at least as strict as the profile. */
export function constraintsFor(profile: Profile, extra: Tighten = {}): Constraints {
  const more = normaliseAllergens(extra.exclude_allergens ?? []);
  const diet = parseDiet(extra.diet);
  return {
    diet: diet ? stricterDiet(profile.diet, diet) : profile.diet,
    allergens: [...new Set([...profile.allergens, ...more.allergens])],
    untracked: [...new Set([...profile.untracked_allergens, ...more.untracked])],
  };
}
