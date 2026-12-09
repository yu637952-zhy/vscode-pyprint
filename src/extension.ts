import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import * as readline from 'readline';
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
/** Scheme used for virtual documents that show a window of a huge log. */
const SCHEME = 'pyprint-log';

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

export interface SearchHit {
    line: number;
    text: string;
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

export function excerptSettings(): { count: number; maxWidth: number } {
    const config = vscode.workspace.getConfiguration('pyprint');
    return {
        count: config.get<number>('excerptLines', 400),
        maxWidth: config.get<number>('excerptLineWidth', 300)
    };
}

export function thresholdBytes(): number {
    const mb = vscode.workspace.getConfiguration('pyprint').get<number>('largeFileThresholdMB', 40);
    return mb * 1024 * 1024;
}

/** 0-based index of the first line that was folded away. */
export function firstFoldedLine(run: RunInfo): number {
    if (!run.summary || run.summary.folded <= 0) {
        return 0;
    }
    return Math.max(0, run.summary.total - run.summary.folded);
}

function trimLine(line: string, maxWidth: number): string {
    if (maxWidth > 0 && line.length > maxWidth) {
        return `${line.slice(0, maxWidth)} … (+${line.length - maxWidth} chars)`;
    }
    return line;
}

/**
 * Streams a window of lines out of a log file, so a 60 MB log never has to be
 * loaded into the extension host at once.
 */
export async function readExcerpt(
    file: string,
    startLine: number,
    count: number,
    maxWidth: number
): Promise<{ lines: string[]; firstLine: number }> {
    const lines: string[] = [];
    const stream = fs.createReadStream(file, { encoding: 'utf8' });
    const reader = readline.createInterface({ input: stream, crlfDelay: Infinity });
    let index = 1;
    try {
        for await (const line of reader) {
            if (line.startsWith('[pyprint-summary]')) {
                continue;       // hook metadata, not a printed line
            }
            if (index > startLine) {
                lines.push(trimLine(line, maxWidth));
                if (lines.length >= count) {
                    break;
                }
            }
            index++;
        }
    } finally {
        reader.close();
        stream.destroy();
    }
    return { lines, firstLine: startLine + 1 };
}

/** Case-insensitive substring search over the whole log, without loading it. */
export async function searchLog(
    file: string,
    needle: string,
    maxHits: number,
    maxWidth = 200
): Promise<SearchHit[]> {
    const hits: SearchHit[] = [];
    const lowered = needle.toLowerCase();
    const stream = fs.createReadStream(file, { encoding: 'utf8' });
    const reader = readline.createInterface({ input: stream, crlfDelay: Infinity });
    let index = 1;
    try {
        for await (const line of reader) {
            if (line.toLowerCase().includes(lowered)) {
                hits.push({ line: index, text: trimLine(line.trim(), maxWidth) });
                if (hits.length >= maxHits) {
                    break;
                }
            }
            index++;
        }
    } finally {
        reader.close();
        stream.destroy();
    }
    return hits;
}

/** Serves excerpt windows as read-only virtual documents. */
class ExcerptProvider {
    private readonly cache = new Map<string, string>();

    private key(uri: vscode.Uri): string {
        return `${uri.scheme}:${uri.path}:${uri.query}`;
    }

    provide(uri: vscode.Uri): string {
        return this.cache.get(this.key(uri)) ?? '';
    }

