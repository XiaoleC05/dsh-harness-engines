import { describe, expect, it } from 'vitest'
import type { HarnessEngineToolDetail } from 'dsh-harness'
import { describeCodexTool, parseUnifiedDiff, trackCodexTool } from '../src/tool-details.ts'

describe('Codex tool details', () => {
  it('accumulates commandExecution facts by call id and clears the map when settled', () => {
    const pending = new Map<string, HarnessEngineToolDetail>()
    const started = trackCodexTool(pending, {
      type: 'commandExecution', id: 'cmd-1', command: 'npm test', cwd: 'D:/repo', status: 'inProgress',
    }, false)
    expect(started?.callId).toBe('cmd-1')
    expect(started?.description).toMatchObject({
      title: '执行命令', toolKind: 'execute', status: 'in_progress',
      detail: { name: 'commandExecution', input: { command: 'npm test', cwd: 'D:/repo' } },
    })
    expect(started?.description.detail).not.toHaveProperty('output')
    expect(started?.description.detail).not.toHaveProperty('exitCode')
    expect(pending.has('cmd-1')).toBe(true)

    const finished = trackCodexTool(pending, {
      type: 'commandExecution', id: 'cmd-1', status: 'completed', aggregatedOutput: 'all good', exitCode: 0,
    }, true)
    expect(finished?.description.detail).toEqual({
      name: 'commandExecution', input: { command: 'npm test', cwd: 'D:/repo' }, output: 'all good', exitCode: 0,
    })
    expect(finished?.description.status).toBe('completed')
    expect(pending.has('cmd-1')).toBe(false)
  })

  it('reports explicit non-zero exit codes and failures while ignoring non-numeric exit codes', () => {
    const pending = new Map<string, HarnessEngineToolDetail>()
    trackCodexTool(pending, { type: 'commandExecution', id: 'cmd-2', command: 'exit 7', cwd: 'D:/repo' }, false)
    const failed = trackCodexTool(pending, {
      type: 'commandExecution', id: 'cmd-2', status: 'failed', aggregatedOutput: 'boom', exitCode: 7,
    }, true)
    expect(failed?.description.status).toBe('failed')
    expect(failed?.description.detail).toEqual({
      name: 'commandExecution', input: { command: 'exit 7', cwd: 'D:/repo' }, output: 'boom', exitCode: 7, error: 'boom',
    })
    expect(pending.size).toBe(0)

    const empty = describeCodexTool({
      type: 'commandExecution', id: 'c3', command: 'x', status: 'completed', exitCode: null, aggregatedOutput: '',
    }, true)
    expect(empty?.detail).toEqual({ name: 'commandExecution', input: { command: 'x' }, output: '' })
    expect(empty?.detail).not.toHaveProperty('exitCode')

    const declined = describeCodexTool({ type: 'commandExecution', id: 'c4', command: 'rm', status: 'declined' }, true)
    expect(declined).toMatchObject({ status: 'failed', detail: { error: '命令执行被拒绝' } })
    // Existing semantics: a non-terminal item is always in progress, even if it carries a failed status.
    expect(describeCodexTool({ type: 'commandExecution', id: 'c5', command: 'x', status: 'failed' }, false)?.status).toBe('in_progress')
  })

  it('extracts unified diffs for add, update and delete changes while keeping input compact', () => {
    const change = describeCodexTool({
      type: 'fileChange', id: 'file-1', status: 'completed', changes: [
        {
          path: 'src/new.ts', kind: { type: 'add' },
          diff: 'diff --git a/src/new.ts b/src/new.ts\nnew file mode 100644\n--- /dev/null\n+++ b/src/new.ts\n@@ -0,0 +1,2 @@\n+one\n+two\n',
        },
        {
          path: 'src/a.ts', kind: { type: 'update', move_path: 'src/b.ts' },
          diff: '--- a/src/a.ts\n+++ b/src/a.ts\n@@ -1,3 +1,3 @@\n keep\n-old\n+new\n tail\n@@ -10,2 +10,2 @@\n same\n-two\n+three\n',
        },
        { path: 'src/old.ts', kind: { type: 'delete' }, diff: '@@ -1,2 +0,0 @@\n-gone\n-also gone\n' },
        { path: 'assets/logo.png', kind: { type: 'update' }, diff: 'Binary files a/assets/logo.png and b/assets/logo.png differ\n' },
      ],
    }, true)
    expect(change).toMatchObject({ title: '修改文件', toolKind: 'edit', status: 'completed' })
    const detail = change!.detail
    expect(detail).toMatchObject({
      name: 'fileChange',
      input: { changes: [
        { path: 'src/new.ts', kind: 'add' },
        { path: 'src/a.ts', kind: 'update', movePath: 'src/b.ts' },
        { path: 'src/old.ts', kind: 'delete' },
        { path: 'assets/logo.png', kind: 'update' },
      ] },
      diffs: [
        { path: 'src/new.ts', oldText: null, newText: 'one\ntwo' },
        { path: 'src/a.ts', oldText: 'keep\nold\ntail\nsame\ntwo', newText: 'keep\nnew\ntail\nsame\nthree' },
        { path: 'src/old.ts', oldText: 'gone\nalso gone', newText: '' },
      ],
      locations: [{ path: 'src/new.ts' }, { path: 'src/a.ts' }, { path: 'src/old.ts' }, { path: 'assets/logo.png' }],
    })
    const raw = detail.rawOutput as { changes: Array<{ path: string, movePath?: string, diff?: string }> }
    expect(raw.changes[1]?.diff).toContain('-old')
    expect(raw.changes[1]?.movePath).toBe('src/b.ts')
    expect(raw.changes[3]?.diff).toContain('Binary files')
    expect(JSON.stringify(detail.input)).not.toContain('@@')
    expect(JSON.stringify(detail.input)).not.toContain('Binary files')
    const topLevel = describeCodexTool({
      type: 'fileChange', id: 'file-top', status: 'completed',
      changes: [
        { path: 'old.ts', kind: { type: 'update' }, move_path: 'new.ts' },
        { path: 'camel.ts', kind: { type: 'update' }, movePath: 'camel-new.ts' },
      ],
    }, true)!
    expect(topLevel.detail.input).toEqual({ changes: [
      { path: 'old.ts', kind: 'update', movePath: 'new.ts' },
      { path: 'camel.ts', kind: 'update', movePath: 'camel-new.ts' },
    ] })
  })

  it('falls back to changes when a diff cannot be parsed and tolerates headerless diffs', () => {
    const opaque = describeCodexTool({
      type: 'fileChange', id: 'file-2', status: 'completed',
      changes: [{ path: 'a.bin', kind: { type: 'update' }, diff: 'Binary files differ' }],
    }, true)!
    expect(opaque.detail.diffs).toBeUndefined()
    expect(opaque.detail.input).toEqual({ changes: [{ path: 'a.bin', kind: 'update' }] })
    expect(opaque.detail.rawOutput).toEqual({ changes: [{ path: 'a.bin', kind: 'update', diff: 'Binary files differ' }] })
    expect(parseUnifiedDiff('+only\n+lines')).toEqual({ oldLines: [], newLines: ['only', 'lines'] })
    expect(parseUnifiedDiff('')).toBeUndefined()

    const pending = new Map<string, HarnessEngineToolDetail>()
    trackCodexTool(pending, { type: 'fileChange', id: 'file-3', status: 'inProgress' }, false)
    expect(pending.get('file-3')).toEqual({ name: 'fileChange' })
    const failed = trackCodexTool(pending, { type: 'fileChange', id: 'file-3', status: 'failed' }, true)!
    expect(failed.description.detail).toEqual({ name: 'fileChange', error: '文件修改失败' })
    expect(pending.size).toBe(0)
  })

  it('maps mcpToolCall arguments, results, errors, duration and loopback titles', () => {
    const pending = new Map<string, HarnessEngineToolDetail>()
    const started = trackCodexTool(pending, {
      type: 'mcpToolCall', id: 'mcp-1', server: 'github', tool: 'search', arguments: { query: 'codex' }, status: 'inProgress',
    }, false)!
    expect(started.description).toMatchObject({ title: 'github.search', toolKind: 'mcp', status: 'in_progress' })
    expect(started.description.detail).toMatchObject({
      name: 'github.search', input: { server: 'github', tool: 'search', arguments: { query: 'codex' } }, rawOutput: { status: 'inProgress' },
    })
    const done = trackCodexTool(pending, {
      type: 'mcpToolCall', id: 'mcp-1', server: 'github', tool: 'search', status: 'completed',
      result: { content: [{ type: 'text', text: 'found' }] }, durationMs: 42,
    }, true)!
    expect(done.description.status).toBe('completed')
    expect(done.description.detail).toMatchObject({
      name: 'github.search',
      input: { server: 'github', tool: 'search', arguments: { query: 'codex' } },
      rawOutput: { result: { content: [{ type: 'text', text: 'found' }] }, durationMs: 42, status: 'completed' },
    })
    expect(done.description.detail.output).toContain('"found"')
    expect(done.description.detail).not.toHaveProperty('error')
    expect(pending.size).toBe(0)

    const failed = describeCodexTool({
      type: 'mcpToolCall', id: 'mcp-2', server: 'github', tool: 'create_issue', arguments: { title: 'x' },
      status: 'failed', error: { message: 'permission denied' }, durationMs: 9,
    }, true)!
    expect(failed.status).toBe('failed')
    expect(failed.detail).toMatchObject({
      name: 'github.create_issue', input: { server: 'github', tool: 'create_issue', arguments: { title: 'x' } },
      output: 'permission denied', error: 'permission denied',
      rawOutput: { error: { message: 'permission denied' }, durationMs: 9, status: 'failed' },
    })

    const loopback = describeCodexTool({ type: 'mcpToolCall', id: 'test-mcp', server: 'dsh', tool: 'memory', status: 'completed' }, true)!
    expect(loopback).toMatchObject({ title: 'dsh.memory', status: 'completed', detail: { name: 'dsh.memory' } })
  })

  it('maps webSearch, imageView and dynamicToolCall while skipping non-tool and collaboration items', () => {
    const pending = new Map<string, HarnessEngineToolDetail>()
    const web = trackCodexTool(pending, {
      type: 'webSearch', id: 'web-1', query: 'dsh harness', action: { type: 'search', query: 'dsh harness' },
    }, false)!
    expect(web.description).toMatchObject({
      title: '搜索网页', toolKind: 'search', status: 'in_progress',
      detail: { name: 'webSearch', input: { query: 'dsh harness', action: { type: 'search', query: 'dsh harness' } }, description: 'dsh harness' },
    })
    expect(pending.has('web-1')).toBe(true)
    const webDone = trackCodexTool(pending, { type: 'webSearch', id: 'web-1', query: 'dsh harness' }, true)!
    expect(webDone.description).toMatchObject({
      title: '搜索网页', toolKind: 'search', status: 'completed', detail: { name: 'webSearch', input: { query: 'dsh harness' } },
    })
    expect(pending.size).toBe(0)
    const open = describeCodexTool({ type: 'webSearch', id: 'web-2', action: { type: 'openPage', url: 'https://example.org' } }, true)!
    expect(open.detail).toMatchObject({
      name: 'webSearch', input: { action: { type: 'openPage', url: 'https://example.org' }, url: 'https://example.org' }, description: 'https://example.org',
    })

    const image = describeCodexTool({ type: 'imageView', id: 'img-1', path: 'C:/tmp/shot.png' }, true)!
    expect(image).toMatchObject({
      title: '查看图片', toolKind: 'read', status: 'completed',
      detail: { name: 'imageView', input: { path: 'C:/tmp/shot.png' }, locations: [{ path: 'C:/tmp/shot.png' }] },
    })

    const dynamic = describeCodexTool({
      type: 'dynamicToolCall', id: 'dyn-1', tool: 'lookup', arguments: { id: 1 }, status: 'completed', success: true,
      contentItems: [{ type: 'inputText', text: 'dynamic result' }], durationMs: 5,
    }, true)!
    expect(dynamic).toMatchObject({
      title: 'lookup', toolKind: 'tool', status: 'completed',
      detail: {
        name: 'lookup', input: { tool: 'lookup', arguments: { id: 1 } }, output: 'dynamic result',
        rawOutput: { contentItems: [{ type: 'inputText', text: 'dynamic result' }], success: true, durationMs: 5, status: 'completed' },
      },
    })
    const dynamicFailed = describeCodexTool({
      type: 'dynamicToolCall', id: 'dyn-2', tool: 'lookup', status: 'completed', success: false,
      contentItems: [{ type: 'inputText', text: 'nope' }],
    }, true)!
    expect(dynamicFailed.status).toBe('failed')
    expect(dynamicFailed.detail.error).toBe('nope')

    for (const type of ['agentMessage', 'reasoning', 'userMessage', 'collabAgentToolCall', 'subAgentActivity', 'plan']) {
      expect(describeCodexTool({ type, id: 'skip', prompt: 'PRIVATE', text: 'PRIVATE' }, true)).toBeUndefined()
      expect(trackCodexTool(pending, { type, id: 'skip', prompt: 'PRIVATE' }, false)).toBeUndefined()
    }
    expect(pending.size).toBe(0)
    const anonymous = trackCodexTool(pending, { type: 'commandExecution', command: 'pwd' }, false)!
    expect(typeof anonymous.callId).toBe('string')
    expect(anonymous.callId.length).toBeGreaterThan(0)
    expect(pending.size).toBe(0)
  })

  it('redacts binary payloads from MCP output and rawOutput while keeping text, metadata and ordinary links', () => {
    const rawImage = 'iVBORw0KGgoRAWIMAGEMARKER' + 'A'.repeat(4096)
    const rawAudio = 'UklGRrawAUDIOMARKER' + 'B'.repeat(2048)
    const rawBlob = 'R0lGODlhRAWBLOBMARKER' + 'C'.repeat(3072)
    const embeddedPayload = 'EMBEDDEDMARKER' + 'D'.repeat(1536)
    const inlineAudio = 'data:audio/mpeg;base64,' + 'E'.repeat(1024) + 'INLINEAUDIOMARKER'
    const result = {
      content: [
        { type: 'text', text: 'caption https://example.org/docs?x=1' },
        { type: 'image', mimeType: 'image/png', data: rawImage },
        { type: 'audio', mimeType: 'audio/wav', data: rawAudio },
        { type: 'resource', resource: { uri: 'file:///tmp/logo.png', mimeType: 'image/png', blob: rawBlob } },
        { type: 'text', text: `before data:image/png;base64,${embeddedPayload} after` },
      ],
      structuredContent: { note: 'keep https://example.org/file', inline: inlineAudio },
    }
    const described = describeCodexTool({
      type: 'mcpToolCall', id: 'mcp-binary', server: 'docs', tool: 'fetch', status: 'completed',
      arguments: { url: 'https://example.org/file', inline: `data:application/octet-stream;base64,${rawBlob}` },
      result,
    }, true)!
    const output = String(described.detail.output)
    const rawJson = JSON.stringify(described.detail.rawOutput)
    const detailJson = JSON.stringify(described.detail)
    for (const secret of ['RAWIMAGEMARKER', 'rawAUDIOMARKER', 'RAWBLOBMARKER', 'AUDIOMARKER', 'EMBEDDEDMARKER', 'data:image/png;base64', 'data:audio/mpeg;base64', 'data:application/octet-stream;base64', rawImage, rawBlob]) {
      expect(output).not.toContain(secret)
      expect(rawJson).not.toContain(secret)
      expect(detailJson).not.toContain(secret)
    }
    const rawResult = (described.detail.rawOutput as { result: { content: Array<Record<string, unknown>>, structuredContent: Record<string, unknown> } }).result
    expect(rawResult.content[0]).toEqual({ type: 'text', text: 'caption https://example.org/docs?x=1' })
    expect(rawResult.content[1]).toEqual({ type: 'image', mimeType: 'image/png', data: `[内嵌二进制数据已省略 ${rawImage.length} 字符]` })
    expect(rawResult.content[2]).toEqual({ type: 'audio', mimeType: 'audio/wav', data: `[内嵌二进制数据已省略 ${rawAudio.length} 字符]` })
    expect(rawResult.content[3]).toEqual({
      type: 'resource', resource: { uri: 'file:///tmp/logo.png', mimeType: 'image/png', blob: `[内嵌二进制数据已省略 ${rawBlob.length} 字符]` },
    })
    const embeddedText = 'data:image/png;base64,' + embeddedPayload
    expect(rawResult.content[4]).toEqual({ type: 'text', text: `before [内嵌二进制数据已省略 ${embeddedText.length} 字符] after` })
    expect(rawResult.structuredContent).toEqual({
      note: 'keep https://example.org/file', inline: `[内嵌二进制数据已省略 ${inlineAudio.length} 字符]`,
    })
    expect(output).toContain('caption https://example.org/docs?x=1')
    expect(output).toContain('https://example.org/file')
    expect(output).toContain('"mimeType": "image/png"')
    expect(output).toContain('file:///tmp/logo.png')
    expect(output).not.toContain('RAWIMAGEMARKER')
    expect(output).not.toContain('data:image/')
    const input = described.detail.input as { arguments: { url: string, inline: string } }
    expect(input.arguments.url).toBe('https://example.org/file')
    expect(input.arguments.inline).toBe(`[内嵌二进制数据已省略 ${('data:application/octet-stream;base64,' + rawBlob).length} 字符]`)
  })

  it('redacts dynamic tool image and audio data URLs in output and rawOutput while keeping text and https URLs', () => {
    const imageUrl = 'data:image/png;base64,' + 'DYNAMICIMAGEMARKER' + 'F'.repeat(2048)
    const audioUrl = 'data:audio/wav;base64,' + 'DYNAMICAUDIOMARKER' + 'G'.repeat(1536)
    const httpsImage = 'https://example.org/pic.png'
    const rawArgument = 'ARGUMENTMARKER' + 'H'.repeat(1024)
    const dynamic = describeCodexTool({
      type: 'dynamicToolCall', id: 'dyn-binary', tool: 'inspect', arguments: { id: 1, image: `data:image/png;base64,${rawArgument}`, url: httpsImage },
      status: 'completed', success: true, durationMs: 5, contentItems: [
        { type: 'inputText', text: 'summary of result https://example.org/a' },
        { type: 'inputImage', imageUrl },
        { type: 'inputImage', imageUrl: httpsImage },
        { type: 'inputAudio', audioUrl },
      ],
    }, true)!
    expect(dynamic.detail.output).toBe('summary of result https://example.org/a\n[image]\n[image]\n[audio]')
    const rawOutput = dynamic.detail.rawOutput as { contentItems: Array<Record<string, unknown>>, success: boolean }
    expect(rawOutput.success).toBe(true)
    expect(rawOutput.contentItems[0]).toEqual({ type: 'inputText', text: 'summary of result https://example.org/a' })
    expect(rawOutput.contentItems[1]).toEqual({ type: 'inputImage', imageUrl: `[内嵌二进制数据已省略 ${imageUrl.length} 字符]` })
    expect(rawOutput.contentItems[2]).toEqual({ type: 'inputImage', imageUrl: httpsImage })
    expect(rawOutput.contentItems[3]).toEqual({ type: 'inputAudio', audioUrl: `[内嵌二进制数据已省略 ${audioUrl.length} 字符]` })
    const rawJson = JSON.stringify(rawOutput)
    const detailJson = JSON.stringify(dynamic.detail)
    for (const secret of ['DYNAMICIMAGEMARKER', 'DYNAMICAUDIOMARKER', 'ARGUMENTMARKER', 'data:image/png;base64', 'data:audio/wav;base64']) {
      expect(rawJson).not.toContain(secret)
      expect(String(dynamic.detail.output)).not.toContain(secret)
      expect(detailJson).not.toContain(secret)
    }
    expect(rawJson).toContain(httpsImage)
    expect(rawJson).toContain('https://example.org/a')
    expect((dynamic.detail.input as { arguments: { url: string, image: string } }).arguments.url).toBe(httpsImage)
    expect((dynamic.detail.input as { arguments: { image: string } }).arguments.image).toMatch(/^\[内嵌二进制数据已省略 \d+ 字符\]$/u)
  })

  it('guards MCP sanitization against cycles and excessive nesting', () => {
    const cyclic: Record<string, unknown> = { content: [{ type: 'text', text: 'loop survives' }] }
    cyclic.self = cyclic
    const withCycle = describeCodexTool({ type: 'mcpToolCall', id: 'mcp-cycle', server: 's', tool: 't', status: 'completed', result: cyclic }, true)!
    expect(JSON.stringify(withCycle.detail.rawOutput)).toContain('循环引用已省略')
    expect(JSON.stringify(withCycle.detail)).toContain('loop survives')
    const deep: Record<string, unknown> = { content: [] }
    let cursor = deep
    for (let index = 0; index < 30; index += 1) {
      const next: Record<string, unknown> = { content: [] }
      cursor.child = next
      cursor = next
    }
    const deepResult = describeCodexTool({ type: 'mcpToolCall', id: 'mcp-deep', server: 's', tool: 't', status: 'completed', result: deep }, true)!
    expect(JSON.stringify(deepResult.detail.rawOutput)).toContain('嵌套过深已省略')
  })
})
