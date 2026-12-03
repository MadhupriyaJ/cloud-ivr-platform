/**
 * Banking IVR: the toolkit enforces verification, lockout, masking and the
 * read-back gate itself; the mock CBS and the production HTTP adapter honour
 * the same contract (docs/CBS_INTEGRATION.md).
 */
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { fakeAudit } from './helpers/fakes.mjs';

const require = createRequire(import.meta.url);
require('reflect-metadata');
const DIST = resolve(dirname(fileURLToPath(import.meta.url)), '..', 'dist');
const load = (path) => require(`${DIST}/${path}`);

process.env.AUTH_JWT_SECRET = 'test-secret-that-is-long-enough-1234567890';
const { BankingToolsService } = load('modules/banking/banking-tools.service.js');
const { MockCbsAdapter } = load('modules/banking/cbs/mock-cbs.adapter.js');
const { HttpCbsAdapter, httpCbsConfigFromEnv } = load('modules/banking/cbs/http-cbs.adapter.js');
const { CbsError } = load('modules/banking/cbs/cbs.types.js');
const { CbsAdapters } = load('modules/banking/cbs/cbs-adapters.js');
const { SEED_ACCOUNTS } = load('modules/banking/cbs/mock-bank-seed.js');

const audit = fakeAudit();
const results = [];
const newCall = (key, context = {}) => {
  const tools = new BankingToolsService(new MockCbsAdapter(null), audit);
  tools.startSession(key, { conversationId: `conv-${key}`, organizationName: 'Demo Bank', ...context });
  const run = async (name, args = {}) => {
    const result = await tools.execute(key, name, args);
    results.push(result);
    return result;
  };
  return { tools, run, turn: () => tools.noteCallerTurn(key) };
};

/* 1. Toolkit surface */
{
  const { tools } = newCall('surface');
  assert.equal(tools.industry, 'banking');
  assert.equal(tools.appliesTo({ domainCode: 'banking', industryType: 'banking' }), true);
  assert.equal(tools.appliesTo({ domainCode: 'hdfc-ivr', industryType: 'Finance' }), true);
  assert.equal(tools.appliesTo({ domainCode: 'hospital', industryType: 'healthcare' }), false);
  const names = tools.definitions().map((tool) => tool.name);
  assert.deepEqual(names, [
    'verify_customer', 'get_account_balance', 'get_recent_transactions', 'block_card',
    'request_cheque_book', 'request_statement', 'list_service_requests', 'get_loan_status',
  ]);
  assert.ok(!names.some((name) => /transfer|pay|upi|neft|imps/i.test(name)), 'no money-movement tool is offered');
  assert.match(tools.instructions(), /net banking/);
  const context = await tools.directoryContext('surface');
  assert.match(context.instructions, /Anna Nagar/);
  assert.match(context.vocabulary, /cheque book/);
  console.log('OK toolkit: banking domains only, no transfer tool');
}

/* 2. Nothing before verification; phone alone is not verification */
{
  const { run } = newCall('verify');
  for (const tool of ['get_account_balance', 'get_recent_transactions', 'list_service_requests', 'get_loan_status']) {
    const result = await run(tool);
    assert.equal(result.needs_verification, true, `${tool} needs verification`);
  }
  assert.equal((await run('block_card', { card_last4: '5566', reason: 'lost' })).needs_verification, true);
  assert.equal((await run('verify_customer', { phone_number: '91234 5678' })).invalid_number, true);
  const unknown = await run('verify_customer', { phone_number: '9800000000' });
  assert.equal(unknown.found, false);
  const known = await run('verify_customer', { phone_number: '9123456780' });
  assert.equal(known.found, true);
  assert.equal(known.needs_second_factor, true);
  assert.equal(known.verified, undefined);
  assert.ok(!JSON.stringify(known).includes('Karthik'), 'no name before the second factor');
  assert.equal((await run('get_account_balance')).needs_verification, true, 'still not verified');
  console.log('OK verification: required for every account tool; mobile alone is not enough');
}

