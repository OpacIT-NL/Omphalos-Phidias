'use strict';
const http = require('node:http');
const crypto = require('node:crypto');
const { AutomationAuth } = require('./automation-auth');

const MAX_SKEW_MS = 60_000;
const CREDENTIAL_TYPES = new Set(['ssh', 'windows', 'mysql', 'mssql', 'postgresql', 'other']);
const signatureText = ({ projectId, channel, timestamp, nonce, purpose, selector, types, operation }) => {
  const base = `${projectId}\n${channel}\n${timestamp}\n${nonce}`;
  if (purpose === 'credential') return `${base}\ncredential\n${selector}\n${(types || []).join(',')}`;
  if (purpose === 'ssh-auth') return `${base}\nssh-auth`;
  if (purpose === 'auth') return `${base}\nauth\n${operation}`;
  return base;
};
const responseKey = (applicationKey, nonce) => crypto.hkdfSync('sha512', applicationKey, Buffer.from(nonce, 'hex'), Buffer.from('phidias/auth-broker/v1'), 32);
function signRequest(applicationKey, request) {
  return crypto.createHmac('sha512', applicationKey).update(signatureText(request)).digest('hex');
}
function encryptResponse(applicationKey, request, value) {
  const iv = crypto.randomBytes(12), cipher = crypto.createCipheriv('aes-256-gcm', responseKey(applicationKey, request.nonce), iv);
  cipher.setAAD(Buffer.from(signatureText(request)));
  const ciphertext = Buffer.concat([cipher.update(JSON.stringify(value), 'utf8'), cipher.final()]);
  return { algorithm: 'AES-256-GCM', iv: iv.toString('base64'), tag: cipher.getAuthTag().toString('base64'), ciphertext: ciphertext.toString('base64') };
}
function decryptResponse(applicationKey, request, value) {
  if (value?.algorithm !== 'AES-256-GCM') throw new Error('Unsupported broker response encryption');
  const decipher = crypto.createDecipheriv('aes-256-gcm', responseKey(applicationKey, request.nonce), Buffer.from(value.iv, 'base64'));
  decipher.setAAD(Buffer.from(signatureText(request))); decipher.setAuthTag(Buffer.from(value.tag, 'base64'));
  return JSON.parse(Buffer.concat([decipher.update(Buffer.from(value.ciphertext, 'base64')), decipher.final()]).toString('utf8'));
}
function createAuthBroker({ auth, logger }) {
  const automationAuth = new AutomationAuth(auth);
  const nonces = new Map();
  const server = http.createServer(async (req, res) => {
    res.setHeader('Cache-Control', 'no-store'); res.setHeader('X-Content-Type-Options', 'nosniff');
    const send = (status, body) => { res.writeHead(status, { 'content-type': 'application/json; charset=utf-8' }); res.end(JSON.stringify(body)); };
    try {
      if (req.method === 'POST' && req.url === '/v1/bootstrap') return send(410, { error: 'This authentication bootstrap protocol has been retired. Redeploy the application to use brokered authentication.' });
      if (req.method !== 'POST' || !['/v1/auth', '/v1/credential', '/v1/ssh-auth'].includes(req.url)) return send(404, { error: 'Not found' });
      if (!(req.headers['content-type'] || '').startsWith('application/json')) return send(415, { error: 'Send application/json' });
      const chunks = []; let size = 0;
      for await (const chunk of req) { size += chunk.length; if (size > 16_384) throw Object.assign(new Error('Request too large'), { status: 413 }); chunks.push(chunk); }
      const body = JSON.parse(Buffer.concat(chunks).toString('utf8'));
      const { projectId, channel, timestamp, nonce, signature } = body || {};
      const credentialRequest = req.url === '/v1/credential', sshAuthRequest = req.url === '/v1/ssh-auth', authRequest = req.url === '/v1/auth';
      if (!/^[a-f0-9-]{36}$/.test(projectId || '') || !['RC', 'Prod'].includes(channel) || !Number.isSafeInteger(timestamp) || !/^[a-f0-9]{32}$/.test(nonce || '') || !/^[a-f0-9]{128}$/.test(signature || '')) return send(400, { error: 'Invalid broker request' });
      if (credentialRequest && (body.purpose !== 'credential' || typeof body.selector !== 'string' || !body.selector.trim() || body.selector.length > 100 || !Array.isArray(body.types) || body.types.some(type => !CREDENTIAL_TYPES.has(type)))) return send(400, { error: 'Invalid credential request' });
      if (sshAuthRequest && (body.purpose !== 'ssh-auth' || !body.credentials || typeof body.credentials !== 'object')) return send(400, { error: 'Invalid SSH authentication request' });
      if (authRequest && (body.purpose !== 'auth' || !['ready', 'login', 'session', 'status', 'logout'].includes(body.operation) || !body.credentials || typeof body.credentials !== 'object')) return send(400, { error: 'Invalid authentication request' });
      const now = Date.now();
      for (const [value, expires] of nonces) if (expires <= now) nonces.delete(value);
      if (Math.abs(now - timestamp) > MAX_SKEW_MS || nonces.has(`${projectId}:${nonce}`)) return send(401, { error: 'Expired or replayed broker request' });
      const key = await auth.applicationKey(projectId);
      if (!key) return send(401, { error: 'Unknown application' });
      const expected = signRequest(key, body);
      if (!crypto.timingSafeEqual(Buffer.from(signature, 'hex'), Buffer.from(expected, 'hex'))) return send(401, { error: 'Invalid application signature' });
      nonces.set(`${projectId}:${nonce}`, now + MAX_SKEW_MS);
      if (authRequest) {
        let details;
        try { details = decryptResponse(key, body, body.credentials); }
        catch { return send(400, { error: 'Invalid encrypted authentication data' }); }
        if (!details || typeof details !== 'object' || Array.isArray(details)) return send(400, { error: 'Invalid authentication data' });
        let result;
        try { result = { ok: true, value: await automationAuth.perform(body.operation, details, projectId, channel) }; }
        catch (error) {
          if (!error.status) logger?.error('Brokered authentication operation failed: %s', error.stack || error.message);
          result = { ok: false, error: error.status ? error.message : 'Authentication service failed', status: error.status || 500, ...(error.retryAfter ? { retryAfter: error.retryAfter } : {}) };
        }
        logger?.info('Authentication operation %s issued for project %s (%s)', body.operation, projectId, channel);
        return send(200, encryptResponse(key, body, { ...result, issuedAt: now, expiresAt: now + 30_000 }));
      }
      if (sshAuthRequest) {
        let credentials;
        try { credentials = decryptResponse(key, body, body.credentials); }
        catch { return send(400, { error: 'Invalid encrypted SSH credentials' }); }
        if (typeof credentials?.username !== 'string' || typeof credentials?.password !== 'string' || typeof credentials?.ip !== 'string') return send(400, { error: 'Invalid SSH credentials' });
        const user = await auth.authenticate(credentials.username, credentials.password, credentials.ip);
        if (!await auth.hasCore(user.username, 'console')) return send(403, { error: 'This account does not have console permission' });
        if (!await auth.hasProject(user.username, projectId, channel === 'Prod' ? 'login_prod' : 'login_rc')) return send(403, { error: 'This account cannot access this application release channel' });
        logger?.info('SSH console authentication issued to project %s (%s) for %s', projectId, channel, user.username);
        return send(200, encryptResponse(key, body, { authorized: true, username: user.username, issuedAt: now, expiresAt: now + 30_000 }));
      }
      if (credentialRequest) {
        const types = body.types.length ? body.types : null;
        let credential = null;
        if (types?.length === 1) credential = await auth.credential(body.selector, types[0]);
        else {
          credential = await auth.credential(body.selector);
          if (credential && types && !types.includes(credential.type)) credential = null;
        }
        if (!credential) return send(404, { error: 'Credential not found' });
        logger?.info('Credential issued to project %s (%s): %s', projectId, channel, credential.name);
        return send(200, encryptResponse(key, body, { credential, issuedAt: now, expiresAt: now + 60_000 }));
      }
      return send(404, { error: 'Not found' });
    } catch (error) {
      logger?.error('Authentication broker request failed: %s', error.message);
      return send(error.status || 400, { error: error.status ? error.message : 'Invalid broker request' });
    }
  });
  return server;
}
module.exports = { createAuthBroker, signRequest, encryptResponse, decryptResponse, signatureText };
