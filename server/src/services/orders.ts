import { randomBytes } from 'node:crypto';
import type { Ctx } from '../context.ts';
import type { Queryable } from '../db/client.ts';
import { AppError } from '../domain/errors.ts';
import { constraintsFor, type Tighten } from '../domain/guardrails.ts';
import { ORDER_STATUSES, type OrderStatus } from '../domain/types.ts';
import { getProfile } from './auth.ts';
import { assertOrderable, cartHash, emptyCart, loadCart, lockCart, presentCart, viewCart } from './cart.ts';

/** Seconds in each stage before moving on. Compressed so a demo order arrives in about three minutes. */
const FLOW: Partial<Record<OrderStatus, { next: OrderStatus; seconds: number }>> = {
  PLACED: { next: 'ACCEPTED', seconds: 20 },
  ACCEPTED: { next: 'PREPARING', seconds: 40 },
  PREPARING: { next: 'OUT_FOR_DELIVERY', seconds: 45 },
  OUT_FOR_DELIVERY: { next: 'DELIVERED', seconds: 60 },
};
const CANCELLABLE: OrderStatus[] = ['PLACED', 'ACCEPTED'];
const STATUS_TEXT: Record<OrderStatus, string> = {
  PLACED: 'Sent to the restaurant, waiting for them to accept.',
  ACCEPTED: 'The restaurant accepted the order.',
  PREPARING: 'The kitchen is cooking it.',
  OUT_FOR_DELIVERY: 'A rider has picked it up and is on the way.',
  DELIVERED: 'Delivered.',
  CANCELLED: 'Cancelled.',
};

const confirmationId = () => `cfm_${randomBytes(24).toString('base64url')}`;
const orderId = () => `ORD-${randomBytes(5).toString('hex').toUpperCase()}`;

async function createConfirmation(ctx: Ctx, q: Queryable, c: { userId: string; hash: string; total: number; constraints: Tighten; stage: 1 | 2 }) {
  await q.query(`UPDATE confirmations SET status='superseded' WHERE user_id=$1 AND status='active'`, [c.userId]);
  const id = confirmationId();
  const expiresAt = new Date(Date.now() + ctx.config.confirmationTtlSec * 1000);
  await q.query(
    'INSERT INTO confirmations (id,user_id,cart_hash,total,constraints,stage,expires_at) VALUES ($1,$2,$3,$4,$5::jsonb,$6,$7)',
    [id, c.userId, c.hash, c.total, JSON.stringify(c.constraints), c.stage, expiresAt],
  );
  return { id, expires_at: expiresAt.toISOString() };
}

/** Validates the cart and issues a single-use confirmation id bound to exactly what is shown. */
export async function previewOrder(ctx: Ctx, userId: string, input: Tighten & { max_total?: number | undefined } = {}) {
  return ctx.db.tx(async (q) => {
    await lockCart(q, userId);
    const profile = await getProfile(ctx, userId, q);
    const cart = await loadCart(q, profile);
    const extra: Tighten = { diet: input.diet, exclude_allergens: input.exclude_allergens };
    assertOrderable(ctx, cart, constraintsFor(profile, extra), profile);
    if (input.max_total !== undefined && cart.total > input.max_total) {
      throw new AppError('OVER_REQUESTED_BUDGET', `The total is ₹${cart.total}, above the ₹${input.max_total} the user asked for. No confirmation id was issued. Change the cart, or ask the user to raise the limit.`, 409, { total: cart.total, max_total: input.max_total });
    }
    const confirmation = await createConfirmation(ctx, q, { userId, hash: cartHash(cart, profile), total: cart.total, constraints: extra, stage: 1 });
    const view = presentCart(ctx, cart, profile);
    return {
      confirmation_id: confirmation.id,
      expires_at: confirmation.expires_at,
      deliver_to: profile.address,
      cart: view,
      ask_the_user: `${view.items.map((i) => `${i.quantity} × ${i.name}`).join(', ')} from ${view.restaurant!.name}, ₹${view.total}, about ${view.eta_minutes} minutes, to ${profile.address}. Shall I place this order?`,
    };
  });
}

/**
 * The only way to create an order. In one transaction: the confirmation must belong to this user,
 * be active and unexpired, and match the cart as it is now; then every safety rule runs again.
 */
