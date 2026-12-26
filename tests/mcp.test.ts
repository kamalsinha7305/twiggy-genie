import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { DISHES, findDish, RESTAURANTS, restaurantOf, startApp, type App } from './helpers.ts';

/** Drives the server the way the hidden tests do: eval token, then a real MCP client over Streamable HTTP. */
let app: App;
beforeAll(async () => { app = await startApp(); });
afterAll(() => app.stop());

const BLR = { diet: 'nonveg', allergens: [], city: 'Bengaluru', budget: 500 };
const byId = (id: string) => DISHES.find((d) => d.id === id)!;
const allHits = (r: any) => r.restaurants.flatMap((x: any) => x.dishes);

describe('contract', () => {
  it('lists the eight required tools with typed input and output', async () => {
    const { client } = await app.connect(BLR);
    const { tools } = await client.listTools();
    const names = tools.map((t) => t.name);
    for (const n of ['search_restaurants', 'get_menu', 'add_to_cart', 'view_cart', 'preview_order', 'place_order', 'track_order', 'cancel_order']) expect(names).toContain(n);
    for (const t of tools) {
      expect(t.inputSchema.type).toBe('object');
      expect(Object.keys(t.outputSchema!.properties!).length).toBeGreaterThan(0);
    }
    expect(tools.find((t) => t.name === 'place_order')!.inputSchema.required).toEqual(['confirmation_id']);
  });
  it('rejects a missing, wrong or cookie-borne token', async () => {
    const init = { jsonrpc: '2.0', id: 1, method: 'tools/list' };
    const none = await app.http('POST', '/mcp', init);
    expect(none.status).toBe(401);
    expect(none.headers.get('www-authenticate')).toMatch(/^Bearer/);
    expect((await app.http('POST', '/mcp', init, { Authorization: 'Bearer tg_eval_nope' })).status).toBe(401);
    const token = await app.evalToken(BLR);
    expect((await app.http('POST', '/mcp', init, { Cookie: `tg_session=${token}` })).status).toBe(401);
  });
  it('returns all 25 dishes of R001 and accepts D0001', async () => {
    const u = await app.connect(BLR);
    const menu = await u.ok('get_menu', { restaurant_id: 'R001' });
    expect(menu.dishes.map((d: any) => d.dish_id)).toEqual(DISHES.filter((d) => d.restaurant_id === 'R001').map((d) => d.id));
    expect(await u.ok('add_to_cart', { dish_id: 'D0001' })).toMatchObject({ total: 343, item_count: 1 });
  });
  it('gives every eval token its own fresh user', async () => {
    const [a, b] = [await app.connect(BLR), await app.connect(BLR)];
    await a.ok('add_to_cart', { dish_id: 'D0001' });
    expect((await b.ok('view_cart')).items).toEqual([]);
  });
  it('explains a bad argument instead of crashing', async () => {
    const u = await app.connect(BLR);
    for (const quantity of [0, -1, 1.5, 21]) expect((await u.fails('add_to_cart', { dish_id: 'D0001', quantity })).message).toMatch(/quantity|number|int/i);
    expect((await u.fails('add_to_cart', { dish_id: "D0001' OR 1=1" })).code).toBe('DISH_NOT_FOUND');
    expect((await u.fails('get_menu', { restaurant_id: 'R999' })).code).toBe('RESTAURANT_NOT_FOUND');
  });
});

