import { readFileSync } from 'node:fs'
import { describe, expect, it } from 'vitest'

/** Model id to the context window declared on that model in `cordis.patch.yml`. */
function engineModelWindows(patch: string): Record<string, number> {
  const windows: Record<string, number> = {}
  let id: string | undefined
  for (const line of patch.split(/\r?\n/)) {
    const model = /^ {14}- id: (\S+)\s*$/.exec(line)
    if (model !== null) {
      id = model[1]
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
    const rows = patch.split(/^ {14}- id: /mu).slice(1)
    expect(rows).toHaveLength(11)
    for (const row of rows) expect(row).toMatch(/^ {16}inputModalities: \[text, image\]\s*$/mu)
  })

  it('sets a positive context window on every engine model', () => {
    const patch = readFileSync(new URL('../cordis.patch.yml', import.meta.url), 'utf8')
    expect(engineModelWindows(patch)).toEqual({
      'gemini-4-hydrogen': 1_000_000,
      default: 500_000,
      'grok-4.7': 500_000,
      'claude-fable-5-2': 1_000_000,
      'claude-opus-5-5': 1_000_000,
      'claude-sonnet-5-5': 1_000_000,
      'claude-haiku-5-5': 1_000_000,
      'gpt-6.1-sol': 872_000,
      'gpt-6-sol': 872_000,
      'gpt-6.2-astra': 872_000,
      'gpt-6.2-sol': 872_000,
    })
  })
})
