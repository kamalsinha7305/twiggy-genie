import { useState } from 'react';
import type { Cart, Order, Status } from './api.ts';
import { VegMark } from './bits.tsx';

const STAGES: [Status, string][] = [['PLACED', 'Placed'], ['ACCEPTED', 'Accepted'], ['PREPARING', 'Cooking'], ['OUT_FOR_DELIVERY', 'On the way'], ['DELIVERED', 'Delivered']];
const time = (iso: string) => new Date(iso).toLocaleTimeString('en-IN', { hour: 'numeric', minute: '2-digit' });

export function Tracker({ order, onCancel }: { order: Order; onCancel?: (id: string) => Promise<void> }) {
  const [busy, setBusy] = useState(false);
  const at = STAGES.findIndex(([s]) => s === order.status);
  const cancelled = order.status === 'CANCELLED';
  return (
    <div className="tracker">
      <p className="tracker-head"><strong>{order.restaurant.name}</strong><span>{order.order_id}</span></p>
      <p aria-live="polite">{order.status_text}</p>
      {!cancelled && (
        <ol className="stages">
          {STAGES.map(([s, label], i) => {
            const event = order.timeline.find((t) => t.status === s);
            return <li key={s} className={i < at ? 'past' : i === at ? 'now' : ''} aria-current={i === at ? 'step' : undefined}><span>{label}</span><time>{event ? time(event.at) : ''}</time></li>;
          })}
        </ol>
      )}
      {order.can_cancel && onCancel && (
        <button className="link" disabled={busy} onClick={async () => { setBusy(true); await onCancel(order.order_id); setBusy(false); }}>Cancel this order</button>
      )}
    </div>
  );
}

/** The live cart, drawn as a kitchen order ticket. */
export function Ticket({ cart, order, onQuantity, onReview, onCancel, busy, error }: {
  cart: Cart | null; order: Order | null; onQuantity: (dishId: string, q: number) => void; onReview: () => void;
  onCancel: (id: string) => Promise<void>; busy: boolean; error: string;
}) {
  const items = cart?.items ?? [];
  return (
    <div className="ticket-stack">
      <section className="ticket" aria-label="Your cart">
        <h2>{cart?.restaurant?.name ?? 'Your ticket'}</h2>
        {items.length === 0 ? (
          <p className="blank">Nothing here yet. Tell Genie what you feel like, and dishes land on this ticket.</p>
        ) : (
          <>
            <ul className="lines">
              {items.map((i) => (
                <li key={i.dish_id}>
                  <VegMark type={i.veg_type} />
                  <span className="line-name">{i.name}</span>
                  <span className="qty">
                    <button aria-label={`One less ${i.name}`} onClick={() => onQuantity(i.dish_id, i.quantity - 1)}>−</button>
                    <output aria-label="Quantity">{i.quantity}</output>
                    <button aria-label={`One more ${i.name}`} onClick={() => onQuantity(i.dish_id, i.quantity + 1)}>+</button>
                  </span>
                  <span className="amount">₹{i.line_total}</span>
                </li>
              ))}
            </ul>
            <p className="total"><span>Total</span><strong>₹{cart!.total}</strong></p>
            <p className="fine">About {cart!.eta_minutes} minutes. Tax included, delivery free.</p>
            {cart!.warnings.map((w) => <p key={w} className="warn">{w.replace("the user's", 'your').replace('the user must', 'you must').replace('The user should', 'Please').replace(' Tell them.', '')}</p>)}
            <button className="primary" disabled={busy} onClick={onReview}>Review and order</button>
          </>
        )}
        {error && <p className="error" role="alert">{error}</p>}
      </section>
      {order && <section className="panel" aria-label="Latest order"><Tracker order={order} onCancel={onCancel} /></section>}
    </div>
  );
}
