'use strict';
const crypto = require('node:crypto');

const BROWSER_SESSION_MS = 24 * 60 * 60 * 1000;
const API_SESSION_MS = 8 * 60 * 60 * 1000;
const digest = value => crypto.createHash('sha256').update(value).digest('hex');
const lifetime = kind => kind === 'browser' ? BROWSER_SESSION_MS : API_SESSION_MS;
const authError = (message, status = 401, retryAfter) => Object.assign(new Error(message), { status, retryAfter });

class AutomationAuth {
  constructor(auth) { this.auth = auth; }
  async allowed(username, projectId, channel) {
    const permission = channel === 'Prod' ? 'login_prod' : 'login_rc';
    return Boolean(await this.auth.hasProject(username, projectId, permission));
  }
  async execute(sqlite, mysql, parameters = [], mode = 'run') {
    if (typeof this.auth.query === 'function') {
      const [result] = await this.auth.query(mysql, parameters);
      return mode === 'get' ? result[0] || null : result;
    }
    const statement = this.auth.db.prepare(sqlite);
    return mode === 'get' ? statement.get(...parameters) || null : statement.run(...parameters);
  }
  async login({ username, password, kind, ip }, projectId, channel) {
    if (!['browser', 'api'].includes(kind)) throw authError('Invalid authentication session type.', 400);
    const authenticated = await this.auth.authenticate(username, password, ip);
    if (!await this.allowed(authenticated.username, projectId, channel)) throw authError('This account is not allowed to sign in to this application.', 403);
    const user = await this.auth.runningUser(authenticated.username);
    if (!user || user.password_hash !== authenticated.passwordHash) throw authError('Invalid username or password.');
    const token = crypto.randomBytes(32).toString('hex');
    const expiresAt = Date.now() + lifetime(kind);
    await this.execute('DELETE FROM automation_sessions WHERE expires_at <= ?', 'DELETE FROM automation_sessions WHERE expires_at <= ?', [Date.now()]);
    await this.execute(
      'INSERT INTO automation_sessions (token_hash, user_id, kind, expires_at) VALUES (?, ?, ?, ?)',
      'INSERT INTO automation_sessions (token_hash,user_id,kind,expires_at) VALUES (?,?,?,?)',
      [digest(token), user.id, kind, expiresAt]
    );
    return { token, username: user.username, expiresAt };
  }
  async session({ token, kind }, projectId, channel) {
    if (!['browser', 'api'].includes(kind) || !/^[a-f0-9]{64}$/.test(token || '')) return null;
    const now = Date.now();
    const row = await this.execute(
      'SELECT u.username, s.expires_at FROM automation_sessions s JOIN users u ON u.id = s.user_id WHERE s.token_hash = ? AND s.kind = ? AND s.expires_at > ?',
      'SELECT u.username,s.expires_at FROM automation_sessions s JOIN users u ON u.id=s.user_id WHERE s.token_hash=? AND s.kind=? AND s.expires_at>? LIMIT 1',
      [digest(token), kind, now], 'get'
    );
    if (!row || !await this.allowed(row.username, projectId, channel)) return null;
    const renewed = now + lifetime(kind);
    const storedExpiry = Number(row.expires_at);
    if (storedExpiry < now + lifetime(kind) / 2) {
      await this.execute('UPDATE automation_sessions SET expires_at = ? WHERE token_hash = ? AND kind = ?', 'UPDATE automation_sessions SET expires_at=? WHERE token_hash=? AND kind=?', [renewed, digest(token), kind]);
    }
    return { username: row.username, expiresAt: Math.max(storedExpiry, renewed) };
  }
  async status({ token, kind }, projectId, channel) {
    if (!token) return 'missing-token';
    if (!/^[a-f0-9]{64}$/.test(token) || !['browser', 'api'].includes(kind)) return 'malformed-token';
    const row = await this.execute(
      'SELECT u.username, s.expires_at FROM automation_sessions s JOIN users u ON u.id = s.user_id WHERE s.token_hash = ? AND s.kind = ?',
      'SELECT u.username,s.expires_at FROM automation_sessions s JOIN users u ON u.id=s.user_id WHERE s.token_hash=? AND s.kind=? LIMIT 1',
      [digest(token), kind], 'get'
    );
    if (!row) return 'unknown-token';
    if (Number(row.expires_at) <= Date.now()) return 'expired';
    return await this.allowed(row.username, projectId, channel) ? 'valid' : 'permission-denied';
  }
  async logout(details, projectId, channel) {
    const session = await this.session(details, projectId, channel);
    if (details.token && ['browser', 'api'].includes(details.kind)) {
      await this.execute('DELETE FROM automation_sessions WHERE token_hash = ? AND kind = ?', 'DELETE FROM automation_sessions WHERE token_hash=? AND kind=?', [digest(details.token), details.kind]);
    }
    return session;
  }
  async perform(operation, details, projectId, channel) {
    if (operation === 'ready') return { ready: true };
    if (operation === 'login') return this.login(details, projectId, channel);
    if (operation === 'session') return this.session(details, projectId, channel);
    if (operation === 'status') return this.status(details, projectId, channel);
    if (operation === 'logout') return this.logout(details, projectId, channel);
    throw authError('Unknown authentication broker operation.', 400);
  }
}

module.exports = { AutomationAuth };
