import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import * as vscode from 'vscode';
import { execFile } from 'child_process';
import { promisify } from 'util';

const execFileAsync = promisify(execFile) as (
    file: string,
    args: string[],
    options?: Record<string, unknown>
) => Promise<{ stdout: string; stderr: string }>;

const SUMMARY_RE = /\[pyprint-summary\] folded=(\d+) total=(\d+) truncated=(\d)/;
const HOOK_MARKER = 'pyprint';
const HOOK_FILE = 'sitecustomize.py';

export interface RunSummary {
    folded: number;
    total: number;
    truncated: boolean;
}

export interface RunInfo {
    file: string;
    script: string;
    mtimeMs: number;
    size: number;
    summary: RunSummary | null;
}

export function resolveLogDir(): string {
    const configured = vscode.workspace.getConfiguration('pyprint').get<string>('logDir', '');
    return configured && configured.trim() ? configured.trim() : path.join(os.tmpdir(), 'pyprint');
}

/** Reads the trailing summary that sitecustomize.py appends when the process exits. */
export function readSummary(file: string): RunSummary | null {
    try {
        const size = fs.statSync(file).size;
        const length = Math.min(size, 4096);
        const buffer = Buffer.alloc(length);
        const fd = fs.openSync(file, 'r');
        try {
            fs.readSync(fd, buffer, 0, length, size - length);
        } finally {
            fs.closeSync(fd);
        }
        const match = SUMMARY_RE.exec(buffer.toString('utf8'));
        if (!match) {
            return null;
        }
        return { folded: Number(match[1]), total: Number(match[2]), truncated: match[3] === '1' };
    } catch {
        return null;
    }
}

export function listRuns(): RunInfo[] {
    const dir = resolveLogDir();
    let names: string[];
    try {
        names = fs.readdirSync(dir);
    } catch {
        return [];
    }
    const runs: RunInfo[] = [];
    for (const name of names) {
        if (!name.toLowerCase().endsWith('.log')) {
            continue;
        }
        const file = path.join(dir, name);
        let stat: fs.Stats;
        try {
            stat = fs.statSync(file);
        } catch {
            continue;
        }
        runs.push({
            file,
            script: scriptFromLogName(name),
            mtimeMs: stat.mtimeMs,
            size: stat.size,
            summary: readSummary(file)
        });
    }
    return runs.sort((a, b) => b.mtimeMs - a.mtimeMs);
}

function scriptFromLogName(name: string): string {
    return name.replace(/\.log$/i, '').replace(/-\d+-\d{6}$/, '');
}

function formatSize(bytes: number): string {
    if (bytes >= 1024 * 1024) {
        return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
    }
    if (bytes >= 1024) {
        return `${(bytes / 1024).toFixed(1)} KB`;
    }
    return `${bytes} B`;
}

export async function openRun(run: RunInfo, jumpToFolded: boolean): Promise<void> {
    const document = await vscode.workspace.openTextDocument(vscode.Uri.file(run.file));
    const editor = await vscode.window.showTextDocument(document, { preview: false });
    if (jumpToFolded && run.summary && run.summary.folded > 0) {
        // Log lines are numbered from 1, so the first folded line is total - folded + 1.
        const line = Math.max(0, run.summary.total - run.summary.folded);
        const position = new vscode.Position(line, 0);
        editor.selection = new vscode.Selection(position, position);
        editor.revealRange(new vscode.Range(position, position), vscode.TextEditorRevealType.InCenter);
    }
}

async function openLatest(): Promise<void> {
    const latest = listRuns()[0];
    if (!latest) {
        const choice = await vscode.window.showInformationMessage(
            'PyPrint: no log found yet. Install the hook into the active interpreter first?',
            'Install Hook'
        );
        if (choice) {
            await vscode.commands.executeCommand('pyprint.installHook');
        }
        return;
    }
    await openRun(latest, true);
}

async function pickLog(): Promise<void> {
    const runs = listRuns();
    if (!runs.length) {
        vscode.window.showInformationMessage('PyPrint: no log found yet.');
        return;
    }
    const items = runs.map((run) => ({
        label: run.script,
        description: run.summary
            ? `${run.summary.folded}/${run.summary.total} folded · ${formatSize(run.size)}`
            : formatSize(run.size),
        detail: `${new Date(run.mtimeMs).toLocaleString()} · ${run.file}`,
        run
    }));
    const picked = await vscode.window.showQuickPick(items, { placeHolder: 'Select a PyPrint run to open' });
    if (picked) {
        await openRun(picked.run, true);
    }
}

async function openLogFolder(): Promise<void> {
    const dir = resolveLogDir();
    try {
        fs.mkdirSync(dir, { recursive: true });
    } catch {
        // Opening a non-existent folder still gives a useful error from the OS.
    }
    await vscode.commands.executeCommand('revealFileInOS', vscode.Uri.file(dir));
}

