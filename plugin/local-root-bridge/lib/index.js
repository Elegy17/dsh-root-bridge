// DSH Go 原生插件：root 桥
// - 状态条：在线 / 离线 / 执行中，附带累计执行次数（读 status/stat，不发 root 请求）
// - 面板：心跳、忙碌、排队、累计执行、失败数、模块信息、最近执行（含命令摘要）、本地自检
//   与操作（刷新 / 自检 / 重建队列 / 重启守护 / 清空日志）
// - root_run 工具：对话里直接以 root 执行命令，结果画成工具卡片
import fs from 'node:fs'
import fsp from 'node:fs/promises'
import path from 'node:path'
import { spawn } from 'node:child_process'

export const name = 'local-root-bridge'

const AUTHOR = 'Xeran'
const PLUGIN_VERSION = '1.1.0'

const BASE = path.join(process.env.HOME || '/root', 'rootctl')
const IN = path.join(BASE, 'in')
const OUT = path.join(BASE, 'out')
const ST = path.join(BASE, 'status')
const FIFO = path.join(BASE, 'wake')
const STAT = path.join(ST, 'stat')
const ONLINE_MS = 180

const MODULE_DIR = '/data/adb/modules/dsh_root_bridge'
const LOG_PATH = '/data/adb/dsh_root_bridge.log'

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms))

function readText (file) {
  try { return fs.readFileSync(file, 'utf8').trim() } catch { return '' }
}

function heartbeatAge () {
  const t = Number(readText(path.join(ST, 'alive')))
  if (!Number.isFinite(t) || t <= 0) return null
  return Math.max(0, Math.floor(Date.now() / 1000) - t)
}

function isOnline () {
  const age = heartbeatAge()
  return age !== null && age <= ONLINE_MS
}

// 模块 1.3.0+ 的状态文件：count/fail/busy/last
function readStat () {
  const out = { count: null, fail: null, busy: '', last: null }
  for (const line of readText(STAT).split('\n')) {
    const m = line.match(/^(count|fail|busy|last)=(.*)$/)
    if (!m) continue
    if (m[1] === 'busy') { out.busy = m[2] === '-' ? '' : m[2]; continue }
    const v = Number(m[2])
    if (Number.isFinite(v)) out[m[1]] = v
  }
  return out
}

function queuePending () {
  try { return fs.readdirSync(IN).filter((f) => f.endsWith('.sh')).length } catch { return null }
}

async function ensureQueue () {
  await fsp.mkdir(IN, { recursive: true })
  await fsp.mkdir(OUT, { recursive: true })
  await fsp.mkdir(ST, { recursive: true })
  if (!fs.existsSync(FIFO)) {
    await new Promise((resolve) => {
      const child = spawn('mkfifo', [FIFO])
      child.on('error', resolve)
      child.on('exit', resolve)
    })
  }
}

// 写一个字节叫醒守护，守护不在时由 timeout 兜住
async function wake () {
  await new Promise((resolve, reject) => {
    const child = spawn('timeout', ['5', 'sh', '-c', 'printf "w\\n" > "$1"', 'sh', FIFO], { stdio: 'ignore' })
    child.on('error', reject)
    child.on('exit', (code) => (code === 0 ? resolve() : reject(new Error('offline'))))
  })
}

async function runRoot (script, timeoutMs = 15000, signal) {
  await ensureQueue()
  const id = `req-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`
  const request = path.join(IN, `${id}.sh`)
  await fsp.writeFile(path.join(IN, `.${id}.tmp`), `${script}\n`)
  await fsp.rename(path.join(IN, `.${id}.tmp`), request)
  try {
    await wake()
  } catch {
    await fsp.rm(request, { force: true })
    throw new Error('offline')
  }
  const codeFile = path.join(ST, `${id}.code`)
  const outFile = path.join(OUT, `${id}.out`)
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    if (signal?.aborted) {
      await fsp.rm(request, { force: true }).catch(() => {})
      throw new Error('aborted')
    }
    if (fs.existsSync(codeFile)) {
      const code = Number(readText(codeFile)) || 0
      const output = readText(outFile)
      await fsp.rm(outFile, { force: true }).catch(() => {})
      await fsp.rm(codeFile, { force: true }).catch(() => {})
      return { code, output }
    }
    await sleep(50)
  }
  await fsp.rm(request, { force: true }).catch(() => {})
  throw new Error('timeout')
}

