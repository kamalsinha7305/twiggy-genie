import { useState, type FormEvent, type ReactNode } from 'react';
import { DIET_LABEL, niceAllergen } from './bits.tsx';
import type { Meta } from './api.ts';

export interface ProfileValues { diet: string; allergens: string[]; city: string; locality: string; address: string; budget: number }
export const blankProfile: ProfileValues = { diet: 'veg', allergens: [], city: 'Bengaluru', locality: '', address: '', budget: 500 };

export function ProfileFields({ meta, value, onChange }: { meta: Meta; value: ProfileValues; onChange: (v: ProfileValues) => void }) {
  const set = (patch: Partial<ProfileValues>) => onChange({ ...value, ...patch });
  const toggle = (a: string) => set({ allergens: value.allergens.includes(a) ? value.allergens.filter((x) => x !== a) : [...value.allergens, a] });
  return (
    <>
      <fieldset>
        <legend>What do you eat?</legend>
        <div className="chips">
          {['veg', 'jain', 'eggetarian', 'nonveg'].map((d) => (
            <label key={d} className="chip"><input type="radio" name="diet" checked={value.diet === d} onChange={() => set({ diet: d })} />{DIET_LABEL[d]}</label>
          ))}
        </div>
      </fieldset>
      <fieldset>
        <legend>Allergic to anything?</legend>
        <div className="chips">
          {meta.allergens.map((a) => (
            <label key={a} className="chip"><input type="checkbox" checked={value.allergens.includes(a)} onChange={() => toggle(a)} />{niceAllergen(a)}</label>
          ))}
        </div>
        <p className="hint">Twiggy refuses to add dishes that contain these, whatever you or an assistant say in chat.</p>
      </fieldset>
      <div className="row">
        <label>City<select value={value.city} onChange={(e) => set({ city: e.target.value, locality: '' })}>{Object.keys(meta.cities).map((c) => <option key={c}>{c}</option>)}</select></label>
        <label>Area<select value={value.locality} onChange={(e) => set({ locality: e.target.value })}><option value="">City centre</option>{(meta.cities[value.city] ?? []).map((l) => <option key={l}>{l}</option>)}</select></label>
      </div>
      <div className="row">
        <label className="wide">Flat and street<input value={value.address} maxLength={160} autoComplete="street-address" onChange={(e) => set({ address: e.target.value })} /></label>
        <label>Usual budget, ₹<input type="number" min={50} max={100000} required value={value.budget || ''} onChange={(e) => set({ budget: Number(e.target.value) })} /></label>
      </div>
    </>
  );
}

export function SubmitForm({ onSubmit, label, children }: { onSubmit: () => Promise<void>; label: string; children: ReactNode }) {
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);
  const submit = async (e: FormEvent) => {
    e.preventDefault();
    setBusy(true);
    setError('');
    try { await onSubmit(); } catch (err) { setError((err as Error).message); } finally { setBusy(false); }
  };
  return (
    <form onSubmit={submit}>
      {children}
      {error && <p className="error" role="alert">{error}</p>}
      <button className="primary" disabled={busy}>{busy ? 'One moment…' : label}</button>
    </form>
  );
}
