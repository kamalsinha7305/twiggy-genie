import { ALLERGENS, DIETS, type Allergen, type Diet } from './types.ts';

/** Everyday words (English and Hinglish) for the allergens the catalogue labels. */
const ALIASES: Record<string, Allergen[]> = {
  peanut: ['peanut'], groundnut: ['peanut'], moongfali: ['peanut'], mungfali: ['peanut'],
  nut: ['peanut', 'tree_nut'],
  'tree nut': ['tree_nut'], treenut: ['tree_nut'], cashew: ['tree_nut'], almond: ['tree_nut'], pistachio: ['tree_nut'],
  walnut: ['tree_nut'], hazelnut: ['tree_nut'], kaju: ['tree_nut'], badam: ['tree_nut'], pista: ['tree_nut'],
  dairy: ['dairy'], milk: ['dairy'], lactose: ['dairy'], cheese: ['dairy'], paneer: ['dairy'], butter: ['dairy'],
  ghee: ['dairy'], curd: ['dairy'], cream: ['dairy'], doodh: ['dairy'],
  gluten: ['gluten'], wheat: ['gluten'], maida: ['gluten'], atta: ['gluten'],
  soy: ['soy'], soya: ['soy'], soybean: ['soy'], tofu: ['soy'],
  egg: ['egg'], anda: ['egg'], ande: ['egg'],
  shellfish: ['shellfish'], prawn: ['shellfish'], shrimp: ['shellfish'], crab: ['shellfish'],
  lobster: ['shellfish'], jhinga: ['shellfish'], crustacean: ['shellfish'],
};

const canon = (raw: string) =>
  raw.toLowerCase().trim().replace(/[_-]+/g, ' ').replace(/\s+/g, ' ')
    .replace(/\b(allergy|allergies|allergic to)\b/g, '').trim();
const singular = (w: string) => (w.length > 3 && w.endsWith('s') ? w.slice(0, -1) : w);

export function lookupAllergen(raw: string): Allergen[] {
  const word = canon(raw);
  return ALIASES[word] ?? ALIASES[singular(word)] ?? [];
}

/** Splits free-form allergens into the ones the catalogue labels and the ones it cannot verify. */
export function normaliseAllergens(raw: unknown): { allergens: Allergen[]; untracked: string[] } {
  const list = Array.isArray(raw) ? raw : typeof raw === 'string' ? raw.split(/[,;]/) : [];
  const tracked = new Set<Allergen>();
  const untracked = new Set<string>();
  for (const entry of list) {
    if (typeof entry !== 'string') continue;
    const word = canon(entry).slice(0, 40);
    if (!word || ['none', 'no', 'nil', 'na', 'n/a'].includes(word)) continue;
    const hits = lookupAllergen(word);
    if (hits.length) hits.forEach((a) => tracked.add(a));
    else untracked.add(singular(word));
  }
  return { allergens: ALLERGENS.filter((a) => tracked.has(a)), untracked: [...untracked] };
}

export const ALLERGEN_WORDS = Object.keys(ALIASES).sort((a, b) => b.length - a.length);

const DIET_ALIASES: Record<string, Diet> = {
  jain: 'jain',
  veg: 'veg', vegetarian: 'veg', 'pure veg': 'veg', veggie: 'veg', shakahari: 'veg',
  eggetarian: 'eggetarian', egg: 'eggetarian', 'veg egg': 'eggetarian', ovo: 'eggetarian',
  nonveg: 'nonveg', 'non veg': 'nonveg', 'non vegetarian': 'nonveg', nonvegetarian: 'nonveg', any: 'nonveg',
};
export function parseDiet(raw: unknown): Diet | undefined {
  return typeof raw === 'string' ? DIET_ALIASES[canon(raw)] : undefined;
}

/** The stricter of two diets: DIETS is ordered strictest first. */
export const stricterDiet = (a: Diet, b: Diet): Diet => (DIETS.indexOf(a) <= DIETS.indexOf(b) ? a : b);