/* 3. Three wrong answers lock the call */
{
  const { run } = newCall('lockout');
  assert.equal((await run('verify_customer', { phone_number: '9123456780', date_of_birth: '1990-01-01' })).attempts_left, 2);
  assert.equal((await run('verify_customer', { phone_number: '9123456780', card_last4: '0000' })).attempts_left, 1);
  assert.equal((await run('verify_customer', { phone_number: '9123456780', customer_id: 'BNK-9999' })).locked, true);
  assert.equal((await run('verify_customer', { phone_number: '9123456780', card_last4: '5566' })).locked, true, 'right answer after lockout is refused');
  assert.equal((await run('get_account_balance')).locked, true);
  assert.equal((await run('verify_customer', { phone_number: '9123456780', date_of_birth: '1988-02-31' })).locked, true);
  const denied = audit.events.filter((event) => event.outcome === 'denied' && event.action === 'ivr_tool.verify_customer');
  assert.ok(denied.length >= 1, 'lockouts are audited as denied');
  console.log('OK lockout: 3 failed verifications end verification for the call');
}

/* 4. Verified caller: balances, transactions, loans, requests */
const call = newCall('main', { callerPhone: '+919123456780' });
{
  const { run } = call;
  const verified = await run('verify_customer', { card_last4: '5566' });
  assert.equal(verified.verified, true, 'caller ID + card last 4');
  assert.equal(verified.customer_first_name, 'Karthik');
  assert.deepEqual(verified.accounts.map((account) => account.account_last4).sort(), ['7788', '9012']);

  const balances = await run('get_account_balance');
  assert.equal(balances.balances.length, 2);
  const savings = balances.balances.find((row) => row.account_last4 === '7788');
  assert.equal(savings.available_balance, 23680.4);
  assert.equal(savings.available_balance_text, '₹23,680.40');
  assert.equal((await run('get_account_balance', { account_last4: '9012' })).balances[0].available_balance_text, '₹3,10,500.00', 'Indian grouping');
  assert.equal((await run('get_account_balance', { account_last4: '1111' })).ok, false);

  assert.equal((await run('get_recent_transactions')).need_account_choice, true, 'two accounts: ask which');
  const recent = await run('get_recent_transactions', { account_last4: '7788', count: 3 });
  assert.equal(recent.transactions.length, 3);
  assert.ok(recent.transactions[0].date >= recent.transactions[2].date, 'newest first');
  assert.equal((await run('get_recent_transactions', { account_last4: '7788', count: 99 })).transactions.length, 10, 'capped at 10');

  const loans = await run('get_loan_status');
  assert.equal(loans.loans[0].loan_last4, '0456');
  assert.equal(loans.loans[0].next_emi_date, '2026-12-05');
  console.log('OK verified caller: balances (Indian rupee format), transactions, loans');
}

/* 5. Card block: read back, yes in a later turn, then blocked once */
{
  const { run, turn } = call;
  turn();
  const first = await run('block_card', { card_last4: '9014', reason: 'stolen' });
  assert.equal(first.needs_confirmation, true);
  assert.match(first.read_back.card, /credit card ending 9014/);
  assert.match(first.read_back.note, /permanent/);
  const sameTurn = await run('block_card', { card_last4: '9014', reason: 'stolen' });
  assert.equal(sameTurn.needs_confirmation, true, 'the model cannot confirm on the caller\'s behalf in the same turn');
  turn();
  const blocked = await run('block_card', { card_last4: '9014', reason: 'stolen' });
  assert.equal(blocked.blocked, true);
  assert.match(blocked.block_reference, /^BLK-[A-Z2-9]{6}$/);
  const again = await run('block_card', { card_last4: '9014', reason: 'stolen' });
  assert.equal(again.already_blocked, true);
  assert.equal(again.block_reference, blocked.block_reference, 'same reference, no second block');
  assert.ok(audit.events.some((event) => event.action === 'ivr_tool.block_card' && event.category === 'data_change' && event.outcome === 'success'));
  console.log('OK card block: confirmation gate, idempotent, audited');
}

