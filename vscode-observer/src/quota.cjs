'use strict';

const fs = require('node:fs');
const path = require('node:path');
const {readLocalObserverQuota} = require('./local-models.cjs');

const endpoint = 'https://api.github.com/copilot_internal/user';
const scope = ['read:user'];
const windows = new WeakMap();
const numbers = new Intl.NumberFormat('zh-CN', {maximumFractionDigits: 2});

function amount(value) {
  if (typeof value !== 'number' && !(typeof value === 'string' && /^\d+(?:\.\d+)?$/.test(value))) return undefined;
  const n = Number(value);
  return Number.isFinite(n) && n >= 0 ? n : undefined;
}

function display(n) { return n > 0 && n < 0.01 ? '<0.01' : numbers.format(n); }

function resetTime(data, snapshot) {
  const seconds = amount(snapshot?.quota_reset_at);
  if (seconds) return seconds * 1000;
  const raw = data.quota_reset_date_utc || data.quota_reset_date || data.limited_user_reset_date;
  if (typeof raw !== 'string') return Infinity;
  const parsed = Date.parse(raw);
  if (!Number.isFinite(parsed)) return Infinity;
  return parsed;
}

function allocated(bucket) {
  if (!bucket || typeof bucket !== 'object') return;
  if (bucket.unlimited === true || amount(bucket.entitlement) !== 0) return bucket;
}

function summarize(data, now) {
  if (!data || data.chat_enabled === false) return {text: 'Copilot 对话额度未提供'};
  const free = data.access_type_sku === 'free_limited_copilot' || data.copilot_plan === 'free';
  const credits = data.token_based_billing === true;
  const premium = allocated(data.quota_snapshots?.premium_interactions);
  const chat = allocated(data.quota_snapshots?.chat);
  let snapshot = free && chat && !chat.unlimited ? chat : premium;
  let legacy = false;
  if (!snapshot && (!credits || free)) {
    const remaining = amount(data.limited_user_quotas?.chat), total = amount(data.monthly_quotas?.chat);
    if (chat && !chat.unlimited) snapshot = chat;
    else if (remaining !== undefined && total > 0) {
      snapshot = {quota_remaining: remaining, entitlement: total};
      legacy = true;
    }
  }
  if (!snapshot) return {text: 'Copilot 账户未提供对话额度'};
  const reset = resetTime(data, snapshot);
  if (reset <= now) return {text: 'Copilot 月度额度正在更新', canAuthorize: true};
  const unit = credits && !legacy ? 'AI 积分' : snapshot === premium ? '高级请求' : '聊天次数';
  const org = data.copilot_plan === 'business' || data.copilot_plan === 'enterprise';
  const header = 'Copilot 本月' + (unit === 'AI 积分' ? ' ' : '') + unit;
  let detail;
  if (snapshot.unlimited === true) {
    if (org && snapshot.has_quota === false) detail = '组织共享额度已用尽';
    else if (credits && amount(snapshot.credits_used) !== undefined) detail = '此账户已用 ' + display(amount(snapshot.credits_used)) + ' · 剩余未提供';
    else detail = org ? '由组织共享 · 剩余未提供' : '账户剩余量未提供';
  } else {
    const total = amount(snapshot.entitlement), remaining = amount(snapshot.quota_remaining);
    const percent = amount(snapshot.percent_remaining);
    const shared = org ? '账户包含额度' : '账户共享';
    if (remaining !== undefined && (total === undefined || remaining <= total)) {
      detail = shared + ' · 剩余 ' + display(remaining) + (total > 0 ? '/' + display(total) : '');
    } else if (percent !== undefined && percent <= 100) {
      detail = shared + ' · 剩余 ' + display(percent) + '%';
    } else return {text: 'Copilot 账户未提供对话额度'};
  }
  return {text: header + '\n' + detail, reset};
}

// VS Code's authenticationExtensionsService reads the workspace preference,
// then the application preference. Its product.json maps copilot-chat to its
// parent github.copilot. Project only identity fields, never policy contents.
function identity(directory, application = false) {
  if (!directory) return undefined;
  const file = path.join(directory, 'state.vscdb');
  if (!fs.existsSync(file)) return undefined;
  const {DatabaseSync} = require('node:sqlite');
  const db = new DatabaseSync(file, {readOnly: true});
  try {
    const label = db.prepare('SELECT CAST(value AS TEXT) AS label FROM ItemTable WHERE key = ?')
      .get('github.copilot-github')?.label;
    if (!application) return {label};
    const id = db.prepare(`SELECT COALESCE(json_extract(CAST(value AS TEXT), '$.accountPolicyData.accountId'),
      json_extract(CAST(value AS TEXT), '$.accountId')) AS id FROM ItemTable WHERE key = ?`)
      .get('defaultAccount.cachedPolicyData')?.id;
    const microsoft = !!db.prepare('SELECT 1 FROM ItemTable WHERE key = ?').get('defaultAccount.microsoftAccount');
    return {label, id, microsoft};
  } finally { db.close(); }
}

