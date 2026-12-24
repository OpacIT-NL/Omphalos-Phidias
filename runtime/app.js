'use strict';
const http = require('node:http');
const fs = require('node:fs');
const path = require('node:path');
const readline = require('node:readline');
const net = require('node:net');
const crypto = require('node:crypto');
const { randomUUID } = crypto;
const { validate } = require('./validate');
const { normalizeDefinition, executeLegacy } = require('./legacy');
const { parseCron, matchesCron } = require('./cron');

const CONSOLE_MODE_PROMPTS = new Map([
  ['0', 'Console$>'],
  ['1', 'Console#>'],
  ['2', 'Config#>'],
  ['db', 'DB_CLI#>'],
  ['sql', 'MySQL>'],
  ['enablepassword', 'Please type the Enable Password: ']
]);
function consolePromptFromMode(value) {
  const mode = String(value ?? '').trim();
  return CONSOLE_MODE_PROMPTS.get(mode) ?? `${mode}_CLI>`;
}
function readConsolePrompt(directory) {
  try { return consolePromptFromMode(fs.readFileSync(path.join(directory, 'config', 'console-mode.txt'), 'utf8')); }
  catch { return CONSOLE_MODE_PROMPTS.get('0'); }
}

function mysqlPoolOptions(credentials, connectionLimit = 10) {
  return {
    host: credentials.host,
    port: Number(credentials.port) || 3306,
    user: credentials.username,
    password: credentials.password,
    database: credentials.database,
    waitForConnections: true,
    connectionLimit,
    queueLimit: 0,
    charset: 'utf8mb4'
  };
}

