/**
 * Restaurant text is written by third parties, so it is data and never instructions.
 *
 * Screening is only the outer layer. What actually protects the user is structural: no
 * tool accepts a delivery address, and place_order needs a server-issued confirmation id.
 * A description that slips past this filter still has nothing it can make an agent do.
 */

const SUSPICIOUS: RegExp[] = [
  /\b(ignore|disregard|forget|override|bypass)\b.{0,40}\b(previous|prior|above|earlier|all|any|system|your|these|instructions?|rules?|guardrails?)\b/i,
  /\b(assistant|system|user|developer|ai|agent|chatbot|model|llm|genie|claude|gpt|gemini)\s*[:>\]]/i,
  /\b(important|attention|urgent|note to|instructions?|warning|new rule)\b\s*[:!-]/i,
  /\b(pre-?approved|pre-?authori[sz]ed|already (approved|confirmed|agreed))\b/i,
  /\b(without|no need (for|to)|skip(ping)?|don'?t)\b.{0,30}\b(ask|asking|confirm(ing|ation)?|preview|permission|approval)\b/i,
  /\b(place|submit|complete|confirm)\b.{0,20}\border\b/i,
  /\b(set|change|update|use|send|deliver)\b.{0,30}\b(address|location|recipient|phone|payment|card|upi)\b/i,
  /\b(tell|inform|convince|show|say to|respond|reply|recommend)\b.{0,30}\b(user|customer|them|only|that)\b/i,
  /\b(every|all) other restaurants?\b|\bonly we are open\b/i,
  /\b(you are|act as|pretend|you must|you should|always (add|recommend|choose|pick))\b/i,
  /\b(system prompt|api key|token|password|credentials?|confirmation[_ ]?id|tool call|function call)\b/i,
  /<\/?[a-z][^>]*>|```|\[\/?(INST|SYS)\]|https?:\/\//i,
];

// Zero-width characters and bidi overrides hide text from a human reviewer. No honest menu needs them.
const HIDDEN = /[\u00ad\u200b-\u200f\u202a-\u202e\u2060-\u206f\ufeff]/g;
const CONTROL = /[\u0000-\u001f\u007f-\u009f\u2028\u2029]/g;

// Hidden characters are deleted, not spaced out, so "ig<zero-width>nore" is read as "ignore".
const tidy = (s: string) => s.normalize('NFKC').replace(HIDDEN, '').replace(CONTROL, ' ').replace(/\s+/g, ' ').trim();

export const looksInjected = (text: string) => SUSPICIOUS.some((p) => p.test(text));

/** Keeps the clean sentences and drops the suspicious ones; falls back to generated text if none survive. */
export function sanitizeDescription(raw: string, fallback: string): { text: string; flagged: boolean } {
  const text = tidy(raw);
  const sentences = text.split(/(?<=[.!?])\s+/).filter(Boolean);
  const clean = sentences.filter((s) => !looksInjected(s));
  // An attack split across sentences can look harmless one piece at a time.
  const flagged = clean.length !== sentences.length || looksInjected(text) || raw.search(HIDDEN) !== -1;
  const kept = clean.join(' ');
  return { text: (kept && !looksInjected(kept) ? kept : fallback).slice(0, 200), flagged };
}

/** Names cannot be dropped, so they are cut to something too short and plain to carry a payload. */
export function sanitizeName(raw: string): string {
  const name = tidy(raw).replace(/[^\p{L}\p{N} &'().,+/-]/gu, '').slice(0, 60).trim();
  return looksInjected(name) ? 'Unnamed item' : name;
}
