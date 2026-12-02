/**
 * Phase 1 — staff authentication and RBAC.
 * Runs AuthService / AuthGuard against in-memory repositories.
 */
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { randomUUID } from 'node:crypto';
import { expectStatus, fakeAudit, fakeMail, fakeRepo, load } from './helpers/fakes.mjs';

const require = createRequire(import.meta.url);
require('reflect-metadata');
const { Reflector } = require('@nestjs/core');

process.env.AUTH_JWT_SECRET = 'test-secret-that-is-long-enough-1234567890';
process.env.NODE_ENV = 'test';

const crypto = await load('modules/auth/auth-crypto.js');
const perms = await load('modules/auth/permissions.js');
const { AuthService } = await load('modules/auth/auth.service.js');
const { AuthGuard, bearerToken } = await load('modules/auth/auth.guard.js');
const { IS_PUBLIC_KEY, PERMISSIONS_KEY } = await load('modules/auth/auth.decorators.js');
const { RateLimiterService } = await load('common/rate-limiter.js');
const { readCookie } = await load('modules/auth/auth.controller.js');
const { issueStreamToken, verifyStreamToken } = await load('modules/telephony/stream-token.js');
const { isDirectLoopback } = await load('modules/ivr-engine/mock-access.guard.js');

/* 1. Password hashing and policy */
const hash = await crypto.hashPassword('Correct-Horse-42!');
assert.match(hash, /^scrypt\$32768\$8\$3\$/);
assert.equal(await crypto.verifyPassword('Correct-Horse-42!', hash), true);
assert.equal(await crypto.verifyPassword('wrong-password', hash), false);
assert.equal(await crypto.verifyPassword('x', 'plaintext'), false, 'non-scrypt value never verifies');
assert.equal(await crypto.verifyPassword('x', 'scrypt$9999999$8$3$aa$bb'), false, 'absurd parameters refused');
assert.ok(crypto.passwordProblems('short').length > 0);
assert.ok(crypto.passwordProblems('alllowercaseletters').length > 0, 'needs three classes');
assert.ok(crypto.passwordProblems('Priya.Admin-2026x', 'priya.admin@h.in').length > 0, 'no email name');
assert.deepEqual(crypto.passwordProblems('Correct-Horse-42!', 'nurse@h.in'), []);
console.log('OK password hashing and policy');

/* 2. Access tokens */
const signed = crypto.signAccessToken({ userId: 'u1', role: 'agent', sessionId: 's1' });
const verified = crypto.verifyAccessToken(signed.token);
assert.equal(verified.ok, true);
assert.equal(verified.claims.sub, 'u1');
assert.equal(crypto.verifyAccessToken(signed.token, Date.now() + 16 * 60_000).reason, 'expired', 'expired token rejected');
const [h, b] = signed.token.split('.');
assert.equal(crypto.verifyAccessToken(`${h}.${b}.AAAA`).reason, 'bad_signature');
const forgedBody = Buffer.from(JSON.stringify({ ...verified.claims, role: 'super_admin' })).toString('base64url');
assert.equal(crypto.verifyAccessToken(`${h}.${forgedBody}.${signed.token.split('.')[2]}`).reason, 'bad_signature', 'role tampering detected');
const noneHeader = Buffer.from(JSON.stringify({ alg: 'none', typ: 'JWT' })).toString('base64url');
assert.equal(crypto.verifyAccessToken(`${noneHeader}.${b}.`).ok, false, 'alg none rejected');
assert.equal(bearerToken('Bearer abc.def.ghi'), 'abc.def.ghi');
assert.equal(bearerToken('Basic xyz'), undefined);
console.log('OK access token sign / verify / expiry / tamper');

/* 3. Permission matrix */
assert.equal(perms.roleHasPermissions('super_admin', ['system:manage']), true);
assert.equal(perms.roleHasPermissions('hospital_admin', ['system:manage']), false);
assert.equal(perms.roleHasPermissions('agent', ['escalations:write']), true);
assert.equal(perms.roleHasPermissions('agent', ['users:write']), false, 'agent cannot manage users');
assert.equal(perms.roleHasPermissions('receptionist', ['recordings:read']), false);
assert.equal(perms.roleHasPermissions('doctor', ['patients:read']), false);
assert.equal(perms.roleHasPermissions('nobody', []), false, 'unknown role holds nothing');
assert.equal(perms.canManageRole('hospital_admin', 'super_admin'), false);
assert.equal(perms.canManageRole('hospital_admin', 'agent'), true);
assert.equal(perms.canManageRole('supervisor', 'agent'), false);
for (const role of perms.ROLE_CODES) {
  for (const permission of perms.ROLE_PERMISSIONS[role]) assert.ok(perms.PERMISSIONS.includes(permission), `${role}:${permission}`);
}
console.log('OK role permission matrix');

