import { expect, it, vi } from 'vitest'
import type { Context } from '@deepseek-ai/cordis'
import { createSnapshotStore } from '@deepseek-ai/dsh-client-store'
import { brandString } from '@deepseek-ai/dsh-brand'
import type { SessionId } from '@deepseek-ai/dsh-session/types'
import { registerCatalogScope } from '../src/client/catalog-scope.ts'
import { visibleProviderIds, type EngineChoice } from '../src/client/route.ts'

const sessionId = brandString<SessionId>('catalog-scope-root')
const engines: EngineChoice[] = [
  { id: 'deepseek-harness', name: 'DeepSeek Harness', provider: 'deepseek-official', model: 'deepseek-chat' },
  { id: 'antigravity', name: 'Antigravity', provider: 'antigravity', providers: ['antigravity', 'antigravity-alt'], model: 'gemini-4-hydrogen' },
]
const antigravityModels = [
  { id: 'gemini-4-hydrogen', name: 'Gemini 4 Hydrogen', reasoning: { defaultEffort: 'medium', efforts: [{ id: 'medium', name: 'Medium' }] } },
  { id: 'gemini-4-neon', name: 'Gemini 4 Neon', reasoning: { defaultEffort: 'medium', efforts: [{ id: 'medium', name: 'Medium' }] } },
  { id: 'gemini-4-carbon', name: 'Gemini 4 Carbon', reasoning: { defaultEffort: 'medium', efforts: [{ id: 'medium', name: 'Medium' }] } },
  { id: 'gemini-4-argon', name: 'Gemini 4 Argon', reasoning: { defaultEffort: 'medium', efforts: [{ id: 'medium', name: 'Medium' }] } },
]
const state = {
  current: { provider: 'antigravity', model: 'gemini-4-hydrogen' },
  locked: false,
  routable: true,
  groups: [
    { id: 'deepseek-official', name: 'DeepSeek', models: [{ id: 'deepseek-chat', name: 'DeepSeek Chat' }] },
    { id: 'antigravity', name: 'Antigravity', models: antigravityModels },
    { id: 'antigravity-alt', name: 'Antigravity Alt', models: antigravityModels.map(model => ({ ...model, id: model.id + '-alt' })) },
    { id: 'other', name: 'Other', models: [{ id: 'other-model', name: 'Other Model' }] },
  ],
  failures: [{ id: 'other', name: 'Other', message: 'offline' }],
  status: 'ready',
  pending: null,
  error: null,
}

function setup(nativeScope: boolean) {
  const lock = createSnapshotStore<{ selection: { provider: string; model: string; reasoningEffort?: string } } | null>(null)
  const source = createSnapshotStore<typeof state>(structuredClone(state))
  const select = vi.fn(async () => ({ ok: true as const, value: undefined }))
  const load = vi.fn(async () => source.getSnapshot())
  const directory = { store: source, select, load }
  const service: Record<string, unknown> = { directoryFor: vi.fn(() => directory) }
  const registerScope = vi.fn((_scope: unknown) => () => {})
  if (nativeScope) service.registerCatalogScope = registerScope
  const disposers: Array<() => void> = []
  const watchChanges: Array<() => void> = []
  const ctx = {
    inject: (_names: string[], callback: (child: unknown) => void) => {
      callback({
        modelDirectories: service,
        effect: (run: () => unknown) => {
          const dispose = run()
          if (typeof dispose === 'function') disposers.push(dispose as () => void)
          return dispose
        },
      })
    },
    sessions: {
      binding: (id: SessionId) => id === sessionId
        ? { session: { projections: { faceOf: (key: string) => key === 'modelSelectionLock' ? lock : undefined } } }
        : undefined,
    },
  } as unknown as Context
  const scope = {
    visibleProviders: (id: SessionId, selection: { provider: string; model: string } | null, groups: readonly { id: string }[]) =>
      visibleProviderIds(engines, selection?.provider, groups),
    watch: vi.fn((_id: SessionId, change: () => void) => {
      watchChanges.push(change)
      return () => {}
    }),
  }
  registerCatalogScope(ctx, () => engines, scope)
  return { ctx, service, directory, source, lock, select, load, registerScope, scope, disposers, watchChanges }
}

