'use strict';

const {conversationHtml} = require('./conversation-view.cjs');

function personaForModel(model) {
  const fields = [model?.family, model?.id, model?.name].filter(Boolean);
  if (fields.some(field => /(?:^|[^a-z0-9])(?:auto|router)(?:$|[^a-z0-9])/i.test(field))) return null;
  for (const field of fields) {
    if (/(?:^|[^a-z0-9])claude(?=$|[^a-z])/i.test(field)) return 'claude';
    if (/(?:^|[^a-z0-9])gemini(?=$|[^a-z])/i.test(field)) return 'gemini';
    if (/(?:^|[^a-z0-9])(?:codex|(?:chat)?gpt|o[134])(?=$|[^a-z])/i.test(field)) return 'codex';
  }
  return null;
}

function selectionQuestion(selections) {
  const body = selections.length === 1 ? selections[0] :
    selections.map((text, i) => '选区 ' + (i + 1) + '\n' + text).join('\n\n');
  return '帮我看看\n\n' + body;
}

function sameModel(model, saved) {
  return model.id === saved.id && model.vendor === saved.vendor && model.family === saved.family &&
    model.version === saved.version && (model.name || model.id) === saved.name;
}

function openConversation(vscode, model, initialQuestion, panels) {
  const panel = vscode.window.createWebviewPanel('jimi.selectionChat', '帮我看看 · 基米', vscode.ViewColumn.Beside,
    {enableScripts: true, localResourceRoots: []});
  panels.add(panel);
  const messages = [];
  const providerLabel = [model.name || model.id, model.vendor].filter(Boolean).join(' · ');
  let active, closed = false, error = '', refreshTimer;

  function publish() {
    clearTimeout(refreshTimer);
    refreshTimer = undefined;
    if (closed) return;
    const state = {type: 'state', model: providerLabel, busy: !!active, error,
      messages: messages.map(({role, text, notSent}) => notSent ? {role, text, notSent} : {role, text})};
    Promise.resolve(panel.webview.postMessage(state)).catch(() => {});
  }

  function stop() {
    if (!active) return;
    const running = active;
    active = undefined;
    running.cancel.cancel();
    running.cancel.dispose();
    error = '已停止回复。';
    publish();
  }

  async function send(text) {
    if (closed || active || typeof text !== 'string' || !text.trim()) return;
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
        const piece = message.role === 'user' ? vscode.LanguageModelChatMessage.User(message.text) :
          vscode.LanguageModelChatMessage.Assistant(message.text);
        // The catalogue's limit and tokenizer belong to this exact model. Never
        // silently cut a selection or drop earlier successful conversation turns.
        if (message.tokens === undefined) {
          const count = await model.countTokens(piece, token);
          if (active !== run) return;
          message.tokens = count;
        }
        total += message.tokens;
        if (total > model.maxInputTokens) {
          user.notSent = true;
          throw new Error('本次提问和对话记录超过 ' + (model.name || model.id) + ' 的输入上限（' +
            model.maxInputTokens + ' tokens）。请缩小选区，或新开一个较短的对话。');
        }
        request.push(piece);
      }
      const response = await model.sendRequest(request, {}, token);
      if (active !== run) return;
      for await (const chunk of response.text) {
        if (active !== run) break;
        if (!chunk) continue;
        if (!run.answer) {
          run.answer = {role: 'assistant', text: ''};
          messages.push(run.answer);
        }
        run.answer.text += chunk;
        if (!refreshTimer) refreshTimer = setTimeout(publish, 45);
      }
      if (active === run && !run.answer) throw new Error('模型没有返回文本。');
    } catch (failure) {
      if (active === run) {
        error = failure?.message || '模型暂时无法回复。';
      }
    } finally {
      if (active === run) { run.cancel.dispose(); active = undefined; publish(); }
    }
  }

  const listener = panel.webview.onDidReceiveMessage(message => {
    if (message?.type === 'ready') publish();
    if (message?.type === 'stop') stop();
    if (message?.type === 'send') void send(message.text);
  });
  panel.onDidDispose(() => {
    closed = true;
    panels.delete(panel);
    clearTimeout(refreshTimer);
    listener.dispose();
    stop();
  });
  panel.webview.html = conversationHtml(vscode, panel.webview);
  return send(initialQuestion);
}

