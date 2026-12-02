'use strict';

const path = require('node:path');

const labels = {
  selection: '解释选区', debug: '分析断点', function: '问当前函数', none: '请先打开代码文件',
};
const codeBudget = 7500;
const maxLines = 80;

function pausedFrame(vscode) {
  const frame = vscode.debug.activeStackItem;
  return Number.isInteger(frame?.frameId) && frame.session?.id && Number.isInteger(frame.threadId) ? frame : undefined;
}

function activeAction(vscode) {
  const editor = vscode.window.activeTextEditor;
  let kind = 'none';
  if (editor && !editor.selection.isEmpty) kind = 'selection';
  else if (pausedFrame(vscode)) kind = 'debug';
  else if (editor) kind = 'function';
  return { kind, label: labels[kind] };
}

function limited(promise, millis, message) {
  let timer;
  return Promise.race([
    promise, new Promise((_, reject) => { timer = setTimeout(() => reject(new Error(message)), millis); }),
  ]).finally(() => clearTimeout(timer));
}

function around(vscode, document, line, radius) {
  const first = Math.max(0, line - radius);
  const last = Math.min(document.lineCount - 1, line + radius);
  return new vscode.Range(first, 0, last, document.lineAt(last).range.end.character);
}

// Read short slices from the editor buffer, including unsaved changes and partial first/last lines.
function excerpt(vscode, document, range) {
  const lines = [];
  const last = range.end.line > range.start.line && range.end.character === 0 ? range.end.line - 1 : range.end.line;
  let available = codeBudget;
  let shortened = false;
  for (let line = range.start.line; line <= last && lines.length < maxLines && available > 16; line++) {
    const start = line === range.start.line ? range.start.character : 0;
    const end = line === range.end.line ? range.end.character : document.lineAt(line).range.end.character;
    const prefix = (line + 1) + ' | ';
    const width = Math.min(end - start, available - prefix.length - 2, 700);
    const clipped = width < end - start;
    const text = prefix + document.getText(new vscode.Range(line, start, line, start + width)) + (clipped ? '…' : '');
    shortened ||= clipped;
    available -= text.length + 1;
    lines.push(text);
  }
  shortened ||= lines.length < last - range.start.line + 1;
  if (shortened) lines.push('（代码节选有省略）');
  return {text: lines.join('\n'), shortened};
}

function documentName(vscode, document) {
  return String(vscode.workspace.asRelativePath(document.uri)).slice(0, 320);
}

function closestFunction(vscode, symbols, document, position) {
  const functionKinds = [vscode.SymbolKind.Function, vscode.SymbolKind.Method, vscode.SymbolKind.Constructor];
  let closest;
  function visit(symbol) {
    const uri = symbol.location?.uri;
    if (uri && uri.toString() !== document.uri.toString()) return;
    const range = symbol.range ?? symbol.location?.range;
    if (range?.contains(position) && functionKinds.includes(symbol.kind) &&
        (!closest || closest.range.contains(range))) closest = { range, name: symbol.name };
    for (const child of symbol.children ?? []) visit(child);
  }
  for (const symbol of symbols ?? []) visit(symbol);
  return closest;
}

async function captureCode(vscode, kind) {
  const editor = vscode.window.activeTextEditor;
  if (!editor) throw new Error('请先打开一个代码文件。');
  const { document, selection } = editor;
  const position = selection.active;
  let range = selection;
  let label = labels[kind];
  let question = '解释所选代码的作用、输入和输出，引用具体行号。';
  if (kind === 'selection') {
    if (selection.isEmpty) throw new Error('选区已取消。请重新选中代码。');
  } else {
    const version = document.version;
    const symbols = await limited(vscode.commands.executeCommand('vscode.executeDocumentSymbolProvider', document.uri),
      1800, '等待代码符号超时。').catch(() => []);
    if (document.isClosed || document.version !== version) throw new Error('代码刚刚发生变化，请再点一次。');
    const fn = closestFunction(vscode, symbols, document, position);
    range = fn?.range ?? around(vscode, document, position.line, 12);
    if (fn) {
      question = '结合代码解释函数 ' + String(fn.name).slice(0, 160) + ' 的职责、执行路径和边界情况，引用具体行号。';
      if (range.end.line - range.start.line >= maxLines) range = range.intersection(around(vscode, document, position.line, 30));
    } else {
      label = '解释光标附近代码';
      question = '解释光标附近这段代码的作用和执行顺序，引用具体行号。';
    }
  }
  const source = documentName(vscode, document) + (document.isDirty ? '（编辑器中未保存的版本）' : '');
  const sample = excerpt(vscode, document, range);
  return { kind, label, uri: document.uri, range, truncated: sample.shortened, dirty: document.isDirty,
    query: [question, '文件 ' + source, sample.text].join('\n\n') };
}

