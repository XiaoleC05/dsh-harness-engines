/** Read-only catalog of the eleven engine entries shown by the Plugins-page engine center. */
import type { HarnessKey } from './locales.ts'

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
] as const

export type EngineCenterId = typeof ENGINE_CENTER_IDS[number]
export type EngineCenterIntegration = 'native' | 'integrated' | 'catalog'
export type EngineCenterInstall =
  | { readonly kind: 'builtin' }
  | { readonly kind: 'command'; readonly commands: readonly string[] }
  | { readonly kind: 'manual' }
  | { readonly kind: 'catalog' }

export interface EngineCenterEntry {
  readonly id: EngineCenterId
  readonly name: string
  readonly integration: EngineCenterIntegration
  readonly install: EngineCenterInstall
  /** `CheckRow.name` the Harness check diagnostic returns for this registered engine; absent for catalog-only entries. */
  readonly checkName?: string
}

/** The first batch only describes engines; none of these entries is detected at load. */
export const ENGINE_CENTER_ENTRIES: readonly EngineCenterEntry[] = [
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
]

export type EngineCenterCopyField =
  | 'summary' | 'intro'
  | `feature.${1 | 2 | 3}`
  | `scenario.${1 | 2}`
  | `capability.${1 | 2}`
  | `limit.${1 | 2}`

/** Build the locale key for one entry field; every field is present in both dictionaries. */
export function engineCenterCopyKey(id: EngineCenterId, field: EngineCenterCopyField): HarnessKey {
  return `center.engine.${id}.${field}` as HarnessKey
}

export function findEngineCenterEntry(id: string): EngineCenterEntry | undefined {
  return ENGINE_CENTER_ENTRIES.find(entry => entry.id === id)
}

/** Only entries backed by a registered runtime row can be configured or checked. */
export function isEngineCenterRegistered(entry: EngineCenterEntry): boolean {
  return entry.checkName !== undefined
}

/** Only entries backed by a registered runtime row are eligible for the check diagnostic. */
export function isEngineCenterDetectable(entry: EngineCenterEntry): boolean {
  return isEngineCenterRegistered(entry)
}

export const ENGINE_CENTER_FEATURES = [1, 2, 3] as const
export const ENGINE_CENTER_SCENARIOS = [1, 2] as const
export const ENGINE_CENTER_CAPABILITIES = [1, 2] as const
export const ENGINE_CENTER_LIMITS = [1, 2] as const