/* 6. Service requests: gated, idempotent within the call, listed */
{
  const { run, turn } = call;
  turn();
  assert.equal((await run('request_cheque_book')).need_account_choice, true);
  assert.equal((await run('request_cheque_book', { account_last4: '7788', leaves: 50 })).needs_confirmation, true);
  turn();
  const first = await run('request_cheque_book', { account_last4: '7788', leaves: 50 });
  assert.equal(first.requested, true);
  assert.match(first.reference, /^SR-[A-Z2-9]{6}$/);
  turn();
  await run('request_cheque_book', { account_last4: '7788', leaves: 50 });
  turn();
  const repeat = await run('request_cheque_book', { account_last4: '7788', leaves: 50 });
  assert.equal(repeat.reference, first.reference, 'a repeated request in the same call is the same request');

  assert.match((await run('request_statement', { account_last4: '7788', from_date: '2026-11-01', to_date: '2099-01-01' })).error, /future/);
  assert.match((await run('request_statement', { account_last4: '7788', from_date: '2026-11-30', to_date: '2026-11-01' })).error, /after/);
  assert.match((await run('request_statement', { account_last4: '7788', from_date: '2026-02-30', to_date: '2026-03-01' })).error, /real dates/);
  turn();
  assert.equal((await run('request_statement', { account_last4: '7788', from_date: '2026-10-01', to_date: '2026-10-31' })).needs_confirmation, true);
  turn();
  const statement = await run('request_statement', { account_last4: '7788', from_date: '2026-10-01', to_date: '2026-10-31' });
  assert.equal(statement.requested, true);

  const listed = await run('list_service_requests');
  assert.deepEqual(listed.requests.map((row) => row.kind).sort(), ['cheque_book', 'statement']);
  assert.equal((await run('fund_transfer', { amount: 5000 })).ok, false, 'no transfers over IVR');
  console.log('OK service requests: gated, idempotent, listed; transfers refused');
}

/* 7. Masking: no tool result ever carries a full account number or mobile */
{
  const everything = JSON.stringify(results);
  for (const account of SEED_ACCOUNTS) assert.ok(!everything.includes(account.accountNumber), `account ${account.accountNumber.slice(-4)} never in full`);
  assert.ok(!everything.includes('9123456780'), 'mobile never echoed');
  assert.ok(!audit.events.some((event) => JSON.stringify(event).includes('9123456780')), 'audit actor is the masked number');
  console.log('OK masking: last-4 digits only in every result and audit record');
}

