import { describe, expect, it } from 'vitest'
import { CodexTurnNarrative, codexTextPhase } from '../src/narrative.ts'

describe('Codex text phases', () => {
  it('asserts only the phases the protocol explicitly states', () => {
    expect(codexTextPhase('commentary')).toBe('commentary')
    expect(codexTextPhase('final_answer')).toBe('answer')
    expect(codexTextPhase('partial_answer')).toBeUndefined()
    expect(codexTextPhase(undefined)).toBeUndefined()
    expect(codexTextPhase(null)).toBeUndefined()
    expect(codexTextPhase('unknown')).toBeUndefined()
  })
})

describe('Codex turn narrative', () => {
  it('keeps prose of one request in one round and finishes with plain statistics', () => {
    let clock = 100
    const rounds = new CodexTurnNarrative(() => clock)
    clock = 110
    expect(rounds.output()).toEqual([])
    clock = 170
    const step = rounds.finish()
    expect(step).toEqual({ kind: 'step', startedAt: 100, firstTokenAt: 110, completedAt: 170 })
    expect(step).not.toHaveProperty('closed')
    expect(step).not.toHaveProperty('usage')
    expect(rounds.finish()).toBeUndefined()
    expect(rounds.output()).toEqual([])
  })

  it('closes only after tool activity fully settled and then starts a fresh round', () => {
    let clock = 10
    const rounds = new CodexTurnNarrative(() => clock)
    clock = 11
    rounds.toolStart('call-1')
    clock = 12
    expect(rounds.output()).toEqual([])
    rounds.toolSettle('call-2')
    clock = 13
    // call-1 is still open, so call-2's completion does not prove a new request began.
    expect(rounds.output()).toEqual([])
    clock = 20
    rounds.toolSettle('call-1')
    clock = 30
    expect(rounds.output()).toEqual([{
      kind: 'step', startedAt: 10, firstTokenAt: 12, completedAt: 30, closed: true,
    }])
    clock = 31
    expect(rounds.output()).toEqual([])
    clock = 40
    rounds.toolStart('call-3')
    clock = 45
    rounds.toolSettle('call-3')
    clock = 46
    expect(rounds.output()).toEqual([{ kind: 'step', startedAt: 30, firstTokenAt: 30, completedAt: 46, closed: true }])
    clock = 60
    expect(rounds.finish()).toEqual({ kind: 'step', startedAt: 46, firstTokenAt: 46, completedAt: 60 })
  })

  it('settles tool-only and failed rounds without ever closing them', () => {
    const rounds = new CodexTurnNarrative(() => 5)
    rounds.toolStart('call-1')
    rounds.toolSettle('call-1')
    const step = rounds.finish()
    expect(step).toEqual({ kind: 'step', startedAt: 5, completedAt: 5 })
    expect(step).not.toHaveProperty('closed')
    expect(step).not.toHaveProperty('firstTokenAt')
    const open = new CodexTurnNarrative(() => 7)
    open.toolStart('still-running')
    expect(open.finish()).toEqual({ kind: 'step', startedAt: 7, completedAt: 7 })
    expect(new CodexTurnNarrative(() => 9).finish()).toBeUndefined()
  })

  it('ignores empty ids and records nothing after finish', () => {
    const rounds = new CodexTurnNarrative(() => 3)
    rounds.toolStart('')
    rounds.toolSettle('')
    rounds.toolStart('a')
    expect(rounds.finish()).toEqual({ kind: 'step', startedAt: 3, completedAt: 3 })
    rounds.toolStart('b')
    rounds.toolSettle('b')
    expect(rounds.output()).toEqual([])
  })
})
