'use strict';

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');

function findPythonWithPySide6() {
  const windows = process.platform === 'win32';
  const candidates = new Set();
  const options = { encoding: 'utf8', timeout: 8000, windowsHide: true };
  const add = value => { if (value && value.trim()) candidates.add(value.trim()); };

  add(process.env.CLAUDE_OBSERVER_PYTHON);
  if (process.env.VIRTUAL_ENV) add(path.join(process.env.VIRTUAL_ENV, windows ? 'Scripts/python.exe' : 'bin/python'));
  if (process.env.CONDA_PREFIX) add(path.join(process.env.CONDA_PREFIX, windows ? 'python.exe' : 'bin/python'));

  const found = spawnSync(windows ? 'where.exe' : 'which', [windows ? 'python' : 'python3'], options);
  if (found.status === 0) found.stdout.split(/\r?\n/).forEach(add);
  if (windows) {
    const launcher = spawnSync('py', ['-3', '-c', 'import sys; print(sys.executable)'], options);
    if (launcher.status === 0) add(launcher.stdout);
    for (const dirname of ['miniconda3', 'anaconda3']) add(path.join(os.homedir(), dirname, 'python.exe'));
  }

  const probe = 'import PySide6; from PySide6 import QtWidgets, QtGui, QtCore; from PySide6.QtQml import QJSEngine; print(PySide6.__version__)';
  for (const candidate of candidates) {
    const python = path.resolve(candidate);
    if (!fs.existsSync(python)) continue;
    const result = spawnSync(python, ['-c', probe], options);
    if (result.status === 0) {
      const sibling = path.join(path.dirname(python), 'pythonw.exe');
      return { python, pythonw: windows && fs.existsSync(sibling) ? sibling : python, pysideVersion: result.stdout.trim() };
    }
  }
  return null;
}

module.exports = { findPythonWithPySide6 };
