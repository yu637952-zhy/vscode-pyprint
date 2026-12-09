/**
 * Smoke test: loads the compiled extension against a stubbed `vscode` module,
 * so command wiring, log parsing, the folded-line jump, the large-file excerpt
 * window and the log search can all be verified without an Extension Host.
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
const newerBody = ['[000001] a', '[000002] b', '[000003] c', '[000004] d'];
fs.writeFileSync(newerLog, `${newerBody.join('\n')}\n[pyprint-summary] folded=2 total=4 truncated=0\n`);

const wideLog = path.join(tmp, 'wide-3-303030.log');
const wideLine = `[000001] ${'x'.repeat(500)}`;
fs.writeFileSync(wideLog, `${wideLine}\n[pyprint-summary] folded=0 total=1 truncated=0\n`);

const nowSeconds = Date.now() / 1000;
fs.utimesSync(wideLog, nowSeconds - 200, nowSeconds - 200);
fs.utimesSync(olderLog, nowSeconds - 100, nowSeconds - 100);
fs.utimesSync(newerLog, nowSeconds, nowSeconds);

const config = { logDir: tmp, 'statusBar.enabled': true, largeFileThresholdMB: 40 };
const opened = [];
const messages = [];
const external = [];
const providers = new Map();
let quickPickIndex = 0;
let inputBoxAnswer;
let statusItem;
const commands = new Map();

const vscodeStub = {
  StatusBarAlignment: { Left: 1, Right: 2 },
  TextEditorRevealType: { InCenter: 2 },
  ProgressLocation: { Notification: 15 },
  Uri: {
    file: (p) => ({ scheme: 'file', fsPath: p, path: p, query: '', toString: () => `file:${p}` }),
    from: (parts) => ({
      scheme: parts.scheme,
      fsPath: parts.path,
      path: parts.path,
      query: parts.query ?? '',
      toString: () => `${parts.scheme}:${parts.path}?${parts.query ?? ''}`
    })
  },
  Position: class { constructor(line, character) { this.line = line; this.character = character; } },
  Range: class { constructor(start, end) { this.start = start; this.end = end; } },
  Selection: class { constructor(start, end) { this.start = start; this.end = end; } },
  workspace: {
    getConfiguration: (section) => ({
      get: (key, fallback) => (section === 'pyprint' && key in config ? config[key] : fallback)
    }),
    openTextDocument: async (uri) => ({ uri }),
    registerTextDocumentContentProvider: (scheme, provider) => {
      providers.set(scheme, provider);
      return { dispose() {} };
    },
    onDidChangeConfiguration: () => ({ dispose() {} })
  },
  window: {
    showTextDocument: async (document) => {
      const editor = { selection: null, revealed: null, revealRange(range) { editor.revealed = range; } };
      opened.push({ uri: document.uri, editor });
      return editor;
    },
    showInformationMessage: async (message) => { messages.push(message); return undefined; },
    showErrorMessage: async (message) => { messages.push(message); return undefined; },
    showQuickPick: async (items) => items[Math.min(quickPickIndex, items.length - 1)],
    showInputBox: async () => inputBoxAnswer,
    withProgress: async (_options, task) => task(),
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
  env: {
    openExternal: async (uri) => { external.push(uri.fsPath); return true; }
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

function excerptContent(record) {
  const scheme = record.uri.scheme;
  const provider = providers.get(scheme);
  assert.ok(provider, `no provider registered for ${scheme}`);
  return provider.provideTextDocumentContent(record.uri);
}

async function main() {
  const extension = require('../out/extension.js');
  const disposable = [];
  extension.activate({ subscriptions: disposable, extensionPath: path.join(__dirname, '..') });

  // Summary parsing
  assert.deepStrictEqual(extension.readSummary(newerLog), { folded: 2, total: 4, truncated: false });
  assert.strictEqual(extension.readSummary(path.join(tmp, 'nope.log')), null);

  // Run listing is newest-first and strips pid/timestamp from the script name
  const runs = extension.listRuns();
  assert.strictEqual(runs.length, 3);
  assert.deepStrictEqual(runs.map((run) => run.script), ['train', 'old_script', 'wide']);

  // Every command is wired
  for (const id of [
    'pyprint.openLatestLog',
    'pyprint.pickLog',
    'pyprint.searchLog',
    'pyprint.jumpToLine',
    'pyprint.openSystemApp',
    'pyprint.openLogFolder',
    'pyprint.installHook',
    'pyprint.uninstallHook'
  ]) {
    assert.ok(commands.has(id), `missing command ${id}`);
  }

  // Status bar reflects the newest run
  assert.strictEqual(statusItem.text, '$(output) PyPrint 2/4');
  assert.strictEqual(statusItem.visible, true);

  // Small log: real file, jumped to the first folded line (total - folded = 2)
  assert.strictEqual(extension.firstFoldedLine(runs[0]), 2);
  await commands.get('pyprint.openLatestLog')();
  assert.strictEqual(opened.length, 1);
  assert.strictEqual(opened[0].uri.scheme, 'file');
  assert.strictEqual(opened[0].uri.fsPath, newerLog);
  assert.strictEqual(opened[0].editor.selection.start.line, 2);

  // QuickPick opens the selected run
  quickPickIndex = 1;
  await commands.get('pyprint.pickLog')();
  assert.strictEqual(opened.length, 2);
  assert.strictEqual(opened[1].uri.fsPath, olderLog);
  assert.strictEqual(opened[1].editor.selection, null, 'no folded lines, no jump');

  // Large log: served as a virtual document window instead of failing at 50 MB
  config.largeFileThresholdMB = 0.000001;
  await commands.get('pyprint.openLatestLog')();
  assert.strictEqual(opened.length, 3);
  assert.strictEqual(opened[2].uri.scheme, 'pyprint-log');
  const excerpt = excerptContent(opened[2]);
  assert.ok(excerpt.includes('# lines 1-4 of 4 · folded 2'), excerpt.split('\n')[0]);
  assert.ok(excerpt.includes(`# full log: ${newerLog}`));
  assert.ok(excerpt.includes('[000004] d'), 'excerpt keeps the numbered log lines');
  assert.ok(messages.some((m) => m.includes('too large for the editor')));

  // Jump to a line in the same large log
  inputBoxAnswer = '4';
  await commands.get('pyprint.jumpToLine')();
  assert.strictEqual(opened.length, 4);
  assert.strictEqual(opened[3].uri.scheme, 'pyprint-log');
  assert.ok(opened[3].uri.query.includes('start=0'));

  // Search finds hits and opens the window around the selected one
  inputBoxAnswer = 'C';         // case-insensitive match on '[000003] c'
  await commands.get('pyprint.searchLog')();
  assert.strictEqual(providers.size, 1, 'only the excerpt scheme should be registered');
  assert.strictEqual(opened.length, 5);
  assert.strictEqual(opened[4].uri.scheme, 'pyprint-log');
  assert.ok(excerptContent(opened[4]).includes('[000003] c'));

  // Search/report when nothing matches
  inputBoxAnswer = 'not-there';
  const before = opened.length;
  await commands.get('pyprint.searchLog')();
  assert.strictEqual(opened.length, before);
  assert.ok(messages.some((m) => m.includes('not found')));

  // Streaming helpers work directly on a large-ish log with long lines
  const wide = await extension.readExcerpt(wideLog, 0, 10, 100);
  assert.strictEqual(wide.lines.length, 1);
  assert.ok(wide.lines[0].includes('… (+'), 'wide lines are trimmed in the window');
  const beyond = await extension.readExcerpt(wideLog, 99, 10, 100);
  assert.deepStrictEqual(beyond.lines, []);

  const hits = await extension.searchLog(wideLog, 'XXXX', 5, 60);
  assert.strictEqual(hits.length, 1);
  assert.strictEqual(hits[0].line, 1);
  assert.ok(hits[0].text.length < wideLine.length, 'search hit text is trimmed');

  // System-app fallback
  await commands.get('pyprint.openSystemApp')();
  assert.deepStrictEqual(external, [newerLog]);

  // Without a Python interpreter the install command explains itself instead of throwing
  await commands.get('pyprint.installHook')();
  assert.ok(messages.some((m) => m.includes('no active Python interpreter')));

  disposable.forEach((d) => d.dispose && d.dispose());
  console.log('smoke test passed');
  process.exit(0);
}

main().catch((error) => {
  console.error(error);
  process.exit(1);
});
