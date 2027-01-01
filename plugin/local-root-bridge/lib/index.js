// DSH Go 原生插件：只读面板快照，任何任务均需用户确认。
import fs from 'node:fs'
import { active, clean, decide, ensureQueue, fifoOK, inspectJob, labels, listJobs, pendingDecision, remaining, restart, result, status, submit, waitFor } from './queue.js'
import { createReviewer, currentReview, requestText, sessionHint } from './approval.js'

export const name = 'local-root-bridge'
const { version, author } = JSON.parse(fs.readFileSync(new URL('../package.json', import.meta.url), 'utf8'))
const num = { type: 'integer' }
const str = { type: 'string' }
const bool = { type: 'boolean' }
const idParam = { ...str, description: '本次提交返回的 job_id' }
const fields = { job_id: str, state: str, code: { oneOf: [num, { type: 'null' }] }, output: str, elapsed_ms: num, online: bool, done: bool, truncated: bool, error: str }
const summary = v => `${labels[v.state] || v.state}${v.code === null ? '' : ` · 退出码 ${v.code}`}${v.truncated ? ' · 已截断' : ''}`
const failure = (state, error) => ({ job_id: '', state, code: null, done: false, truncated: false, output: '', error })

function tool (name, description, properties, required, run) {
  return {
    name, description, timeoutMs: 810000,
    parameters: { type: 'object', additionalProperties: false, properties, required },
    presentCall: () => ({ card: 'generic', kind: 'execute', title: `Root 桥 · ${name}` }),
    output: {
      schema: { type: 'object', additionalProperties: false, properties: fields, required: Object.keys(fields).filter(k => k !== 'error') },
      render: (_, v) => [{ type: 'text', text: [summary(v), v.error, v.job_id, v.output].filter(Boolean).join('\n') }],
      presentationMeta: (_, v) => {
        const tone = v.error || (v.code !== null && v.code !== 0) ? 'bad' : v.done ? 'good' : 'info'
        return { 'dsh-go/view': { type: 'stack', title: 'Root 桥', children: [
          { type: 'metric', label: '状态', value: summary(v), tone },
          { type: 'callout', tone, text: (v.error || v.output || v.job_id || '无输出').slice(0, 280) },
          { type: 'metric', label: '等待', value: `${v.elapsed_ms} ms` },
        ] } }
      },
    },
    async execute (args, exec) {
      const start = Date.now()
      let res
      try {
        res = exec?.signal?.aborted ? failure('aborted', '操作已中止') : await run(args, exec?.signal, exec)
      } catch (e) { res = failure('error', e.message) }
      if (!res.error && !active.includes(res.state) && res.state !== 'done') res.error = labels[res.state]
      return { ...res, elapsed_ms: Math.max(0, Date.now() - start), online: status().online }
    },
  }
}
function tools (settings, reviewer) {
  return [
    tool('root_run', '提交本机任务。默认逐条确认，最多 120 秒；仅指定只读查询可复用用户对同一命令的会话选择。中断、拒绝、取消待确认或结果未知时勿重试。后台提交返回 job_id。', {
      command: { ...str, description: '供用户核对的完整命令，最多 8192 字节。' },
      description: { ...str, description: '用一句短语说明操作对象、目的和必要影响，如“检查当前执行身份”。不要加入截图提示、按钮说明或催促授权。' },
      timeout_ms: { ...num, description: '执行限时，1000–600000 毫秒，向上取整到秒，默认 15000。' },
      run_in_background: bool,
    }, ['command', 'description'], async (a, signal, exec) => {
      if (!a?.description?.trim()) throw Error('请提供执行目的')
      const ms = a.timeout_ms ?? 15000
      const id = submit(a.command, ms, a.description)
      try { reviewer.watch(id, exec, a.command) } catch { /* optional service unavailable */ }
      if (a.run_in_background === true) return result(id, settings.limit)
      try { return await waitFor(id, ms + 185000, signal, true, settings.limit) }
      finally { reviewer.stop(id) }
    }),
    tool('root_run_poll', '查询任务状态和最终结果，不重复提交。', { job_id: idParam, timeout_ms: num }, ['job_id'], (a, signal) => {
      const ms = a.timeout_ms ?? 15000
      if (!Number.isInteger(ms) || ms < 0 || ms > 600000) throw Error('轮询时间无效')
      return waitFor(a.job_id, ms, signal, false, settings.limit)
    }),
    tool('root_run_cancel', '请求取消任务。只有状态 cancelled 表示已确认取消；已产生的操作不会自动撤销。', { job_id: idParam }, ['job_id'], async (a, signal) => {
      const sent = decide(a.job_id, 'cancel')
      if (sent) reviewer.stop(a.job_id)
      const r = await waitFor(a.job_id, sent ? 3500 : 0, signal, false, settings.limit)
      if (sent && active.includes(r.state)) r.state = 'cancel_pending'
      return r
    }),
    tool('root_tail', '查询任务状态和已发布输出的末尾，输出在任务结束后发布。', { job_id: idParam, lines: num }, ['job_id'], a => {
      const lines = a.lines ?? 40
      if (!Number.isInteger(lines) || lines < 1 || lines > 500) throw Error('行数须在 1–500 之间')
      return result(a.job_id, settings.limit, lines)
    }),
  ]
}

