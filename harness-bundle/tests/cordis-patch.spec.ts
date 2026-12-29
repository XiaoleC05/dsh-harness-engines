import { readFileSync } from 'node:fs'
import { describe, expect, it } from 'vitest'

/** Model id to the context window declared on that model in `cordis.patch.yml`. */
function engineModelWindows(patch: string): Record<string, number> {
  const windows: Record<string, number> = {}
  let id: string | undefined
  for (const line of patch.split(/\r?\n/)) {
    const model = /^ {14}- id: (?:'([^']+)'|(\S+))\s*$/.exec(line)
    if (model !== null) {
      id = model[1] ?? model[2]
      continue
    }
    const window = /^ {16}contextWindow: (\d+)\s*$/.exec(line)
    if (window !== null && id !== undefined) {
      windows[id] = Number(window[1])
      id = undefined
    }
  }
  return windows
}

describe('harness bundle routes', () => {
  it('enables image input for the models in the desktop template', () => {
    const patch = readFileSync(new URL('../cordis.patch.yml', import.meta.url), 'utf8')
    const rows = patch.split(/^ {4}- id: harness-engine-pi\s*$/mu)[0]!.split(/^ {14}- id: /mu).slice(1)
    expect(rows).toHaveLength(14)
    for (const row of rows) expect(row).toMatch(/^ {16}inputModalities: \[text, image\]\s*$/mu)
  })

  it('changes Grok reasoning effort through its ACP session option instead of the ignored startup flag', () => {
    const patch = readFileSync(new URL('../cordis.patch.yml', import.meta.url), 'utf8')
    const grok = patch.split(/^ {4}- id: harness-engine-grok-build\s*$/mu)[1]!.split(/^ {4}- id: /mu)[0]!
    expect(grok).not.toMatch(/^\s+effort:\s*\[/mu)
    expect(grok).toMatch(/^ {8}configOptions:\s*\r?\n {10}effort: reasoning_effort\s*$/mu)
  })

  it('advertises the Antigravity model id without an effort suffix', () => {
    const patch = readFileSync(new URL('../cordis.patch.yml', import.meta.url), 'utf8')
    const antigravity = patch.split(/^ {4}- id: harness-engine-grok-build\s*$/mu)[0]!
    for (const id of ['gemini-4-hydrogen', 'gemini-4-neon', 'gemini-4-carbon', 'gemini-4-argon']) {
      expect(antigravity).toMatch(new RegExp(`^ {14}- id: ${id}\\s*$`, 'mu'))
    }
    expect(antigravity).not.toContain('gemini-pro-orchestrator')
    expect(patch).not.toContain('gemini-4-hydrogen@effort')
  })

  it('excludes deprecated argon by default while keeping it in the static fallback', () => {
    const patch = readFileSync(new URL('../cordis.patch.yml', import.meta.url), 'utf8')
    const antigravity = patch.split(/^ {4}- id: harness-engine-grok-build\s*$/mu)[0]!
    expect(antigravity).toMatch(/^ {8}unavailableModels: \[gemini-4-argon\]\s*$/mu)
    expect(antigravity).toMatch(/^ {14}- id: gemini-4-argon\s*$/mu)
  })

  it('sets a positive context window on every engine model', () => {
    const patch = readFileSync(new URL('../cordis.patch.yml', import.meta.url), 'utf8')
    expect(engineModelWindows(patch)).toEqual({
      'gemini-4-hydrogen': 1_048_576,
      'gemini-4-neon': 1_048_576,
      'gemini-4-carbon': 1_048_576,
      'gemini-4-argon': 1_048_576,
      default: 256_000,
      'grok-4.7': 500_000,
      'claude-fable-5-2': 1_000_000,
      'claude-opus-5-5': 1_000_000,
      'claude-sonnet-5-5': 1_000_000,
      'claude-haiku-5-5': 1_000_000,
      'gpt-6.1-sol': 872_000,
      'gpt-6-sol': 872_000,
      'gpt-6.2-astra': 872_000,
      'gpt-6.2-sol': 872_000,
      'deepseek-v4-pro': 1_000_000,
      'moonshot-cn/kimi-k3.2-flash': 1_048_576,
      'kimi/kimi-k3.2-flash': 1_048_576,
      'zcode-bigmodel\\glm-5.3-flash': 1_000_000,
    })
  })

  it('loads Pi as part of the bundle with its own provider route', () => {
    const patch = readFileSync(new URL('../cordis.patch.yml', import.meta.url), 'utf8')
    expect(patch).toMatch(/^ {4}- id: harness-engine-pi\s*\r?\n {6}name: 'dsh-harness-engine-pi'/mu)
    expect(patch).toMatch(/^ {10}pi-deepseek:\s*\r?\n {12}provider: deepseek/mu)
  })

  it('adds OpenCode as an ACP engine with the observed model catalog and model-only config mapping', () => {
    const patch = readFileSync(new URL('../cordis.patch.yml', import.meta.url), 'utf8')
    const row = patch.split(/^ {4}- id: harness-engine-opencode\s*$/mu)[1]!.split(/^ {4}- id: /mu)[0]!
    expect(row).toMatch(/^ {6}name: 'dsh-harness-engine-acp'\s*$/mu)
    for (const line of [
      'engine: opencode', 'displayName: OpenCode', 'preset: harness-opencode',
      'command: opencode', 'args: [acp]', 'resume: [load]',
    ]) expect(row).toMatch(new RegExp(`^ {8}${line.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}\\s*$`, 'mu'))
    expect(row).toMatch(/^ {8}configOptions:\s*\r?\n {10}model: model\s*$/mu)
    const env = /^ {12}env:\s*\r?\n {14}OPENCODE_CONFIG_CONTENT: '([^']+)'\s*$/mu.exec(row)
    expect(env).not.toBeNull()
    expect(JSON.parse(env![1]!)).toEqual({
      permission: { edit: 'ask', write: 'ask', bash: 'ask', webfetch: 'ask' },
    })
    expect(row).not.toMatch(/^\s+effort:/mu)
    expect(row).not.toMatch(/^\s+contextWindow:/mu)
    expect(row).not.toMatch(/^\s+efforts:/mu)
    expect(row).not.toMatch(/^\s+defaultEffort:/mu)
    const modelIds = [...row.matchAll(/^ {14}- id: (\S+)\s*$/gmu)].map(match => match[1])
    expect(modelIds).toEqual([
      'opencode/big-pickle',
      'opencode/deepseek-v4.1-flash-free',
      'opencode/flint-v1.1-free',
      'opencode/hy4-flash-free',
      'opencode/iceman-free',
      'opencode/mimo-v2.6-flash-free',
      'opencode/muse-ember-1.1-free',
      'opencode/nemotron-3.5-lightning-free',
      'opencode/nemotron-3.5-super-vl-free',
      'opencode/subq-savant-1.4-free',
      'opencode/tidepool-alpha-free',
    ])
    expect([...row.matchAll(/^ {16}default: true\s*$/gmu)]).toHaveLength(1)
    expect(row.split(/^ {14}- id: opencode\/big-pickle\s*$/mu)[1]!.split(/^ {14}- id: /mu)[0]!)
      .toMatch(/^ {16}default: true\s*$/mu)
    expect([...row.matchAll(/^ {16}inputModalities: \[text, image\]\s*$/gmu)]).toHaveLength(11)
  })

  it('sets OPENCODE_CONFIG_CONTENT only on the OpenCode route, not on other engine routes', () => {
    const patch = readFileSync(new URL('../cordis.patch.yml', import.meta.url), 'utf8')
    const rows = patch.split(/^ {4}- id: /mu).slice(1)
    const withOpenCodeEnv = rows.filter(row => /^ {14}OPENCODE_CONFIG_CONTENT:/mu.test(row))
      .map(row => row.split('\n', 1)[0]!.trim())
    expect(withOpenCodeEnv).toEqual(['harness-engine-opencode'])
    expect(patch.match(/OPENCODE_CONFIG_CONTENT/gmu)).toHaveLength(1)
    const opencode = rows.find(row => /^harness-engine-opencode\s*\r?\n/u.test(row))!
    expect(opencode).toMatch(/^ {12}env:\s*\r?\n {14}OPENCODE_CONFIG_CONTENT:/mu)
    expect(opencode).not.toMatch(/^\s+permission:\s*$/mu)
    expect(opencode).toMatch(/^ {8}configOptions:\s*\r?\n {10}model: model\s*$/mu)
    expect(opencode).not.toMatch(/^\s+modelArgs:/mu)
  })

  it('adds Kimi Code with the live configOptions catalog, thinking mapping, and load resume', () => {
    const patch = readFileSync(new URL('../cordis.patch.yml', import.meta.url), 'utf8')
    const row = patch.split(/^ {4}- id: harness-engine-kimi-code\s*$/mu)[1]!.split(/^ {4}- id: /mu)[0]!
    expect(row).toMatch(/^ {6}name: 'dsh-harness-engine-acp'\s*$/mu)
    for (const line of [
      'engine: kimi-code', 'displayName: Kimi Code', 'preset: harness-kimi-code',
      'command: kimi', 'args: [acp]', 'resume: [load]',
    ]) expect(row).toMatch(new RegExp(`^ {8}${line.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}\\s*$`, 'mu'))
    expect(row).toMatch(/^ {8}configOptions:\s*\r?\n {10}model: model\s*\r?\n {10}effort: thinking\s*$/mu)
    expect(row).toMatch(/^ {8}modelsFromAcpConfigOptions: true\s*$/mu)
    expect(row).toMatch(/^ {8}wireStats: true\s*$/mu)
    expect(row).toMatch(/^ {8}modelCatalogWatchFile: 'D:\/01_DevTools\/kimi-data\/config\.toml'\s*$/mu)
    expect(row).toMatch(/^ {8}unavailableModels: \['kimi\/kimi-k3\.2-flash'\]\s*$/mu)
    expect(row).not.toMatch(/^\s+modelArgs:/mu)
    expect(row).not.toMatch(/^\s+authenticate:/mu)
    expect([...row.matchAll(/^ {14}- id: (\S+)\s*$/gmu)].map(match => match[1])).toEqual([
      'moonshot-cn/kimi-k3.2-flash', 'kimi/kimi-k3.2-flash',
    ])
    expect([...row.matchAll(/^ {16}contextWindow: (\d+)\s*$/gmu)].map(match => match[1])).toEqual(['1048576', '1048576'])
    expect([...row.matchAll(/^ {16}inputModalities: \[text, image\]\s*$/gmu)]).toHaveLength(2)
    expect([...row.matchAll(/^ {16}efforts: \[low, high, max\]\s*$/gmu)]).toHaveLength(2)
    expect([...row.matchAll(/^ {16}defaultEffort: max\s*$/gmu)]).toHaveLength(2)
    expect([...row.matchAll(/^ {16}default: true\s*$/gmu)]).toHaveLength(1)
    expect(row.split(/^ {14}- id: moonshot-cn\/kimi-k3\.2-flash\s*$/mu)[1]!.split(/^ {14}- id: /mu)[0]!)
      .toMatch(/^ {16}default: true\s*$/mu)
  })

  it('adds ZCode via the third-party ACP adapter with literal env paths and a cc-switch-only fallback', () => {
    const patch = readFileSync(new URL('../cordis.patch.yml', import.meta.url), 'utf8')
    const rows = patch.split(/^ {4}- id: /mu).slice(1)
    const row = rows.find(item => /^harness-engine-zcode\s*\r?\n/u.test(item))!
    expect(row).toMatch(/^ {6}name: 'dsh-harness-engine-acp'\s*$/mu)
    for (const line of [
      'engine: zcode', 'displayName: ZCode', 'preset: harness-zcode', 'command: node', 'resume: [load]',
    ]) expect(row).toMatch(new RegExp(`^ {8}${line.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}\\s*$`, 'mu'))
    expect(row).toContain("args: ['D:/01_DevTools/dsh-engine-clis/zcode-acp/node_modules/acp-extension-zcode/dist/cli.js']")
    expect(row).toMatch(/^ {8}configOptions:\s*\r?\n {10}model: model\s*\r?\n {10}effort: thought\s*$/mu)
    expect(row).toMatch(/^ {8}modelsFromAcpConfigOptions: true\s*$/mu)
    expect(row).toMatch(/^ {8}cumulativePromptUsage: true\s*$/mu)
    expect(row).toMatch(/^ {8}modelCatalogSelectionFile: '~\/\.zcode\/v2\/provider_config\.json'\s*$/mu)
    expect(row).toMatch(/^ {8}modelCatalogWatchFile: '~\/\.zcode\/v2\/provider_config\.json'\s*$/mu)
    expect(row).not.toContain('account:bigmodel-individual-coding-plan')
    expect(row).not.toMatch(/^\s+modelArgs:/mu)
    for (const [key, value] of [
      ['ZCODE_BIN', 'D:/01_DevTools/dsh-engine-clis/zcode-cli/glm/zcode.cjs'],
      ['ZCODE_NODE', 'D:/01_DevTools/nodeJS/node.exe'],
      ['ZCODE_BUILTIN_PROVIDER_CONFIG_FILE', 'D:/01_DevTools/dsh-engine-clis/zcode-cli/config/provider/zcode-builtin.json'],
    ]) expect(row).toContain(`${key}: '${value}'`)
    expect(row).not.toContain('D:/01_DevTools/ZCode/')
    expect(row).toContain("ZCODE_NODE: 'D:/01_DevTools/nodeJS/node.exe'")
    const modelIds = [...row.matchAll(/^ {14}- id: '([^']+)'\s*$/gmu)].map(match => match[1])
    expect(modelIds).toEqual(['zcode-bigmodel\\glm-5.3-flash'])
    const modelLine = row.split(/\r?\n/u).find(line => /^ {14}- id:/.test(line))!
    expect(modelLine.match(/\\/g)).toHaveLength(1)
    expect(modelLine).not.toContain('\\\\')
    expect(row).toMatch(/^ {16}name: glm-5\.3-flash\s*$/mu)
    expect(row).toMatch(/^ {16}default: true\s*$/mu)
    expect(row).not.toMatch(/^ {16}efforts:/mu)
    expect(row).not.toMatch(/^ {16}defaultEffort:/mu)
    // The singleton fallback is the shared policy: all four live configured rows inherit this window through ACP.
    expect(row).toMatch(/^ {16}contextWindow: 1000000\s*$/mu)
    expect(row).toMatch(/^ {16}inputModalities: \[text, image\]\s*$/mu)
    const withZcodeEnv = rows.filter(item => /^ {14}ZCODE_BIN:/mu.test(item)).map(item => item.split('\n', 1)[0]!.trim())
    expect(withZcodeEnv).toEqual(['harness-engine-zcode'])
    expect(patch.match(/ZCODE_BIN:/gmu)).toHaveLength(1)
    expect(patch.match(/ZCODE_NODE:/gmu)).toHaveLength(1)
    expect(patch.match(/ZCODE_BUILTIN_PROVIDER_CONFIG_FILE:/gmu)).toHaveLength(1)
  })

  it('adds Oh My Pi as an ACP engine with all 42 advertised models and thinking configOptions', () => {
    const patch = readFileSync(new URL('../cordis.patch.yml', import.meta.url), 'utf8')
    const row = patch.split(/^ {4}- id: harness-engine-oh-my-pi\s*$/mu)[1]!.split(/^ {4}- id: /mu)[0]!
    expect(row).toMatch(/^ {6}name: 'dsh-harness-engine-acp'\s*$/mu)
    for (const line of ['engine: oh-my-pi', 'displayName: Oh My Pi', 'preset: harness-oh-my-pi', 'command: omp', 'args: [--mode, acp, --approval-mode, always-ask]', 'resume: [load]']) {
      expect(row).toMatch(new RegExp(`^ {8}${line.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}\\s*$`, 'mu'))
    }
    expect(row).toMatch(/^ {8}configOptions:\s*\r?\n {10}model: model\s*\r?\n {10}effort: thinking\s*$/mu)
    expect(row).not.toMatch(/^\s+modelArgs:/mu)
    expect(row).not.toMatch(/^\s+env:/mu)
    const ids = [...row.matchAll(/^ {14}- id: (\S+)\s*$/gmu)].map(match => match[1])
    expect(ids).toEqual(['cc-switch-aicode-with/gpt-6.2-sol', 'cc-switch-aicode-with/gpt-6-sol', 'cc-switch-aicode-with/gpt-6-astra', 'cc-switch-aicode-with/claude-fable-5', 'cc-switch-aicode-with/claude-fable-5-1', 'cc-switch-aicode-with/claude-fable-5-2', 'cc-switch-aicode-with/claude-haiku-4-5-20251001', 'cc-switch-aicode-with/claude-haiku-5-5', 'cc-switch-aicode-with/claude-opus-4-6', 'cc-switch-aicode-with/claude-opus-4-7', 'cc-switch-aicode-with/claude-opus-4-8', 'cc-switch-aicode-with/claude-opus-5', 'cc-switch-aicode-with/claude-opus-5-5', 'cc-switch-aicode-with/claude-sonnet-4-6', 'cc-switch-aicode-with/claude-sonnet-5', 'cc-switch-aicode-with/claude-sonnet-5-5', 'cc-switch-aicode-with/gemini-3-flash-preview', 'cc-switch-aicode-with/gemini-3.8-flash', 'cc-switch-aicode-with/gemini-4-argon', 'cc-switch-aicode-with/gemini-4-carbon', 'cc-switch-aicode-with/gemini-4-hydrogen', 'cc-switch-aicode-with/gemini-4-neon', 'cc-switch-aicode-with/gemini-decision-1', 'cc-switch-aicode-with/gpt-5.6-sol', 'cc-switch-aicode-with/gpt-5.6-terra', 'cc-switch-aicode-with/gpt-6.1-sol', 'cc-switch-aicode-with/gpt-6.1-terra', 'cc-switch-aicode-with/gpt-6.2-astra', 'cc-switch-aicode-with/gpt-6.3-astra', 'cc-switch-aicode-with/gpt-image-2', 'cc-switch-aicode-with/gpt-image-2-beta', 'cc-switch-aicode-with/gpt-image-2.5-flare', 'cc-switch-aicode-with/gpt-image-2.5-sunburst', 'cc-switch-aicode-with/gpt-image-2.6-flare', 'cc-switch-aicode-with/gpt-image-2.6-flare-beta', 'cc-switch-aicode-with/gpt-image-2.6-sunburst', 'cc-switch-aicode-with/gpt-image-2.6-sunburst-beta', 'cc-switch-aicode-with/grok-4.5', 'cc-switch-aicode-with/grok-4.6', 'cc-switch-aicode-with/grok-4.7', 'cc-switch-aicode-with/grok-4.7-build-fast', 'cc-switch-aicode-with/grok-imagine-image-2.0'])
    const names = [...row.matchAll(/^ {16}name: ([^\r\n]+?)\s*$/gmu)].map(match => match[1])
    expect(names).toEqual(['GPT-6.2 Sol', 'GPT-6 Sol', 'GPT-6 Astra', 'claude-fable-5', 'claude-fable-5-1', 'claude-fable-5-2', 'claude-haiku-4-5-20251001', 'claude-haiku-5-5', 'claude-opus-4-6', 'claude-opus-4-7', 'claude-opus-4-8', 'claude-opus-5', 'claude-opus-5-5', 'claude-sonnet-4-6', 'claude-sonnet-5', 'claude-sonnet-5-5', 'gemini-3-flash-preview', 'gemini-3.8-flash', 'gemini-4-argon', 'gemini-4-carbon', 'gemini-4-hydrogen', 'gemini-4-neon', 'gemini-decision-1', 'gpt-5.6-sol', 'gpt-5.6-terra', 'gpt-6.1-sol', 'gpt-6.1-terra', 'gpt-6.2-astra', 'gpt-6.3-astra', 'gpt-image-2', 'gpt-image-2-beta', 'gpt-image-2.5-flare', 'gpt-image-2.5-sunburst', 'gpt-image-2.6-flare', 'gpt-image-2.6-flare-beta', 'gpt-image-2.6-sunburst', 'gpt-image-2.6-sunburst-beta', 'grok-4.5', 'grok-4.6', 'grok-4.7', 'grok-4.7-build-fast', 'grok-imagine-image-2.0'])
    expect([...row.matchAll(/^ {16}efforts: \[off, auto, low, medium, high, xhigh, max\]\s*$/gmu)]).toHaveLength(42)
    expect([...row.matchAll(/^ {16}defaultEffort: high\s*$/gmu)]).toHaveLength(42)
    expect([...row.matchAll(/^ {16}inputModalities: \[text, image\]\s*$/gmu)]).toHaveLength(42)
    expect(row).not.toMatch(/^\s+contextWindow:/mu)
    expect([...row.matchAll(/^ {16}default: true\s*$/gmu)]).toHaveLength(1)
    expect(row.split(/^ {14}- id: cc-switch-aicode-with\/gpt-6\.2-sol\s*$/mu)[1]!.split(/^ {14}- id: /mu)[0]!)
      .toMatch(/^ {16}default: true\s*$/mu)
  })

  it('adds MiniMax Code as a node-launched ACP engine whose live ACP catalog falls back to the configured CC Switch custom models', () => {
    const patch = readFileSync(new URL('../cordis.patch.yml', import.meta.url), 'utf8')
    const rows = patch.split(/^ {4}- id: /mu).slice(1)
    const row = rows.find(item => /^harness-engine-minimax-code\s*\r?\n/u.test(item))!
    expect(row).toMatch(/^ {6}name: 'dsh-harness-engine-acp'\s*$/mu)
    for (const line of ['engine: minimax-code', 'displayName: MiniMax Code', 'preset: harness-minimax-code', 'command: node', 'resume: [load]']) {
      expect(row).toMatch(new RegExp(`^ {8}${line.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}\\s*$`, 'mu'))
    }
    expect(row).toContain("args: ['D:/01_DevTools/dsh-engine-clis/minimax-code/node_modules/@minimax-ai/code/cli.js', acp]")
    expect(row).not.toContain('mcode.cmd')
    expect(row).toMatch(/^ {8}configOptions:\s*\r?\n {10}model: model\s*\r?\n {10}effort: thinkingEffort\s*$/mu)
    expect(row).toMatch(/^ {8}modelsFromAcp: true\s*$/mu)
    expect(row).toMatch(/^ {8}cumulativePromptUsage: true\s*$/mu)
    expect(row).toMatch(/^ {8}modelCatalogWatchFile: '~\/\.minimax\/config\.yaml'\s*$/mu)
    expect(row).not.toMatch(/^\s+modelArgs:/mu)
    const ids = [...row.matchAll(/^ {14}- id: (\S+)\s*$/gmu)].map(match => match[1])
    expect(ids).toEqual(['custom_provider:mini-max-payg/MiniMax-M4', 'custom_provider:mini-max-payg/MiniMax-M3.1-Flash', 'custom_provider:mini-max-payg/MiniMax-M3', 'custom_provider:mini-max-payg/MiniMax-M4-Highspeed'])
    const names = [...row.matchAll(/^ {16}name: ([^\r\n]+?)\s*$/gmu)].map(match => match[1])
    expect(names).toEqual(['MiniMax-M4', 'MiniMax-M3.1-Flash', 'MiniMax-M3', 'MiniMax-M4-Highspeed'])
    expect(row).not.toMatch(/^\s+efforts:/mu)
    expect(row).not.toMatch(/^\s+defaultEffort:/mu)
    expect([...row.matchAll(/^ {16}inputModalities: \[text, image\]\s*$/gmu)]).toHaveLength(4)
    expect(row).not.toMatch(/^\s+contextWindow:/mu)
    expect([...row.matchAll(/^ {16}default: true\s*$/gmu)]).toHaveLength(1)
    expect(row.split(/^ {14}- id: custom_provider:mini-max-payg\/MiniMax-M3\.1-Flash\s*$/mu)[1]!.split(/^ {14}- id: /mu)[0]!)
      .toMatch(/^ {16}default: true\s*$/mu)
  })
})
