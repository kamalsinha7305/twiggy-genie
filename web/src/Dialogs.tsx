import { useEffect, useState } from 'react';
import { api, type McpToken, type Me, type Meta } from './api.ts';
import { Dialog } from './bits.tsx';
import { ProfileFields, SubmitForm, type ProfileValues } from './ProfileForm.tsx';

export function ProfileDialog({ me, meta, onClose, onSaved }: { me: Me; meta: Meta; onClose: () => void; onSaved: () => void }) {
  const p = me.profile;
  // The saved address reads "street, area, city", or "area, city" without a street.
  const parts = p.address.split(', ');
  const area = parts.at(-2) ?? '';
  const [value, setValue] = useState<ProfileValues>({
    diet: p.diet, allergens: [...p.allergens, ...p.untracked_allergens], city: p.city, locality: area === 'City centre' ? '' : area, address: parts.slice(0, -2).join(', '), budget: p.default_budget,
  });
  return (
    <Dialog title="Your profile" onClose={onClose}>
      <SubmitForm label="Save" onSubmit={async () => { await api('PUT', '/me/profile', value); onSaved(); }}>
        <ProfileFields meta={meta} value={value} onChange={setValue} />
      </SubmitForm>
    </Dialog>
  );
}

function Snippet({ title, text }: { title: string; text: string }) {
  const [copied, setCopied] = useState(false);
  return (
    <div className="snippet">
      <p><strong>{title}</strong><button className="link" onClick={async () => { await navigator.clipboard.writeText(text); setCopied(true); setTimeout(() => setCopied(false), 1500); }}>{copied ? 'Copied' : 'Copy'}</button></p>
      <pre>{text}</pre>
    </div>
  );
}

export function ConnectDialog({ onClose }: { onClose: () => void }) {
  const [tokens, setTokens] = useState<McpToken[]>([]);
  const [token, setToken] = useState('');
  const [error, setError] = useState('');
  const url = `${location.origin}/mcp`;
  const load = () => api<{ tokens: McpToken[] }>('GET', '/me/mcp-tokens').then((r) => setTokens(r.tokens)).catch((e) => setError(e.message));
  useEffect(() => void load(), []);
  const create = async () => {
    try {
      setToken((await api<{ token: string }>('POST', '/me/mcp-tokens', { label: 'My assistant' })).token);
      await load();
    } catch (e) { setError((e as Error).message); }
  };
  const revoke = async (id: string) => { await api('DELETE', `/me/mcp-tokens/${id}`); await load(); };
  const header = `Bearer ${token}`;
  return (
    <Dialog title="Order from another assistant" onClose={onClose}>
      <p>Any assistant that speaks MCP can use your Twiggy account. It gets the same tools as Genie, and the same checks on diet, allergies and confirmation. It cannot change your profile.</p>
      {!token ? <button className="primary" onClick={create}>Create a token</button> : (
        <>
          <p className="warn">Copy this now. It is shown once, and anyone who has it can order as you.</p>
          <Snippet title="Token" text={token} />
          <Snippet title="Cursor (.cursor/mcp.json)" text={JSON.stringify({ mcpServers: { twiggy: { url, headers: { Authorization: header } } } }, null, 2)} />
          <Snippet title="Claude Desktop (claude_desktop_config.json)" text={JSON.stringify({ mcpServers: { twiggy: { command: 'npx', args: ['-y', 'mcp-remote', url, '--header', 'Authorization:${TWIGGY_AUTH}'], env: { TWIGGY_AUTH: header } } } }, null, 2)} />
          <Snippet title="Claude Code" text={`claude mcp add --transport http twiggy ${url} --header "Authorization: ${header}"`} />
        </>
      )}
      {error && <p className="error" role="alert">{error}</p>}
      {tokens.length > 0 && (
        <>
          <h3>Active tokens</h3>
          <ul className="tokens">{tokens.map((t) => <li key={t.id}><span>{t.label}, created {new Date(t.created_at).toLocaleDateString('en-IN')}</span><button className="link" onClick={() => revoke(t.id)}>Revoke</button></li>)}</ul>
        </>
      )}
    </Dialog>
  );
}
