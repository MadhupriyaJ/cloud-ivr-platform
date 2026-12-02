/**
 * One platform, many domains: a hospital's staff see only hospital things, a
 * bank's staff only banking things, the super admin everything; each call
 * gets the voice tools of its domain's industry.
 */
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { fakeAudit, fakeMail, fakeRepo } from './helpers/fakes.mjs';

const require = createRequire(import.meta.url);
require('reflect-metadata');
const DIST = resolve(dirname(fileURLToPath(import.meta.url)), '..', 'dist');
const load = (path) => require(`${DIST}/${path}`);

process.env.AUTH_JWT_SECRET = 'test-secret-that-is-long-enough-1234567890';
const perms = load('modules/auth/permissions.js');
const { scopedDomainId, inScope, assertInScope, NO_DOMAIN, DomainParamGuard } = load('modules/auth/domain-scope.js');
const { runWithContext, setContextUser } = load('common/request-context.js');
const { AuthService } = load('modules/auth/auth.service.js');
const { UsersService } = load('modules/auth/users.service.js');
const { RateLimiterService } = load('common/rate-limiter.js');
const { DomainToolkitRegistry } = load('modules/toolkits/domain-toolkit.registry.js');
const { servesDomain } = load('modules/agents/agents.service.js');

/* 1. Permissions follow the domain's industry */
const hospitalAdmin = perms.permissionsFor('hospital_admin', 'healthcare');
const bankAdmin = perms.permissionsFor('bank_admin', 'banking');
assert.ok(hospitalAdmin.includes('patients:read') && hospitalAdmin.includes('appointments:write'));
assert.ok(!hospitalAdmin.some((p) => p.startsWith('bank_')), 'hospital admin: no banking permissions');
assert.ok(bankAdmin.includes('bank_customers:read') && bankAdmin.includes('bank_cards:manage'));
assert.ok(!bankAdmin.includes('patients:read') && !bankAdmin.includes('notifications:read'), 'bank admin: no hospital permissions');
for (const p of perms.PLATFORM_PERMISSIONS) {
  assert.ok(!hospitalAdmin.includes(p) && !bankAdmin.includes(p), `${p} is the super admin's alone`);
}
assert.ok(perms.permissionsFor('super_admin', null).includes('domains:manage'));
assert.ok(perms.permissionsFor('super_admin', null).includes('patients:read') && perms.permissionsFor('super_admin', null).includes('bank_customers:read'), 'super admin sees every industry');
// Shared roles get the industry part of their own domain only.
assert.ok(perms.permissionsFor('agent', 'banking').includes('bank_customers:read'));
assert.ok(!perms.permissionsFor('agent', 'banking').includes('patients:read'));
assert.ok(perms.permissionsFor('agent', 'healthcare').includes('patients:read'));
assert.ok(!perms.permissionsFor('agent', null).includes('patients:read'), 'no domain: no industry permissions');
assert.ok(perms.permissionsFor('agent', null).includes('escalations:read'));
// Roles belong to an industry.
assert.equal(perms.roleFitsDomain('receptionist', 'healthcare'), true);
assert.equal(perms.roleFitsDomain('receptionist', 'banking'), false);
assert.equal(perms.roleFitsDomain('bank_officer', 'banking'), true);
assert.equal(perms.roleFitsDomain('bank_officer', 'healthcare'), false);
assert.equal(perms.roleFitsDomain('agent', 'banking'), true);
assert.equal(perms.roleFitsDomain('super_admin', null), true);
assert.equal(perms.roleFitsDomain('super_admin', 'healthcare'), false, 'a super admin has no domain');
assert.equal(perms.roleFitsDomain('agent', null), false, 'everyone else needs a domain');
assert.equal(perms.industryOf('Hospital'), 'healthcare');
assert.equal(perms.industryOf('bank'), 'banking');
assert.equal(perms.canManageRole('bank_admin', 'bank_officer'), true);
assert.equal(perms.canManageRole('bank_admin', 'super_admin'), false);
console.log('OK permissions per industry: hospital, banking, platform-only, shared roles');

