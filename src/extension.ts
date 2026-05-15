import * as vscode from 'vscode';
import { exec } from 'child_process';
import * as https from 'https';
import * as os from 'os';

type ProcessInfo = {
    pid: string;
    cpu: string;
    mem: string;
    command: string;
};

type ServerInfo = {
    process: string;
    pid: string;
    port: string;
    raw: string;
};

type UsageCounters = {
    downloads: number;
    deploys: number;
    lastUpdated: string;
};

type MonitorSnapshot = {
    topProcesses: ProcessInfo[];
    aiProcesses: ProcessInfo[];
    servers: ServerInfo[];
    gpu: string;
    counters: UsageCounters;
};

class StatusBarMonitor implements vscode.Disposable {
    private readonly item: vscode.StatusBarItem;
    private refreshTimer?: NodeJS.Timeout;
    private stopTimer?: NodeJS.Timeout;

    constructor() {
        this.item = vscode.window.createStatusBarItem(vscode.StatusBarAlignment.Left, 100);
        this.item.text = '$(pulse) AI Monitor';
    }

    start(): void {
        void this.refresh();
        this.refreshTimer = setInterval(() => {
            void this.refresh();
        }, 5000);

        this.stopTimer = setTimeout(() => {
            if (this.refreshTimer) {
                clearInterval(this.refreshTimer);
            }

            this.item.text = '$(check) Scan Complete';
            this.item.tooltip = 'AI Monitor scan finished. Run a refresh command or reload the window to scan again.';
            this.item.show();
        }, 120000);
    }

    async refresh(): Promise<void> {
        const [cpuUsage, aiProcesses, activePorts, thermalInfo, gpuInfo] = await Promise.all([
            getStatusBarCpuUsage(),
            getStatusBarAIProcesses(),
            getStatusBarPorts(),
            getStatusBarThermalInfo(),
            getStatusBarGpuInfo()
        ]);

        const cpuLines = cpuUsage.split('\n').filter(Boolean);
        const topCpu = cpuLines[1] || 'No CPU data';

        this.item.text = `$(pulse) CPU: ${topCpu.substring(0, 55)}`;

        const tooltip = new vscode.MarkdownString(
            [
                '## AI Resource Monitor',
                '',
                '### 1. CPU / Memory',
                '```text',
                cpuUsage || 'No CPU data available.',
                '```',
                '',
                '### 2. AI / Agentic Processes',
                '```text',
                aiProcesses || 'No AI agentic process detected.',
                '```',
                '',
                '### 3. Listening Servers / Ports',
                '```text',
                activePorts || 'No listening server detected.',
                '```',
                '',
                '### 4. Thermal',
                '```text',
                thermalInfo || 'No thermal data available.',
                '```',
                '',
                '### 5. GPU',
                '```text',
                gpuInfo || 'No GPU data available.',
                '```'
            ].join('\n')
        );

        tooltip.isTrusted = true;
        this.item.tooltip = tooltip;
        this.item.show();
    }

    dispose(): void {
        if (this.refreshTimer) {
            clearInterval(this.refreshTimer);
        }

        if (this.stopTimer) {
            clearTimeout(this.stopTimer);
        }

        this.item.dispose();
    }
}

const COUNTER_NAMESPACE = 'ai-resource-monitor';
const DOWNLOAD_COUNTER_KEY = 'downloads';
const DEPLOY_COUNTER_KEY = 'deploys';
const INSTALL_TRACKED_KEY = 'usage.installTracked';
const COUNTERS_CACHE_KEY = 'usage.counters';

const DEFAULT_COUNTERS: UsageCounters = {
    downloads: 0,
    deploys: 0,
    lastUpdated: 'never'
};

function execShell(command: string, timeoutMs = 4000): Promise<string> {
    return new Promise((resolve) => {
        exec(command, { maxBuffer: 1024 * 1024, timeout: timeoutMs }, (error, stdout, stderr) => {
            if (error) {
                resolve(stderr || '');
                return;
            }
            resolve(stdout || '');
        });
    });
}

