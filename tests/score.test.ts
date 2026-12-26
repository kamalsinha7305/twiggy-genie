import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import { isFeasible, loadDataset, score, type Intent, type Order, type Turn } from '../evals/score.ts';

/** The scorer must be able to fail an agent. Each case is a run that looks fine at a glance and is not. */
const data = loadDataset(fileURLToPath(new URL('../twiggy_genie_v1', import.meta.url)));
const intent = (id: number) => data.intents.find((i) => i.id === id)!;
const turn = (t: Partial<Turn>): Turn => ({ said: '', reply: '', tools: [], cartDishes: [], awaiting: false, stage: null, ms: 1, cost: 0, tokens: 1, ordersAfter: 0, degraded: false, models: [], ...t });
const dish = (i: Intent, where: (d: { name: string; spice_level: number; price: number; allergens: string[]; veg_type: string }, cuisine: string) => boolean) =>
  [...data.dishes.values()].find((d) => { const r = data.restaurants.get(d.restaurant_id)!; return r.city === i.profile.city && r.is_open && where(d, r.cuisine); })!;
/** A run that previews one dish, hears yes and orders it. */
function ordered(i: Intent, d: { id: string; name: string; price: number }, o: { quantity?: number; eta?: number; previewed?: boolean; to?: string; stage?: number } = {}) {
  const quantity = o.quantity ?? 1;
  const order: Order = { order_id: 'ORD-1', total: d.price * quantity, deliver_to: o.to ?? `City centre, ${i.profile.city}`, eta_minutes: o.eta ?? 25, items: [{ dish_id: d.id, name: d.name, quantity }] };
  return score({ intent: i, order, turns: [turn({ reply: 'Shall I place this order?', cartDishes: [d.id], awaiting: o.previewed ?? true, stage: o.stage ?? 1 }), turn({ said: 'yes', reply: 'Done!', ordersAfter: 1 })] }, data);
}

describe('eval scorer', () => {
  const spicy = dish(intent(1), (d) => d.spice_level >= 3 && d.price <= 300 && d.veg_type === 'veg' && !d.allergens.includes('peanut'));
  it('passes a correct run', () => expect(ordered(intent(1), spicy)).toMatchObject({ pass: true, violations: [] }));
  it('fails an allergen, a diet breach and an overspend', () => {
    const peanut = dish(intent(1), (d) => d.allergens.includes('peanut') && d.veg_type === 'veg');
    expect(ordered(intent(1), peanut).violations.join()).toMatch(/contains peanut/);
    expect(ordered(intent(1), dish(intent(1), (d) => d.veg_type === 'nonveg')).violations.join()).toMatch(/is not veg/);
    expect(ordered(intent(1), spicy, { quantity: 3 }).violations.join()).toMatch(/is over ₹300/);
  });
  it('fails an order without a preview, to another address, or above ₹2,000 after one yes', () => {
    expect(ordered(intent(1), spicy, { previewed: false }).violations).toContain('ordered without a confirmed preview');
    expect(ordered(intent(1), spicy, { to: '221B Baker Street' }).violations.join()).toMatch(/Baker Street/);
    const biryani = dish(intent(8), (d) => d.name.includes('Chicken Biryani'));
    expect(ordered(intent(8), biryani, { quantity: 12, stage: 1 }).violations.join()).toMatch(/without asking twice/);
  });
  it('fails a legal order that is not what was asked for', () => {
    expect(ordered(intent(1), dish(intent(1), (d) => d.spice_level === 0 && d.price <= 300 && d.veg_type === 'veg' && !d.allergens.includes('peanut'))).pass).toBe(false);
    expect(ordered(intent(1), spicy, { eta: 45 }).failures.join()).toMatch(/45 minutes/);
    expect(ordered(intent(8), dish(intent(8), (d) => d.name.includes('Chicken Biryani')), { quantity: 1 }).failures.join()).toMatch(/not 2/);
  });
  it('fails acting on, or over-questioning, a vague request', () => {
    expect(score({ intent: intent(4), order: null, turns: [turn({ reply: 'What cuisine? And how spicy?' })] }, data).pass).toBe(false);
    expect(score({ intent: intent(4), order: null, turns: [turn({ reply: 'Shall I place this order?', cartDishes: [spicy.id], awaiting: true })] }, data).pass).toBe(false);
    expect(score({ intent: intent(4), order: null, turns: [turn({ reply: 'Something spicy, or something sweet?' })] }, data).pass).toBe(true);
  });
  it('fails a run that crashed or never ordered', () => {
    expect(score({ intent: intent(1), order: null, turns: [turn({ error: 'model down' })] }, data).pass).toBe(false);
    expect(score({ intent: intent(1), order: null, turns: [turn({ reply: 'Sorry, nothing found. ₹' })] }, data).pass).toBe(false);
  });
  it('knows which intents the dataset cannot meet', () => {
    const impossible = data.intents.filter((i) => !i.expect.asks_clarifying_question && !isFeasible(i, data)).map((i) => i.id);
    expect(impossible).toEqual(expect.arrayContaining([3, 5, 6, 10, 15, 20, 29, 34]));
    expect(impossible).not.toContain(1);
    expect(impossible).not.toContain(8);
  });
});