async function activePython(): Promise<string | undefined> {
    const extension = vscode.extensions.getExtension('ms-python.python');
    if (extension) {
        try {
            const api = await extension.activate();
            const environment = api?.environments?.getActiveEnvironmentPath?.();
            if (environment?.path) {
                return environment.path;
            }
        } catch {
            // Fall back to the configured interpreter path below.
        }
    }
    const fallback = vscode.workspace.getConfiguration('python').get<string>('defaultInterpreterPath');
    return fallback && fallback.trim() ? fallback.trim() : undefined;
}

async function sitePackagesDir(python: string): Promise<string> {
    const { stdout } = await execFileAsync(
        python,
        ['-c', 'import site; print(site.getsitepackages()[0])'],
        { windowsHide: true }
    );
    return stdout.trim();
}

async function installHook(context: vscode.ExtensionContext): Promise<void> {
    const python = await activePython();
    if (!python) {
        vscode.window.showErrorMessage('PyPrint: no active Python interpreter. Select one, then retry.');
        return;
    }
    let target: string;
    try {
        target = path.join(await sitePackagesDir(python), HOOK_FILE);
    } catch (error) {
        vscode.window.showErrorMessage(`PyPrint: cannot query site-packages for ${python}: ${error}`);
        return;
    }
    if (fs.existsSync(target) && !fs.readFileSync(target, 'utf8').includes(HOOK_MARKER)) {
        vscode.window.showErrorMessage(`PyPrint: ${target} already exists and was not created by PyPrint; refusing to overwrite.`);
        return;
    }
    try {
        fs.copyFileSync(path.join(context.extensionPath, 'media', HOOK_FILE), target);
    } catch (error) {
        vscode.window.showErrorMessage(`PyPrint: failed to write ${target}: ${error}`);
        return;
    }
    const choice = await vscode.window.showInformationMessage(
        `PyPrint hook installed for ${python}`,
        'Open Log Folder'
    );
    if (choice) {
        await openLogFolder();
    }
}

async function uninstallHook(): Promise<void> {
    const python = await activePython();
    if (!python) {
        vscode.window.showErrorMessage('PyPrint: no active Python interpreter. Select one, then retry.');
        return;
    }
    let target: string;
    try {
        target = path.join(await sitePackagesDir(python), HOOK_FILE);
    } catch (error) {
        vscode.window.showErrorMessage(`PyPrint: cannot query site-packages for ${python}: ${error}`);
        return;
    }
    if (!fs.existsSync(target)) {
        vscode.window.showInformationMessage('PyPrint: hook is not installed for this interpreter.');
        return;
    }
    if (!fs.readFileSync(target, 'utf8').includes(HOOK_MARKER)) {
        vscode.window.showErrorMessage(`PyPrint: ${target} was not created by PyPrint; leaving it alone.`);
        return;
    }
    fs.unlinkSync(target);
    vscode.window.showInformationMessage(`PyPrint hook removed from ${python}`);
}

let statusItem: vscode.StatusBarItem | undefined;

export function refreshStatusBar(): void {
    const enabled = vscode.workspace.getConfiguration('pyprint').get<boolean>('statusBar.enabled', true);
    if (!statusItem) {
        statusItem = vscode.window.createStatusBarItem(vscode.StatusBarAlignment.Left, 99);
        statusItem.command = 'pyprint.openLatestLog';
    }
    if (!enabled) {
        statusItem.hide();
        return;
    }
    const latest = listRuns()[0];
    if (!latest) {
        statusItem.text = '$(output) PyPrint';
        statusItem.tooltip = 'PyPrint: no log yet. Run "PyPrint: Install Hook into Active Interpreter".';
    } else if (latest.summary) {
        statusItem.text = `$(output) PyPrint ${latest.summary.folded}/${latest.summary.total}`;
        statusItem.tooltip = `${latest.script}\nfolded ${latest.summary.folded} of ${latest.summary.total} lines\n${latest.file}`;
    } else {
        statusItem.text = '$(output) PyPrint';
        statusItem.tooltip = latest.file;
    }
    statusItem.show();
}

export function activate(context: vscode.ExtensionContext): void {
    context.subscriptions.push(
        vscode.commands.registerCommand('pyprint.openLatestLog', openLatest),
        vscode.commands.registerCommand('pyprint.pickLog', pickLog),
        vscode.commands.registerCommand('pyprint.openLogFolder', openLogFolder),
        vscode.commands.registerCommand('pyprint.installHook', () => installHook(context)),
        vscode.commands.registerCommand('pyprint.uninstallHook', uninstallHook),
        vscode.workspace.onDidChangeConfiguration((event) => {
            if (event.affectsConfiguration('pyprint')) {
                refreshStatusBar();
            }
        })
    );

    refreshStatusBar();
    const timer = setInterval(refreshStatusBar, 10000);
    context.subscriptions.push({ dispose: () => clearInterval(timer) });
}

export function deactivate(): void {
    statusItem?.dispose();
    statusItem = undefined;
}
