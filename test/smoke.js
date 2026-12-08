/**
 * Smoke test: loads the compiled extension against a stubbed `vscode` module,
 * so the command wiring, log parsing and folded-line jump can be verified
 * without starting an Extension Host.
 */
const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const Module = require('module');

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'pyprint-test-'));

const olderLog = path.join(tmp, 'old_script-1-101010.log');
fs.writeFileSync(olderLog, '[000001] hello\n[pyprint-summary] folded=0 total=1 truncated=0\n');
const newerLog = path.join(tmp, 'train-2-202020.log');
fs.writeFileSync(
  newerLog,
  '[000001] a\n[000002] b\n[000003] c\n[000004] d\n[pyprint-summary] folded=2 total=4 truncated=0\n'
);
const nowSeconds = Date.now() / 1000;
fs.utimesSync(olderLog, nowSeconds - 100, nowSeconds - 100);
fs.utimesSync(newerLog, nowSeconds, nowSeconds);
fs.writeFileSync(path.join(tmp, '_latest.txt'), newerLog);

const opened = [];
const messages = [];
let quickPickIndex = 0;
let statusItem;
const commands = new Map();

const vscodeStub = {
  StatusBarAlignment: { Left: 1, Right: 2 },
  TextEditorRevealType: { InCenter: 2 },
  Uri: { file: (p) => ({ fsPath: p, scheme: 'file' }) },
  Position: class { constructor(line, character) { this.line = line; this.character = character; } },
  Range: class { constructor(start, end) { this.start = start; this.end = end; } },
  Selection: class { constructor(start, end) { this.start = start; this.end = end; } },
  workspace: {
    getConfiguration: (section) => ({
      get: (key, fallback) => {
        if (section === 'pyprint' && key === 'logDir') return tmp;
        if (section === 'pyprint' && key === 'statusBar.enabled') return true;
        return fallback;
      }
    }),
    openTextDocument: async (uri) => ({ uri }),
    onDidChangeConfiguration: () => ({ dispose() {} })
  },
  window: {
    showTextDocument: async (document) => {
      const editor = { selection: null, revealed: null, revealRange(range) { editor.revealed = range; } };
      opened.push({ file: document.uri.fsPath, editor });
      return editor;
    },
    showInformationMessage: async (message) => { messages.push(message); return undefined; },
    showErrorMessage: async (message) => { messages.push(message); return undefined; },
    showQuickPick: async (items) => items[quickPickIndex],
    createStatusBarItem: () => {
      statusItem = {
        text: '', tooltip: '', command: '', visible: false,
        show() { statusItem.visible = true; },
        hide() { statusItem.visible = false; },
        dispose() {}
      };
      return statusItem;
    }
  },
  commands: {
    registerCommand: (id, fn) => { commands.set(id, fn); return { dispose() {} }; },
    executeCommand: async (id, ...args) => {
      const fn = commands.get(id);
      return fn ? fn(...args) : undefined;
    }
  },
  extensions: { getExtension: () => undefined }
};

const originalLoad = Module._load;
Module._load = function (request) {
  if (request === 'vscode') {
    return vscodeStub;
  }
  return originalLoad.apply(this, arguments);
};

const extension = require('../out/extension.js');
const disposable = [];
const activationContext = { subscriptions: disposable, extensionPath: path.join(__dirname, '..') };

async function main() {
  extension.activate(activationContext);

  // Summary parsing
  assert.deepStrictEqual(extension.readSummary(newerLog), { folded: 2, total: 4, truncated: false });
  assert.strictEqual(extension.readSummary(path.join(tmp, 'nope.log')), null);

  // Run listing is newest-first and strips pid/timestamp from the script name
  const runs = extension.listRuns();
  assert.strictEqual(runs.length, 2);
  assert.strictEqual(runs[0].file, newerLog);
  assert.strictEqual(runs[0].script, 'train');

  // All commands are wired
  for (const id of [
    'pyprint.openLatestLog',
    'pyprint.pickLog',
    'pyprint.openLogFolder',
    'pyprint.installHook',
    'pyprint.uninstallHook'
  ]) {
    assert.ok(commands.has(id), `missing command ${id}`);
  }

  // Status bar reflects the newest run
  assert.strictEqual(statusItem.text, '$(output) PyPrint 2/4');
  assert.strictEqual(statusItem.visible, true);

  // Opening the latest log jumps to the first folded line (total - folded = index 2)
  await commands.get('pyprint.openLatestLog')();
  assert.strictEqual(opened.length, 1);
  assert.strictEqual(opened[0].file, newerLog);
  assert.strictEqual(opened[0].editor.selection.start.line, 2);
  assert.ok(opened[0].editor.revealed, 'expected revealRange to be called');

  // QuickPick opens the selected run
  quickPickIndex = 1;
  await commands.get('pyprint.pickLog')();
  assert.strictEqual(opened.length, 2);
  assert.strictEqual(opened[1].file, olderLog);
  assert.strictEqual(opened[1].editor.selection, null, 'no folded lines, no jump');

  // Without a Python interpreter the install command explains itself instead of throwing
  await commands.get('pyprint.installHook')();
  assert.ok(messages.some((m) => m.includes('no active Python interpreter')));

  disposable.forEach((d) => d.dispose && d.dispose());

  console.log('smoke test passed');
}

main().catch((error) => {
  console.error(error);
  process.exitCode = 1;
});
