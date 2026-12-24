'use strict';
const { test } = require('node:test');
const assert = require('node:assert/strict');
const { AutomationAuth } = require('../lib/automation-auth');

class FakeAuthBackend {
  constructor() {
    this.user = { id: 7, username: 'alice', password_hash: 'stored-hash' };
    this.sessions = new Map();
    this.allowed = true;
  }
  async authenticate(username, password) {
    if (username !== 'alice' || password !== 'correct password') throw Object.assign(new Error('Invalid username or password.'), { status: 401 });
    return { username: 'alice', passwordHash: this.user.password_hash };
  }
  async hasProject(username, projectId, permission) {
    return this.allowed && username === 'alice' && projectId === 'project-id' && permission === 'login_rc';
  }
  async runningUser(username) { return username === 'alice' ? this.user : null; }
  async query(sql, parameters) {
    if (sql.startsWith('DELETE FROM automation_sessions WHERE expires_at')) {
      for (const [hash, session] of this.sessions) if (session.expires_at <= parameters[0]) this.sessions.delete(hash);
      return [{ affectedRows: 0 }];
    }
    if (sql.startsWith('INSERT INTO automation_sessions')) {
      const [token_hash, user_id, kind, expires_at] = parameters;
      this.sessions.set(token_hash, { user_id, kind, expires_at });
      return [{ affectedRows: 1 }];
    }
    if (sql.startsWith('SELECT u.username')) {
      const [tokenHash, kind, minimumExpiry] = parameters;
      const session = this.sessions.get(tokenHash);
      if (!session || session.kind !== kind || (minimumExpiry !== undefined && session.expires_at <= minimumExpiry)) return [[]];
      return [[{ username: this.user.username, expires_at: session.expires_at }]];
    }
    if (sql.startsWith('UPDATE automation_sessions')) {
      const [expiresAt, tokenHash, kind] = parameters;
      const session = this.sessions.get(tokenHash);
      if (session?.kind === kind) session.expires_at = expiresAt;
      return [{ affectedRows: session ? 1 : 0 }];
    }
    if (sql.startsWith('DELETE FROM automation_sessions WHERE token_hash')) {
      this.sessions.delete(parameters[0]);
      return [{ affectedRows: 1 }];
    }
    throw new Error(`Unexpected query: ${sql}`);
  }
}

test('broker-side authentication owns login sessions and enforces project access', async () => {
  const backend = new FakeAuthBackend();
  const authentication = new AutomationAuth(backend);
  const login = await authentication.perform('login', { username: 'alice', password: 'correct password', kind: 'browser', ip: '127.0.0.1' }, 'project-id', 'RC');
  assert.match(login.token, /^[a-f0-9]{64}$/);
  assert.equal(login.username, 'alice');
  assert.equal((await authentication.perform('session', { token: login.token, kind: 'browser' }, 'project-id', 'RC')).username, 'alice');
  assert.equal(await authentication.perform('status', { token: login.token, kind: 'browser' }, 'project-id', 'RC'), 'valid');

  backend.allowed = false;
  assert.equal(await authentication.perform('session', { token: login.token, kind: 'browser' }, 'project-id', 'RC'), null);
  assert.equal(await authentication.perform('status', { token: login.token, kind: 'browser' }, 'project-id', 'RC'), 'permission-denied');
  backend.allowed = true;

  assert.equal((await authentication.perform('logout', { token: login.token, kind: 'browser' }, 'project-id', 'RC')).username, 'alice');
  assert.equal(await authentication.perform('session', { token: login.token, kind: 'browser' }, 'project-id', 'RC'), null);
});

test('broker-side authentication rejects invalid credentials without creating a session', async () => {
  const backend = new FakeAuthBackend();
  const authentication = new AutomationAuth(backend);
  await assert.rejects(authentication.perform('login', { username: 'alice', password: 'wrong', kind: 'api', ip: '127.0.0.1' }, 'project-id', 'RC'), { status: 401 });
  assert.equal(backend.sessions.size, 0);
});