const binding = key => ({ $: `data.${key}` })
const metric = (label, key) => ({ type: 'metric', label, value: binding(key) })
const list = key => ({ type: 'list', items: binding(key) })
const button = (label, action) => ({ label, action })
const row = (...children) => ({ type: 'row', children })
const bar = (...items) => ({ type: 'actions', items })
const pages = { overview: '概览', tasks: '任务', log: '记录', system: '诊断', settings: '设置' }
function view (page) {
  const content = {
    overview: [row(metric('待确认', 'waiting'), metric('执行中', 'running'), metric('排队', 'queued')),
      row(metric('已执行', 'count'), metric('执行失败', 'fail')), list('sessionRules'), list('alerts'), list('tasks'),
      bar(button('初始化或检查队列', 'rebuild'))],
    tasks: [list('tasks'), { type: 'text', text: binding('detail') }, list('operations'), bar(button('刷新', 'refresh'), button('收起', 'close'))],
    log: [bar(button('全部', 'all'), button('异常', 'failed'), button('上一页', 'prev'), button('下一页', 'next')),
      { type: 'text', text: binding('pagination') }, list('history'), bar(button('复制本页摘要', 'copy'))],
    system: [{ type: 'keyValue', items: binding('info') }, list('checks'), bar(button('刷新', 'refresh'), button('检查并补齐队列', 'rebuild')),
      { type: 'confirm', id: 'restart', confirmLabel: '空闲重启', cancelLabel: '取消' }],
    settings: [{ type: 'keyValue', items: binding('settings') }, bar(button('切换预览限制', 'limit'), button('切换刷新间隔', 'interval'), button('切换保留期', 'retention')),
      { type: 'callout', text: '设置在本次引擎运行期间生效。清理只删除超过保留期的已结束任务，不清除守护审计。', tone: 'info' },
      { type: 'confirm', id: 'clean', confirmLabel: '清理过期记录', cancelLabel: '取消' }],
  }
  const nav = Object.entries(pages).filter(([key]) => key !== page).map(([key, label]) => button(label, key))
  return { type: 'stack', title: `Root 桥 · ${pages[page]}`, children: [
    { type: 'callout', text: binding('note'), tone: binding('tone') }, bar(...nav), ...content[page],
  ] }
}
function item (j) {
  const clock = new Date(Number(j.id.split('-')[1])).toLocaleString('zh-CN', { hour12: false })
  return { title: `${summary(j)} · ${j.id.slice(-8)}`, subtitle: clock, trailing: '详情', action: { id: 'open', args: { id: j.id } } }
}
function detail (id, reviewer, scope, snapshot = null) {
  const operations = []
  if (!id) return { detail: '点任务查看详情。', operations: [{ title: '未选择任务' }] }
  const j = snapshot ?? inspectJob(id)
  const action = (title, key, tone) => operations.push({ title, tone, action: { id: key, args: { id, digest: j.digest || '', gen: j.gen, time: j.time } } })
  let text = `${summary(j)} · ${id.slice(-8)}`
  if (j.state === 'waiting_approval') {
    try {
      if (!pendingDecision(j)) return { detail: '已处理、已过期或守护离线', operations: [] }
      const content = requestText(j)
      text = snapshot ? content : `${text}\n\n${content}\n\n剩余 ${remaining(j)} 秒 · 超时不执行`
      const eligible = reviewer.sessionOption(j, scope)
      action('拒绝', 'deny', 'bad')
      action('允许本次', 'approve', 'good')
      if (eligible) {
        text += `\n${sessionHint}`
        action('会话授权', 'sessionAllow', 'warn')
        action('会话拒绝', 'sessionDeny', 'muted')
      }
    } catch (e) { text += `\n${e.message}`; action('拒绝', 'deny', 'bad') }
  } else if (active.includes(j.state)) action('请求取消', 'cancel', 'warn')
  else {
    const r = result(id, 1024, 14)
    text = `${summary(r)} · ${id.slice(-8)}\n${r.output || '无可用输出'}`
  }
  if (!operations.length) operations.push({ title: '无待处理操作' })
  return { detail: text, operations }
}
function sameReview (job, ref) {
  return !!job && job.id === ref?.id && job.digest === ref.digest && job.gen === ref.gen && job.time === ref.time
}
function reviewFeed (scope, reviewer, emit) {
  let pinned = null
  let lastMessage = ''
  const tasks = bar(button('查看全部任务', 'tasks'))
  function idle (message) {
    if (lastMessage === message) return
    lastMessage = message
    emit({seconds:0, detail:message, operations:[], content:[{type:'text',text:message}, tasks]})
  }
  return () => {
    const info = status()
    const job = currentReview(info)
    if (!job) {
      pinned = null
      return idle(info.online ? '当前没有待处理的授权请求。' : '守护未连接，正在等待恢复。')
    }
    // A subscription can predate the job and outlive several requests. Clear
    // old controls for a whole tick before displaying a different snapshot.
    if (pinned && !sameReview(job, pinned)) {
      pinned = null
      return idle('请求已变化，正在更新，请重新核对。')
    }
    pinned = job
    const card = detail(job.id, reviewer, scope, job)
    const seconds = remaining(job)
    if (!seconds || !card.operations.length) return idle('本次请求已结束或失效。')
    lastMessage = ''
    const timer = {type:'progress', label:`剩余 ${seconds} 秒`, value:seconds, max:120,
      caption:'超时不执行', tone:seconds <= 15 ? 'bad' : 'warn'}
    const actions = card.operations.map(({title, action}) => button(title, action))
    const controls = [bar(...actions.slice(0,2))]
    if (actions.length > 2) controls.push(bar(...actions.slice(2)))
    emit({seconds, ...card, content:[timer, {type:'text',text:card.detail}, ...controls, tasks]})
  }
}
function panelData (ui, settings, reviewer, scope) {
  const info = status()
  const decisions = reviewer.list(scope, info)
  const all = listJobs()
  const waiting = all.filter(j => j.state === 'waiting_approval')
  const running = all.filter(j => j.state === 'running')
  const queued = all.filter(j => j.state === 'queued')
  const pending = [...waiting, ...running, ...queued.reverse()]
  const history = all.filter(j => !active.includes(j.state) && (!ui.failed || j.state !== 'done' || j.code !== 0))
  const total = Math.max(1, Math.ceil(history.length / 15))
  ui.offset = Math.min(total - 1, Math.max(0, ui.offset))
  const records = history.slice(ui.offset * 15, ui.offset * 15 + 15)
  const alerts = []
  if (waiting.length) alerts.push({ title: '请到任务页核对命令', tone: 'warn' })
  if (queued.length > 5) alerts.push({ title: `积压 ${queued.length} 项`, tone: 'warn' })
  const unknown = all.filter(j => ['unknown','interrupted','output_error'].includes(j.state))
  if (unknown.length) alerts.push({ title: `${unknown.length} 项结果不确定，核实前请勿重试`, tone: 'bad' })
  const empty = title => [{ title, tone: 'muted' }]
  return {
    note: info.note, tone: !info.online ? 'bad' : alerts.length ? 'warn' : 'good',
    count: info.count ?? '—', fail: info.fail ?? '—', waiting: String(waiting.length), running: String(running.length), queued: String(queued.length),
    alerts: alerts.length ? alerts : empty('暂无告警'), tasks: pending.length ? pending.slice(0, 12).map(item) : empty('暂无待办'),
    sessionRules: decisions.length ? [
      ...decisions.map(({command,label}) => ({title:label,subtitle:command})),
      {title:'撤销会话选择', subtitle:'恢复逐次确认，不中断已执行的任务', tone:'warn', action:'revokeSession'},
    ] : empty(scope?.sessionId ? '当前会话 · 逐次确认' : '从聊天页进入可管理会话选择'),
    ...detail(ui.page === 'tasks' ? ui.id : null, reviewer, scope), history: records.length ? records.map(item) : empty('暂无记录'),
    pagination: `${ui.failed ? '异常' : '全部'} · ${history.length} 条 · ${ui.offset+1}/${total}`,
    info: [['插件', version], ['模块', info.version || '—'], ['握手', info.gen || '—'], ['心跳', info.age == null ? '—' : `${info.age}s`], ['作者', author]],
    checks: [{ title: fifoOK() ? '唤醒管道正常' : '唤醒管道异常', tone: fifoOK() ? 'good' : 'bad' },
      { title: info.online ? 'review1 协议就绪' : '请检查配套模块、路径和心跳', tone: info.online ? 'good' : 'warn' }],
    settings: [['预览上限', `${settings.limit / 1024} KiB`], ['刷新间隔', `${settings.interval/1000} 秒`], ['记录保留期', `${settings.retention} 小时`]],
  }
}
export function apply (ctx) {
  const reviewer = createReviewer(ctx)
  const settings = { limit: 65536, interval: 5000, retention: 24 }
  const sessions = new Map()
  const uiFor = scope => {
    const key = scope?.sessionId || 'features'
    if (!sessions.has(key)) {
      if (sessions.size >= 64) sessions.delete(sessions.keys().next().value)
      sessions.set(key, { page: 'overview', offset: 0, failed: false, id: null })
    }
    return sessions.get(key)
  }
  ctx.inject(['tools'], c => {
    if (c.tools?.register) for (const def of tools(settings, reviewer)) c.tools.register(def)
  })
  ctx.inject(['dshGo'], c => {
    const update = (fn, interval = () => settings.interval) => {
      let timer
      function tick () { fn(); timer = setTimeout(tick, interval()) }
      tick()
      return () => clearTimeout(timer)
    }
    c.dshGo.strip('root-status', (scope, emit) => update(() => {
      const info = status()
      if (!info.online) return emit({ text: 'Root 桥 · 未连接', tone: 'warn' })
      const rules = reviewer.list(scope, info)
      const grants = rules.filter(r => r.label === '会话授权').length
      const suffix = rules.length ? ` · 授${grants} 拒${rules.length-grants}` : ''
      const review = currentReview(info)
      if (review) return emit({ text: `Root 待确认 ${remaining(review)}s${suffix}`, tone: 'warn', icon: 'pending' })
      const busy = info.busy !== '-' ? inspectJob(info.busy).state : ''
      if (busy === 'waiting_approval') return emit({text:'Root 桥 · 正在确认状态',tone:'info'})
      if (!busy && rules.length) return emit({text:`Root 会话${suffix}`,tone:grants ? 'warn' : 'info'})
      emit({ text: `Root 桥 · ${labels[busy] || '在线'}`, tone: busy ? 'info' : 'good' })
    }, () => 1000))
    c.dshGo.on('root-status', s => {
      if (currentReview()) return {open:'panel:root-review'}
      if (reviewer.list(s).length) uiFor(s).page = 'overview'
      return {open:'panel:root-panel'}
    })
    const actions = {
      refresh: () => ({ refresh: true }),
      revokeSession (s) {
        const cleared = reviewer.revoke(s)
        return { toast: cleared ? '已撤销，恢复逐次确认' : '当前会话没有可撤销的选择', refresh:true }
      },
      open (s, e) {
        const id = e?.value?.id
        if (inspectJob(id).state === 'missing') return { toast: '找不到任务' }
        Object.assign(uiFor(s), { id, page: 'tasks' }); return { refresh: true }
      },
      close (s) { uiFor(s).id = null; return { refresh: true } },
      all (s) { Object.assign(uiFor(s), { failed: false, offset: 0 }); return { refresh: true } },
      failed (s) { Object.assign(uiFor(s), { failed: true, offset: 0 }); return { refresh: true } },
      prev (s) { uiFor(s).offset--; return { refresh: true } },
      next (s) { uiFor(s).offset++; return { refresh: true } },
      copy (s) { return { copy: panelData(uiFor(s), settings, reviewer, s).history.map(i => `${i.subtitle || ''} ${i.title}`).join('\n') } },
      rebuild () {
        try { ensureQueue(); return { toast: '本地队列检查通过', refresh: true } }
        catch { return { toast: '队列检查失败，未覆盖异常文件' } }
      },
      clean (_, e) {
        if (e?.value?.confirmed !== true) return {}
        try { return { toast: `已清理 ${clean(settings.retention)} 条记录`, refresh: true } }
        catch { return { toast: '部分记录未清理，请刷新检查' } }
      },
      restart (_, e) {
        if (e?.value?.confirmed !== true) return {}
        return { pending: { label: '等待新守护上线', timeoutMs: 14000 }, result: async signal => {
          try { return { toast: await restart(signal) } } catch { return { toast: '重启提交失败' } }
        } }
      },
    }
    for (const page of Object.keys(pages)) actions[page] = s => { uiFor(s).page = page; return { refresh: true } }
    for (const [key, values] of Object.entries({ limit: [16384, 32768, 65536], interval: [3000, 5000, 15000], retention: [24, 72, 168] })) {
      actions[key] = () => { settings[key] = values[(values.indexOf(settings[key])+1)%values.length]; return { refresh: true } }
    }
    function submitChoice (job, scope, op, digest) {
      if (op === 'sessionAllow' || op === 'sessionDeny') {
        if (job.digest !== digest) return false
        return reviewer.choose(job, scope, op === 'sessionAllow' ? 'approve' : 'deny')
      }
      return decide(job.id, op, digest)
    }
    for (const op of ['approve', 'deny', 'cancel', 'sessionAllow', 'sessionDeny']) actions[op] = (s, e) => {
      const { id, digest } = e?.value || {}
      const ui = uiFor(s)
      if (!id || ui.page !== 'tasks' || ui.id !== id) return { toast: '任务已切换，请重新核对' }
      try {
        const snapshot = inspectJob(id)
        if (op !== 'cancel' && (snapshot.gen !== e.value.gen || snapshot.time !== e.value.time)) return { toast:'请求已变化，请重新核对' }
        if (!submitChoice(snapshot, s, op, digest)) return { toast: '任务已变化，请刷新' }
        reviewer.stop(id)
        return { toast: '已提交，等待守护确认', refresh: true }
      } catch { return { toast: '提交失败，请刷新核对任务' } }
    }
    c.dshGo.panel('root-panel', {
      view: s => view(uiFor(s).page), data: (s, emit) => update(() => emit(panelData(uiFor(s), settings, reviewer, s)),
        () => uiFor(s).page === 'tasks' && currentReview() ? 1000 : settings.interval), actions,
    })
    function sheetDecision (op) {
      return (scope, e) => {
        const j = currentReview()
        const args = e?.value
        if (!sameReview(j, args)) {
          return {toast:'请求已变化，请重新核对',refresh:true}
        }
        try {
          if (!submitChoice(j, scope, op, j.digest)) return {toast:'请求已失效',refresh:true}
          reviewer.stop(j.id)
          return {toast:'已提交，等待守护确认',refresh:true}
        } catch { return {toast:'请返回任务页核对',refresh:true} }
      }
    }
    c.dshGo.panel('root-review', {
      view: () => ({type:'stack', title:'Root 桥 · 权限申请', children:binding('content')}),
      data: (scope, emit) => update(reviewFeed(scope, reviewer, emit), () => 1000),
      actions: {approve:sheetDecision('approve'),deny:sheetDecision('deny'),
        sessionAllow:sheetDecision('sessionAllow'),sessionDeny:sheetDecision('sessionDeny'),tasks:s=>{
        Object.assign(uiFor(s),{page:'tasks',id:currentReview()?.id ?? null})
        return {open:'panel:root-panel'}
      }},
    })
  })
}
