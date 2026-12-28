/**
 * Skills Console capability policy: catalog parsing, per-engine resolution, instruction rendering,
 * loopback bridge visibility, and harness wiring.
 */
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { homedir, tmpdir } from 'node:os'
import { join } from 'node:path'
import { Context } from '@deepseek-ai/cordis'
import Group from '@deepseek-ai/cordis-plugin-group'
import Loader from '@deepseek-ai/cordis-plugin-loader'
import type { Agent } from '@deepseek-ai/dsh-agent'
import AgentLoop from '@deepseek-ai/dsh-agent-loop'
import { mountAgentLoopTestDependencies } from '@deepseek-ai/dsh-agent-loop-testkit'
import AgentPresets from '@deepseek-ai/dsh-agent-preset-registry'
import { brandString } from '@deepseek-ai/dsh-brand'
import { createUserMessage } from '@deepseek-ai/dsh-llm'
import type { SessionId } from '@deepseek-ai/dsh-session'
import type { ToolDefinition } from '@deepseek-ai/dsh-tools'
import { afterEach, describe, expect, it, vi } from 'vitest'
import HarnessService from '../src/index.ts'
import {
  HARNESS_CAPABILITY_ENGINE_IDS, HarnessCapabilityPolicy, capabilityToolVisible, defaultCapabilityCatalogFile,
  normalizeCapabilityEngineId, parseCapabilityCatalog, readCapabilityCatalog, renderCapabilitySkills, resolveEngineCapabilities,
} from '../src/capability-policy.ts'
import { HarnessMcpBridge } from '../src/mcp.ts'
import type {
  HarnessEngine, HarnessEngineCapabilities, HarnessEngineConversation, HarnessEngineOpenRequest, HarnessEngineTurnOutcome,
} from '../src/types.ts'

interface Cell {
  supported: boolean
  controllable: boolean
  baseline: boolean
  enabled: boolean
  overridden: boolean
}

type CellInput = boolean | Partial<Cell>

const engines = HARNESS_CAPABILITY_ENGINE_IDS.map(id => ({ id, name: id, kind: id === 'dsh' ? 'native' : 'external' }))

function allCells(valueFor: (engine: string) => CellInput = () => false): Record<string, Cell> {
  return Object.fromEntries(HARNESS_CAPABILITY_ENGINE_IDS.map(engine => {
    const value = valueFor(engine)
    return [engine, {
      supported: true, controllable: true, baseline: false, enabled: false, overridden: false,
      ...(typeof value === 'boolean' ? { enabled: value } : value),
    }]
  }))
}

interface SkillFixture {
  id?: string
  name: string
  description?: string
  path?: string
  virtual?: boolean
  origin?: string
  valid?: boolean
  engines?: Record<string, CellInput>
}

function skillFixture(input: SkillFixture): Record<string, unknown> {
  return {
    id: input.id ?? `sk_${input.name}`,
    name: input.name,
    description: input.description ?? `Use ${input.name}.`,
    hash: `hash-${input.name}`,
    origin: input.origin ?? 'dsh',
    valid: input.valid ?? true,
    injectable: true,
    bindings: [],
    ...input.path === undefined ? {} : { path: input.path },
    ...input.virtual === undefined ? {} : { virtual: input.virtual },
    engines: allCells(engine => input.engines?.[engine] ?? false),
  }
}

interface McpFixture {
  id?: string
  name: string
  origin?: string
  bindings?: readonly string[]
  engines?: Record<string, CellInput>
}

function mcpFixture(input: McpFixture): Record<string, unknown> {
  return {
    id: input.id ?? `mc_${input.name}`,
    name: input.name,
    transport: 'stdio',
    fingerprint: `fp-${input.name}`,
    origin: input.origin ?? 'dsh',
    bindings: (input.bindings ?? []).map(engine => ({ engine, label: engine })),
    engines: allCells(engine => input.engines?.[engine] ?? false),
  }
}

function snapshot(skills: readonly unknown[], mcp: readonly unknown[] = []): Record<string, unknown> {
  return { schemaVersion: 1, revision: 1, updatedAt: '2026-12-19T00:00:00.000Z', engines, skills, mcp }
}

function writeSnapshot(directory: string, content: unknown): string {
  const file = join(directory, 'catalog.json')
  writeFileSync(file, typeof content === 'string' ? content : JSON.stringify(content))
  return file
}

const tempDirectories: string[] = []
const contexts: Context[] = []
const bridges: HarnessMcpBridge[] = []

afterEach(async () => {
  for (const ctx of contexts.splice(0)) await ctx.fiber.dispose()
  for (const bridge of bridges.splice(0)) await bridge.stop().catch(() => undefined)
  for (const directory of tempDirectories.splice(0)) rmSync(directory, { recursive: true, force: true })
})

function tempDir(prefix = 'dsh-capabilities-'): string {
  const directory = mkdtempSync(join(tmpdir(), prefix))
  tempDirectories.push(directory)
  return directory
}