function scalarText(variable) {
  if (!variable || variable.variablesReference !== 0 || variable.presentationHint?.lazy ||
      variable.presentationHint?.kind === 'method' || typeof variable.value !== 'string') return undefined;
  if (!variable.name || /password|passwd|secret|token|api[_-]?key|authorization|credential/i.test(variable.name)) return undefined;
  return String(variable.name).slice(0, 60) + ' = ' + variable.value.replace(/[\r\n]+/g, ' ').slice(0, 100);
}

async function captureDebug(vscode) {
  const frame = pausedFrame(vscode);
  if (!frame) throw new Error('调试器已恢复运行或尚未暂停。请在断点暂停后再点一次。');
  let changed = false;
  const fits = current => current?.session?.id === frame.session.id && current.frameId === frame.frameId &&
    current.threadId === frame.threadId;
  const listener = vscode.debug.onDidChangeActiveStackItem(item => { if (!fits(item)) changed = true; });
  const ensureCurrent = () => {
    if (changed || !fits(pausedFrame(vscode))) throw new Error('调试现场已变化，请在目标栈帧重新点击。');
  };
  const request = async (command, args) => {
    ensureCurrent();
    const result = await limited(frame.session.customRequest(command, args), 1500, '调试器响应超时。');
    ensureCurrent();
    return result;
  };
  try {
    let stack;
    try { stack = (await request('stackTrace', { threadId: frame.threadId, startFrame: 0, levels: 32 })).stackFrames; }
    catch { ensureCurrent(); throw new Error('这个调试器暂时无法提供暂停时的调用栈。'); }
    if (!Array.isArray(stack) || !stack.length) throw new Error('调试器没有返回暂停时的栈帧。');
    const index = stack.findIndex(item => item.id === frame.frameId);
    const selected = stack[index];
    const start = Math.max(0, index - 2);
    const trace = stack.slice(start, start + 5).map(item => {
      const name = String(item.name ?? '?').slice(0, 100);
      const file = String(item.source?.name ?? path.basename(item.source?.path || '')).slice(0, 120);
      return (item.id === frame.frameId ? '→ ' : '  ') + name + (file ? '  ' + file + ':' + item.line : '');
    });
    const locals = [];
    try {
      const { scopes = [] } = await request('scopes', { frameId: frame.frameId });
      const local = scopes.filter(s => !s.expensive && s.variablesReference &&
        (/^(locals|arguments)$/i.test(s.presentationHint ?? '') || /^(local|locals|arguments|本地|局部变量|参数)$/i.test(s.name)));
      for (const scope of local.slice(0, 2)) {
        const { variables = [] } = await request('variables', { variablesReference: scope.variablesReference, start: 0, count: 12 });
        for (const variable of variables.slice(0, 12)) {
          const value = scalarText(variable);
          if (value && locals.length < 8) locals.push(value);
        }
      }
    } catch { ensureCurrent(); }
    let document, range;
    if (selected?.source && Number.isInteger(selected.line) && selected.line > 0) {
      try {
        // VS Code resolves both ordinary file paths and adapter-provided virtual sources.
        const uri = vscode.debug.asDebugSourceUri(selected.source, frame.session);
        document = await limited(vscode.workspace.openTextDocument(uri), 1200, '等待源码超时。');
        if (selected.line <= document.lineCount) range = around(vscode, document, selected.line - 1, 8);
      } catch { ensureCurrent(); }
    }
    ensureCurrent();
    const query = ['根据本次暂停快照分析当前栈帧，引用观察到的源码行和变量，给出下一步验证方法。',
      '当前帧 ' + (selected ? String(selected.name).slice(0, 100) : '#' + frame.frameId) +
        '，线程 ' + frame.threadId + '\n' + trace.join('\n'),
      '局部变量节选\n' + (locals.join('\n') || '当前帧没有可显示的标量。')];
    const sample = document && range ? excerpt(vscode, document, range) : null;
    if (sample) query.push('编辑器源码 ' + documentName(vscode, document) +
      (document.isDirty ? '（未保存，运行中的程序可能使用另一个版本）' : '') + '\n' + sample.text);
    return { kind: 'debug', label: labels.debug, query: query.join('\n\n'), uri: range && document.uri, range,
      truncated: sample?.shortened, dirty: document?.isDirty };
  } finally { listener.dispose(); }
}

async function captureContext(vscode, action = activeAction(vscode)) {
  const kind = typeof action === 'string' ? action : action.kind;
  if (kind === 'debug') return captureDebug(vscode);
  if (kind === 'function' || kind === 'selection') return captureCode(vscode, kind);
  throw new Error('请先打开代码文件，或让调试器在断点暂停。');
}

module.exports = { activeAction, captureContext };
