#!/usr/bin/env node
/**
 * 最小 ACP 探针：用引擎插件实际使用的 stdio 通道跑一轮真实提问。
 * 用法: node scripts/acp-probe.mjs <command> [args...] -- <prompt>
 * 输出: 各阶段耗时、首字延迟、回复文本。
 */
import { spawn } from 'node:child_process'

const argv = process.argv.slice(2)
const split = argv.indexOf('--')
const head = split === -1 ? argv : argv.slice(0, split)
const modelFlag = head.find(argument => argument.startsWith('--model='))
const model = modelFlag === undefined ? undefined : modelFlag.slice('--model='.length)
const launch = head.filter(argument => !argument.startsWith('--model='))
const command = launch[0]
if (!command) {
  console.error('用法: node scripts/acp-probe.mjs <command> [args...] [--model=id] -- <prompt>')
  process.exit(2)
}
const args = launch.slice(1)
const prompt = split === -1 ? '只回复两个字：正常' : argv.slice(split + 1).join(' ')
const cwd = process.cwd()

const child = spawn(command, args, { cwd, stdio: ['pipe', 'pipe', 'pipe'], env: process.env })
let buffer = ''
let nextId = 1
const pending = new Map()
const started = Date.now()
let firstTextAt = null
const texts = []

function send(method, params) {
  const id = nextId++
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => { if (pending.delete(id)) reject(new Error(`${method} 超时`)) }, 120_000)
    pending.set(id, { resolve, reject, timer })
    child.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', id, method, params })}\n`)
  })
}

function failPending(error) {
  for (const entry of pending.values()) {
    clearTimeout(entry.timer)
    entry.reject(error)
  }
  pending.clear()
}
child.on('error', failPending)
child.stdin.on('error', failPending)
child.stdout.on('error', failPending)
child.once('close', (code, signal) => failPending(new Error(`ACP 进程已退出 (${signal ?? code})`)))

child.stdout.setEncoding('utf8')
child.stdout.on('data', (chunk) => {
  buffer += chunk
  let index
  while ((index = buffer.indexOf('\n')) !== -1) {
    const line = buffer.slice(0, index).trim()
    buffer = buffer.slice(index + 1)
    if (line.length === 0) continue
    let message
    try { message = JSON.parse(line) } catch { continue }
    if (message.id !== undefined && message.method !== undefined) {
      const response = message.method === 'session/request_permission'
        ? { result: { outcome: { outcome: 'cancelled' } } }
        : { error: { code: -32601, message: 'Method not supported by probe' } }
      child.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', id: message.id, ...response })}\n`)
      continue
    }
    if (message.id !== undefined && pending.has(message.id)) {
      const entry = pending.get(message.id)
      clearTimeout(entry.timer)
      pending.delete(message.id)
      if (message.error) entry.reject(new Error(JSON.stringify(message.error)))
      else entry.resolve(message.result)
      continue
    }
    if (message.method === 'session/update') {
      const update = message.params?.update
      const text = update?.content?.text ?? ''
      if (update?.sessionUpdate === 'agent_message_chunk' && text.length > 0) {
        if (firstTextAt === null) firstTextAt = Date.now()
        texts.push(text)
      }
    }
  }
})

const stderr = []
child.stderr.setEncoding('utf8')
child.stderr.on('data', (chunk) => { stderr.push(chunk) })

function stage(label) { console.log(`${label}: ${Date.now() - started}ms`) }

try {
  const init = await send('initialize', { protocolVersion: 1, clientCapabilities: {} })
  stage('initialize')
  const methods = (init?.authMethods ?? []).map(method => method.id)
  console.log('authMethods:', methods.join(',') || '(none)')
  const session = await send('session/new', { cwd, mcpServers: [] })
  stage('session/new')
  if (model !== undefined) {
    console.log('session/new 返回:', JSON.stringify(session).slice(0, 500))
    try {
      await send('session/set_config_option', { sessionId: session.sessionId, configId: 'model', value: model })
      stage(`setConfigOption model=${model}`)
    } catch (error) {
      if (child.exitCode !== null || child.signalCode !== null || !child.stdin.writable) throw error
      console.log('setConfigOption 失败:', error.message)
      await send('session/set_model', { sessionId: session.sessionId, modelId: model })
      stage(`setModel model=${model}`)
    }
  }
  const result = await send('session/prompt', { sessionId: session.sessionId, prompt: [{ type: 'text', text: prompt }] })
  stage('session/prompt')
  console.log('stopReason:', result?.stopReason)
  console.log('firstText:', firstTextAt === null ? '(无文本)' : `${firstTextAt - started}ms`)
  console.log('reply:', texts.join('').slice(0, 300))
} catch (error) {
  console.log('FAILED:', error.message)
  console.log('stderr:', stderr.join('').slice(0, 800))
  process.exitCode = 1
} finally {
  child.stdin.end()
  setTimeout(() => child.kill(), 500).unref()
}
