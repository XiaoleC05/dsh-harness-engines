/** Optional CC Switch integration. No provider configuration or credentials cross this boundary. */
import { spawn } from 'node:child_process';
import { existsSync } from 'node:fs';
import { readFile } from 'node:fs/promises';
import { homedir } from 'node:os';
import { join } from 'node:path';
const applications = new Map([
    ['codex', ['codex', 'currentProviderCodex']],
    ['claude', ['claude-code', 'currentProviderClaude']],
    ['agy', ['antigravity', 'currentProviderAgy']],
    ['grokbuild', ['grok-build', 'currentProviderGrokbuild']],
]);
export async function readSwitch(directory = join(homedir(), '.cc-switch')) {
    const file = join(directory, 'cc-switch.db');
    if (!existsSync(file))
        return [];
    try {
        let settings;
        try {
            settings = JSON.parse(await readFile(join(directory, 'settings.json'), 'utf8'));
        }
        catch { /* Older versions keep the selection in SQLite only. */ }
        const { DatabaseSync } = await import('node:sqlite');
        const db = new DatabaseSync(file, { readOnly: true });
        try {
            const rows = db.prepare('SELECT app_type, id, name, is_current FROM providers ORDER BY name').all();
            const result = [];
            for (const [app, [engine, field]] of applications) {
                const candidates = rows.filter(row => row.app_type === app && typeof row.name === 'string');
                const selected = settings && typeof settings === 'object' ? Reflect.get(settings, field) : undefined;
                const active = candidates.find(row => row.id === selected) ?? candidates.find(row => row.is_current === 1);
                for (const row of candidates)
                    result.push({ engine, name: String(row.name), current: row === active });
            }
            return result;
        }
        finally {
            db.close();
        }
    }
    catch {
        // Missing SQLite support, a busy database or an unsupported schema never disables engine settings.
        return [];
    }
}
/** Only fixed local application paths. No command or arguments are accepted from the client. */
export function switchLauncher() {
    if (process.platform === 'win32') {
        for (const dir of [process.env.APPDATA, process.env.ProgramData]) {
            if (!dir)
                continue;
            const shortcut = join(dir, 'Microsoft', 'Windows', 'Start Menu', 'Programs', 'CC Switch', 'CC Switch.lnk');
            if (existsSync(shortcut) && process.env.SystemRoot)
                return [join(process.env.SystemRoot, 'explorer.exe'), [shortcut]];
        }
    }
    else if (process.platform === 'darwin') {
        if (existsSync('/Applications/CC Switch.app'))
            return ['/usr/bin/open', ['/Applications/CC Switch.app']];
    }
    else if (existsSync('/usr/bin/cc-switch'))
        return ['/usr/bin/cc-switch', []];
    return undefined;
}
export async function openSwitch() {
    const launcher = switchLauncher();
    if (!launcher)
        throw new Error('CC Switch unavailable');
    await new Promise((resolve, reject) => {
        const child = spawn(...launcher, { detached: true, stdio: 'ignore', windowsHide: true });
        child.once('error', reject);
        child.once('spawn', () => { child.unref(); resolve(); });
    });
}
//# sourceMappingURL=switch.js.map