/* 4. AuthService against fakes */
function setup() {
  const users = fakeRepo('userId');
  const roles = fakeRepo('roleId');
  const refreshTokens = fakeRepo('tokenId');
  const resetTokens = fakeRepo('resetId');
  const audit = fakeAudit();
  const mail = fakeMail();
  const domains = fakeRepo('domainId');
  const service = new AuthService(users, roles, refreshTokens, resetTokens, audit, new RateLimiterService(), mail, domains);
  return { users, roles, refreshTokens, resetTokens, audit, mail, domains, service };
}

async function addUser(ctx, { email, password, role, isActive = true, agentId = null, domainId = null }) {
  let roleRow = ctx.roles.all().find((r) => r.roleCode === role);
  if (!roleRow) roleRow = await ctx.roles.save({ roleName: role, roleCode: role });
  return ctx.users.save({
    name: email.split('@')[0],
    email,
    passwordHash: await crypto.hashPassword(password),
    roleId: roleRow.roleId,
    isActive,
    failedLoginCount: 0,
    lockedUntil: null,
    lastLoginAt: null,
    mustChangePassword: false,
    agentId,
    domainId,
    createdAt: new Date(),
    updatedAt: new Date(),
  });
}

const PASSWORD = 'Ward-Seven-Desk-99';
const ctx = setup();
// Staff belong to a domain; the agent works for the hospital.
const hospitalDomain = await ctx.domains.save({ domainCode: 'hospital', displayName: 'Hospital IVR', organizationName: 'City Hospital', industryType: 'healthcare' });
const agentUser = await addUser(ctx, { email: 'agent@hospital.test', password: PASSWORD, role: 'agent', agentId: randomUUID(), domainId: hospitalDomain.domainId });
await addUser(ctx, { email: 'admin@hospital.test', password: PASSWORD, role: 'super_admin' });

// valid login
const session = await ctx.service.login('Agent@Hospital.test ', PASSWORD, { ip: '10.0.0.1' });
assert.ok(session.accessToken && session.refreshToken);
assert.equal(session.user.role, 'agent');
assert.ok(session.user.permissions.includes('escalations:write'));
assert.equal(ctx.refreshTokens.all()[0].tokenHash, crypto.sha256Hex(session.refreshToken), 'only the hash is stored');
assert.ok(!JSON.stringify(ctx.refreshTokens.all()).includes(session.refreshToken), 'raw refresh token never stored');
const authed = await ctx.service.authenticate(session.accessToken);
assert.equal(authed.principal.email, 'agent@hospital.test');
assert.ok(ctx.audit.events.some((e) => e.action === 'auth.login' && e.outcome === undefined));
console.log('OK valid login');

// invalid login: wrong password, unknown user — same message
const wrong = await expectStatus(ctx.service.login('agent@hospital.test', 'nope', { ip: '10.0.0.2' }), 401, 'wrong password');
const unknown = await expectStatus(ctx.service.login('ghost@hospital.test', 'nope', { ip: '10.0.0.2' }), 401, 'unknown user');
assert.equal(wrong.message, unknown.message, 'no account enumeration through messages');
assert.ok(ctx.audit.events.some((e) => e.action === 'auth.login' && e.outcome === 'failure'));
console.log('OK invalid login');

// lockout after 5 failures, even with the right password afterwards
const lockCtx = setup();
await addUser(lockCtx, { email: 'nurse@hospital.test', password: PASSWORD, role: 'receptionist' });
for (let i = 0; i < 5; i += 1) {
  await expectStatus(lockCtx.service.login('nurse@hospital.test', 'bad-password', { ip: `10.1.0.${i}` }), 401);
}
const locked = await expectStatus(lockCtx.service.login('nurse@hospital.test', PASSWORD, { ip: '10.1.0.9' }), 401, 'locked');
assert.match(locked.message, /locked/i);
assert.ok(lockCtx.audit.events.some((e) => e.action === 'auth.account_locked'));
console.log('OK account lockout');

// rate limiting by IP
const rateCtx = setup();
let limited = null;
for (let i = 0; i < 25 && !limited; i += 1) {
  try {
    await rateCtx.service.login(`user${i}@hospital.test`, 'x', { ip: '203.0.113.7' });
  } catch (error) {
    if (error.getStatus() === 429) limited = error;
  }
}
assert.ok(limited, 'login attempts from one IP are rate limited');
console.log('OK login rate limiting');

