'use strict';

const OPEN_CHAT = 'workbench.action.chat.open';
const OPEN_MODEL_PICKER = 'workbench.action.chat.openModelPicker';
const NEW_CHAT_TO_SIDE = 'workbench.action.openChatToSide';
const NEW_CHAT_EDITOR = 'workbench.action.openChat';

function personaForModel(model) {
  // Provider IDs can name a gateway (Copilot, OpenRouter, Ollama) that serves many families.
  const fields = [model?.family, model?.id, model?.name].filter(Boolean);
  if (fields.some(field => /(?:^|[^a-z0-9])(?:auto|router)(?:$|[^a-z0-9])/i.test(field))) return null;
  for (const field of fields) {
    if (/(?:^|[^a-z0-9])claude(?=$|[^a-z])/i.test(field)) return 'claude';
    if (/(?:^|[^a-z0-9])gemini(?=$|[^a-z])/i.test(field)) return 'gemini';
    if (/(?:^|[^a-z0-9])(?:codex|(?:chat)?gpt|o[134])(?=$|[^a-z])/i.test(field)) return 'codex';
  }
  return null;
}

function selectorFor({ id, vendor, family, version }) {
  // These are the public selector fields understood by the 1.135 chat command.
  return { id, vendor, family, version };
}

function workbenchRange(range) {
  const { start, end } = range || {};
  if (!start || !end || ![start.line, start.character, end.line, end.character]
    .every(value => Number.isSafeInteger(value) && value >= 0)) return undefined;
  if (end.line < start.line || (end.line === start.line && end.character <= start.character)) return undefined;
  return { startLineNumber: start.line + 1, startColumn: start.character + 1,
    endLineNumber: end.line + 1, endColumn: end.character + 1 };
}

function createChat(vscode, { onModel = () => {} } = {}) {
  let selected = null;
  let disposed = false;
  let checking = false;
  let previousDraft = Promise.resolve();
  const draftTabs = new WeakSet();

  function remember(model) {
    if (disposed || model === selected) return;
    selected = model;
    onModel(model);
  }

  // A directory change can remove a model. It does not say which native chat model is active.
  const changes = vscode.lm.onDidChangeChatModels(async () => {
    if (!selected || checking) return;
    const prior = selected;
    checking = true;
    try {
      const matches = await vscode.lm.selectChatModels(selectorFor(prior));
      if (selected === prior && matches.length !== 1) remember(null);
    } catch {
      // A provider can be temporarily offline. ask() checks again before opening a draft.
    } finally {
      checking = false;
    }
  });

  async function pickModel() {
    let models;
    try {
      models = await vscode.lm.selectChatModels();
    } catch {
      models = [];
    }
    if (disposed) return null;

    // Multiple endpoint groups may expose identical selectors. Only the native picker
    // can distinguish those groups, since their identifiers are private to the workbench.
    const counts = new Map();
    const entries = models.map(model => {
      const key = JSON.stringify(selectorFor(model));
      counts.set(key, (counts.get(key) || 0) + 1);
      return { key, model };
    });
    const items = entries.filter(entry => counts.get(entry.key) === 1).map(({ model }) => ({
      label: model.name || model.id,
      description: model.vendor,
      detail: [model.id, model.version].filter(Boolean).join(' · '),
      model
    }));
    const native = { label: '打开原生模型选择器', detail: '后续草稿沿用 Chat 的模型设置' };
    const follow = { label: '沿用原生 Chat 设置' };
    if (!items.length) {
      remember(null);
      const action = await vscode.window.showInformationMessage(
        '当前没有可单独指定给本入口的模型。仍可在原生 Chat 中选择模型并发送草稿。', native.label);
      if (action === native.label && !disposed) {
        await vscode.commands.executeCommand(OPEN_CHAT);
        await vscode.commands.executeCommand(OPEN_MODEL_PICKER);
      }
      return selected;
    }
    const pick = await vscode.window.showQuickPick([...items, follow, native], {
      title: '选择助手入口模型',
      matchOnDescription: true,
      matchOnDetail: true
    });
    if (!pick || disposed) return selected;

    if (pick === native) {
      await vscode.commands.executeCommand(OPEN_CHAT);
      await vscode.commands.executeCommand(OPEN_MODEL_PICKER);
      remember(null);
    } else if (pick === follow) {
      remember(null);
    } else {
      const model = pick.model;
      const selector = selectorFor(model);
      remember(Object.freeze({ ...selector, name: model.name || model.id, persona: personaForModel(model) }));
    }
    return selected;
  }

  async function openDraft({ query, uri, range, toolIds, truncated, dirty }) {
    if (disposed) return;
    const draft = { query, isPartialQuery: true };
    const attachment = workbenchRange(range);
    if (uri && attachment && !truncated && !dirty && uri.scheme !== 'untitled') {
      draft.attachFiles = [{ uri, range: attachment }];
    }
    if (toolIds?.length) draft.toolIds = toolIds;
    const model = selected;
    if (model) {
      const selector = selectorFor(model);
      const matches = await vscode.lm.selectChatModels(selector);
      if (selected !== model || matches.length !== 1) {
        if (selected === model) remember(null);
        throw new Error('助手入口模型已变化，请重新选择模型后打开草稿。');
      }
      draft.modelSelector = selector;
    }
    if (disposed) return;
    // chat.open with a partial query replaces its target's existing input.
    // Use a fresh pinned editor and keep the user's code and other chat drafts in place.
    const groups = vscode.window.tabGroups;
    const oldTabs = new Set(groups.all.flatMap(group => group.tabs));
    const newEditor = draftTabs.has(groups.activeTabGroup.activeTab) ? NEW_CHAT_EDITOR : NEW_CHAT_TO_SIDE;
    await vscode.commands.executeCommand(newEditor);
    const tab = groups.activeTabGroup.activeTab;
    if (!tab || oldTabs.has(tab)) throw new Error('未打开新的聊天标签，原有草稿已保留。');
    draftTabs.add(tab);
    if (!disposed) await vscode.commands.executeCommand(OPEN_CHAT, draft);
  }

  return {
    pickModel, getModel: () => selected, followNative: () => remember(null),
    ask(input) {
      // Opening a tab and targeting its input are two workbench commands.
      const pending = previousDraft.then(() => openDraft(input));
      previousDraft = pending.catch(() => {});
      return pending;
    },
    dispose() {
      disposed = true;
      changes.dispose();
    }
  };
}

module.exports = { createChat, personaForModel };
