import { useEffect, useRef, useState, type FormEvent } from 'react';
import type { ChatAction, DishCard, Me, Order, Step } from './api.ts';
import { RichText, VegMark } from './bits.tsx';
import { Tracker } from './Ticket.tsx';
import type { useVoice } from './voice.ts';

export type Item =
  | { kind: 'user'; id: number; text: string }
  | { kind: 'genie'; id: number; text: string; steps: Step[]; dishes: DishCard[]; asked?: string | undefined; error?: string | undefined; live: boolean }
  | { kind: 'order'; id: number; orderId: string };

const TOOL_LABEL: Record<string, string> = {
  search_restaurants: 'Searched food', get_menu: 'Read the menu', add_to_cart: 'Added to cart', update_cart_item: 'Changed the cart', view_cart: 'Checked the cart',
  preview_order: 'Previewed the order', place_order: 'Placed the order', track_order: 'Checked the order', cancel_order: 'Cancelled the order', get_my_profile: 'Read your profile',
};

function Trace({ steps }: { steps: Step[] }) {
  if (!steps.length) return null;
  return (
    <ul className="trace" aria-label="What Genie did">
      {steps.map((s) => (
        <li key={s.id} className={s.ok === undefined ? 'running' : s.ok ? 'ok' : 'refused'}>
          <details>
            <summary><span className="dot" /><strong>{TOOL_LABEL[s.tool] ?? s.tool}</strong><span className="what">{s.summary ?? 'Working…'}</span></summary>
            <p><code>{s.tool}</code> called by {s.by === 'code' ? 'Genie’s code, not the model' : 'the model'}{s.ms !== undefined && `, ${s.ms} ms`}</p>
            <pre>{JSON.stringify(s.args, null, 2)}</pre>
          </details>
        </li>
      ))}
    </ul>
  );
}

function Dishes({ dishes, onPick, disabled }: { dishes: DishCard[]; onPick: (d: DishCard) => void; disabled: boolean }) {
  if (!dishes.length) return null;
  return (
    <ul className="dishes">
      {dishes.map((d) => (
        <li key={d.dish_id}>
          <p className="dish-name"><VegMark type={d.veg_type} /> {d.name}</p>
          <p className="dish-from">{d.restaurant}</p>
          <p className="dish-facts">₹{d.price}, {d.eta_minutes} min, {d.rating}★{d.spice_level >= 3 ? ', spicy' : ''}</p>
          <button disabled={disabled} onClick={() => onPick(d)}>Add</button>
        </li>
      ))}
    </ul>
  );
}

export function Chat({ items, me, orders, busy, waiting, onSend, onCancel, voice }: {
  items: Item[]; me: Me; orders: Map<string, Order>; busy: boolean; waiting: 1 | 2 | null; onSend: (text: string, action?: ChatAction) => void;
  onCancel: (id: string) => Promise<void>; voice: ReturnType<typeof useVoice>;
}) {
  const [draft, setDraft] = useState('');
  const end = useRef<HTMLDivElement>(null);
  const input = useRef<HTMLInputElement>(null);
  const last = items.at(-1);
  useEffect(() => { end.current?.scrollIntoView({ block: 'end' }); }, [items, waiting]);
  const submit = (e: FormEvent) => {
    e.preventDefault();
    if (!draft.trim() || busy) return;
    onSend(draft.trim());
    setDraft('');
  };
  const usual = me.usuals.find((u) => u.can_order);
  const ideas = [...(usual ? [`My usual from ${usual.restaurant}`] : []), ...me.suggestions.ideas].slice(0, 4);
  return (
    <section className="chat" aria-label="Chat with Genie">
      <div className="log" role="log" aria-live="polite" aria-busy={busy}>
        {items.length === 0 && (
          <div className="hello">
            <h1>Hi {me.profile.name}, what are you in the mood for?</h1>
            <p>Type or speak, in English or Hinglish. I'll show you the bill before I order anything.</p>
            <div className="ideas">{ideas.map((t) => <button key={t} onClick={() => onSend(t)}>{t}</button>)}</div>
          </div>
        )}
        {items.map((m) => {
          if (m.kind === 'user') return <div key={m.id} className="msg user"><p>{m.text}</p></div>;
          if (m.kind === 'order') {
            const o = orders.get(m.orderId);
            return o ? <div key={m.id} className="msg order"><Tracker order={o} onCancel={onCancel} /></div> : null;
          }
          return (
            <div key={m.id} className="msg genie">
              <Trace steps={m.steps} />
              {m.text && <RichText text={m.text} />}
              {m.live && !m.text && !m.steps.some((s) => s.ok === undefined) && <p className="thinking">Thinking<i /><i /><i /></p>}
              {!m.live && m === last && !waiting && <Dishes dishes={m.dishes} disabled={busy} onPick={(d) => onSend(`Add ${d.name} from ${d.restaurant}`, { type: 'add', dish_id: d.dish_id })} />}
              {m.error && <p className="error" role="alert">{m.error}</p>}
              {m === last && waiting && !busy && (
                <div className="confirm">
                  <button className="primary" onClick={() => onSend('Yes')}>{waiting === 2 ? 'Yes, I’m sure' : 'Yes, place it'}</button>
                  <button className="quiet" onClick={() => onSend('No')}>Not yet</button>
                </div>
              )}
            </div>
          );
        })}
        <div ref={end} />
      </div>
      <form className="composer" onSubmit={submit}>
        {voice.problem && <p className="hint" role="status">{voice.problem}</p>}
        <div className="composer-row">
          <input id="message" ref={input} aria-label="Message Genie" placeholder={voice.listening ? 'Listening…' : waiting ? 'Say yes, or tell me what to change' : 'Something spicy under ₹300, no peanuts'}
            value={voice.listening ? voice.heard : draft} readOnly={voice.listening} maxLength={1000} autoComplete="off" onChange={(e) => setDraft(e.target.value)} />
          <button type="button" className={`round ${voice.listening ? 'on' : ''}`} aria-pressed={voice.listening} aria-label={voice.listening ? 'Stop listening' : 'Speak your order'} onClick={voice.listen} disabled={busy}>
            <svg viewBox="0 0 24 24" aria-hidden="true"><rect x="9" y="3" width="6" height="11" rx="3" fill="currentColor" /><path d="M5 11a7 7 0 0 0 14 0M12 18v3" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" /></svg>
          </button>
          <button type="button" className={`round ${voice.speaks ? 'on' : ''}`} aria-pressed={voice.speaks} aria-label="Read replies aloud" onClick={voice.toggleSpeech}>
            <svg viewBox="0 0 24 24" aria-hidden="true"><path d="M4 9v6h4l5 4V5L8 9H4Z" fill="currentColor" /><path d="M16.500 8.500a5 5 0 0 1 0 7M19 6a8.500 8.500 0 0 1 0 12" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" opacity={voice.speaks ? 1 : 0.35} /></svg>
          </button>
          <button className="primary send" disabled={busy || !draft.trim()}>Send</button>
        </div>
      </form>
    </section>
  );
}