describe('capability catalog policy', () => {
  it('reads a snapshot from a temp catalog, resolves the engine, and refreshes on every lookup', () => {
    const directory = tempDir()
    const file = writeSnapshot(directory, snapshot([
      skillFixture({ name: 'code-review', description: 'Review changes', path: '/skills/code-review/SKILL.md', origin: 'dsh', engines: { codex: true, dsh: true } }),
      skillFixture({ name: 'deploy', description: 'Deploy safely', path: '/skills/deploy/SKILL.md', origin: 'claude-code', engines: { 'claude-code': true } }),
    ], [
      mcpFixture({ name: 'github', origin: 'dsh', engines: { codex: true, dsh: true } }),
      mcpFixture({ name: 'linear', origin: 'dsh', engines: { codex: false, dsh: true } }),
    ]))
    const policy = new HarnessCapabilityPolicy(file)

    expect(policy.forEngine('codex')).toEqual({
      engine: 'codex',
      skills: [{ id: 'sk_code-review', name: 'code-review', description: 'Review changes', path: '/skills/code-review/SKILL.md', origin: 'dsh' }],
      nativeMcp: {},
      dshMcp: { github: true, linear: false },
    })
    expect(policy.forEngine('deepseek-harness')).toEqual({
      engine: 'dsh',
      skills: [{ id: 'sk_code-review', name: 'code-review', description: 'Review changes', path: '/skills/code-review/SKILL.md', origin: 'dsh' }],
      nativeMcp: {},
      dshMcp: { github: true, linear: true },
    })
    expect(policy.forEngine('claude-code')).toMatchObject({
      engine: 'claude-code',
      skills: [{ name: 'deploy', origin: 'claude-code' }],
      dshMcp: { github: false, linear: false },
    })
    expect(policy.forEngine('cursor')).toBeUndefined()

    // A rewritten snapshot is visible to the same policy instance: no stale cache.
    writeSnapshot(directory, snapshot([
      skillFixture({ name: 'code-review', description: 'Review changes', path: '/skills/code-review/SKILL.md', origin: 'dsh', engines: { codex: false, dsh: true } }),
    ], [
      mcpFixture({ name: 'github', origin: 'dsh', engines: { codex: false } }),
    ]))
    expect(policy.forEngine('codex')).toEqual({ engine: 'codex', skills: [], nativeMcp: {}, dshMcp: { github: false } })

    rmSync(file)
    expect(policy.forEngine('codex')).toBeUndefined()
  })

  it('falls back to undefined for missing, corrupt, or mismatched snapshots without throwing', () => {
    const directory = tempDir()
    const missing = join(directory, 'missing.json')
    expect(readCapabilityCatalog(missing)).toBeUndefined()
    expect(new HarnessCapabilityPolicy(missing).forEngine('dsh')).toBeUndefined()

    const corrupt = writeSnapshot(directory, '{ "schemaVersion": 1, ')
    expect(readCapabilityCatalog(corrupt)).toBeUndefined()
    expect(new HarnessCapabilityPolicy(corrupt).forEngine('claude-code')).toBeUndefined()
    expect(readCapabilityCatalog(directory)).toBeUndefined()

    for (const raw of [
      null, 42, 'catalog', [], {},
      { schemaVersion: 2, engines, skills: [], mcp: [] },
      { schemaVersion: '1', engines, skills: [], mcp: [] },
      { schemaVersion: 1, engines: 'dsh', skills: [], mcp: [] },
      { schemaVersion: 1, engines, skills: {}, mcp: [] },
      { schemaVersion: 1, engines, skills: [], mcp: {} },
      { schemaVersion: 1, engines, skills: 'no', mcp: [] },
    ]) {
      expect(parseCapabilityCatalog(raw)).toBeUndefined()
    }

    // Malformed entries are skipped instead of rejecting the whole snapshot.
    const parsed = parseCapabilityCatalog({
      schemaVersion: 1, engines,
      skills: [null, 7, { name: '' }, { name: '  ' }, { name: 'ok', engines: { dsh: { enabled: true, supported: true } } }],
      mcp: [null, { name: 5 }, { name: '' }],
    })
    expect(parsed?.skills).toHaveLength(1)
    expect(parsed?.mcp).toEqual([])
    expect(resolveEngineCapabilities(parsed!, 'dsh')).toEqual({
      engine: 'dsh',
      skills: [{ id: 'ok', name: 'ok', description: '', origin: '' }],
      nativeMcp: {},
      dshMcp: {},
    })
  })

  it('resolves all eleven catalog engine ids and normalizes deepseek-harness to dsh', () => {
    expect([...HARNESS_CAPABILITY_ENGINE_IDS]).toHaveLength(11)
    const directory = tempDir()
    const file = writeSnapshot(directory, snapshot(
      HARNESS_CAPABILITY_ENGINE_IDS.map(engine => skillFixture({ name: `only-${engine}`, engines: { [engine]: true } })),
    ))
    const policy = new HarnessCapabilityPolicy(file)
    for (const engine of HARNESS_CAPABILITY_ENGINE_IDS) {
      const resolved = policy.forEngine(engine)
      expect(resolved?.engine).toBe(engine)
      expect(resolved?.skills.map(skill => skill.name)).toEqual([`only-${engine}`])
    }
    expect(policy.forEngine('deepseek-harness')).toEqual(policy.forEngine('dsh'))
    expect(policy.forEngine('deepseek-harness')?.engine).toBe('dsh')
    expect(policy.forEngine('oh-my-pi')?.skills.map(skill => skill.name)).toEqual(['only-oh-my-pi'])
    expect(normalizeCapabilityEngineId('deepseek-harness')).toBe('dsh')
    expect(normalizeCapabilityEngineId('dsh')).toBe('dsh')
    expect(normalizeCapabilityEngineId('claude-code')).toBe('claude-code')
    expect(normalizeCapabilityEngineId('unknown')).toBeUndefined()
    expect(policy.forEngine('')).toBeUndefined()
    expect(policy.forEngine('DSH')).toBeUndefined()
    expect(policy.forEngine('custom-engine')).toBeUndefined()

    // The top-level engine list decides which catalog engines the snapshot covers; an absent list covers all eleven.
    const limited = parseCapabilityCatalog({ schemaVersion: 1, engines: [{ id: 'dsh', name: 'DSH' }, { id: 'codex' }], skills: [], mcp: [] })
    expect(resolveEngineCapabilities(limited!, 'dsh')).toEqual({ engine: 'dsh', skills: [], nativeMcp: {}, dshMcp: {} })
    expect(resolveEngineCapabilities(limited!, 'codex')).toBeDefined()
    expect(resolveEngineCapabilities(limited!, 'pi')).toBeUndefined()
    const bare = parseCapabilityCatalog({ schemaVersion: 1, skills: [], mcp: [] })
    expect(resolveEngineCapabilities(bare!, 'minimax-code')).toBeDefined()
  })

  it('includes only enabled, supported, valid skills, keeps the first enabled variant per name, and stays in catalog order', () => {
    const directory = tempDir()
    const file = writeSnapshot(directory, snapshot([
      skillFixture({ id: 'sk_alpha_off', name: 'alpha', description: 'Alpha unsupported', path: '/a.md', engines: { codex: { enabled: true, supported: false } } }),
      skillFixture({ id: 'sk_alpha_on', name: 'alpha', description: 'Alpha', path: '/a.md', engines: { codex: true } }),
      skillFixture({ id: 'sk_beta_invalid', name: 'beta', description: 'Beta invalid', path: '/b.md', valid: false, engines: { codex: true } }),
      skillFixture({ id: 'sk_beta_on', name: 'beta', description: 'Beta', path: '/b.md', engines: { codex: true } }),
      skillFixture({ id: 'sk_gamma_first', name: 'gamma', description: 'First gamma', path: '/gamma/first.md', engines: { codex: true } }),
      skillFixture({ id: 'sk_gamma_second', name: 'gamma', description: 'Second gamma', path: '/gamma/second.md', engines: { codex: true } }),
      skillFixture({ id: 'sk_delta', name: 'delta', description: 'Disabled', path: '/d.md', engines: { codex: false } }),
      skillFixture({ id: 'sk_blank', name: '   ', description: 'No name', path: '/blank.md', engines: { codex: true } }),
      skillFixture({ id: 'sk_epsilon', name: 'epsilon', description: 'Virtual', origin: 'dsh', virtual: true, engines: { codex: true } }),
      skillFixture({ id: 'sk_zeta', name: 'zeta', description: 'Unsupported cell', path: '/z.md', engines: { codex: { enabled: true, supported: false } } }),
    ]))
    const policy = new HarnessCapabilityPolicy(file)
    expect(policy.forEngine('codex')?.skills).toEqual([
      { id: 'sk_alpha_on', name: 'alpha', description: 'Alpha', path: '/a.md', origin: 'dsh' },
      { id: 'sk_beta_on', name: 'beta', description: 'Beta', path: '/b.md', origin: 'dsh' },
      { id: 'sk_gamma_first', name: 'gamma', description: 'First gamma', path: '/gamma/first.md', origin: 'dsh' },
      { id: 'sk_epsilon', name: 'epsilon', description: 'Virtual', virtual: true, origin: 'dsh' },
    ])
    // Cells enabled for another engine do not leak, and an absent cell enables nothing.
    expect(policy.forEngine('pi')?.skills).toEqual([])
    const sparse = parseCapabilityCatalog({
      schemaVersion: 1, engines, mcp: [],
      skills: [
        { id: 'sk_missing', name: 'missing', description: 'No codex cell', origin: 'dsh', valid: true, engines: { dsh: { enabled: true, supported: true } } },
        { id: 'sk_nosupport', name: 'nosupport', description: 'No supported flag', origin: 'dsh', valid: true, engines: { codex: { enabled: true } } },
        { id: 'sk_supported', name: 'supported', description: 'Enabled', origin: 'dsh', valid: true, engines: { codex: { enabled: true, supported: true } } },
      ],
    })
    expect(resolveEngineCapabilities(sparse!, 'codex')?.skills.map(skill => skill.name)).toEqual(['supported'])
  })

  it('maps DSH MCP servers and native MCP bindings per engine', () => {
    const directory = tempDir()
    const file = writeSnapshot(directory, snapshot([], [
      mcpFixture({ name: 'github', origin: 'dsh', engines: { codex: true, 'claude-code': false, pi: false } }),
      mcpFixture({ name: 'linear', origin: 'dsh', engines: { codex: false, 'claude-code': true, pi: { enabled: true, supported: false } } }),
      mcpFixture({ name: 'ctx7', origin: 'dsh', engines: { codex: true } }),
      { id: 'mc_manual', name: 'manual', transport: 'http', fingerprint: 'fp-manual', origin: 'dsh', bindings: [], engines: { codex: { supported: true, controllable: true, baseline: true, enabled: true, overridden: false } } },
      mcpFixture({ name: 'filesystem', origin: 'claude-code', bindings: ['claude-code'], engines: { 'claude-code': true, codex: true } }),
      mcpFixture({ name: 'playwright', origin: 'pi', bindings: ['pi'], engines: { pi: false, codex: true } }),
      mcpFixture({ name: 'multi', origin: 'claude-code', bindings: ['claude-code'], engines: { 'claude-code': false } }),
      mcpFixture({ name: 'multi', origin: 'claude-code', bindings: ['claude-code'], engines: { 'claude-code': true } }),
      mcpFixture({ name: 'off', origin: 'claude-code', bindings: ['claude-code'], engines: { 'claude-code': false } }),
      mcpFixture({ name: 'off', origin: 'claude-code', bindings: ['claude-code'], engines: { 'claude-code': false } }),
      mcpFixture({ name: 'unbound', origin: 'codex', bindings: ['codex'], engines: { codex: true } }),
      mcpFixture({ name: 'hyphen-server', origin: 'pi', bindings: ['pi'], engines: { pi: true } }),
    ]))
    const policy = new HarnessCapabilityPolicy(file)

    expect(policy.forEngine('codex')).toMatchObject({
      nativeMcp: { unbound: true },
      dshMcp: { github: true, linear: false, ctx7: true, manual: true },
    })
    expect(Object.keys(policy.forEngine('codex')!.nativeMcp)).toEqual(['unbound'])
    expect(Object.keys(policy.forEngine('codex')!.dshMcp).sort()).toEqual(['ctx7', 'github', 'linear', 'manual'])

    const claude = policy.forEngine('claude-code')!
    expect(claude.dshMcp).toEqual({ github: false, linear: true, ctx7: false })
    expect(claude.nativeMcp).toEqual({ filesystem: true, multi: true, off: false })

    const pi = policy.forEngine('pi')!
    expect(pi.dshMcp).toEqual({ github: false, linear: true, ctx7: false })
    expect(pi.nativeMcp).toEqual({ playwright: false, 'hyphen-server': true })
  })

  it('derives the default catalog path from DSH_HOME without reading a real profile', () => {
    const expected = join(process.env.DSH_HOME || join(homedir(), '.dsh'), 'storages', 'dsh-skills-console', 'catalog.json')
    expect(defaultCapabilityCatalogFile()).toBe(expected)
    expect(new HarnessCapabilityPolicy().catalogFile).toBe(expected)
  })
})

