import { useCallback, useEffect, useRef, useState } from 'react';
import { api, ApiError, streamChat, type Cart, type ChatAction, type ChatEvent, type Me, type Meta, type Order, type Step } from './api.ts';
import { DIET_LABEL, Logo, niceAllergen } from './bits.tsx';
import { Chat, type Item } from './Chat.tsx';
import { ConnectDialog, ProfileDialog } from './Dialogs.tsx';
import { Ticket } from './Ticket.tsx';
import { useVoice } from './voice.ts';
import { Welcome } from './Welcome.tsx';

type GenieItem = Extract<Item, { kind: 'genie' }>;
interface History { turns: { user_text: string; assistant_text: string; trace: Step[] }[]; awaiting_confirmation: boolean; stage: 1 | 2 | null }
let nextId = 1;

export function App() {
  const [meta, setMeta] = useState<Meta | null>(null);
  const [me, setMe] = useState<Me | null | undefined>(undefined);
  const [fatal, setFatal] = useState('');
  const loadMe = useCallback(async () => {
    try {
      setMe(await api<Me>('GET', '/me'));
    } catch (e) {
      if ((e as ApiError).status === 401) setMe(null);
      else setFatal((e as Error).message);
    }
  }, []);
  useEffect(() => {
    api<Meta>('GET', '/meta').then(setMeta).catch((e) => setFatal(e.message));
    void loadMe();
  }, [loadMe]);
  if (fatal) return <main className="fatal"><Logo /><p>{fatal}</p><button className="primary" onClick={() => location.reload()}>Try again</button></main>;
  if (!meta || me === undefined) return <main className="fatal"><Logo /></main>;
  if (!me) return <Welcome meta={meta} onReady={loadMe} />;
  return <Counter meta={meta} me={me} reload={loadMe} signOut={async () => { await api('POST', '/auth/logout', {}); setMe(null); }} />;
}

