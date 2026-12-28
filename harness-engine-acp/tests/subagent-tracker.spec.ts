import { describe, expect, it } from 'vitest'
import type { HarnessSubagentSessionEvent } from 'dsh-harness'
import { AcpSubagents } from '../src/subagent-tracker.ts'

/** A `session/update` `tool_call` exactly as `acp-extension-zcode` emits an Agent dispatch. */
function agentDispatchNew(toolCallId: string, overrides: Record<string, unknown> = {}): unknown {
  return {
    sessionUpdate: 'tool_call',
    toolCallId,
    title: 'Agent: Research auth flow',
    kind: 'other',
    status: 'in_progress',
    rawInput: { description: 'Research auth flow', prompt: 'Investigate how session auth works in this repo.' },
    _meta: {
      claudeCode: { toolName: 'Agent' },
      lody: {
        toolName: 'Agent',
        task: {
          version: 1, taskId: toolCallId, kind: 'subagent', status: 'in_progress',
          description: 'Research auth flow', actor: 'ZCode subagent', startedAtEpochSeconds: 1_750_000_000,
        },
      },
      subagent: true,
    },
    ...overrides,
  }
}

/** A `tool_call_update` exactly as the adapter closes a foreground Agent dispatch. */
function agentDispatchCompleted(toolCallId: string, overrides: Record<string, unknown> = {}): unknown {
  return {
    sessionUpdate: 'tool_call_update',
    toolCallId,
    status: 'completed',
    rawOutput: 'The session auth lives in harness/src/engine.ts.\nagentId: agent_9f3b2c\n<usage>subagent_tokens: 40904\ntool_uses: 1\nduration_ms: 10559</usage>',
    _meta: {
      claudeCode: { toolName: 'Agent' },
      lody: {
        toolName: 'Agent',
        task: {
          version: 1, taskId: toolCallId, kind: 'subagent', status: 'completed', actor: 'ZCode subagent',
          endedAtEpochSeconds: 1_750_000_011, usage: { totalTokens: 40904, toolUses: 1, durationMs: 10559 },
        },
      },
      subagent: { agentId: 'agent_9f3b2c', tokens: 40904, toolUses: 1, durationMs: 10559 },
    },
    ...overrides,
  }
}

/** A `tool_call` card exactly as the adapter mints a background subagent launch. */
function backgroundSubagentNew(toolCallId: string, overrides: Record<string, unknown> = {}): unknown {
  return {
    sessionUpdate: 'tool_call',
    toolCallId,
    title: 'Watch the build',
    kind: 'other',
    status: 'in_progress',
    rawInput: { description: 'Watch the build', prompt: 'Keep the build green and report regressions.' },
    _meta: {
      backgroundTask: { taskId: 'task_1', agentId: 'agent_bg1', sourceToolCallId: 'call-9' },
      lody: {
        toolName: 'Agent',
        task: {
          version: 1, taskId: 'task_1', kind: 'subagent', status: 'in_progress',
          description: 'Watch the build', actor: 'ZCode subagent', parentToolCallId: 'call-9',
          startedAtEpochSeconds: 1_750_000_000,
        },
      },
    },
    ...overrides,
  }
}

function statusUpdate(toolCallId: string, status: string, meta: Record<string, unknown>, overrides: Record<string, unknown> = {}): unknown {
  return { sessionUpdate: 'tool_call_update', toolCallId, status, _meta: meta, ...overrides }
}

/** The dispatch `_meta` of a fresh Agent dispatch card, for in-progress repeat updates. */
function agentMeta(toolCallId: string): Record<string, unknown> {
  return (agentDispatchNew(toolCallId) as { _meta: Record<string, unknown> })._meta
}

/** A dispatch whose start time comes from the tracker clock instead of engine metadata. */
function agentDispatchNewAtClock(toolCallId: string): unknown {
  return agentDispatchNew(toolCallId, {
    _meta: { claudeCode: { toolName: 'Agent' }, lody: { toolName: 'Agent', task: { version: 1, taskId: toolCallId, kind: 'subagent', status: 'in_progress' } }, subagent: true },
  })
}

function collect(tracker: AcpSubagents): HarnessSubagentSessionEvent[] {
  const events: HarnessSubagentSessionEvent[] = []
  tracker.subscribe(event => events.push(event))
  return events
}