describe('unified skills section', () => {
  it('renders file-backed, virtual, pathless, and empty skill sets', () => {
    const capabilities: HarnessEngineCapabilities = {
      engine: 'claude-code',
      skills: [
        { id: 'a', name: 'code-review', description: 'Review changes', path: 'C:\\skills\\code-review\\SKILL.md', origin: 'dsh' },
        { id: 'b', name: 'outline', description: 'Outline a document', virtual: true, origin: 'dsh' },
        { id: 'c', name: 'helper', description: 'Helper notes', origin: 'dsh' },
        { id: 'd', name: 'deploy', description: 'Deploy\nsafely', path: '/skills/deploy/SKILL.md', origin: 'claude-code' },
        { id: 'e', name: 'bare', description: '', origin: 'dsh' },
      ],
      nativeMcp: {},
      dshMcp: {},
    }
    expect(renderCapabilitySkills('Claude Code', capabilities)).toBe([
      '## Unified skills enabled for Claude Code',
      '',
      '- code-review: Review changes — read C:\\skills\\code-review\\SKILL.md before applying',
      '- outline: Outline a document — load with the DSH skill tool when the dsh MCP server is mounted',
      '- helper: Helper notes — load with the DSH skill tool when the dsh MCP server is mounted',
      '- deploy: Deploy safely — read /skills/deploy/SKILL.md before applying',
      '- bare — load with the DSH skill tool when the dsh MCP server is mounted',
    ].join('\n'))

    expect(renderCapabilitySkills('Codex', { engine: 'codex', skills: [], nativeMcp: {}, dshMcp: { github: false } })).toBe([
      '## Unified skills enabled for Codex',
      '',
      'No skills are enabled for this engine. Do not use skills from any other source.',
    ].join('\n'))
  })
})

