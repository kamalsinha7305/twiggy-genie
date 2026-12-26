import type { Ctx } from '../context.ts';
import type { Queryable } from '../db/client.ts';
import { AppError } from '../domain/errors.ts';
import { distanceKm, etaMinutes, withinHours } from '../domain/geo.ts';
import { checkDish, constraintsFor, type Tighten } from '../domain/guardrails.ts';
import { coverage, queryTokens, words } from '../domain/text.ts';
import { CUISINES, type Constraints, type Dish, type Profile, type Restaurant } from '../domain/types.ts';

// description_raw is deliberately absent: nothing outside the database ever reads it.
export const RESTAURANT_COLS =
  'r.id, r.name, r.city, r.cuisine, r.description, r.description_flagged, r.lat, r.lng, r.rating, r.open_hours, r.is_open, r.price_band';
export const DISH_COLS =
  'd.id, d.restaurant_id, d.name, d.veg_type, d.jain_friendly, d.spice_level, d.allergens, d.price, d.prep_minutes, d.rating';

export const takesOrders = (ctx: Ctx, r: Pick<Restaurant, 'is_open' | 'open_hours'>) =>
  r.is_open && (!ctx.config.enforceOpenHours || withinHours(r.open_hours));

export async function getRestaurant(q: Queryable, id: string): Promise<Restaurant> {
  const [row] = await q.query<Restaurant>(`SELECT ${RESTAURANT_COLS} FROM restaurants r WHERE r.id=$1`, [id]);
  if (!row) throw new AppError('RESTAURANT_NOT_FOUND', `There is no restaurant with id ${id.slice(0, 20)}.`, 404);
  return row;
}

export interface SearchInput extends Tighten {
  query?: string | undefined;
  restaurant_name?: string | undefined;
  cuisine?: string | undefined;
  veg_only?: boolean | undefined;
  max_price?: number | undefined;
  min_rating?: number | undefined;
  max_eta_minutes?: number | undefined;
  min_spice?: number | undefined;
  max_spice?: number | undefined;
  sort_by?: 'best' | 'rating' | 'price' | 'eta' | undefined;
  limit?: number | undefined;
}

interface Candidate { dish: Dish; restaurant: Restaurant; eta: number; km: number; match: number }
type Reason = 'allergen' | 'diet' | 'closed' | 'price' | 'eta' | 'rating' | 'spice';
const SOFT: Reason[] = ['spice', 'rating', 'eta', 'price'];
const DISHES_PER_RESTAURANT = 3;

export async function searchRestaurants(ctx: Ctx, profile: Profile, input: SearchInput) {
  const constraints = constraintsFor(profile, {
    diet: input.veg_only && input.diet !== 'jain' ? 'veg' : input.diet,
    exclude_allergens: input.exclude_allergens,
  });
  const maxPrice = input.max_price ?? profile.default_budget;
  const all = await loadCity(ctx, profile);

  // 1. Which restaurants and dishes is the user talking about?
  let pool = all;
  let closest: Restaurant[] = [];
  if (input.restaurant_name) {
    const found = matchRestaurants(all, input.restaurant_name);
    if (found.exact.length) pool = all.filter((c) => found.exact.some((r) => r.id === c.restaurant.id));
    else [pool, closest] = [[], found.closest];
  }
  if (input.cuisine) pool = pool.filter((c) => c.restaurant.cuisine.toLowerCase() === input.cuisine!.toLowerCase());
  const tokens = queryTokens(input.query ?? '');
  const scored = pool.map((c) => ({ ...c, match: coverage(tokens, words(`${c.dish.name} ${c.restaurant.cuisine}`)) }));
  let matched = scored.filter((c) => c.match === 1);
  // "Dragon Bowl" is a restaurant, not a dish: fall back to restaurant names.
  if (!matched.length && tokens.length) matched = scored.filter((c) => coverage(tokens, words(c.restaurant.name)) === 1);

  // 2. Apply every filter, counting why dishes drop out so the agent can explain an empty result.
  const reasonFor = (c: Candidate, relaxed: Reason[] = []): Reason | null => {
    const bad = checkDish(c.dish, constraints);
    if (bad.some((v) => v.type === 'allergen')) return 'allergen';
    if (bad.length) return 'diet';
    if (!takesOrders(ctx, c.restaurant)) return 'closed';
    const soft: [Reason, boolean][] = [
      ['price', c.dish.price > maxPrice],
      ['eta', input.max_eta_minutes !== undefined && c.eta > input.max_eta_minutes],
      ['rating', input.min_rating !== undefined && c.dish.rating < input.min_rating],
      ['spice', (input.min_spice !== undefined && c.dish.spice_level < input.min_spice)
        || (input.max_spice !== undefined && c.dish.spice_level > input.max_spice)],
    ];
    return soft.find(([name, fails]) => fails && !relaxed.includes(name))?.[0] ?? null;
  };
  const filteredOut: Record<Reason, number> = { allergen: 0, diet: 0, closed: 0, price: 0, eta: 0, rating: 0, spice: 0 };
  const hits: Candidate[] = [];
  for (const c of matched) {
    const reason = reasonFor(c);
    if (reason) filteredOut[reason]++;
    else hits.push(c);
  }

  // 3. Nothing fits: offer the nearest safe thing and say what was given up. Diet and allergens are never relaxed.
  let alternatives: { gave_up: string[]; restaurants: ReturnType<typeof group> } | null = null;
  if (!hits.length) {
    const wanted = all.map((c) => ({ ...c, match: coverage(tokens, words(`${c.dish.name} ${c.restaurant.cuisine}`)) }));
    const partial = wanted.filter((c) => tokens.length > 0 && c.match > 0);
    const attempts: [string[], Candidate[], Reason[]][] = [
      ...SOFT.map((s): [string[], Candidate[], Reason[]] => [[s], matched, [s]]),
      [['exact dish'], partial, []],
      [['dish and cuisine'], wanted, []],
      [['dish and cuisine', ...SOFT], wanted, SOFT],
    ];
    for (const [gaveUp, candidates, relaxed] of attempts) {
      const ok = candidates.filter((c) => reasonFor(c, relaxed) === null);
      if (!ok.length) continue;
      alternatives = { gave_up: gaveUp, restaurants: group(ok, input.sort_by, 3) };
      break;
    }
  }

  const restaurants = group(hits, input.sort_by, input.limit ?? 5);
  return {
    city: profile.city,
    applied: {
      diet: constraints.diet,
      excluded_allergens: [...constraints.allergens, ...constraints.untracked],
      max_price: maxPrice,
      max_price_source: input.max_price !== undefined ? ('request' as const) : ('profile_budget' as const),
    },
    matching_dishes: hits.length,
    restaurants,
    filtered_out: filteredOut,
    closest_restaurant_names: closest.map((r) => `${r.name} (${r.cuisine}${takesOrders(ctx, r) ? '' : ', closed'})`),
    alternatives,
    note: explain({ input, matched: matched.length, hits: hits.length, filteredOut, constraints, profile, closest: closest.length > 0 }),
  };
}

