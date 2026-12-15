import { useEffect, useRef, useState, type FormEvent } from 'react'
import type { EngineActions, EngineView, RunSnapshot, SwitchProvider } from '../preferences.ts'
import css from './Operations.module.css'

interface Props {
  request: EngineActions['request']
  sessionId: string | undefined
  current: EngineView | undefined
  engines: readonly EngineView[]
  providers: readonly SwitchProvider[]
  snapshot?: RunSnapshot | undefined
  editing?: boolean | undefined
  refresh(): void
}
const errors: Record<string, string> = {
  invalid: '请检查选中的模型或输入内容。',
  'no-process': '目标进程已结束，请刷新后重试。',
  'invalid-engine': '请检查引擎标识是否重复，并确认 ACP 插件已加载。',
  'unsupported-provider': '仅支持名称唯一、已配置 API 密钥和有效服务地址的供应商。',
  'subagents-unavailable': '本机未启用 DSH 子代理。',
  'fork-selection': '已创建会话，但选择模型失败，请在新会话中重新选择。',
  readonly: '当前配置只读。', conflict: '配置已变化，请刷新再试。',
  unsupported: '该引擎在当前状态下不支持此操作。',
  unavailable: '宿主服务暂不可用，请稍后重试。',
  forbidden: '当前权限不允许这项操作。',
}
const states: Record<string, string> = {
  completed: '完成', cancelled: '已取消', failed: '失败', error: '失败', 'max-tokens': '达到上限',
}
type Result = { provider: string; model: string; status: string; task?: string; text: string }

export function Operations(props: Props) {
  if (!props.request || !props.current) return null
  return <Controls key={JSON.stringify([props.sessionId, props.current.id])} {...props} request={props.request} current={props.current} />
}

