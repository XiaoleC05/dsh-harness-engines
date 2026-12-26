import { describe, expect, it } from 'vitest'
import { sanitizeToolDetail, summarizeToolDetail } from '../src/native-tools.ts'

describe('external tool detail sanitization', () => {
  it('breaks cycles and bounds large payloads into JSON-safe data', () => {
    const cyclic: Record<string, unknown> = { command: 'npm test', big: 42n, list: Array.from({ length: 150 }, (_, index) => index) }
    cyclic.self = cyclic
    const copiedInput = sanitizeToolDetail({ name: 'bash', input: cyclic })?.input as Record<string, unknown>
    expect(copiedInput).toMatchObject({ command: 'npm test', big: '42' })
    expect(copiedInput.self).toBe('[循环引用]')
    expect((copiedInput.list as unknown[]).at(-1)).toContain('其余 50 项已省略')
    const huge: Record<string, unknown> = { command: 'npm test', huge: 'x'.repeat(40_000), big: 42n }
    const detail = sanitizeToolDetail({
      name: 'bash', input: huge, output: 'o'.repeat(40_000), rawOutput: huge,
      diffs: Array.from({ length: 50 }, (_, index) => ({ path: `f${index}.ts`, oldText: 'a'.repeat(20_000), newText: 'b' })),
      locations: [{ path: 'a.ts', line: 3 }], exitCode: 2, error: 'boom', description: 'run tests',
    })
    expect(detail).toBeDefined()
    const json = JSON.stringify(detail)
    expect(json.length).toBeGreaterThan(1000)
    expect(JSON.parse(json)).toEqual(detail)
    const copied = detail?.input as Record<string, unknown>
    expect(copied.command).toBe('npm test')
    expect(String(copied.huge)).toContain('已截断')
    expect(detail?.output).toContain('已截断')
    expect(detail?.output?.length).toBeLessThan(33_000)
    expect(detail?.diffs).toHaveLength(40)
    expect(detail?.diffs?.[0]?.oldText?.length).toBeLessThan(13_000)
    expect(detail).toMatchObject({ name: 'bash', exitCode: 2, error: 'boom', locations: [{ path: 'a.ts', line: 3 }] })
  })

  it('drops absent fields and returns undefined for empty or missing detail', () => {
    expect(sanitizeToolDetail(undefined)).toBeUndefined()
    expect(sanitizeToolDetail({})).toBeUndefined()
    expect(sanitizeToolDetail({ exitCode: Number.NaN })).toBeUndefined()
  })

  it('summarizes the most informative input field for status rows', () => {
    expect(summarizeToolDetail({ description: 'Explain • one line\nsecond' }, 'fallback')).toBe('Explain • one line')
    expect(summarizeToolDetail({ input: { command: ['npm', 'run', 'test'] } }, 'fallback')).toBe('npm run test')
    expect(summarizeToolDetail({ input: { file_path: 'src/a.ts' } }, 'fallback')).toBe('src/a.ts')
    expect(summarizeToolDetail({ input: { pattern: 'TODO' } }, 'fallback')).toBe('TODO')
    expect(summarizeToolDetail({ diffs: [{ path: 'a.ts', oldText: null, newText: 'x' }, { path: 'b.ts', oldText: null, newText: 'y' }] }, 'fallback')).toBe('a.ts, b.ts')
    expect(summarizeToolDetail({ output: 'done' }, 'Read file')).toBe('Read file')
    expect(summarizeToolDetail({ name: 'mcp.search' }, 'fallback')).toBe('mcp.search')
    expect(summarizeToolDetail({ input: { command: 'x'.repeat(300) } }, 'fallback').length).toBeLessThan(220)
  })
})
