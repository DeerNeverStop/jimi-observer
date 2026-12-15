'use strict';

const {conversationHtml} = require('./conversation-view.cjs');
const {watchRage} = require('./rage.cjs');
const {PROVIDER_DEFS, providerForModel, discoverLocalCliModels} = require('./local-models.cjs');

function personaForModel(model) {
  if (model?.isLocalCli && ['codex', 'claude', 'gemini'].includes(model.persona)) {
    return model.persona;
  }
  const fields = [model?.family, model?.id, model?.name].filter(Boolean);
  if (fields.some(field => /(?:^|[^a-z0-9])(?:auto|router)(?:$|[^a-z0-9])/i.test(field))) return null;
  for (const field of fields) {
    if (/(?:^|[^a-z0-9])(?:claude|anthropic|opus|sonnet|haiku|fable)(?=$|[^a-z])/i.test(field)) return 'claude';
    if (/(?:^|[^a-z0-9])gemini(?=$|[^a-z])/i.test(field)) return 'gemini';
    if (/(?:^|[^a-z0-9])(?:codex|(?:chat)?gpt|openai|o[134]|astra|sol)(?=$|[^a-z])/i.test(field)) return 'codex';
  }
  return null;
}

// The file name, line span and language let the model read the code in context.
function selectionQuestion({selections, file = '', languageId = '', lines = []}) {
  const span = i => lines[i] ? '第 ' + (lines[i][0] === lines[i][1] ? lines[i][0] : lines[i].join('-')) + ' 行' : '';
  const code = text => {
    if (!languageId) return text;
    let width = 3;
    for (const run of text.matchAll(/`{3,}/g)) width = Math.max(width, run[0].length + 1);
    const fence = '`'.repeat(width);
    return fence + languageId + '\n' + text + (text.endsWith('\n') ? '' : '\n') + fence;
  };
  const single = selections.length === 1;
  const about = [file, single ? span(0) : '', languageId].filter(Boolean).join(' · ');
  const body = single ? code(selections[0]) :
    selections.map((text, i) => ['选区 ' + (i + 1), span(i)].filter(Boolean).join(' · ') + '\n' + code(text)).join('\n\n');
  return '帮我看看\n\n' + (about ? (file ? '文件：' : '语言：') + about + '\n\n' : '') + body;
}

function sameModel(model, saved) {
  if (!model || !saved) return false;
  return model.id === saved.id && model.vendor === saved.vendor && model.family === saved.family &&
    model.version === saved.version && (model.name || model.id) === saved.name;
}

function vendorDisplayLabel(model) {
  if (!model) return '';
  if (model.providerLabel) return model.providerLabel;
  if (model.vendor === 'codex-cli') return 'ChatGPT';
  if (model.vendor === 'claude-cli') return 'Claude';
  if (model.vendor === 'gemini-cli') return 'Gemini';
  if (model.vendor === 'copilot') return 'Copilot';
  return model.vendor || '';
}

function buildCatalogEntries(models) {
  const counts = new Map();
  const indexes = new Map();
  const raw = models.map(model => {
    const baseKey = JSON.stringify([model.vendor, model.id, model.family, model.version, model.name || model.id]);
    counts.set(baseKey, (counts.get(baseKey) || 0) + 1);
    return {baseKey, model};
  });
  return raw.map(({baseKey, model}) => {
    const peers = counts.get(baseKey);
    const index = (indexes.get(baseKey) || 0) + 1;
    indexes.set(baseKey, index);
    const selectionKey = peers > 1 ? `${baseKey}#${index}` : baseKey;
    const vendorTag = vendorDisplayLabel(model);
    const detail = [
      model.id !== (model.name || model.id) ? model.id : '',
      model.family && model.family !== model.id ? model.family : '',
      model.version && model.version !== model.id && model.version !== 'cli' ? model.version : '',
      peers > 1 ? '同名项 ' + index + '/' + peers : ''
    ].filter(Boolean).join(' · ');
    return {
      key: selectionKey,
      baseKey,
      index,
      peers,
      group: providerForModel(model),
      label: model.name || model.id,
      vendorTag,
      description: model.isLocalCli ? `${vendorTag} · 本地直连` : model.vendor,
      detail: detail || model.id,
      model
    };
  });
}

function groupCatalogEntries(entries, activeModel) {
  const buckets = new Map(PROVIDER_DEFS.map(def => [def.id, []]));
  for (const entry of entries) {
    const gid = buckets.has(entry.group) ? entry.group : 'other';
    buckets.get(gid).push(entry);
  }
  const groups = [];
  for (const def of PROVIDER_DEFS) {
    const list = buckets.get(def.id) || [];
    if (!list.length) continue;
    const mapped = list.map(entry => ({
      key: entry.key,
      id: entry.model.id,
      label: entry.label,
      vendor: entry.vendorTag,
      detail: entry.detail,
      active: Boolean(activeModel && sameModel(entry.model, activeModel))
    }));
    groups.push({
      id: def.id,
      label: def.label,
      badge: def.badge,
      persona: def.persona,
      active: mapped.some(m => m.active),
      models: mapped
    });
  }
  return groups;
}

function openConversation(vscode, initialModel, initialQuestion, panels, hooks = {}) {
  const panel = vscode.window.createWebviewPanel('jimi.selectionChat', '帮我看看 · 基米', vscode.ViewColumn.Beside,
    {enableScripts: true, localResourceRoots: []});
  panels.add(panel);
  const messages = [];
  let model = initialModel;
  let active, closed = false, error = '', refreshTimer;
  let cachedGroups = hooks.initialGroups || [], groupRevision = 0;
  const reminder = hooks.rageMode && watchRage(vscode, panel, hooks.rageMode);

  function providerLabel() {
    return [model.name || model.id, vendorDisplayLabel(model)].filter(Boolean).join(' · ');
  }

  async function refreshGroups() {
    if (!hooks.getGroupsForModel || closed) return;
    const revision = ++groupRevision;
    try {
      const groups = await hooks.getGroupsForModel(model);
      if (closed || revision !== groupRevision) return;
      cachedGroups = groups;
      publish();
    } catch {}
  }

  function publish() {
    clearTimeout(refreshTimer);
    refreshTimer = undefined;
    if (closed) return;
    const state = {
      type: 'state',
      model: providerLabel(),
      role: personaForModel(model) || 'codex',
      groups: cachedGroups,
      busy: !!active,
      rageEnabled: hooks.rageMode?.enabled() === true,
      error,
      messages: messages.map(({role, text, notSent}) => notSent ? {role, text, notSent} : {role, text})
    };
    if (active?.answer) active.sent = active.answer.text.length;
    Promise.resolve(panel.webview.postMessage(state)).catch(() => {});
  }

  // While streaming, post only what the current answer gained, not the whole
  // conversation with its selection. The page asks for a full state if it lost track.
  function publishDelta() {
    clearTimeout(refreshTimer);
    refreshTimer = undefined;
    const run = active, answer = run?.answer;
    if (closed || !answer) return;
    if (run.sent === undefined) { publish(); return; }
    if (answer.text.length === run.sent) return;
    const from = run.sent;
    run.sent = answer.text.length;
    const delta = {type: 'append', index: messages.indexOf(answer), from, text: answer.text.slice(from)};
    Promise.resolve(panel.webview.postMessage(delta)).catch(() => {});
  }

  function stop() {
    if (!active) return;
    const running = active;
    active = undefined;
    reminder?.setRequestRole(null);
    running.cancel.cancel();
    running.cancel.dispose();
    error = '已停止回复。';
    publish();
  }

  async function switchPanelModel(selectionKey) {
    if (closed || active || !hooks.resolveByKey) return;
    const picked = await hooks.resolveByKey(selectionKey, true);
    if (!picked || closed || active) return;
    if (model !== picked) {
      model = picked;
      // Different models have distinct tokenizers and context limits; recompute on next turn.
      for (const msg of messages) delete msg.tokens;
    }
    await refreshGroups();
  }

  async function send(text) {
    if (closed || active || typeof text !== 'string' || !text.trim()) return;
    const turnModel = model;
    const user = {role: 'user', text};
    const run = {cancel: new vscode.CancellationTokenSource()};
    active = run;
    error = '';
    messages.push(user);
    publish();
    const token = run.cancel.token;
    try {
      const request = [];
      let total = 0;
      for (const message of messages) {
        // Keep the original selection as the anchor. A rejected later question
        // remains visible but cannot consume the budget of a corrected retry.
        if (message.notSent && message !== messages[0]) continue;
        const piece = turnModel.isLocalCli
          ? {role: message.role, text: message.text}
          : (message.role === 'user'
            ? vscode.LanguageModelChatMessage.User(message.text)
            : vscode.LanguageModelChatMessage.Assistant(message.text));
        // The catalogue's limit and tokenizer belong to this exact model. Never
        // silently cut a selection or drop earlier successful conversation turns.
        if (message.tokens === undefined) {
          const count = await turnModel.countTokens(piece, token);
          if (active !== run) return;
          message.tokens = count;
        }
        total += message.tokens;
        if (total > turnModel.maxInputTokens) {
          user.notSent = true;
          throw new Error('本次提问和对话记录超过 ' + (turnModel.name || turnModel.id) + ' 的输入上限（' +
            turnModel.maxInputTokens + ' tokens）。请缩小选区，或新开一个较短的对话。');
        }
        request.push(piece);
      }
      reminder?.setRequestRole(personaForModel(turnModel) || 'codex');
      const response = await turnModel.sendRequest(request, {}, token);
      if (active !== run) return;
      for await (const chunk of response.text) {
        if (active !== run) break;
        if (!chunk) continue;
        if (!run.answer) {
          run.answer = {role: 'assistant', text: ''};
          messages.push(run.answer);
        }
        run.answer.text += chunk;
        if (run.sent === undefined) publishDelta();
        else if (!refreshTimer) refreshTimer = setTimeout(publishDelta, 32);
      }
      if (active === run && !run.answer) throw new Error('模型没有返回文本。');
    } catch (failure) {
      if (active === run) {
        error = failure?.message || '模型暂时无法回复。';
      }
    } finally {
      if (active === run) {
        reminder?.setRequestRole(null);
        run.cancel.dispose(); active = undefined; publish();
      }
    }
  }

  panel.refreshModelGroups = refreshGroups;
  panel.refreshRageMode = () => reminder?.refresh();
  const listener = panel.webview.onDidReceiveMessage(message => {
    if (message?.type === 'ready') publish();
    if (message?.type === 'resync') publish();
    if (message?.type === 'stop') stop();
    if (message?.type === 'copy' && Number.isInteger(message.index) && Number.isInteger(message.id)) {
      const answer = messages[message.index];
      const text = message.code ?? answer?.text;
      if (answer?.role !== 'assistant' || typeof text !== 'string' || !text || !answer.text.includes(text)) return;
      const done = ok => {
        if (!closed) void Promise.resolve(panel.webview.postMessage({type: 'copyResult', id: message.id, ok})).catch(() => {});
      };
      Promise.resolve().then(() => vscode.env.clipboard.writeText(text)).then(() => done(true), () => done(false));
    }
    if (message?.type === 'setRageMode' && typeof message.enabled === 'boolean') {
      if (hooks.rageMode) void hooks.rageMode.setEnabled(message.enabled).then(() => {
        if (!closed) reminder.refresh();
      });
    }
    if (message?.type === 'send') void send(message.text);
    if (message?.type === 'selectModel' && typeof message.key === 'string') {
      void switchPanelModel(message.key);
    }
  });
  panel.onDidDispose(() => {
    closed = true;
    panels.delete(panel);
    clearTimeout(refreshTimer);
    listener.dispose();
    reminder?.dispose();
    stop();
  });
  panel.webview.html = conversationHtml(vscode, panel.webview);
  return send(initialQuestion);
}

function createChat(vscode, {
  onModel = () => {},
  rageMode,
  getRememberedModelId = () => null,
  localProviders = false,
  twoStepPicker = false,
  extensionPath = '',
  discoverLocal = discoverLocalCliModels
} = {}) {
  const panels = new Set();
  const openings = new Map();
  let nextOpening = Promise.resolve();
  let selected = null, needsChoice = false, disposed = false;
  let selectedHandle, selectedPeers = 0, catalogRevision = 0, selectedRevision = 0;

  let pendingCatalog, pendingRestore;
  function listAllModels() {
    if (disposed) return Promise.resolve([]);
    if (pendingCatalog?.revision === catalogRevision) return pendingCatalog.promise;
    const revision = catalogRevision;
    const promise = enumerate().finally(() => {
      if (pendingCatalog?.promise === promise) pendingCatalog = undefined;
    });
    pendingCatalog = {revision, promise};
    return promise;
  }

  async function enumerate() {
    let lmModels = [];
    try {
      lmModels = (await vscode.lm.selectChatModels()) || [];
    } catch {
      lmModels = [];
    }
    if (!localProviders) return lmModels;
    let localModels = [];
    try {
      localModels = discoverLocal({extensionPath}) || [];
    } catch {
      localModels = [];
    }
    return [...localModels, ...lmModels];
  }

  function syncOpenPanels() {
    for (const panel of panels) {
      panel.refreshModelGroups?.();
    }
  }

  function remember(model, peers = 1, revision = catalogRevision) {
    if (disposed) return;
    pendingRestore = undefined;
    needsChoice = false;
    if (!model && !selected) return;
    selectedHandle = model;
    selectedPeers = model ? peers : 0;
    selectedRevision = revision;
    selected = model ? Object.freeze({
      id: model.id,
      name: model.name || model.id,
      vendor: model.vendor,
      family: model.family,
      version: model.version,
      persona: personaForModel(model),
      providerGroup: providerForModel(model)
    }) : null;
    onModel(selected);
    syncOpenPanels();
  }

  async function chooseFlat(models, allowFollow) {
    const offeredRevision = catalogRevision;
    const entries = buildCatalogEntries(models);
    const items = entries.map(entry => ({
      label: entry.label,
      description: entry.description,
      detail: entry.detail,
      model: entry.model,
      peers: entry.peers
    }));
    const follow = {label: '沿用 VS Code 记住的模型'};
    if (allowFollow) items.push(follow);
    const choice = await vscode.window.showQuickPick(items, {
      title: '选择基米使用的模型', matchOnDescription: true, matchOnDetail: true
    });
    if (!choice || disposed) return;
    if (choice === follow) { remember(null); return; }
    remember(choice.model, choice.peers, offeredRevision);
    return choice.model;
  }

  async function chooseTwoStep(models, allowFollow) {
    const offeredRevision = catalogRevision;
    const entries = buildCatalogEntries(models);
    const groups = groupCatalogEntries(entries, selected);
    if (groups.length <= 1 && !allowFollow) {
      return chooseFlat(models, allowFollow);
    }

    while (!disposed) {
      const groupItems = groups.map(group => {
        const preview = group.models.slice(0, 3).map(m => m.label).join(' / ');
        const current = group.models.find(m => m.active);
        return {
          label: group.label,
          description: current ? `当前：${current.label}` : `${group.badge} · ${group.models.length} 个模型`,
          detail: preview,
          groupId: group.id
        };
      });
      const follow = {label: '沿用 VS Code 记住的模型', description: '跟随编辑器默认面板'};
      if (allowFollow) groupItems.push(follow);

      const pickedGroup = await vscode.window.showQuickPick(groupItems, {
        title: '切换模型 · 先选择模型系列（ChatGPT / Claude / Gemini）',
        placeHolder: '选择提供商系列后选择具体模型',
        matchOnDescription: true,
        matchOnDetail: true
      });
      if (!pickedGroup || disposed) return;
      if (pickedGroup === follow) { remember(null); return; }

      const groupEntries = entries.filter(e => e.group === pickedGroup.groupId);
      const backItem = {label: '$(arrow-left) 返回上一级', description: '重新选择 ChatGPT / Claude / Gemini'};
      const modelItems = [
        ...groupEntries.map(entry => {
          const isCurrent = Boolean(selected && sameModel(entry.model, selected));
          return {
            label: (isCurrent ? '$(check) ' : '') + entry.label,
            description: entry.description,
            detail: entry.detail,
            entry
          };
        }),
        backItem
      ];

      const pickedModel = await vscode.window.showQuickPick(modelItems, {
        title: `选择 ${pickedGroup.label} 模型`,
        placeHolder: `在 ${pickedGroup.label} 中选择要使用的具体模型`,
        matchOnDescription: true,
        matchOnDetail: true
      });
      if (!pickedModel || disposed) return;
      if (pickedModel === backItem) continue;
      remember(pickedModel.entry.model, pickedModel.entry.peers, offeredRevision);
      return pickedModel.entry.model;
    }
  }

  async function choose(models, allowFollow) {
    if (disposed) return;
    if (!models.length) {
      await vscode.window.showInformationMessage('没有可用的语言模型。请先在 VS Code 中配置或登录模型提供商。');
      return;
    }
    return twoStepPicker ? chooseTwoStep(models, allowFollow) : chooseFlat(models, allowFollow);
  }

  function resolveSelection(models) {
    if (pendingRestore) {
      const exact = models.filter(model => sameModel(model, pendingRestore));
      const candidates = exact.length ? exact : models.filter(model => model.vendor === pendingRestore.vendor && model.id === pendingRestore.id);
      if (candidates.length === 1) {
        selectedHandle = candidates[0];
        selectedPeers = 1;
        selectedRevision = catalogRevision;
        pendingRestore = undefined;
        return selectedHandle;
      }
      return undefined;
    }
    const matches = models.filter(model => sameModel(model, selected));
    if (matches.includes(selectedHandle)) return selectedHandle;
    if (matches.length === 1 && selectedPeers === 1) return matches[0];
    // A fresh API wrapper may be returned by every enumeration. Keep an explicit
    // duplicate's original live handle only while its catalogue remains unchanged.
    if (selectedRevision === catalogRevision && selectedPeers > 1 && matches.length === selectedPeers) return selectedHandle;
    if (selected?.vendor?.endsWith('-cli') && matches.length >= 1) return matches[0];
  }

  const changes = vscode.lm.onDidChangeChatModels(async () => {
    const revision = ++catalogRevision;
    const previous = selected;
    if (!previous || pendingRestore) { syncOpenPanels(); return; }
    try {
      const models = await listAllModels();
      if (disposed || selected !== previous || revision !== catalogRevision) return;
      const handle = resolveSelection(models);
      if (handle) {
        selectedHandle = handle;
        selectedRevision = revision;
        selectedPeers = models.filter(model => sameModel(model, previous)).length;
      } else { remember(null); needsChoice = true; }
    } catch { /* A transient catalogue failure is checked again when the user asks. */ }
  });

  async function getGroupsForModel(activeModel = selected) {
    if (disposed) return [];
    const models = await listAllModels();
    if (disposed) return [];
    return groupCatalogEntries(buildCatalogEntries(models), activeModel);
  }

  async function selectModelByKey(selectionKey, updateGlobal = true) {
    if (disposed || typeof selectionKey !== 'string') return undefined;
    if (selectionKey === '__follow_native__') {
      if (updateGlobal) remember(null);
      return null;
    }
    const offeredRevision = catalogRevision;
    const models = await listAllModels();
    if (disposed) return undefined;
    const entries = buildCatalogEntries(models);
    const hit = entries.find(e => e.key === selectionKey) ||
      entries.find(e => `${e.model.vendor}/${e.model.id}` === selectionKey) ||
      entries.find(e => e.model.id === selectionKey);
    if (!hit) return undefined;
    if (updateGlobal) remember(hit.model, hit.peers, offeredRevision);
    return hit.model;
  }

  function restoreSavedModel(savedSpec) {
    // Paint the saved role immediately. Resolve the API handle only after a user action.
    if (disposed || !savedSpec || typeof savedSpec.id !== 'string' || typeof savedSpec.vendor !== 'string') return false;
    const persona = PROVIDER_DEFS.find(def => def.id === providerForModel(savedSpec))?.persona;
    remember({...savedSpec, isLocalCli: savedSpec.vendor.endsWith('-cli'), persona});
    pendingRestore = savedSpec;
    selectedHandle = undefined;
    return true;
  }

  async function launch(question) {
    if (disposed) return;
    const models = await listAllModels();
    if (disposed) return;
    const saved = selected, nativeId = getRememberedModelId();
    // A fully qualified ID belongs to the named provider. A different vendor
    // may expose the same string as its public model ID.
    const matches = models.filter(model => !needsChoice && nativeId && (nativeId.includes('/') ?
      model.vendor + '/' + model.id === nativeId : model.id === nativeId));
    const matched = saved ? resolveSelection(models) : matches.length === 1 ? matches[0] : undefined;
    const model = matched || await choose(models, false);
    if (!model || disposed) return;
    const answer = openConversation(vscode, model, question, panels, {
      rageMode,
      initialGroups: groupCatalogEntries(buildCatalogEntries(models), model),
      getGroupsForModel,
      resolveByKey: (key, syncGlobal) => selectModelByKey(key, syncGlobal)
    });
    return {answer};
  }

  return {
    async pickModel() { await choose(await listAllModels(), true); return selected; },
    getModel: () => selected,
    refreshRageMode() { for (const panel of panels) panel.refreshRageMode(); },
    followNative: () => remember(null),
    getModelGroups: () => getGroupsForModel(selected),
    selectModelByKey: key => selectModelByKey(key, true),
    restoreSavedModel,
    ask(snapshot) {
      if (disposed || !snapshot?.selections?.length) return Promise.resolve();
      const question = selectionQuestion(snapshot);
      if (openings.has(question)) return openings.get(question);
      // Only serialize choosing a model and opening a tab. Independent tabs can
      // stream at the same time, and repeated clicks cannot duplicate a pending launch.
      const opened = nextOpening.then(() => launch(question));
      const answer = opened.then(result => result?.answer);
      openings.set(question, answer);
      const release = () => openings.delete(question);
      nextOpening = opened.then(release, release);
      return answer;
    },
    dispose() {
      disposed = true;
      changes.dispose();
      for (const panel of panels) panel.dispose();
    }
  };
}

module.exports = {createChat, personaForModel};