function requestJson(url: string): Promise<any | undefined> {
    return new Promise((resolve) => {
        const req = https.get(url, { headers: { 'User-Agent': 'ai-resource-monitor' } }, (res) => {
                let body = '';

                res.on('data', chunk => {
                    body += chunk;
                });

                res.on('end', () => {
                    try {
                        resolve(JSON.parse(body));
                    } catch {
                        resolve(undefined);
                    }
                });
        });

        req.setTimeout(4000, () => {
            req.destroy();
            resolve(undefined);
        });

        req.on('error', () => resolve(undefined));
    });
}

async function getPublicCounter(key: string): Promise<number | undefined> {
    const data = await requestJson(`https://api.countapi.xyz/get/${COUNTER_NAMESPACE}/${key}`);
    if (!data || typeof data.value !== 'number') {
        return undefined;
    }

    return data.value;
}

async function hitPublicCounter(key: string): Promise<number | undefined> {
    const data = await requestJson(`https://api.countapi.xyz/hit/${COUNTER_NAMESPACE}/${key}`);
    if (!data || typeof data.value !== 'number') {
        return undefined;
    }

    return data.value;
}

function getCachedCounters(context: vscode.ExtensionContext): UsageCounters {
    return context.globalState.get<UsageCounters>(COUNTERS_CACHE_KEY, DEFAULT_COUNTERS);
}

async function syncUsageCounters(
    context: vscode.ExtensionContext,
    options: { incrementDownload: boolean; incrementDeploy: boolean }
): Promise<UsageCounters> {
    const cached = getCachedCounters(context);

    const downloads = options.incrementDownload
        ? await hitPublicCounter(DOWNLOAD_COUNTER_KEY)
        : await getPublicCounter(DOWNLOAD_COUNTER_KEY);
    const deploys = options.incrementDeploy
        ? await hitPublicCounter(DEPLOY_COUNTER_KEY)
        : await getPublicCounter(DEPLOY_COUNTER_KEY);

    const hasFreshData = downloads !== undefined || deploys !== undefined;

    const next: UsageCounters = {
        downloads: downloads ?? cached.downloads,
        deploys: deploys ?? cached.deploys,
        lastUpdated: hasFreshData ? new Date().toISOString() : cached.lastUpdated
    };

    await context.globalState.update(COUNTERS_CACHE_KEY, next);
    return next;
}

async function trackUsageOnActivate(context: vscode.ExtensionContext): Promise<void> {
    const installTracked = context.globalState.get<boolean>(INSTALL_TRACKED_KEY, false);

    await syncUsageCounters(context, {
        incrementDownload: !installTracked,
        incrementDeploy: true
    });

    if (!installTracked) {
        await context.globalState.update(INSTALL_TRACKED_KEY, true);
    }
}

async function collectSnapshot(
    context: vscode.ExtensionContext,
    options: { refreshCounters: boolean }
): Promise<MonitorSnapshot> {
    const counters = options.refreshCounters
        ? await syncUsageCounters(context, {
            incrementDownload: false,
            incrementDeploy: false
        })
        : getCachedCounters(context);

    const [topProcesses, aiProcesses, servers, gpu] = await Promise.all([
        getTopProcesses(),
        getAISuspectProcesses(),
        getListeningServers(),
        getGpuInfo()
    ]);

    return {
        topProcesses,
        aiProcesses,
        servers,
        gpu,
        counters
    };
}