    put(uri: vscode.Uri, content: string): void {
        this.cache.set(this.key(uri), content);
        if (this.cache.size > 20) {
            const oldest = this.cache.keys().next().value;
            if (oldest !== undefined) {
                this.cache.delete(oldest);
            }
        }
    }
}

let excerpts: ExcerptProvider | undefined;

function excerptProvider(): ExcerptProvider {
    if (!excerpts) {
        excerpts = new ExcerptProvider();
    }
    return excerpts;
}

async function openExcerpt(run: RunInfo, anchorLine: number): Promise<void> {
    const { count, maxWidth } = excerptSettings();
    const start = Math.max(0, anchorLine - Math.floor(count / 2));
    const excerpt = await readExcerpt(run.file, start, count, maxWidth);
    const lastLine = excerpt.firstLine + Math.max(0, excerpt.lines.length - 1);
    const total = run.summary ? `${run.summary.total}` : '?';
    const foldedInfo = run.summary ? ` · folded ${run.summary.folded}` : '';
    const header = [
        `# ${path.basename(run.file)}`,
        `# lines ${excerpt.firstLine}-${lastLine} of ${total}${foldedInfo}`,
        `# "PyPrint: Jump to Line in Latest Log" opens another window,`,
        `# "PyPrint: Search Log" searches the whole file.`,
        `# full log: ${run.file}`,
        ''
    ];
    const uri = vscode.Uri.from({
        scheme: SCHEME,
        path: `/${encodeURIComponent(path.basename(run.file))}`,
        query: `start=${start}&lines=${excerpt.lines.length}&t=${Date.now()}`
    });
    excerptProvider().put(uri, header.concat(excerpt.lines).join('\n'));
    const document = await vscode.workspace.openTextDocument(uri);
    await vscode.window.showTextDocument(document, { preview: false });
}

async function openRealFile(run: RunInfo, jumpToFolded: boolean): Promise<boolean> {
    try {
        const document = await vscode.workspace.openTextDocument(vscode.Uri.file(run.file));
        const editor = await vscode.window.showTextDocument(document, { preview: false });
        if (jumpToFolded) {
            const line = firstFoldedLine(run);
            if (line > 0) {
                const position = new vscode.Position(line, 0);
                editor.selection = new vscode.Selection(position, position);
                editor.revealRange(new vscode.Range(position, position), vscode.TextEditorRevealType.InCenter);
            }
        }
        return true;
    } catch {
        return false;
    }
}

function isLarge(run: RunInfo): boolean {
    return run.size > thresholdBytes();
}

export async function openRun(run: RunInfo, jumpToFolded: boolean): Promise<void> {
    if (!isLarge(run) && await openRealFile(run, jumpToFolded)) {
        return;
    }
    // VS Code refuses to sync documents above 50 MB with extensions, so show a
    // window instead of the whole file and offer ways to look further.
    await openExcerpt(run, firstFoldedLine(run));
    const choice = await vscode.window.showInformationMessage(
        `PyPrint: ${formatSize(run.size)} log is too large for the editor; showing a ${excerptSettings().count}-line window.`,
        'Search Full Log',
        'Open in System App',
        'Open Log Folder'
    );
    if (choice === 'Search Full Log') {
        await vscode.commands.executeCommand('pyprint.searchLog');
    } else if (choice === 'Open in System App') {
        await vscode.commands.executeCommand('pyprint.openSystemApp');
    } else if (choice === 'Open Log Folder') {
        await vscode.commands.executeCommand('pyprint.openLogFolder');
    }
}

function requireLatest(): RunInfo | undefined {
    const latest = listRuns()[0];
    if (!latest) {
        void vscode.window.showInformationMessage(
            'PyPrint: no log found yet. Install the hook into the active interpreter first?',
            'Install Hook'
        ).then((choice) => choice
            ? vscode.commands.executeCommand('pyprint.installHook')
            : undefined);
    }
    return latest;
}

async function openLatest(): Promise<void> {
    const latest = requireLatest();
    if (latest) {
        await openRun(latest, true);
    }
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

async function searchLogCommand(): Promise<void> {
    const run = requireLatest();
    if (!run) {
        return;
    }
    const needle = await vscode.window.showInputBox({
        prompt: `Search ${path.basename(run.file)} (${formatSize(run.size)})`,
        placeHolder: 'e.g. corpus_idx: [0, 1, 2, 3, 40'
    });
    if (!needle) {
        return;
    }
    const hits = await vscode.window.withProgress(
        { location: vscode.ProgressLocation.Notification, title: 'PyPrint: searching log' },
        () => searchLog(run.file, needle, 300)
    );
    if (!hits.length) {
        vscode.window.showInformationMessage(`PyPrint: "${needle}" not found in ${path.basename(run.file)}.`);
        return;
    }
    const picked = await vscode.window.showQuickPick(
        hits.map((hit) => ({
            label: `line ${hit.line}`,
            description: hit.text,
            line: hit.line
        })),
        { placeHolder: `${hits.length} match(es) — select one to open around it` }
    );
    if (picked) {
        await openExcerpt(run, picked.line - 1);
    }
}

async function jumpToLine(): Promise<void> {
    const run = requireLatest();
    if (!run) {
        return;
    }
    const input = await vscode.window.showInputBox({
        prompt: `Line number to show (1-${run.summary ? run.summary.total : '?'})`,
        validateInput: (value) => (/^\d+$/.test(value.trim()) ? undefined : 'Enter a positive line number')
    });
    if (!input) {
        return;
    }
    const line = Math.max(1, Number(input.trim()));
    if (!isLarge(run) && await openRealFileAt(run, line - 1)) {
        return;
    }
    await openExcerpt(run, line - 1);
}

async function openRealFileAt(run: RunInfo, line: number): Promise<boolean> {
    try {
        const document = await vscode.workspace.openTextDocument(vscode.Uri.file(run.file));
        const editor = await vscode.window.showTextDocument(document, { preview: false });
        const position = new vscode.Position(line, 0);
        editor.selection = new vscode.Selection(position, position);
        editor.revealRange(new vscode.Range(position, position), vscode.TextEditorRevealType.InCenter);
        return true;
    } catch {
        return false;
    }
}

async function openSystemApp(): Promise<void> {
    const run = requireLatest();
    if (run) {
        await vscode.env.openExternal(vscode.Uri.file(run.file));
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
        statusItem.tooltip = `${latest.script}\nfolded ${latest.summary.folded} of ${latest.summary.total} lines\n${formatSize(latest.size)} · ${latest.file}`;
    } else {
        statusItem.text = '$(output) PyPrint';
        statusItem.tooltip = `${formatSize(latest.size)} · ${latest.file}`;
    }
    statusItem.show();
}

export function activate(context: vscode.ExtensionContext): void {
    context.subscriptions.push(
        vscode.workspace.registerTextDocumentContentProvider(SCHEME, {
            provideTextDocumentContent: (uri: vscode.Uri) => excerptProvider().provide(uri)
        }),
        vscode.commands.registerCommand('pyprint.openLatestLog', openLatest),
        vscode.commands.registerCommand('pyprint.pickLog', pickLog),
        vscode.commands.registerCommand('pyprint.searchLog', searchLogCommand),
        vscode.commands.registerCommand('pyprint.jumpToLine', jumpToLine),
        vscode.commands.registerCommand('pyprint.openSystemApp', openSystemApp),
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
    timer.unref?.();
    context.subscriptions.push({ dispose: () => clearInterval(timer) });
}

export function deactivate(): void {
    statusItem?.dispose();
    statusItem = undefined;
    excerpts = undefined;
}