// 一次请求拿齐面板要的数字（旧模块也能用）
const PROBE = [
  'P=$(cat /data/adb/modules/dsh_root_bridge/pid 2>/dev/null)',
  'echo "PID=$P"',
  'echo "VER=$(sed -n \'s/^version=//p\' /data/adb/modules/dsh_root_bridge/module.prop 2>/dev/null | head -1)"',
  'echo "UIDR=$(id -u)"',
  'echo "SE=$(getenforce 2>/dev/null)"',
  'echo "CNT=$(grep -c 执行 /data/adb/dsh_root_bridge.log 2>/dev/null)"',
  'echo "FAILC=$(grep -c \'退出码 [1-9]\' /data/adb/dsh_root_bridge.log 2>/dev/null)"',
  'echo "---LOG---"',
  'tail -n 6 /data/adb/dsh_root_bridge.log 2>/dev/null',
].join('\n')

// 1.3.0 起日志带命令摘要：执行 <请求> 命令 "<摘要>" 退出码 <code>
function summarize (line) {
  const m = line.match(/^(\d{4}-\d\d-\d\d) (\d\d:\d\d:\d\d) (.*)$/)
  if (!m) return ['—', line.slice(0, 14)]
  let event = m[3]
  const exec = event.match(/^执行 (\S+)( 命令 .*)? 退出码 (\d+)$/)
  if (exec) event = exec[3] === '0' ? '执行成功' : `执行失败 ${exec[3]}`
  else if (event.startsWith('守护启动')) event = '守护启动'
  return [m[2].slice(0, 5), event.slice(0, 14)]
}

function parseProbe (output) {
  const mark = output.indexOf('---LOG---')
  const head = mark >= 0 ? output.slice(0, mark) : output
  const log = mark >= 0 ? output.slice(mark + 9) : ''
  const info = { version: '—', pid: '—', count: '—', failc: '—', uid: '—', se: '—' }
  for (const line of head.split('\n')) {
    const m = line.match(/^(PID|VER|UIDR|SE|CNT|FAILC)=(.*)$/)
    if (!m) continue
    const value = m[2].trim()
    if (m[1] === 'PID' && value) info.pid = value
    if (m[1] === 'VER' && value) info.version = value
    if (m[1] === 'CNT' && value) info.count = value
    if (m[1] === 'FAILC' && value) info.failc = value
    if (m[1] === 'UIDR' && value) info.uid = value
    if (m[1] === 'SE' && value) info.se = value
  }
  const recent = log.split('\n').filter(Boolean).slice(-5).map(summarize)
  if (recent.length === 0) recent.push(['—', '暂无记录'])
  return { ...info, recent }
}

// 本地自检：不发 root 请求，检查队列目录 / FIFO / 心跳 / 状态文件 / 排队
function localChecks () {
  const checks = []
  const dirsOk = [IN, OUT, ST].every((d) => fs.existsSync(d))
  checks.push({ title: '队列目录', subtitle: dirsOk ? 'in / out / status 齐全' : '目录缺失', tone: dirsOk ? 'good' : 'bad' })
  let fifoOk = false
  try { fifoOk = fs.statSync(FIFO).isFIFO() } catch {}
  checks.push({ title: '唤醒管道', subtitle: fifoOk ? 'FIFO 正常' : 'FIFO 缺失', tone: fifoOk ? 'good' : 'bad' })
  const age = heartbeatAge()
  checks.push({ title: '心跳', subtitle: age === null ? '从未收到' : `${age}s 前`, tone: age !== null && age <= ONLINE_MS ? 'good' : 'bad' })
  const stat = readStat()
  checks.push({ title: '状态文件', subtitle: stat.count === null ? '无（模块 <1.3.0）' : `count=${stat.count} fail=${stat.fail}`, tone: stat.count === null ? 'warn' : 'good' })
  const queue = queuePending()
  checks.push({ title: '排队请求', subtitle: queue === null ? '未知' : `${queue} 个`, tone: queue > 0 ? 'warn' : 'good' })
  return checks
}

