import { createHash } from 'node:crypto';
import type { Ctx } from '../context.ts';
import type { Queryable } from '../db/client.ts';
import { AppError } from '../domain/errors.ts';
import { distanceKm, etaMinutes } from '../domain/geo.ts';
import { checkDish, constraintsFor, type Tighten } from '../domain/guardrails.ts';
import type { Constraints, Dish, Profile, Restaurant } from '../domain/types.ts';
import { getProfile } from './auth.ts';
import { DISH_COLS, RESTAURANT_COLS, safeAlternatives, takesOrders } from './catalog.ts';

export interface Cart {
  restaurant: Restaurant | null;
  lines: (Dish & { quantity: number })[];
  total: number;
  eta: number | null;
}

/** Locks the user's cart row, so concurrent edits, previews and orders by one user run one at a time. */
export async function lockCart(q: Queryable, userId: string) {
  await q.query('INSERT INTO carts (user_id) VALUES ($1) ON CONFLICT DO NOTHING', [userId]);
  await q.query('SELECT 1 FROM carts WHERE user_id=$1 FOR UPDATE', [userId]);
}

export async function loadCart(q: Queryable, profile: Profile): Promise<Cart> {
  const [restaurant] = await q.query<Restaurant>(
    `SELECT ${RESTAURANT_COLS} FROM carts c JOIN restaurants r ON r.id=c.restaurant_id WHERE c.user_id=$1`,
    [profile.user_id],
  );
  const lines = await q.query<Dish & { quantity: number }>(
    `SELECT ${DISH_COLS}, i.quantity FROM cart_items i JOIN dishes d ON d.id=i.dish_id WHERE i.user_id=$1 ORDER BY i.added_at, d.id`,
    [profile.user_id],
  );
  if (!restaurant || !lines.length) return { restaurant: null, lines: [], total: 0, eta: null };
  return {
    restaurant,
    lines,
    total: lines.reduce((sum, l) => sum + l.price * l.quantity, 0),
    eta: etaMinutes(Math.max(...lines.map((l) => l.prep_minutes)), distanceKm(profile, restaurant)),
  };
}

/** Fingerprint of everything the user agrees to: the restaurant, dishes, quantities, prices, total and address. */
export function cartHash(cart: Cart, profile: Profile): string {
  const lines = cart.lines.map((l) => [l.id, l.quantity, l.price]).sort((a, b) => String(a[0]).localeCompare(String(b[0])));
  return createHash('sha256').update(JSON.stringify([cart.restaurant?.id, lines, cart.total, profile.address, profile.lat, profile.lng])).digest('hex');
}

/** Re-checks a whole cart. The profile may have changed since the dishes were added. */
export function assertOrderable(ctx: Ctx, cart: Cart, constraints: Constraints, profile: Profile) {
  if (!cart.restaurant || !cart.lines.length) throw new AppError('CART_EMPTY', 'The cart is empty. Add a dish first.', 409);
  if (!takesOrders(ctx, cart.restaurant)) {
    throw new AppError('RESTAURANT_CLOSED', `${cart.restaurant.name} is closed and cannot take orders.`, 409);
  }
  if (cart.restaurant.city !== profile.city) {
    throw new AppError('NOT_DELIVERABLE', `${cart.restaurant.name} does not deliver to ${profile.city}.`, 409);
  }
  const blocked = cart.lines.flatMap((l) => {
    const why = checkDish(l, constraints);
    return why.length ? [{ dish_id: l.id, name: l.name, reasons: why.map((v) => v.detail) }] : [];
  });
  if (blocked.length) {
    throw new AppError('CART_HAS_BLOCKED_ITEMS', `Remove these before ordering: ${blocked.map((b) => `${b.name} (${b.reasons.join(', ')})`).join('; ')}.`, 409, { blocked });
  }
}

export function presentCart(ctx: Ctx, cart: Cart, profile: Profile) {
  const constraints = constraintsFor(profile);
  const overBy = Math.max(0, cart.total - profile.default_budget);
  const second = cart.total > ctx.config.highValueThreshold;
  const warnings = [
    overBy > 0 && `The total ₹${cart.total} is ₹${overBy} over the user's usual budget of ₹${profile.default_budget}. Tell them.`,
    second && `The total is above ₹${ctx.config.highValueThreshold}, so the user must confirm twice.`,
    cart.restaurant && !takesOrders(ctx, cart.restaurant) && `${cart.restaurant.name} is closed right now.`,
    ...cart.lines.map((l) => {
      const why = checkDish(l, constraints);
      return why.length > 0 && `${l.name} can no longer be ordered: ${why.map((v) => v.detail).join(', ')}.`;
    }),
    constraints.untracked.length > 0 && cart.lines.length > 0
      && `Twiggy has no data for ${constraints.untracked.join(', ')}. The user should check with the restaurant.`,
  ].filter((w): w is string => !!w);
  return {
    restaurant: cart.restaurant && { restaurant_id: cart.restaurant.id, name: cart.restaurant.name, cuisine: cart.restaurant.cuisine },
    items: cart.lines.map((l) => ({
      dish_id: l.id, name: l.name, quantity: l.quantity, unit_price: l.price, line_total: l.price * l.quantity,
      veg_type: l.veg_type, spice_level: l.spice_level, allergens: l.allergens,
    })),
    item_count: cart.lines.reduce((n, l) => n + l.quantity, 0),
    total: cart.total,
    eta_minutes: cart.eta,
    default_budget: profile.default_budget,
    over_budget_by: overBy,
    needs_second_confirmation: second,
    warnings,
  };
}
export type CartView = ReturnType<typeof presentCart>;

