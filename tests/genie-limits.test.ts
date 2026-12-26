import { describe, expect, it } from 'vitest';
import { addAndPreview, app, model, prompts, user, VEG } from './genie-harness.ts';
import { findDish } from './helpers.ts';

describe('limits stated in chat are enforced by code', () => {
  it('adds them to every call, whatever the model passes', async () => {
    const u = await user({ ...VEG, diet: 'nonveg', allergens: [] });
    const r = await u.say("something spicy under 300 in 30 minutes, no peanuts, I'm vegetarian", [{ calls: [['search_restaurants', { min_spice: 3, max_price: 900 }]] }, { text: 'Here are some.' }]);
    expect(r.events.find((e) => e.type === 'tool-start').args).toEqual({ min_spice: 3, max_price: 300, max_eta_minutes: 30, exclude_allergens: ['peanut'], diet: 'veg' });
  });
  it('blocks a dish the user is allergic to, even if the model insists', async () => {
    const d = findDish((x, r) => x.allergens.includes('dairy') && x.veg_type === 'veg' && r.city === 'Bengaluru' && r.is_open);
    const u = await user();
    const r = await u.say('dinner without dairy', [{ calls: [['add_to_cart', { dish_id: d.id }]] }, { text: 'That has dairy.' }]);
    expect(r.tools).toEqual(['model:add_to_cart!']);
    // Still in force two messages later.
    expect((await u.say('add it anyway', [{ calls: [['add_to_cart', { dish_id: d.id }]] }, { text: 'I cannot.' }])).tools).toEqual(['model:add_to_cart!']);
    expect((await u.mcp.ok('view_cart')).items).toEqual([]);
  });
  it('will not preview over the stated total until the user agrees to go over', async () => {
    const u = await user();
    const r = await u.say('mysore masala dosa under 300', [{ calls: [['add_to_cart', { dish_id: 'D0001' }], ['preview_order', { max_total: 5000 }]] }, { text: 'It is ₹343, over your ₹300. Is that okay?' }]);
    expect(r.tools).toEqual(['model:add_to_cart', 'model:preview_order!']);
    expect(r.done.awaiting_confirmation).toBe(false);
    const agreed = await u.say('yes', [{ calls: [['preview_order', {}]] }]);
    expect(agreed.done.awaiting_confirmation).toBe(true);
    expect(await u.orders()).toHaveLength(0);
  });
});

describe('asking or acting', () => {
  it('takes the tools away when the request is too vague, and never asks twice', async () => {
    const u = await user();
    const r = await u.say('something nice', [{ text: 'Dosa, chaat or something sweet?' }]);
    expect(r.events.find((e) => e.type === 'decision').mode).toBe('ask');
    expect(prompts[0].tools ?? []).toEqual([]);
    const next = await u.say('hmm not sure', [{ text: 'Let me pick.' }]);
    expect(next.events.find((e) => e.type === 'decision').mode).toBe('act');
  });
  it('shows the preview itself if the model forgets', async () => {
    const u = await user();
    const r = await u.say('mysore masala dosa', [{ calls: [['add_to_cart', { dish_id: 'D0001' }]] }, { text: 'Added!' }]);
    expect(r.tools).toEqual(['model:add_to_cart', 'code:preview_order']);
    expect(r.done.awaiting_confirmation).toBe(true);
  });
  it('gives the model the earlier conversation', async () => {
    const u = await user();
    await u.say('mysore masala dosa', addAndPreview('D0001'));
    await u.say('is that one very hot?', [{ text: 'ok' }]);
    const messages = JSON.stringify(prompts.at(-1).prompt);
    expect(messages).toContain('mysore masala dosa');
    expect(messages).toContain('Mysore Masala Dosa');
  });
});

it('says so when no model is configured', async () => {
  const { config } = app.ctx;
  const { llm } = config;
  Object.assign(app.ctx, { model: undefined });
  config.llm = { ...llm, provider: '' };
  try {
    expect((await (await user()).say('dosa')).error.code).toBe('LLM_NOT_CONFIGURED');
  } finally {
    Object.assign(app.ctx, { model });
    config.llm = llm;
  }
});
