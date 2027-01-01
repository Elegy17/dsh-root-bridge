import { decide, inspectJob, pendingDecision, purposeOf, remaining, reviewText, status } from './queue.js'

const allow = '允许本次'
const reject = '拒绝'
const remember = { approve: '会话授权', reject: '会话拒绝' }
// Exact literals only. Do not trim, parse or match command prefixes.
const diagnostics = new Set(['id', 'id -u', 'id -g', 'uname -r', 'uname -m', 'uptime'])
export const sessionHint = '会话选择仅对本会话中的这条只读命令有效，可在概览撤销。'

export function currentReview (info = status()) {
  if (!info.online || info.busy === '-') return null
  try {
    const job = inspectJob(info.busy)
    return pendingDecision(job, info) ? job : null
  } catch { return null }
}

export function requestText (job) {
  const purpose = purposeOf(job.id).replace(/[\p{Cc}\p{Cf}\u2028\u2029]/gu, ' ').trim() || '未说明'
  // Display the verified text verbatim. Only mark tabs, without confusing
  // an actual arrow in the command with the display-only tab symbol.
  const cmd = reviewText(job)
  const tabs = cmd.includes('\t')
  const title = tabs ? '执行命令（⇥ 表示制表符）' : '执行命令'
  return `请求目的\n${purpose}\n\n${title}\n${cmd.replaceAll('\t', '⇥')}`
}

function questionFor (job, eligible) {
  const id = job.id
  const header = 'Root 桥 · 权限申请'
  const expires = new Date((job.time + 120) * 1000).toLocaleTimeString('zh-CN', { hour12: false })
  const text = requestText(job)
  const question = '允许本次 Root 操作吗？'
  // Some DSH clients only render question, others combine question and detail
  // with a 4000-character ceiling. Never offer a grant on a clipped request.
  const body = `${question}\n\n${text}`
  const detail = `\n${expires} 前有效 · 超时不执行${eligible ? `\n${sessionHint}` : ''}`
  if (body.length + detail.length + 2 > 4000) {
    return { id, header, question: `命令较长，请点 Root 状态条查看全文并授权。\n\n${expires} 前有效 · 超时不执行`,
      options: [{label: reject}, {label: '在面板核对'}] }
  }
  const localized = s => ({ en: s, zh: s, 'zh-CN': s })
  return {
    id, header, question: body, detail,
    options: [reject, allow, ...(eligible ? [remember.approve, remember.reject] : [])].map(label => ({ label })), multiSelect: false,
    intent: { kind: 'approval', approve: allow, reject, subject: { name: 'Root 桥' },
      ...(eligible ? { remember: { ...remember } } : {}),
      display: { question: localized(question), detail: localized(`${text}\n${detail}`), approve: localized(allow) } },
  }
}

