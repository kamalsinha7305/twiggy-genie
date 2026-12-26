import { useState } from 'react';
import { api, type Meta } from './api.ts';
import { Logo } from './bits.tsx';
import { blankProfile, ProfileFields, SubmitForm } from './ProfileForm.tsx';
import { Thali } from './Thali.tsx';

export function Welcome({ meta, onReady }: { meta: Meta; onReady: () => void }) {
  const [mode, setMode] = useState<'signup' | 'login'>('signup');
  const [account, setAccount] = useState({ name: '', email: '', password: '' });
  const [profile, setProfile] = useState(blankProfile);
  const set = (patch: Partial<typeof account>) => setAccount({ ...account, ...patch });
  const submit = async () => {
    if (mode === 'signup') await api('POST', '/auth/signup', { ...account, ...profile });
    else await api('POST', '/auth/login', { email: account.email, password: account.password });
    onReady();
  };
  return (
    <main className="welcome">
      <section className="pitch">
        <Logo />
        <Thali />
        <h1>Say what you feel like eating</h1>
        <p>Genie finds it, checks it against your diet and allergies, and orders only when you say yes. You can also order from Claude, Cursor or any assistant that speaks MCP.</p>
      </section>
      <section className="sheet">
        <h2>{mode === 'signup' ? 'Set up your table' : 'Welcome back'}</h2>
        <SubmitForm key={mode} onSubmit={submit} label={mode === 'signup' ? 'Create account' : 'Log in'}>
          {mode === 'signup' && <label>Name<input required maxLength={60} autoComplete="given-name" value={account.name} onChange={(e) => set({ name: e.target.value })} /></label>}
          <label>Email<input type="email" required autoComplete="email" value={account.email} onChange={(e) => set({ email: e.target.value })} /></label>
          <label>Password<input type="password" required minLength={8} autoComplete={mode === 'signup' ? 'new-password' : 'current-password'} value={account.password} onChange={(e) => set({ password: e.target.value })} /></label>
          {mode === 'signup' && <ProfileFields meta={meta} value={profile} onChange={setProfile} />}
        </SubmitForm>
        <p className="switch">{mode === 'signup' ? 'Already have an account?' : 'New here?'} <button className="link" onClick={() => setMode(mode === 'signup' ? 'login' : 'signup')}>{mode === 'signup' ? 'Log in' : 'Create one'}</button></p>
      </section>
    </main>
  );
}
