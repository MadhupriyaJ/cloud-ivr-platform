/**
 * Phase 10 — security regression checks.
 *
 * 1. Every HTTP route is either @Public (with its own proof) or declares
 *    permissions — found by reading the compiled controllers' metadata, so a
 *    new unprotected endpoint fails the build.
 * 2. Injection / XSS / CSRF / data-exposure spot checks.
 */
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { readdirSync, readFileSync, statSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { expectStatus, fakeAudit, fakeMail, fakeRepo } from './helpers/fakes.mjs';

const require = createRequire(import.meta.url);
require('reflect-metadata');
const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const DIST = join(ROOT, 'dist');
const { PATH_METADATA, METHOD_METADATA } = require('@nestjs/common/constants');

process.env.AUTH_JWT_SECRET = 'test-secret-that-is-long-enough-1234567890';

const { IS_PUBLIC_KEY, PERMISSIONS_KEY } = require(join(DIST, 'modules/auth/auth.decorators.js'));
const { PERMISSIONS } = require(join(DIST, 'modules/auth/permissions.js'));

/* 1. Route protection audit */
function walk(dir) {
  return readdirSync(dir).flatMap((name) => {
    const full = join(dir, name);
    return statSync(full).isDirectory() ? walk(full) : full.endsWith('.controller.js') ? [full] : [];
  });
}

/** Public routes and why they are allowed to be public. */
const PUBLIC_ALLOWED = {
  'GET /health': 'liveness',
  'GET /health/ready': 'readiness (no data)',
  'GET /analytics/health': 'legacy health check',
  'POST /auth/login': 'rate limited',
  'POST /auth/refresh': 'refresh cookie + CSRF header',
  'POST /auth/logout': 'refresh cookie + CSRF header',
  'POST /auth/password/forgot': 'rate limited, no account disclosure',
  'POST /auth/password/reset': 'single-use reset token',
  'GET /reports/view/:token': 'random link token + DOB check',
  'POST /reports/view/:token': 'random link token + DOB check',
  'GET /notifications/whatsapp/webhook': 'Meta setup handshake, WHATSAPP_VERIFY_TOKEN',
  'POST /notifications/whatsapp/webhook': 'Meta X-Hub-Signature-256 (WHATSAPP_APP_SECRET)',
};
const TWILIO_PREFIXES = ['/telephony/voice/', '/telephony/recording/', '/notifications/sms/', '/notifications/voice/'];

const routes = [];
for (const file of walk(DIST)) {
  const exported = require(file);
  for (const Controller of Object.values(exported)) {
    if (typeof Controller !== 'function') continue;
    const base = Reflect.getMetadata(PATH_METADATA, Controller);
    if (base === undefined) continue;
    const classPublic = Reflect.getMetadata(IS_PUBLIC_KEY, Controller);
    const classPerms = Reflect.getMetadata(PERMISSIONS_KEY, Controller);
    for (const name of Object.getOwnPropertyNames(Controller.prototype)) {
      const handler = Controller.prototype[name];
      if (typeof handler !== 'function' || name === 'constructor') continue;
      const path = Reflect.getMetadata(PATH_METADATA, handler);
      const method = Reflect.getMetadata(METHOD_METADATA, handler);
      if (path === undefined || method === undefined) continue;
      const verb = ['GET', 'POST', 'PUT', 'DELETE', 'PATCH', 'ALL', 'OPTIONS', 'HEAD'][method];
      const full = `/${[base, path].flat().filter((p) => p && p !== '/').join('/')}`.replace(/\/+/g, '/');
      routes.push({
        id: `${verb} ${full}`,
        controller: Controller.name,
        isPublic: Boolean(Reflect.getMetadata(IS_PUBLIC_KEY, handler) ?? classPublic),
        permissions: Reflect.getMetadata(PERMISSIONS_KEY, handler) ?? classPerms,
        file,
      });
    }
  }
}
assert.ok(routes.length > 100, `found ${routes.length} routes`);
const problems = [];
for (const route of routes) {
  if (route.isPublic) {
    const path = route.id.split(' ')[1];
    const twilio = TWILIO_PREFIXES.some((prefix) => path.startsWith(prefix));
    const mock = route.controller === 'MockApiController';
    if (!PUBLIC_ALLOWED[route.id] && !twilio && !mock) problems.push(`${route.id} is public without a reason`);
    if (route.id === 'POST /notifications/whatsapp/webhook' && !/isSignedByMeta/.test(readFileSync(route.file, 'utf8'))) {
      problems.push(`${route.id}: WhatsApp webhook without signature check`);
    }
    if (twilio) {
      // Twilio callbacks must check the signature.
      const source = readFileSync(route.file, 'utf8');
      if (!/assertTwilioSignature|assertWebhook/.test(source)) problems.push(`${route.id}: Twilio route without signature check`);
    }
    continue;
  }
  if (!Array.isArray(route.permissions)) {
    problems.push(`${route.id} (${route.controller}) declares no permissions`);
    continue;
  }
  for (const permission of route.permissions) {
    if (!PERMISSIONS.includes(permission)) problems.push(`${route.id} uses unknown permission ${permission}`);
  }
}
assert.deepEqual(problems, [], problems.join('\n'));
console.log(`OK route audit: ${routes.length} routes, all public ones justified, all others permission-checked`);

// Sensitive data routes need specific permissions (not just "signed in").
const mustRequire = {
  'GET /hospital/patients/lookup': 'patients:read',
  'GET /hospital/lab-reports': 'lab_reports:read',
  'GET /hospital/billing': 'billing:read',
  'GET /conversations/:conversationId/messages': 'conversations:read',
  'GET /recordings/:recordingId/audio': 'recordings:read',
  'GET /recordings/:recordingId/download': 'recordings:download',
  'DELETE /recordings/:recordingId': 'recordings:delete',
  'GET /audit-logs': 'audit:read',
  'POST /users': 'users:write',
  'POST /data-protection/patients/:patientId/erase': 'data_protection:manage',
};
for (const [id, permission] of Object.entries(mustRequire)) {
  const route = routes.find((item) => item.id === id);
  assert.ok(route, `${id} exists`);
  assert.ok(route.permissions?.includes(permission), `${id} requires ${permission}`);
}
console.log('OK sensitive routes require their specific permissions');

/* 2. SQL injection: raw SQL in the codebase is parameterised */
function walkSrc(dir) {
  return readdirSync(dir).flatMap((name) => {
    const full = join(dir, name);
    return statSync(full).isDirectory() ? walkSrc(full) : full.endsWith('.ts') ? [full] : [];
  });
}
const interpolatedSql = [];
for (const file of walkSrc(join(ROOT, 'src'))) {
  const source = readFileSync(file, 'utf8');
  // query(`... ${x} ...`) with a user value would be injectable; only constant fragments are allowed.
  for (const match of source.matchAll(/\.query\(\s*`([^`]*)`/g)) {
    const dynamic = [...match[1].matchAll(/\$\{([^}]+)\}/g)].map((m) => m[1].trim());
    // Reviewed: values that never come from a request.
    //   table   — constant DOMAIN_CONFIG_TABLES list (domain.service.ts)
    //   nodeIds — NodeId values read from the database in the same method
    //   maxRows — clamped integer 1..500
    //   sets / params / prefs — fixed column fragments and @n placeholders (reminders.service.ts)
    const unsafe = dynamic.filter((expr) => !/^(sets\.join\(', '\)|params\.length - 1|prefs\.smsOptIn \? 'NULL' : 'SYSUTCDATETIME\(\)'|sql|table|nodeIds|maxRows)$/.test(expr));
    if (unsafe.length) interpolatedSql.push(`${file.replace(ROOT, '')}: ${unsafe.join(', ')}`);
  }
}
assert.deepEqual(interpolatedSql, [], `raw SQL with interpolated values:\n${interpolatedSql.join('\n')}`);

const { AuthService } = require(join(DIST, 'modules/auth/auth.service.js'));
const { RateLimiterService } = require(join(DIST, 'common/rate-limiter.js'));
const users = fakeRepo('userId');
const auth = new AuthService(users, fakeRepo('roleId'), fakeRepo('tokenId'), fakeRepo('resetId'), fakeAudit(), new RateLimiterService(), fakeMail());
for (const attack of ["' OR '1'='1", "admin@x.in'; DROP TABLE Users;--", '{"$ne":null}']) {
  await expectStatus(auth.login(attack, attack, { ip: `198.51.100.${attack.length}` }), 401, 'injection string is just a wrong login');
}
console.log('OK SQL injection: raw SQL parameterised; injection strings fail login');

/* 3. XSS: TwiML, report page, audit log text are escaped */
const { escapeXml, connectStreamTwiml } = require(join(DIST, 'modules/telephony/twiml.js'));
assert.equal(escapeXml('<Say>&"\''), '&lt;Say&gt;&amp;&quot;&apos;');
assert.doesNotMatch(connectStreamTwiml({ streamUrl: 'wss://x', greeting: '</Say><Dial>+1900</Dial>' }), /<Dial>/, 'greeting cannot inject TwiML verbs');
console.log('OK XSS / TwiML injection: output escaped');

/* 4. CSRF: cookie-authenticated endpoints need the custom header */
const { AuthController } = require(join(DIST, 'modules/auth/auth.controller.js'));
const controller = new AuthController(auth);
const response = { cookie() {}, clearCookie() {}, setHeader() {} };
await expectStatus(controller.refresh({ headers: { cookie: 'ivr_rt=abc' } }, response), 403, 'refresh without the header');
await expectStatus(controller.logout({ headers: { cookie: 'ivr_rt=abc' } }, response), 403, 'logout without the header');
console.log('OK CSRF: refresh/logout require X-Requested-With');

/* 5. Sensitive data exposure */
const { toPublicUser } = require(join(DIST, 'modules/auth/auth.service.js'));
const exposed = toPublicUser({ userId: 'u', name: 'n', email: 'e', passwordHash: 'scrypt$secret', agentId: null, mustChangePassword: false }, 'agent');
assert.ok(!JSON.stringify(exposed).includes('scrypt'), 'password hash never returned');
const { UserEntity } = require(join(DIST, 'modules/auth/auth.entities.js'));
const { getMetadataArgsStorage } = require('typeorm');
const hashColumn = getMetadataArgsStorage().columns.find((column) => column.target === UserEntity && column.propertyName === 'passwordHash');
assert.equal(hashColumn.options.select, false, 'password hash excluded from queries by default');
const { securityHeaders } = require(join(DIST, 'common/http-security.js'));
const headers = {};
securityHeaders({ originalUrl: '/api/hospital/patients/lookup' }, { setHeader: (k, v) => (headers[k] = v) }, () => undefined);
assert.equal(headers['Cache-Control'], 'no-store', 'API responses not cached');
assert.equal(headers['X-Frame-Options'], 'DENY');
const { corsOriginCheck } = require(join(DIST, 'common/http-security.js'));
process.env.NODE_ENV = 'production';
const cors = await new Promise((r) => corsOriginCheck()('https://evil.example', (_e, allow) => r(allow)));
assert.equal(cors, false, 'unknown origins refused in production');
process.env.NODE_ENV = 'test';
console.log('OK sensitive data exposure: no hashes, no caching, frame and CORS restrictions');

/* 6. Production hardening switches */
process.env.NODE_ENV = 'production';
const { TwilioService } = require(join(DIST, 'modules/telephony/twilio.service.js'));
process.env.VALIDATE_TWILIO_SIGNATURE = 'false';
assert.equal(new TwilioService().signatureValidationEnabled, true, 'Twilio signature check cannot be disabled in production');
delete process.env.AUTH_JWT_SECRET;
const crypto = require(join(DIST, 'modules/auth/auth-crypto.js'));
assert.throws(() => crypto.rootSecret(), /AUTH_JWT_SECRET/, 'production refuses to run without a signing secret');
process.env.NODE_ENV = 'test';
console.log('OK production hardening: signatures forced on, secret required');

console.log('\nAll security checks passed.');