function statusSnapshot (locale) {
  const en = String(locale || '').startsWith('en')
  const age = heartbeatAge()
  const online = age !== null && age <= ONLINE_MS
  const stat = readStat()
  const queue = queuePending()
  return {
    state: online ? (en ? 'Online' : '在线') : age === null ? (en ? 'Not found' : '未连接') : (en ? 'Offline' : '离线'),
    stateTone: online ? 'good' : 'bad',
    age: age === null ? '—' : `${age}s`,
    busy: stat.busy ? (en ? 'Running' : '执行中') : (en ? 'Idle' : '空闲'),
    queue: queue === null ? '—' : String(queue),
    queueTone: queue > 0 ? 'warn' : undefined,
    count: stat.count === null ? '—' : String(stat.count),
    fail: stat.fail === null ? '—' : String(stat.fail),
    failTone: stat.fail > 0 ? 'bad' : undefined,
    info: [
      ['模块版本', '—'],
      ['守护 PID', '—'],
      ['插件版本', PLUGIN_VERSION],
      ['作者', AUTHOR],
    ],
    recent: [['—', online ? '读取中' : '—']],
    checks: localChecks(),
    note: online
      ? 'root 桥在线，正在读取模块信息…'
      : 'root 桥没在运行：模块没装、没重启，或屏幕还没解锁',
    noteTone: online ? 'info' : 'warn',
  }
}

function detailSnapshot (info, locale) {
  const en = String(locale || '').startsWith('en')
  const age = heartbeatAge()
  const stat = readStat()
  return {
    state: en ? 'Online' : '在线',
    stateTone: 'good',
    age: age === null ? '—' : `${age}s`,
    busy: stat.busy ? (en ? 'Running' : '执行中') : (en ? 'Idle' : '空闲'),
    queue: queuePending() ?? '—',
    count: stat.count !== null ? String(stat.count) : info.count,
    fail: stat.fail !== null ? String(stat.fail) : info.failc,
    failTone: (stat.fail !== null ? stat.fail : Number(info.failc) || 0) > 0 ? 'bad' : undefined,
    info: [
      ['模块版本', info.version],
      ['守护 PID', info.pid],
      ['运行身份', `uid ${info.uid}`],
      ['SELinux', info.se],
      ['插件版本', PLUGIN_VERSION],
      ['作者', AUTHOR],
    ],
    recent: info.recent,
    checks: localChecks(),
    note: `uid=${info.uid} · ${info.se} · 守护正常`,
    noteTone: 'good',
  }
}

// ─── root_run 工具 ────────────────────────────────────────────────────────

function defineRootTool () {
  return {
    name: 'root_run',
    description: '在手机本机以 root 权限执行一条命令（经本地 root 桥守护，不开端口不联网）。用于只有 root 才能做的事：读 /data 与 /data/data 下的 App 私有数据、pm / settings / logcat、改 hosts、静默装包、系统级截图等。安全边界：只在用户明确要求、或主动向用户说明目的并获同意后使用；改系统文件、删数据、装证书、动 Magisk 模块前先说明并确认。桥离线时返回 error=offline，不要重试，提示用户检查模块与重启。',
    parameters: {
      type: 'object',
      additionalProperties: false,
      properties: {
        command: {
          type: 'string',
          description: '完整的 Android sh 命令，由 root 守护整份执行，stdout/stderr 一起返回。',
        },
        description: {
          type: 'string',
          description: '一句话说明这条命令做什么、为什么需要 root。',
        },
        timeout_ms: {
          type: 'integer',
          description: '等待结果毫秒数，默认 15000，最大 600000（守护单条上限 600 秒）。',
        },
      },
      required: ['command', 'description'],
    },
    output: {
      schema: {
        type: 'object',
        additionalProperties: false,
        properties: {
          online: { type: 'boolean' },
          code: { type: ['integer', 'null'] },
          output: { type: 'string' },
          elapsed_ms: { type: 'integer' },
          error: { type: 'string' },
        },
        required: ['online', 'code', 'output', 'elapsed_ms'],
      },
      render: (_args, value) => [{
        type: 'text',
        text: value.error ? `[root 桥] ${value.error}` : `[exit code: ${value.code}]\n${value.output}`,
      }],
      presentationMeta: (_args, value) => {
        try {
          const failed = Boolean(value.error) || value.code !== 0
          let summary = String(value.output || '').trim().slice(0, 200)
          if (String(value.output || '').trim().length > 200) summary += ' …'
          const view = {
            type: 'stack',
            title: 'root 桥执行',
            children: [
              { type: 'metric', label: '桥状态', value: value.online ? '在线' : '离线', tone: value.online ? 'good' : 'bad' },
              { type: 'metric', label: '退出码', value: value.error ? '—' : String(value.code), tone: failed ? 'bad' : 'good' },
              { type: 'metric', label: '耗时', value: `${value.elapsed_ms ?? 0}ms` },
              { type: 'callout', text: value.error ? `失败：${value.error}` : (summary || '（无输出）'), tone: failed ? 'warn' : 'info' },
            ],
          }
          const json = JSON.stringify(view)
          return json.length < 8000 ? { 'dsh-go/view': view } : {}
        } catch { return {} }
      },
    },
    timeoutMs: 610000,
    presentCall: (_args) => ({ card: 'generic', kind: 'execute', title: 'root 执行' }),
    async execute (args, exec) {
      const started = Date.now()
      const command = typeof args?.command === 'string' ? args.command.trim() : ''
      if (!command) {
        return { online: true, code: null, output: '', elapsed_ms: 0, error: 'command 不能为空' }
      }
      if (command.length > 8192) {
        return { online: true, code: null, output: '', elapsed_ms: 0, error: 'command 太长（上限 8192 字节）' }
      }
      let timeoutMs = 15000
      if (args?.timeout_ms !== undefined && args?.timeout_ms !== null && args?.timeout_ms !== '') {
        const t = Number(args.timeout_ms)
        if (!Number.isFinite(t) || t <= 0) {
          return { online: true, code: null, output: '', elapsed_ms: 0, error: 'timeout_ms 必须是正整数' }
        }
        timeoutMs = Math.min(Math.round(t), 600000)
      }
      try {
        const { code, output } = await runRoot(command, timeoutMs, exec?.signal)
        return { online: true, code, output, elapsed_ms: Date.now() - started }
      } catch (error) {
        return { online: false, code: null, output: '', elapsed_ms: Date.now() - started, error: String(error?.message || error) }
      }
    },
  }
}

