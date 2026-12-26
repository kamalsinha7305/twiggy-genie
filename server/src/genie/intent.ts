import { ALLERGEN_WORDS, lookupAllergen, normaliseAllergens, stricterDiet } from '../domain/allergens.ts';
import { wordMatches, words } from '../domain/text.ts';
import type { Diet } from '../domain/types.ts';

/**
 * Everything Genie decides without the model: whether the user said yes, which limits they stated,
 * and whether there is enough to act on. Plain functions, so each rule has a test.
 */

// ---------- yes and no ----------
// The whole message must be consent. "yes, but make it two" leaves words over, so it is not a yes.
const YES = [
  'yes', 'yep', 'yeah', 'yup', 'yea', 'ya', 'y', 'sure', 'ok', 'okay', 'okey', 'k', 'fine', 'confirm', 'confirmed', 'i confirm', 'correct',
  'go ahead', 'proceed', 'do it', 'place it', 'place the order', 'place my order', 'place order', 'place this order', 'order it', 'order now',
  'book it', 'sounds good', 'looks good', 'haan', 'haan ji', 'han', 'haa', 'ha', 'ji haan', 'theek hai', 'thik hai', 'theek h', 'kar do', 'kardo',
  'karo', 'order kar do', 'order kardo', 'mangwa do', 'mangao', 'chalega', 'bilkul', 'pakka', 'हाँ', 'हां', 'जी हाँ', 'जी हां', 'ठीक है', 'कर दो', 'ऑर्डर कर दो',
];
const NO = [
  'no', 'nope', 'nah', 'n', 'cancel', 'cancel it', 'cancel that', 'stop', 'wait', 'not now', 'leave it', 'dont', 'do not', 'dont order', 'dont place it',
  'do not place it', 'never mind', 'nevermind', 'nahi', 'nahin', 'naa', 'mat karo', 'rehne do', 'ruko', 'later', 'नहीं', 'मत करो', 'रुको',
];
const POLITE = ['please', 'pls', 'plz', 'thanks', 'thank you', 'ji', 'genie', 'bhai', 'yaar', 'perfect', 'great', 'cool', 'nice', 'now', 'again', 'जी', 'भाई'];

function consistsOf(text: string, core: string[]): boolean {
  let rest = ` ${text.toLowerCase().normalize('NFC').replace(/👍|✅/gu, ' yes ').replace(/['’]/g, '').replace(/[^\p{L}\p{M}\p{N}?]+/gu, ' ').trim()} `;
  if (rest.includes('?') || rest.trim().length > 60) return false;
  let found = false;
  const strip = (phrases: string[], counts: boolean) => {
    for (const p of [...phrases].sort((a, b) => b.length - a.length)) {
      while (rest.includes(` ${p} `)) {
        rest = rest.replace(` ${p} `, '  ');
        found ||= counts;
      }
    }
  };
  strip(core, true);
  strip(POLITE, false);
  return found && rest.trim() === '';
}
export const isAffirmative = (text: string) => consistsOf(text, YES);
export const isNegative = (text: string) => consistsOf(text, NO);

// ---------- limits the user states ----------
export interface Stated {
  diet?: Diet;
  allergens: string[];
  /** Allergens the user takes back. Only affects ones stated in chat, never the saved profile. */
  released: string[];
  cap?: { amount: number; scope: 'total' | 'each' };
  capReleased: boolean;
  maxEta?: number;
}