// inactive user cannot log in
const inactiveCtx = setup();
await addUser(inactiveCtx, { email: 'left@hospital.test', password: PASSWORD, role: 'agent', isActive: false });
await expectStatus(inactiveCtx.service.login('left@hospital.test', PASSWORD, {}), 401, 'inactive');
console.log('OK inactive account refused');

// refresh rotation
const rotated = await ctx.service.refresh(session.refreshToken, {});
assert.notEqual(rotated.refreshToken, session.refreshToken);
const oldRow = ctx.refreshTokens.all().find((t) => t.tokenHash === crypto.sha256Hex(session.refreshToken));
assert.equal(oldRow.revokedReason, 'rotated');

// reuse of a rotated token (outside the race grace window) revokes the whole family
oldRow.revokedAt = new Date(Date.now() - 60_000);
await expectStatus(ctx.service.refresh(session.refreshToken, {}), 401, 'reused refresh token');
await expectStatus(ctx.service.refresh(rotated.refreshToken, {}), 401, 'family revoked after reuse');
assert.ok(ctx.audit.events.some((e) => e.action === 'auth.refresh_token_reuse'));
assert.equal((await ctx.service.authenticate(rotated.accessToken)).principal, null, 'access ends with the family');
console.log('OK refresh rotation and reuse detection');

// expired refresh token
const s2 = await ctx.service.login('agent@hospital.test', PASSWORD, { ip: '10.0.0.3' });
ctx.refreshTokens.all().find((t) => t.tokenHash === crypto.sha256Hex(s2.refreshToken)).expiresAt = new Date(Date.now() - 1000);
await expectStatus(ctx.service.refresh(s2.refreshToken, {}), 401, 'expired refresh token');

// logout revokes the session and its access tokens
const s3 = await ctx.service.login('agent@hospital.test', PASSWORD, { ip: '10.0.0.4' });
const p3 = (await ctx.service.authenticate(s3.accessToken)).principal;
await ctx.service.logout(s3.refreshToken, p3);
assert.equal((await ctx.service.authenticate(s3.accessToken)).principal, null);
await expectStatus(ctx.service.refresh(s3.refreshToken, {}), 401, 'refresh after logout');
console.log('OK logout and revoked refresh token');

// expired access token is rejected
assert.equal((await ctx.service.authenticate(crypto.signAccessToken({ userId: agentUser.userId, role: 'agent', sessionId: 'x' }, Date.now() - 3_600_000).token)).reason, 'expired');
console.log('OK expired access token');

// password reset: single use, ends sessions
const s4 = await ctx.service.login('agent@hospital.test', PASSWORD, { ip: '10.0.0.5' });
await ctx.service.requestPasswordReset('agent@hospital.test', 'https://admin.test', { ip: '10.0.0.5' });
const link = ctx.mail.sent.at(-1).text.match(/token=([^\s]+)/)[1];
await ctx.service.requestPasswordReset('ghost@hospital.test', 'https://admin.test', { ip: '10.0.0.6' });
assert.equal(ctx.mail.sent.length, 1, 'no email for unknown accounts, same response');
await expectStatus(ctx.service.resetPassword(decodeURIComponent(link), 'weak'), 400, 'policy applies on reset');
await ctx.service.resetPassword(decodeURIComponent(link), 'New-Strong-Pass-77');
await expectStatus(ctx.service.resetPassword(decodeURIComponent(link), 'Another-Strong-88'), 401, 'reset link is single use');
assert.equal((await ctx.service.authenticate(s4.accessToken)).principal, null, 'reset ends existing sessions');
await expectStatus(ctx.service.login('agent@hospital.test', PASSWORD, { ip: '10.0.0.7' }), 401, 'old password no longer works');
const s5 = await ctx.service.login('agent@hospital.test', 'New-Strong-Pass-77', { ip: '10.0.0.7' });
console.log('OK password reset flow');

