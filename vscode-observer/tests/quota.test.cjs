'use strict';

const {test} = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const {DatabaseSync} = require('node:sqlite');
const {readModelQuota} = require('../src/quota.cjs');

const model = {id: 'fixture', vendor: 'copilot', name: 'Fixture model'};
const first = {id: '101', label: 'fixture-one'};
const second = {id: '202', label: 'fixture-two'};
const paid = {chat_enabled: true, copilot_plan: 'individual', token_based_billing: true,
  quota_snapshots: {premium_interactions: {entitlement: '1000', quota_remaining: '205.25', has_quota: false}}};

function fixture(t) {
  const f = {context: {}, accounts: [first], authorized: true, prompts: [], requests: [], response: paid};
  const vscode = {
    workspace: {getConfiguration: section => ({get(key) { return f[section + '.' + key]; }})},
    authentication: {
      async getAccounts(provider) { assert.equal(provider, 'github'); return f.accounts; },
      async getSession(provider, scopes, options) {
        assert.equal(provider, 'github');
        assert.deepEqual(scopes, ['read:user']);
        f.prompts.push(options);
        if (!options.silent && !f.decline) f.authorized = true;
        if (f.authorized) return {account: f.sessionAccount || options.account, accessToken: 'offline-fixture'};
      }
    }
  };
  t.mock.method(globalThis, 'fetch', async (url, options) => {
    f.requests.push(options);
    assert.equal(url, 'https://api.github.com/copilot_internal/user');
    assert.equal(options.redirect, 'error');
    assert.equal(options.method, 'GET');
    assert.equal(options.headers.Authorization, 'Bearer offline-fixture');
    if (f.respond) return f.respond();
    return Response.json(f.response);
  });
  f.read = (interactive = false, chosen = model) => readModelQuota(vscode, f.context, chosen, {interactive});
  return f;
}

function storage(t, f, application, workspace = {}, namedProfile = false) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'jimi-quota-'));
  t.after(() => fs.rmSync(root, {recursive: true, force: true}));
  function seed(directory, rows) {
    const dbPath = path.join(root, directory);
    fs.mkdirSync(dbPath, {recursive: true});
    const db = new DatabaseSync(path.join(dbPath, 'state.vscdb'));
    try {
      db.exec('CREATE TABLE ItemTable (key TEXT PRIMARY KEY, value BLOB)');
      const insert = db.prepare('INSERT INTO ItemTable VALUES (?, ?)');
      for (const [key, value] of Object.entries(rows)) insert.run(key, value);
    } finally { db.close(); }
    return {scheme: 'file', fsPath: path.join(dbPath, 'jimi-observer.jimi-companion')};
  }
  f.context.globalStorageUri = seed('User/globalStorage', application);
  if (namedProfile) f.context.globalStorageUri = seed('User/profiles/fixture/globalStorage', {});
  f.context.storageUri = seed('User/workspaceStorage/fixture', workspace);
}

test('reports the account-wide included monthly credits and zero from the chosen Copilot account', async t => {
  const f = fixture(t);
  assert.deepEqual(await f.read(), {text: 'Copilot 本月 AI 积分\n账户共享 · 剩余 205.25/1,000'});
  f.response = {...paid, quota_snapshots: {premium_interactions: {entitlement: 75, quota_remaining: 0, overage_permitted: true}}};
  assert.deepEqual(await f.read(true), {text: 'Copilot 本月 AI 积分\n账户共享 · 剩余 0/75'});
  assert.ok(f.prompts.every(p => p.silent));
});

test('uses the correct period bucket and units for Free, legacy, and paid plans', async t => {
  const f = fixture(t);
  for (const [data, expected] of [
    [{access_type_sku: 'free_limited_copilot', token_based_billing: true, quota_snapshots: {
      chat: {entitlement: 50, quota_remaining: 25}, premium_interactions: {entitlement: 0, percent_remaining: 100},
      completions: {entitlement: 999, quota_remaining: 683}}}, /AI 积分\n账户共享 · 剩余 25\/50/],
    [{token_based_billing: false, quota_snapshots: {premium_interactions: {percent_remaining: 0}}}, /高级请求\n账户共享 · 剩余 0%/],
    [{access_type_sku: 'free_limited_copilot', token_based_billing: true,
      limited_user_quotas: {chat: 2}, monthly_quotas: {chat: 50}}, /聊天次数\n账户共享 · 剩余 2\/50/],
    [{copilot_plan: 'individual', token_based_billing: true, quota_snapshots: {chat: {entitlement: 35, quota_remaining: 25}}}, /未提供/],
    [{quota_snapshots: {premium_interactions: {entitlement:'0', quota_remaining: 0, percent_remaining: 100}}}, /未提供/],
    [{quota_snapshots: {premium_interactions: {quota_remaining: -1, percent_remaining: 113}}}, /未提供/],
    [{quota_snapshots: {completions: {entitlement: 600, quota_remaining: 385}}}, /未提供/],
    [{chat_enabled: false, ...{quota_snapshots: paid.quota_snapshots}}, /未提供/],
  ]) {
    f.response = data;
    assert.match((await f.read(true)).text, expected);
  }
});