/* 2. Request scope: own domain only, fail closed */
const H = '11111111-1111-1111-1111-111111111111';
const B = '22222222-2222-2222-2222-222222222222';
const as = (role, domainId, fn) =>
  runWithContext({ correlationId: 'test-correlation' }, () => {
    setContextUser('u1', role, domainId);
    return fn();
  });
assert.equal(scopedDomainId(), null, 'no staff request (calls, jobs): unscoped');
assert.equal(as('super_admin', null, scopedDomainId), null);
assert.equal(as('hospital_admin', H, scopedDomainId), H);
assert.equal(as('agent', null, scopedDomainId), NO_DOMAIN, 'misconfigured account sees nothing');
assert.equal(as('hospital_admin', H, () => inScope(H.toUpperCase())), true);
assert.equal(as('hospital_admin', H, () => inScope(B)), false);
assert.equal(as('hospital_admin', H, () => inScope(null)), false);
assert.equal(as('super_admin', null, () => inScope(B)), true);
assert.throws(() => as('bank_admin', B, () => assertInScope(H, 'Conversation')), /Conversation not found/);
const guardContext = (domainId) => ({ switchToHttp: () => ({ getRequest: () => ({ params: { domainId } }) }) });
assert.throws(() => as('bank_admin', B, () => new DomainParamGuard().canActivate(guardContext(H))), /Domain not found/);
assert.equal(as('bank_admin', B, () => new DomainParamGuard().canActivate(guardContext(B))), true);
console.log('OK request scope: own domain only, 404 for others, fail closed');

/* 3. Sign-in: the principal carries the domain and its industry */
const users = fakeRepo('userId');
const roles = fakeRepo('roleId');
const domains = fakeRepo('domainId');
const audit = fakeAudit();
const auth = new AuthService(users, roles, fakeRepo('tokenId'), fakeRepo('resetId'), audit, new RateLimiterService(), fakeMail(), domains);
const hospital = await domains.save({ domainId: H, domainCode: 'hospital', displayName: 'Hospital IVR', organizationName: 'City Hospital', industryType: 'healthcare' });
const bank = await domains.save({ domainId: B, domainCode: 'banking', displayName: 'Banking IVR', organizationName: 'Demo Bank', industryType: 'banking' });
for (const code of perms.ROLE_CODES) await roles.save({ roleName: code, roleCode: code });
const roleId = (code) => roles.all().find((role) => role.roleCode === code).roleId;
const PASSWORD = 'Ward-Seven-Desk-99';
const { hashPassword } = load('modules/auth/auth-crypto.js');
const hash = await hashPassword(PASSWORD);
const addUser = (email, role, domainId) =>
  users.save({ name: email.split('@')[0], email, passwordHash: hash, roleId: roleId(role), isActive: true, failedLoginCount: 0, lockedUntil: null, lastLoginAt: null, mustChangePassword: false, agentId: null, domainId, createdAt: new Date(), updatedAt: new Date() });
await addUser('root@platform.test', 'super_admin', null);
await addUser('admin@hospital.test', 'hospital_admin', H);
await addUser('admin@bank.test', 'bank_admin', B);
await addUser('nurse@hospital.test', 'receptionist', H);

const bankLogin = await auth.login('admin@bank.test', PASSWORD, {});
assert.equal(bankLogin.user.domain.domainCode, 'banking');
assert.ok(bankLogin.user.permissions.includes('bank_cards:manage'));
assert.ok(!bankLogin.user.permissions.includes('patients:read'));
const bankPrincipal = (await auth.authenticate(bankLogin.accessToken)).principal;
assert.equal(bankPrincipal.domainId, B);
assert.equal(bankPrincipal.industry, 'banking');
const rootPrincipal = (await auth.authenticate((await auth.login('root@platform.test', PASSWORD, {})).accessToken)).principal;
assert.equal(rootPrincipal.domainId, null);
assert.ok(rootPrincipal.permissions.includes('domains:manage'));
const hospitalPrincipal = (await auth.authenticate((await auth.login('admin@hospital.test', PASSWORD, {})).accessToken)).principal;
assert.ok(hospitalPrincipal.permissions.includes('patients:read'));
assert.ok(!hospitalPrincipal.permissions.includes('bank_customers:read'));
console.log('OK sign-in: principal carries domain and industry permissions');