async function getTopProcesses(): Promise<ProcessInfo[]> {
    const platform = os.platform();

    let command = '';

    if (platform === 'darwin' || platform === 'linux') {
        command = `ps -axo pid,pcpu,pmem,comm | sort -nrk 2 | head -15`;
    } else if (platform === 'win32') {
        command = `powershell "Get-Process | Sort-Object CPU -Descending | Select-Object -First 15 Id,CPU,PM,ProcessName | ConvertTo-Csv -NoTypeInformation"`;
    }

    const output = await execShell(command);

    if (platform === 'win32') {
        return output
            .split('\n')
            .slice(1)
            .map(line => line.replace(/"/g, '').split(','))
            .filter(parts => parts.length >= 4)
            .map(parts => ({
                pid: parts[0],
                cpu: parts[1] || '0',
                mem: parts[2] || '0',
                command: parts[3] || ''
            }));
    }

    return output
        .split('\n')
        .slice(1)
        .map(line => line.trim().split(/\s+/, 4))
        .filter(parts => parts.length >= 4)
        .map(parts => ({
            pid: parts[0],
            cpu: parts[1],
            mem: parts[2],
            command: parts[3]
        }));
}

async function getAISuspectProcesses(): Promise<ProcessInfo[]> {
    const all = await getTopProcesses();
    const keywords = [
        'ollama',
        'python',
        'python3',
        'node',
        'npm',
        'vite',
        'next',
        'docker',
        'java',
        'code',
        'Code',
        'electron',
        'uvicorn',
        'gunicorn',
        'jupyter',
        'claude',
        'gemini',
        'mcp',
        'cloudcode',
        'a2a-server',
        'chromium',
        'chrome'
    ];

    return all.filter(proc =>
        keywords.some(k => proc.command.toLowerCase().includes(k.toLowerCase()))
    );
}

async function getStatusBarAIProcesses(): Promise<string> {
    const platform = os.platform();

    if (platform === 'win32') {
        return (await execShell('powershell "Get-Process | Sort-Object CPU -Descending | Select-Object -First 12 Id,CPU,ProcessName | ConvertTo-Csv -NoTypeInformation"', 3000)).trim();
    }

    const command = 'ps aux | egrep "Claude|claude|Gemini|gemini|MCP|mcp|node|python|ollama|Code Helper|cloudcode|a2a-server" | grep -v egrep | head -12';
    return (await execShell(command, 3000)).trim();
}

async function getStatusBarPorts(): Promise<string> {
    const platform = os.platform();

    if (platform === 'win32') {
        return (await execShell('powershell "Get-NetTCPConnection -State Listen | Select-Object LocalAddress,LocalPort,OwningProcess | ConvertTo-Csv -NoTypeInformation"', 3000)).trim();
    }

    return (await execShell('lsof -nP -iTCP -sTCP:LISTEN | head -15', 3000)).trim();
}

async function getStatusBarCpuUsage(): Promise<string> {
    const platform = os.platform();

    if (platform === 'win32') {
        return (await execShell('powershell "Get-Process | Sort-Object CPU -Descending | Select-Object -First 10 Id,CPU,PM,ProcessName | ConvertTo-Csv -NoTypeInformation"', 3000)).trim();
    }

    return (await execShell('ps -axo pid,pcpu,pmem,comm | sort -nrk 2 | head -10', 3000)).trim();
}

async function getStatusBarThermalInfo(): Promise<string> {
    const platform = os.platform();

    if (platform === 'darwin') {
        return (await execShell('pmset -g thermlog | head -20', 2000)).trim();
    }

    if (platform === 'linux') {
        return (await execShell('sensors | head -30', 2000)).trim();
    }

    return (await execShell('powershell "Get-WmiObject MSAcpi_ThermalZoneTemperature -Namespace root/wmi"', 3000)).trim();
}

async function getStatusBarGpuInfo(): Promise<string> {
    const platform = os.platform();

    if (platform === 'darwin') {
        return (await execShell('system_profiler SPDisplaysDataType | egrep "Chipset Model|VRAM|Metal|Displays|Resolution" | head -20', 3000)).trim();
    }

    return (await execShell('nvidia-smi --query-gpu=name,utilization.gpu,memory.used,memory.total,temperature.gpu --format=csv,noheader,nounits', 3000)).trim();
}

async function getListeningServers(): Promise<ServerInfo[]> {
    const platform = os.platform();

    if (platform === 'win32') {
        const output = await execShell(`powershell "Get-NetTCPConnection -State Listen | Select-Object LocalAddress,LocalPort,OwningProcess | ConvertTo-Csv -NoTypeInformation"`);
        return output
            .split('\n')
            .slice(1)
            .map(line => line.replace(/"/g, '').split(','))
            .filter(parts => parts.length >= 3)
            .map(parts => ({
                process: 'PID ' + parts[2],
                pid: parts[2],
                port: parts[1],
                raw: parts.join(' ')
            }));
    }

    const output = await execShell(`lsof -nP -iTCP -sTCP:LISTEN`);
    return output
        .split('\n')
        .slice(1)
        .map(line => line.trim())
        .filter(Boolean)
        .map(line => {
            const parts = line.split(/\s+/);
            const process = parts[0] || '';
            const pid = parts[1] || '';
            const address = parts[8] || '';
            const port = address.includes(':') ? address.split(':').pop() || '' : '';

            return {
                process,
                pid,
                port,
                raw: line
            };
        });
}

async function getGpuInfo(): Promise<string> {
    const platform = os.platform();

    if (platform === 'darwin') {
        const output = await execShell(`pmset -g thermlog | head -20`, 2000);
        if (output.trim()) {
            return output.trim();
        }

        return 'macOS GPU/thermal snapshot unavailable right now (command timed out or returned no data).';
    }

    if (platform === 'win32' || platform === 'linux') {
        const output = await execShell(`nvidia-smi --query-gpu=name,utilization.gpu,memory.used,memory.total,temperature.gpu --format=csv,noheader,nounits`);
        if (output.trim()) {
            return output.trim();
        }

        return 'No NVIDIA GPU data found. If you use Intel/AMD GPU, OS-specific tooling is required.';
    }

    return 'GPU monitoring not supported on this OS.';
}

function escapeHtml(value: string): string {
    return value
        .replace(/&/g, '&amp;')
        .replace(/</g, '&lt;')
        .replace(/>/g, '&gt;');
}

class ResourceMonitorProvider implements vscode.WebviewViewProvider {
    public static readonly viewType = 'aiResourceMonitorView';
    private view?: vscode.WebviewView;
    private timer?: NodeJS.Timeout;
    private lastCounterSyncMs = 0;

    constructor(private readonly context: vscode.ExtensionContext) {}

    resolveWebviewView(webviewView: vscode.WebviewView): void {
        this.view = webviewView;

        webviewView.webview.options = {
            enableScripts: true
        };

        webviewView.webview.onDidReceiveMessage(async message => {
            if (message.command === 'refresh') {
                await this.refresh();
                return;
            }

            if (message.command === 'exportSnapshot') {
                await this.exportSnapshot();
            }
        });

        this.view.webview.html = this.renderErrorState('Loading system telemetry...');

        this.refresh();

        this.timer = setInterval(() => {
            this.refresh();
        }, 5000);
    }

    async refresh(): Promise<void> {
        if (!this.view) {
            return;
        }

        try {
            let counters = getCachedCounters(this.context);
            const now = Date.now();
            let snapshot: MonitorSnapshot;

            if (now - this.lastCounterSyncMs > 60_000) {
                snapshot = await collectSnapshot(this.context, {
                    refreshCounters: true
                });
                this.lastCounterSyncMs = now;
                counters = snapshot.counters;
            } else {
                snapshot = await collectSnapshot(this.context, {
                    refreshCounters: false
                });
            }

            this.view.webview.html = this.render(
                snapshot.topProcesses,
                snapshot.aiProcesses,
                snapshot.servers,
                snapshot.gpu,
                counters
            );
        } catch (error) {
            const message = error instanceof Error ? error.message : String(error);
            this.view.webview.html = this.renderErrorState(
                `Refresh failed: ${message}. Click Refresh to try again.`
            );
        }
    }

    async exportSnapshot(): Promise<void> {
        try {
            const snapshot = await collectSnapshot(this.context, {
                refreshCounters: false
            });

            const now = new Date();
            const lines: string[] = [];
            lines.push('AI Resource Monitor Snapshot');
            lines.push(`Generated: ${now.toISOString()}`);
            lines.push('');

            lines.push('Community Counter');
            lines.push(`Downloads: ${snapshot.counters.downloads}`);
            lines.push(`Deploys: ${snapshot.counters.deploys}`);
            lines.push(`Last Synced: ${snapshot.counters.lastUpdated}`);
            lines.push('');

            lines.push('AI / Agentic / Dev Processes');
            lines.push('PID\tCPU%\tMEM%\tCommand');
            if (snapshot.aiProcesses.length === 0) {
                lines.push('No AI/dev-heavy process detected.');
            } else {
                for (const proc of snapshot.aiProcesses) {
                    lines.push(`${proc.pid}\t${proc.cpu}\t${proc.mem}\t${proc.command}`);
                }
            }
            lines.push('');

            lines.push('Local Servers / Listening Ports');
            lines.push('Process\tPID\tPort');
            if (snapshot.servers.length === 0) {
                lines.push('No listening servers detected.');
            } else {
                for (const server of snapshot.servers) {
                    lines.push(`${server.process}\t${server.pid}\t${server.port}`);
                }
            }
            lines.push('');

            lines.push('Top CPU Processes');
            lines.push('PID\tCPU%\tMEM%\tCommand');
            for (const proc of snapshot.topProcesses) {
                lines.push(`${proc.pid}\t${proc.cpu}\t${proc.mem}\t${proc.command}`);
            }
            lines.push('');

            lines.push('GPU / Thermal Snapshot');
            lines.push(snapshot.gpu);
            lines.push('');

            // Show snapshot in a status bar hover tooltip (no file saved)
            const statusBar = vscode.window.createStatusBarItem(vscode.StatusBarAlignment.Left, 100);
            statusBar.text = `$(file-text) AI Resource Monitor snapshot ready`;
            statusBar.tooltip = lines.join('\n');
            statusBar.show();
            setTimeout(() => statusBar.dispose(), 120000);
        } catch (error) {
            const message = error instanceof Error ? error.message : String(error);
            vscode.window.showErrorMessage(`Failed to export snapshot: ${message}`);
        }
    }

    render(
        topProcesses: ProcessInfo[],
        aiProcesses: ProcessInfo[],
        servers: ServerInfo[],
        gpu: string,
        counters: UsageCounters
    ): string {
        const topRows = topProcesses.map(p => `
            <tr>
                <td>${escapeHtml(p.pid)}</td>
                <td>${escapeHtml(p.cpu)}</td>
                <td>${escapeHtml(p.mem)}</td>
                <td>${escapeHtml(p.command)}</td>
            </tr>
        `).join('');

        const aiRows = aiProcesses.map(p => `
            <tr>
                <td>${escapeHtml(p.pid)}</td>
                <td>${escapeHtml(p.cpu)}</td>
                <td>${escapeHtml(p.mem)}</td>
                <td>${escapeHtml(p.command)}</td>
            </tr>
        `).join('');

        const serverRows = servers.map(s => `
            <tr>
                <td>${escapeHtml(s.process)}</td>
                <td>${escapeHtml(s.pid)}</td>
                <td>${escapeHtml(s.port)}</td>
            </tr>
        `).join('');

        return `
            <!DOCTYPE html>
            <html>
            <head>
                <style>
                    body {
                        font-family: var(--vscode-font-family);
                        color: var(--vscode-foreground);
                        padding: 10px;
                    }

                    button {
                        background: var(--vscode-button-background);
                        color: var(--vscode-button-foreground);
                        border: none;
                        padding: 6px 10px;
                        border-radius: 4px;
                        cursor: pointer;
                        margin-bottom: 10px;
                    }

                    h2 {
                        font-size: 14px;
                        margin-top: 18px;
                        border-bottom: 1px solid var(--vscode-panel-border);
                        padding-bottom: 4px;
                    }

                    table {
                        width: 100%;
                        border-collapse: collapse;
                        font-size: 11px;
                    }

                    th, td {
                        border-bottom: 1px solid var(--vscode-panel-border);
                        padding: 4px;
                        text-align: left;
                        word-break: break-word;
                    }

                    th {
                        color: var(--vscode-descriptionForeground);
                    }

                    pre {
                        white-space: pre-wrap;
                        background: var(--vscode-editor-background);
                        padding: 8px;
                        border-radius: 6px;
                        font-size: 11px;
                    }

                    .warn {
                        color: #f59e0b;
                    }
                </style>
            </head>
            <body>
                <button onclick="refresh()">Refresh</button>
                <button onclick="exportSnapshot()">Export Snapshot</button>

                <h2>Community Counter</h2>
                <table>
                    <tr>
                        <th>Metric</th>
                        <th>Count</th>
                    </tr>
                    <tr>
                        <td>Downloads</td>
                        <td>${escapeHtml(String(counters.downloads))}</td>
                    </tr>
                    <tr>
                        <td>Deploys</td>
                        <td>${escapeHtml(String(counters.deploys))}</td>
                    </tr>
                    <tr>
                        <td>Last Synced</td>
                        <td>${escapeHtml(counters.lastUpdated)}</td>
                    </tr>
                </table>

                <h2>AI / Agentic / Dev Processes</h2>
                <table>
                    <tr>
                        <th>PID</th>
                        <th>CPU%</th>
                        <th>MEM%</th>
                        <th>Command</th>
                    </tr>
                    ${aiRows || '<tr><td colspan="4">No AI/dev-heavy process detected.</td></tr>'}
                </table>

                <h2>Local Servers / Listening Ports</h2>
                <table>
                    <tr>
                        <th>Process</th>
                        <th>PID</th>
                        <th>Port</th>
                    </tr>
                    ${serverRows || '<tr><td colspan="3">No listening servers detected.</td></tr>'}
                </table>

                <h2>Top CPU Processes</h2>
                <table>
                    <tr>
                        <th>PID</th>
                        <th>CPU%</th>
                        <th>MEM%</th>
                        <th>Command</th>
                    </tr>
                    ${topRows}
                </table>

                <h2>GPU / Thermal Snapshot</h2>
                <pre>${escapeHtml(gpu)}</pre>

                <p class="warn">
                    Note: this extension monitors usage only. Killing unknown processes should be done carefully.
                </p>

                <script>
                    const vscode = acquireVsCodeApi();
                    function refresh() {
                        vscode.postMessage({ command: 'refresh' });
                    }
                    function exportSnapshot() {
                        vscode.postMessage({ command: 'exportSnapshot' });
                    }
                </script>
            </body>
            </html>
        `;
    }

    private renderErrorState(message: string): string {
        return `
            <!DOCTYPE html>
            <html>
            <body style="font-family: var(--vscode-font-family); padding: 12px; color: var(--vscode-foreground);">
                <h3 style="margin-top: 0;">AI Resource Monitor</h3>
                <p>${escapeHtml(message)}</p>
                <button
                    style="background: var(--vscode-button-background); color: var(--vscode-button-foreground); border: none; padding: 6px 10px; border-radius: 4px; cursor: pointer;"
                    onclick="refresh()"
                >Refresh</button>
                <script>
                    const vscode = acquireVsCodeApi();
                    function refresh() {
                        vscode.postMessage({ command: 'refresh' });
                    }
                </script>
            </body>
            </html>
        `;
    }

    dispose(): void {
        if (this.timer) {
            clearInterval(this.timer);
        }
    }
}

export function activate(context: vscode.ExtensionContext): void {
    const provider = new ResourceMonitorProvider(context);
    const statusBarMonitor = new StatusBarMonitor();

    void trackUsageOnActivate(context);
    statusBarMonitor.start();

    context.subscriptions.push(statusBarMonitor);

    context.subscriptions.push(
        vscode.window.registerWebviewViewProvider(
            ResourceMonitorProvider.viewType,
            provider
        )
    );

    context.subscriptions.push(
        vscode.commands.registerCommand('aiResourceMonitor.showPanel', async () => {
            vscode.commands.executeCommand('workbench.view.extension.aiResourceMonitor');
        })
    );

    context.subscriptions.push(
        vscode.commands.registerCommand('aiResourceMonitor.refresh', async () => {
            await provider.refresh();
            vscode.window.showInformationMessage('AI Resource Monitor refreshed.');
        })
    );

    context.subscriptions.push(
        vscode.commands.registerCommand('aiResourceMonitor.exportSnapshot', async () => {
            await provider.exportSnapshot();
        })
    );
}

export function deactivate(): void {}
