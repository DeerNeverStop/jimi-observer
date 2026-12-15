'use strict';

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');

// Exit 3 marks a working Python that lacks a usable PySide6 (store aliases and broken paths fail differently).
const PROBE = [
  'import sys',
  'try:',
  '    import PySide6; from PySide6 import QtWidgets, QtGui, QtCore; from PySide6.QtQml import QJSEngine',
  'except Exception:',
  '    sys.exit(3)',
  'print(PySide6.__version__)'
].join('\n');

// `missing` collects interpreters that run but cannot import PySide6, for pyside6InstallHint().
function findPythonWithPySide6(missing = []) {
  const windows = process.platform === 'win32';
  const tried = new Set();
  const options = { encoding: 'utf8', timeout: 8000, windowsHide: true };

  // Run the comparatively expensive platform discovery only if explicit interpreters failed.
  function* candidates() {
    yield process.env.CLAUDE_OBSERVER_PYTHON;
    if (process.env.VIRTUAL_ENV) yield path.join(process.env.VIRTUAL_ENV, windows ? 'Scripts/python.exe' : 'bin/python');
    if (process.env.CONDA_PREFIX) yield path.join(process.env.CONDA_PREFIX, windows ? 'python.exe' : 'bin/python');

    const found = spawnSync(windows ? 'where.exe' : 'which', [windows ? 'python' : 'python3'], options);
    if (found.status === 0) yield* found.stdout.split(/\r?\n/);
    if (!windows) return;
    const launcher = spawnSync('py', ['-3', '-X', 'utf8', '-c', 'import sys; print(sys.executable)'], options);
    if (launcher.status === 0) yield launcher.stdout;
    for (const dirname of ['miniconda3', 'anaconda3']) yield path.join(os.homedir(), dirname, 'python.exe');
  }

  for (const candidate of candidates()) {
    if (!candidate?.trim()) continue;
    const python = path.resolve(candidate.trim());
    const key = windows ? python.toLowerCase() : python;
    if (tried.has(key) || !fs.existsSync(python)) continue;
    tried.add(key);
    const result = spawnSync(python, ['-c', PROBE], options);
    if (result.status === 0) {
      const sibling = path.join(path.dirname(python), 'pythonw.exe');
      return { python, pythonw: windows && fs.existsSync(sibling) ? sibling : python, pysideVersion: result.stdout.trim() };
    }
    if (result.status === 3 && !missing.includes(python)) missing.push(python);
  }
  return null;
}

// Chinese guidance with the exact command for the interpreter that was found.
function pyside6InstallHint(missing = []) {
  const lines = ['未找到已安装 PySide6 的 Python 3，Claude 娘挂件需要它来显示。'];
  if (missing.length) {
    lines.push(`已找到 Python：${missing[0]}（缺少 PySide6）`, '请打开“命令提示符”运行下面这一行，完成后重新运行安装：');
    lines.push(`  "${missing[0]}" -m pip install PySide6-Essentials`);
  } else {
    lines.push('请先从 https://www.python.org/downloads/ 安装 Python 3（安装时勾选 “Add python.exe to PATH”），');
    lines.push('再打开“命令提示符”运行下面这一行，完成后重新运行安装：', '  python -m pip install PySide6-Essentials');
  }
  lines.push('如果电脑上有多个 Python，可设置环境变量 CLAUDE_OBSERVER_PYTHON 指向要使用的 python.exe。');
  return lines.join('\n');
}

module.exports = { findPythonWithPySide6, pyside6InstallHint };