// ─── 面板操作脚本 ──────────────────────────────────────────────────────────

// 重启守护：先安排一个脱离会话的帮手，等本请求完成后杀旧守护、拉新守护
const RESTART_SCRIPT = [
  'MODDIR=/data/adb/modules/dsh_root_bridge',
  "setsid sh -c 'sleep 4; kill $(cat /data/adb/modules/dsh_root_bridge/pid) 2>/dev/null; sleep 1; /system/bin/sh /data/adb/modules/dsh_root_bridge/dsh-root.sh >/dev/null 2>&1 &' >/dev/null 2>&1 &",
  'echo 已安排重启守护',
].join('\n')

function restartDaemon () {
  if (!isOnline()) return { toast: '桥不在线，无法重启守护，请重启手机' }
  return {
    pending: { label: '正在重启守护', timeoutMs: 20000 },
    result: async () => {
      try { await runRoot(RESTART_SCRIPT, 8000) } catch {}
      await sleep(5500)
      const ok = isOnline()
      const { code } = await runRoot('echo ok', 8000).catch(() => ({ code: -1, output: '' }))
      const good = ok && code === 0
      return {
        toast: good ? '守护已重启' : '重启进行中，稍后点刷新确认',
        patch: {
          note: good ? '守护已重启，桥在线' : '重启结果未确认，点刷新查看',
          noteTone: good ? 'good' : 'warn',
          recent: [['—', good ? '守护已重启' : '重启进行中']],
        },
      }
    },
  }
}

function truncateLog () {
  if (!isOnline()) return { toast: '桥不在线，无法清空日志' }
  return {
    pending: { label: '正在清空日志', timeoutMs: 12000 },
    result: async () => {
      const { code } = await runRoot(`: > ${LOG_PATH}; echo 已清空`, 8000).catch(() => ({ code: -1, output: '' }))
      const good = code === 0
      return {
        toast: good ? '日志已清空' : '清空失败，点刷新重试',
        patch: {
          recent: [['—', good ? '日志已清空' : '清空失败']],
          note: good ? '日志已清空，新请求会继续记录' : '清空日志失败',
          noteTone: good ? 'info' : 'warn',
        },
      }
    },
  }
}

// ─── 注册 ──────────────────────────────────────────────────────────────────

