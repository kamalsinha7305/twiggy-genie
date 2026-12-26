import type { Ctx } from '../context.ts';
import { checkDish, constraintsFor } from '../domain/guardrails.ts';
import type { Dish, Profile, Restaurant } from '../domain/types.ts';
import { DISH_COLS, takesOrders } from './catalog.ts';

/** "Your usual": what this user orders most, checked against the profile they have today. */
export async function getUsuals(ctx: Ctx, profile: Profile) {
  const rows = await ctx.db.query<Dish & Pick<Restaurant, 'is_open' | 'open_hours' | 'city'> & { restaurant: string; times: number; usual_quantity: number }>(
    `SELECT ${DISH_COLS}, r.name AS restaurant, r.is_open, r.open_hours, r.city,
       count(*)::int AS times, round(avg(i.quantity))::int AS usual_quantity
     FROM order_items i JOIN orders o ON o.id=i.order_id JOIN dishes d ON d.id=i.dish_id JOIN restaurants r ON r.id=d.restaurant_id
     WHERE o.user_id=$1 AND o.status <> 'CANCELLED'
     GROUP BY d.id, r.id ORDER BY times DESC, max(o.placed_at) DESC LIMIT 5`,
    [profile.user_id],
  );
  const constraints = constraintsFor(profile);
  return rows.map((r) => ({
    dish_id: r.id,
    name: r.name,
    restaurant_id: r.restaurant_id,
    restaurant: r.restaurant,
    price: r.price,
    times_ordered: r.times,
    usual_quantity: r.usual_quantity,
    can_order: r.city === profile.city && takesOrders(ctx, r) && !checkDish(r, constraints).length,
  }));
}
