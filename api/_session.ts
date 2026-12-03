/**
 * _session.ts — who is signed in?
 *
 * After "Sign in with Google" (api/auth.ts) the browser holds one cookie,
 * `pg_session`, containing the user's profile id + an expiry, signed with
 * SESSION_SECRET (HMAC-SHA256) so it can't be forged or edited. Because it's a
 * cookie, every existing fetch('/api/…') in the app sends it automatically —
 * no frontend changes needed for protected routes.
 *
 * The cookie is httpOnly (page scripts can't read it) and the browser keeps it
 * for SESSION_DAYS, so closing the browser doesn't sign you out; the signed value
 * itself expires after SESSION_DAYS too. "Sign out" deletes it at once, and a
 * blocked account is refused on its next request (requireUser re-reads the
 * profile every time). Drive and Higgsfield connections are stored server-side.
 *
 * "Sign everyone out" (admins, Manage accounts) stamps profiles.signed_out_at;
 * any sign-in made before that moment is then refused, on every device. The
 * cookie itself isn't stored anywhere, so this is the only way to end it early.
 *
 * Underscore file = helper, not its own Vercel route.
 */
import crypto from 'node:crypto';
import type { VercelRequest, VercelResponse } from '@vercel/node';

export const SESSION_COOKIE = 'pg_session';
const SESSION_DAYS = 30;
const SESSION_SECONDS = SESSION_DAYS * 24 * 3600;

export class AuthError extends Error {
  status: number;
  constructor(status: number, message: string) { super(message); this.status = status; }
}

export interface Profile {
  id: string;
  /** null for username + password accounts that never used Google */
  google_sub: string | null;
  /** optional for username + password accounts */
  email: string | null;
  name: string | null;
  avatar_url: string | null;
  status: 'pending' | 'approved' | 'blocked';
  is_admin: boolean;
  drive_refresh_token: string | null;
  drive_access_token: string | null;
  drive_token_expires_at: string | null;
  drive_root_folder_id: string | null;
  drive_images_folder_id: string | null;
  drive_videos_folder_id: string | null;
  last_seen_at: string | null;
  // Username + password sign-in (supabase/migrations/2026-10-08-password-login.sql).
  // Optional because rows read before that migration don't have them.
  username?: string | null;
  password_hash?: string | null;
  must_change_password?: boolean;
  failed_logins?: number;
  locked_until?: string | null;
  /** Sign-ins made before this moment are refused ("Sign everyone out").
   *  Optional: rows read before supabase/migrations/2026-12-03-sign-out-everyone.sql don't have it. */
  signed_out_at?: string | null;
}

function secret(): string {
  const s = process.env.SESSION_SECRET;
  if (s && s.length >= 32) return s;
  // No SESSION_SECRET set → derive one from the Supabase service-role key,
  // which is already a server-only secret on Vercel. Setting SESSION_SECRET
  // later is still preferred (and signs everyone out once when changed).
  const base = process.env.SUPABASE_SERVICE_ROLE_KEY;
  if (!base) throw new AuthError(503, 'SESSION_SECRET is not configured (needs 32+ characters)');
  return crypto.createHmac('sha256', base).update('prompt-generator-session-v1').digest('base64url');
}

const sign = (payload: string) => crypto.createHmac('sha256', secret()).update(payload).digest('base64url');

/** "<base64 payload>.<signature>" */
export function makeSessionValue(profileId: string): string {
  const payload = Buffer.from(JSON.stringify({ uid: profileId, exp: Date.now() + SESSION_SECONDS * 1000 })).toString('base64url');
  return `${payload}.${sign(payload)}`;
}

/**
 * The profile id inside a genuine, unexpired cookie, and when it was made.
 * "When it was made" is worked out from the expiry (always made + SESSION_DAYS),
 * so it also works for cookies handed out before this was added.
 */
function readSessionValue(value: string): { uid: string; issuedAt: number } | null {
  const [payload, sig] = value.split('.');
  if (!payload || !sig) return null;
  const expected = sign(payload);
  if (sig.length !== expected.length || !crypto.timingSafeEqual(Buffer.from(sig), Buffer.from(expected))) return null;
  try {
    const { uid, exp } = JSON.parse(Buffer.from(payload, 'base64url').toString('utf8'));
    return typeof uid === 'string' && typeof exp === 'number' && Date.now() < exp
      ? { uid, issuedAt: exp - SESSION_SECONDS * 1000 } : null;
  } catch { return null; }
}