const ANY_ALLERGEN = ALLERGEN_WORDS.map((w) => w.replace(' ', '[ -]?')).join('|');
// "no paneer" is a dislike, not a dairy allergy. "Allergic to paneer" is.
const DISLIKES = new Set(['paneer', 'butter', 'cheese', 'cream', 'curd', 'ghee', 'tofu', 'atta', 'maida', 'prawn', 'crab', 'lobster']);
const LIST = `((?:(?:any|the|all)\\s+)?(?:${ANY_ALLERGEN})s?(?:(?:\\s*,\\s*|\\s+(?:or|and|aur|ya)\\s+|\\s*&\\s*)(?:no\\s+)?(?:${ANY_ALLERGEN})s?\\b)*)\\b`;
const EXCLUDE = new RegExp(`\\b(?:no|without|avoid|skip|minus|bina)\\s+${LIST}`, 'gi');
const FREE = new RegExp(`\\b(${ANY_ALLERGEN})s?[ -]free\\b`, 'gi');
const ALLERGIC = new RegExp(`\\ballerg(?:ic|y|ies)\\s+(?:to|se|of)?\\s*${LIST}`, 'gi');
const ALLERGY = new RegExp(`\\b(${ANY_ALLERGEN})s?\\s+(?:se\\s+)?(?:allerg(?:y|ies|ic)|nahi|mat|ke bina)\\b`, 'gi');
const RELEASE = new RegExp(`\\b(${ANY_ALLERGEN})s?\\s+(?:is|are)\\s+(?:fine|ok|okay|allowed|alright)\\b`, 'gi');
const MEAT = /\b(non[ -]?veg\w*|chicken|mutton|lamb|fish|prawns?|crabs?|seafood|meat|keema|kebab|murgh|eggs?|anda)\b/i;
const MONEY = '(?:₹|rs\\.?|inr|rupees?)';

const split = (s: string) => s.split(/\s*,\s*|\s+(?:or|and|aur|ya)\s+|\s*&\s*/i).map((w) => w.replace(/^(any|the|all|no)\s+/i, '').trim()).filter(Boolean);
const collect = (text: string, re: RegExp) => [...text.matchAll(re)].flatMap((m) => split(m[1]!));

export function parseStated(raw: string): Stated {
  const text = raw.replace(/[’]/g, "'");
  const soft = collect(text, EXCLUDE).filter((w) => !DISLIKES.has(w.toLowerCase().replace(/s$/, '')));
  const hard = [...collect(text, FREE), ...collect(text, ALLERGIC), ...collect(text, ALLERGY)];
  const out: Stated = {
    allergens: normaliseAllergens([...soft, ...hard]).allergens,
    released: collect(text, RELEASE).flatMap(lookupAllergen),
    capReleased: /\b(ignore|forget|raise|no)\b.{0,20}\b(budget|limit|cap)\b|\b(budget|price|money) (is )?(no|not an?) (bar|issue|problem|limit)\b/i.test(text),
  };

  if (/\bjain\b/i.test(text)) out.diet = 'jain';
  else if (!MEAT.test(text) && /\b(pure[ -]veg|veg|vegetarian|veggie|shakahari)\b/i.test(text)) out.diet = 'veg';

  const cap = new RegExp(
    `\\b(?:under|below|within|less than|up ?to|max(?:imum)?|not more than|budget(?: is| of)?|for)\\s*(${MONEY})?\\s*(\\d{2,5})\\b(?!\\s*(?:min|mins|minutes|people|persons?|km|%|star))|(\\d{2,5})\\s*(?:${MONEY})?\\s*(?:ke andar|se kam|tak|or less|max)\\b|<\\s*${MONEY}?\\s*(\\d{2,5})\\b`, 'i').exec(text);
  // "for 300" counts only with a currency sign, so "for 20" people is not a budget.
  if (cap && !(/^for\b/i.test(cap[0]) && !cap[1])) {
    const after = text.slice(cap.index + cap[0].length, cap.index + cap[0].length + 24);
    out.cap = { amount: Number(cap[2] ?? cap[3] ?? cap[4]), scope: /^\s*(?:rs|rupees|\/-)?\s*(each|apiece|per (?:dish|plate|person|head|item)|a (?:dish|plate|head))/i.test(after) ? 'each' : 'total' };
  }
  const eta = /\b(\d{1,3})\s*(?:-\s*)?(?:min|mins|minutes?|minute)\b/i.exec(text);
  if (eta) out.maxEta = Number(eta[1]);
  else if (/\bhalf an? hour\b|\baadhe? ghante\b/i.test(text)) out.maxEta = 30;
  else if (/\b(?:in|within) an hour\b/i.test(text)) out.maxEta = 60;
  return out;
}