export async function viewCart(ctx: Ctx, userId: string): Promise<CartView> {
  const profile = await getProfile(ctx, userId);
  return presentCart(ctx, await loadCart(ctx.db, profile), profile);
}

export interface AddInput extends Tighten {
  dish_id: string;
  quantity?: number | undefined;
  replace_cart?: boolean | undefined;
}

export const addToCart = (ctx: Ctx, userId: string, input: AddInput) =>
  mutate(ctx, userId, async (q, profile, cart) => {
    const quantity = input.quantity ?? 1;
    const [dish] = await q.query<Dish>(`SELECT ${DISH_COLS} FROM dishes d WHERE d.id=$1`, [input.dish_id]);
    if (!dish) throw new AppError('DISH_NOT_FOUND', `There is no dish with id ${input.dish_id.slice(0, 20)}. Use ids from search_restaurants or get_menu.`, 404);
    const [restaurant] = await q.query<Restaurant>(`SELECT ${RESTAURANT_COLS} FROM restaurants r WHERE r.id=$1`, [dish.restaurant_id]);

    // Safety first: whatever else is wrong with the request, an unsafe dish is reported as unsafe.
    const constraints = constraintsFor(profile, input);
    const why = checkDish(dish, constraints);
    if (why.length) {
      const allergen = why.some((v) => v.type === 'allergen');
      throw new AppError(
        allergen ? 'ALLERGEN_BLOCKED' : 'DIET_BLOCKED',
        `${dish.name} was not added: ${why.map((v) => v.detail).join('; ')}. This cannot be overridden from chat.`,
        422,
        { reasons: why.map((v) => v.detail), safe_alternatives: await safeAlternatives(q, dish, constraints) },
      );
    }
    if (restaurant!.city !== profile.city) {
      throw new AppError('NOT_DELIVERABLE', `${restaurant!.name} is in ${restaurant!.city} and does not deliver to ${profile.city}.`, 422);
    }
    if (!takesOrders(ctx, restaurant!)) {
      throw new AppError('RESTAURANT_CLOSED', `${restaurant!.name} is closed and cannot take orders.`, 422);
    }
    if (cart.restaurant && cart.restaurant.id !== restaurant!.id) {
      if (!input.replace_cart) {
        throw new AppError('DIFFERENT_RESTAURANT', `The cart already has dishes from ${cart.restaurant.name}, and an order comes from one restaurant. Set replace_cart=true to start a new cart from ${restaurant!.name}.`, 409, { current_restaurant: cart.restaurant.name });
      }
      await q.query('DELETE FROM cart_items WHERE user_id=$1', [userId]);
    }
    const current = cart.lines.find((l) => l.id === dish.id)?.quantity ?? 0;
    assertQuantity(ctx, current + quantity, dish.name);
    await q.query('UPDATE carts SET restaurant_id=$2, updated_at=now() WHERE user_id=$1', [userId, restaurant!.id]);
    await q.query(
      `INSERT INTO cart_items (user_id,dish_id,quantity) VALUES ($1,$2,$3)
       ON CONFLICT (user_id,dish_id) DO UPDATE SET quantity=cart_items.quantity + excluded.quantity`,
      [userId, dish.id, quantity],
    );
  });

/** Sets an exact quantity; 0 removes the dish. */
export const updateCartItem = (ctx: Ctx, userId: string, input: { dish_id: string; quantity: number }) =>
  mutate(ctx, userId, async (q, _profile, cart) => {
    const line = cart.lines.find((l) => l.id === input.dish_id);
    if (!line) {
      throw new AppError('NOT_IN_CART', `Dish ${input.dish_id.slice(0, 20)} is not in the cart.`, 404, { in_cart: cart.lines.map((l) => ({ dish_id: l.id, name: l.name })) });
    }
    if (input.quantity > 0) {
      assertQuantity(ctx, input.quantity, line.name);
      await q.query('UPDATE cart_items SET quantity=$3 WHERE user_id=$1 AND dish_id=$2', [userId, line.id, input.quantity]);
    } else {
      await q.query('DELETE FROM cart_items WHERE user_id=$1 AND dish_id=$2', [userId, line.id]);
      if (cart.lines.length === 1) await q.query('UPDATE carts SET restaurant_id=NULL WHERE user_id=$1', [userId]);
    }
  });

export async function emptyCart(q: Queryable, userId: string) {
  await q.query('DELETE FROM cart_items WHERE user_id=$1', [userId]);
  await q.query('UPDATE carts SET restaurant_id=NULL, updated_at=now() WHERE user_id=$1', [userId]);
}

export const clearCart = (ctx: Ctx, userId: string) => mutate(ctx, userId, (q) => emptyCart(q, userId));

function assertQuantity(ctx: Ctx, quantity: number, name: string) {
  const max = ctx.config.maxQuantityPerDish;
  if (quantity > max) throw new AppError('QUANTITY_LIMIT', `At most ${max} of ${name} per order.`, 422, { max });
}

async function mutate(ctx: Ctx, userId: string, fn: (q: Queryable, profile: Profile, cart: Cart) => Promise<void>): Promise<CartView> {
  const view = await ctx.db.tx(async (q) => {
    await lockCart(q, userId);
    const profile = await getProfile(ctx, userId, q);
    await fn(q, profile, await loadCart(q, profile));
    return presentCart(ctx, await loadCart(q, profile), profile);
  });
  ctx.bus.emit(`cart:${userId}`, view);
  return view;
}