it('keeps the full provider-scoped catalog while locked and still rejects selection on the rc.3 fallback path', async () => {
  const setupResult = setup(false)
  const { service, directory, source, lock, select, load, scope, disposers } = setupResult
  expect(service.registerCatalogScope).toBeUndefined()
  const wrapped = (service.directoryFor as ReturnType<typeof vi.fn>)(sessionId)
  expect(wrapped).not.toBe(directory)
  expect((service.directoryFor as ReturnType<typeof vi.fn>)(sessionId)).toBe(wrapped)
  const unlocked = wrapped.store.getSnapshot()
  expect(unlocked.current).toEqual(state.current)
  expect(unlocked.groups.map((group: { id: string }) => group.id)).toEqual(['antigravity', 'antigravity-alt'])
  expect(unlocked.groups[0].models.map((model: { id: string }) => model.id)).toEqual([
    'gemini-4-hydrogen', 'gemini-4-neon', 'gemini-4-carbon', 'gemini-4-argon',
  ])
  expect(unlocked.failures).toEqual(state.failures)
  await wrapped.select({ provider: 'antigravity', model: 'gemini-4-neon' })
  expect(select).toHaveBeenCalledExactlyOnceWith({ provider: 'antigravity', model: 'gemini-4-neon' })
  lock.set({ selection: { provider: 'antigravity', model: 'gemini-4-neon', reasoningEffort: 'high' } })
  const locked = wrapped.store.getSnapshot()
  expect(locked.current).toEqual({ provider: 'antigravity', model: 'gemini-4-neon', reasoningEffort: 'high' })
  expect(locked.groups.map((group: { id: string }) => group.id)).toEqual(['antigravity', 'antigravity-alt'])
  expect(locked.groups[0].models).toHaveLength(4)
  expect(locked.groups[0].models.map((model: { id: string }) => model.id)).toEqual([
    'gemini-4-hydrogen', 'gemini-4-neon', 'gemini-4-carbon', 'gemini-4-argon',
  ])
  expect(locked.groups[0].models[1].reasoning).toBeDefined()
  expect(locked.failures).toEqual(state.failures)
  expect(locked.status).toBe('ready')
  const refused = await wrapped.select({ provider: 'antigravity', model: 'gemini-4-carbon' })
  expect(refused).toMatchObject({ ok: false, error: { code: 'session/model-locked' } })
  expect(select).toHaveBeenCalledTimes(1)
  const loaded = await wrapped.load()
  expect(loaded.groups[0].models).toHaveLength(4)
  expect(load).toHaveBeenCalledOnce()
  expect(source.getSnapshot().groups).toHaveLength(4)
  expect(scope.watch).not.toHaveBeenCalled()
  for (const dispose of disposers.splice(0)) dispose()
})

it('uses the host registerCatalogScope path in rc.2 and filters only providers, never models', () => {
  const { service, directory, registerScope, scope, source } = setup(true)
  expect(registerScope).toHaveBeenCalledExactlyOnceWith(scope)
  expect(service.registerCatalogScope).toBe(registerScope)
  expect((service.directoryFor as ReturnType<typeof vi.fn>)(sessionId)).toBe(directory)
  const ids = scope.visibleProviders(sessionId, { provider: 'antigravity', model: 'gemini-4-neon' }, source.getSnapshot().groups)
  expect(ids).toEqual(['antigravity', 'antigravity-alt'])
  const visible = source.getSnapshot().groups.filter(group => ids!.includes(group.id))
  expect(visible).toHaveLength(2)
  expect(visible[0].models).toHaveLength(4)
  expect(visible[0].models.map(model => model.id)).toEqual([
    'gemini-4-hydrogen', 'gemini-4-neon', 'gemini-4-carbon', 'gemini-4-argon',
  ])
  expect(scope.watch).toBeDefined()
})