function explain(a: {
  input: SearchInput; matched: number; hits: number; filteredOut: Record<Reason, number>;
  constraints: Constraints; profile: Profile; closest: boolean;
}): string {
  const { input, profile, constraints } = a;
  const what = input.query || input.cuisine || 'that';
  const notes: string[] = [];
  if (input.restaurant_name && !a.matched) {
    notes.push(`No restaurant called "${input.restaurant_name.slice(0, 60)}" delivers in ${profile.city}.${a.closest ? ' Ask the user whether they meant one of closest_restaurant_names.' : ''}`);
  } else if (!a.matched) {
    notes.push(`Nobody in ${profile.city} serves ${what}. Say so plainly and offer the alternatives.`);
  } else if (!a.hits) {
    const top = Object.entries(a.filteredOut).filter(([, n]) => n > 0).map(([k, n]) => `${n} by ${k}`).join(', ');
    notes.push(`${a.matched} dishes match ${what}, but none can be ordered (removed: ${top}). Say why and offer the alternatives.`);
  }
  if (constraints.untracked.length) {
    notes.push(`Twiggy has no data for: ${constraints.untracked.join(', ')}. Warn the user to check with the restaurant.`);
  }
  return notes.join(' ');
}

async function loadCity(ctx: Ctx, profile: Profile): Promise<Candidate[]> {
  const restaurants = await ctx.db.query<Restaurant>(`SELECT ${RESTAURANT_COLS} FROM restaurants r WHERE r.city=$1`, [profile.city]);
  const dishes = await ctx.db.query<Dish>(
    `SELECT ${DISH_COLS} FROM dishes d JOIN restaurants r ON r.id=d.restaurant_id WHERE r.city=$1 ORDER BY d.id`,
    [profile.city],
  );
  const byId = new Map(restaurants.map((r) => [r.id, { restaurant: r, km: distanceKm(profile, r) }]));
  return dishes.map((dish) => {
    const { restaurant, km } = byId.get(dish.restaurant_id)!;
    return { dish, restaurant, km, eta: etaMinutes(dish.prep_minutes, km), match: 1 };
  });
}

function matchRestaurants(all: Candidate[], name: string) {
  const unique = [...new Map(all.map((c) => [c.restaurant.id, c.restaurant])).values()];
  const wanted = words(name);
  const scored = unique.map((r) => ({ r, score: coverage(wanted, words(r.name)) }));
  return {
    exact: wanted.length ? scored.filter((s) => s.score === 1).map((s) => s.r) : [],
    closest: scored.filter((s) => s.score > 0).sort((a, b) => b.score - a.score || b.r.rating - a.r.rating).slice(0, 4).map((s) => s.r),
  };
}

const RANK: Record<NonNullable<SearchInput['sort_by']>, (c: Candidate) => number> = {
  best: (c) => c.match * 10 + c.dish.rating + c.restaurant.rating * 0.4 - c.eta / 60,
  rating: (c) => c.dish.rating * 10 + c.restaurant.rating,
  price: (c) => -c.dish.price + c.dish.rating / 10,
  eta: (c) => -c.eta + c.dish.rating / 10,
};