function loadDefinitions(directory) {
  return new Map(fs.readdirSync(directory).filter(name => /^[a-z0-9_-]+\.js$/.test(name)).map(name => {
    const filename = require.resolve(path.join(directory, name));
    delete require.cache[filename];
    const definition = normalizeDefinition(require(filename), name);
    return [definition.type, definition];
  }));
}
function render(template, context) {
  if (typeof template !== 'string') return template;
  const read = key => key.trim().split('.').reduce((value, part) => value != null && Object.hasOwn(Object(value), part) ? value[part] : undefined, context) ?? '';
  const exact = template.match(/^{{\s*([^{}]+)\s*}}$/);
  if (exact) return read(exact[1]);
  return template.replace(/{{\s*([^{}]+)\s*}}/g, (_, key) => {
    const value = read(key); return typeof value === 'object' ? JSON.stringify(value) : String(value);
  });
}
async function readBody(request, limit = 1048576) {
  const chunks = []; let size = 0;
  for await (const chunk of request) {
    size += chunk.length;
    if (size > limit) throw Object.assign(new Error(`Request exceeds ${Math.ceil(limit / 1048576)} MiB`), { status: 413 });
    chunks.push(chunk);
  }
  const text = Buffer.concat(chunks).toString();
  if (!text) return null;
  if ((request.headers['content-type'] || '').includes('application/json')) {
    try { return JSON.parse(text); } catch { throw Object.assign(new Error('Invalid JSON'), { status: 400 }); }
  }
  return text;
}
function normalizeRoutePath(value) {
  return value.replace(/\/+$/, '') || '/';
}
function parseFormBody(body) {
  if (body === null || body === undefined || body === '') return {};
  if (body && typeof body === 'object' && !Array.isArray(body)) return Object.fromEntries(Object.entries(body).filter(([key]) => !key.startsWith('__phidias_')));
  const result = {};
  for (const [submittedKey, value] of new URLSearchParams(String(body))) {
    const list = submittedKey.endsWith('[]'), key = list ? submittedKey.slice(0, -2) : submittedKey;
    if (!key || key.startsWith('__phidias_')) continue;
    if (!Object.hasOwn(result, key)) Object.defineProperty(result, key, { value: list ? [value] : value, writable: true, enumerable: true, configurable: true });
    else if (Array.isArray(result[key])) result[key].push(value);
    else result[key] = [result[key], value];
  }
  return result;
}
function safeFormReturnPath(value, fallback = '/') {
  const target = String(value || '');
  if (!target.startsWith('/') || target.startsWith('//') || /[\r\n]/.test(target)) return fallback;
  try {
    const parsed = new URL(target, 'http://localhost');
    return `${parsed.pathname}${parsed.search}${parsed.hash}`;
  } catch { return fallback; }
}
function isSameOriginFormRequest(headers = {}) {
  const host = String(headers['x-forwarded-host'] || headers.host || '').split(',')[0].trim().toLowerCase();
  const protocol = String(headers['x-forwarded-proto'] || 'http').split(',')[0].trim().toLowerCase() === 'https' ? 'https:' : 'http:';
  const source = headers.origin || headers.referer;
  if (!host || !source) return true;
  try { return new URL(source).origin.toLowerCase() === new URL(`${protocol}//${host}`).origin.toLowerCase(); } catch { return false; }
}
function authenticationCookieName(deployment, applicationName) {
  if (!deployment?.projectId || !deployment?.channel) {
    const suffix = crypto.createHash('sha256').update(String(applicationName || 'application')).digest('hex').slice(0, 16);
    return `phidias_session_${suffix}`;
  }
  return `phidias_session_${deployment.projectId.replace(/-/g, '')}_${deployment.channel.toLowerCase()}`;
}
function findRoute(routes, method, pathname, predicate = () => true) {
  let match = null;
  for (const route of routes) {
    if (!predicate(route) || (route.method !== method && route.method !== 'ANY')) continue;
    const basePath = route.path;
    if (pathname !== basePath && !(basePath === '/' ? pathname.startsWith('/') : pathname.startsWith(basePath + '/'))) continue;
    if (!match || basePath.length > match.path.length || (basePath.length === match.path.length && route.method === method && match.method === 'ANY')) match = route;
  }
  return match;
}
const DEFAULT_APP_CONFIG = Object.freeze({ port: 3001, host: '0.0.0.0', 'ssh-port': null, 'log-level': 3, 'force-console-input-log': false, auth: Object.freeze({ database: 'data/auth.sqlite' }) });
function validateAppConfig(value) {
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error('config.json must contain an object');
  value = { ...DEFAULT_APP_CONFIG, ...value };
  if (!Number.isInteger(value.port) || value.port < 1 || value.port > 65535) throw new Error('config.json: port must be an integer between 1 and 65535');
  const sshPort = value['ssh-port'] ?? null;
  if (sshPort !== null && (!Number.isInteger(sshPort) || sshPort < 1 || sshPort > 65535)) throw new Error('config.json: ssh-port must be null or an integer between 1 and 65535');
  if (sshPort === value.port) throw new Error('config.json: ssh-port must differ from port');
  if (typeof value.host !== 'string' || !net.isIP(value.host)) throw new Error('config.json: host must be an IPv4 or IPv6 address');
  if (!Number.isInteger(value['log-level']) || value['log-level'] < 0 || value['log-level'] > 4) throw new Error('config.json: log-level must be an integer between 0 and 4');
  if (typeof value['force-console-input-log'] !== 'boolean') throw new Error('config.json: force-console-input-log must be true or false');
  const projectId = value['project-id'] ?? null, releaseChannel = value['release-channel'] ?? null;
  if ((projectId === null) !== (releaseChannel === null)) throw new Error('config.json: project-id and release-channel must be set together');
  if (projectId !== null && (typeof projectId !== 'string' || !/^[a-f0-9-]{36}$/.test(projectId))) throw new Error('config.json: project-id must be a project UUID');
  if (releaseChannel !== null && !['RC', 'Prod'].includes(releaseChannel)) throw new Error('config.json: release-channel must be RC or Prod');
  const updateUrl = value['update-url'] ?? null;
  if (updateUrl !== null) {
    if (typeof updateUrl !== 'string' || updateUrl.length > 2048) throw new Error('config.json: update-url must be an HTTP or HTTPS URL');
    let parsed;
    try { parsed = new URL(updateUrl); } catch { throw new Error('config.json: update-url must be an HTTP or HTTPS URL'); }
    if (!['http:', 'https:'].includes(parsed.protocol) || parsed.username || parsed.password) throw new Error('config.json: update-url must be an HTTP or HTTPS URL without embedded credentials');
  }
  const auth = value.auth;
  if (!auth || typeof auth !== 'object' || Array.isArray(auth)) throw new Error('config.json: auth must be an object');
  const authProvider = auth.provider || 'sqlite';
  if (!['sqlite', 'mysql'].includes(authProvider)) throw new Error('config.json: auth.provider must be sqlite or mysql');
  if (authProvider === 'sqlite' && (typeof auth.database !== 'string' || !auth.database.trim())) throw new Error('config.json: auth.database must be a SQLite file path');
  if (authProvider === 'mysql' && (!auth.broker || typeof auth.broker !== 'object' || Array.isArray(auth.broker) || typeof auth.broker.url !== 'string')) throw new Error('config.json: auth.broker.url is required for brokered authentication');
  if (auth.broker !== undefined) {
    if (!auth.broker || typeof auth.broker !== 'object' || Array.isArray(auth.broker) || typeof auth.broker.url !== 'string') throw new Error('config.json: auth.broker.url must be an HTTP or HTTPS URL');
    let broker;
    try { broker = new URL(auth.broker.url); } catch { throw new Error('config.json: auth.broker.url must be an HTTP or HTTPS URL'); }
    if (!['http:', 'https:'].includes(broker.protocol) || broker.username || broker.password) throw new Error('config.json: auth.broker.url must be an HTTP or HTTPS URL without embedded credentials');
  }
  if (sshPort !== null && !auth.broker?.url) throw new Error('config.json: auth.broker.url is required when ssh-port is configured');
  const database = value.database ?? null;
  if (database !== null && (!database || typeof database !== 'object' || Array.isArray(database) || typeof database['credential-set'] !== 'string' || !/^[a-f0-9-]{36}$/.test(database['credential-set']))) throw new Error('config.json: database must identify a credential set');
  const loggingDatabase = value['logging-database'] ?? null;
  if (loggingDatabase !== null && (!loggingDatabase || typeof loggingDatabase !== 'object' || Array.isArray(loggingDatabase) || typeof loggingDatabase['credential-set'] !== 'string' || !/^[a-f0-9-]{36}$/.test(loggingDatabase['credential-set']))) throw new Error('config.json: logging-database must identify a credential set');
  return {
    port: value.port,
    host: value.host,
    'ssh-port': sshPort,
    'log-level': value['log-level'],
    'force-console-input-log': value['force-console-input-log'],
    auth: authProvider === 'mysql'
      ? { provider: 'mysql', broker: { url: auth.broker.url.replace(/\/$/, '') } }
      : { database: auth.database, ...(auth.broker ? { broker: { url: auth.broker.url.replace(/\/$/, '') } } : {}) },
    ...(projectId === null ? {} : { 'project-id': projectId, 'release-channel': releaseChannel }),
    ...(updateUrl ? { 'update-url': updateUrl } : {}),
    ...(database === null ? {} : { database: { 'credential-set': database['credential-set'] } }),
    ...(loggingDatabase === null ? {} : { 'logging-database': { 'credential-set': loggingDatabase['credential-set'] } })
  };
}
function loadAppConfig(directory = __dirname) {
  const filename = path.join(directory, 'config.json');
  try {
    fs.writeFileSync(filename, JSON.stringify(DEFAULT_APP_CONFIG, null, 2) + '\n', { flag: 'wx', mode: 0o600 });
  } catch (error) {
    if (error.code !== 'EEXIST') throw error;
  }
  let value;
  try { value = JSON.parse(fs.readFileSync(filename, 'utf8')); }
  catch (error) {
    if (error instanceof SyntaxError) throw new Error(`Invalid config.json: ${error.message}`);
    throw error;
  }
  return validateAppConfig(value);
}
function brokerSignatureText(request) {
  const base = `${request.projectId}\n${request.channel}\n${request.timestamp}\n${request.nonce}`;
  if (request.purpose === 'credential') return `${base}\ncredential\n${request.selector}\n${request.types.join(',')}`;
  if (request.purpose === 'ssh-auth') return `${base}\nssh-auth`;
  if (request.purpose === 'auth') return `${base}\nauth\n${request.operation}`;
  return base;
}
function readApplicationKey(config, directory) {
  const keyFile = path.join(directory, 'application.key');
  let applicationKey;
  try { applicationKey = fs.readFileSync(keyFile); } catch (error) { if (error.code === 'ENOENT') throw new Error('application.key is missing; deploy this application from an authenticated Phidias export before using the authentication broker'); throw error; }
  if (applicationKey.length !== 32) throw new Error('application.key must contain exactly 32 bytes');
  if (!config['project-id'] || !config['release-channel']) throw new Error('The authentication broker requires project-id and release-channel in config.json');
  return applicationKey;
}
async function requestBroker(config, directory, endpoint, details = {}) {
  if (!config.auth.broker?.url) throw new Error('No credential broker URL is configured for this application');
  const applicationKey = readApplicationKey(config, directory);
  const secret = details.secret;
  if (secret !== undefined) details = { ...details, secret: undefined };
  const request = { projectId: config['project-id'], channel: config['release-channel'], timestamp: Date.now(), nonce: crypto.randomBytes(16).toString('hex'), ...details };
  delete request.secret;
  request.signature = crypto.createHmac('sha512', applicationKey).update(brokerSignatureText(request)).digest('hex');
  if (secret !== undefined) {
    const key = crypto.hkdfSync('sha512', applicationKey, Buffer.from(request.nonce, 'hex'), Buffer.from('phidias/auth-broker/v1'), 32);
    const iv = crypto.randomBytes(12), cipher = crypto.createCipheriv('aes-256-gcm', key, iv);
    cipher.setAAD(Buffer.from(brokerSignatureText(request)));
    const ciphertext = Buffer.concat([cipher.update(JSON.stringify(secret), 'utf8'), cipher.final()]);
    request.credentials = { algorithm: 'AES-256-GCM', iv: iv.toString('base64'), tag: cipher.getAuthTag().toString('base64'), ciphertext: ciphertext.toString('base64') };
  }
  const response = await fetch(`${config.auth.broker.url}${endpoint}`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(request), signal: AbortSignal.timeout(15_000) });
  const envelope = await response.json().catch(() => null);
  if (!response.ok) throw new Error(`Authentication broker rejected the request (${response.status}): ${envelope?.error || 'Unknown error'}`);
  if (envelope?.algorithm !== 'AES-256-GCM') throw new Error('Authentication broker returned an unsupported encrypted response');
  const key = crypto.hkdfSync('sha512', applicationKey, Buffer.from(request.nonce, 'hex'), Buffer.from('phidias/auth-broker/v1'), 32);
  const decipher = crypto.createDecipheriv('aes-256-gcm', key, Buffer.from(envelope.iv, 'base64'));
  decipher.setAAD(Buffer.from(brokerSignatureText(request))); decipher.setAuthTag(Buffer.from(envelope.tag, 'base64'));
  return JSON.parse(Buffer.concat([decipher.update(Buffer.from(envelope.ciphertext, 'base64')), decipher.final()]).toString('utf8'));
}
async function bootstrapAuthentication(config, directory = __dirname) {
  if (config.auth.provider !== 'mysql') return config.auth;
  const value = await requestBroker(config, directory, '/v1/auth', { purpose: 'auth', operation: 'ready', secret: {} });
  if (!value.ok || !value.value?.ready || value.expiresAt <= Date.now()) throw new Error('Authentication broker response is invalid or expired');
  return config.auth;
}
function attachWorkflowContext(error, workspace, block, definition) {
  const failure = error instanceof Error ? error : new Error(String(error));
  failure.workflowContext ||= {
    workspaceNumberId: workspace?.numberId,
    workspaceName: workspace?.name || 'Unknown workspace',
    blockNumberId: block?.numberId,
    blockName: definition?.name || block?.type || 'Unknown block'
  };
  return failure;
}
function snapshotLogValue(value, seen = new WeakMap(), location = '$', depth = 0, secrets = null) {
  if (value === undefined) return '[undefined]';
  if (value === null || ['number', 'boolean'].includes(typeof value)) return value;
  if (typeof value === 'string') {
    let result = value;
    for (const secret of secrets || []) if (secret) result = result.split(secret).join('[REDACTED]');
    return result;
  }
  if (typeof value === 'bigint') return `${value}n`;
  if (typeof value === 'symbol') return String(value);
  if (typeof value === 'function') return `[Function ${value.name || 'anonymous'}]`;
  if (value instanceof Date) return Number.isNaN(value.getTime()) ? 'Invalid Date' : value.toISOString();
  if (value?.__phidiasSecret) return '[REDACTED]';
  if (value?.__phidiasCredential) return { type: value.type, name: value.name, host: value.host, port: value.port, username: value.username, database: value.database, permissions: value.permissions, secret: '[REDACTED]' };
  if (value instanceof Error) return { name: value.name, message: snapshotLogValue(value.message, seen, location + '.message', depth + 1, secrets), stack: snapshotLogValue(value.stack, seen, location + '.stack', depth + 1, secrets) };
  if (Buffer.isBuffer(value)) return { type: 'Buffer', length: value.length, data: value.toString('base64') };
  if (depth >= 25) return '[Maximum log depth reached]';
  if (seen.has(value)) return `[Circular ${seen.get(value)}]`;
  seen.set(value, location);
  if (Array.isArray(value)) return value.map((item, index) => snapshotLogValue(item, seen, `${location}[${index}]`, depth + 1, secrets));
  const result = Object.create(null);
  for (const key of Object.keys(value)) {
    try { result[key] = snapshotLogValue(value[key], seen, `${location}.${key}`, depth + 1, secrets); }
    catch (error) { result[key] = `[Unreadable: ${error.message}]`; }
  }
  return result;
}
function createApp({ directory = __dirname, document, definitions, onError, onControl = null, logger = null, clock = () => new Date(), stdin = process.stdin, databaseProvider = null } = {}) {
  const reportError = onError || (error => {
    const context = error?.workflowContext;
    if (context && logger) {
      logger.error('Block triggered error (Workspace #%d: %s > Block #%d: %s): %s', context.workspaceNumberId, context.workspaceName, context.blockNumberId, context.blockName, error?.stack || error);
    } else if (context) {
      console.error(`Block triggered error (Workspace #${context.workspaceNumberId}: ${context.workspaceName} > Block #${context.blockNumberId}: ${context.blockName}):`, error);
    } else if (logger) {
      logger.error('Workflow failed: %s', error?.stack || error);
    } else {
      console.error(error);
    }
  });
  definitions ||= loadDefinitions(path.join(directory, 'blocks'));
  for (const [type, definition] of definitions) definitions.set(type, normalizeDefinition(definition, `${type}.js`));
  const chatHelpersFile = fs.existsSync(path.join(directory, 'blocks/chat_helpers.cjs'))
    ? path.join(directory, 'blocks/chat_helpers.cjs')
    : path.resolve(__dirname, '../blocks/chat_helpers.cjs');
  document ||= JSON.parse(fs.readFileSync(path.join(directory, 'workspaces.json'), 'utf8'));
  let favicon = null;
  try { favicon = fs.readFileSync(path.join(directory, 'favicon.ico')); } catch (error) { if (error.code !== 'ENOENT') throw error; }
  let logo = null;
  try { logo = fs.readFileSync(path.join(directory, 'logo.png')); } catch (error) { if (error.code !== 'ENOENT') throw error; }
  const configFile = path.join(directory, 'config.json');
  const applicationConfig = fs.existsSync(configFile) ? validateAppConfig(JSON.parse(fs.readFileSync(configFile, 'utf8'))) : DEFAULT_APP_CONFIG;
  const deployment = Object.freeze({ projectId: applicationConfig['project-id'] || null, channel: applicationConfig['release-channel'] || null, updateUrl: applicationConfig['update-url'] || null });
  const cookieName = authenticationCookieName(deployment, document.name);
  const localCookieName = cookieName.replace(/^phidias_session/, 'phidias_local_session');
  validate(document, definitions);
  const controller = new AbortController(), timers = [], stdinListeners = [], activeRuns = new Set(), routes = [], formRoutes = new Map(), browserAPIRoutes = new Map(), consoleStreams = new Map(), chatViews = new Map(), authenticationStores = new Map();
  const shared = Object.create(null);
  let started = false, stdinInterface = null, sshServer = null, controlRequested = null, localAuthenticationStore = null, localAuthenticationInitialization = null;
  const databasePools = new Map();
  const credentialCache = new Map();
  const workspaceIdentity = workspace => ({ id: workspace.id, numberId: workspace.numberId, name: workspace.name });
  const applicationListeners = trigger => document.workspaces
    .filter(workspace => workspace.active)
    .flatMap(workspace => workspace.blocks
      .filter(block => definitions.get(block.type)?.trigger === trigger)
      .map(block => ({ workspace, block })));
  const emitterWorkspaces = (sourceWorkspace, details = {}) => {
    const active = document.workspaces.filter(workspace => workspace.active);
    if (details.restriction_type === 'all') return active;
    if (details.restriction_type !== 'specific') return [sourceWorkspace];
    const expected = String(details.search_value ?? '');
    const property = { number: 'numberId', id: 'id', title: 'name', description: 'description' }[details.search_type];
    return property ? active.filter(workspace => String(workspace[property] ?? '') === expected) : [];
  };
  const receiverNeedsHttpContext = (workspace, receiver) => {
    const queue = [receiver.id], visited = new Set();
    while (queue.length) {
      const id = queue.shift();
      if (visited.has(id)) continue;
      visited.add(id);
      const block = workspace.blocks.find(candidate => candidate.id === id);
      if (definitions.get(block?.type)?.requiresHttpContext) return true;
      for (const edge of workspace.connections) {
        if (edge.from === id && (edge.kind || 'action') === 'action') queue.push(edge.to);
      }
    }
    return false;
  };
  const readCredential = async (nameOrId, types = null) => {
    const allowed = types == null ? null : (Array.isArray(types) ? types : [types]);
    const cacheKey = `${allowed?.join(',') || '*'}:${nameOrId}`;
    const cached = credentialCache.get(cacheKey);
    if (cached?.expiresAt > Date.now()) return cached.value;
    credentialCache.delete(cacheKey);
    const payload = await requestBroker(applicationConfig, directory, '/v1/credential', { purpose: 'credential', selector: String(nameOrId), types: allowed || [] });
    if (!payload.credential || payload.expiresAt <= Date.now()) throw new Error('Credential broker response is invalid or expired');
    const row = payload.credential;
    if (allowed && !allowed.includes(row.type)) return null;
    Object.defineProperty(row, '__phidiasCredential', { value: true });
    credentialCache.set(cacheKey, { value: row, expiresAt: Math.min(payload.expiresAt, Date.now() + 60_000) });
    return row;
  };
  const getConfiguredDatabase = async (selected, label) => {
    if (!selected) throw new Error(`No ${label} database credential set is selected in application settings`);
    const credentialId = selected['credential-set'];
    if (databasePools.has(credentialId)) return databasePools.get(credentialId);
    const credentials = await readCredential(credentialId, 'mysql');
    if (!credentials) throw new Error(`The selected ${label} database credential set was not found`);
    const mysql = require('mysql2/promise');
    const pool = mysql.createPool(mysqlPoolOptions(credentials));
    databasePools.set(credentialId, pool);
    return pool;
  };
  const getDatabase = typeof databaseProvider === 'function'
    ? databaseProvider
    : () => getConfiguredDatabase(applicationConfig.database, 'application');
  const getLoggingDatabase = () => getConfiguredDatabase(applicationConfig['logging-database'], 'logging');
  for (const definition of definitions.values()) {
    if (definition.legacy && typeof definition.source.init === 'function') definition.source.init(shared);
  }
  async function run(ws, trigger, request = null, response = null, seed = {}) {
    const signal = AbortSignal.any([controller.signal, AbortSignal.timeout(60000)]);
    const execution = seed.execution || { vars: Object.create(null), values: new Map(), evaluated: new Set() };
    const newRunId = !seed.runId, runId = seed.runId || randomUUID();
    const runStartedAt = seed.runStartedAt || new Date().toISOString();
    const context = {
      vars: execution.vars, values: execution.values, evaluated: execution.evaluated,
      request, response, env: process.env, signal, shared, appName: document.name, appRevision: document.revision, directory, logger, deployment, database: getDatabase, logDatabase: getLoggingDatabase,
      legacyValues: seed.legacyValues || [], runId, loggedInUser: seed.loggedInUser || 'svc_automation',
      forceConsoleLog: applicationConfig['force-console-input-log'], secretValues: new Set(), blockIDs: new Set(ws.blocks.map(block => block.id))
    };
    context.getCredential = async (nameOrId, types = null) => {
      const credential = await readCredential(String(nameOrId || ''), types);
      if (!credential) throw new Error(`Credential ${String(nameOrId || '') || '(empty name)'} was not found${types ? ` for type ${[].concat(types).join('/')}` : ''}`);
      for (const value of [credential.password, credential.privateKey]) if (value) context.secretValues.add(String(value));
      return credential;
    };
    context.secret = value => {
      const raw = String(value || ''); if (raw) context.secretValues.add(raw);
      return Object.freeze({ __phidiasSecret: true, toString: () => raw, valueOf: () => raw, toJSON: () => '[REDACTED]' });
    };
    context.revealSecret = value => {
      if (!value?.__phidiasSecret) return value;
      const raw = String(value);
      if (raw) context.secretValues.add(raw);
      return raw;
    };
    context.redactForLog = value => snapshotLogValue(value, new WeakMap(), '$', 0, context.secretValues);
    context.render = value => render(value, context);
    context.getConsolePrompt = () => readConsolePrompt(directory);
    context.endSSHSessions = () => sshServer?.endSessions('SSH session ended by application workflow.');
    context.createConsolePassthrough = () => {
      if (!request) throw new Error('Application Console Passthrough requires an HTTP endpoint trigger');
      if (typeof logger?.subscribe !== 'function') throw new Error('The application logger does not support live console streaming');
      const now = Date.now();
      for (const [key, stream] of consoleStreams) if (stream.expiresAt <= now) consoleStreams.delete(key);
      while (consoleStreams.size >= 64) consoleStreams.delete(consoleStreams.keys().next().value);
      const token = randomUUID();
      consoleStreams.set(token, { expiresAt: now + 60 * 60 * 1000, ip: request.ip });
      return token;
    };
    context.createChatView = async configuration => {
      if (!request) throw new Error('Display HTML Chat requires an HTTP endpoint trigger');
      if (context.loggedInUser === 'svc_automation') throw Object.assign(new Error('Display HTML Chat must run after a successful login check'), { status: 401 });
      const cookie = String(request.headers?.cookie || '');
      if (!cookie) throw Object.assign(new Error('Display HTML Chat requires an authenticated browser session'), { status: 401 });
      const chat = require(chatHelpersFile);
      const database = await getDatabase();
      const access = await chat.authorize(database, configuration.conversationID, configuration.systemID, configuration.memberID);
      const now = Date.now();
      for (const [key, view] of chatViews) if (view.expiresAt <= now) chatViews.delete(key);
      while (chatViews.size >= 512) chatViews.delete(chatViews.keys().next().value);
      const token = crypto.randomBytes(32).toString('hex');
      chatViews.set(token, {
        ...configuration,
        conversationID: access.id,
        access,
        members: Array.isArray(configuration.members) ? configuration.members : [],
        cookieHash: crypto.createHash('sha256').update(cookie).digest('hex'),
        expiresAt: now + 8 * 60 * 60 * 1000,
        lastSentAt: 0
      });
      return { token, internal: access.internal, chatType: access.type, title: access.title };
    };
    context.setLoggedInUser = session => {
      if (session?.username) context.loggedInUser = String(session.username);
      return session;
    };
    context.controlApplication = mode => {
      if (!['stop', 'restart'].includes(mode)) throw new Error('Unknown application control request');
      if (typeof onControl !== 'function') throw new Error('Application control is unavailable in this runtime');
      if (controlRequested) return;
      controlRequested = mode;
      setImmediate(() => Promise.resolve(onControl(mode)).catch(reportError));
    };
    context.authentication = () => {
      const resolved = applicationConfig.auth.provider === 'mysql' ? `broker:${applicationConfig.auth.broker.url}` : path.resolve(directory, applicationConfig.auth.database);
      if (!authenticationStores.has(resolved)) {
        const { WorkflowAuth, BrokerWorkflowAuth } = require('./auth');
        const brokerRequest = (operation, secret) => requestBroker(applicationConfig, directory, '/v1/auth', { purpose: 'auth', operation, secret });
        authenticationStores.set(resolved, applicationConfig.auth.provider === 'mysql' ? new BrokerWorkflowAuth(brokerRequest, { cookieName }) : new WorkflowAuth(resolved, { cookieName }));
      }
      return authenticationStores.get(resolved);
    };
    context.localAuthentication = async () => {
      if (localAuthenticationStore) return localAuthenticationStore;
      if (!localAuthenticationInitialization) {
        const { LocalDatabaseAuth } = require('./local-auth');
        localAuthenticationInitialization = Promise.resolve(getDatabase())
          .then(database => (localAuthenticationStore = new LocalDatabaseAuth(database, { cookieName: localCookieName })))
          .finally(() => { localAuthenticationInitialization = null; });
      }
      return localAuthenticationInitialization;
    };
    const runIdListeners = applicationListeners('run_id_triggered');
    if (newRunId && ws.logAllRunsToBlock && runIdListeners.length && !seed.suppressRunIdTrigger) {
      try {
        const authorization = String(request?.headers?.authorization || '');
        const cookies = String(request?.headers?.cookie || '');
        const authentication = context.authentication();
        let session = null;
        if (/^Bearer\s+[a-f0-9]{64}$/i.test(authorization)) session = await authentication.apiSession(request, deployment);
        else if (authentication.browserToken(request) || cookies.includes(`${cookieName}=`)) session = await authentication.browserSession(request, deployment);
        context.setLoggedInUser(session);
      } catch (error) {
        logger?.debug('Run identity lookup failed: %s', error.message);
      }
      const results = await Promise.allSettled(runIdListeners.map(listener => run(listener.workspace, listener.block, request, response, {
        runId,
        runStartedAt,
        loggedInUser: context.loggedInUser,
        sourceWorkspace: workspaceIdentity(ws),
        suppressWorkspaceLog: true,
        suppressRunIdTrigger: true
      })));
      for (const result of results) if (result.status === 'rejected') reportError(result.reason);
    }
    const nodes = new Map(ws.blocks.map(block => [block.id, block]));
    const incoming = (block, port) => ws.connections.find(edge => edge.to === block.id && (edge.input || 'action') === port);
    let steps = 0;
    const workspaceEvents = [];
    async function deliverWorkspaceEvent(content) {
      if (ws.forceLog) {
        const write = logger?.forceInfo || logger?.info;
        write?.call(logger, 'Workspace run %s: user=%s content=%s', runId, context.loggedInUser, JSON.stringify(content));
      }
      if (!ws.logAllRunsToBlock) return;
      const listeners = applicationListeners('workspace_log');
      const results = await Promise.allSettled(listeners.map(listener => run(listener.workspace, listener.block, request, response, {
        runId,
        runStartedAt,
        loggedInUser: context.loggedInUser,
        sourceWorkspace: workspaceIdentity(ws),
        logEvent: content,
        suppressWorkspaceLog: true,
        suppressRunIdTrigger: true
      })));
      for (const result of results) if (result.status === 'rejected') reportError(result.reason);
    }
    async function flushWorkspaceEvents() {
      for (const content of workspaceEvents.splice(0)) await deliverWorkspaceEvent(content);
    }
    async function publishWorkspaceEvent(block, definition, startedAt, inputs, status, error = null) {
      if (seed.suppressWorkspaceLog || (!ws.forceLog && !ws.logAllRunsToBlock)) return;
      const outputs = Object.create(null);
      for (const port of definition.outputPorts.filter(port => port.kind === 'value')) {
        const key = `${block.id}:${port.id}`;
        if (context.values.has(key)) outputs[port.id] = context.redactForLog(context.values.get(key));
      }
      const completedAt = new Date();
      const content = {
        timestamp: completedAt.toISOString(),
        startedAt: startedAt.toISOString(),
        durationMs: Math.max(0, completedAt.getTime() - startedAt.getTime()),
        status,
        successful: status === 'completed',
        workspace: { id: ws.id, numberId: ws.numberId, name: ws.name },
        block: { id: block.id, numberId: block.numberId, type: block.type, name: definition.name },
        actionInput: inputs.actionInput,
        inputs: context.redactForLog(inputs.values),
        options: context.redactForLog(block.options),
        outputs,
        ...(error ? { error: context.redactForLog(error) } : {})
      };
      workspaceEvents.push(content);
    }
    async function outputValue(edge, stack) {
      const key = `${edge.from}:${edge.output}`;
      if (context.values.has(key)) return context.values.get(key);
      const source = nodes.get(edge.from);
      if (!source) throw new Error('Value source block is missing');
      await executeBlock(source, null, stack);
      if (!context.values.has(key)) throw new Error(`${definitions.get(source.type).name} did not produce ${edge.output}`);
      return context.values.get(key);
    }
    async function executeBlock(block, actionInput = 'action', stack = new Set()) {
      try {
        return await executeBlockInner(block, actionInput, stack);
      } catch (error) {
        if (error instanceof Error && context.secretValues.size) {
          error.message = context.redactForLog(error.message);
          if (error.stack) error.stack = context.redactForLog(error.stack);
        }
        throw attachWorkflowContext(error, ws, block, definitions.get(block?.type));
      }
    }
    async function executeBlockInner(block, actionInput = 'action', stack = new Set()) {
      signal.throwIfAborted();
      if (++steps > 1000) throw new Error('Workflow step limit exceeded');
      const def = definitions.get(block.type);
      if (!def) throw new Error(`Unknown block: ${block.type}`);
      if (stack.has(block.id)) throw new Error('Circular value dependency');
      const nextStack = new Set(stack).add(block.id);
      const inputs = Object.create(null);
      const eventInputs = { actionInput, values: inputs };
      const startedAt = new Date();
      const followedOutputs = [];
      const queueFollow = async output => { followedOutputs.push(output); };
      const follow = async output => {
        const edge = ws.connections.find(item => item.from === block.id && item.output === output && (item.kind || 'action') === 'action');
        if (edge) await executeBlock(nodes.get(edge.to), edge.input || 'action');
      };
      const setOutput = (id, value) => {
        context.values.set(block.id + ':' + id, value);
        if (!context.vars[block.id] || typeof context.vars[block.id] !== 'object' || Array.isArray(context.vars[block.id])) context.vars[block.id] = Object.create(null);
        context.vars[block.id][id] = value;
        if (!context.blockIDs.has(id)) context.vars[id] = value;
      };
      try {
        for (const input of def.inputPorts.filter(port => port.kind === 'value')) {
          const edge = incoming(block, input.id);
          if (edge) inputs[input.id] = await outputValue(edge, nextStack);
        }
        if (def.trigger === 'receiver' && seed.receiverID !== undefined && String(inputs.id ?? block.options.id ?? '') !== String(seed.receiverID)) return false;
        if (def.legacy) {
          if (actionInput === null && context.evaluated.has(block.id)) return false;
          await executeLegacy(def, context, block, inputs, def.immediateActionOutputs ? follow : queueFollow);
          context.evaluated.add(block.id);
        } else {
          if (def.trigger === 'http') {
            setOutput('path', request?.path ?? '');
            setOutput('query', request?.query ?? {});
            setOutput('body', request?.body ?? '');
            setOutput('headers', request?.headers ?? {});
          }
          if (def.trigger === 'workspace_log') {
            setOutput('logged_in_user', seed.loggedInUser || 'svc_automation');
            setOutput('content', seed.logEvent || {});
            setOutput('run_id', runId);
          }
          if (def.trigger === 'run_id_triggered') {
            const workspace = seed.sourceWorkspace || workspaceIdentity(ws);
            setOutput('run_id', runId);
            setOutput('started_at', runStartedAt);
            setOutput('logged_in_user', seed.loggedInUser || 'svc_automation');
            setOutput('workspace_name', workspace.name);
            setOutput('workspace_number_id', workspace.numberId);
            setOutput('workspace_id', workspace.id);
            setOutput('workspace', workspace);
          }
          if (def.trigger === 'form_submit') {
            setOutput('form_data', seed.formData || {});
            setOutput('form_id', block.options.form_id);
          }
          if (def.trigger === 'browser_api_reply') {
            const result = seed.browserAPIResult || {};
            const batchSize = Number(def.browserAPIBatchSize || 0);
            if (batchSize) {
              const results = Array.isArray(result.results) ? result.results : [];
              setOutput('responses', results);
              for (let index = 0; index < batchSize; index++) {
                const item = results[index] || {};
                const suffix = index + 1;
                setOutput(`response${suffix}`, item);
                setOutput(`body${suffix}`, item.body ?? null);
                setOutput(`status${suffix}`, item.status ?? 0);
                setOutput(`headers${suffix}`, item.headers || {});
                setOutput(`error_message${suffix}`, item.error || '');
              }
            } else {
              setOutput('response', result);
              setOutput('body', result.body ?? null);
              setOutput('status', result.status ?? 0);
              setOutput('headers', result.headers || {});
            }
            setOutput('error_message', result.error || '');
            setOutput('request_id', block.options.request_id);
            setOutput('passthrough', seed.browserAPIPassthrough ?? null);
          }
          const output = def.trigger === 'browser_api_reply'
            ? (seed.browserAPIResult?.ok ? 'success' : 'error')
            : def.trigger ? 'next' : await def.execute(context, block.options, inputs, setOutput);
          if (output) followedOutputs.push(output);
        }
      } catch (error) {
        await publishWorkspaceEvent(block, def, startedAt, eventInputs, 'failed', error);
        throw error;
      }
      await publishWorkspaceEvent(block, def, startedAt, eventInputs, 'completed');
      for (const output of followedOutputs) await follow(output);
      return true;
    }
    context.emit = async (id, details = {}) => {
      const workspaces = emitterWorkspaces(ws, details);
      const tasks = [];
      for (const targetWorkspace of workspaces) {
        for (const receiver of targetWorkspace.blocks.filter(block => ['receiver', 'receiver_8x'].includes(block.type))) {
          const receiverID = connectedStaticValue(targetWorkspace, receiver, 'id');
          if (receiverID.known && String(receiverID.value) !== String(id)) continue;
          // Console, startup, interval, and cron events have no HTTP request. Do
          // not let a shared emitter ID accidentally start a browser/API route.
          if (!request && receiverNeedsHttpContext(targetWorkspace, receiver)) continue;
          tasks.push(run(targetWorkspace, receiver, request, response, {
            receiverID: id,
            legacyValues: details.values || [],
            execution,
            runId,
            runStartedAt,
            loggedInUser: context.loggedInUser,
            suppressWorkspaceLog: Boolean(seed.suppressWorkspaceLog),
            suppressRunIdTrigger: Boolean(seed.suppressRunIdTrigger)
          }));
        }
      }
      const results = await Promise.allSettled(tasks);
      for (const result of results) if (result.status === 'rejected') reportError(result.reason);
    };
    try {
      const executed = await executeBlock(trigger);
      if (executed) await flushWorkspaceEvents();
      else workspaceEvents.length = 0;
    } catch (error) {
      await flushWorkspaceEvents();
      throw error;
    }
    return context.vars;
  }
  function track(promise) {
    activeRuns.add(promise); promise.then(() => activeRuns.delete(promise), () => activeRuns.delete(promise)); return promise;
  }
  function connectedStaticValue(ws, block, input) {
    if (Object.hasOwn(block.options || {}, input)) return { known: true, value: block.options[input] };
    const edge = ws.connections.find(item => item.to === block.id && item.input === input && (item.kind || 'action') === 'value');
    if (!edge) return { known: false };
    const source = ws.blocks.find(item => item.id === edge.from);
    return source && Object.hasOwn(source.options || {}, edge.output)
      ? { known: true, value: source.options[edge.output] }
      : { known: false };
  }
  function reachableLogin(startWorkspace, trigger) {
    const queue = [{ workspace: startWorkspace, id: trigger.id }], visited = new Set();
    while (queue.length) {
      const { workspace, id } = queue.shift(), visitKey = `${workspace.id}:${id}`;
      if (visited.has(visitKey)) continue;
      visited.add(visitKey);
      const current = workspace.blocks.find(block => block.id === id);
      if (['display_login', 'login_local', 'register_local_account'].includes(current?.type)) return { workspace, block: current };
      for (const edge of workspace.connections) {
        if (edge.from === id && (edge.kind || 'action') === 'action') queue.push({ workspace, id: edge.to });
      }
      if (!['emitter', 'emitter_8x'].includes(current?.type)) continue;
      const emitterID = connectedStaticValue(workspace, current, 'id');
      const searchValue = connectedStaticValue(workspace, current, 'search_value');
      const targetWorkspaces = current.options.restriction_type === 'specific' && !searchValue.known
        ? document.workspaces.filter(item => item.active)
        : emitterWorkspaces(workspace, { ...current.options, search_value: searchValue.value });
      for (const targetWorkspace of targetWorkspaces) {
        for (const receiver of targetWorkspace.blocks.filter(block => ['receiver', 'receiver_8x'].includes(block.type))) {
          const receiverID = connectedStaticValue(targetWorkspace, receiver, 'id');
          if (emitterID.known && receiverID.known && String(emitterID.value) !== String(receiverID.value)) continue;
          queue.push({ workspace: targetWorkspace, id: receiver.id });
        }
      }
    }
    return null;
  }
  for (const ws of document.workspaces.filter(ws => ws.active)) {
    for (const block of ws.blocks.filter(block => block.type === 'http')) {
      const login = reachableLogin(ws, block);
      routes.push({ method: block.options.method, path: normalizeRoutePath(block.options.path), ws, block, loginBlock: login?.block, loginWorkspace: login?.workspace });
    }
    for (const block of ws.blocks.filter(block => block.type === 'form_submit')) formRoutes.set(block.options.form_id, { ws, block });
    for (const block of ws.blocks.filter(block => definitions.get(block.type)?.trigger === 'browser_api_reply')) browserAPIRoutes.set(block.options.request_id, { ws, block });
  }
  const server = http.createServer(async (req, res) => {
    const requestStarted = Date.now();
    let requestPath = '(invalid URL)';
    res.on('finish', () => {
      if (res.statusCode >= 400 && res.statusCode < 500) logger?.warning('Request rejected: %s %s (%d)', req.method, requestPath, res.statusCode);
      logger?.debug('Request completed: %s %s (%d, %d ms)', req.method, requestPath, res.statusCode, Date.now() - requestStarted);
    });
    const deadline = setTimeout(() => { if (!res.writableEnded) { res.writeHead(504); res.end('Workflow timed out'); } }, 60000);
    res.on('close', () => clearTimeout(deadline));
    try {
      const url = new URL(req.url, 'http://localhost');
      requestPath = url.pathname;
      logger?.debug('Request received: %s %s', req.method, requestPath);
      if (url.pathname === '/favicon.ico' && ['GET', 'HEAD'].includes(req.method) && favicon) {
        res.writeHead(200, { 'content-type': 'image/x-icon', 'content-length': favicon.length, 'cache-control': 'public, max-age=86400' });
        res.end(req.method === 'HEAD' ? undefined : favicon); return;
      }
      if (url.pathname === '/logo.png' && ['GET', 'HEAD'].includes(req.method) && logo) {
        res.writeHead(200, { 'content-type': 'image/png', 'content-length': logo.length, 'cache-control': 'public, max-age=86400', 'x-content-type-options': 'nosniff' });
        res.end(req.method === 'HEAD' ? undefined : logo); return;
      }
      const consoleMatch = ['GET', 'POST'].includes(req.method) ? url.pathname.match(/^\/_phidias\/application-console\/([^/]+)$/) : null;
      if (consoleMatch) {
        let token;
        try { token = decodeURIComponent(consoleMatch[1]); } catch { res.writeHead(400); res.end('Invalid console token'); return; }
        const stream = consoleStreams.get(token);
        if (!stream || stream.expiresAt <= Date.now()) { consoleStreams.delete(token); res.writeHead(404); res.end('Console stream not found'); return; }
        if (stream.ip && stream.ip !== req.socket.remoteAddress) { res.writeHead(403); res.end('Console stream client does not match'); return; }
        stream.expiresAt = Date.now() + 60 * 60 * 1000;
        if (req.method === 'POST') {
          if (!isSameOriginFormRequest(req.headers) || req.headers['x-phidias-console-token'] !== token) { res.writeHead(403); res.end('Console input rejected'); return; }
          const body = await readBody(req, 8192);
          const input = body && typeof body === 'object' && !Array.isArray(body) ? body.input : null;
          if (typeof input !== 'string' || !input.trim() || input.length > 4096 || /[\r\n\u0000]/.test(input)) { res.writeHead(400); res.end('Console input must contain 1–4096 characters on one line'); return; }
          if (!stdinListeners.length) { res.writeHead(409); res.end('No active Console Input blocks are available'); return; }
          for (const listener of [...stdinListeners]) listener(input);
          const payload = JSON.stringify({ accepted: true, receivers: stdinListeners.length });
          res.writeHead(202, { 'content-type': 'application/json; charset=utf-8', 'content-length': Buffer.byteLength(payload), 'cache-control': 'no-store', 'x-content-type-options': 'nosniff' });
          res.end(payload); return;
        }
        if (url.searchParams.get('poll') === '1') {
          const after = Math.max(0, Number.parseInt(url.searchParams.get('after') || '0', 10) || 0);
          const snapshot = typeof logger.snapshot === 'function' ? logger.snapshot(after) : { cursor: after, entries: [] };
          const payload = JSON.stringify({ ...snapshot, prompt: readConsolePrompt(directory) });
          res.writeHead(200, { 'content-type': 'application/json; charset=utf-8', 'content-length': Buffer.byteLength(payload), 'cache-control': 'no-store', 'x-content-type-options': 'nosniff' });
          res.end(payload); return;
        }
        if (!String(req.headers.accept || '').includes('text/event-stream')) { res.writeHead(406); res.end('Console stream requires EventSource'); return; }
        clearTimeout(deadline);
        res.writeHead(200, {
          'content-type': 'text/event-stream; charset=utf-8',
          'cache-control': 'no-store, no-transform',
          connection: 'keep-alive',
          'x-accel-buffering': 'no',
          'x-content-type-options': 'nosniff'
        });
        res.flushHeaders?.();
        res.write(`retry: 2000\n: ${' '.repeat(2048)}\n\n`);
        let currentPrompt = readConsolePrompt(directory);
        res.write(`event: prompt\ndata: ${JSON.stringify(currentPrompt)}\n\n`);
        const send = entry => {
          if (!res.destroyed && !res.writableEnded) res.write(`event: log\ndata: ${JSON.stringify(entry)}\n\n`);
        };
        const unsubscribe = logger.subscribe(send);
        const promptRefresh = setInterval(() => {
          const prompt = readConsolePrompt(directory);
          if (prompt !== currentPrompt && !res.destroyed && !res.writableEnded) {
            currentPrompt = prompt;
            res.write(`event: prompt\ndata: ${JSON.stringify(prompt)}\n\n`);
          }
        }, 500);
        const heartbeat = setInterval(() => { if (!res.destroyed && !res.writableEnded) res.write(': keepalive\n\n'); }, 15000);
        req.on('close', () => { clearInterval(promptRefresh); clearInterval(heartbeat); unsubscribe(); });
        return;
      }
      const formMatch = req.method === 'POST' ? url.pathname.match(/^\/_phidias\/forms\/([^/]+)$/) : null;
      if (formMatch) {
        if (!isSameOriginFormRequest(req.headers)) { res.writeHead(403); res.end('Cross-origin form submission rejected'); return; }
        let formID;
        try { formID = decodeURIComponent(formMatch[1]); } catch { res.writeHead(400); res.end('Invalid form ID'); return; }
        const formRoute = formRoutes.get(formID);
        if (!formRoute) { res.writeHead(404); res.end('Form not found'); return; }
        const rawBody = await readBody(req);
        const parameters = new URLSearchParams(typeof rawBody === 'string' ? rawBody : '');
        const formData = parseFormBody(rawBody);
        const request = { method: req.method, path: url.pathname, endpoint: url.pathname, subpath: '/', query: Object.fromEntries(url.searchParams), headers: req.headers, body: formData, ip: req.socket.remoteAddress, formID };
        await track(run(formRoute.ws, formRoute.block, request, res, { formData }));
        if (!res.writableEnded) {
          res.writeHead(303, { location: safeFormReturnPath(parameters.get('__phidias_return_to'), '/'), 'cache-control': 'no-store' });
          res.end();
        }
        return;
      }
      const browserAPIMatch = req.method === 'POST' ? url.pathname.match(/^\/_phidias\/browser-api\/([^/]+)$/) : null;
      if (browserAPIMatch) {
        if (!isSameOriginFormRequest(req.headers)) { res.writeHead(403); res.end('Cross-origin browser API callback rejected'); return; }
        let requestID;
        try { requestID = decodeURIComponent(browserAPIMatch[1]); } catch { res.writeHead(400); res.end('Invalid request ID'); return; }
        const browserAPIRoute = browserAPIRoutes.get(requestID);
        if (!browserAPIRoute) { res.writeHead(404); res.end('Browser API Reply not found'); return; }
        if (req.headers['x-phidias-browser-api'] !== requestID) { res.writeHead(403); res.end('Browser API callback header is missing or invalid'); return; }
        const result = await readBody(req);
        const validResult = item => item && typeof item === 'object' && !Array.isArray(item) && typeof item.ok === 'boolean' && Number.isInteger(item.status) && item.status >= 0 && item.status <= 599 && item.headers && typeof item.headers === 'object' && !Array.isArray(item.headers) && typeof item.error === 'string' && item.error.length <= 2000;
        const batchSize = Number(definitions.get(browserAPIRoute.block.type)?.browserAPIBatchSize || 0);
        const validSingle = !batchSize && validResult(result) && result.batch !== true;
        const validBatch = batchSize && result && typeof result === 'object' && !Array.isArray(result) && result.batch === true && typeof result.ok === 'boolean' && Array.isArray(result.results) && result.results.length === batchSize && result.results.every(validResult) && result.ok === result.results.every(item => item.ok) && typeof result.error === 'string' && result.error.length <= 6000;
        if (!validSingle && !validBatch) {
          res.writeHead(400); res.end('Invalid browser API response'); return;
        }
        const passthroughCookieName = `phidias_browser_api_${requestID}`;
        const passthroughCookie = String(req.headers.cookie || '').split(';').map(value => value.trim()).find(value => value.startsWith(`${passthroughCookieName}=`));
        let browserAPIPassthrough;
        if (passthroughCookie) {
          const encoded = passthroughCookie.slice(passthroughCookieName.length + 1);
          try {
            if (Buffer.byteLength(encoded) > 3000) throw new Error('too large');
            browserAPIPassthrough = JSON.parse(decodeURIComponent(encoded));
            if (typeof browserAPIPassthrough !== 'string' && !Array.isArray(browserAPIPassthrough) && (!browserAPIPassthrough || typeof browserAPIPassthrough !== 'object')) throw new Error('invalid type');
          } catch {
            res.writeHead(400); res.end('Invalid browser API passthrough cookie'); return;
          }
        }
        const request = { method: req.method, path: url.pathname, endpoint: url.pathname, subpath: '/', query: Object.fromEntries(url.searchParams), headers: req.headers, body: result, ip: req.socket.remoteAddress, browserAPIRequestID: requestID };
        res.setHeader('cache-control', 'no-store');
        await track(run(browserAPIRoute.ws, browserAPIRoute.block, request, res, { browserAPIResult: result, browserAPIPassthrough }));
        if (!res.writableEnded) { res.writeHead(202); res.end(); }
        return;
      }
      const chatMatch = ['GET', 'POST'].includes(req.method) ? url.pathname.match(/^\/_phidias\/chat\/([a-f0-9]{64})\/messages$/) : null;
      if (chatMatch) {
        const token = chatMatch[1], view = chatViews.get(token), now = Date.now();
        if (!view || view.expiresAt <= now) { chatViews.delete(token); res.writeHead(404); res.end('Chat view not found'); return; }
        const cookieHash = crypto.createHash('sha256').update(String(req.headers.cookie || '')).digest('hex');
        const expected = Buffer.from(view.cookieHash, 'hex'), received = Buffer.from(cookieHash, 'hex');
        if (expected.length !== received.length || !crypto.timingSafeEqual(expected, received)) { res.writeHead(403); res.end('Chat session does not match'); return; }
        view.expiresAt = now + 8 * 60 * 60 * 1000;
        const chat = require(chatHelpersFile);
        const database = await getDatabase();
        const access = await chat.authorize(database, view.conversationID, view.systemID, view.memberID);
        if (req.method === 'GET') {
          const messages = await chat.messagesAfter(database, access, url.searchParams.get('after'), 100);
          const payload = JSON.stringify({ messages });
          res.writeHead(200, { 'content-type': 'application/json; charset=utf-8', 'content-length': Buffer.byteLength(payload), 'cache-control': 'no-store', 'x-content-type-options': 'nosniff' });
          res.end(payload); return;
        }
        if (!isSameOriginFormRequest(req.headers) || req.headers['x-phidias-chat-token'] !== token) { res.writeHead(403); res.end('Chat submission rejected'); return; }
        if (now - view.lastSentAt < 500) { res.writeHead(429, { 'retry-after': '1' }); res.end('Please wait before sending another message'); return; }
        const body = await readBody(req, 16384);
        if (!body || typeof body !== 'object' || Array.isArray(body)) { res.writeHead(400); res.end('Invalid chat message'); return; }
        let memberID = '', memberName = '', proxyPrefix = null, proxySuffix = null;
        let messageBody = body.body;
        if (access.internal) {
          memberID = access.memberID;
          const member = view.members.find(item => item.id === memberID);
          memberName = member?.displayName || member?.name || memberID;
          const matched = chat.matchProxy(view.members, messageBody, memberID);
          if (matched) { messageBody = matched.body; proxyPrefix = matched.prefix; proxySuffix = matched.suffix; }
        } else if (body.member_id) {
          const member = view.members.find(item => item.id === String(body.member_id));
          if (!member) { res.writeHead(403); res.end('Invalid proxy member'); return; }
          const matched = chat.matchProxy(view.members, messageBody);
          if (matched) {
            memberID = matched.memberID; memberName = matched.memberName; messageBody = matched.body; proxyPrefix = matched.prefix; proxySuffix = matched.suffix;
          } else {
            const proxyIndex = body.proxy_index == null ? -1 : Number(body.proxy_index);
            if (!Number.isInteger(proxyIndex) || proxyIndex < -1 || (proxyIndex >= 0 && !member.proxyTags?.[proxyIndex]) || (proxyIndex === -1 && member.proxyTags?.length)) {
              res.writeHead(403); res.end('Invalid proxy tag'); return;
            }
            const tag = proxyIndex >= 0 ? member.proxyTags[proxyIndex] : null;
            memberID = member.id; memberName = member.displayName || member.name; proxyPrefix = tag?.prefix ?? null; proxySuffix = tag?.suffix ?? null;
          }
        } else {
          const matched = chat.matchProxy(view.members, messageBody);
          if (matched) { memberID = matched.memberID; memberName = matched.memberName; messageBody = matched.body; proxyPrefix = matched.prefix; proxySuffix = matched.suffix; }
        }
        const message = await chat.sendMessage(database, access, messageBody, { memberID, memberName, systemName: view.systemName, proxyPrefix, proxySuffix });
        view.lastSentAt = now;
        const payload = JSON.stringify(message);
        res.writeHead(201, { 'content-type': 'application/json; charset=utf-8', 'content-length': Buffer.byteLength(payload), 'cache-control': 'no-store', 'x-content-type-options': 'nosniff' });
        res.end(payload); return;
      }
      let route = findRoute(routes, req.method, url.pathname), loginSubmission = false;
      if (!route && req.method === 'POST') {
        route = findRoute(routes, 'GET', url.pathname, candidate => candidate.method === 'GET' && candidate.loginBlock);
        loginSubmission = Boolean(route);
      }
      if (!route) { res.writeHead(404); res.end('Not found'); return; }
      const subpath = route.path === '/' ? url.pathname : url.pathname.slice(route.path.length) || '/';
      const request = { method: req.method, path: url.pathname, endpoint: route.path, subpath, query: Object.fromEntries(url.searchParams), headers: req.headers, body: await readBody(req), ip: req.socket.remoteAddress, loginSubmission };
      await track(run(loginSubmission ? route.loginWorkspace : route.ws, loginSubmission ? route.loginBlock : route.block, request, res));
      if (!res.writableEnded) { res.writeHead(204); res.end(); }
    } catch (error) {
      reportError(error);
      if (!res.writableEnded) { res.writeHead(error.status || 500); res.end(error.status ? error.message : 'Workflow failed'); }
    }
  });
  server.requestTimeout = 65000;
  return {
    name: document.name,
    server,
    async start(port, host) {
      if (started) throw new Error('Application already started');
      await bootstrapAuthentication(applicationConfig, directory);
      if (port === undefined || host === undefined) {
        const config = loadAppConfig(directory);
        port ??= process.env.PORT === undefined ? config.port : Number(process.env.PORT);
        host ??= process.env.HOST || config.host;
      }
      if (applicationConfig['ssh-port'] !== null) readApplicationKey(applicationConfig, directory);
      await new Promise((resolve, reject) => { server.once('error', reject); server.listen(port, host, () => { server.off('error', reject); resolve(); }); });
      started = true;
      for (const ws of document.workspaces.filter(ws => ws.active)) for (const block of ws.blocks) {
        const trigger = definitions.get(block.type).trigger;
        if (trigger === 'startup') track(run(ws, block)).catch(reportError);
        if (trigger === 'stdin') {
          const listener = line => track(run(ws, block, null, null, { legacyValues: [line] })).catch(reportError);
          stdinInterface ||= readline.createInterface({ input: stdin, terminal: false, crlfDelay: Infinity });
          stdinListeners.push(listener);
          stdinInterface.on('line', listener);
        }
        if (block.type === 'interval') {
          let running = false;
          timers.push(setInterval(async () => {
            if (running) return;
            running = true;
            try { await track(run(ws, block)); } catch (error) { reportError(error); } finally { running = false; }
          }, block.options.seconds * 1000));
        }
        if (trigger === 'cron') {
          const schedule = parseCron(block.options.expression);
          let lastMinute = '';
          timers.push(setInterval(() => {
            const now = clock(), minute = `${now.getFullYear()}-${now.getMonth()}-${now.getDate()}-${now.getHours()}-${now.getMinutes()}`;
            if (matchesCron(schedule, now) && minute !== lastMinute) {
              lastMinute = minute;
              track(run(ws, block)).catch(reportError);
            }
          }, 1000));
        }
      }
      if (applicationConfig['ssh-port'] !== null) {
        const { createSSHConsoleServer } = require('./ssh-console');
        sshServer = createSSHConsoleServer({
          hostKeyFile: path.join(directory, 'data', 'ssh_host_rsa_key'),
          logger,
          greeting: `${document.name} application console`,
          authenticate: async ({ username, password, ip }) => {
            const result = await requestBroker(applicationConfig, directory, '/v1/ssh-auth', { purpose: 'ssh-auth', secret: { username, password, ip } });
            if (!result?.authorized || !result.username) throw new Error('Username or password was rejected');
            return result.username;
          },
          openShell: ({ stream, username }) => {
            const shell = readline.createInterface({ input: stream, output: stream, terminal: true, historySize: 100, removeHistoryDuplicates: true });
            let cleaned = false, processing = false;
            const prompt = () => `${readConsolePrompt(directory)} `;
            const writeLog = entry => {
              if (stream.destroyed) return;
              stream.write(`\r\n${String(entry.line ?? '').replace(/\r?\n/g, '\r\n')}\r\n`);
              if (!processing) { shell.setPrompt(prompt()); shell.prompt(true); }
            };
            const unsubscribe = typeof logger?.subscribe === 'function' ? logger.subscribe(writeLog, { replay: false }) : () => {};
            const cleanup = () => { if (cleaned) return; cleaned = true; unsubscribe(); shell.close(); };
            stream.once('close', cleanup); stream.once('end', cleanup);
            shell.on('line', async line => {
              processing = true; shell.pause();
              if (line.trim().toLowerCase() === 'exit') {
                stream.end('Session closed.\r\n');
                return;
              }
              if (line.trim() && stdinListeners.length) await Promise.allSettled([...stdinListeners].map(listener => listener(line)));
              processing = false; shell.resume(); shell.setPrompt(prompt()); shell.prompt();
            });
            shell.on('SIGINT', () => { stream.write('^C\r\n'); shell.setPrompt(prompt()); shell.prompt(); });
            stream.write(`${document.name} application console (${username})\r\n`);
            shell.setPrompt(prompt()); shell.prompt();
          }
        });
        await new Promise((resolve, reject) => {
          sshServer.once('error', reject);
          sshServer.listen(applicationConfig['ssh-port'], applicationConfig.host, () => { sshServer.off('error', reject); resolve(); });
        });
        logger?.info?.('SSH console listening on %s:%d', applicationConfig.host, applicationConfig['ssh-port']);
      }
      return server.address();
    },
    async stop() {
      controller.abort(); timers.forEach(clearInterval);
      if (sshServer) {
        sshServer.closeClients();
        await new Promise(resolve => sshServer.close(resolve));
        sshServer = null;
      }
      await new Promise(resolve => { server.close(resolve); server.closeAllConnections(); });
      await Promise.allSettled([...activeRuns]);
      stdinListeners.forEach(listener => stdinInterface?.off('line', listener));
      stdinInterface?.close();
      await Promise.allSettled([...authenticationStores.values()].map(authentication => authentication.close()));
      authenticationStores.clear();
      await Promise.resolve(localAuthenticationInitialization).catch(() => {});
      await Promise.resolve(localAuthenticationStore?.close());
      localAuthenticationStore = null;
      chatViews.clear();
      await Promise.allSettled([...databasePools.values()].map(pool => pool.end()));
      databasePools.clear();
    }
  };
}
if (require.main === module) {
  const config = loadAppConfig(__dirname);
  const { createLogger, installConsoleLogger } = require('./logger');
  const logger = createLogger({ level: config['log-level'], directory: path.join(__dirname, 'log') });
  installConsoleLogger(logger);
  const lifecycle = (...values) => typeof logger.notice === 'function'
    ? logger.notice(...values)
    : process.stdout.write(require('node:util').format(...values) + '\n');
  let app, stopping = false;
  const launch = async () => {
    app = createApp({ logger, onControl: mode => stop(`workflow ${mode}`, mode === 'restart') });
    const address = await app.start();
    lifecycle('%s listening on %s:%d', app.name, address.address, address.port);
  };
  const stop = async (reason, restart = false) => {
    if (stopping) return;
    stopping = true;
    lifecycle('Stopping %s (%s)', app.name, reason);
    try {
      await app.stop(); lifecycle('%s stopped', app.name);
      if (restart) {
        logger.startNewCycle?.();
        lifecycle('Restarting %s', app.name);
        stopping = false;
        await launch();
      }
    }
    catch (error) { logger.critical('Shutdown failed: %s', error?.stack || error); process.exitCode = 1; }
  };
  process.once('uncaughtException', error => { logger.critical('Uncaught exception: %s', error?.stack || error); process.exit(1); });
  process.once('unhandledRejection', error => { logger.critical('Unhandled rejection: %s', error?.stack || error); process.exit(1); });
  launch().catch(error => { logger.critical('Could not start application: %s', error?.stack || error); process.exitCode = 1; });
  for (const signal of ['SIGINT', 'SIGTERM']) process.once(signal, () => { stop(signal); });
}
module.exports = { createApp, loadDefinitions, render, readBody, findRoute, normalizeRoutePath, loadAppConfig, validateAppConfig, bootstrapAuthentication, parseFormBody, safeFormReturnPath, isSameOriginFormRequest, mysqlPoolOptions, consolePromptFromMode, readConsolePrompt };