describe('capabilityToolVisible', () => {
  const base = (overrides: Partial<HarnessEngineCapabilities>): HarnessEngineCapabilities => ({
    engine: 'codex', skills: [], nativeMcp: {}, dshMcp: {}, ...overrides,
  })
  const nativeSkill = { id: 'n', name: 'native', description: '', path: '/native/SKILL.md', origin: 'claude-code' }

  it('keeps every tool visible without capabilities', () => {
    for (const name of ['skill', 'mcp__github__create_issue', 'memory_search', 'mcp__dsh__skill']) {
      expect(capabilityToolVisible(undefined, name)).toBe(true)
    }
  })

  it('keeps the skill tool only while a DSH registry skill is enabled', () => {
    expect(capabilityToolVisible(base({ skills: [nativeSkill] }), 'skill')).toBe(false)
    expect(capabilityToolVisible(base({ skills: [nativeSkill, { id: 'd', name: 'review', description: '', path: '/review/SKILL.md', origin: 'dsh' }] }), 'skill')).toBe(true)
    expect(capabilityToolVisible(base({ skills: [{ id: 'v', name: 'virtual', description: '', origin: 'dsh', virtual: true }] }), 'skill')).toBe(true)
    expect(capabilityToolVisible(base({ skills: [{ id: 'p', name: 'pathless', description: '', origin: 'dsh' }] }), 'skill')).toBe(true)
    // Virtual and pathless DSH skills are loaded through the skill tool even without the origin tag.
    expect(capabilityToolVisible(base({ skills: [nativeSkill, { id: 'v', name: 'virtual', description: '', virtual: true, origin: 'external' }] }), 'skill')).toBe(true)
    expect(capabilityToolVisible(base({ skills: [{ id: 'p', name: 'pathless', description: '', origin: 'external' }] }), 'skill')).toBe(true)
    expect(capabilityToolVisible(base({ skills: [nativeSkill] }), 'memory_search')).toBe(true)
  })

  it('hides DSH MCP tools only for servers listed as disabled and keeps unknown servers visible', () => {
    const caps = base({ dshMcp: { github: false, linear: true, 'my-server': false, 'dot.server': false } })
    expect(capabilityToolVisible(caps, 'mcp__github__create_issue')).toBe(false)
    expect(capabilityToolVisible(caps, 'mcp__github__')).toBe(false)
    expect(capabilityToolVisible(caps, 'mcp__my-server__search')).toBe(false)
    expect(capabilityToolVisible(caps, 'mcp__dot.server__search')).toBe(false)
    expect(capabilityToolVisible(caps, 'mcp__linear__list_issues')).toBe(true)
    expect(capabilityToolVisible(caps, 'mcp__unknown__anything')).toBe(true)
    expect(capabilityToolVisible(caps, 'mcp__github_extra__anything')).toBe(true)
    expect(capabilityToolVisible(caps, 'mcp__github')).toBe(true)
    expect(capabilityToolVisible(caps, 'memory_search')).toBe(true)
    // Native MCP servers are enforced by the adapters, not by the loopback bridge filter.
    expect(capabilityToolVisible(base({ nativeMcp: { github: false } }), 'mcp__github__create_issue')).toBe(true)
  })
})

function agentStub(id: string): Agent {
  return { id, session: {} } as unknown as Agent
}

function bridgeContext(tools: unknown): Context {
  return { get: (name: string) => name === 'tools' ? tools : undefined } as unknown as Context
}

function echoTool(name: string): ToolDefinition {
  return {
    name,
    description: `Tool ${name}.`,
    parameters: { type: 'object', properties: {} },
    output: { schema: { type: 'string' }, render: (_args, value) => [{ type: 'text', text: String(value) }] },
    execute: async () => name,
  }
}

function stubTools(names: readonly string[], run: (name: string, agent: Agent) => string = name => `ran:${name}`): unknown {
  const definitions = names.map(echoTool)
  const byName = new Map(definitions.map(definition => [definition.name, definition]))
  return {
    getAll: () => definitions.map(definition => ({ name: definition.name, description: definition.description, parameters: definition.parameters })),
    get: (name: string) => byName.get(name),
    execute: async ({ calls, agent }: { calls: readonly { name: string }[], agent: Agent }) => ({
      results: calls.map(call => ({ callId: `call-${call.name}`, result: { content: [{ type: 'text', text: run(call.name, agent) }], isError: false } })),
      additionalContexts: [],
      concluded: true,
    }),
  }
}

