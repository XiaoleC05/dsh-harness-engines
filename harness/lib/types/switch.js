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
    ['opencode', ['opencode', 'currentProviderOpencode']],
    ['omp', ['omp', undefined]],
    ['kimi', ['kimi', undefined]],
    ['mcode', ['mcode', undefined]],
]);
function settingsProviderId(settings, field) {
    if (field === undefined || settings === null || typeof settings !== 'object')
        return undefined;
    const value = Reflect.get(settings, field);
    return typeof value === 'string' && value.trim().length > 0 ? value : undefined;
}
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
            const rows = db.prepare('SELECT app_type, id, name, is_current FROM providers ORDER BY name, id').all();
            const result = [];
            for (const [app, [engine, field]] of applications) {
                const appType = app;
                const candidates = rows.flatMap(row => row.app_type === app && typeof row.id === 'string' && row.id.length > 0 && typeof row.name === 'string'
                    ? [{ id: row.id, name: row.name, is_current: row.is_current }]
                    : []);
                const selected = settingsProviderId(settings, field);
                let activeId;
                if (selected !== undefined) {
                    if (candidates.some(row => row.id === selected))
                        activeId = selected;
                }
                else {
                    const marked = candidates.filter(row => row.is_current === 1);
                    if (marked.length === 1)
                        activeId = marked[0].id;
                }
                for (const row of candidates) {
                    result.push({ id: row.id, appType, engine, name: row.name, current: row.id === activeId });
                }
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
/** 只向选定引擎子进程传入必要配置。 */
export async function switchEnvironment(engine, name, directory = join(homedir(), '.cc-switch')) {
    const app = [...applications].find(([, [id]]) => id === engine)?.[0];
    if (!app || !['codex', 'claude'].includes(app))
        throw new Error('unsupported-provider');
    const { DatabaseSync } = await import('node:sqlite');
    const db = new DatabaseSync(join(directory, 'cc-switch.db'), { readOnly: true });
    try {
        const rows = db.prepare('SELECT settings_config FROM providers WHERE app_type = ? AND name = ? LIMIT 2').all(app, name);
        if (rows.length !== 1 || typeof rows[0]?.settings_config !== 'string')
            throw new Error('unsupported-provider');
        const config = JSON.parse(rows[0].settings_config);
        const https = (value) => {
            if (typeof value !== 'string')
                return false;
            try {
                const url = new URL(value);
                return !url.username && !url.password && (url.protocol === 'https:'
                    || (url.protocol === 'http:' && ['localhost', '127.0.0.1', '[::1]'].includes(url.hostname)));
            }
            catch {
                return false;
            }
        };
        if (app === 'claude') {
            const env = config?.env;
            const base = env?.ANTHROPIC_BASE_URL ?? 'https://api.anthropic.com';
            const token = env?.ANTHROPIC_AUTH_TOKEN ?? env?.ANTHROPIC_API_KEY;
            if (https(base) && typeof token === 'string' && token.trim()) {
                return { ANTHROPIC_BASE_URL: base, ANTHROPIC_AUTH_TOKEN: env.ANTHROPIC_AUTH_TOKEN ?? '', ANTHROPIC_API_KEY: env.ANTHROPIC_API_KEY ?? '' };
            }
        }
        else {
            const key = config?.auth?.OPENAI_API_KEY;
            const toml = typeof config?.config === 'string' ? config.config : '';
            const active = /^\s*model_provider\s*=\s*["']([^"']+)/mu.exec(toml)?.[1];
            const section = toml.split(/^\s*\[/mu).find((s) => s.startsWith('model_providers.' + active + ']'));
            const base = section ? /^\s*base_url\s*=\s*["']([^"']+)/mu.exec(section)?.[1] : undefined;
            if (typeof key === 'string' && key.trim() && base && https(base))
                return { OPENAI_API_KEY: key, DSH_CODEX_BASE_URL: base };
        }
        throw new Error('unsupported-provider');
    }
    finally {
        db.close();
    }
}
//# sourceMappingURL=switch.js.map