export interface Limits {
  diet?: Diet | undefined;
  allergens: string[];
  cap?: { amount: number; scope: 'total' | 'each' } | undefined;
  maxEta?: number | undefined;
}

/** Limits stick for the rest of the conversation, until an order is placed or the user changes them. */
export function mergeLimits(prev: Limits, said: Stated, text: string): Limits {
  const keptDiet = prev.diet && MEAT.test(text) && !said.diet ? undefined : prev.diet;
  return {
    diet: said.diet && keptDiet ? stricterDiet(said.diet, keptDiet) : said.diet ?? keptDiet,
    allergens: [...new Set([...prev.allergens, ...said.allergens])].filter((a) => !said.released.includes(a)),
    cap: said.capReleased ? undefined : said.cap ?? prev.cap,
    maxEta: said.maxEta ?? prev.maxEta,
  };
}

// ---------- ask or act ----------
export interface AskOrAct {
  mode: 'ask' | 'act';
  reason: string;
  /** On ask: a ready question, for when no model is available to phrase one. */
  question?: string;
  /** There is only one thing to ask, so the ready question is used and no model is called. */
  fixed?: boolean;
}

const SPECIFIC: [RegExp, string][] = [
  [/₹|\b(rs|rupees|cheap|budget|under|below|sasta)\b|\b\d{2,}\b/i, 'price or time'],
  [/\b(spicy|mild|teekha|tikha|sweet|meetha|light|healthy|filling|crispy|fried|grilled|creamy|tangy|hot|cold|protein|comfort)\b/i, 'taste'],
  [/\b(jain|veg|vegetarian|non[ -]?veg\w*|eggetarian|without|allerg\w+|free)\b/i, 'diet'],
  [/\b(best|top|highest|popular|rated|fastest|quick\w*|nearest)\b/i, 'ranking'],
  [/\b(surprise me|you (?:pick|choose|decide)|your (?:pick|choice)|anything|whatever|kuch bhi|usual|same as last time|reorder)\b/i, 'delegated the choice'],
  [/\b(?:from|at)\s+[A-Z]\w+/, 'restaurant'],
];
const NOT_AN_ORDER = /\b(track|status|where(?:'s| is)|cancel|refund|help|who are you|what can you|how do|hello|hi|hey|namaste|thanks|thank you|my (?:profile|cart|address|orders?|allerg\w+)|show (?:me )?(?:the |my )?(?:cart|menu)|clear|empty)\b/i;
const HUNGRY = /\b(something|some ?thing|food|hungry|eat|order|meal|lunch|dinner|breakfast|snacks?|khana|khaana|kuch|bhook|bhukh|craving|get me|i want|suggest)\b/i;
const EDIT = /\b(make (?:it|that|them)|double (?:it|that)|one more|another|same again|swap|replace|change it|instead of|remove|less spicy|more spicy|ek aur|do kar do)\b/i;

/**
 * Ask only when acting would be a guess: an edit with nothing to edit, or a craving with no detail at
 * all. Otherwise act, because the preview is itself a question the user can correct. Never ask twice in a row.
 */
export function askOrAct(text: string, s: { hasFoodContext: boolean; justAsked: boolean; vocabulary: string[] }): AskOrAct {
  if (s.justAsked) return { mode: 'act', reason: 'The last reply was already a question, so use what the user gave and sensible defaults.' };
  if (EDIT.test(text) && !s.hasFoodContext && !mentionsFood(text, s.vocabulary)) {
    return { mode: 'ask', reason: 'The user wants to change something, but the cart is empty and no dish has been discussed.', question: 'Your cart is empty right now. Which dish did you have in mind?', fixed: true };
  }
  if (NOT_AN_ORDER.test(text)) return { mode: 'act', reason: 'Not a food choice.' };
  const detail = SPECIFIC.find(([re]) => re.test(text));
  if (detail) return { mode: 'act', reason: `The user gave a detail: ${detail[1]}.` };
  if (mentionsFood(text, s.vocabulary)) return { mode: 'act', reason: 'The user named a food.' };
  if (HUNGRY.test(text) && !s.hasFoodContext) return { mode: 'ask', reason: 'The user wants food but gave no dish, cuisine, taste or price.', question: 'Happy to help! Are you in the mood for something spicy, something light, or something sweet?' };
  return { mode: 'act', reason: 'No rule applies, so the model decides.' };
}

const COUNT: Record<string, number> = { one: 1, two: 2, three: 3, four: 4, five: 5, six: 6, seven: 7, eight: 8, nine: 9, ten: 10 };
/** The new quantity when the whole message is "make it two". With one dish in the cart that leaves nothing for a model to decide. */
export function quantityEdit(text: string): number | null {
  const m = /^\W*(?:(?:please|ok|okay|yes|haan)[,\s]+)*(?:make|change) (?:it|that)(?: to)? (\d{1,2}|[a-z]+)(?: (?:portions?|plates?|please|instead))*\W*$/i.exec(text);
  const n = m ? COUNT[m[1]!.toLowerCase()] ?? Number(m[1]) : NaN;
  return n >= 1 && n <= 20 ? n : null;
}

const FILLER = new Set(['order', 'under', 'below', 'search', 'find', 'want', 'need', 'some', 'something', 'with', 'without', 'from', 'please', 'should', 'give', 'show', 'have', 'fast', 'free', 'light', 'spicy']);
/**
 * A search read straight from the message, for when no model is available: food words plus "spicy" or
 * "mild". Price, time, diet and allergy limits are added to every search anyway. Null when the message
 * is not a plain request for food.
 */
export function plainSearch(text: string, vocabulary: string[]): { query?: string; min_spice?: number; max_spice?: number } | null {
  if (NOT_AN_ORDER.test(text) || EDIT.test(text)) return null;
  const query = words(text).filter((w) => w.length > 2 && !FILLER.has(w) && vocabulary.some((v) => wordMatches(w, v))).join(' ');
  const mild = /\b(mild|not (?:too )?spicy|less spicy|kam teekha)\b/i.test(text);
  const hot = !mild && /\b(spicy|teekha|tikha|masaledar)\b/i.test(text);
  if (!query && !mild && !hot) return null;
  return { ...(query ? { query } : {}), ...(hot ? { min_spice: 3 } : {}), ...(mild ? { max_spice: 2 } : {}) };
}

const mentionsFood = (text: string, vocabulary: string[]) =>
  words(text).some((w) => w.length > 2 && vocabulary.some((v) => wordMatches(w, v)));

/** Words from dish and cuisine names, minus size words and words that say nothing about the food. */
export function buildVocabulary(names: string[]): string[] {
  const noise = new Set(['combo', 'large', 'regular', 'special', 'veg', 'food', 'and', 'the', 'healthy']);
  return [...new Set(names.flatMap(words))].filter((w) => w.length > 2 && !noise.has(w));
}

/** The model has no tool for ordering, so any claim that it ordered is false. */
export const claimsOrderPlaced = (text: string) =>
  /\b(?:order (?:is|has been|was) (?:now )?(?:placed|confirmed)|(?:i(?:'ve| have)|we(?:'ve| have)) (?:just )?(?:placed|confirmed) (?:the|your) order|your order is on (?:its|the) way)\b/i.test(text)
  && !/\b(?:not|n't|once|after|before|until|when|if)\b[^.!?]{0,40}\b(?:placed|confirmed)\b/i.test(text);