function createChat(vscode, {onModel = () => {}, getRememberedModelId = () => null} = {}) {
  const panels = new Set();
  const openings = new Map();
  let nextOpening = Promise.resolve();
  let selected = null, needsChoice = false, disposed = false;
  let selectedHandle, selectedPeers = 0, catalogRevision = 0, selectedRevision = 0;

  function remember(model, peers = 1, revision = catalogRevision) {
    if (disposed) return;
    needsChoice = false;
    if (!model && !selected) return;
    selectedHandle = model;
    selectedPeers = model ? peers : 0;
    selectedRevision = revision;
    selected = model ? Object.freeze({id: model.id, name: model.name || model.id, vendor: model.vendor,
      family: model.family, version: model.version, persona: personaForModel(model)}) : null;
    onModel(selected);
  }

  async function choose(models, allowFollow) {
    if (disposed) return;
    if (!models.length) {
      await vscode.window.showInformationMessage('没有可用的语言模型。请先在 VS Code 中配置或登录模型提供商。');
      return;
    }
    // Even when account/group metadata is private, each item carries the exact
    // API handle the user chose. Number identical rows within this catalog only.
    const counts = new Map();
    const indexes = new Map();
    const offeredRevision = catalogRevision;
    const entries = models.map(model => {
      const key = JSON.stringify([model.vendor, model.id, model.family, model.version, model.name || model.id]);
      counts.set(key, (counts.get(key) || 0) + 1);
      return {key, model};
    });
    const items = entries.map(({key, model}) => {
      const peers = counts.get(key), index = (indexes.get(key) || 0) + 1;
      indexes.set(key, index);
      const detail = [model.id, model.family === model.id ? '' : model.family, model.version,
        peers > 1 ? '同名项 ' + index + '/' + peers : ''].filter(Boolean).join(' · ');
      return {label: model.name || model.id, description: model.vendor, detail, model, peers};
    });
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

  function resolveSelection(models) {
    const matches = models.filter(model => sameModel(model, selected));
    if (matches.includes(selectedHandle)) return selectedHandle;
    if (matches.length === 1 && selectedPeers === 1) return matches[0];
    // A fresh API wrapper may be returned by every enumeration. Keep an explicit
    // duplicate's original live handle only while its catalogue remains unchanged.
    if (selectedRevision === catalogRevision && selectedPeers > 1 && matches.length === selectedPeers) return selectedHandle;
  }

  const changes = vscode.lm.onDidChangeChatModels(async () => {
    const revision = ++catalogRevision;
    const previous = selected;
    if (!previous) return;
    try {
      const models = await vscode.lm.selectChatModels();
      if (disposed || selected !== previous || revision !== catalogRevision) return;
      const handle = resolveSelection(models);
      if (handle) {
        selectedHandle = handle;
        selectedRevision = revision;
        selectedPeers = models.filter(model => sameModel(model, previous)).length;
      } else { remember(null); needsChoice = true; }
    } catch { /* A transient catalogue failure is checked again when the user asks. */ }
  });

  async function launch(question) {
    if (disposed) return;
    const models = await vscode.lm.selectChatModels();
    if (disposed) return;
    const saved = selected, nativeId = getRememberedModelId();
    // A fully qualified ID belongs to the named provider. A different vendor
    // may expose the same string as its public model ID.
    const matches = models.filter(model => !needsChoice && nativeId && (nativeId.includes('/') ?
        model.vendor + '/' + model.id === nativeId : model.id === nativeId));
    const matched = saved ? resolveSelection(models) : matches.length === 1 ? matches[0] : undefined;
    const model = matched || await choose(models, false);
    if (!model || disposed) return;
    return {answer: openConversation(vscode, model, question, panels)};
  }

  return {
    async pickModel() { await choose(await vscode.lm.selectChatModels(), true); return selected; },
    getModel: () => selected, followNative: () => remember(null),
    ask(snapshot) {
      if (disposed || !snapshot?.selections?.length) return Promise.resolve();
      const question = selectionQuestion(snapshot.selections);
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
