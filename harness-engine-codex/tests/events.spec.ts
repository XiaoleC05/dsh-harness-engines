import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { Context } from '@deepseek-ai/cordis'
import LocalSubprocessRuntime from '@deepseek-ai/dsh-subprocess-local'
import { afterEach, describe, expect, it, vi } from 'vitest'
import type {
  HarnessEngineConversation, HarnessEngineEvent, HarnessEngineTurnRequest, HarnessSubagentSessionEvent,
} from 'dsh-harness'
import { openCodexConversation, type CodexConversationSpec } from '../src/conversation.ts'

const mockCodex = fileURLToPath(new URL('./mock-codex.ts', import.meta.url))
const TIMEOUT = 40_000
const contexts: Context[] = []
const directories: string[] = []

afterEach(async () => {
  for (const ctx of contexts.splice(0)) await ctx.fiber.dispose()
  for (const directory of directories.splice(0)) rmSync(directory, { recursive: true, force: true })
})

async function open(): Promise<HarnessEngineConversation> {
  const state = mkdtempSync(join(tmpdir(), 'dsh-codex-events-'))
  directories.push(state)
  const ctx = new Context()
  contexts.push(ctx)
  await ctx.plugin(LocalSubprocessRuntime)
  const spec: CodexConversationSpec = {
    displayName: 'Codex', command: process.execPath, args: [mockCodex],
    startTimeoutMs: 15_000, cancelGraceMs: 800, disposeEofGraceMs: 500, disposeGraceMs: 500,
    spawn: spawnSpec => ctx.subprocess.spawn(spawnSpec), warn: () => {},
  }
  return openCodexConversation(spec, {
    agent: {} as never, provider: 'mock', model: 'm1', cwd: state, env: { MOCK_STATE_DIR: state }, signal: new AbortController().signal,
  })
}

function request(text: string, events: HarnessEngineEvent[], signal: AbortSignal = new AbortController().signal): HarnessEngineTurnRequest {
  return {
    text: [text], images: [], signal,
    delivered: () => {},
    emit: event => { events.push(event) },
    decide: async () => 'deny',
  }
}

async function run(conversation: HarnessEngineConversation, text: string): Promise<HarnessEngineEvent[]> {
  const events: HarnessEngineEvent[] = []
  expect(await conversation.turn(request(text, events))).toEqual({ kind: 'completed' })
  return events
}

function shape(event: HarnessEngineEvent): string {
  if (event.kind === 'text') return `text:${event.phase ?? 'none'}:${event.text}`
  if (event.kind === 'tool') return `tool:${event.callId}:${event.status}`
  if (event.kind === 'reasoning') return `reasoning:${event.text}`
  if (event.kind === 'step') return `step:${event.closed === true ? 'closed' : 'final'}`
  return event.kind
}

function steps(events: HarnessEngineEvent[]) {
  return events.filter((event): event is Extract<HarnessEngineEvent, { kind: 'step' }> => event.kind === 'step')
}

function texts(events: HarnessEngineEvent[]) {
  return events.filter((event): event is Extract<HarnessEngineEvent, { kind: 'text' }> => event.kind === 'text')
}

function childEvents(events: HarnessSubagentSessionEvent[], subagentId: string): HarnessSubagentSessionEvent[] {
  return events.filter(event => event.subagentId === subagentId)
}

