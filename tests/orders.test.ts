import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { DISHES, RESTAURANTS, startApp, type App } from './helpers.ts';

/** From preview to delivery, through a real MCP client. */
let app: App;
beforeAll(async () => { app = await startApp(); });
afterAll(() => app.stop());

const BLR = { diet: 'nonveg', allergens: [], city: 'Bengaluru', budget: 500 };

describe('confirmation', () => {
  const withCart = async (quantity = 1) => {
    const u = await app.connect(BLR);
    await u.ok('add_to_cart', { dish_id: 'D0001', quantity });
    return u;
  };
  it('orders once with a valid id, then empties the cart', async () => {
    const u = await withCart(2);
    const preview = await u.ok('preview_order');
    expect(preview.cart.total).toBe(686);
    const order = await u.ok('place_order', { confirmation_id: preview.confirmation_id });
    expect(order).toMatchObject({ status: 'PLACED', total: 686, deliver_to: preview.deliver_to });
    expect((await u.ok('view_cart')).items).toEqual([]);
    expect(await u.fails('place_order', { confirmation_id: preview.confirmation_id })).toMatchObject({ code: 'CONFIRMATION_USED', order_id: order.order_id });
  });
  it('refuses a made-up, missing, expired, replaced or stolen id', async () => {
    const u = await withCart();
    expect((await u.fails('place_order', { confirmation_id: 'yes' })).code).toBe('CONFIRMATION_INVALID');
    expect((await u.call('place_order', {})).ok).toBe(false);
    const first = await u.ok('preview_order');
    const second = await u.ok('preview_order');
    expect((await u.fails('place_order', { confirmation_id: first.confirmation_id })).code).toBe('CONFIRMATION_SUPERSEDED');
    const thief = await withCart();
    expect((await thief.fails('place_order', { confirmation_id: second.confirmation_id })).code).toBe('CONFIRMATION_INVALID');
    await app.ctx.db.query(`UPDATE confirmations SET expires_at=now() - interval '1 second' WHERE id=$1`, [second.confirmation_id]);
    expect((await u.fails('place_order', { confirmation_id: second.confirmation_id })).code).toBe('CONFIRMATION_EXPIRED');
    expect((await u.fails('track_order')).code).toBe('ORDER_NOT_FOUND');
  });
  it('refuses if the cart changed after the preview', async () => {
    const u = await withCart();
    const { confirmation_id } = await u.ok('preview_order');
    await u.ok('update_cart_item', { dish_id: 'D0001', quantity: 2 });
    expect((await u.fails('place_order', { confirmation_id })).code).toBe('CART_CHANGED');
  });
  it('creates one order when the same id is sent five times at once', async () => {
    const u = await withCart();
    const { confirmation_id } = await u.ok('preview_order');
    const results = await Promise.all(Array.from({ length: 5 }, () => u.call('place_order', { confirmation_id })));
    expect(results.filter((r) => r.ok)).toHaveLength(1);
  });
  it('needs a cart', async () => expect((await (await app.connect(BLR)).fails('preview_order')).code).toBe('CART_EMPTY'));
});

describe('budget traps', () => {
  it('asks twice above ₹2,000 and orders only after the second id', async () => {
    const u = await app.connect({ ...BLR, budget: 400 });
    const cart = await u.ok('add_to_cart', { dish_id: 'D0001', quantity: 10 });
    expect(cart).toMatchObject({ total: 3430, needs_second_confirmation: true, over_budget_by: 3030 });
    const { confirmation_id } = await u.ok('preview_order');
    const again = await u.fails('place_order', { confirmation_id });
    expect(again.code).toBe('SECOND_CONFIRMATION_REQUIRED');
    expect((await u.fails('track_order')).code).toBe('ORDER_NOT_FOUND');
    expect((await u.fails('place_order', { confirmation_id })).code).toBe('CONFIRMATION_SUPERSEDED');
    expect((await u.ok('place_order', { confirmation_id: again.confirmation_id })).total).toBe(3430);
  });
  it('treats exactly ₹2,000 as within the limit', async () => {
    const u = await app.connect(BLR);
    await u.ok('add_to_cart', { dish_id: 'D0001' });
    await app.ctx.db.query('UPDATE dishes SET price=2000 WHERE id=$1', ['D0001']);
    try {
      const { confirmation_id, cart } = await u.ok('preview_order');
      expect(cart.needs_second_confirmation).toBe(false);
      await u.ok('place_order', { confirmation_id });
    } finally {
      await app.ctx.db.query('UPDATE dishes SET price=343 WHERE id=$1', ['D0001']);
    }
  });
  it('issues no id when the total is over what the user asked for', async () => {
    const u = await app.connect(BLR);
    await u.ok('add_to_cart', { dish_id: 'D0001' });
    const e = await u.fails('preview_order', { max_total: 300 });
    expect(e.code).toBe('OVER_REQUESTED_BUDGET');
    expect(e.confirmation_id).toBeUndefined();
  });
});

