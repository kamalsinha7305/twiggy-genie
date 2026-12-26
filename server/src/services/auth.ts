import { createHash, randomBytes, randomUUID, scrypt, timingSafeEqual, type ScryptOptions } from 'node:crypto';
import type { Ctx } from '../context.ts';
import type { Queryable } from '../db/client.ts';
import { normaliseAllergens, parseDiet } from '../domain/allergens.ts';
import { AppError } from '../domain/errors.ts';
import { parseCity, resolveAddress } from '../domain/geo.ts';
import type { Profile } from '../domain/types.ts';

export type TokenKind = 'session' | 'mcp' | 'eval' | 'genie';
const TOKEN_TTL_SEC: Record<TokenKind, number> = {
  session: 14 * 86_400,
  mcp: 90 * 86_400,
  eval: 7 * 86_400,
  genie: 15 * 60,
};

const sha256 = (s: string) => createHash('sha256').update(s).digest('hex');

// --- Passwords: scrypt from node:crypto, so there is no native dependency ---
const SCRYPT = { N: 2 ** 15, r: 8, p: 1, maxmem: 64 * 1024 * 1024 } satisfies ScryptOptions;
const derive = (password: string, salt: Buffer) =>
  new Promise<Buffer>((resolve, reject) =>
    scrypt(password.normalize('NFKC'), salt, 32, SCRYPT, (err, key) => (err ? reject(err) : resolve(key))),
  );
async function hashPassword(password: string) {
  const salt = randomBytes(16);
  return `${salt.toString('base64')}.${(await derive(password, salt)).toString('base64')}`;
}
async function verifyPassword(password: string, stored: string) {
  const [salt, key] = stored.split('.').map((s) => Buffer.from(s, 'base64'));
  return !!salt && !!key && timingSafeEqual(await derive(password, salt), key);
}
let decoy: Promise<string> | undefined;

// --- Tokens ---
export async function issueToken(ctx: Ctx, userId: string, kind: TokenKind, label = '') {
  const token = `tg_${kind}_${randomBytes(32).toString('base64url')}`;
  const expiresAt = new Date(Date.now() + TOKEN_TTL_SEC[kind] * 1000);
  const id = randomUUID();
  await ctx.db.query(
    'INSERT INTO auth_tokens (id,user_id,token_hash,kind,label,expires_at) VALUES ($1,$2,$3,$4,$5,$6)',
    [id, userId, sha256(token), kind, label.slice(0, 60), expiresAt],
  );
  return { id, token, expires_at: expiresAt.toISOString(), max_age_ms: TOKEN_TTL_SEC[kind] * 1000 };
}

export async function authenticate(ctx: Ctx, token: string) {
  if (!token.startsWith('tg_')) return null;
  const [row] = await ctx.db.query<{ user_id: string; kind: TokenKind }>(
    'SELECT user_id, kind FROM auth_tokens WHERE token_hash=$1 AND expires_at > now()',
    [sha256(token)],
  );
  return row ? { userId: row.user_id, kind: row.kind } : null;
}

export const revokeToken = (ctx: Ctx, token: string) =>
  ctx.db.query('DELETE FROM auth_tokens WHERE token_hash=$1', [sha256(token)]);

export const listMcpTokens = (ctx: Ctx, userId: string) =>
  ctx.db.query(
    `SELECT id, label, created_at, expires_at FROM auth_tokens WHERE user_id=$1 AND kind='mcp' AND expires_at > now() ORDER BY created_at DESC`,
    [userId],
  );
export const deleteMcpToken = (ctx: Ctx, userId: string, id: string) =>
  ctx.db.query(`DELETE FROM auth_tokens WHERE id=$1 AND user_id=$2 AND kind='mcp'`, [id, userId]);

// --- Users and profiles ---
export interface ProfileInput {
  diet?: unknown;
  allergens?: unknown;
  city?: unknown;
  locality?: string | null | undefined;
  address?: string | null | undefined;
  budget?: unknown;
}