/**
 * A short-lived signed token for ONE purpose (e.g. 'pw-change'). The purpose is
 * part of what's signed, so a token can never be passed off as a sign-in
 * session (or as a token for a different purpose).
 */
export function makeToken(purpose: string, data: Record<string, unknown>, minutes: number): string {
  const payload = Buffer.from(JSON.stringify({ ...data, exp: Date.now() + minutes * 60_000 })).toString('base64url');
  return `${payload}.${sign(`${purpose}:${payload}`)}`;
}

/** The token's data if it's genuine, for this purpose, and not expired — otherwise null. */
export function readToken(purpose: string, value: string): Record<string, unknown> | null {
  const [payload, sig] = String(value || '').split('.');
  if (!payload || !sig) return null;
  const expected = sign(`${purpose}:${payload}`);
  if (sig.length !== expected.length || !crypto.timingSafeEqual(Buffer.from(sig), Buffer.from(expected))) return null;
  try {
    const data = JSON.parse(Buffer.from(payload, 'base64url').toString('utf8'));
    return data && typeof data === 'object' && Date.now() < data.exp ? data : null;
  } catch { return null; }
}

function isLocal(req: VercelRequest): boolean {
  return String(req.headers['x-forwarded-host'] || req.headers.host || '').startsWith('localhost');
}

export function setSessionCookie(req: VercelRequest, res: VercelResponse, profileId: string) {
  const secure = isLocal(req) ? '' : '; Secure';
  res.setHeader('Set-Cookie',
    // Max-Age → the browser keeps it across restarts until it expires (or "Sign out").
    `${SESSION_COOKIE}=${makeSessionValue(profileId)}; Path=/; HttpOnly; SameSite=Lax; Max-Age=${SESSION_SECONDS}${secure}`);
}

export function clearSessionCookie(req: VercelRequest, res: VercelResponse) {
  const secure = isLocal(req) ? '' : '; Secure';
  res.setHeader('Set-Cookie', `${SESSION_COOKIE}=; Path=/; HttpOnly; SameSite=Lax; Max-Age=0${secure}`);
}

export function readCookie(req: VercelRequest, name: string): string | null {
  const raw = String(req.headers.cookie || '');
  for (const part of raw.split(';')) {
    const [k, ...v] = part.trim().split('=');
    if (k === name) return decodeURIComponent(v.join('='));
  }
  return null;
}

// ── Supabase (service role) ───────────────────────────────────────────────

export async function sb(path: string, init: RequestInit = {}) {
  const url = process.env.SUPABASE_URL;
  const key = process.env.SUPABASE_SERVICE_ROLE_KEY;
  if (!url || !key) throw new AuthError(503, 'Supabase is not configured');
  const res = await fetch(`${url}/rest/v1/${path}`, {
    ...init,
    headers: {
      apikey: key, Authorization: `Bearer ${key}`, 'Content-Type': 'application/json',
      Prefer: 'return=representation', ...(init.headers || {}),
    },
  });
  const text = await res.text();
  if (!res.ok) {
    if (text.includes('video_usage') && text.includes('schema cache')) {
      throw new AuthError(503, 'Usage tracking is not set up yet — run supabase/migrations/2026-09-29-video-usage.sql in Supabase.');
    }
    if (text.includes("'public.item_shares'") && text.includes('schema cache')) {
      throw new AuthError(503, 'Sharing single items is not set up yet — run supabase/migrations/2026-09-29-item-shares.sql in Supabase.');
    }
    if (text.includes('signed_out_at') && text.includes('schema cache')) {
      throw new AuthError(503, 'Signing everyone out is not set up yet — run supabase/migrations/2026-12-03-sign-out-everyone.sql in Supabase.');
    }
    if (/profiles|library_shares/.test(text) && text.includes('schema cache')) {
      throw new AuthError(503, 'Run the user-accounts SQL in Supabase first (supabase/migrations/2026-09-29-user-accounts.sql).');
    }
    throw new AuthError(res.status, `Supabase ${res.status}: ${text.slice(0, 300)}`);
  }
  return text ? JSON.parse(text) : [];
}

export async function getProfileById(id: string): Promise<Profile | null> {
  if (!/^[0-9a-f-]{36}$/i.test(id)) return null;
  const rows = await sb(`profiles?id=eq.${id}&select=*`) as Profile[];
  return rows[0] || null;
}

export async function updateProfile(id: string, fields: Partial<Profile>) {
  await sb(`profiles?id=eq.${id}`, { method: 'PATCH', headers: { Prefer: 'return=minimal' }, body: JSON.stringify(fields) });
}

/**
 * The signed-in profile, or null (no/invalid/expired cookie, deleted profile,
 * or a sign-in made before an admin signed everyone out).
 */