/** 受控工具区：快照与检测由控制台统一获取，这里只提交显式目标的操作。 */
function Controls({ request, sessionId, current, engines, providers, snapshot, refresh, editing }: Props & {
  request: NonNullable<EngineActions['request']>
  current: EngineView
}) {
  const [results, setResults] = useState<Result[]>([])
  const [pending, setPending] = useState('')
  const active = useRef<AbortController | null>(null)
  const alive = useRef(true)
  const [feedback, setFeedback] = useState('')
  const [error, setError] = useState('')
  const [target, setTarget] = useState('')
  const [probeTarget, setProbeTarget] = useState('')
  const [selection, setSelection] = useState<string[]>([])
  const [roles, setRoles] = useState<Record<string, string>>({})
  const [mode, setMode] = useState('compare')
  const [prompt, setPrompt] = useState('')
  const [steer, setSteer] = useState('')
  const id = current.id
  const options = engines.flatMap(engine => {
    const merged = new Map([...engine.models, ...engine.preferences.models].map(row => [JSON.stringify([row.provider, row.id]), row]))
    return [...merged].map(([key, row]) => ({
      key, label: engine.name + ' · ' + row.name + ' (' + row.provider + ')',
      route: { provider: row.provider, model: row.id },
    }))
  })
  const route = options.find(option => option.key === target)?.route
  const probeRoute = options.find(option => option.key === probeTarget)?.route
  useEffect(() => {
    alive.current = true
    return () => {
      alive.current = false
      active.current?.abort()
    }
  }, [])
  const act = async (method: string, data?: unknown, success = '') => {
    if (pending || active.current) return
    const controller = new AbortController()
    const cancellable = ['probe', 'collaborate'].includes(method)
    if (cancellable) active.current = controller
    setError('')
    setPending(method)
    setFeedback('')
    if (method === 'collaborate') setResults([])
    try {
      const result = cancellable ? await request(method, data, controller.signal) : await request(method, data)
      controller.signal.throwIfAborted()
      if (!alive.current) return
      if (method === 'collaborate') setResults(result as Result[])
      if (method === 'steer') setSteer('')
      if (['provider', 'fallback', 'add-engine', 'remove-engine'].includes(method)) refresh()
      setFeedback(method === 'probe' ? String(result) : success)
    } catch (reason) {
      if (!alive.current) return
      if (controller.signal.aborted) {
        setFeedback('已取消。')
        return
      }
      const code = reason instanceof Error ? reason.message : ''
      setError(errors[code] ?? (method === 'fork'
        ? '无法创建分支。请先完成一轮对话，再检查目标模型。' : '操作失败，请检查引擎连接和权限。'))
    } finally {
      if (alive.current) {
        active.current = null
        setPending('')
      }
    }
  }
  const add = (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault()
    const fields = new FormData(event.currentTarget)
    const get = (key: string) => String(fields.get(key) ?? '').trim()
    void act('add-engine', { id: 'acp-' + get('id'), name: get('name'), command: get('command'), model: get('model'),
      args: get('args').split(/\r?\n/u).map(item => item.trim()).filter(Boolean) }, '引擎已添加。')
  }
  const live = snapshot?.current
  const busy = !!pending
  const savingDisabled = busy || editing
  const fallback = snapshot?.fallback
  return <section className={css.root} aria-label="引擎运维工具">
    {['probe', 'collaborate'].includes(pending) && <div className={css.line}>
      <button type="button" onClick={() => active.current?.abort()}>
        {pending === 'collaborate' ? '取消协作' : '取消实测'}
      </button>
    </div>}
    {live?.capabilities?.includes('compact') && <div className={css.line}>
      <button type="button" disabled={busy || live.busy || !sessionId}
        onClick={() => { void act('compact', { sessionId }, '已请求压缩目标会话的上下文。') }}>压缩目标会话上下文</button>
    </div>}
    {sessionId && live?.modes?.length && live.capabilities?.includes('setMode') ? <label>目标会话模式
      <select value={live.mode ?? ''} disabled={busy || live.busy}
        onChange={e => { void act('mode', { sessionId, value: e.target.value }) }}>
        <option value="" disabled>切换模式</option>{live.modes.map(m => <option key={m}>{m}</option>)}
      </select>
    </label> : null}
    {sessionId && live?.busy && live.capabilities?.includes('steer') && <div className={css.line}>
      <input placeholder="补充目标会话的当前指令" aria-label="补充当前指令" value={steer} onChange={e => setSteer(e.target.value)} />
      <button type="button" disabled={busy || !steer.trim()} onClick={() => { void act('steer', { sessionId, value: steer }, '已追加到目标会话。') }}>追加</button>
    </div>}
    {!sessionId && <p className={css.note}>先在控制台选择目标会话，会话级操作才会启用。</p>}
    {error && <p role="alert">{error}</p>}
    {feedback && <p role="status">{feedback}</p>}
    {snapshot?.recovery && <button type="button" disabled={busy} onClick={() => { void act('open', snapshot.recovery) }}>
      打开已准备的备用会话 · {snapshot.recovery.model}
    </button>}
    {providers.length > 0 && ['codex', 'claude-code'].includes(id) && <label>{current.name} 新进程使用的供应商
      <select disabled={savingDisabled} value={snapshot?.selected ?? ''} onChange={e => {
        void act('provider', { id, value: e.target.value || null }, '设置已保存，新进程生效。')
      }}>
        <option value="">跟随 CC Switch</option>
        {providers.map((p, i) => <option key={i} value={p.name}>{p.name}</option>)}
      </select>
    </label>}
    <details><summary>带历史切换模型与故障恢复</summary>
      <p>新会话保留最近的文字记录。故障恢复时请确认操作进度，再发续接指令。目标和默认值属于所选引擎。</p>
      <select aria-label="目标模型" value={target} onChange={e => setTarget(e.target.value)}>
        <option value="">请选择模型</option>
        {options.map(o => <option key={o.key} value={o.key}>{o.label}</option>)}
      </select>
      <div className={css.line}>
        <button type="button" disabled={busy || !sessionId || !route} onClick={() => { void act('fork', { sessionId, ...route }) }}>带历史新建会话</button>
        <button type="button" disabled={savingDisabled || !route} onClick={() => { void act('fallback', { id, value: route }, '备用模型已保存。') }}>设为备用</button>
      </div>
      {fallback && <label className={css.line}>
        <input type="checkbox" checked={!!fallback.automatic} disabled={savingDisabled} onChange={e => {
          void act('fallback', { id, value: { ...fallback, automatic: e.target.checked } }, '故障恢复设置已保存。')
        }} />
        出错时自动新建备用会话，等我发送后再继续
      </label>}
      {fallback && <div className={css.line}><button type="button" disabled={busy || !sessionId}
        onClick={() => { void act('fork', { sessionId, ...fallback }) }}>用 {fallback.model} 续聊</button>
        <button type="button" disabled={savingDisabled} onClick={() => { void act('fallback', { id, value: null }) }}>清除备用</button></div>}
    </details>
    <details><summary>实测模型</summary>
      <p>只发送固定短句，要求回复 OK。会使用供应商额度，不附带目标会话的对话内容。</p>
      <label>实测模型
        <select value={probeTarget} disabled={busy} onChange={e => setProbeTarget(e.target.value)}>
          <option value="">请选择模型</option>
          {options.map(o => <option key={o.key} value={o.key}>{o.label}</option>)}
        </select>
      </label>
      <button type="button" disabled={busy || !sessionId || !probeRoute}
        onClick={() => { void act('probe', { sessionId, ...probeRoute }) }}>{pending === 'probe' ? '等待模型回复…' : '发送测试短句'}</button>
      {!sessionId && <p className={css.note}>需要先选择目标会话。</p>}
    </details>
    <details><summary>多模型对比与协作</summary>
      <p>选择 2 到 4 个模型。按勾选顺序复核。各模型共用工作目录，并行任务请避免修改同一文件。离开运维分区会取消本次协作。</p>
      {mode === 'assign' && <p>每行一个任务，可用 [代码]、[文档]、[审查] 或 [通用] 指定类型。同类按近期耗时分配。</p>}
      <select aria-label="分工方式" disabled={busy} value={mode} onChange={e => setMode(e.target.value)}>
        <option value="compare">同题对比</option><option value="assign">自动分配，每行一个任务</option><option value="relay">依次复核</option>
      </select>
      <div className={css.scroll}>{options.map(o => <div key={o.key} className={css.line}>
        <label><input type="checkbox" disabled={busy || (selection.length >= 4 && !selection.includes(o.key))}
          checked={selection.includes(o.key)} onChange={e => setSelection(e.target.checked ? [...selection, o.key] : selection.filter(k => k !== o.key))} />{o.label}</label>
        {mode === 'assign' && selection.includes(o.key) && <select aria-label={o.label + ' 的任务类型'} value={roles[o.key] ?? ''}
          onChange={e => setRoles({ ...roles, [o.key]: e.target.value })} disabled={busy}>
          <option value="">不限</option><option value="code">代码</option><option value="review">审查</option>
          <option value="docs">文档</option><option value="general">通用</option>
        </select>}
      </div>)}</div>
      <textarea aria-label="协作任务" rows={3} value={prompt} disabled={busy} placeholder="输入任务" onChange={e => setPrompt(e.target.value)} />
      <button type="button" disabled={!sessionId || busy || selection.length < 2 || !prompt.trim()} onClick={() => {
        const routes = selection.flatMap(key => {
          const option = options.find(o => o.key === key)
          if (!option) return []
          const prefer = mode === 'assign' ? roles[key] : undefined
          return [{ ...option.route, ...prefer ? { prefer } : {} }]
        })
        void act('collaborate', { sessionId, prompt, mode, routes })
      }}>{pending === 'collaborate' ? '协作中…' : '开始'}</button>
      {!sessionId && <p className={css.note}>需要先选择目标会话。</p>}
      {results.map((row, i) => <article className={css.item} key={i}><strong>{row.model} · {states[row.status] ?? row.status}</strong>
        {mode === 'assign' && <p>{row.task}</p>}<pre>{row.text}</pre></article>)}
    </details>
    <details><summary>添加 ACP 引擎</summary>
      <form onSubmit={add} className={css.form}>
        <label>标识<input required name="id" pattern="[a-z][a-z0-9\-]{0,42}" placeholder="my-engine" /></label>
        <label>显示名<input required name="name" /></label>
        <label>启动程序<input required name="command" placeholder="可执行文件路径" /></label>
        <label>启动参数<textarea rows={2} name="args" placeholder="每行一个参数，请勿填写密钥" /></label>
        <label>模型 ID<input required name="model" /></label>
        <button type="submit" disabled={savingDisabled}>添加引擎</button>
      </form>
      {snapshot?.isCustom && <button type="button" disabled={savingDisabled} onClick={() => {
        if (window.confirm('移除 ' + current.name + ' 并停止其进程？')) void act('remove-engine', id)
      }}>移除 {current.name}</button>}
    </details>
  </section>
}