export async function placeOrder(ctx: Ctx, userId: string, id: string) {
  const threshold = ctx.config.highValueThreshold;
  const result = await ctx.db.tx(async (q) => {
    await lockCart(q, userId);
    const [c] = await q.query<{ cart_hash: string; total: number; constraints: Tighten; stage: number; status: string; order_id: string | null; expired: boolean }>(
      `SELECT cart_hash, total, constraints, stage, status, order_id, expires_at <= now() AS expired
       FROM confirmations WHERE id=$1 AND user_id=$2 FOR UPDATE`,
      [id, userId],
    );
    if (!c) throw new AppError('CONFIRMATION_INVALID', 'That confirmation id is not valid. Call preview_order, show the user the result, and use the id it returns.', 409);
    if (c.status === 'used') throw new AppError('CONFIRMATION_USED', `That confirmation id was already used for order ${c.order_id}.`, 409, { order_id: c.order_id });
    if (c.status === 'superseded') throw new AppError('CONFIRMATION_SUPERSEDED', 'A newer preview replaced that confirmation id. Use the latest one.', 409);
    if (c.expired) throw new AppError('CONFIRMATION_EXPIRED', 'That confirmation id has expired. Call preview_order again and ask the user again.', 409);

    const profile = await getProfile(ctx, userId, q);
    const cart = await loadCart(q, profile);
    assertOrderable(ctx, cart, constraintsFor(profile, c.constraints), profile);
    const hash = cartHash(cart, profile);
    if (hash !== c.cart_hash) throw new AppError('CART_CHANGED', 'The cart or address changed after the preview. Call preview_order again and ask the user again.', 409);

    if (cart.total > threshold && c.stage === 1) {
      return { second: await createConfirmation(ctx, q, { userId, hash, total: cart.total, constraints: c.constraints, stage: 2 }), total: cart.total };
    }

    const newId = orderId();
    await q.query(
      `INSERT INTO orders (id,user_id,restaurant_id,confirmation_id,status,total,address,eta_minutes,next_transition_at)
       VALUES ($1,$2,$3,$4,'PLACED',$5,$6,$7,$8)`,
      [newId, userId, cart.restaurant!.id, id, cart.total, profile.address, cart.eta, new Date(Date.now() + stageMs(ctx, 'PLACED'))],
    );
    for (const l of cart.lines) {
      await q.query('INSERT INTO order_items (order_id,dish_id,name,unit_price,quantity) VALUES ($1,$2,$3,$4,$5)', [newId, l.id, l.name, l.price, l.quantity]);
    }
    await q.query(`INSERT INTO order_events (order_id,status) VALUES ($1,'PLACED')`, [newId]);
    await q.query(`UPDATE confirmations SET status='used', order_id=$2 WHERE id=$1`, [id, newId]);
    await emptyCart(q, userId);
    return { orderId: newId };
  });

  // Thrown after commit: the second confirmation must survive.
  if ('second' in result) {
    throw new AppError(
      'SECOND_CONFIRMATION_REQUIRED',
      `Nothing was ordered yet. ₹${result.total} is above ₹${threshold}, so ask the user a second time. If they say yes again, call place_order with the new confirmation_id.`,
      409,
      { confirmation_id: result.second!.id, expires_at: result.second!.expires_at, total: result.total },
    );
  }
  const order = await getOrder(ctx, userId, result.orderId!);
  ctx.bus.emit(`cart:${userId}`, await viewCart(ctx, userId));
  ctx.bus.emit(`order:${userId}`, order);
  return order;
}

const stageMs = (ctx: Ctx, status: OrderStatus) => ((FLOW[status]?.seconds ?? 0) * 1000) / ctx.config.simSpeed;

interface OrderRow {
  id: string; status: OrderStatus; total: number; address: string; eta_minutes: number; placed_at: Date; restaurant_id: string; restaurant_name: string;
}
const ORDER_SELECT = `SELECT o.id, o.status, o.total, o.address, o.eta_minutes, o.placed_at, o.restaurant_id, r.name AS restaurant_name
  FROM orders o JOIN restaurants r ON r.id=o.restaurant_id`;

async function present(q: Queryable, o: OrderRow) {
  const items = await q.query<{ dish_id: string; name: string; unit_price: number; quantity: number }>(
    'SELECT dish_id, name, unit_price, quantity FROM order_items WHERE order_id=$1 ORDER BY dish_id', [o.id]);
  const events = await q.query<{ status: OrderStatus; at: Date }>('SELECT status, at FROM order_events WHERE order_id=$1', [o.id]);
  // By stage, not by clock: the app and the database may disagree about the time by a moment.
  events.sort((a, b) => ORDER_STATUSES.indexOf(a.status) - ORDER_STATUSES.indexOf(b.status));
  return {
    order_id: o.id,
    status: o.status,
    status_text: STATUS_TEXT[o.status],
    restaurant: { restaurant_id: o.restaurant_id, name: o.restaurant_name },
    items,
    total: o.total,
    deliver_to: o.address,
    eta_minutes: o.eta_minutes,
    placed_at: new Date(o.placed_at).toISOString(),
    can_cancel: CANCELLABLE.includes(o.status),
    timeline: events.map((e) => ({ status: e.status, at: new Date(e.at).toISOString() })),
  };
}
export type OrderView = Awaited<ReturnType<typeof present>>;

