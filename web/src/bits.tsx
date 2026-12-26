import { useEffect, useRef, type ReactNode } from 'react';

export const Logo = () => (
  <span className="logo">
    <svg viewBox="0 0 32 32" aria-hidden="true"><path d="M16 29V9" stroke="currentColor" strokeWidth="2.4" strokeLinecap="round" /><path d="M16 12c0-5 3-8 9-8 0 6-3 8-9 8ZM16 19c0-5-3-8-9-8 0 6 3 8 9 8ZM16 26c0-5 3-7 8-7 0 5-3 7-8 7Z" fill="currentColor" /></svg>
    Twiggy
  </span>
);

/** The mark printed on food packaging in India: green dot for veg, brown triangle for non-veg, yellow for egg. */
export function VegMark({ type }: { type: string }) {
  const label = type === 'veg' ? 'Vegetarian' : type === 'egg' ? 'Contains egg' : 'Non-vegetarian';
  const color = type === 'veg' ? '#12813c' : type === 'egg' ? '#b87900' : '#9c3a1c';
  return (
    <svg className="vegmark" viewBox="0 0 16 16" role="img" aria-label={label}>
      <title>{label}</title>
      <rect x="1" y="1" width="14" height="14" rx="1.5" fill="#fff" stroke={color} strokeWidth="1.6" />
      {type === 'nonveg' ? <path d="M8 4l4 7.500H4z" fill={color} /> : <circle cx="8" cy="8" r="3.600" fill={color} />}
    </svg>
  );
}

/** Bold, bullets and line breaks only. Builds React nodes, so model output is never parsed as HTML. */
export function RichText({ text }: { text: string }) {
  const inline = (s: string) => s.split(/(\*\*[^*]+\*\*)/g).map((p, i) => (p.startsWith('**') && p.endsWith('**') ? <strong key={i}>{p.slice(2, -2)}</strong> : p));
  const blocks: ReactNode[] = [];
  let list: string[] = [];
  const flush = () => {
    if (list.length) blocks.push(<ul key={blocks.length}>{list.map((l, i) => <li key={i}>{inline(l)}</li>)}</ul>);
    list = [];
  };
  for (const line of text.split('\n')) {
    const bullet = /^\s*(?:[-*•]|\d+[.)])\s+(.*)/.exec(line);
    if (bullet) list.push(bullet[1]!);
    else {
      flush();
      if (line.trim()) blocks.push(<p key={blocks.length}>{inline(line)}</p>);
    }
  }
  flush();
  return <>{blocks}</>;
}

export function Dialog({ title, onClose, children }: { title: string; onClose: () => void; children: ReactNode }) {
  const ref = useRef<HTMLDialogElement>(null);
  useEffect(() => { ref.current?.showModal(); }, []);
  return (
    <dialog ref={ref} aria-labelledby="dialog-title" onClose={onClose} onClick={(e) => e.target === ref.current && ref.current.close()}>
      <div className="dialog">
        <header><h2 id="dialog-title">{title}</h2><button className="quiet" onClick={() => ref.current?.close()}>Close</button></header>
        {children}
      </div>
    </dialog>
  );
}

export const niceAllergen = (a: string) => a.replace('_', ' ');
export const DIET_LABEL: Record<string, string> = { veg: 'Veg', jain: 'Jain', eggetarian: 'Eggetarian', nonveg: 'Non-veg' };