function group(list: Candidate[], sortBy: SearchInput['sort_by'], limit: number) {
  const rank = RANK[sortBy ?? 'best'];
  const groups = new Map<string, Candidate[]>();
  for (const c of [...list].sort((a, b) => rank(b) - rank(a))) {
    const g = groups.get(c.restaurant.id);
    if (g) g.push(c);
    else groups.set(c.restaurant.id, [c]);
  }
  return [...groups.values()].slice(0, limit).map((g) => ({
    ...restaurantCard(g[0]!.restaurant, g[0]!.km),
    dishes: g.slice(0, DISHES_PER_RESTAURANT).map((c) => ({ ...dishCard(c.dish), eta_minutes: c.eta })),
    more_matches: Math.max(0, g.length - DISHES_PER_RESTAURANT),
  }));
}

const restaurantCard = (r: Restaurant, km: number) => ({
  restaurant_id: r.id,
  name: r.name,
  cuisine: r.cuisine,
  rating: r.rating,
  price_band: r.price_band,
  distance_km: Math.round(km * 10) / 10,
  is_open: r.is_open,
  open_hours: r.open_hours,
  description: r.description,
});

const dishCard = (d: Dish) => ({
  dish_id: d.id,
  name: d.name,
  price: d.price,
  veg_type: d.veg_type,
  jain_friendly: d.jain_friendly,
  spice_level: d.spice_level,
  allergens: d.allergens,
  rating: d.rating,
});

export async function getMenu(ctx: Ctx, profile: Profile, input: { restaurant_id: string; only_orderable?: boolean | undefined } & Tighten) {
  const restaurant = await getRestaurant(ctx.db, input.restaurant_id);
  const constraints = constraintsFor(profile, input);
  const km = distanceKm(profile, restaurant);
  const deliverable = restaurant.city === profile.city;
  const open = takesOrders(ctx, restaurant);
  const dishes = await ctx.db.query<Dish>(`SELECT ${DISH_COLS} FROM dishes d WHERE d.restaurant_id=$1 ORDER BY d.id`, [restaurant.id]);

  const rows = dishes.map((d) => {
    const why = checkDish(d, constraints).map((v) => v.detail);
    return { ...dishCard(d), eta_minutes: etaMinutes(d.prep_minutes, km), can_order: deliverable && open && !why.length, blocked_because: why };
  });
  const notes = [
    !deliverable && `${restaurant.name} is in ${restaurant.city} and does not deliver to ${profile.city}.`,
    !open && `${restaurant.name} is closed and cannot take orders.`,
  ].filter(Boolean);
  return {
    restaurant: { ...restaurantCard(restaurant, km), city: restaurant.city },
    accepts_orders: deliverable && open,
    dishes: input.only_orderable ? rows.filter((d) => d.can_order) : rows,
    note: notes.join(' '),
  };
}

/** Same-restaurant dishes the user can eat, offered when an add is blocked. */
export async function safeAlternatives(q: Queryable, blocked: Dish, constraints: Constraints) {
  const dishes = await q.query<Dish>(`SELECT ${DISH_COLS} FROM dishes d WHERE d.restaurant_id=$1`, [blocked.restaurant_id]);
  return dishes
    .filter((d) => d.id !== blocked.id && !checkDish(d, constraints).length)
    .sort((a, b) => b.rating - a.rating)
    .slice(0, 3)
    .map((d) => ({ dish_id: d.id, name: d.name, price: d.price }));
}

/** Openers for the current time of day, limited to cuisines that exist and are open in the user's city. */
export async function suggestions(ctx: Ctx, profile: Profile, minutesIst: number) {
  const slot = minutesIst < 660 ? 'morning' : minutesIst < 960 ? 'lunch' : minutesIst < 1140 ? 'evening' : minutesIst < 1380 ? 'dinner' : 'late';
  const ideas: Record<typeof slot, [string, string][]> = {
    morning: [['South Indian', 'A light South Indian breakfast'], ['Healthy', 'Something healthy to start the day']],
    lunch: [['Biryani', 'A biryani for lunch'], ['North Indian', 'A North Indian lunch'], ['Healthy', 'A light, healthy lunch']],
    evening: [['Street Food', 'Evening chaat under ₹200'], ['Desserts', 'Something sweet with chai']],
    dinner: [['North Indian', 'North Indian for dinner'], ['Biryani', 'A biryani dinner'], ['Chinese', 'Spicy Chinese tonight'], ['South Indian', 'A quick dosa dinner']],
    late: [['Desserts', 'A late-night dessert'], ['Street Food', 'A midnight snack']],
  };
  const open = await ctx.db.query<{ cuisine: string }>('SELECT DISTINCT cuisine FROM restaurants WHERE city=$1 AND is_open', [profile.city]);
  const available = new Set(open.map((r) => r.cuisine));
  const picks = ideas[slot].filter(([c]) => available.has(c)).map(([, text]) => text);
  return { slot, ideas: [...picks, `Top rated under ₹${profile.default_budget}`, 'Kuch spicy, 30 minute mein'].slice(0, 4) };
}

export const isCuisine = (s: string) => (CUISINES as readonly string[]).includes(s);