/** The given order, or the user's latest. Another user's order id looks exactly like one that does not exist. */
export async function getOrder(ctx: Ctx, userId: string, id?: string): Promise<OrderView> {
  const find = async () => {
    const [row] = id
      ? await ctx.db.query<OrderRow>(`${ORDER_SELECT} WHERE o.user_id=$1 AND o.id=$2`, [userId, id])
      : await ctx.db.query<OrderRow>(`${ORDER_SELECT} WHERE o.user_id=$1 ORDER BY o.placed_at DESC LIMIT 1`, [userId]);
    if (!row) throw new AppError('ORDER_NOT_FOUND', id ? 'You have no order with that id.' : 'You have no orders yet.', 404);
    return row;
  };
  const row = await find();
  return present(ctx.db, (await advance(ctx, row.id)) ? await find() : row);
}

export async function listOrders(ctx: Ctx, userId: string, limit = 20) {
  const rows = await ctx.db.query<OrderRow>(`${ORDER_SELECT} WHERE o.user_id=$1 ORDER BY o.placed_at DESC LIMIT $2`, [userId, limit]);
  return Promise.all(rows.map((r) => present(ctx.db, r)));
}

export async function cancelOrder(ctx: Ctx, userId: string, id: string) {
  const { status } = await getOrder(ctx, userId, id);
  const changed = await ctx.db.tx(async (q) => {
    const rows = await q.query(
      `UPDATE orders SET status='CANCELLED', next_transition_at=NULL WHERE id=$1 AND user_id=$2 AND status = ANY($3::text[]) RETURNING id`,
      [id, userId, CANCELLABLE],
    );
    if (rows.length) await q.query(`INSERT INTO order_events (order_id,status) VALUES ($1,'CANCELLED')`, [id]);
    return rows.length > 0;
  });
  if (!changed) {
    throw new AppError('CANNOT_CANCEL', status === 'CANCELLED' ? 'That order is already cancelled.' : `Too late to cancel: the order is ${status}. Orders can be cancelled until the kitchen starts.`, 409, { status });
  }
  const order = await getOrder(ctx, userId, id);
  ctx.bus.emit(`order:${userId}`, order);
  return order;
}

/**
 * Moves one order through every stage that is due. Timing is anchored to the scheduled time, not to
 * "now", so an order catches up correctly after the server has slept. The status guard in the
 * UPDATE makes it safe to run from several places at once.
 */
export async function advance(ctx: Ctx, id: string): Promise<boolean> {
  let moved = false;
  for (;;) {
    const step = await ctx.db.tx(async (q) => {
      const [o] = await q.query<{ user_id: string; status: OrderStatus; next_transition_at: Date }>(
        'SELECT user_id, status, next_transition_at FROM orders WHERE id=$1 AND next_transition_at <= now() FOR UPDATE', [id]);
      const flow = o && FLOW[o.status];
      if (!o || !flow) return null;
      const due = new Date(o.next_transition_at);
      const after = FLOW[flow.next] ? new Date(due.getTime() + stageMs(ctx, flow.next)) : null;
      await q.query('UPDATE orders SET status=$2, next_transition_at=$3 WHERE id=$1', [id, flow.next, after]);
      await q.query('INSERT INTO order_events (order_id,status,at) VALUES ($1,$2,$3) ON CONFLICT DO NOTHING', [id, flow.next, due]);
      return { userId: o.user_id };
    });
    if (!step) return moved;
    moved = true;
    const [row] = await ctx.db.query<OrderRow>(`${ORDER_SELECT} WHERE o.id=$1`, [id]);
    ctx.bus.emit(`order:${step.userId}`, await present(ctx.db, row!));
  }
}

export function startSimulator(ctx: Ctx) {
  let running = false;
  const tick = async () => {
    if (running) return;
    running = true;
    try {
      const due = await ctx.db.query<{ id: string }>('SELECT id FROM orders WHERE next_transition_at <= now() ORDER BY next_transition_at LIMIT 100');
      for (const { id } of due) await advance(ctx, id);
    } catch (err) {
      console.error('[simulator]', (err as Error).message);
    } finally {
      running = false;
    }
  };
  const timer = setInterval(tick, ctx.config.simTickMs);
  return () => clearInterval(timer);
}