function storageDirectory(uri) {
  if (!uri || !['file','vscode-userdata'].includes(uri.scheme) || uri.authority) return undefined;
  return path.dirname(uri.fsPath);
}

async function accountFor(vscode, context) {
  const accounts = await vscode.authentication.getAccounts('github');
  if (!accounts.length) return;
  // In remote/browser configurations an unreadable workspace preference cannot
  // be distinguished from a missing one. Never choose an arbitrary account.
  if (context.storageUri && !storageDirectory(context.storageUri)) return;
  let app = storageDirectory(context.globalStorageUri);
  if (app && path.basename(path.dirname(path.dirname(app))) === 'profiles') {
    app = path.join(path.dirname(path.dirname(path.dirname(app))), 'globalStorage');
  }
  const application = identity(app, true);
  if (vscode.workspace.getConfiguration('chat.agentHost.copilot.m365').get('enabled') === true &&
      (!application || application.microsoft)) return;
  const label = identity(storageDirectory(context.storageUri))?.label || application?.label;
  const matched = accounts.filter(account => (!label || account.label === label) &&
    (application?.id == null || account.id === String(application.id)));
  return matched.length === 1 ? matched[0] : undefined;
}

async function requestQuota(session, account) {
  const response = await fetch(endpoint, {method: 'GET', redirect: 'error', cache: 'no-store',
    signal: AbortSignal.timeout(6500), headers: {Accept: 'application/json', Authorization: 'Bearer ' + session.accessToken}});
  if (!response.ok) {
    await response.body?.cancel();
    return {text: response.status === 401 ? 'Copilot 授权已失效 · 点击重试' : 'Copilot 额度暂时无法读取 · 点击重试',
      canAuthorize: true, expired: response.status === 401};
  }
  const chunks = [];
  let size = 0;
  for await (const chunk of response.body) {
    size += chunk.length;
    if (size > 1024 * 1024) throw new Error('Oversized entitlement response');
    chunks.push(chunk);
  }
  const data = JSON.parse(Buffer.concat(chunks).toString('utf8'));
  if (typeof data?.login === 'string' && data.login.toLowerCase() !== account.label.toLowerCase()) {
    return {text: 'Copilot 账号已变化 · 点击重试', canAuthorize: true};
  }
  return summarize(data, Date.now());
}

function publicResult(result) {
  return result.canAuthorize ? {text: result.text, canAuthorize: true} : {text: result.text};
}

async function readModelQuota(vscode, context, model, {interactive = false} = {}) {
  if (!model) return {text: '尚未选择模型'};
  if (['codex-cli', 'claude-cli', 'gemini-cli'].includes(model.vendor)) {
    return (await readLocalObserverQuota(model.vendor)) || {text: '此提供商未提供额度'};
  }
  if (model.vendor !== 'copilot') return {text: '此提供商未提供额度'};
  const enterprise = () => vscode.workspace.getConfiguration('github.copilot.advanced').get('authProvider') === 'github-enterprise';
  if (enterprise()) return {text: 'GHE 专用账户额度未提供'};
  let account;
  try { account = await accountFor(vscode, context); } catch { /* Missing provider or unreadable preferences. */ }
  if (!account) return {text: '请在 VS Code 账户菜单确认 Copilot 账号'};
  let state = windows.get(context);
  if (!state || state.account !== account.id) {
    state = {account: account.id};
    windows.set(context, state);
  }

  try {
    const auth = vscode.authentication;
    let session = await auth.getSession('github', scope, {account, silent: true});
    if (interactive && (!session || state.expired)) {
      const prompt = {detail: '基米将通过 GitHub 的 Copilot 接口只读查询此账号的月度额度。'};
      session = await auth.getSession('github', scope, state.expired ? {account, forceNewSession: prompt} : {account, createIfNone: prompt});
    }
    if (!session || session.account.id !== account.id) return {text: '点击授权查看 Copilot 额度', canAuthorize: true};
    if (state.expired && !interactive) return {text: 'Copilot 授权已失效 · 点击重试', canAuthorize: true};
    if (!interactive && state.until > Date.now() && !state.expired) return state.result;
    if (!state.loading) {
      state.loading = requestQuota(session, account).then(result => {
        state.expired = !!result.expired;
        state.result = publicResult(result);
        state.until = Math.min(Date.now() + (result.canAuthorize ? 5000 : 60000), result.reset ?? Infinity);
        return state.result;
      }).finally(() => { state.loading = undefined; });
    }
    const result = await state.loading;
    if (enterprise() || (await accountFor(vscode, context))?.id !== account.id) {
      return {text: 'Copilot 账号已变化 · 点击重试', canAuthorize: true};
    }
    return result;
  } catch {
    return {text: 'Copilot 额度暂时无法读取 · 点击重试', canAuthorize: true};
  }
}

module.exports = {readModelQuota};
