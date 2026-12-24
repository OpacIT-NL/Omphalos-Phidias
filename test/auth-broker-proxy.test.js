'use strict';
const { test } = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const fs = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const { createAuthBroker, signRequest, encryptResponse, decryptResponse } = require('../lib/auth-broker');
const { bootstrapAuthentication } = require('../runtime/app');

test('auth broker readiness response contains no authentication database credentials', async t => {
  const projectId = crypto.randomUUID();
  const applicationKey = crypto.randomBytes(32);
  const auth = { applicationKey: async id => id === projectId ? applicationKey : null };
  const broker = createAuthBroker({ auth, logger: { info() {}, error() {} } });
  await new Promise(resolve => broker.listen(0, '127.0.0.1', resolve));
  t.after(() => new Promise(resolve => broker.close(resolve)));
  const directory = await fs.mkdtemp(path.join(os.tmpdir(), 'phidias-broker-proxy-'));
  await fs.writeFile(path.join(directory, 'application.key'), applicationKey);
  t.after(() => fs.rm(directory, { recursive: true, force: true }));

  const applicationConfig = {
    'project-id': projectId,
    'release-channel': 'RC',
    auth: { provider: 'mysql', broker: { url: `http://127.0.0.1:${broker.address().port}` } }
  };
  await bootstrapAuthentication(applicationConfig, directory);
  assert.equal(Object.hasOwn(applicationConfig.auth, 'mysql'), false);

  const request = {
    projectId,
    channel: 'RC',
    timestamp: Date.now(),
    nonce: crypto.randomBytes(16).toString('hex'),
    purpose: 'auth',
    operation: 'ready'
  };
  request.signature = signRequest(applicationKey, request);
  request.credentials = encryptResponse(applicationKey, request, {});
  const response = await fetch(`http://127.0.0.1:${broker.address().port}/v1/auth`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(request)
  });
  assert.equal(response.status, 200);
  const envelope = await response.json();
  const serialized = JSON.stringify(envelope);
  assert.equal(serialized.includes('host'), false);
  assert.equal(serialized.includes('password'), false);
  const result = decryptResponse(applicationKey, request, envelope);
  assert.equal(result.ok, true);
  assert.deepEqual(result.value, { ready: true });
  assert.equal(typeof result.issuedAt, 'number');
  assert.equal(typeof result.expiresAt, 'number');

  const retired = await fetch(`http://127.0.0.1:${broker.address().port}/v1/bootstrap`, { method: 'POST' });
  assert.equal(retired.status, 410);
  assert.match((await retired.json()).error, /Redeploy/);
});
