#!/usr/bin/env node
/** Exercise the desktop model picker and plugin bundles in a local Cordis client. */
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { createRequire } from 'node:module'
import { join, resolve } from 'node:path'
import { parseArgs } from 'node:util'
import { compileFunction } from 'node:vm'
import { REPO } from './workspace.mjs'

const { values: { app, profile } } = parseArgs({ options: {
  app: { type: 'string' }, profile: { type: 'string' },
} })
if (!app) throw new Error('请用 --app 指定桌面版 DSH 的应用目录。')
const require = createRequire(join(REPO, 'harness/package.json'))
const { Context } = require('@deepseek-ai/cordis')
const { createSnapshotStore } = require('@deepseek-ai/dsh-client-store')
const document = Object.assign(new EventTarget(), { hidden: false })
function load(file) {
  let exports
  const window = { addEventListener: () => {}, removeEventListener: () => {}, __ModuleLoader__: { load: entry => {
    exports = entry.factory(id => id === '@deepseek-ai/dsh-client-ui-primitives/client' ? {} : require(id))
  } } }
  compileFunction(readFileSync(file, 'utf8'), ['window', 'document'], { filename: file })(window, document)
  return exports
}
const picker = load(resolve(app, 'node_modules/@deepseek-ai/dsh-client-ui-model-selection/lib/client.js'))
const harness = load(profile ? resolve(profile, 'node_modules/dsh-harness/lib/client.js') : join(REPO, 'harness/lib/client.js'))
const ctx = new Context()
const route = { provider: 'pi', model: 'one', reasoningEffort: 'high' }
const groups = [
  { id: 'native', name: 'Native', models: [{ id: 'three', name: 'Three' }] },
  { id: 'pi', name: 'Pi', models: [
    { id: 'one', name: 'One', reasoning: { efforts: [{ id: 'high', name: '高' }, { id: 'low', name: '低' }] } },
    { id: 'two', name: 'Two' },
  ] },
]
const roster = { engines: [
  { id: 'deepseek-harness', name: 'DSH', provider: 'native', model: 'three' },
  { id: 'pi', name: 'Pi', provider: 'pi', model: 'one' },
] }
const faces = {
  modelSelection: createSnapshotStore({ next: route, lastUsed: null }),
  modelSelectionLock: createSnapshotStore(null),
  harnessEngines: createSnapshotStore(roster),
  contextPressure: createSnapshotStore({ contextWindow: 32000, pressureTokens: 700 }),
}
const faceOf = key => faces[key]
const session = { ...createSnapshotStore({ running: false, blank: true }), projections: { faceOf } }
const binding = { sessionId: 'test', ctx, session }
const selected = []
const teamCalls = []
const teamDefaultCalls = []
const teamFormRequests = []
let teamEnabledResponse = { ok: true }
let teamDefaultResult = true
let teamFormsAvailable = true
const remote = {
  $on: () => () => {},
  models: { catalog: async () => ({ ok: true, value: { groups, failures: [] } }) },
  session: { selectModel: async payload => { selected.push(payload); return { ok: true } } },
  agentTeams: { setEnabled: async (sessionId, enabled) => { teamCalls.push([sessionId, enabled]); return teamEnabledResponse } },
  subagents: {},
}
const commands = new Map()
const slots = new Map()
const activities = new Map()
let polls = 0
let processState = { engine: 'Pi', contextUsed: 101, contextWindow: 32000, children: 1, busy: true }
const services = {
  remote, 'remote:session': remote.session, 'remote:models': remote.models, 'remote:subagents': remote.subagents,
  'remote:agentTeams': remote.agentTeams,
  configForms: {
    get: entryId => {
      teamFormRequests.push(entryId)
      if (!teamFormsAvailable || entryId !== 'agent-team') return undefined
      return {
        set: async (field, value) => {
          teamDefaultCalls.push([field, value])
          if (teamDefaultResult instanceof Error) throw teamDefaultResult
          return teamDefaultResult
        },
      }
    },
  },
  sessions: { scope: () => ctx, binding: () => binding, subagentAddress: () => undefined },
  connection: { rpc: { async call(_channel, action) {
    if (action === 'roster') return { ok: true, value: roster }
    assert.equal(action, 'processes')
    polls++
    return { ok: true, value: processState }
  } } },
  slots: { inject: (_name, setup) => setup(), register: spec => { slots.set(spec.name, spec) } },
  locale: { register: () => () => {}, bind: () => key => key },
  commandUi: { register: spec => { commands.set(spec.name, spec); return () => commands.delete(spec.name) } },
  layout: { selectPanel: () => {} },
  uiResponsive: {},
  uiSession: { provide: descriptor => { descriptor.resolve(binding); descriptor.resolve(binding) } },
  sessionPanelActivities: { register: item => { activities.set(item.id, item); return () => activities.delete(item.id) } },
}
try {
  for (const [id, value] of Object.entries(services)) ctx.provide(id, value)
  await ctx.plugin(picker)
  const plugin = ctx.plugin(harness)
  await plugin
  const teamSlot = slots.get('conversation.input.model.options')
  assert.ok(teamSlot, '协作模式行没有注册到模型/引擎选择列表')
  assert.equal(slots.has('conversation.composer.dock'), false, '协作模式不应再放到底部状态栏')
  const teamFace = teamSlot.inject('test')
  assert.equal(await teamFace.setTeamMode(true), null)
  assert.deepEqual(teamCalls, [['test', true]])
  assert.deepEqual(teamFormRequests, ['agent-team'])
  assert.deepEqual(teamDefaultCalls, [['defaultEnabled', true]])
  assert.equal(await teamFace.setTeamMode(false), null)
  assert.deepEqual(teamCalls, [['test', true], ['test', false]])
  assert.deepEqual(teamDefaultCalls, [['defaultEnabled', true], ['defaultEnabled', false]])
  teamFormsAvailable = false
  assert.equal(await teamFace.setTeamMode(true), null)
  assert.deepEqual(teamCalls.at(-1), ['test', true])
  assert.deepEqual(teamDefaultCalls, [['defaultEnabled', true], ['defaultEnabled', false]])
  teamFormsAvailable = true
  teamDefaultResult = false
  assert.equal(await teamFace.setTeamMode(true), 'team.defaultFailed')
  assert.deepEqual(teamCalls.at(-1), ['test', true])
  assert.deepEqual(teamDefaultCalls.at(-1), ['defaultEnabled', true])
  teamDefaultResult = new Error('settings unavailable')
  assert.equal(await teamFace.setTeamMode(false), 'team.defaultFailed')
  assert.deepEqual(teamCalls.at(-1), ['test', false])
  assert.deepEqual(teamDefaultCalls.at(-1), ['defaultEnabled', false])
  teamDefaultResult = true
  teamEnabledResponse = { ok: false, error: { message: 'locked' } }
  const defaultWritesBeforeRefusal = teamDefaultCalls.length
  const formRequestsBeforeRefusal = teamFormRequests.length
  assert.equal(await teamFace.setTeamMode(true), 'locked')
  assert.deepEqual(teamCalls.at(-1), ['test', true])
  assert.equal(teamDefaultCalls.length, defaultWritesBeforeRefusal)
  assert.equal(teamFormRequests.length, formRequestsBeforeRefusal)
  teamEnabledResponse = { ok: true }
  assert.ok(slots.has('harness.panel'), '引擎控制台槽没有注册')
  assert.ok(slots.has('conversation.input.model.options'), '引擎菜单行没有注册')
  const toolview = slots.get('tool.call.toolview')
  assert.ok(toolview, '外部工具卡片没有注册到原生 toolview 槽')
  assert.equal(toolview.key, 'harness_external')
  assert.equal(toolview.locale, 'harness')
  assert.ok(slots.has('conversation.session.panel.activity.item.details'), '会话面板活动悬停详情槽没有注册')
  assert.ok(slots.has('conversation.session.panel.activity.item.content'), '会话面板活动展开内容槽没有注册')
  const command = commands.get('model').ui
  const menu = slots.get('conversation.input.model').inject(binding.sessionId)
  const ids = async () => (await command.options(binding)).map(item => item.id)
  assert.deepEqual(await ids(), ['pi/one', 'pi/two'])
  const menuState = menu.directory.getSnapshot()
  assert.equal(menuState, menu.directory.getSnapshot())
  assert.deepEqual(menuState.groups.map(group => group.id), ['pi'])
  await command.onSelect({ id: 'pi/two' }, binding)
  assert.equal(selected.length, 1)
  faces.modelSelectionLock.set({ selection: route })
  assert.deepEqual(await ids(), ['pi/one', 'pi/two'])
  const locked = menu.directory.getSnapshot()
  assert.equal(locked.groups[0].models.length, 2)
  assert.equal(locked.current?.model, 'one')
  assert.equal(locked.retainedEffort, '高')
  await assert.rejects(command.onSelect({ id: 'pi/two' }, binding))
  const refused = await menu.select({ ...route, reasoningEffort: 'low' })
  assert.equal(refused.ok, false)
  assert.equal(selected.length, 1)
  console.log('✓ Desktop picker, /model and reasoning effort reject switches while locked without pruning the catalog')
  const meter = session.projections.faceOf('contextPressure')
  assert.notEqual(meter, faces.contextPressure)
  const activity = activities.get('harness-process').observe(binding.sessionId)
  const offMeter = meter.subscribe(() => {})
  const offActivity = activity.subscribe(() => {})
  await new Promise(resolve => setImmediate(resolve))
  assert.equal(polls, 1)
  assert.equal(meter.getSnapshot().projectedTokens, 101)
  const processItem = activity.getSnapshot()[0]
  assert.equal(processItem.status, 'running')
  assert.deepEqual(processItem.action, { kind: 'expand' })
  assert.equal(typeof processItem.time, 'number')
  assert.equal(typeof processItem.onStop, 'function')
  assert.ok((processItem.details?.description ?? []).length > 0)
  processState = null
  document.dispatchEvent(new Event('visibilitychange'))
  await new Promise(resolve => setImmediate(resolve))
  assert.equal(meter.getSnapshot(), faces.contextPressure.getSnapshot())
  assert.equal(activity.getSnapshot().length, 0)
  offActivity()
  offMeter()
  document.dispatchEvent(new Event('visibilitychange'))
  assert.equal(polls, 2)
  await plugin.dispose()
  assert.equal(session.projections.faceOf, faceOf)
  assert.equal(activities.size, 0)
  assert.equal((await ids()).length, 3)
  console.log('✓ Native context and activities share polling, release and restore on unload')
} finally {
  await ctx.fiber.dispose()
}