/* 8. Production adapter: request shape, auth, idempotency, retries, masking */
{
  const calls = [];
  let replies = [];
  const fetchStub = async (url, init) => {
    calls.push({ url, method: init.method, headers: init.headers, body: init.body ? JSON.parse(init.body) : undefined });
    const next = replies.shift() ?? { status: 200, body: [] };
    return new Response(next.status === 204 ? null : JSON.stringify(next.body), { status: next.status });
  };
  const config = httpCbsConfigFromEnv({ CBS_BASE_URL: 'https://cbs.bank.example/ivr/v1/', CBS_API_KEY: 'k-123', CBS_RETRIES: '2' });
  const http = new HttpCbsAdapter(config, fetchStub, async () => undefined);

  replies = [{ status: 200, body: [{ id: 'C1', code: 'CIF0001', fullName: 'Karthik Ramesh', phone: '+919123456780' }] }];
  const customers = await http.findCustomersByPhone('+91 91234 56780');
  assert.equal(calls.at(-1).url, 'https://cbs.bank.example/ivr/v1/customers?phone=9123456780');
  assert.equal(calls.at(-1).headers['X-Api-Key'], 'k-123');
  assert.equal(customers[0].customerCode, 'CIF0001');

  replies = [{ status: 200, body: [{ id: 'A1', number: '50100311207788', type: 'savings', availableBalance: '23680.40' }] }];
  const [account] = await http.listAccounts('C1');
  assert.deepEqual([account.last4, account.maskedNumber, account.availableBalance], ['7788', 'XXXXXXXXXX7788', 23680.4]);
  assert.ok(!JSON.stringify(account).includes('50100311207788'), 'a full number from the bank is cut at the adapter');

  replies = [{ status: 503, body: {} }, { status: 200, body: { id: 'K9', last4: '9014', status: 'BLOCKED', blockReference: 'HB77812', alreadyBlocked: false } }];
  const block = await http.blockCard('K9', 'stolen', 'key-1');
  const blockCalls = calls.slice(-2);
  assert.equal(blockCalls.length, 2, 'retried after 503 because the write carries an Idempotency-Key');
  for (const item of blockCalls) {
    assert.equal(item.url, 'https://cbs.bank.example/ivr/v1/cards/K9/block');
    assert.equal(item.method, 'POST');
    assert.equal(item.headers['Idempotency-Key'], 'key-1');
    assert.deepEqual(item.body, { reason: 'stolen', channel: 'ivr' });
  }
  assert.equal(block.blockReference, 'HB77812');

  replies = [{ status: 422, body: {} }];
  const before = calls.length;
  await assert.rejects(http.createServiceRequest({ customerId: 'C1', kind: 'statement', details: {}, idempotencyKey: 'k2' }), (error) => error instanceof CbsError && error.kind === 'invalid_request');
  assert.equal(calls.length - before, 1, '4xx is not retried');

  replies = [{ status: 200, body: { verified: false, reason: 'mismatch' } }];
  assert.deepEqual(await http.verifyCustomer('9123456780', { cardLast4: '1234' }), { verified: false, reason: 'mismatch' });
  assert.deepEqual(calls.at(-1).body, { phone: '9123456780', dateOfBirth: null, cardLast4: '1234', customerId: null });

  replies = [{ status: 200, body: [{ id: 'A1', type: 'savings' }] }];
  await assert.rejects(http.listAccounts('C1'), (error) => error instanceof CbsError && error.kind === 'bad_response', 'malformed responses are rejected');

  const oauthCalls = [];
  const oauth = new HttpCbsAdapter(
    httpCbsConfigFromEnv({ CBS_BASE_URL: 'https://cbs.bank.example', CBS_AUTH_TYPE: 'oauth2', CBS_TOKEN_URL: 'https://login.bank.example/token', CBS_CLIENT_ID: 'ivr', CBS_CLIENT_SECRET: 's' }),
    async (url, init) => {
      oauthCalls.push({ url, headers: init.headers });
      return url.endsWith('/token')
        ? new Response(JSON.stringify({ access_token: 'tok-1', expires_in: 600 }), { status: 200 })
        : new Response(JSON.stringify([]), { status: 200 });
    },
    async () => undefined,
  );
  await oauth.listCards('C1');
  await oauth.listLoans('C1');
  assert.equal(oauthCalls.filter((item) => item.url.endsWith('/token')).length, 1, 'token cached');
  assert.equal(oauthCalls.at(-1).headers.Authorization, 'Bearer tok-1');
  console.log('OK HTTP CBS adapter: URLs, auth, Idempotency-Key, retries, masking, validation');
}