export async function currentProfile(req: VercelRequest): Promise<Profile | null> {
  const value = readCookie(req, SESSION_COOKIE);
  const session = value ? readSessionValue(value) : null;
  if (!session) return null;
  const p = await getProfileById(session.uid);
  if (p?.signed_out_at && session.issuedAt < Date.parse(p.signed_out_at)) return null;
  return p;
}

/** For protected routes: an APPROVED signed-in user, or a 401/403 error. */
export async function requireUser(req: VercelRequest): Promise<Profile> {
  const p = await currentProfile(req);
  if (!p) throw new AuthError(401, 'Please sign in with Google first.');
  if (p.status === 'blocked') throw new AuthError(403, 'Your access to this app has been turned off.');
  if (p.status !== 'approved') throw new AuthError(403, 'Your account is waiting for approval.');
  return p;
}

/**
 * One-line guard for routes: `const me = await guard(req, res); if (!me) return;`
 * Sends the 401/403 itself when the caller isn't a signed-in, approved user.
 */
export async function guard(req: VercelRequest, res: VercelResponse): Promise<Profile | null> {
  try {
    return await requireUser(req);
  } catch (err) {
    if (err instanceof AuthError) { res.status(err.status).json({ error: err.message }); return null; }
    throw err;
  }
}

/**
 * Admins may open anyone's library or items — blocked people's too, so their
 * past work stays visible. Returns the owner, or null when `viewer` isn't an admin.
 */
async function adminOwner(viewer: Profile, ownerId: string): Promise<Profile | null> {
  if (!viewer.is_admin) return null;
  const owner = await getProfileById(ownerId);
  if (!owner) throw new AuthError(404, 'That person no longer exists.');
  return owner;
}

/**
 * The profile whose library `viewer` wants to see: themselves, someone who
 * shared their library with them, or (for admins) anyone. Throws 403 otherwise.
 */
export async function libraryOwner(viewer: Profile, ownerId: string | undefined | null): Promise<Profile> {
  if (!ownerId || ownerId === viewer.id) return viewer;
  if (!/^[0-9a-f-]{36}$/i.test(ownerId)) throw new AuthError(400, 'invalid owner');
  const asAdmin = await adminOwner(viewer, ownerId);
  if (asAdmin) return asAdmin;
  const share = (await sb(`library_shares?owner_id=eq.${ownerId}&viewer_id=eq.${viewer.id}&select=owner_id`) as unknown[])[0];
  if (!share) throw new AuthError(403, "That library hasn't been shared with you.");
  const owner = await getProfileById(ownerId);
  if (!owner || owner.status !== 'approved') throw new AuthError(404, 'That library is no longer available.');
  return owner;
}

/**
 * The owner whose ONE file `viewer` wants: allowed if it's the viewer's own,
 * the owner shared their whole library, or shared this specific item
 * (item_shares), or the viewer is an admin. Throws 403 otherwise.
 */
export async function itemOwner(viewer: Profile, ownerId: string | undefined | null, kind: 'image' | 'video', fileId: string): Promise<Profile> {
  if (!ownerId || ownerId === viewer.id) return viewer;
  if (!/^[0-9a-f-]{36}$/i.test(ownerId)) throw new AuthError(400, 'invalid owner');
  const asAdmin = await adminOwner(viewer, ownerId);
  if (asAdmin) return asAdmin;
  const lib = (await sb(`library_shares?owner_id=eq.${ownerId}&viewer_id=eq.${viewer.id}&select=owner_id`) as unknown[])[0];
  const item = lib ? null : (await sb(
    `item_shares?owner_id=eq.${ownerId}&viewer_id=eq.${viewer.id}&kind=eq.${kind}&file_id=eq.${encodeURIComponent(fileId)}&select=owner_id`,
  ).catch(() => []) as unknown[])[0];
  if (!lib && !item) throw new AuthError(403, "That hasn't been shared with you.");
  const owner = await getProfileById(ownerId);
  if (!owner || owner.status !== 'approved') throw new AuthError(404, 'That item is no longer available.');
  return owner;
}

/** Public-safe view of a profile (never includes tokens). */
export function publicProfile(p: Profile) {
  return {
    id: p.id, email: p.email, name: p.name, avatar_url: p.avatar_url, status: p.status, is_admin: p.is_admin,
    username: p.username ?? null,
    has_google: !!p.google_sub,       // signs in with Google (Drive reconnects through that)
    has_password: !!p.password_hash,  // has a username + password (can change it)
  };
}
