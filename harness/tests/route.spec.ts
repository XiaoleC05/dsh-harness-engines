import { describe, expect, it } from 'vitest'
import { activeEngine, engineChoices, mergeEngineChoices, pickEngine, routeDetails, routeSummary, visibleProviderIds, type EngineChoice, type NamedGroup } from '../src/client/route.ts'

const native: EngineChoice = { id: 'deepseek-harness', name: 'DeepSeek Harness', provider: '', model: '' }
const claude: EngineChoice = {
  id: 'claude-code', name: 'Claude Code', provider: 'claude-code', model: 'MiniMax-M4[1m]', reasoningEffort: 'high',
}
const groups: readonly NamedGroup[] = [{
  id: 'deepseek-official',
  models: [{
    id: 'deepseek-chat',
    name: 'DeepSeek Chat',
    reasoning: { defaultEffort: 'high', efforts: [{ id: 'high', name: 'High' }, { id: 'max', name: 'Max' }] },
  }],
}, {
  id: 'claude-code',
  models: [{ id: 'MiniMax-M4[1m]', name: 'MiniMax-M4', reasoning: { efforts: [{ id: 'high', name: 'High' }] } }],
}]

describe('harness engine route', () => {
  it('names the external engine that owns the current provider', () => {
    expect(activeEngine([native, claude], 'claude-code')?.id).toBe('claude-code')
    expect(activeEngine([native, claude], 'deepseek-official')?.id).toBe('deepseek-harness')
  })

  it('merges a live engine roster over a lagging catalog engine list', () => {
    const live: EngineChoice = { ...claude, name: 'Claude Code Live' }
    const merged = mergeEngineChoices([native], [native, claude], [live])
    expect(merged).toEqual([native, live])
    expect(mergeEngineChoices(undefined, [native, claude])).toEqual([native, claude])
    expect(visibleProviderIds(mergeEngineChoices([native], [native, claude]), 'claude-code', groups))
      .toEqual(['claude-code'])
  })

  it('selects an engine default and closes when that default is already selected', () => {
    expect(pickEngine(claude, [native, claude], { provider: 'deepseek-official', model: 'deepseek-chat' }, groups))
      .toEqual({ action: 'select', selection: { provider: 'claude-code', model: 'MiniMax-M4[1m]', reasoningEffort: 'high' } })
    expect(pickEngine(claude, [native, claude], { provider: 'claude-code', model: 'MiniMax-M4[1m]' }, groups))
      .toEqual({ action: 'close' })
  })

  it('keeps another model of the chosen engine and replaces a model that engine does not list', () => {
    const listed = [{
      id: 'claude-code',
      models: [
        { id: 'MiniMax-M4[1m]', name: 'MiniMax-M4' },
        { id: 'MiniMax-M4', name: 'MiniMax-M4 short' },
      ],
    }]
    expect(pickEngine(claude, [native, claude], { provider: 'claude-code', model: 'MiniMax-M4' }, listed))
      .toEqual({ action: 'close' })
    expect(pickEngine(claude, [native, claude], { provider: 'claude-code', model: 'other' }, []))
      .toEqual({ action: 'close' })
    expect(pickEngine(claude, [native, claude], { provider: 'claude-code', model: 'gone' }, listed))
      .toEqual({ action: 'select', selection: { provider: 'claude-code', model: 'MiniMax-M4[1m]', reasoningEffort: 'high' } })
  })

  it('lists the active engine provider and leaves native groups that no engine owns', () => {
    const catalog = [{ id: 'deepseek-official' }, { id: 'claude-code' }, { id: 'codex' }]
    expect(visibleProviderIds(undefined, 'deepseek-official', catalog)).toBeNull()
    expect(visibleProviderIds([], 'deepseek-official', catalog)).toBeNull()
    expect(visibleProviderIds([claude], 'missing', catalog)).toBeNull()
    const codex = { id: 'codex', name: 'Codex', provider: 'codex', model: 'gpt-6.1-sol' }
    expect(visibleProviderIds([native, claude], 'claude-code', catalog)).toEqual(['claude-code'])
    expect(visibleProviderIds([native, claude, codex], 'deepseek-official', catalog)).toEqual(['deepseek-official'])
  })

  it('keeps secondary routes with their engine in the menu and native fallback', () => {
    const multi = { ...claude, providers: ['claude-code', 'second'] }
    const engines = engineChoices({ engines: [native, multi] })!
    const catalog = [{ id: 'second', models: [{ id: 'other', name: 'Other' }] }, ...groups]
    const current = { provider: 'second', model: 'other' }
    expect(activeEngine(engines, current.provider)).toEqual(multi)
    expect(visibleProviderIds(engines, current.provider, catalog)).toEqual(multi.providers)
    expect(visibleProviderIds(engines, 'deepseek-official', catalog)).toEqual(['deepseek-official'])
    expect(pickEngine(multi, engines, current, catalog)).toEqual({ action: 'close' })
    expect(pickEngine(native, engines, current, catalog)).toEqual({ action: 'select', selection: { provider: 'deepseek-official', model: 'deepseek-chat' } })
  })

  it('reads an engine roster snapshot and rejects a malformed one', () => {
    expect(engineChoices({ engines: [claude] })).toEqual([claude])
    expect(engineChoices({ engines: [{ id: 'a', name: 'b', provider: 'c', model: 'd' }] }))
      .toEqual([{ id: 'a', name: 'b', provider: 'c', model: 'd' }])
    expect(engineChoices(undefined)).toBeUndefined()
    expect(engineChoices({ engines: [{ id: 'x' }] })).toBeUndefined()
    expect(engineChoices({ engines: [null] })).toBeUndefined()
    expect(engineChoices({ engines: [{ id: 'a', name: 'b', provider: 'c', model: 'd', reasoningEffort: 1 }] })).toBeUndefined()
    expect(engineChoices({ engines: 'nope' })).toBeUndefined()
    expect(engineChoices(null)).toBeUndefined()
  })

  it('keeps a native selection and otherwise picks the first catalog model that belongs to no engine', () => {
    expect(pickEngine(native, [native, claude], { provider: 'deepseek-official', model: 'deepseek-chat' }, groups))
      .toEqual({ action: 'close' })
    expect(pickEngine(native, [native, claude], { provider: 'claude-code', model: 'MiniMax-M4[1m]' }, groups))
      .toEqual({ action: 'select', selection: { provider: 'deepseek-official', model: 'deepseek-chat' } })
    expect(pickEngine(native, [native, claude], { provider: 'claude-code', model: 'MiniMax-M4[1m]' }, []))
      .toEqual({ action: 'none' })
  })

  it('joins the engine, catalog model name, and effort name', () => {
    expect(routeSummary({
      engines: [native, claude],
      selection: { provider: 'claude-code', model: 'MiniMax-M4[1m]', reasoningEffort: 'high' },
      groups,
    })).toBe('Claude Code · MiniMax-M4 · High')
    expect(routeSummary({
      engines: [native],
      selection: { provider: 'deepseek-official', model: 'deepseek-chat' },
      groups,
    })).toBe('DeepSeek Harness · DeepSeek Chat · High')
    expect(routeSummary({ engines: [], selection: null, groups })).toBeUndefined()
  })

  it('resolves display parts for the engine, model, and default or explicit effort', () => {
    expect(routeDetails({
      engines: [native, claude],
      selection: { provider: 'claude-code', model: 'MiniMax-M4[1m]' },
      groups,
    })).toEqual({ engine: 'Claude Code', model: 'MiniMax-M4' })
    expect(routeDetails({
      engines: [native],
      selection: { provider: 'deepseek-official', model: 'deepseek-chat', reasoningEffort: 'max' },
      groups,
    })).toEqual({ engine: 'DeepSeek Harness', model: 'DeepSeek Chat', effort: 'Max' })
    expect(routeDetails({
      engines: [],
      selection: { provider: 'missing', model: 'raw-id' },
      groups,
    })).toEqual({ model: 'raw-id' })
    expect(routeDetails({ engines: [native, claude], selection: null, groups })).toBeUndefined()
  })
})