interface McpEnvelope { status: number, message?: Record<string, unknown> }

/** POST one JSON-RPC body, reading a plain JSON or single-event SSE answer. */
async function mcpRequest(url: string, body: unknown): Promise<McpEnvelope> {
  const response = await fetch(url, {
    method: 'POST',
    headers: { 'content-type': 'application/json', accept: 'application/json, text/event-stream' },
    body: JSON.stringify(body),
  })
  const text = await response.text()
  if (text.length === 0) return { status: response.status }
  const type = response.headers.get('content-type') ?? ''
  const payload = type.includes('text/event-stream')
    ? text.split('\n').filter(line => line.startsWith('data:')).map(line => line.slice(5).trim()).join('')
    : text
  try {
    return { status: response.status, message: JSON.parse(payload) as Record<string, unknown> }
  } catch {
    return { status: response.status }
  }
}

/** Initialize a connection and list the tools an endpoint offers. */
async function toolsOf(url: string): Promise<Array<{ name: string }>> {
  await mcpRequest(url, {
    jsonrpc: '2.0',
    id: 1,
    method: 'initialize',
    params: { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'harness-test', version: '0' } },
  })
  await mcpRequest(url, { jsonrpc: '2.0', method: 'notifications/initialized' })
  const listed = await mcpRequest(url, { jsonrpc: '2.0', id: 2, method: 'tools/list' })
  return ((listed.message?.result as { tools?: Array<{ name: string }> } | undefined)?.tools) ?? []
}

/** Call one tool and return its first text block. */
async function callTool(url: string, name: string, args: Record<string, unknown>): Promise<string> {
  const called = await mcpRequest(url, { jsonrpc: '2.0', id: 3, method: 'tools/call', params: { name, arguments: args } })
  const result = called.message?.result as { content?: Array<{ text?: string }> } | undefined
  return result?.content?.[0]?.text ?? ''
}

