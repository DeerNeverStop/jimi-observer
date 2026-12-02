'use strict';

const fs = require('node:fs');
const path = require('node:path');
const { randomUUID } = require('node:crypto');

const proofKey = 'nativePanelProfileProof';
const panelKey = 'chat.currentLanguageModel.panel';
const databaseName = 'state.vscdb';
const databaseFiles = new Set([databaseName, databaseName + '-journal', databaseName + '-wal']);

// 1.135 gives extensions the default profile's globalStorageHome, even for a named profile.
// globalState, on the other hand, is scoped to the active profile. A fresh window stamp
// proves the file belongs to this window even if a user previously cloned a profile.
function readPreference(file, extensionId, profileId, stamp) {
  const { DatabaseSync } = require('node:sqlite');
  const db = new DatabaseSync(file, { readOnly: true });
  try {
    const row = db.prepare('SELECT json_extract(CAST(value AS TEXT), ?) AS proof FROM ItemTable WHERE key = ?')
      .get('$.' + proofKey, extensionId);
    const proof = JSON.parse(row?.proof ?? 'null');
    if (proof?.id !== profileId || !Array.isArray(proof.windows) || !proof.windows.includes(stamp)) return null;
    // Read the explicit local panel preference only. Targeted sessions can use independent
    // pools. The extension API doesn't identify which of those sessions the user is viewing.
    const rows = db.prepare('SELECT key, CAST(value AS TEXT) AS value FROM ItemTable WHERE key IN (?, ?)')
      .all(panelKey, panelKey + '.isDefault');
    const values = new Map(rows.map(r => [r.key, r.value]));
    if (['true', '1'].includes(values.get(panelKey + '.isDefault'))) return null;
    const id = values.get(panelKey)?.trim();
    return id && id.length <= 300 && !/[\u0000-\u001f]/.test(id) ? id : null;
  } finally { db.close(); }
}

function watchNativeModel(vscode, context, onChange) {
  const uri = context.globalStorageUri;
  const local = uri && ['file', 'vscode-userdata'].includes(uri.scheme) && !uri.authority &&
    !vscode.env.remoteName && vscode.env.uiKind !== vscode.UIKind?.Web;
  const storage = local ? path.dirname(uri.fsPath) : null;
  const extensionId = context.extension.id;
  const stamp = randomUUID();
  let visible = false, disposed = false, watcher, timer;
  let previous, lastRead = 0, generation = 0, pendingProof;

  function active() { return !disposed && visible && vscode.window.state.focused && storage; }

  function publish(value) {
    if (value !== previous) { previous = value; onChange(value); }
  }

  async function refresh() {
    timer = undefined;
    if (!active()) return;
    const started = generation;
    lastRead = Date.now();
    try {
      let proof = context.globalState.get(proofKey);
      if (!Array.isArray(proof?.windows) || !proof.windows.includes(stamp)) {
        // Keep a bounded set for simultaneous windows. Re-read the active profile's
        // memento after writes, as another window may have initialized it first.
        if (!pendingProof) {
          const windows = Array.isArray(proof?.windows) ? proof.windows.slice(-7) : [];
          const id = typeof proof?.id === 'string' ? proof.id : randomUUID();
          pendingProof = context.globalState.update(proofKey, { id, windows: [...windows, stamp] })
            .finally(() => { pendingProof = undefined; });
        }
        await pendingProof;
        if (!active() || started !== generation) return;
        proof = context.globalState.get(proofKey);
      }
      if (!proof?.windows?.includes(stamp)) { publish(null); return; }
      const result = readPreference(path.join(storage, databaseName), extensionId, proof.id, stamp);
      if (active() && started === generation) publish(result);
    } catch {
      if (active() && started === generation) publish(null);
    }
  }

  function schedule() {
    if (!active() || timer) return;
    // A SQLite transaction can notify several times. A sustained stream of unrelated
    // writes can cause at most one indexed read every two seconds, with no idle timer.
    timer = setTimeout(refresh, Math.max(160, 2000 - (Date.now() - lastRead)));
    timer.unref?.();
  }

  function update() {
    generation++;
    clearTimeout(timer);
    timer = undefined;
    watcher?.close();
    watcher = undefined;
    if (!active()) return;
    try {
      // First-run profiles may create globalStorage after extension activation.
      const exists = fs.existsSync(storage);
      watcher = fs.watch(exists ? storage : path.dirname(storage), { persistent: false }, (_, file) => {
        if (!exists && (!file || file === path.basename(storage))) { update(); return; }
        if (exists && (!file || databaseFiles.has(String(file)))) schedule();
      });
      watcher.on('error', () => { watcher?.close(); watcher = undefined; });
    } catch { /* A later focus/visibility change can retry an inaccessible profile. */ }
    schedule();
  }

  const focus = vscode.window.onDidChangeWindowState(update);
  return {
    setVisible(next) { if (visible !== Boolean(next)) { visible = Boolean(next); update(); } },
    dispose() { disposed = true; focus.dispose(); update(); },
  };
}

module.exports = { watchNativeModel, readPreference };