// websocket tickets: single use, purpose-bound, permission-checked
const p5 = (await ctx.service.authenticate(s5.accessToken)).principal;
const { ticket } = ctx.service.issueWsTicket(p5, 'agent_desk');
assert.ok(await ctx.service.consumeWsTicket(ticket, 'agent_desk', ['escalations:read']));
assert.equal(await ctx.service.consumeWsTicket(ticket, 'agent_desk', ['escalations:read']), null, 'ticket is single use');
const t2 = ctx.service.issueWsTicket(p5, 'agent_desk').ticket;
assert.equal(await ctx.service.consumeWsTicket(t2, 'ivr_test', ['ivr_test:use']), null, 'ticket bound to purpose');
const t3 = ctx.service.issueWsTicket(p5, 'ivr_test').ticket;
assert.equal(await ctx.service.consumeWsTicket(t3, 'ivr_test', ['ivr_test:use']), null, 'agent lacks ivr_test:use');
assert.equal(await ctx.service.consumeWsTicket(`${t2.split('.')[0]}.1.forged`, 'agent_desk', []), null);
console.log('OK websocket tickets');

/* 5. AuthGuard: unauthenticated, cross-role denial, public routes */
const reflector = new Reflector();
const guard = new AuthGuard(reflector, ctx.service, ctx.audit);
function contextFor(handlerMeta, classMeta, headers = {}) {
  class Controller {}
  const handler = function handler() {};
  for (const [key, value] of Object.entries(classMeta)) Reflect.defineMetadata(key, value, Controller);
  for (const [key, value] of Object.entries(handlerMeta)) Reflect.defineMetadata(key, value, handler);
  const request = { method: 'GET', path: '/api/x', headers };
  return {
    request,
    context: {
      getType: () => 'http',
      getHandler: () => handler,
      getClass: () => Controller,
      switchToHttp: () => ({ getRequest: () => request }),
    },
  };
}

assert.equal(await guard.canActivate(contextFor({ [IS_PUBLIC_KEY]: true }, {}).context), true, 'public route');
await expectStatus(guard.canActivate(contextFor({}, { [PERMISSIONS_KEY]: ['patients:read'] }).context), 401, 'no token');
await expectStatus(
  guard.canActivate(contextFor({}, { [PERMISSIONS_KEY]: ['patients:read'] }, { authorization: 'Bearer junk' }).context),
  401,
  'garbage token',
);
const agentAuth = { authorization: `Bearer ${s5.accessToken}` };
const allowed = contextFor({}, { [PERMISSIONS_KEY]: ['patients:read'] }, agentAuth);
assert.equal(await guard.canActivate(allowed.context), true, 'agent may read patients');
assert.equal(allowed.request.user.role, 'agent');
await expectStatus(guard.canActivate(contextFor({ [PERMISSIONS_KEY]: ['users:write'] }, { [PERMISSIONS_KEY]: ['users:read'] }, agentAuth).context), 403, 'agent cannot manage users');
await expectStatus(guard.canActivate(contextFor({}, {}, agentAuth).context), 403, 'undeclared route closed to non-super-admins');
const adminSession = await ctx.service.login('admin@hospital.test', PASSWORD, { ip: '10.0.0.8' });
assert.equal(await guard.canActivate(contextFor({}, {}, { authorization: `Bearer ${adminSession.accessToken}` }).context), true);
assert.equal(await guard.canActivate(contextFor({ [PERMISSIONS_KEY]: [] }, {}, agentAuth).context), true, 'any signed-in role');
assert.ok(ctx.audit.events.some((e) => e.action === 'api.forbidden' && e.outcome === 'denied'));
assert.ok(ctx.audit.events.some((e) => e.action === 'api.unauthenticated'));
console.log('OK AuthGuard: unauthenticated, cross-role denial, public routes');

/* 6. Helpers: cookies, Twilio stream token, loopback check */
assert.equal(readCookie({ headers: { cookie: 'a=1; ivr_rt=abc%2Fdef; b=2' } }, 'ivr_rt'), 'abc/def');
assert.equal(readCookie({ headers: {} }, 'ivr_rt'), undefined);
const streamToken = issueStreamToken('CA123');
assert.equal(verifyStreamToken('CA123', streamToken), true);
assert.equal(verifyStreamToken('CA999', streamToken), false, 'token bound to the CallSid');
assert.equal(verifyStreamToken('CA123', undefined), false);
assert.equal(isDirectLoopback({ headers: {}, socket: { remoteAddress: '127.0.0.1' } }), true);
assert.equal(isDirectLoopback({ headers: { 'x-forwarded-for': '1.2.3.4' }, socket: { remoteAddress: '127.0.0.1' } }), false);
assert.equal(isDirectLoopback({ headers: {}, socket: { remoteAddress: '10.0.0.5' } }), false);
console.log('OK cookie parsing, media stream token, mock loopback check');

console.log('\nAll authentication and RBAC checks passed.');