// Only the submitting live agent owns an automatic question. Never use the
// ordinary permission policy, timed/continued asks or answers from a poller.
export function createReviewer (ctx) {
  const watching = new Map()
  const bindings = new Map()
  let rules = new WeakMap()
  function owner (sessionId) {
    if (!sessionId || typeof sessionId !== 'string') return null
    try {
      const agent = ctx.get?.('agents')?.get(sessionId)
      const session = agent?.session
      if (agent?.id !== sessionId || session?.id !== sessionId || !session.header || session.header.origin === 'subagent') return null
      return agent
    } catch { return null }
  }
  // A reopened chat with the same string ID is not the same live agent.
  function policy (agent, gen) {
    if (!agent?.session || owner(agent.id) !== agent) return null
    let entry = rules.get(agent)
    if (!entry || entry.session !== agent.session || entry.gen !== gen) {
      entry = { session: agent.session, gen, decisions: new Map() }
      rules.set(agent, entry)
    }
    return entry
  }
  function list (scope, info = status()) {
    const agent = owner(scope?.sessionId)
    if (!agent) return []
    const entry = rules.get(agent)
    if (!entry || entry.session !== agent.session || (info.gen && info.gen !== entry.gen)) return []
    return [...entry.decisions].map(([command, action]) => ({ command, label: action === 'approve' ? remember.approve : remember.reject }))
  }
  function revoke (scope) {
    const agent = owner(scope?.sessionId)
    if (!agent) return false
    return rules.delete(agent)
  }
  function sessionOption (job, scope) {
    const bound = bindings.get(job.id)
    if (!bound || scope?.sessionId !== bound.agent.id || owner(scope.sessionId) !== bound.agent ||
        rules.get(bound.agent) !== bound.entry || bound.entry.session !== bound.agent.session ||
        bound.job.gen !== job.gen || bound.job.time !== job.time || bound.job.digest !== job.digest) return false
    return bound.fresh() && reviewText(job) === bound.command
  }
  function choose (job, scope, action) {
    if (!['approve','deny'].includes(action) || !sessionOption(job, scope)) return false
    const bound = bindings.get(job.id)
    if (!decide(job.id, action, job.digest)) return false
    bound.entry.decisions.set(bound.command, action)
    return true
  }
  const stop = id => watching.get(id)?.()
  ctx.on?.('agent/disposed', ({agent}) => {
    rules.delete(agent)
    for (const [id, bound] of bindings) if (bound.agent === agent) stop(id)
  }, {global:true})
  ctx.effect?.(() => () => {
    rules = new WeakMap()
    for (const close of watching.values()) close()
  }, 'root-review prompts')
  function watch (id, exec, command) {
    if (!exec?.agent || exec.signal?.aborted || watching.has(id)) return
    const service = ctx.get?.('userQuestions')
    if (typeof service?.ask !== 'function') return
    const agent = exec.agent
    const session = agent.session
    const eligible = diagnostics.has(command) && !!session && owner(agent.id) === agent
    const ctrl = new AbortController()
    let timer, opened, deadline
    const stopAfter = performance.now() + 785000
    function close () {
      if (ctrl.signal.aborted) return
      clearTimeout(timer)
      exec.signal?.removeEventListener('abort', close)
      watching.delete(id)
      bindings.delete(id)
      ctrl.abort()
    }
    function fresh () {
      if (ctrl.signal.aborted || exec.signal?.aborted || performance.now() >= deadline) return false
      const j = currentReview()
      return j?.id === id && j.gen === opened.gen && j.time === opened.time && j.digest === opened.digest
    }
    async function ask () {
      try {
        if (reviewText(opened) !== command || !fresh()) return
        const entry = eligible && agent.session === session ? policy(agent, opened.gen) : null
        if (entry) {
          const action = entry.decisions.get(command)
          if (action) {
            // A remembered choice is scoped to the actual submitting agent,
            // never to an ID from tool arguments, the queue or the UI.
            if (fresh() && reviewText(opened) === command) decide(id, action, opened.digest)
            return
          }
          bindings.set(id, { agent, entry, job: opened, command, fresh })
        }
        const question = questionFor(opened, !!entry)
        // One request, one card. DSH owns its background presentation.
        const response = await service.ask({ agent: exec.agent, signal: ctrl.signal, questions: [question] })
        if (!fresh() || !Array.isArray(response?.answers) || response.answers.length !== 1) return
        const a = response.answers[0]
        if (a?.id !== id || a.custom || !Array.isArray(a.selected) || a.selected.length !== 1) return
        if (a.selected[0] === reject) decide(id, 'deny', opened.digest)
        else if (a.selected[0] === allow && question.intent?.kind === 'approval') decide(id, 'approve', opened.digest)
        else if (entry && question.intent?.remember) {
          if (a.selected[0] === remember.approve) choose(opened, {sessionId:agent.id}, 'approve')
          if (a.selected[0] === remember.reject) choose(opened, {sessionId:agent.id}, 'deny')
        }
      } catch { /* No provider, closed UI, changed snapshot: keep manual review. */ }
      finally { close() }
    }
    function tick () {
      try {
        if (ctrl.signal.aborted || performance.now() >= stopAfter) return close()
        if (opened) {
          if (!fresh()) return close()
        } else {
          const j = inspectJob(id)
          if (j.state === 'waiting_approval') {
            if (!pendingDecision(j)) return close()
            opened = j
            deadline = performance.now() + remaining(j) * 1000
            void ask()
          } else if (j.state !== 'queued') return close()
        }
        if (!ctrl.signal.aborted) {
          timer = setTimeout(tick, opened ? Math.min(250, Math.max(1, (opened.time+120)*1000-Date.now())) : 250)
          timer.unref?.()
        }
      } catch { close() }
    }
    watching.set(id, close)
    exec.signal?.addEventListener('abort', close, {once:true})
    tick()
  }
  return { watch, stop, list, revoke, sessionOption, choose }
}
