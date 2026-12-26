/** Small, dependency-free matching for dish and restaurant names: plurals, filler words and typos. */

const FILLER = new Set(
  `a an the some something anything any food foods dish dishes item items meal meals lunch dinner breakfast brunch snack snacks supper
  order get me us my i want need please for with without and or of from in under near now today tonight office team
  spicy mild hot light heavy filling tasty nice good great best top cheap popular recommended
  veg vegetarian vegan nonveg non jain eggetarian halal free no not`.split(/\s+/),
);

/** Words people use for a cuisine that never appear in a dish name. */
const SYNONYMS: Record<string, string> = {
  sweet: 'dessert', mithai: 'dessert', meetha: 'dessert', chinise: 'chinese', biriyani: 'biryani', dahi: 'curd',
  murgh: 'chicken', anda: 'egg', jhinga: 'prawn', machli: 'fish', chawal: 'rice', roll: 'roll',
};

const stem = (w: string) => (w.length > 3 && w.endsWith('s') && !w.endsWith('ss') ? w.slice(0, -1) : w);
export const words = (s: string) =>
  s.toLowerCase().normalize('NFKC').replace(/[^\p{L}\p{N}]+/gu, ' ').trim().split(' ').filter(Boolean).map(stem);

export const queryTokens = (q: string) =>
  words(q.replace(/\b[a-z]+(?:[ -]?nut)?[ -]free\b/gi, ' ')).filter((w) => !FILLER.has(w)).map((w) => SYNONYMS[w] ?? w);

export function editDistance(a: string, b: string): number {
  let prev = Array.from({ length: b.length + 1 }, (_, i) => i);
  for (let i = 1; i <= a.length; i++) {
    const row = [i];
    for (let j = 1; j <= b.length; j++) {
      row[j] = Math.min(prev[j]! + 1, row[j - 1]! + 1, prev[j - 1]! + (a[i - 1] === b[j - 1] ? 0 : 1));
    }
    prev = row;
  }
  return prev[b.length]!;
}

export function wordMatches(token: string, word: string): boolean {
  if (word === token || (token.length >= 4 && word.startsWith(token))) return true;
  const slack = token.length >= 8 ? 2 : token.length >= 5 ? 1 : 0;
  return slack > 0 && Math.abs(token.length - word.length) <= slack && editDistance(token, word) <= slack;
}

/** Share of the query's tokens found in `haystack`: 1 is a full match, 0 is none. */
export function coverage(tokens: string[], haystack: string[]): number {
  if (!tokens.length) return 1;
  return tokens.filter((t) => haystack.some((w) => wordMatches(t, w))).length / tokens.length;
}