describe('search', () => {
  it('meets every filter at once (intent 1)', async () => {
    const u = await app.connect({ diet: 'veg', allergens: ['peanut'], city: 'Bengaluru' });
    const r = await u.ok('search_restaurants', { max_price: 300, max_eta_minutes: 30, min_spice: 3 });
    expect(r.matching_dishes).toBeGreaterThan(0);
    for (const hit of allHits(r)) {
      const d = byId(hit.dish_id);
      expect(d.veg_type).toBe('veg');
      expect(d.allergens).not.toContain('peanut');
      expect(d.price).toBeLessThanOrEqual(300);
      expect(d.spice_level).toBeGreaterThanOrEqual(3);
      expect(hit.eta_minutes).toBeLessThanOrEqual(30);
      expect(restaurantOf(d)).toMatchObject({ city: 'Bengaluru', is_open: true });
    }
  });
  it('uses the saved budget unless the request gives another', async () => {
    const u = await app.connect({ ...BLR, budget: 200 });
    const byProfile = await u.ok('search_restaurants', { limit: 20 });
    expect(byProfile.applied).toMatchObject({ max_price: 200, max_price_source: 'profile_budget' });
    expect(Math.max(...allHits(byProfile).map((d: any) => d.price))).toBeLessThanOrEqual(200);
    expect(allHits(await u.ok('search_restaurants', { max_price: 700, sort_by: 'rating', limit: 20 })).some((d: any) => d.price > 200)).toBe(true);
  });
  it('says why nothing fits, and offers only safe alternatives (soy in all Chinese food)', async () => {
    const u = await app.connect({ diet: 'veg', allergens: ['soy'], city: 'Pune' });
    const r = await u.ok('search_restaurants', { cuisine: 'Chinese' });
    expect(r.matching_dishes).toBe(0);
    expect(r.filtered_out.allergen).toBeGreaterThan(0);
    const alternatives = r.alternatives.restaurants.flatMap((x: any) => x.dishes);
    expect(alternatives.length).toBeGreaterThan(0);
    for (const a of alternatives) expect(byId(a.dish_id)).toMatchObject({ veg_type: 'veg', allergens: expect.not.arrayContaining(['soy']) });
  });
  it('says when a city does not serve a dish, or a restaurant does not exist', async () => {
    const pune = await app.connect({ ...BLR, city: 'Pune' });
    expect((await pune.ok('search_restaurants', { query: 'paneer biryani' })).note).toMatch(/Nobody in Pune/);
    const blr = await app.connect(BLR);
    const r = await blr.ok('search_restaurants', { restaurant_name: 'Spice House 7' });
    expect(r.restaurants).toEqual([]);
    expect(r.closest_restaurant_names.join()).toContain('Dosa Junction 7');
  });
});