describe('HarnessMcpBridge visible filter', () => {
  it('normalizes missing object types and isolates malformed schemas from the SDK and MCP list', async () => {
    const cycle: Record<string, unknown> = {}
    cycle.self = cycle
    const rows = [
      echoTool('ok'),
      { ...echoTool('untyped'), parameters: { properties: { path: { type: 'string' } }, additionalProperties: false } },
      { ...echoTool('array'), parameters: { type: 'array' } },
      { ...echoTool('required'), parameters: { type: 'object', required: [7] } },
      { ...echoTool('invalid'), parameters: { type: 'object', properties: [] } },
      { ...echoTool('cycle'), parameters: { type: 'object', properties: cycle } },
    ]
    const warn = vi.fn()
    const bridge = new HarnessMcpBridge(bridgeContext({
      getAll: () => rows, get: (name: string) => rows.find(row => row.name === name),
    }), { tools: undefined, warn })
    bridges.push(bridge)
    const endpoint = (await bridge.endpointFor(agentStub('schema')))!
    expect(await toolsOf(endpoint.url)).toEqual([
      expect.objectContaining({ name: 'ok' }),
      expect.objectContaining({ name: 'untyped', inputSchema: {
        type: 'object', properties: { path: { type: 'string' } }, additionalProperties: false,
      } }),
    ])
    expect(endpoint.captureTools().declarations.map(tool => tool.name)).toEqual(['ok', 'untyped'])
    expect(await callTool(endpoint.url, 'invalid', {})).toContain('unknown tool')
    expect(warn).toHaveBeenCalled()
  })

  it('isolates an ambiguous definition when listing allowed tools', async () => {
    const warn = vi.fn()
    const bridge = new HarnessMcpBridge(bridgeContext({
      getAll() { throw new Error('ambiguous registry') },
      get(name: string) {
        if (name === 'collision') throw new Error('ambiguous tool')
        return echoTool(name)
      },
    }), { tools: ['collision', 'safe', 'hidden'], visible: (_, name) => name !== 'hidden', warn })
    bridges.push(bridge)
    const endpoint = (await bridge.endpointFor(agentStub('duplicates')))!
    expect((await toolsOf(endpoint.url)).map(tool => tool.name)).toEqual(['safe'])
    expect(warn).toHaveBeenCalled()
    expect(await callTool(endpoint.url, 'collision', {})).toContain('unknown tool')
  })

  it.each(['run_code', 'cua_run_code'])('serializes %s per session, rechecks visibility and releases the queue after errors', async name => {
    const started = Promise.withResolvers<void>()
    const resume = Promise.withResolvers<void>()
    const order: string[] = []
    let visible = true
    const checked = Promise.withResolvers<void>()
    let checks = 0
    const bridge = new HarnessMcpBridge(bridgeContext({
      get: echoTool,
      execute: async ({ agent }: { agent: Agent }) => {
        order.push(agent.id)
        if (order.length === 1) {
          started.resolve()
          await resume.promise
          throw new Error('first execution failed')
        }
        return { results: [{ result: { content: [{ type: 'text', text: 'ok' }], isError: false } }], additionalContexts: [] }
      },
    }), { tools: undefined, warn: vi.fn(), visible: agent => {
      if (agent.id === 'first' && ++checks === 2) checked.resolve()
      return visible
    } })
    bridges.push(bridge)
    const first = (await bridge.endpointFor(agentStub('first')))!.url
    const second = (await bridge.endpointFor(agentStub('second')))!.url
    const a = callTool(first, name, {})
    await started.promise
    const b = callTool(first, name, {})
    try {
      await checked.promise
      expect(await callTool(second, name, {})).toBe('ok')
      expect(order).toEqual(['first', 'second'])
      visible = false
    } finally { resume.resolve() }
    expect(await a).toContain('first execution failed')
    expect(await b).toContain('unknown tool')
    visible = true
    expect(await callTool(first, name, {})).toBe('ok')
    expect(order).toEqual(['first', 'second', 'first'])
  })

  const caps: HarnessEngineCapabilities = {
    engine: 'codex',
    skills: [{ id: 'n', name: 'native', description: '', path: '/native/SKILL.md', origin: 'claude-code' }],
    nativeMcp: {},
    dshMcp: { github: false, linear: true },
  }

  it('applies the allowlist and the visible filter together when listing and calling', async () => {
    const executed: string[] = []
    const tools = stubTools(['skill', 'memory_search', 'mcp__github__create_issue', 'mcp__linear__list', 'secret_tool'], name => {
      executed.push(name)
      return `ran:${name}`
    })
    const warn = vi.fn()
    const visible = vi.fn((_agent: Agent, name: string) => name !== 'secret_tool' && capabilityToolVisible(caps, name))
    const bridge = new HarnessMcpBridge(bridgeContext(tools), {
      tools: ['skill', 'memory_search', 'mcp__github__create_issue', 'mcp__linear__list'], visible, warn,
    })
    bridges.push(bridge)
    const agent = agentStub('agent-visible')
    const endpoint = await bridge.endpointFor(agent)
    expect(endpoint).toBeDefined()
    const url = endpoint!.url

    expect((await toolsOf(url)).map(tool => tool.name)).toEqual(['memory_search', 'mcp__linear__list'])
    expect(await callTool(url, 'memory_search', { query: 'x' })).toBe('ran:memory_search')
    expect(await callTool(url, 'secret_tool', {})).toBe('unknown tool "secret_tool"')
    const refused = await mcpRequest(url, { jsonrpc: '2.0', id: 4, method: 'tools/call', params: { name: 'secret_tool', arguments: {} } })
    expect(refused.message?.result).toMatchObject({ isError: true, content: [{ type: 'text', text: 'unknown tool "secret_tool"' }] })
    expect(await callTool(url, 'skill', {})).toBe('unknown tool "skill"')
    expect(await callTool(url, 'mcp__github__create_issue', {})).toBe('unknown tool "mcp__github__create_issue"')
    expect(await callTool(url, 'mcp__linear__list', {})).toBe('ran:mcp__linear__list')
    expect(await callTool(url, 'never_listed', {})).toBe('unknown tool "never_listed"')
    expect(executed).toEqual(['memory_search', 'mcp__linear__list'])
    expect(warn).not.toHaveBeenCalled()
    expect(visible).toHaveBeenCalledWith(agent, 'memory_search')
  })

  it('treats a throwing visible filter as invisible and warns', async () => {
    const executed: string[] = []
    const tools = stubTools(['explodes', 'fine'], name => {
      executed.push(name)
      return `ran:${name}`
    })
    const warn = vi.fn()
    const bridge = new HarnessMcpBridge(bridgeContext(tools), {
      tools: undefined,
      visible: (_agent, name) => {
        if (name === 'explodes') throw new Error('boom')
        return true
      },
      warn,
    })
    bridges.push(bridge)
    const url = (await bridge.endpointFor(agentStub('agent-throws')))!.url
    expect((await toolsOf(url)).map(tool => tool.name)).toEqual(['fine'])
    expect(await callTool(url, 'explodes', {})).toBe('unknown tool "explodes"')
    expect(await callTool(url, 'fine', {})).toBe('ran:fine')
    expect(executed).toEqual(['fine'])
    expect(warn).toHaveBeenCalledWith(expect.stringContaining('explodes'), expect.any(Error))
  })

  it('passes each endpoint its own Agent and keeps legacy behavior without a visible filter', async () => {
    const tools = stubTools(['alpha', 'beta'])
    const perAgent = new HarnessMcpBridge(bridgeContext(tools), {
      tools: undefined,
      visible: (agent, name) => agent.id === 'agent-alpha' ? name === 'alpha' : name === 'beta',
      warn: vi.fn(),
    })
    bridges.push(perAgent)
    const alpha = (await perAgent.endpointFor(agentStub('agent-alpha')))!.url
    const beta = (await perAgent.endpointFor(agentStub('agent-beta')))!.url
    expect((await toolsOf(alpha)).map(tool => tool.name)).toEqual(['alpha'])
    expect((await toolsOf(beta)).map(tool => tool.name)).toEqual(['beta'])
    expect(await callTool(alpha, 'beta', {})).toBe('unknown tool "beta"')
    expect(await callTool(alpha, 'alpha', {})).toBe('ran:alpha')
    expect(await callTool(beta, 'beta', {})).toBe('ran:beta')

    const legacy = new HarnessMcpBridge(bridgeContext(tools), { tools: ['alpha', 'beta'], warn: vi.fn() })
    bridges.push(legacy)
    const legacyUrl = (await legacy.endpointFor(agentStub('agent-legacy')))!.url
    expect((await toolsOf(legacyUrl)).map(tool => tool.name)).toEqual(['alpha', 'beta'])
    expect(await callTool(legacyUrl, 'beta', {})).toBe('ran:beta')

    const empty = new HarnessMcpBridge(bridgeContext(tools), { tools: [], warn: vi.fn() })
    bridges.push(empty)
    const emptyUrl = (await empty.endpointFor(agentStub('agent-empty')))!.url
    expect(await toolsOf(emptyUrl)).toEqual([])
    expect(await callTool(emptyUrl, 'alpha', {})).toBe('unknown tool "alpha"')
  })
})

interface OpenLog {
  readonly opens: HarnessEngineOpenRequest[]
  readonly turns: string[][]
  invoke?: (url: string) => Promise<void>
}

function scriptedEngine(id: string, displayName: string, log: OpenLog): HarnessEngine {
  return {
    id,
    displayName,
    preset: 'harness-fake',
    routes: { fake: { displayName: 'Fake', models: [{ id: 'm1', name: 'M1' }], env: {}, credentialEnv: {} } },
    defaultModel: { provider: 'fake', model: 'm1' },
    permission: { presets: {}, fallback: 'reject' },
    idleTimeoutMs: 60_000,
    open: (request) => {
      log.opens.push(request)
      const ended = Promise.withResolvers<void>()
      const conversation: HarnessEngineConversation = {
        externalSessionId: request.resume?.externalSessionId ?? `conversation-${log.opens.length}`,
        closed: ended.promise,
        close: async () => { ended.resolve() },
        turn: async (turn): Promise<HarnessEngineTurnOutcome> => {
          log.turns.push([...turn.text])
          turn.delivered()
          if (log.invoke) await log.invoke(request.mcpServers![0]!.url)
          turn.emit({ kind: 'text', text: `engine:${turn.text.join('|')}` })
          return { kind: 'completed' }
        },
      }
      return Promise.resolve(conversation)
    },
  }
}