export function apply (ctx) {
  // root_run 工具：注册到引擎的工具服务（dsh-go 桥不提供 tools 时跳过）
  let tools
  try { tools = typeof ctx.get === 'function' ? ctx.get('tools') : ctx.tools } catch {}
  if (tools && typeof tools.register === 'function') {
    try {
      tools.register(defineRootTool())
    } catch (error) {
      ctx.logger?.warn?.('local-root-bridge: root_run 工具注册失败：', error)
    }
  }

  ctx.inject(['dshGo'], (ctx) => {
    ctx.dshGo.strip('root-status', (scope, emit, caps) => {
      const en = String(caps?.locale || '').startsWith('en')
      const tick = () => {
        const age = heartbeatAge()
        if (age === null) {
          emit({ text: en ? 'Root bridge · off' : 'root 桥 · 未连接', tone: 'warn' })
          return
        }
        if (age > ONLINE_MS) {
          emit({ text: en ? 'Root bridge · offline' : 'root 桥 · 离线', tone: 'bad' })
          return
        }
        const stat = readStat()
        if (stat.busy) {
          emit({ text: en ? 'Root bridge · running' : 'root 桥 · 执行中', tone: 'info' })
          return
        }
        const count = stat.count === null ? '' : stat.count > 9999 ? ' · 9999+' : ` · ${stat.count} 次`
        emit({ text: `root 桥 · 在线 ${age}s${count}`, tone: 'good' })
      }
      tick()
      const timer = setInterval(tick, 20000)
      return () => clearInterval(timer)
    })

    ctx.dshGo.panel('root-panel', {
      view: () => ({
        type: 'stack',
        title: 'root 桥',
        children: [
          { type: 'row', children: [
            { type: 'metric', label: '状态', value: { $: 'data.state' }, tone: { $: 'data.stateTone' } },
            { type: 'metric', label: '心跳', value: { $: 'data.age' } },
          ] },
          { type: 'row', children: [
            { type: 'metric', label: '忙碌', value: { $: 'data.busy' } },
            { type: 'metric', label: '排队', value: { $: 'data.queue' }, tone: { $: 'data.queueTone' } },
          ] },
          { type: 'row', children: [
            { type: 'metric', label: '累计执行', value: { $: 'data.count' } },
            { type: 'metric', label: '失败', value: { $: 'data.fail' }, tone: { $: 'data.failTone' } },
          ] },
          { type: 'keyValue', items: { $: 'data.info' } },
          { type: 'table', columns: ['时间', '事件'], rows: { $: 'data.recent' } },
          { type: 'list', items: { $: 'data.checks' } },
          { type: 'callout', text: { $: 'data.note' }, tone: { $: 'data.noteTone' } },
          { type: 'actions', items: [
            { label: '刷新', action: 'refresh', style: 'primary' },
            { label: '自检', action: 'selfcheck' },
            { label: '重建队列', action: 'rebuild' },
          ] },
          { type: 'confirm', id: 'restart', confirmLabel: '重启守护', cancelLabel: '取消' },
          { type: 'confirm', id: 'truncate-log', confirmLabel: '清空日志', cancelLabel: '取消' },
        ],
      }),
      data: (scope, emit, caps) => {
        const base = statusSnapshot(caps?.locale)
        emit(base)
        if (!isOnline()) return
        runRoot(PROBE, 12000)
          .then(({ code, output }) => {
            if (code !== 0) throw new Error(`exit ${code}`)
            emit(detailSnapshot(parseProbe(output), caps?.locale))
          })
          .catch(() => {
            emit({ ...base, recent: [['—', '查询失败']], note: '桥在线但查询失败，点刷新重试', noteTone: 'warn' })
          })
      },
      actions: {
        refresh: () => ({ refresh: true }),
        selfcheck: () => {
          const checks = localChecks()
          const total = checks.length
          const ok = checks.filter((c) => c.tone === 'good').length
          const bad = checks.filter((c) => c.tone === 'bad').length
          const note = bad > 0 ? `${ok}/${total} 项正常，${bad} 项有问题` : `${ok}/${total} 项正常`
          return {
            toast: note,
            patch: { checks, note, noteTone: bad > 0 ? 'warn' : 'good' },
          }
        },
        rebuild: async () => {
          await ensureQueue()
          let fifoOk = false
          try { fifoOk = fs.statSync(FIFO).isFIFO() } catch {}
          if (!fifoOk) {
            try { fs.rmSync(FIFO, { force: true }) } catch {}
            await new Promise((resolve) => {
              const child = spawn('mkfifo', [FIFO])
              child.on('error', resolve)
              child.on('exit', resolve)
            })
          }
          return { toast: '队列已重建', refresh: true }
        },
        restart: (_scope, event) => {
          if (!event?.value?.confirmed) return {}
          return restartDaemon()
        },
        'truncate-log': (_scope, event) => {
          if (!event?.value?.confirmed) return {}
          return truncateLog()
        },
      },
    })
  })
}
