import { useEffect, useRef, useState } from 'react';

type Recognition = {
  lang: string; interimResults: boolean; continuous: boolean; start(): void; stop(): void; abort(): void;
  onresult: ((e: { results: ArrayLike<ArrayLike<{ transcript: string }> & { isFinal: boolean }> }) => void) | null;
  onend: (() => void) | null; onerror: ((e: { error: string }) => void) | null;
};
const Ctor = (window as any).SpeechRecognition ?? (window as any).webkitSpeechRecognition as (new () => Recognition) | undefined;

/** Speech in and out through the browser. Indian English also copes well with Hinglish. */
export function useVoice(onFinal: (text: string) => void) {
  const [listening, setListening] = useState(false);
  const [heard, setHeard] = useState('');
  const [problem, setProblem] = useState('');
  const [speaks, setSpeaks] = useState(false);
  const rec = useRef<Recognition | null>(null);
  const done = useRef(onFinal);
  done.current = onFinal;

  useEffect(() => () => { rec.current?.abort(); speechSynthesis?.cancel(); }, []);

  const listen = () => {
    if (listening) return rec.current?.stop();
    if (!Ctor) return setProblem('This browser has no speech recognition. Chrome and Edge do.');
    speechSynthesis?.cancel();
    const r: Recognition = new Ctor();
    r.lang = 'en-IN';
    r.interimResults = true;
    r.continuous = false;
    let text = '';
    r.onresult = (e) => {
      text = Array.from(e.results, (x) => x[0]!.transcript).join(' ');
      setHeard(text);
    };
    r.onerror = (e) => setProblem(e.error === 'not-allowed' ? 'Allow the microphone to speak your order.' : e.error === 'no-speech' ? 'I heard nothing. Try again.' : 'Voice input stopped. Try again.');
    r.onend = () => {
      setListening(false);
      setHeard('');
      if (text.trim()) done.current(text.trim());
    };
    rec.current = r;
    setProblem('');
    setListening(true);
    setSpeaks(true); // someone who speaks an order probably wants to hear the answer
    r.start();
  };

  const speak = (text: string) => {
    if (!speaks || !('speechSynthesis' in window)) return;
    const u = new SpeechSynthesisUtterance(text.replace(/₹\s?(\d+)/g, '$1 rupees').replace(/[*_#]/g, ''));
    u.lang = /[\u0900-\u097f]/.test(text) ? 'hi-IN' : 'en-IN';
    speechSynthesis.cancel();
    speechSynthesis.speak(u);
  };
  const toggleSpeech = () => {
    if (speaks) speechSynthesis?.cancel();
    setSpeaks(!speaks);
  };
  return { supported: !!Ctor, listening, heard, problem, speaks, listen, speak, toggleSpeech };
}