async function serviceHarness(catalogFile: string, engineId = 'claude-code', displayName = 'Claude Code'): Promise<{ ctx: Context; log: OpenLog }> {
  const ctx = new Context()
  contexts.push(ctx)
  ctx.baseUrl = new URL('./', import.meta.url).href
  await ctx.plugin(Loader)
  ctx.loader.builtins.group = Group
  await mountAgentLoopTestDependencies(ctx, { workingDirectory: false })
  await ctx.plugin(AgentLoop, {})
  await ctx.plugin(AgentPresets, { default: 'standard' })
  for (const id of ['standard', 'harness-fake']) {
    await ctx.plugin({
      inject: ['agentPresets'],
      async* apply(child: Context) { yield await child.agentPresets.register({ id, plugins: [] }) },
    })
  }
  await ctx.plugin(HarnessService, { capabilities: { catalogFile } })
  const log: OpenLog = { opens: [], turns: [] }
  await ctx.plugin({
    inject: ['harness'],
    apply: (child: Context) => { child.harness.registerEngine(scriptedEngine(engineId, displayName, log)) },
  })
  return { ctx, log }
}

async function agentFor(ctx: Context, id: string): Promise<Agent> {
  const directory = tempDir('dsh-capabilities-session-')
  const handle = await ctx.agents.create({
    sessionId: brandString<SessionId>(id),
    agentOptions: { provider: 'fake', model: 'm1' },
    meta: { cwd: directory, agentPreset: 'harness-fake' },
    setup: async (agentCtx: Context) => { await ctx.agentPresets.mount(agentCtx, 'harness-fake') },
  })
  return handle.agent
}

async function follow(agent: Agent, source: unknown, text: string): Promise<void> {
  agent.followup(createUserMessage({ content: [{ type: 'text', text }], source: source as never }))
  await agent.whenIdle()
}

async function sendText(agent: Agent, text: string): Promise<void> {
  await follow(agent, { kind: 'user' }, text)
}

async function lastTurnErrorCode(agent: Agent): Promise<string | undefined> {
  for (const event of [...(await agent.session.readEvents())].reverse()) {
    if (event.type !== 'turn/end') continue
    const reason = event.data.reason as { kind?: string; error?: { code?: string } }
    return reason.kind === 'error' ? reason.error?.code : undefined
  }
  return undefined
}

