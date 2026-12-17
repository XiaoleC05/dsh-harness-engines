/** Stable ids also passed to the Plugins page as the detail page key. */
export const ENGINE_CENTER_IDS = [
    'deepseek-harness',
    'claude-code',
    'codex',
    'pi',
    'antigravity',
    'grok-build',
    'opencode',
    'oh-my-pi',
    'kimi-code-cli',
    'minimax-code',
    'zcode',
];
/** The first batch only describes engines; none of these entries is detected at load. */
export const ENGINE_CENTER_ENTRIES = [
    { id: 'deepseek-harness', name: 'DeepSeek Harness', integration: 'native', install: { kind: 'builtin' }, checkName: 'DeepSeek Harness' },
    {
        id: 'claude-code', name: 'Claude Code', integration: 'integrated',
        install: { kind: 'command', commands: ['npm install -g @anthropic-ai/claude-code', 'claude --version'] }, checkName: 'Claude Code',
    },
    {
        id: 'codex', name: 'Codex', integration: 'integrated',
        install: { kind: 'command', commands: ['npm install -g @openai/codex', 'codex --version'] }, checkName: 'Codex',
    },
    {
        id: 'pi', name: 'Pi', integration: 'integrated',
        install: { kind: 'command', commands: ['npm install -g --ignore-scripts @earendil-works/pi-coding-agent', 'pi --version'] }, checkName: 'Pi',
    },
    { id: 'antigravity', name: 'Antigravity', integration: 'integrated', install: { kind: 'manual' }, checkName: 'Antigravity' },
    { id: 'grok-build', name: 'Grok Build', integration: 'integrated', install: { kind: 'manual' }, checkName: 'Grok Build' },
    {
        id: 'opencode', name: 'OpenCode', integration: 'integrated',
        install: { kind: 'command', commands: ['npm install -g @opencode/cli', 'opencode --version'] }, checkName: 'OpenCode',
    },
    {
        id: 'oh-my-pi', name: 'Oh My Pi', integration: 'integrated',
        install: { kind: 'command', commands: ['irm https://omp.sh/install.ps1 | iex', 'omp --version', 'omp login'] }, checkName: 'Oh My Pi',
    },
    {
        id: 'kimi-code-cli', name: 'Kimi Code CLI', integration: 'integrated',
        install: { kind: 'command', commands: ['irm https://code.kimi.com/kimi-code/install.ps1 | iex', 'kimi --version', 'kimi login'] }, checkName: 'Kimi Code',
    },
    {
        id: 'minimax-code', name: 'MiniMax Code', integration: 'integrated',
        install: { kind: 'command', commands: ['npm install -g @minimax-ai/code', 'mcode --version', 'mcode login'] }, checkName: 'MiniMax Code',
    },
    {
        id: 'zcode', name: 'ZCode', integration: 'integrated',
        install: { kind: 'command', commands: ['npm install -g acp-extension-zcode', 'zcode --version', 'zcode login'] }, checkName: 'ZCode',
    },
];
/** Build the locale key for one entry field; every field is present in both dictionaries. */
export function engineCenterCopyKey(id, field) {
    return `center.engine.${id}.${field}`;
}
export function findEngineCenterEntry(id) {
    return ENGINE_CENTER_ENTRIES.find(entry => entry.id === id);
}
/** Only entries backed by a registered runtime row can be configured or checked. */
export function isEngineCenterRegistered(entry) {
    return entry.checkName !== undefined;
}
/** Only entries backed by a registered runtime row are eligible for the check diagnostic. */
export function isEngineCenterDetectable(entry) {
    return isEngineCenterRegistered(entry);
}
export const ENGINE_CENTER_FEATURES = [1, 2, 3];
export const ENGINE_CENTER_SCENARIOS = [1, 2];
export const ENGINE_CENTER_CAPABILITIES = [1, 2];
export const ENGINE_CENTER_LIMITS = [1, 2];
//# sourceMappingURL=engine-center-data.js.map