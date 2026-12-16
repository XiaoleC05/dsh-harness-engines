// @vitest-environment jsdom
import { afterEach, expect, it, vi } from 'vitest'
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { makeTranslate } from '@deepseek-ai/dsh-client-test-runtime'
import { SessionDefaultsEditor } from '../src/client/SessionDefaultsEditor.tsx'
import { zh } from '../src/client/locales.ts'
import type { EngineView, ModelRow, NewSessionDefaults } from '../src/preferences.ts'

afterEach(cleanup)

const nativeEngine: EngineView = {
  id: 'deepseek-harness', name: 'DeepSeek Harness', provider: 'deepseek-account', model: 'deepseek-flash',
  preferences: { id: 'deepseek-harness', models: [] }, models: [],
}
const claudeEngine: EngineView = {
  id: 'claude-code', name: 'Claude Code', provider: 'claude-code', model: 'MiniMax',
  providers: ['claude-code'], preferences: { id: 'claude-code', models: [] },
  models: [{ provider: 'claude-code', id: 'MiniMax', name: 'MiniMax' }],
}
const nativeModel: ModelRow = {
  provider: 'deepseek-account', id: 'deepseek-flash', name: 'DeepSeek-V4.1-Flash',
  efforts: ['high', 'max'], defaultEffort: 'max',
}
const storedSelection = { provider: 'deepseek-account', model: 'deepseek-flash', reasoningEffort: 'max' }
const defaults: NewSessionDefaults = { selection: storedSelection, collaboration: false }

function props(nativeModels: readonly ModelRow[], onSave: (value: NewSessionDefaults) => Promise<boolean>) {
  return {
    defaults, engines: [nativeEngine, claudeEngine], nativeModels, writable: true, pending: false,
    onEdit: vi.fn(), onSave, t: makeTranslate(zh),
  } as unknown as Parameters<typeof SessionDefaultsEditor>[0]
}

it('preserves an unresolved native default before the model catalog loads and resolves it later', async () => {
  const onSave = vi.fn(async () => true)
  const first = props([], onSave)
  render(<SessionDefaultsEditor {...first} />)
  const engine = screen.getByLabelText(zh['console.defaults.engine']) as HTMLSelectElement
  const model = screen.getByLabelText(zh['console.defaults.model']) as HTMLSelectElement
  expect(engine.value).toBe('deepseek-harness')
  expect(model.value).toBe(JSON.stringify([storedSelection.provider, storedSelection.model]))
  expect(screen.getByText(zh['console.defaults.unavailableModel'])).toBeTruthy()
  fireEvent.change(screen.getByLabelText(zh['console.defaults.collaboration']), { target: { value: 'on' } })
  fireEvent.click(screen.getByRole('button', { name: zh['settings.save'] }))
  await waitFor(() => expect(onSave).toHaveBeenCalledExactlyOnceWith({
    selection: storedSelection, collaboration: true,
  }))
  cleanup()
  const second = props([nativeModel], onSave)
  render(<SessionDefaultsEditor {...second} />)
  expect((screen.getByLabelText(zh['console.defaults.engine']) as HTMLSelectElement).value).toBe('deepseek-harness')
  expect((screen.getByLabelText(zh['console.defaults.model']) as HTMLSelectElement).value)
    .toBe(JSON.stringify([storedSelection.provider, storedSelection.model]))
  expect(screen.getByRole('option', { name: 'DeepSeek-V4.1-Flash' })).toBeTruthy()
})