/* 9. Provider selection */
{
  // The .env default applies to bank domains without their own connection.
  const defaultFor = async () => (await new CbsAdapters().forDomain('11111111-1111-1111-1111-111111111111')).provider;
  delete process.env.CBS_PROVIDER;
  assert.equal(await defaultFor(), 'mock');
  process.env.CBS_PROVIDER = 'http';
  process.env.CBS_BASE_URL = 'http://cbs.insecure.example';
  process.env.CBS_API_KEY = 'k';
  assert.equal(await defaultFor(), 'mock', 'misconfigured http falls back to the mock');
  process.env.CBS_BASE_URL = 'https://cbs.bank.example';
  assert.equal(await defaultFor(), 'http');
  delete process.env.CBS_PROVIDER;
  delete process.env.CBS_BASE_URL;
  delete process.env.CBS_API_KEY;

  const failing = {
    customers: { count: async () => { throw new Error("Invalid object name 'BankCustomers'."); } },
  };
  const health = await new MockCbsAdapter(failing).health();
  assert.equal(health.ok, true);
  assert.match(health.detail, /memory/, 'missing tables: demo bank from memory');
  console.log('OK provider selection: mock by default, http when configured, memory before the migration');
}

/* 10. Each bank domain uses its own core banking system */
{
  const BANK_A = 'aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa';
  const BANK_B = 'bbbbbbbb-bbbb-bbbb-bbbb-bbbbbbbbbbbb';
  // Bank B has its own connection (Integrations page); bank A has none (.env default = mock).
  let version = 'v1';
  const listeners = [];
  const integrations = {
    onChange: (listener) => listeners.push(listener),
    connectionFor: async (domainId) =>
      domainId === BANK_B
        ? { provider: 'http', version, config: { baseUrl: `https://cbs-b.bank.example/${version}`, authType: 'api_key', apiKey: 'key-b', apiKeyHeader: 'X-Api-Key', timeoutMs: 2000, retries: 0 } }
        : null,
  };
  const adapters = new CbsAdapters(integrations);
  const requests = [];
  const realFetch = globalThis.fetch;
  globalThis.fetch = async (url, init) => {
    requests.push({ url: String(url), headers: init.headers });
    return new Response(JSON.stringify([{ id: 'CB1', code: 'B-1', fullName: 'Bank B Customer', phone: '+919123456780', status: 'active' }]), { status: 200 });
  };
  try {
    assert.equal((await adapters.forDomain(BANK_A)).provider, 'mock');
    const b = await adapters.forDomain(BANK_B);
    assert.equal(b.provider, 'http');
    assert.equal(await adapters.forDomain(BANK_B), b, 'one adapter per domain, reused');

    const tools = new BankingToolsService(adapters, fakeAudit());
    tools.startSession('call-a', { conversationId: 'ca', organizationName: 'Bank A', domainId: BANK_A });
    tools.startSession('call-b', { conversationId: 'cb', organizationName: 'Bank B', domainId: BANK_B });
    const before = requests.length;
    await tools.execute('call-a', 'verify_customer', { phone_number: '9123456780' });
    assert.equal(requests.length, before, "bank A's call never reaches bank B's system");
    await tools.execute('call-b', 'verify_customer', { phone_number: '9123456780' });
    assert.ok(requests.length > before, "bank B's call goes to bank B's system");
    assert.ok(requests.at(-1).url.startsWith('https://cbs-b.bank.example/v1/'));
    assert.equal(requests.at(-1).headers['X-Api-Key'], 'key-b');

    // A saved change (new version) gives bank B a new adapter.
    version = 'v2';
    const changed = await adapters.forDomain(BANK_B);
    assert.notEqual(changed, b, 'settings change rebuilds the adapter');
    await changed.findCustomersByPhone('9123456780');
    assert.ok(requests.at(-1).url.startsWith('https://cbs-b.bank.example/v2/'));
    listeners.forEach((listener) => listener(BANK_B));
    assert.notEqual(await adapters.forDomain(BANK_B), changed, 'saving on this instance drops the cached adapter at once');
  } finally {
    globalThis.fetch = realFetch;
  }
  console.log("OK per-domain CBS: each bank's calls use its own connection; changes rebuild the adapter");
}

console.log('\nAll banking checks passed.');