describe('Codex adapter events', () => {
  it('emits commentary and partial answers as visible text with only protocol-asserted phases', { timeout: TIMEOUT }, async () => {
    const conversation = await open()
    try {
      const commentary = await run(conversation, 'commentary')
      // Streamed asides are text(commentary), a silent commentary item is recovered once, and
      // the final answer is text(answer). Nothing spoken by the model is ever folded into reasoning.
      expect(texts(commentary)).toEqual([
        { kind: 'text', text: '先检查。', phase: 'commentary' },
        { kind: 'text', text: '再修改。', phase: 'commentary' },
        { kind: 'text', text: '静默旁白。', phase: 'commentary' },
        { kind: 'text', text: '最终', phase: 'answer' },
        { kind: 'text', text: '答复。', phase: 'answer' },
      ])
      expect(commentary.some(event => event.kind === 'reasoning')).toBe(false)
      const finalSteps = steps(commentary)
      expect(finalSteps).toHaveLength(1)
      expect(finalSteps[0]).not.toHaveProperty('closed')
      expect(finalSteps[0]).not.toHaveProperty('usage')
      expect(finalSteps[0]!.startedAt).toBeLessThanOrEqual(finalSteps[0]!.firstTokenAt!)
      expect(finalSteps[0]!.firstTokenAt).toBeLessThanOrEqual(finalSteps[0]!.completedAt)

      const partial = await run(conversation, 'partial')
      // A partial answer is real visible text, but it is not the final answer: no phase is claimed.
      expect(texts(partial)).toEqual([
        { kind: 'text', text: '部分答复。' },
        { kind: 'text', text: '最终答复。', phase: 'answer' },
      ])
      expect(partial.some(event => event.kind === 'reasoning')).toBe(false)
      expect(steps(partial)).toHaveLength(1)
      expect(steps(partial)[0]).not.toHaveProperty('closed')

      const reasoning = await run(conversation, 'reasoning')
      expect(reasoning.filter(event => event.kind === 'reasoning')).toEqual([
        { kind: 'reasoning', text: '先检查。' },
        { kind: 'reasoning', text: '再回答。' },
      ])
      expect(JSON.stringify(reasoning)).not.toContain('原始推理')
      expect(reasoning.some(event => event.kind === 'step' && event.closed === true)).toBe(false)
    } finally {
      await conversation.close()
      await conversation.closed
    }
  })

  it('closes the tool request before the next request and never guesses a boundary opened by another tool', { timeout: TIMEOUT }, async () => {
    const conversation = await open()
    try {
      const rounds = await run(conversation, 'process-rounds')
      expect(rounds.map(shape)).toEqual([
        'reasoning:先想。',
        'text:commentary:先检查。',
        'tool:p-cmd-1:in_progress',
        'tool:p-cmd-1:completed',
        'step:closed',
        'reasoning:再汇总。',
        'text:answer:最终',
        'text:answer:答复。',
        'step:final',
      ])
      const [closed, last] = steps(rounds)
      expect(closed).toMatchObject({ kind: 'step', closed: true })
      // The closed boundary carries statistics only; thread/token usage stays on its own event.
      expect(Object.keys(closed!).sort()).toEqual(['closed', 'completedAt', 'firstTokenAt', 'kind', 'startedAt'])
      expect(last).not.toHaveProperty('closed')
      expect(Object.keys(last!).sort()).toEqual(['completedAt', 'firstTokenAt', 'kind', 'startedAt'])
      const firstText = texts(rounds)[0]!
      expect(firstText).toEqual({ kind: 'text', text: '先检查。', phase: 'commentary' })
      for (const step of [closed!, last!]) {
        expect(Number.isSafeInteger(step.startedAt)).toBe(true)
        expect(Number.isSafeInteger(step.firstTokenAt)).toBe(true)
        expect(Number.isSafeInteger(step.completedAt)).toBe(true)
        expect(step.firstTokenAt!).toBeGreaterThanOrEqual(step.startedAt)
        expect(step.completedAt).toBeGreaterThanOrEqual(step.firstTokenAt!)
      }
      expect(last!.startedAt).toBe(closed!.completedAt)
      expect(last!.firstTokenAt).toBeGreaterThanOrEqual(closed!.completedAt)
      // Tool detail was emitted before the boundary, and the next request's reasoning follows it.
      const toolDone = rounds.findIndex(event => event.kind === 'tool' && event.status === 'completed')
      const boundary = rounds.findIndex(event => event.kind === 'step')
      expect(toolDone).toBeGreaterThan(-1)
      expect(boundary).toBe(toolDone + 1)
      expect(rounds[boundary + 1]).toEqual({ kind: 'reasoning', text: '再汇总。' })
      const done = rounds[toolDone] as Extract<HarnessEngineEvent, { kind: 'tool' }>
      expect(done).toMatchObject({ kind: 'tool', callId: 'p-cmd-1', title: '执行命令', toolKind: 'execute', status: 'completed' })
      expect(done.detail?.output).toBe('PRIVATE_PROCESS_OUTPUT\n')
      expect(JSON.stringify(closed)).not.toContain('PRIVATE_PROCESS_OUTPUT')

      const direct = await run(conversation, 'process-direct')
      expect(direct.map(shape)).toEqual([
        'reasoning:先想。',
        'text:commentary:先检查。',
        'tool:p-cmd-1:in_progress',
        'tool:p-cmd-1:completed',
        'step:closed',
        'text:answer:直接结论。',
        'step:final',
      ])
      expect(steps(direct)[0]).toMatchObject({ closed: true })
      expect(steps(direct)[1]).not.toHaveProperty('closed')

      const chain = await run(conversation, 'process-tool-chain')
      // Two tool calls with no prose between them may belong to one request or to two: no invented
      // closed step between them. Only the final prose after all tool work proved a boundary.
      expect(chain.map(shape)).toEqual([
        'reasoning:先想。',
        'text:commentary:先检查。',
        'tool:p-cmd-1:in_progress',
        'tool:p-cmd-1:completed',
        'tool:p-cmd-2:in_progress',
        'tool:p-cmd-2:completed',
        'step:closed',
        'text:answer:直接结论。',
        'step:final',
      ])
      expect(steps(chain)).toHaveLength(2)
      expect(steps(chain)[1]).not.toHaveProperty('closed')
    } finally {
      await conversation.close()
      await conversation.closed
    }
  })

  it('settles an interrupted turn with its visible prefix and a plain final record', { timeout: TIMEOUT }, async () => {
    const conversation = await open()
    try {
      const events: HarnessEngineEvent[] = []
      const controller = new AbortController()
      const pending = conversation.turn(request('interruptible', events, controller.signal))
      await vi.waitFor(() => expect(events.some(event => event.kind === 'text')).toBe(true), { timeout: 10_000 })
      controller.abort()
      expect(await pending).toEqual({ kind: 'cancelled' })
      expect(texts(events)).toEqual([{ kind: 'text', text: '先做一半。', phase: 'commentary' }])
      const settled = steps(events)
      expect(settled).toHaveLength(1)
      expect(settled[0]).not.toHaveProperty('closed')
      expect(settled[0]).not.toHaveProperty('usage')
      expect(settled[0]!.startedAt).toBeLessThanOrEqual(settled[0]!.firstTokenAt!)
      expect(settled[0]!.firstTokenAt).toBeLessThanOrEqual(settled[0]!.completedAt)
      // The conversation stays usable and the next turn gets a fresh narrative.
      const next = await run(conversation, 'hello')
      expect(texts(next).map(event => event.text)).toEqual(['fresh:hello'])
      expect(steps(next)).toHaveLength(1)
      expect(steps(next)[0]).not.toHaveProperty('closed')
    } finally {
      await conversation.close()
      await conversation.closed
    }
  })

  it('streams nested parallel child transcripts only to the subagent channel, including tools and terminal outcomes', { timeout: TIMEOUT }, async () => {
    const conversation = await open()
    try {
      const observed: HarnessSubagentSessionEvent[] = []
      const retired: HarnessSubagentSessionEvent[] = []
      const off = conversation.observeSubagentSessions(event => { observed.push(event) })
      const offRetired = conversation.observeSubagentSessions?.(event => { retired.push(event) })
      offRetired?.()
      expect(typeof off).toBe('function')

      const parent = await run(conversation, 'delegate-team')
      expect(parent.map(shape)).toEqual(['step:closed', 'text:none:fresh:delegate-team', 'step:final'])
      expect(JSON.stringify(parent)).not.toContain('PRIVATE_')
      expect(parent.some(event => event.kind === 'tool' || event.kind === 'reasoning')).toBe(false)
      expect(retired).toEqual([])
      // The parent snapshot carries only coarse metadata; unknown threads and grandchildren never appear.
      expect(JSON.stringify(conversation.subagents)).not.toContain('PRIVATE_')
      expect(conversation.subagents?.map(agent => ({
        id: agent.id, name: agent.name, role: agent.role, model: agent.model, status: agent.status, parentId: agent.parentId, background: agent.background,
      }))).toEqual([
        { id: 'gamma', name: 'Gina', role: 'worker', model: undefined, status: 'running', parentId: 'thread-1', background: undefined },
        { id: 'alpha', name: 'Ada', role: 'general-purpose', model: 'gpt-5-codex', status: 'completed', parentId: 'thread-1', background: true },
        { id: 'beta', name: 'Bo', role: 'explorer', model: 'gpt-5-mini', status: 'completed', parentId: 'thread-1', background: false },
      ])
      expect(conversation.subagents?.find(agent => agent.id === 'gamma')?.lastActivity).toBe('回复中')
      expect(conversation.subagents?.filter(agent => agent.status === 'completed').every(agent => agent.lastActivity === undefined)).toBe(true)
      expect(JSON.stringify(conversation.subagents)).not.toContain('PRIVATE_')

      const all = JSON.stringify(observed)
      for (const secret of ['PRIVATE_OUTSIDER', 'PRIVATE_GRANDCHILD', 'PRIVATE_ALPHA_RAW', 'PRIVATE_BETA_RAW_REASONING', 'PRIVATE_ALPHA_LATE']) {
        expect(all).not.toContain(secret)
      }
      expect([...new Set(observed.map(event => event.subagentId))]).toEqual(['alpha', 'beta', 'gamma'])
      // Events interleave on the wire but each child keeps its own order and content.
      const alpha = childEvents(observed, 'alpha')
      expect(alpha.slice(0, 2)).toMatchObject([
        { kind: 'start', subagentId: 'alpha', name: 'Ada', role: 'general-purpose', model: 'gpt-5-codex', startedAt: expect.any(Number) },
        { kind: 'prompt', subagentId: 'alpha', text: 'PRIVATE_TEAM_PROMPT' },
      ])
      expect(Object.keys(alpha[0]!).sort()).toEqual(['kind', 'model', 'name', 'role', 'startedAt', 'subagentId'])
      expect(alpha.slice(2).map(event => event.kind === 'tool' ? `tool:${event.callId}:${event.status}` : event.kind === 'text' ? `text:${event.phase ?? 'none'}:${event.text}` : `${event.kind}:${event.text}`)).toEqual([
        'reasoning:PRIVATE_ALPHA_THOUGHT ', 'reasoning:STILL_THINKING',
        'text:commentary:PRIVATE_ALPHA_NOTE ', 'text:commentary:CHECKING',
        'tool:a-cmd:in_progress', 'tool:a-cmd:completed',
        'tool:a-file:in_progress', 'tool:a-file:completed',
        'tool:a-web:in_progress', 'tool:a-web:completed',
      ])
      expect(alpha.filter(event => event.kind === 'prompt').map(event => event.text)).toEqual(['PRIVATE_TEAM_PROMPT'])
      const alphaCmdStart = alpha.find(event => event.kind === 'tool' && event.callId === 'a-cmd' && event.status === 'in_progress')
      const alphaCmdDone = alpha.find(event => event.kind === 'tool' && event.callId === 'a-cmd' && event.status === 'completed')
      expect(alphaCmdStart).toMatchObject({ kind: 'tool', subagentId: 'alpha', title: '执行命令', toolKind: 'execute', detail: { name: 'commandExecution', input: { command: 'npm test -- --run\nPRIVATE_ALPHA_CMD_LINE2', cwd: 'D:/repo' } } })
      expect(alphaCmdDone).toMatchObject({ kind: 'tool', subagentId: 'alpha', title: '执行命令', toolKind: 'execute', status: 'completed', detail: { name: 'commandExecution', output: 'PRIVATE_ALPHA_TOOL_OUTPUT\n', exitCode: 0 } })
      const alphaFileDone = alpha.find(event => event.kind === 'tool' && event.callId === 'a-file' && event.status === 'completed')
      expect(alphaFileDone).toMatchObject({ kind: 'tool', title: '修改文件', toolKind: 'edit', detail: { name: 'fileChange', diffs: [{ path: 'src/alpha.ts', oldText: 'PRIVATE_OLD', newText: 'PRIVATE_ALPHA_DIFF' }] } })
      const alphaWebDone = alpha.find(event => event.kind === 'tool' && event.callId === 'a-web' && event.status === 'completed')
      expect(alphaWebDone).toMatchObject({ kind: 'tool', title: '搜索网页', toolKind: 'search', detail: { name: 'webSearch', description: 'PRIVATE_ALPHA_QUERY' } })

      const beta = childEvents(observed, 'beta')
      expect(beta.slice(0, 2)).toMatchObject([
        { kind: 'start', subagentId: 'beta', name: 'Bo', role: 'explorer', model: 'gpt-5-mini', startedAt: expect.any(Number) },
        { kind: 'prompt', subagentId: 'beta', text: 'PRIVATE_TEAM_PROMPT' },
      ])
      expect(beta.slice(2).map(event => event.kind === 'tool' ? `tool:${event.callId}:${event.status}` : event.kind === 'text' ? `text:${event.phase ?? 'none'}:${event.text}` : `${event.kind}:${event.text}`)).toEqual([
        'reasoning:PRIVATE_BETA_THOUGHT',
        'text:answer:PRIVATE_BETA_ANSWER ', 'text:answer:DONE',
        'tool:b-mcp:in_progress', 'tool:b-mcp:completed',
        'tool:b-dyn:in_progress', 'tool:b-dyn:completed',
        'tool:b-img:in_progress', 'tool:b-img:completed',
      ])
      const betaMcpDone = beta.find(event => event.kind === 'tool' && event.callId === 'b-mcp' && event.status === 'completed')
      expect(betaMcpDone).toMatchObject({ kind: 'tool', title: 'github.search', toolKind: 'mcp', detail: { name: 'github.search', input: { server: 'github', tool: 'search', arguments: { query: 'PRIVATE_BETA_QUERY' } } } })
      expect(betaMcpDone?.kind === 'tool' ? betaMcpDone.detail?.output : undefined).toContain('PRIVATE_BETA_MCP_OUTPUT')
      const betaDynDone = beta.find(event => event.kind === 'tool' && event.callId === 'b-dyn' && event.status === 'completed')
      expect(betaDynDone).toMatchObject({ kind: 'tool', title: 'lookup', toolKind: 'tool', detail: { name: 'lookup', input: { tool: 'lookup', arguments: { id: 'PRIVATE_BETA_ARG' } }, output: 'PRIVATE_BETA_DYNAMIC_OUTPUT' } })
      const betaImgDone = beta.find(event => event.kind === 'tool' && event.callId === 'b-img' && event.status === 'completed')
      expect(betaImgDone).toMatchObject({ kind: 'tool', title: '查看图片', toolKind: 'read', detail: { name: 'imageView', input: { path: 'C:/tmp/PRIVATE_BETA_IMAGE.png' } } })

      const gamma = childEvents(observed, 'gamma')
      expect(gamma).toEqual([
        { kind: 'start', subagentId: 'gamma', name: 'Gina', role: 'worker', startedAt: expect.any(Number) },
        { kind: 'prompt', subagentId: 'gamma', text: 'PRIVATE_TEAM_PROMPT' },
        { kind: 'text', subagentId: 'gamma', text: 'PRIVATE_GAMMA_SILENT_COMMENTARY', phase: 'commentary' },
        { kind: 'text', subagentId: 'gamma', text: 'PRIVATE_GAMMA_PARTIAL' },
        { kind: 'text', subagentId: 'gamma', text: 'PRIVATE_GAMMA_UNPHASED' },
      ])
      // No child has ended yet: completed turns are intermediate, and the running child is still open.
      expect(observed.some(event => event.kind === 'end')).toBe(false)

      const before = observed.length
      const settle = await run(conversation, 'settle-team')
      expect(settle.map(shape)).toEqual(['step:closed', 'text:none:fresh:settle-team', 'step:final'])
      expect(JSON.stringify(settle)).not.toContain('PRIVATE_')
      const later = observed.slice(before)
      expect(JSON.stringify(later)).not.toContain('LATE')
      expect(later).toMatchObject([
        // A completed child that becomes active again opens a fresh flight under the same subagent id.
        { kind: 'start', subagentId: 'alpha', name: 'Ada', role: 'general-purpose', model: 'gpt-5-codex', startedAt: expect.any(Number) },
        { kind: 'prompt', subagentId: 'alpha', text: 'PRIVATE_ALPHA_FOLLOWUP' },
        { kind: 'reasoning', subagentId: 'alpha', text: 'PRIVATE_ALPHA_SECOND_THOUGHT' },
        { kind: 'text', subagentId: 'alpha', text: 'PRIVATE_ALPHA_SECOND_ANSWER', phase: 'answer' },
        { kind: 'end', subagentId: 'alpha', status: 'completed', tokens: 350 },
        { kind: 'end', subagentId: 'beta', status: 'failed' },
        { kind: 'end', subagentId: 'gamma', status: 'stopped' },
      ])
      expect(later).toHaveLength(7)
      expect(later[4]).toMatchObject({ finishedAt: expect.any(Number), durationMs: expect.any(Number) })
      expect(later[5]).toMatchObject({ finishedAt: expect.any(Number), durationMs: expect.any(Number) })
      expect(later[6]).toMatchObject({ finishedAt: expect.any(Number), durationMs: expect.any(Number) })
      // The follow-up arrived as a second user prompt only for alpha; no end was repeated.
      expect(childEvents(observed, 'alpha').filter(event => event.kind === 'prompt').map(event => event.text)).toEqual(['PRIVATE_TEAM_PROMPT', 'PRIVATE_ALPHA_FOLLOWUP'])
      expect(childEvents(observed, 'beta').filter(event => event.kind === 'prompt').map(event => event.text)).toEqual(['PRIVATE_TEAM_PROMPT'])
      expect(observed.filter(event => event.kind === 'end').map(event => [event.subagentId, event.status])).toEqual([['alpha', 'completed'], ['beta', 'failed'], ['gamma', 'stopped']])
      // Snapshot rows settled with the same terminal outcomes while staying coarse.
      expect(Object.fromEntries((conversation.subagents ?? []).map(agent => [agent.id, agent.status]))).toEqual({ alpha: 'completed', beta: 'failed', gamma: 'stopped' })
      expect(conversation.subagents?.find(agent => agent.id === 'alpha')).toMatchObject({ tokens: 350 })
      expect(JSON.stringify(conversation.subagents)).not.toContain('PRIVATE_')
      expect(retired).toEqual([])
    } finally {
      await conversation.close()
      await conversation.closed
    }
  })

  it('resumes a completed child under the same id after its flight ended, without mixing stale turn events', { timeout: TIMEOUT }, async () => {
    const conversation = await open()
    try {
      const observed: HarnessSubagentSessionEvent[] = []
      conversation.observeSubagentSessions(event => { observed.push(event) })
      const parent = await run(conversation, 'recycle-team')
      expect(parent.map(shape)).toEqual(['step:closed', 'text:none:fresh:recycle-team', 'step:final'])
      expect(JSON.stringify(parent)).not.toContain('PRIVATE_')
      expect([...new Set(observed.map(event => event.subagentId))]).toEqual(['rec'])
      const rec = childEvents(observed, 'rec')
      expect(rec.map(event => event.kind === 'tool' ? `tool:${event.callId}:${event.status}` : event.kind === 'text' ? `text:${event.phase ?? 'none'}:${event.text}` : event.kind === 'reasoning' ? `reasoning:${event.text}` : event.kind === 'prompt' ? `prompt:${event.text}` : event.kind === 'start' ? `start:${event.name}:${event.startedAt}` : `end:${event.status}:${event.tokens}`)).toEqual([
        `start:Rae:${(rec[0] as Extract<HarnessSubagentSessionEvent, { kind: 'start' }>).startedAt}`,
        'prompt:PRIVATE_RECYCLE_PROMPT',
        'text:answer:PRIVATE_RECYCLE_FIRST_ANSWER',
        'end:completed:40',
        `start:Rae:${(rec[4] as Extract<HarnessSubagentSessionEvent, { kind: 'start' }>).startedAt}`,
        'prompt:PRIVATE_RECYCLE_FOLLOWUP',
        'reasoning:PRIVATE_RECYCLE_SECOND_THOUGHT',
        'text:commentary:PRIVATE_RECYCLE_COMMENTARY',
        'tool:rec-cmd:in_progress',
        'tool:rec-cmd:completed',
        'text:answer:PRIVATE_RECYCLE_SECOND_ANSWER',
        'end:completed:80',
      ])
      expect(rec).toHaveLength(12)
      const starts = rec.filter(event => event.kind === 'start')
      expect(starts).toHaveLength(2)
      for (const start of starts) expect(start).toMatchObject({ kind: 'start', subagentId: 'rec', name: 'Rae', role: 'worker', model: 'gpt-5-codex', startedAt: expect.any(Number) })
      // The same prompt from preview/collab and the child userMessage echo is delivered once per flight;
      // the later follow-up is a genuine second prompt under the same subagentId.
      expect(rec.filter(event => event.kind === 'prompt').map(event => event.text)).toEqual(['PRIVATE_RECYCLE_PROMPT', 'PRIVATE_RECYCLE_FOLLOWUP'])
      const firstEnd = rec[3] as Extract<HarnessSubagentSessionEvent, { kind: 'end' }>
      const secondEnd = rec[11] as Extract<HarnessSubagentSessionEvent, { kind: 'end' }>
      expect(firstEnd).toMatchObject({ kind: 'end', subagentId: 'rec', status: 'completed', tokens: 40, finishedAt: expect.any(Number), durationMs: expect.any(Number) })
      expect(secondEnd).toMatchObject({ kind: 'end', subagentId: 'rec', status: 'completed', tokens: 80, finishedAt: expect.any(Number), durationMs: expect.any(Number) })
      expect(secondEnd.finishedAt!).toBeGreaterThanOrEqual(firstEnd.finishedAt!)
      const secondStart = starts[1] as Extract<HarnessSubagentSessionEvent, { kind: 'start' }>
      expect(secondStart.startedAt!).toBeGreaterThanOrEqual(firstEnd.finishedAt!)
      // Tools of the resumed flight arrive with structured detail on the child channel only.
      const tools = rec.filter((event): event is Extract<HarnessSubagentSessionEvent, { kind: 'tool' }> => event.kind === 'tool')
      expect(tools).toHaveLength(2)
      expect(tools[0]).toMatchObject({ subagentId: 'rec', callId: 'rec-cmd', title: '执行命令', toolKind: 'execute', status: 'in_progress', detail: { name: 'commandExecution', input: { command: 'npm test -- --token PRIVATE_RECYCLE_CMD', cwd: 'D:/repo' } } })
      expect(tools[1]).toMatchObject({ subagentId: 'rec', callId: 'rec-cmd', title: '执行命令', toolKind: 'execute', status: 'completed', detail: { name: 'commandExecution', output: 'PRIVATE_RECYCLE_TOOL_OUTPUT' + String.fromCharCode(10), exitCode: 0 } })
      // Stale old-turn content, raw reasoning, output-as-text, the closed restart and late events never surface.
      const visible = JSON.stringify(rec.filter(event => event.kind !== 'tool'))
      for (const forbidden of ['STALE', 'LATE', 'THIRD', 'SECOND_RAW', 'TOOL_OUTPUT', 'PRIVATE_RECYCLE_CMD', 'PRIVATE_RECYCLE_PROMPT PRIVATE']) expect(visible).not.toContain(forbidden)
      expect(rec.filter(event => event.kind === 'reasoning')).toHaveLength(1)
      // The parent snapshot matches the live second-flight start and end metadata while staying coarse.
      expect(conversation.subagents).toHaveLength(1)
      expect(conversation.subagents![0]).toMatchObject({ id: 'rec', name: 'Rae', role: 'worker', model: 'gpt-5-codex', parentId: 'thread-1', status: 'completed', background: true, tokens: 80 })
      expect(conversation.subagents![0]!.startedAt).toBe(secondStart.startedAt)
      expect(conversation.subagents![0]!.finishedAt).toBe(secondEnd.finishedAt)
      expect(conversation.subagents![0]!.durationMs).toBe(secondEnd.durationMs)
      expect(conversation.subagents![0]!.lastActivity).toBeUndefined()
      expect(JSON.stringify(conversation.subagents)).not.toMatch(/PRIVATE|npm|D:\/repo|PRIVATE_RECYCLE/u)
    } finally {
      await conversation.close()
      await conversation.closed
    }
  })
})
