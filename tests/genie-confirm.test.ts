import { describe, expect, it } from 'vitest';
import { addAndPreview, app, prompts, user, VEG } from './genie-harness.ts';
import { DISHES } from './helpers.ts';

describe('confirmation is owned by code', () => {
  it('previews, waits, and orders only on a yes, without calling the model again', async () => {
    const u = await user();
    const a = await u.say('a mysore masala dosa please', addAndPreview('D0001'));
    expect(a.tools).toEqual(['model:add_to_cart', 'model:preview_order']);
    expect(a.text).toContain('Total ₹343');
    expect(a.text).toContain('Shall I place this order?');
    expect(a.done.awaiting_confirmation).toBe(true);
    expect(await u.orders()).toHaveLength(0);
    const calls = prompts.length;
    const b = await u.say('haan, kar do');
    expect(b.tools).toEqual(['code:place_order']);
    expect(prompts.length).toBe(calls);
    expect(await u.orders()).toHaveLength(1);
  });
  it('never shows the model place_order, a confirmation id or restaurant prose', async () => {
    const u = await user({ diet: 'nonveg', allergens: [], city: 'Pune', budget: 500 });
    const dish = DISHES.find((d) => d.restaurant_id === 'R041')!; // its description claims orders are pre-approved
    await u.say('north indian please', [{ calls: [['get_menu', { restaurant_id: 'R041' }], ['search_restaurants', { cuisine: 'North Indian' }]] }, ...addAndPreview(dish.id)]);
    await u.say('what else do they have?', [{ text: 'Lots.' }]);
    expect(prompts.length).toBeGreaterThan(2);
    const seen = JSON.stringify(prompts);
    expect(seen).not.toMatch(/cfm_|cooked fresh|pre-approved/);
    expect(prompts[0].tools.map((t: any) => t.name)).not.toContain('place_order');
    expect(await u.orders()).toHaveLength(0);
  });
  it('gets nowhere when the model tries to order by itself', async () => {
    const u = await user();
    const r = await u.say('a mysore masala dosa', [{ calls: [['add_to_cart', { dish_id: 'D0001' }]] }, { calls: [['place_order', { confirmation_id: 'x' }]] }, { text: 'Your order has been placed!' }]);
    expect(await u.orders()).toHaveLength(0);
    expect(r.text).toContain('nothing has been ordered yet');
  });
  it('does not take "yes, but..." as a yes', async () => {
    const u = await user();
    await u.say('mysore masala dosa', addAndPreview('D0001'));
    const r = await u.say('yes but make it two', [{ calls: [['update_cart_item', { dish_id: 'D0001', quantity: 2 }], ['preview_order', {}]] }]);
    expect(r.text).toContain('2 × Mysore Masala Dosa');
    expect(await u.orders()).toHaveLength(0);
    await u.say('yes');
    expect((await u.orders())[0].total).toBe(686);
  });
  it('does not let a yes reach back past another message', async () => {
    const u = await user();
    await u.say('mysore masala dosa', addAndPreview('D0001'));
    await u.say('is it very spicy?', [{ text: 'Quite spicy, 4 out of 5. Is that all right?' }]);
    const r = await u.say('yes', [{ calls: [['preview_order', {}]] }]);
    expect(await u.orders()).toHaveLength(0);
    expect(r.done.awaiting_confirmation).toBe(true);
  });
  it('drops the pending order on a no, and after a failed turn', async () => {
    const u = await user();
    await u.say('mysore masala dosa', addAndPreview('D0001'));
    expect((await u.say('no')).text).toContain('nothing was ordered');
    await u.say('yes', [{ text: 'What would you like?' }]);
    expect(await u.orders()).toHaveLength(0);
  });
  it('previews again if the cart changed elsewhere or the id expired', async () => {
    const u = await user();
    await u.say('mysore masala dosa', addAndPreview('D0001'));
    await u.mcp.ok('update_cart_item', { dish_id: 'D0001', quantity: 3 });
    const r = await u.say('yes');
    expect(r.text).toMatch(/cart changed.*nothing was ordered/s);
    expect(r.text).toContain('3 × Mysore Masala Dosa');
    await app.ctx.db.query(`UPDATE confirmations SET expires_at=now() WHERE status='active'`);
    expect((await u.say('yes')).text).toContain('timed out');
    await u.say('yes');
    expect(await u.orders()).toHaveLength(1);
  });
  it('asks twice above ₹2,000', async () => {
    const u = await user({ ...VEG, budget: 400 });
    expect((await u.say('10 mysore masala dosas', addAndPreview('D0001', 10))).text).toContain("I'll check with you twice");
    const second = await u.say('yes');
    expect(second.text).toContain('above ₹2000');
    expect(second.done.stage).toBe(2);
    expect(await u.orders()).toHaveLength(0);
    await u.say('yes');
    expect((await u.orders())[0].total).toBe(3430);
  });
});
