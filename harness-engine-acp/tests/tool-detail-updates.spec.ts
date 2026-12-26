/** Unit coverage for ACP tool call detail snapshots across updates; subprocess coverage lives in harness-engine-acp.spec.ts. */
import { describe, expect, it } from 'vitest'
import type { SessionUpdate } from '@agentclientprotocol/sdk'
import type { HarnessEngineEvent, HarnessEngineTurnRequest } from '../../harness/src/types.ts'
import { clearToolCallState, forwardUpdate } from '../src/conversation.ts'

type ToolEvent = Extract<HarnessEngineEvent, { kind: 'tool' }>

function recorder(): { request: HarnessEngineTurnRequest; events: ToolEvent[] } {
  const events: ToolEvent[] = []
  const request = {
    emit: (event: HarnessEngineEvent) => { if (event.kind === 'tool') events.push(event) },
  } as unknown as HarnessEngineTurnRequest
  return { request, events }
}

describe('forwardUpdate tool detail', () => {
  it('emits a growing detail snapshot and keeps the accumulated input through completion', () => {
    const { request, events } = recorder()
    forwardUpdate({
      sessionUpdate: 'tool_call', toolCallId: 'call-1', title: 'Read a.ts', kind: 'read', status: 'pending',
      name: 'read_file', rawInput: { path: 'a.ts' }, locations: [{ path: 'a.ts', line: 2 }],
    }, request)
    expect(events).toHaveLength(1)
    expect(events[0]).toMatchObject({
      kind: 'tool', callId: 'call-1', title: 'Read a.ts', toolKind: 'read', status: 'pending',
      detail: { name: 'read_file', input: { path: 'a.ts' }, locations: [{ path: 'a.ts', line: 2 }], description: 'Read a.ts' },
    })
    expect(events[0]?.detail).toEqual({
      name: 'read_file', input: { path: 'a.ts' }, locations: [{ path: 'a.ts', line: 2 }], description: 'Read a.ts',
    })

    forwardUpdate({
      sessionUpdate: 'tool_call_update', toolCallId: 'call-1', status: 'in_progress',
      content: [{ type: 'content', content: { type: 'text', text: 'line one' } }],
    }, request)
    expect(events[1]).toMatchObject({ kind: 'tool', callId: 'call-1', title: '', status: 'in_progress' })
    expect(events[1]?.detail).toEqual({
      name: 'read_file', input: { path: 'a.ts' }, output: 'line one',
      locations: [{ path: 'a.ts', line: 2 }], description: 'Read a.ts',
    })

    // An update without status keeps the last status; content and rawOutput are replaced, other facts stay.
    forwardUpdate({
      sessionUpdate: 'tool_call_update', toolCallId: 'call-1',
      content: [{ type: 'content', content: { type: 'text', text: 'line one\nline two' } }],
      rawOutput: { exit_code: 0, stdout: 'line one\nline two' },
    }, request)
    expect(events[2]).toMatchObject({ kind: 'tool', callId: 'call-1', status: 'in_progress' })
    expect(events[2]?.detail).toEqual({
      name: 'read_file', input: { path: 'a.ts' }, output: 'line one\nline two',
      rawOutput: { exit_code: 0, stdout: 'line one\nline two' }, exitCode: 0,
      locations: [{ path: 'a.ts', line: 2 }], description: 'Read a.ts',
    })

    forwardUpdate({ sessionUpdate: 'tool_call_update', toolCallId: 'call-1', status: 'completed', title: 'Read a.ts done' }, request)
    expect(events[3]).toMatchObject({ kind: 'tool', callId: 'call-1', title: 'Read a.ts done', status: 'completed' })
    expect(events[3]?.detail).toEqual({
      name: 'read_file', input: { path: 'a.ts' }, output: 'line one\nline two',
      rawOutput: { exit_code: 0, stdout: 'line one\nline two' }, exitCode: 0,
      locations: [{ path: 'a.ts', line: 2 }], description: 'Read a.ts done',
    })

    // The terminal event closed the call for this turn: late, downgrading, and repeated terminal updates emit nothing
    // and cannot resurrect or replace the completed snapshot.
    const closed = events.length
    forwardUpdate({ sessionUpdate: 'tool_call_update', toolCallId: 'call-1', rawOutput: { exit_code: 9 } }, request)
    forwardUpdate({ sessionUpdate: 'tool_call_update', toolCallId: 'call-1', status: 'in_progress', content: [{ type: 'content', content: { type: 'text', text: 'late' } }] }, request)
    forwardUpdate({ sessionUpdate: 'tool_call_update', toolCallId: 'call-1', status: 'completed', title: 'Again', rawOutput: { exit_code: 1 } }, request)
    forwardUpdate({ sessionUpdate: 'tool_call', toolCallId: 'call-1', title: 'Read a.ts', kind: 'read', status: 'pending', rawInput: { path: 'other.ts' } }, request)
    expect(events).toHaveLength(closed)
    expect(events.map(event => event.status)).toEqual(['pending', 'in_progress', 'in_progress', 'completed'])
    expect(events.at(-1)).toMatchObject({
      kind: 'tool', callId: 'call-1', title: 'Read a.ts done', status: 'completed',
      detail: {
        name: 'read_file', input: { path: 'a.ts' }, output: 'line one\nline two',
        rawOutput: { exit_code: 0, stdout: 'line one\nline two' }, exitCode: 0,
        locations: [{ path: 'a.ts', line: 2 }], description: 'Read a.ts done',
      },
    })
  })

  it('keeps closed calls isolated from concurrent live calls and from late failed updates', () => {
    const { request, events } = recorder()
    forwardUpdate({ sessionUpdate: 'tool_call', toolCallId: 'call-a', title: 'Check A', kind: 'search', status: 'in_progress', name: 'search_a', rawInput: { q: 'alpha' } }, request)
    forwardUpdate({ sessionUpdate: 'tool_call', toolCallId: 'call-b', title: 'Check B', kind: 'search', status: 'in_progress', name: 'search_b', rawInput: { q: 'beta' } }, request)
    forwardUpdate({ sessionUpdate: 'tool_call_update', toolCallId: 'call-a', status: 'completed', content: [{ type: 'content', content: { type: 'text', text: 'A done' } }] }, request)
    expect(events).toHaveLength(3)

    // A late update for the closed call is ignored and leaves the other in-flight call untouched.
    forwardUpdate({ sessionUpdate: 'tool_call_update', toolCallId: 'call-a', status: 'in_progress', rawOutput: { late: true } }, request)
    expect(events).toHaveLength(3)
    forwardUpdate({ sessionUpdate: 'tool_call_update', toolCallId: 'call-b', status: 'failed', rawOutput: { error: 'B broke\ndetail', exitCode: 3 } }, request)
    expect(events).toHaveLength(4)
    expect(events[3]?.detail).toEqual({
      name: 'search_b', input: { q: 'beta' }, rawOutput: { error: 'B broke\ndetail', exitCode: 3 }, exitCode: 3,
      description: 'Check B', error: 'B broke',
    })

    // Repeated and downgrading updates after a failed terminal event are ignored as well.
    forwardUpdate({ sessionUpdate: 'tool_call_update', toolCallId: 'call-b', status: 'failed', title: 'Changed', rawOutput: { exitCode: 0 } }, request)
    forwardUpdate({ sessionUpdate: 'tool_call_update', toolCallId: 'call-b', status: 'in_progress', rawOutput: { exitCode: 0 } }, request)
    expect(events).toHaveLength(4)
    expect(events[2]).toMatchObject({ callId: 'call-a', status: 'completed', detail: { name: 'search_a', input: { q: 'alpha' }, output: 'A done', description: 'Check A' } })
    expect(events[3]).toMatchObject({ callId: 'call-b', status: 'failed' })
  })

  it('replaces content and emits updates that only carry output, diffs, or locations', () => {
    const { request, events } = recorder()
    forwardUpdate({ sessionUpdate: 'tool_call', toolCallId: 'call-edit', title: 'Edit a.ts', kind: 'edit', rawInput: { file: 'a.ts' } }, request)
    expect(events[0]).toMatchObject({ status: 'pending', toolKind: 'edit' })
    expect(events[0]?.detail).toEqual({ input: { file: 'a.ts' }, description: 'Edit a.ts' })

    forwardUpdate({
      sessionUpdate: 'tool_call_update', toolCallId: 'call-edit',
      content: [
        { type: 'content', content: { type: 'text', text: 'working' } },
        { type: 'diff', path: 'a.ts', oldText: 'old', newText: 'new' },
      ],
    }, request)
    expect(events[1]).toMatchObject({ status: 'pending' })
    expect(events[1]?.detail).toEqual({
      input: { file: 'a.ts' }, output: 'working',
      diffs: [{ path: 'a.ts', oldText: 'old', newText: 'new' }], description: 'Edit a.ts',
    })

    // Content is a replacement collection: the diff alone clears previous text output and maps omitted oldText to null.
    forwardUpdate({
      sessionUpdate: 'tool_call_update', toolCallId: 'call-edit',
      content: [{ type: 'diff', path: 'new.ts', newText: 'export {}\n' }],
      locations: [{ path: 'new.ts', line: 1 }],
      status: 'completed',
    }, request)
    expect(events[2]?.detail).toEqual({
      input: { file: 'a.ts' },
      diffs: [{ path: 'new.ts', oldText: null, newText: 'export {}\n' }],
      locations: [{ path: 'new.ts', line: 1 }], description: 'Edit a.ts',
    })
  })

  it('keeps non-text content as placeholders, records terminal ids, and never fabricates terminal output', () => {
    const { request, events } = recorder()
    forwardUpdate({ sessionUpdate: 'tool_call', toolCallId: 'call-mixed', title: 'Mixed', kind: 'execute' }, request)
    forwardUpdate({
      sessionUpdate: 'tool_call_update', toolCallId: 'call-mixed', status: 'in_progress',
      content: [
        { type: 'content', content: { type: 'audio', data: 'AA==', mimeType: 'audio/wav' } },
        { type: 'content', content: { type: 'resource_link', uri: 'file:///a.txt', name: 'a.txt', mimeType: 'text/plain' } },
        { type: 'content', content: { type: 'resource', resource: { uri: 'file:///b.txt', text: 'b', mimeType: 'text/plain' } } },
        { type: 'content', content: { type: 'future_block', payload: 'ignored' } },
        { type: 'terminal', terminalId: 'term-1' },
        { type: 'terminal', terminalId: 'term-1' },
        { type: 'future_content', data: 'ignored' },
      ],
    } as unknown as SessionUpdate, request)
    expect(events[1]?.detail).toEqual({
      output: '[audio: audio/wav]\n[resource_link: a.txt]\n[resource: file:///b.txt]\n[future_block]',
      description: 'Mixed · 终端 term-1',
    })
    // A terminal-only call has no output; the referenced terminal id lives in the description.
    forwardUpdate({ sessionUpdate: 'tool_call', toolCallId: 'call-term', title: 'Run', kind: 'execute', status: 'in_progress', content: [{ type: 'terminal', terminalId: 'term-7' }] }, request)
    expect(events[2]?.detail).toEqual({ description: 'Run · 终端 term-7' })
  })

  it('reads exit facts only from explicit structured fields and summarizes failures from the first line', () => {
    const { request, events } = recorder()
    // Prose that mentions an exit code is never parsed into exitCode.
    forwardUpdate({ sessionUpdate: 'tool_call', toolCallId: 'call-prose', title: 'Run', kind: 'execute', status: 'in_progress', name: 'shell' }, request)
    forwardUpdate({
      sessionUpdate: 'tool_call_update', toolCallId: 'call-prose', status: 'completed',
      content: [{ type: 'content', content: { type: 'text', text: 'process exited with code 1' } }],
      rawOutput: 'process exited with code 1',
    }, request)
    expect(events.at(-1)?.detail).toEqual({ name: 'shell', output: 'process exited with code 1', rawOutput: 'process exited with code 1', description: 'Run' })

    // Nested metadata exit_code and an error object's message are explicit structured facts.
    forwardUpdate({ sessionUpdate: 'tool_call', toolCallId: 'call-nested', title: 'Build', kind: 'execute', status: 'in_progress', rawInput: { command: 'make' } }, request)
    forwardUpdate({
      sessionUpdate: 'tool_call_update', toolCallId: 'call-nested', status: 'failed',
      rawOutput: { error: { message: 'Nested failure\nsecond line' }, metadata: { exit_code: 7 } },
    }, request)
    expect(events.at(-1)?.detail).toEqual({
      input: { command: 'make' }, rawOutput: { error: { message: 'Nested failure\nsecond line' }, metadata: { exit_code: 7 } },
      exitCode: 7, description: 'Build', error: 'Nested failure',
    })

    // A JSON-encoded rawOutput string supplies explicit exit facts without changing the raw value.
    forwardUpdate({ sessionUpdate: 'tool_call', toolCallId: 'call-json', title: 'Kill', kind: 'execute', status: 'in_progress' }, request)
    forwardUpdate({
      sessionUpdate: 'tool_call_update', toolCallId: 'call-json', status: 'completed',
      rawOutput: '{"exitCode":4,"signal":"SIGTERM"}',
    }, request)
    expect(events.at(-1)?.detail).toEqual({ rawOutput: '{"exitCode":4,"signal":"SIGTERM"}', exitCode: 4, signal: 'SIGTERM', description: 'Kill' })

    // A failed call with only string raw output uses its first line; status without failure never carries error.
    forwardUpdate({ sessionUpdate: 'tool_call', toolCallId: 'call-text', title: 'Lint', kind: 'execute', status: 'in_progress' }, request)
    forwardUpdate({
      sessionUpdate: 'tool_call_update', toolCallId: 'call-text', status: 'failed',
      rawOutput: 'fatal: first line\nmore detail',
    }, request)
    expect(events.at(-1)?.detail).toEqual({ rawOutput: 'fatal: first line\nmore detail', description: 'Lint', error: 'fatal: first line' })
  })

  it('ignores updates without tool facts and lets a settled turn reuse a tool call id cleanly', () => {
    const { request, events } = recorder()
    forwardUpdate({ sessionUpdate: 'tool_call', toolCallId: 'call-reuse', title: 'First', kind: 'read', status: 'pending', rawInput: { path: 'old.ts' } }, request)
    forwardUpdate({ sessionUpdate: 'tool_call_update', toolCallId: 'call-reuse', title: null, _meta: { note: 'no facts' } }, request)
    expect(events).toHaveLength(1)
    forwardUpdate({ sessionUpdate: 'tool_call_update', toolCallId: 'call-reuse', status: 'completed', rawOutput: { exit_code: 0 } }, request)
    expect(events).toHaveLength(2)

    // The terminal marker lives only in this turn; the next turn reuses the id with fresh, complete state.
    clearToolCallState(request)
    forwardUpdate({ sessionUpdate: 'tool_call', toolCallId: 'call-reuse', title: 'Second', kind: 'edit', status: 'pending', name: 'apply_patch', rawInput: { path: 'new.ts' } }, request)
    expect(events).toHaveLength(3)
    expect(events[2]).toMatchObject({ callId: 'call-reuse', title: 'Second', toolKind: 'edit', status: 'pending' })
    expect(events[2]?.detail).toEqual({ name: 'apply_patch', input: { path: 'new.ts' }, description: 'Second' })
    forwardUpdate({ sessionUpdate: 'tool_call_update', toolCallId: 'call-reuse', status: 'completed' }, request)
    expect(events[3]).toMatchObject({ callId: 'call-reuse', title: '', status: 'completed' })
    expect(events[3]?.detail).toEqual({ name: 'apply_patch', input: { path: 'new.ts' }, description: 'Second' })

    // An in-flight call is dropped when its turn settles: the next turn starts without its name, input, or output.
    const live = recorder()
    forwardUpdate({ sessionUpdate: 'tool_call', toolCallId: 'call-open', title: 'Open', kind: 'search', status: 'pending', name: 'search_old', rawInput: { q: 'old' } }, live.request)
    forwardUpdate({ sessionUpdate: 'tool_call_update', toolCallId: 'call-open', rawOutput: { hits: 5 }, content: [{ type: 'content', content: { type: 'text', text: 'old output' } }] }, live.request)
    expect(live.events).toHaveLength(2)
    clearToolCallState(live.request)
    forwardUpdate({ sessionUpdate: 'tool_call', toolCallId: 'call-open', title: 'Open again', kind: 'search', status: 'pending', name: 'search_new', rawInput: { q: 'new' } }, live.request)
    expect(live.events).toHaveLength(3)
    expect(live.events[2]?.detail).toEqual({ name: 'search_new', input: { q: 'new' }, description: 'Open again' })

    // Without prior state an update still emits with the in_progress fallback.
    const orphan = recorder()
    forwardUpdate({ sessionUpdate: 'tool_call_update', toolCallId: 'orphan', rawOutput: { ok: true } }, orphan.request)
    expect(orphan.events[0]).toMatchObject({ status: 'in_progress' })
    expect(orphan.events[0]?.detail).toEqual({ rawOutput: { ok: true } })
  })
})