function Counter({ meta, me, reload, signOut }: { meta: Meta; me: Me; reload: () => Promise<void>; signOut: () => Promise<void> }) {
  const [items, setItems] = useState<Item[]>([]);
  const [cart, setCart] = useState<Cart | null>(null);
  const [orders, setOrders] = useState<Map<string, Order>>(new Map());
  const [waiting, setWaiting] = useState<1 | 2 | null>(null);
  const [busy, setBusy] = useState(false);
  const [cartError, setCartError] = useState('');
  const [dialog, setDialog] = useState<'profile' | 'connect' | null>(null);
  const [showCart, setShowCart] = useState(false);
  const busyRef = useRef(false);

  /** Keeps one tracking card per order in the chat. Later updates change it in place. */
  const onOrder = useCallback((o: Order) => {
    setOrders((prev) => new Map(prev).set(o.order_id, o));
    setItems((prev) => (prev.some((i) => i.kind === 'order' && i.orderId === o.order_id) ? prev : [...prev, { kind: 'order', id: nextId++, orderId: o.order_id }]));
  }, []);

  useEffect(() => {
    void (async () => {
      const [h, c, o] = await Promise.all([api<History>('GET', '/chat/history'), api<Cart>('GET', '/cart'), api<{ orders: Order[] }>('GET', '/orders')]);
      const past = h.turns.flatMap((t): Item[] => [
        { kind: 'user', id: nextId++, text: t.user_text },
        { kind: 'genie', id: nextId++, text: t.assistant_text, steps: t.trace, dishes: [], live: false },
      ]);
      const latest = o.orders[0];
      const active = latest && !['DELIVERED', 'CANCELLED'].includes(latest.status);
      setItems(active ? [...past, { kind: 'order', id: nextId++, orderId: latest.order_id }] : past);
      setOrders(new Map(o.orders.map((x) => [x.order_id, x])));
      setCart(c);
      setWaiting(h.awaiting_confirmation && !active ? h.stage : null);
    })().catch(() => setCartError('Could not load your cart. Refresh to try again.'));
  }, []);

  // Live updates, including changes made from another assistant on the same account.
  useEffect(() => {
    const source = new EventSource('/api/events');
    source.onmessage = (m) => {
      const e = JSON.parse(m.data) as ChatEvent;
      if (e.type === 'cart') setCart(e.cart);
      if (e.type === 'order') onOrder(e.order);
    };
    return () => source.close();
  }, [onOrder]);

  const speakRef = useRef<(t: string) => void>(() => {});
  const send = useCallback(async (text: string, action?: ChatAction) => {
    if (busyRef.current) return;
    busyRef.current = true;
    setBusy(true);
    setWaiting(null);
    setShowCart(false);
    const id = nextId++;
    setItems((prev) => [...prev, { kind: 'user', id: nextId++, text }, { kind: 'genie', id, text: '', steps: [], dishes: [], live: true }]);
    const patch = (fn: (g: GenieItem) => GenieItem) => setItems((prev) => prev.map((i) => (i.kind === 'genie' && i.id === id ? fn(i) : i)));
    let spoken = '';
    try {
      await streamChat(text, (e) => {
        switch (e.type) {
          case 'text': spoken += e.delta; return patch((g) => ({ ...g, text: g.text + e.delta }));
          case 'tool-start': return patch((g) => ({ ...g, steps: [...g.steps, { id: e.id, tool: e.tool, args: e.args, by: e.by }] }));
          case 'tool-end': return patch((g) => ({ ...g, steps: g.steps.map((s) => (s.id === e.id ? { ...s, ok: e.ok, summary: e.summary, ms: e.ms } as Step : s)), dishes: e.dishes?.length ? e.dishes : g.dishes }));
          case 'cart': return setCart(e.cart);
          case 'done': return setWaiting(e.awaiting_confirmation ? (e.stage === 2 ? 2 : 1) : null);
          case 'error': return patch((g) => ({ ...g, error: e.error.message }));
        }
      }, action);
    } catch (e) {
      patch((g) => ({ ...g, error: (e as Error).message }));
    }
    patch((g) => ({ ...g, live: false }));
    speakRef.current(spoken);
    busyRef.current = false;
    setBusy(false);
  }, []);
  const sendSpoken = useCallback((text: string) => void send(text), [send]);
  const voice = useVoice(sendSpoken);
  speakRef.current = voice.speak;

  const setQuantity = async (dishId: string, quantity: number) => {
    setCartError('');
    setWaiting(null); // the preview no longer matches the cart
    try { setCart(await api<Cart>('PATCH', `/cart/items/${dishId}`, { quantity })); } catch (e) { setCartError((e as Error).message); }
  };
  const cancel = async (id: string) => {
    try { onOrder(await api<Order>('POST', `/orders/${id}/cancel`, {})); } catch (e) { setCartError((e as Error).message); }
  };
  const startOver = async () => { await api('POST', '/chat/reset', {}); setItems([]); setWaiting(null); };

  const p = me.profile;
  const avoids = [...p.allergens, ...p.untracked_allergens].map(niceAllergen);
  const latest = [...orders.values()].sort((a, b) => b.placed_at.localeCompare(a.placed_at))[0] ?? null;
  return (
    <div className="counter">
      <header className="bar">
        <Logo />
        <button className="who" onClick={() => setDialog('profile')} title="Edit your profile">
          {DIET_LABEL[p.diet]}{avoids.length ? `, no ${avoids.join(', ')}` : ''}, ₹{p.default_budget}, {p.city}
        </button>
        <nav>
          {items.length > 0 && <button onClick={startOver} disabled={busy}>New chat</button>}
          <button onClick={() => setDialog('connect')}>Connect<span className="roomy"> an assistant</span></button>
          <button onClick={signOut}>Log out</button>
        </nav>
      </header>
      {!meta.llm.ready && <p className="notice" role="status">Genie has no language model yet, so chat is off. {meta.llm.problem} The MCP server works without one.</p>}
      <main className={`stage ${showCart ? 'cart-open' : ''}`}>
        <Chat items={items} me={me} orders={orders} busy={busy} waiting={waiting} onSend={send} onCancel={cancel} voice={voice} />
        <aside><Ticket cart={cart} order={latest && !items.some((i) => i.kind === 'order' && i.orderId === latest.order_id) ? latest : null} busy={busy} error={cartError} onQuantity={setQuantity} onCancel={cancel} onReview={() => send('Show me the final bill for my cart', { type: 'preview' })} /></aside>
      </main>
      <button className="cart-toggle" onClick={() => setShowCart(!showCart)} aria-expanded={showCart}>
        {showCart ? 'Back to chat' : cart?.item_count ? `Cart: ${cart.item_count} item${cart.item_count > 1 ? 's' : ''}, ₹${cart.total}` : 'Cart is empty'}
      </button>
      {dialog === 'profile' && <ProfileDialog me={me} meta={meta} onClose={() => setDialog(null)} onSaved={() => { setDialog(null); void reload(); }} />}
      {dialog === 'connect' && <ConnectDialog onClose={() => setDialog(null)} />}
    </div>
  );
}