test('pooled enterprise usage never invents an individual remaining amount from unlimited', async t => {
  const f = fixture(t);
  for (const [fields, expected] of [
    [{has_quota: false}, '组织共享额度已用尽'],
    [{has_quota: true, credits_used: '12.5'}, '此账户已用 12.5 · 剩余未提供'],
    [{has_quota: true}, '由组织共享 · 剩余未提供']
  ]) {
    f.response = {...paid, copilot_plan: 'business',
      quota_snapshots: {premium_interactions: {unlimited: true, percent_remaining: 100, ...fields}}};
    assert.equal((await f.read(true)).text, 'Copilot 本月 AI 积分\n' + expected);
  }
});

test('requests no credential for an unknown source and never opens a background consent dialog', async t => {
  const f = fixture(t);
  f.authorized = false;
  assert.match((await f.read(true, null)).text, /选择模型/);
  assert.match((await f.read(true, {...model, vendor: 'anthropic'})).text, /未提供/);
  f['github.copilot.advanced.authProvider'] = 'github-enterprise';
  assert.match((await f.read(true)).text, /GHE/);
  assert.equal(f.prompts.length, 0);
  delete f['github.copilot.advanced.authProvider'];
  assert.equal((await f.read()).canAuthorize, true);
  assert.deepEqual(f.prompts, [{account: first, silent: true}]);
  assert.equal(f.requests.length, 0);
  f.decline = true;
  assert.equal((await f.read(true)).canAuthorize, true);
  assert.ok(f.prompts.at(-1).createIfNone.detail);
  assert.equal(f.requests.length, 0);
  f.decline = false;
  assert.match((await f.read(true)).text, /205.25/);
  assert.equal(f.requests.length, 1);
  f.authorized = false;
  assert.match((await f.read()).text, /授权/);
  assert.equal(f.requests.length, 1);
});

test('binds the live account to both workspace-over-application preference and cached account id across named profiles', async t => {
  const f = fixture(t);
  f.accounts = [first, second];
  storage(t, f, {'github.copilot-github': first.label,
    'defaultAccount.cachedPolicyData': JSON.stringify({accountPolicyData: {accountId: second.id}})},
    {'github.copilot-github': second.label}, true);
  assert.match((await f.read()).text, /205.25/);
  assert.equal(f.prompts[0].account.id, second.id);
  f.accounts = [first];
  assert.match((await f.read()).text, /确认 Copilot 账号/);
  assert.equal(f.requests.length, 1);
});

test('does not guess among accounts or accept a mismatched session, identity response, or active Microsoft preference', async t => {
  const f = fixture(t);
  f.accounts = [first, second];
  assert.match((await f.read(true)).text, /确认 Copilot 账号/);
  assert.equal(f.prompts.length, 0);
  f.accounts = [first];
  f.sessionAccount = second;
  assert.equal((await f.read(true)).canAuthorize, true);
  assert.equal(f.requests.length, 0);
  f.sessionAccount = first;
  f.response = {...paid, login: second.label};
  assert.match((await f.read(true)).text, /账号已变化/);
  storage(t, f, {'defaultAccount.microsoftAccount': 'fixture-account'});
  f['chat.agentHost.copilot.m365.enabled'] = true;
  assert.match((await f.read(true)).text, /确认 Copilot 账号/);
  assert.equal(f.requests.length, 1);
});

test('deduplicates requests, revalidates accounts while loading, and refreshes across TTL and billing reset', async t => {
  const f = fixture(t);
  let clock = Date.now();
  t.mock.method(Date, 'now', () => clock);
  const {promise, resolve} = Promise.withResolvers();
  f.respond = () => promise;
  const a = f.read(), b = f.read();
  await new Promise(done => setImmediate(done));
  assert.equal(f.requests.length, 1);
  f.accounts = [second];
  resolve(Response.json(paid));
  for (const r of await Promise.all([a, b])) assert.match(r.text, /账号已变化/);
  delete f.respond;
  assert.match((await f.read()).text, /205.25/);
  assert.match((await f.read()).text, /205.25/);
  assert.equal(f.requests.length, 2);
  clock += 61000;
  f.response = {...paid, quota_reset_date_utc: new Date(clock + 2000).toISOString()};
  assert.match((await f.read()).text, /205.25/);
  clock += 2200;
  assert.match((await f.read()).text, /正在更新/);
  assert.equal(f.requests.length, 4);
  f.response = {...paid, quota_reset_date: new Date(clock + 86400000).toISOString().slice(0,10),
    quota_snapshots: {premium_interactions: {percent_remaining: 80, quota_reset_at: Math.floor(clock / 1000) - 1}}};
  assert.match((await f.read(true)).text, /正在更新/);
});

test('expired tokens require an explicit click; failure bodies are never rendered', async t => {
  const f = fixture(t);
  f.respond = () => new Response('fixture error body', {status: 401});
  assert.match((await f.read()).text, /授权已失效/);
  assert.match((await f.read()).text, /授权已失效/);
  assert.equal(f.requests.length, 1);
  delete f.respond;
  assert.match((await f.read(true)).text, /205.25/);
  assert.ok(f.prompts.at(-1).forceNewSession.detail);
  for (const fail of [
    () => new Response('fixture error body', {status: 403}),
    () => new Response('fixture non-json'),
    () => new Response(' '.repeat(1024 * 1024 + 1)),
    () => { throw new Error('fixture unreachable'); }
  ]) {
    f.respond = fail;
    const result = await f.read(true);
    assert.equal(result.canAuthorize, true);
    assert.match(result.text, /暂时无法读取/);
    assert.doesNotMatch(result.text, /fixture/);
  }
});
