'use strict';

const maxSelectionLength = 32768;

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
  return { selections: selected.map(range => document.getText(range)) };
}

module.exports = { captureSelection };