describe('AcpSubagents', () => {
  it('ignores ordinary tool calls, background non-subagent tasks, and non tool-call updates', () => {
    const tracker = new AcpSubagents(() => 5_000)
    const events = collect(tracker)
    tracker.observe({
      sessionUpdate: 'tool_call', toolCallId: 'call-1', title: 'Read file', kind: 'read', status: 'in_progress',
      rawInput: { file_path: 'README.md' },
    })
    tracker.observe({
      sessionUpdate: 'tool_call', toolCallId: 'call-2', title: 'Bash', kind: 'execute', status: 'in_progress',
      rawInput: { command: 'pnpm test' }, _meta: { claudeCode: { toolName: 'Bash' }, lody: { toolName: 'Bash' } },
    })
    tracker.observe({
      sessionUpdate: 'tool_call', toolCallId: 'call-3', title: 'Bash', kind: 'execute', status: 'in_progress',
      rawInput: { command: 'sleep 5' },
      _meta: { backgroundTask: { taskId: 'task_0' }, lody: { toolName: 'Bash', task: { version: 1, taskId: 'task_0', kind: 'background', status: 'in_progress' } } },
    })
    tracker.observe({ sessionUpdate: 'plan', entries: [{ content: 'step', status: 'pending', priority: 'medium' }] })
    expect(tracker.snapshot()).toEqual([])
    expect(events).toEqual([])
  })

  it('tracks a foreground Agent dispatch from creation to completion', () => {
    const tracker = new AcpSubagents(() => 5_000)
    const events = collect(tracker)
    tracker.observe(agentDispatchNew('call-1'))
    expect(tracker.snapshot()).toEqual([{
      id: 'call-1', status: 'running', name: 'Research auth flow', startedAt: 1_750_000_000_000,
    }])
    expect(events).toEqual([
      { kind: 'start', subagentId: 'call-1', name: 'Research auth flow', startedAt: 1_750_000_000_000 },
      { kind: 'prompt', subagentId: 'call-1', text: 'Investigate how session auth works in this repo.' },
    ])

    events.length = 0
    tracker.observe(statusUpdate('call-1', 'in_progress', agentMeta('call-1')))
    expect(events).toEqual([])
    expect(tracker.snapshot()[0]).toMatchObject({ id: 'call-1', status: 'running' })

    events.length = 0
    tracker.observe(agentDispatchCompleted('call-1'))
    expect(tracker.snapshot()).toEqual([{
      id: 'call-1', status: 'completed', name: 'Research auth flow', startedAt: 1_750_000_000_000,
      finishedAt: 1_750_000_011_000, durationMs: 10559, tokens: 40904,
    }])
    expect(events).toEqual([
      { kind: 'text', subagentId: 'call-1', text: 'The session auth lives in harness/src/engine.ts.', phase: 'answer' },
      { kind: 'end', subagentId: 'call-1', status: 'completed', finishedAt: 1_750_000_011_000, durationMs: 10559, tokens: 40904 },
    ])

    // Late repeats of the settled dispatch never reopen the row or its transcript.
    events.length = 0
    tracker.observe(agentDispatchCompleted('call-1'))
    tracker.observe(statusUpdate('call-1', 'in_progress', agentMeta('call-1')))
    expect(events).toEqual([])
    expect(tracker.snapshot()).toHaveLength(1)
    expect(tracker.snapshot()[0]).toMatchObject({ id: 'call-1', status: 'completed' })
  })

  it('derives the duration from the injected clock when the dispatch reports none', () => {
    let tick = 5_000
    const tracker = new AcpSubagents(() => tick)
    const events = collect(tracker)
    tracker.observe(agentDispatchNewAtClock('call-1'))
    tick = 6_500
    tracker.observe(agentDispatchCompleted('call-1', {
      _meta: { claudeCode: { toolName: 'Agent' }, subagent: { agentId: 'agent_1' } },
      rawOutput: 'Done.',
    }))
    expect(tracker.snapshot()).toEqual([{
      id: 'call-1', status: 'completed', name: 'Research auth flow', startedAt: 5_000,
      finishedAt: 6_500, durationMs: 1_500,
    }])
    expect(events.at(-1)).toEqual({ kind: 'end', subagentId: 'call-1', status: 'completed', finishedAt: 6_500, durationMs: 1_500 })
  })

  it('tracks a background subagent card and settles a cancelled one as stopped', () => {
    const tracker = new AcpSubagents(() => 5_000)
    const events = collect(tracker)
    tracker.observe(backgroundSubagentNew('bg_abc123'))
    expect(tracker.snapshot()).toEqual([{
      id: 'bg_abc123', status: 'running', name: 'Watch the build', startedAt: 1_750_000_000_000, background: true,
    }])
    tracker.observe(statusUpdate('bg_abc123', 'failed', {
      backgroundTask: { taskId: 'task_1', cancelled: true },
      lody: { task: { version: 1, taskId: 'task_1', kind: 'subagent', status: 'failed', error: 'cancelled', endedAtEpochSeconds: 1_750_000_005 } },
    }))
    expect(tracker.snapshot()).toEqual([{
      id: 'bg_abc123', status: 'stopped', name: 'Watch the build', startedAt: 1_750_000_000_000,
      finishedAt: 1_750_000_005_000, durationMs: 5_000, background: true,
    }])
    expect(events).toEqual([
      { kind: 'start', subagentId: 'bg_abc123', name: 'Watch the build', startedAt: 1_750_000_000_000 },
      { kind: 'prompt', subagentId: 'bg_abc123', text: 'Keep the build green and report regressions.' },
      { kind: 'end', subagentId: 'bg_abc123', status: 'stopped', finishedAt: 1_750_000_005_000, durationMs: 5_000 },
    ])
  })

  it('publishes the engine-reported tail summary of a failed background subagent as its report', () => {
    const tracker = new AcpSubagents(() => 5_000)
    const events = collect(tracker)
    tracker.observe(backgroundSubagentNew('bg_abc123', { rawInput: { description: 'Watch the build', prompt: 'Keep the build green.' } }))
    events.length = 0
    tracker.observe(statusUpdate('bg_abc123', 'failed', {
      backgroundTask: { taskId: 'task_1' },
      lody: {
        task: {
          version: 1, taskId: 'task_1', kind: 'subagent', status: 'failed', error: 'background task failed',
          endedAtEpochSeconds: 1_750_000_010, summary: 'Build broke at step 3 of 5.',
        },
      },
    }))
    expect(tracker.snapshot()[0]).toMatchObject({ id: 'bg_abc123', status: 'failed', background: true })
    expect(events).toEqual([
      { kind: 'text', subagentId: 'bg_abc123', text: 'Build broke at step 3 of 5.', phase: 'answer' },
      { kind: 'end', subagentId: 'bg_abc123', status: 'failed', finishedAt: 1_750_000_010_000, durationMs: 10_000 },
    ])
  })

  it('reports the dispatch input agent type as the row role', () => {
    const tracker = new AcpSubagents(() => 5_000)
    const events = collect(tracker)
    tracker.observe(agentDispatchNew('call-2', { rawInput: { description: 'Review diff', prompt: 'Review the diff.', subagent_type: 'explorer' } }))
    expect(tracker.snapshot()[0]).toMatchObject({ id: 'call-2', name: 'Review diff', role: 'explorer' })
    tracker.observe(agentDispatchCompleted('call-2', {
      _meta: {
        claudeCode: { toolName: 'Agent' },
        lody: { toolName: 'Agent', task: { version: 1, taskId: 'call-2', kind: 'subagent', status: 'completed', endedAtEpochSeconds: 1_750_000_002 } },
        subagent: { agentId: 'agent_77', tokens: 900 },
      },
      rawOutput: 'All clear.',
    }))
    expect(tracker.snapshot()).toEqual([{
      id: 'call-2', status: 'completed', name: 'Review diff', role: 'explorer',
      startedAt: 1_750_000_000_000, finishedAt: 1_750_000_002_000, durationMs: 2_000, tokens: 900,
    }])
    expect(events.filter(event => event.kind === 'text')).toEqual([
      { kind: 'text', subagentId: 'call-2', text: 'All clear.', phase: 'answer' },
    ])
  })

  it('keeps a usable name when only the title passes the safe-label check', () => {
    const tracker = new AcpSubagents(() => 5_000)
    tracker.observe(agentDispatchNew('call-1', {
      title: 'Agent: Fix the login redirect loop',
      rawInput: { prompt: 'A very long prompt paragraph that is not a safe short label, so no name is taken from it; '.repeat(3) },
      _meta: {
        claudeCode: { toolName: 'Agent' },
        lody: { toolName: 'Agent', task: { version: 1, taskId: 'call-1', kind: 'subagent', status: 'in_progress', description: 'A very long prompt paragraph that is not a safe short label, so no name is taken from it;' } },
        subagent: true,
      },
    }))
    expect(tracker.snapshot()[0]).toMatchObject({ id: 'call-1', name: 'Agent: Fix the login redirect loop' })
  })

  it('seals running dispatches when the conversation settles', () => {
    let tick = 5_000
    const tracker = new AcpSubagents(() => tick)
    const events = collect(tracker)
    tracker.observe(agentDispatchNewAtClock('call-1'))
    tracker.observe(backgroundSubagentNew('bg_abc123', {
      _meta: {
        backgroundTask: { taskId: 'task_1', agentId: 'agent_bg1', sourceToolCallId: 'call-9' },
        lody: { toolName: 'Agent', task: { version: 1, taskId: 'task_1', kind: 'subagent', status: 'in_progress', description: 'Watch the build', actor: 'ZCode subagent', parentToolCallId: 'call-9' } },
      },
    }))
    tracker.observe(agentDispatchNew('call-3'))
    tracker.observe(agentDispatchCompleted('call-3'))
    events.length = 0
    tick = 9_000
    tracker.settle()
    expect(tracker.snapshot().map(row => [row.id, row.status])).toEqual([
      ['call-1', 'stopped'], ['bg_abc123', 'stopped'], ['call-3', 'completed'],
    ])
    expect(events.filter(event => event.kind === 'end')).toEqual([
      { kind: 'end', subagentId: 'call-1', status: 'stopped', finishedAt: 9_000, durationMs: 4_000 },
      { kind: 'end', subagentId: 'bg_abc123', status: 'stopped', finishedAt: 9_000, durationMs: 4_000 },
    ])
    // A settled conversation keeps its rows: a late update cannot revive them.
    events.length = 0
    tracker.observe(agentDispatchNew('call-1'))
    expect(events).toEqual([])
    expect(tracker.snapshot()).toHaveLength(3)
  })

  it('keeps the recent window at eight settled rows and orders active rows first', () => {
    const tracker = new AcpSubagents(() => 5_000)
    for (let index = 0; index < 9; index++) {
      tracker.observe(agentDispatchNew(`call-${index}`))
      tracker.observe(agentDispatchCompleted(`call-${index}`, {
        _meta: {
          claudeCode: { toolName: 'Agent' },
          lody: { toolName: 'Agent', task: { version: 1, taskId: `call-${index}`, kind: 'subagent', status: 'completed', endedAtEpochSeconds: 1_750_000_001 } },
          subagent: { agentId: `agent_${index}` },
        },
      }))
    }
    tracker.observe(agentDispatchNew('call-live'))
    const snapshot = tracker.snapshot()
    expect(snapshot.filter(row => row.status === 'completed')).toHaveLength(8)
    expect(snapshot[0]).toMatchObject({ id: 'call-live', status: 'running' })
    expect(snapshot.at(-1)).toMatchObject({ id: 'call-8', status: 'completed' })
  })

  it('keeps tracking when a listener throws and reports the failure', () => {
    const failures: unknown[] = []
    const tracker = new AcpSubagents(() => 5_000, error => failures.push(error))
    const delivered: HarnessSubagentSessionEvent[] = []
    tracker.subscribe(() => { throw new Error('observer broke') })
    tracker.subscribe(event => delivered.push(event))
    tracker.observe(agentDispatchNew('call-1'))
    tracker.observe(agentDispatchCompleted('call-1'))
    expect(failures).toHaveLength(4)
    expect(delivered.map(event => event.kind)).toEqual(['start', 'prompt', 'text', 'end'])
    expect(tracker.snapshot()[0]).toMatchObject({ id: 'call-1', status: 'completed' })
  })

  it('stops delivering to an unsubscribed listener', () => {
    const tracker = new AcpSubagents(() => 5_000)
    const events: HarnessSubagentSessionEvent[] = []
    const unsubscribe = tracker.subscribe(event => events.push(event))
    tracker.observe(agentDispatchNew('call-1'))
    unsubscribe()
    tracker.observe(agentDispatchCompleted('call-1'))
    expect(events.map(event => event.kind)).toEqual(['start', 'prompt'])
  })
})