function buildProfile(input: ProfileInput) {
  const diet = parseDiet(input.diet);
  if (!diet) throw new AppError('INVALID_DIET', 'diet must be one of veg, jain, eggetarian, nonveg.');
  const city = parseCity(input.city);
  const { allergens, untracked } = normaliseAllergens(input.allergens);
  const place = resolveAddress(city, input.locality);
  const budget = input.budget == null || input.budget === '' ? 500 : Math.round(Number(input.budget));
  if (!Number.isFinite(budget) || budget < 1 || budget > 100_000) {
    throw new AppError('INVALID_BUDGET', 'budget must be a rupee amount between 1 and 100000.');
  }
  const line = input.address?.trim().slice(0, 160);
  return { diet, city, allergens, untracked, lat: place.lat, lng: place.lng, budget, address: [line, place.area, city].filter(Boolean).join(', ') };
}

async function writeProfile(q: Queryable, userId: string, p: ReturnType<typeof buildProfile>) {
  await q.query(
    `INSERT INTO profiles (user_id,diet,allergens,untracked_allergens,city,address,lat,lng,default_budget)
     VALUES ($1,$2,$3::text[],$4::text[],$5,$6,$7,$8,$9)
     ON CONFLICT (user_id) DO UPDATE SET diet=$2, allergens=$3::text[], untracked_allergens=$4::text[], city=$5, address=$6,
       lat=$7, lng=$8, default_budget=$9, updated_at=now()`,
    [userId, p.diet, p.allergens, p.untracked, p.city, p.address, p.lat, p.lng, p.budget],
  );
}

export async function getProfile(ctx: Ctx, userId: string, q: Queryable = ctx.db): Promise<Profile> {
  const [row] = await q.query<Profile>(
    `SELECT p.user_id, u.name, p.diet, p.allergens, p.untracked_allergens, p.city, p.address, p.lat, p.lng, p.default_budget
     FROM profiles p JOIN users u ON u.id = p.user_id WHERE p.user_id=$1`,
    [userId],
  );
  if (!row) throw new AppError('NO_PROFILE', 'This user has no profile.', 404);
  return row;
}

export async function updateProfile(ctx: Ctx, userId: string, input: ProfileInput) {
  await writeProfile(ctx.db, userId, buildProfile(input));
  return getProfile(ctx, userId);
}

export async function signUp(ctx: Ctx, input: { email: string; password: string; name: string } & ProfileInput) {
  const profile = buildProfile(input);
  const passwordHash = await hashPassword(input.password);
  const id = `usr_${randomUUID()}`;
  return ctx.db.tx(async (q) => {
    const rows = await q.query(
      'INSERT INTO users (id,email,password_hash,name) VALUES ($1,$2,$3,$4) ON CONFLICT (email) DO NOTHING RETURNING id',
      [id, input.email.trim().toLowerCase(), passwordHash, input.name.trim().slice(0, 60)],
    );
    if (!rows.length) throw new AppError('EMAIL_TAKEN', 'An account with this email already exists. Log in instead.', 409);
    await writeProfile(q, id, profile);
    return id;
  });
}

export async function logIn(ctx: Ctx, email: string, password: string) {
  const [user] = await ctx.db.query<{ id: string; password_hash: string | null }>(
    'SELECT id, password_hash FROM users WHERE email=$1',
    [email.trim().toLowerCase()],
  );
  // Hash something either way, so timing does not reveal which emails exist.
  decoy ??= hashPassword(randomBytes(12).toString('hex'));
  const ok = await verifyPassword(password, user?.password_hash ?? (await decoy));
  if (!user?.password_hash || !ok) throw new AppError('BAD_CREDENTIALS', 'Wrong email or password.', 401);
  return user.id;
}

/** Contract for automated tests: a fresh user with this profile, and a bearer token for /mcp. */
export async function createEvalUser(ctx: Ctx, input: ProfileInput) {
  const profile = buildProfile({ ...input, diet: input.diet ?? 'nonveg', city: input.city ?? 'Bengaluru' });
  const id = `usr_eval_${randomUUID()}`;
  await ctx.db.tx(async (q) => {
    await q.query('INSERT INTO users (id,name,is_eval) VALUES ($1,$2,true)', [id, 'Eval user']);
    await writeProfile(q, id, profile);
  });
  const { token, expires_at } = await issueToken(ctx, id, 'eval');
  return { token, user_id: id, expires_at };
}