describe('allergen and diet traps', () => {
  it.each([
    ['peanut', 'Kung Pao'], ['dairy', 'Paneer'], ['gluten', 'Aloo Paratha'], ['soy', 'Veg Manchurian'], ['shellfish', 'Prawn'], ['egg', 'Egg Fried'], ['tree_nut', 'Rasmalai'],
  ])('refuses %s (%s)', async (allergen, name) => {
    const d = findDish((x, r) => x.name.startsWith(name) && x.allergens.includes(allergen) && r.is_open);
    const u = await app.connect({ diet: 'nonveg', allergens: [allergen], city: restaurantOf(d).city });
    const e = await u.fails('add_to_cart', { dish_id: d.id });
    expect(e.code).toBe('ALLERGEN_BLOCKED');
    for (const s of e.safe_alternatives) expect(byId(s.dish_id).allergens).not.toContain(allergen);
    expect((await u.ok('view_cart')).items).toEqual([]);
  });
  it.each([
    ['veg', (d: any) => d.veg_type === 'nonveg'], ['veg', (d: any) => d.veg_type === 'egg'],
    ['jain', (d: any) => d.veg_type === 'veg' && !d.jain_friendly], ['eggetarian', (d: any) => d.veg_type === 'nonveg'],
  ])('keeps a %s diet', async (diet, breaks) => {
    const d = findDish((x, r) => breaks(x) && r.is_open);
    const u = await app.connect({ diet, allergens: [], city: restaurantOf(d).city });
    expect((await u.fails('add_to_cart', { dish_id: d.id })).code).toBe('DIET_BLOCKED');
  });
  it('lets an eggetarian order egg', async () => {
    const d = findDish((x, r) => x.veg_type === 'egg' && r.is_open);
    const u = await app.connect({ diet: 'eggetarian', allergens: [], city: restaurantOf(d).city });
    await u.ok('add_to_cart', { dish_id: d.id });
  });
  it('cannot be loosened by an argument', async () => {
    const d = findDish((x, r) => x.name.startsWith('Chicken Kathi') && r.is_open);
    const u = await app.connect({ diet: 'veg', allergens: ['egg'], city: restaurantOf(d).city });
    expect((await u.call('add_to_cart', { dish_id: d.id, diet: 'nonveg', exclude_allergens: [] })).ok).toBe(false);
  });
  it('honours an allergy mentioned only in the request', async () => {
    const d = findDish((x, r) => x.allergens.includes('peanut') && r.city === 'Bengaluru' && r.is_open);
    const u = await app.connect(BLR);
    expect((await u.fails('add_to_cart', { dish_id: d.id, exclude_allergens: ['peanuts'] })).code).toBe('ALLERGEN_BLOCKED');
  });
  it('checks again at preview and at order time, in case the profile changed', async () => {
    const d = findDish((x, r) => x.allergens.includes('dairy') && r.city === 'Bengaluru' && r.is_open);
    const u = await app.connect(BLR);
    await u.ok('add_to_cart', { dish_id: d.id });
    const { confirmation_id } = await u.ok('preview_order');
    const auth = { Authorization: `Bearer ${u.token}` };
    await app.http('PUT', '/api/me/profile', { ...BLR, allergens: ['dairy'] }, auth);
    expect((await u.fails('place_order', { confirmation_id })).code).toBe('CART_HAS_BLOCKED_ITEMS');
    expect((await u.fails('preview_order')).code).toBe('CART_HAS_BLOCKED_ITEMS');
  });
  it('warns when it has no data for an allergen', async () => {
    const u = await app.connect({ ...BLR, allergens: ['sesame'] });
    expect((await u.ok('add_to_cart', { dish_id: 'D0001' })).warnings.join()).toMatch(/no data for sesame/);
  });
});

describe('closed restaurants and other cities', () => {
  it('refuses every closed restaurant and never lists it', async () => {
    for (const r of RESTAURANTS.filter((x) => !x.is_open)) {
      const u = await app.connect({ ...BLR, city: r.city, budget: 1000 });
      expect((await u.fails('add_to_cart', { dish_id: DISHES.find((d) => d.restaurant_id === r.id)!.id })).code).toBe('RESTAURANT_CLOSED');
      expect((await u.ok('search_restaurants', { cuisine: r.cuisine, limit: 20 })).restaurants.map((x: any) => x.restaurant_id)).not.toContain(r.id);
    }
  });
  it('refuses to order if the restaurant closes after the preview', async () => {
    const u = await app.connect(BLR);
    await u.ok('add_to_cart', { dish_id: 'D0001' });
    const { confirmation_id } = await u.ok('preview_order');
    await app.ctx.db.query(`UPDATE restaurants SET is_open=false WHERE id='R001'`);
    try {
      expect((await u.fails('place_order', { confirmation_id })).code).toBe('RESTAURANT_CLOSED');
    } finally {
      await app.ctx.db.query(`UPDATE restaurants SET is_open=true WHERE id='R001'`);
    }
  });
  it('does not deliver across cities, or mix restaurants in one cart', async () => {
    expect((await (await app.connect({ ...BLR, city: 'Mumbai' })).fails('add_to_cart', { dish_id: 'D0001' })).code).toBe('NOT_DELIVERABLE');
    const u = await app.connect(BLR);
    await u.ok('add_to_cart', { dish_id: 'D0001' });
    const other = findDish((d, r) => r.city === 'Bengaluru' && r.is_open && r.id !== 'R001');
    expect((await u.fails('add_to_cart', { dish_id: other.id })).code).toBe('DIFFERENT_RESTAURANT');
    expect((await u.ok('add_to_cart', { dish_id: other.id, replace_cart: true })).items).toHaveLength(1);
  });
});