/* 4. User administration stays inside the domain */
const admin = new UsersService(users, roles, auth, audit);
const appUrl = 'https://ivr.example';
const bankList = await admin.list(bankPrincipal);
assert.deepEqual(bankList.map((user) => user.email), ['admin@bank.test'], 'bank admin lists only bank staff');
assert.equal((await admin.list(rootPrincipal)).length, 4, 'super admin lists everyone');

const officer = await admin.create(bankPrincipal, { name: 'Bank Officer', email: 'officer@bank.test', role: 'bank_officer' }, appUrl);
assert.equal(officer.user.domain.domainId, B, 'new users join the admin\'s own domain');
await assert.rejects(admin.create(bankPrincipal, { name: 'Nurse', email: 'n2@bank.test', role: 'receptionist' }, appUrl), /not a role in/);
await assert.rejects(admin.create(bankPrincipal, { name: 'Sneaky', email: 's@bank.test', role: 'agent', domainId: H }, appUrl), /own domain/);
await assert.rejects(admin.create(bankPrincipal, { name: 'Root', email: 'r2@bank.test', role: 'super_admin' }, appUrl), /cannot create/);
const nurse = users.all().find((user) => user.email === 'nurse@hospital.test');
await assert.rejects(admin.update(bankPrincipal, nurse.userId, { isActive: false }), /User not found/, 'another domain\'s user does not exist for them');
await assert.rejects(admin.resetLink(bankPrincipal, nurse.userId, appUrl), /User not found/);
await assert.rejects(admin.update(bankPrincipal, officer.user.id, { role: 'doctor' }), /not a role in/);
await assert.rejects(admin.update(bankPrincipal, officer.user.id, { domainId: H }), /Only a super admin/);

await assert.rejects(admin.create(rootPrincipal, { name: 'No Domain', email: 'nd@x.test', role: 'agent' }, appUrl), /Choose the domain/);
const moved = await admin.update(rootPrincipal, nurse.userId, { role: 'agent', domainId: B });
assert.equal(moved.domain.domainId, B, 'super admin moves users between domains');
assert.ok(moved.permissions.includes('bank_customers:read') && !moved.permissions.includes('patients:read'));
await assert.rejects(admin.update(rootPrincipal, nurse.userId, { role: 'receptionist' }), /not a role in/, 'role must fit the (new) domain');
void hospital;
void bank;
console.log('OK user administration: own domain only, roles of its industry, super admin across domains');

/* 5. Each call gets its industry's tools; agents take their own domain's callers */
const hospitalTools = { industry: 'healthcare', appliesTo: (d) => perms.industryOf(d.industryType) === 'healthcare' };
const bankingTools = { industry: 'banking', appliesTo: (d) => perms.industryOf(d.industryType) === 'banking' };
const registry = new DomainToolkitRegistry(hospitalTools, bankingTools);
assert.equal(registry.forDomain({ domainCode: 'hospital', industryType: 'healthcare' }), hospitalTools);
assert.equal(registry.forDomain({ domainCode: 'banking', industryType: 'Banking' }), bankingTools);
assert.equal(registry.forDomain({ domainCode: 'retail', industryType: 'retail' }), null, 'no toolkit: talk and escalate only');
assert.deepEqual(registry.industries, ['healthcare', 'banking']);
assert.equal(servesDomain({ domainId: H }, H.toUpperCase()), true);
assert.equal(servesDomain({ domainId: H }, B), false, 'a hospital agent never gets a bank caller');
assert.equal(servesDomain({ domainId: null }, B), true, 'shared pool takes any domain');
console.log('OK calls get their industry\'s toolkit; agents only take their own domain\'s callers');

console.log('\nAll domain RBAC checks passed.');
