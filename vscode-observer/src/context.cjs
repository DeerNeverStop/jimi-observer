'use strict';

const path = require('node:path');
const maxSelectionLength = 32768;

// A workspace-relative name gives the model context. Never send an absolute path, which may
// contain the user's account name: outside a workspace only the file name is used.
function fileLabel(vscode, document) {
  const uri = document.uri;
  if (!uri) return '';
  let relative = '';
  try { relative = vscode.workspace?.asRelativePath?.(uri, false) || ''; } catch {}
  if (relative && !path.isAbsolute(relative) && !path.win32.isAbsolute(relative) && !/^[a-z][\w+.-]*:/i.test(relative)) return relative;
  return path.posix.basename(uri.path || '') || path.basename(uri.fsPath || '');
}

// Report 1-based lines; a selection that ends at the start of a line does not include that line.
const lineSpan = range => [range.start.line + 1,
  range.end.line + (range.end.character === 0 && range.end.line > range.start.line ? 0 : 1)];

function captureSelection(vscode) {
  const editor = vscode.window.activeTextEditor;
  if (!editor) return null;
  const ranges = editor.selections.filter(range => !range.isEmpty).sort((a, b) => a.start.compareTo(b.start));
  if (!ranges.length) return null;

  const selected = [];
  for (const range of ranges) {
    const previous = selected.at(-1);
    if (previous && previous.end.isAfter(range.start)) selected[selected.length - 1] = previous.union(range);
    else selected.push(range);
  }
  const document = editor.document;
  const length = selected.reduce((sum, range) => sum + document.offsetAt(range.end) - document.offsetAt(range.start), 0);
  if (length > maxSelectionLength) throw new Error('所选文本超过 32,768 个 UTF-16 代码单元。请缩小选区后再点「帮我看看」。');
  const snapshot = { selections: selected.map(range => document.getText(range)) };
  const file = fileLabel(vscode, document);
  if (file) snapshot.file = file;
  if (typeof document.languageId === 'string' && document.languageId) snapshot.languageId = document.languageId;
  if (selected.every(range => Number.isInteger(range.start.line) && Number.isInteger(range.end.line))) {
    snapshot.lines = selected.map(lineSpan);
  }
  return snapshot;
}

module.exports = { captureSelection };