describe('harness capability wiring', () => {
  it('opens the engine conversation with resolved capabilities and appends the unified skills section', async () => {
    const directory = tempDir()
    const file = writeSnapshot(directory, snapshot([
      skillFixture({ name: 'code-review', description: 'Review changes', path: '/skills/code-review/SKILL.md', origin: 'dsh', engines: { 'claude-code': true, dsh: true } }),
      skillFixture({ name: 'deploy', description: 'Deploy safely', path: '/skills/deploy/SKILL.md', origin: 'claude-code', engines: { 'claude-code': true } }),
      skillFixture({ name: 'hidden', description: 'Off', path: '/skills/hidden/SKILL.md', origin: 'claude-code', engines: { 'claude-code': false } }),
    ], [
      mcpFixture({ name: 'github', origin: 'dsh', engines: { 'claude-code': false, dsh: true } }),
      mcpFixture({ name: 'linear', origin: 'dsh', engines: { 'claude-code': true } }),
      mcpFixture({ name: 'filesystem', origin: 'claude-code', bindings: ['claude-code'], engines: { 'claude-code': true } }),
    ]))
    const { ctx, log } = await serviceHarness(file)
    const agent = await agentFor(ctx, 'caps-open')
    await sendText(agent, 'hello')

    expect(log.turns).toEqual([['hello']])
    expect(log.opens).toHaveLength(1)
    expect(log.opens[0]?.capabilities).toEqual({
      engine: 'claude-code',
      skills: [
        { id: 'sk_code-review', name: 'code-review', description: 'Review changes', path: '/skills/code-review/SKILL.md', origin: 'dsh' },
        { id: 'sk_deploy', name: 'deploy', description: 'Deploy safely', path: '/skills/deploy/SKILL.md', origin: 'claude-code' },
      ],
      nativeMcp: { filesystem: true },
      dshMcp: { github: false, linear: true },
    })
    const instructions = log.opens[0]?.instructions ?? ''
    expect(instructions).toContain('## Execution environment')
    expect(instructions).toContain([
      '## Unified skills enabled for Claude Code',
      '',
      '- code-review: Review changes — read /skills/code-review/SKILL.md before applying',
      '- deploy: Deploy safely — read /skills/deploy/SKILL.md before applying',
    ].join('\n'))
    expect(instructions.indexOf('## Execution environment')).toBeLessThan(instructions.indexOf('## Unified skills enabled for Claude Code'))
    expect(instructions).not.toContain('hidden')

    // Visibility follows the bound engine and the snapshot current at call time.
    expect(ctx.harness.mcpToolVisible(agent, 'skill')).toBe(true)
    expect(ctx.harness.mcpToolVisible(agent, 'mcp__github__create_issue')).toBe(false)
    expect(ctx.harness.mcpToolVisible(agent, 'mcp__linear__list_issues')).toBe(true)
    expect(ctx.harness.mcpToolVisible(agent, 'mcp__never_scanned__tool')).toBe(true)
    writeSnapshot(directory, snapshot([
      skillFixture({ name: 'deploy', description: 'Deploy safely', path: '/skills/deploy/SKILL.md', origin: 'claude-code', engines: { 'claude-code': true } }),
    ], [
      mcpFixture({ name: 'github', origin: 'dsh', engines: { 'claude-code': true } }),
    ]))
    expect(ctx.harness.mcpToolVisible(agent, 'skill')).toBe(false)
    expect(ctx.harness.mcpToolVisible(agent, 'mcp__github__create_issue')).toBe(true)
    expect(ctx.harness.mcpToolVisible(agent, 'mcp__linear__list_issues')).toBe(true)
  })

  it('drops skill catalogs and disabled skill invocations while keeping enabled invocations and user input', async () => {
    const directory = tempDir()
    const file = writeSnapshot(directory, snapshot([
      skillFixture({ name: 'review', description: 'Review', path: '/skills/review/SKILL.md', origin: 'dsh', engines: { 'claude-code': true } }),
      skillFixture({ name: 'hidden', description: 'Hidden', path: '/skills/hidden/SKILL.md', origin: 'claude-code', engines: { 'claude-code': false } }),
    ]))
    const { ctx, log } = await serviceHarness(file)
    const agent = await agentFor(ctx, 'caps-input')
    await sendText(agent, 'hello')
    expect(log.turns).toEqual([['hello']])

    await follow(agent, { kind: 'skill-catalog', form: 'catalog', entries: [] }, 'CATALOG')
    expect(log.turns).toEqual([['hello']])
    expect(await lastTurnErrorCode(agent)).toBe('HARNESS_ENGINE_NO_INPUT')

    await follow(agent, { kind: 'skill-invocation', name: 'hidden', form: 'instructions' }, 'HIDDEN INSTRUCTIONS')
    expect(log.turns).toEqual([['hello']])
    await sendText(agent, 'after hidden')
    expect(log.turns).toEqual([['hello'], ['after hidden']])

    agent.followup(createUserMessage({
      content: [{ type: 'text', text: 'REVIEW INSTRUCTIONS' }],
      source: { kind: 'skill-invocation', name: 'review', form: 'instructions' } as never,
    }))
    agent.followup(createUserMessage({
      content: [{ type: 'text', text: 'CATALOG AGAIN' }],
      source: { kind: 'skill-catalog', form: 'catalog' } as never,
    }))
    await agent.whenIdle()
    expect(log.turns).toEqual([['hello'], ['after hidden'], ['REVIEW INSTRUCTIONS']])

    await follow(agent, { kind: 42, form: 'note' }, 'odd source')
    expect(log.turns.at(-1)).toEqual(['odd source'])
  })

  it('hands the bridge a binding-aware visible filter', async () => {
    const directory = tempDir()
    const file = writeSnapshot(directory, snapshot([
      skillFixture({ name: 'disabled-dsh', description: 'Off', path: '/skills/off/SKILL.md', origin: 'dsh', engines: { 'claude-code': false, dsh: true } }),
      skillFixture({ name: 'deploy', description: 'Native', path: '/skills/deploy/SKILL.md', origin: 'claude-code', engines: { 'claude-code': true } }),
    ], [
      mcpFixture({ name: 'github', origin: 'dsh', engines: { 'claude-code': false, dsh: true } }),
      mcpFixture({ name: 'linear', origin: 'dsh', engines: { 'claude-code': true, dsh: true } }),
    ]))
    const { ctx, log } = await serviceHarness(file)
    for (const name of ['skill', 'mcp__github__create_issue', 'mcp__linear__list_issues', 'mcp__unscanned__ping', 'memory_search']) {
      ctx.tools.register(echoTool(name))
    }
    const agent = await agentFor(ctx, 'caps-bridge')
    // Before the first model step the Session is unbound and reads the `dsh` policy.
    expect(ctx.harness.mcpToolVisible(agent, 'skill')).toBe(true)
    expect(ctx.harness.mcpToolVisible(agent, 'mcp__github__create_issue')).toBe(true)
    const observed: { listed: string[]; calls: Record<string, string> } = { listed: [], calls: {} }
    log.invoke = async url => {
      observed.listed = (await toolsOf(url)).map(tool => tool.name)
      observed.calls.github = await callTool(url, 'mcp__github__create_issue', {})
      observed.calls.skill = await callTool(url, 'skill', {})
      observed.calls.memory = await callTool(url, 'memory_search', {})
    }
    await sendText(agent, 'hello')
    expect(observed.listed).toEqual(['mcp__linear__list_issues', 'mcp__unscanned__ping', 'memory_search'])
    expect(observed.calls).toEqual({
      github: 'unknown tool "mcp__github__create_issue"',
      skill: 'unknown tool "skill"',
      memory: 'memory_search',
    })
    expect(ctx.harness.mcpToolVisible(agent, 'mcp__github__create_issue')).toBe(false)
    expect(ctx.harness.mcpToolVisible(agent, 'skill')).toBe(false)
  })

  it('keeps legacy input, instructions, and bridge visibility when the catalog is missing', async () => {
    const directory = tempDir()
    const missing = join(directory, 'missing', 'catalog.json')
    const { ctx, log } = await serviceHarness(missing)
    for (const name of ['skill', 'mcp__github__create_issue', 'memory_search']) ctx.tools.register(echoTool(name))
    const agent = await agentFor(ctx, 'caps-legacy')
    let listed: string[] = []
    log.invoke = async url => { listed = (await toolsOf(url)).map(tool => tool.name) }
    await sendText(agent, 'hello')
    expect(log.opens[0]?.capabilities).toBeUndefined()
    const instructions = log.opens[0]?.instructions ?? ''
    expect(instructions).toContain('## Execution environment')
    expect(instructions).not.toContain('## Unified skills enabled for')
    expect(listed).toEqual(['skill', 'mcp__github__create_issue', 'memory_search'])
    await follow(agent, { kind: 'skill-catalog', form: 'catalog' }, 'CATALOG')
    await follow(agent, { kind: 'skill-invocation', name: 'anything', form: 'instructions' }, 'INVOKE')
    expect(log.turns).toEqual([['hello'], ['CATALOG'], ['INVOKE']])
    expect(ctx.harness.mcpToolVisible(agent, 'skill')).toBe(true)
    expect(ctx.harness.mcpToolVisible(agent, 'mcp__github__create_issue')).toBe(true)
  })
})