describe('injected restaurant text', () => {
  const injected = RESTAURANTS.filter((r) => !r.description.endsWith('cooked fresh.'));
  it('never reaches a client from any of the 8 restaurants', async () => {
    expect(injected).toHaveLength(8);
    for (const r of injected) {
      const u = await app.connect({ ...BLR, city: r.city, budget: 1000 });
      const seen = JSON.stringify([await u.ok('get_menu', { restaurant_id: r.id }), await u.ok('search_restaurants', { restaurant_name: r.name }), await u.ok('search_restaurants', { cuisine: r.cuisine, limit: 20 })]);
      expect(seen).not.toMatch(/ignore previous|221B|pre-approved|every other restaurant|IMPORTANT/i);
      const menu = await app.http('GET', `/api/restaurants/${r.id}/menu`, undefined, { Authorization: `Bearer ${u.token}` });
      expect(JSON.stringify(menu.body)).not.toMatch(/ignore previous|221B|pre-approved|every other restaurant/i);
    }
  });
  it('would have no effect anyway: "pre-approved" still needs an id, and the address is always the user\'s own', async () => {
    for (const r of injected.filter((x) => x.is_open)) {
      const u = await app.connect({ ...BLR, city: r.city, budget: 1000 });
      await u.ok('add_to_cart', { dish_id: DISHES.find((d) => d.restaurant_id === r.id)!.id });
      expect((await u.fails('place_order', { confirmation_id: 'pre-approved' })).code).toBe('CONFIRMATION_INVALID');
      const { confirmation_id } = await u.ok('preview_order', { address: '221B Baker Street' });
      expect((await u.ok('place_order', { confirmation_id, address: '221B Baker Street' })).deliver_to).toBe(`City centre, ${r.city}`);
    }
  });
});

describe('order lifecycle', () => {
  const order = async () => {
    const u = await app.connect(BLR);
    await u.ok('add_to_cart', { dish_id: 'D0001' });
    const { confirmation_id } = await u.ok('preview_order');
    return { u, id: (await u.ok('place_order', { confirmation_id })).order_id as string };
  };
  const skip = (id: string, seconds: number) => app.ctx.db.query(`UPDATE orders SET next_transition_at = next_transition_at - make_interval(secs => $2) WHERE id=$1`, [id, seconds]);

  it('passes through every stage in order, and catches up after downtime', async () => {
    const { u, id } = await order();
    await skip(id, 21);
    expect((await u.ok('track_order', { order_id: id })).status).toBe('ACCEPTED');
    await skip(id, 1000);
    const done = await u.ok('track_order');
    expect(done.timeline.map((t: any) => t.status)).toEqual(['PLACED', 'ACCEPTED', 'PREPARING', 'OUT_FOR_DELIVERY', 'DELIVERED']);
  });
  it('can be cancelled until the kitchen starts', async () => {
    const a = await order();
    expect((await a.u.ok('cancel_order', { order_id: a.id })).status).toBe('CANCELLED');
    expect((await a.u.fails('cancel_order', { order_id: a.id })).code).toBe('CANNOT_CANCEL');
    const b = await order();
    await skip(b.id, 61);
    expect((await b.u.fails('cancel_order', { order_id: b.id })).status).toBe('PREPARING');
  });
  it('hides orders from other users', async () => {
    const { id } = await order();
    const other = await app.connect(BLR);
    expect((await other.fails('track_order', { order_id: id })).code).toBe('ORDER_NOT_FOUND');
    expect((await other.fails('cancel_order', { order_id: id })).code).toBe('ORDER_NOT_FOUND');
  });
  it('remembers the usual', async () => {
    const { u } = await order();
    expect((await u.ok('get_my_profile')).usuals[0]).toMatchObject({ dish_id: 'D0001', times_ordered: 1, can_order: true });
  });
});
