// Credentials for application actions. Each comes from the environment or the OS credential store
// (Keychain on macOS, Secret Service on Linux) under its own account name, and stays inside the
// harness: actions use it, models never see it, nothing writes it to a file.
//
//   github              a GitHub token (GITHUB_TOKEN / GH_TOKEN)
//   google              JSON {client_id, client_secret, refresh_token} for Calendar and Gmail
//                       (or GOOGLE_CLIENT_ID, GOOGLE_CLIENT_SECRET, GOOGLE_REFRESH_TOKEN)
//   connector.<id>      the key of a connector Operator generated, stored by the owner
import { resolveKey } from '../../../packages/providers/keychain.js';
import { ApiError, requestJson } from './http.js';

export class Credentials {
  /**
   * @param {object} o
   * @param {Function} [o.read]   (account) => Promise<string|null>; defaults to env + OS credential store
   * @param {object} [o.env]
   * @param {Function} [o.fetch]
   * @param {string} [o.googleTokenUrl]
   */
  constructor({ read, env = process.env, fetch: fetchImpl = globalThis.fetch, googleTokenUrl = 'https://oauth2.googleapis.com/token', now = Date.now } = {}) {
    this.env = env; this.fetch = fetchImpl; this.googleTokenUrl = googleTokenUrl; this.now = now;
    this.read = read || ((account) => resolveKey(account, { env }));
    this.tokens = new Map(); // in memory only: account -> {token, expires}
  }

  async secret(account) {
    if (!/^[\w.-]{1,80}$/.test(account)) throw new ApiError(`invalid credential name ${account}`);
    const v = await this.read(account).catch(() => null);
    return v ? String(v).trim() : null;
  }

  async github() {
    const t = await this.secret('github');
    if (!t) throw new ApiError('No GitHub token: set GITHUB_TOKEN or store one in the credential store as "github".', { status: 401 });
    return t;
  }

  /** A current Google access token, refreshed from the stored refresh token when it is close to expiry. */
  async google() {
    const cached = this.tokens.get('google');
    if (cached && cached.expires - 60000 > this.now()) return cached.token;
    let cfg = null;
    const stored = await this.secret('google');
    if (stored) { try { cfg = JSON.parse(stored); } catch { throw new ApiError('The "google" credential must be JSON with client_id, client_secret and refresh_token.'); } }
    else if (this.env.GOOGLE_REFRESH_TOKEN) cfg = { client_id: this.env.GOOGLE_CLIENT_ID, client_secret: this.env.GOOGLE_CLIENT_SECRET, refresh_token: this.env.GOOGLE_REFRESH_TOKEN };
    if (!cfg?.client_id || !cfg?.refresh_token) throw new ApiError('No Google credential: store JSON {client_id, client_secret, refresh_token} as "google" in the credential store.', { status: 401 });
    const form = new URLSearchParams({ client_id: cfg.client_id, client_secret: cfg.client_secret || '', refresh_token: cfg.refresh_token, grant_type: 'refresh_token' });
    const r = await requestJson(this.fetch, this.googleTokenUrl, { method: 'POST', body: form.toString(), headers: { 'content-type': 'application/x-www-form-urlencoded' }, label: 'Google sign-in' })
      .catch((e) => { throw new ApiError(`Google refused the stored sign-in (${e.message}); sign in again.`, { status: e.status || 401 }); });
    const token = r.json?.access_token;
    if (!token) throw new ApiError('Google returned no access token.');
    this.tokens.set('google', { token, expires: this.now() + (Number(r.json.expires_in) || 3600) * 1000 });
    return token;
  }

  /**
   * Whether a connector has a credential stored, without using it or asking anyone: plans offer
   * an application action only where it can run. A generated connector without a credential
   * name needs none.
   */
  async has(connector, spec = null) {
    if (connector === 'github') return Boolean(await this.secret('github'));
    if (connector === 'google') return Boolean(await this.secret('google')) || Boolean(this.env.GOOGLE_REFRESH_TOKEN);
    return spec?.credential ? Boolean(await this.secret(spec.credential)) : true;
  }

  forget(account) { this.tokens.delete(account); }
}
