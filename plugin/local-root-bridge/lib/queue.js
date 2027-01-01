import fs from 'node:fs'
import path from 'node:path'
import { spawnSync } from 'node:child_process'
import { randomUUID, createHash } from 'node:crypto'
import { setTimeout as delay } from 'node:timers/promises'
import { StringDecoder } from 'node:string_decoder'

export const base = path.join(process.env.HOME || '/root', 'rootctl', 'review1')
const jobs = path.join(base, 'jobs')
const fifo = path.join(base, 'wake')
const flags = fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW | fs.constants.O_NONBLOCK
const valid = /^req-\d{13}-[a-f0-9]{32}$/
export const active = ['queued', 'waiting_approval', 'running']
export const labels = {
  queued: '排队中', waiting_approval: '待确认', running: '执行中', done: '已结束',
  refused: '已拒绝', cancelled: '已取消', interrupted: '执行中断，结果未知',
  expired: '请求已过期，未执行', approval_timeout: '确认超时，未执行',
  timeout: '执行超时', output_cap: '输出超限', output_error: '输出写入失败',
  invalid: '无效请求', unknown: '结果未知，请勿重试', missing: '任务不存在',
  error: '提交失败', aborted: '已中止提交', cancel_pending: '取消待确认', no_space: '存储不足或无法核实，未执行',
}
const checkDir = dir => {
  if (!fs.lstatSync(dir).isDirectory() || fs.realpathSync(dir) !== dir) throw Error('队列路径异常')
}
export function ensureQueue () {
  for (const dir of [path.dirname(base), base, jobs]) {
    try { fs.mkdirSync(dir, { mode: 0o700 }) } catch (e) { if (e.code !== 'EEXIST') throw e }
    checkDir(dir)
  }
  if (!fs.existsSync(fifo)) spawnSync('mkfifo', ['-m', '600', fifo], { timeout: 1500 })
  if (!fifoOK()) throw Error('唤醒管道异常，未覆盖原文件')
}
export function fifoOK () {
  try { return fs.lstatSync(fifo).isFIFO() } catch { return false }
}
function wake () {
  let fd
  try {
    if (!fifoOK()) return
    fd = fs.openSync(fifo, fs.constants.O_WRONLY | fs.constants.O_NONBLOCK | fs.constants.O_NOFOLLOW)
    if (fs.fstatSync(fd).isFIFO()) fs.writeSync(fd, 'w\n')
  } catch { /* FIFO is only a hint: polling also picks up committed jobs. */ }
  finally { if (fd !== undefined) fs.closeSync(fd) }
}
function atomic (file, text) {
  const temp = `${file}.${randomUUID()}.tmp`
  const fd = fs.openSync(temp, 'wx', 0o600)
  try {
    try { fs.writeFileSync(fd, text) } finally { fs.closeSync(fd) }
    fs.renameSync(temp, file)
  } catch (error) {
    fs.rmSync(temp, { force: true })
    throw error
  }
}
function read (file, limit, kind = 'meta') {
  const fd = fs.openSync(file, flags)
  try {
    const stat = fs.fstatSync(fd)
    if (!stat.isFile() || (kind === 'meta' && stat.size > limit)) throw Error('记录格式异常')
    function block (pos, n) {
      const bytes = Buffer.alloc(n)
      let off = 0
      while (off < n) {
        const got = fs.readSync(fd, bytes, off, n - off, pos + off)
        if (!got) throw Error('读取不完整')
        off += got
      }
      return bytes
    }
    const size = stat.size
    if (kind === 'meta') return block(0, size).toString('utf8')
    const marker = '\n… 中间输出已省略 …\n'
    const half = Math.floor((limit - Buffer.byteLength(marker)) / 2)
    const truncated = size > limit
    let output
    if (kind === 'tail') {
      const last = block(Math.max(0, size - limit), Math.min(size, limit))
      let i = 0
      if (truncated) while ((last[i] & 192) === 128) i++
      output = last.subarray(i).toString('utf8')
    } else if (truncated) {
      const first = new StringDecoder('utf8').write(block(0, half))
      const last = block(size - half, half)
      let i = 0
      while ((last[i] & 192) === 128) i++
      output = first + marker + last.subarray(i).toString('utf8')
    } else output = block(0, size).toString('utf8')
    // Invalid UTF-8 may expand to three bytes per replacement character.
    const extra = Buffer.byteLength(output) > limit
    if (extra) output = new StringDecoder('utf8').write(Buffer.from(output).subarray(0, limit))
    return { output, truncated: truncated || extra }
  } finally { fs.closeSync(fd) }
}
function meta (file) {
  try { return read(file, 512).trim() } catch { return '' }
}
export function status () {
  const raw = meta(path.join(base, 'status'))
  const match = /^review1 (\d+-\d+) (\d+\.\d+\.\d+) (\d+) (\d+) (\d+) ([-a-z0-9]+) (-|\d+)$/.exec(raw)
  if (!match) return { online: false, note: raw.startsWith('stopped') ? '守护已停止' : '未收到 review1 握手，请检查模块版本和队列路径' }
  const [, gen, version, time, count, fail, busy, last] = match
  const age = Math.floor(Date.now() / 1000) - Number(time)
  const online = age >= -5 && age <= 60 && fifoOK()
  return { online, gen, version, age, count, fail, busy, last, note: online ? '心跳正常' : '心跳失效或唤醒管道异常' }
}
function dirOf (id) {
  if (typeof id !== 'string' || !valid.test(id)) throw Error('任务编号无效')
  const dir = path.join(jobs, id)
  checkDir(dir)
  return dir
}
export function inspectJob (id) {
  let dir
  try { dir = dirOf(id) } catch { return { id, state: 'missing', code: null } }
  const raw = meta(path.join(dir, 'state'))
  const unknown = { id, state: 'unknown', code: null }
  if (!raw) {
    if (fs.existsSync(path.join(dir, 'state'))) return unknown
    const pending = ['ready', 'claimed'].some(key => fs.existsSync(path.join(dir, key)))
    return { ...unknown, state: pending ? 'queued' : 'unknown' }
  }
  const [state, value, time, gen, extra] = raw.split(' ')
  if (extra !== undefined || !/^\d+$/.test(time) || !Number.isSafeInteger(Number(time)) || !/^\d+-\d+$/.test(gen)) return unknown
  const job = { id, state, time: Number(time), gen, code: null }
  if (state === 'done') {
    if (!/^(0|[1-9]\d{0,2})$/.test(value) || Number(value) > 255) return unknown
    job.code = Number(value)
  } else if (state === 'waiting_approval') {
    if (!/^[a-f0-9]{64}$/.test(value)) return unknown
    job.digest = value
  } else if (!['running', 'refused', 'timeout', 'cancelled', 'expired', 'interrupted', 'approval_timeout', 'invalid', 'output_cap', 'output_error', 'no_space'].includes(state) || value !== '-') return unknown
  return job
}
export function listJobs () {
  try {
    checkDir(jobs)
    return fs.readdirSync(jobs).filter(n => valid.test(n)).sort().reverse().map(inspectJob)
  } catch { return [] }
}
// Raw display permits line feeds and explicitly marked tabs only.
const hidden = /[\p{Cf}\x00-\x08\x0b-\x1f\x7f-\x9f\u2028\u2029]/u
function cannotDisplay (text) {
  return hidden.test(text) || (text.includes('\t') && text.includes('⇥')) || Buffer.byteLength(JSON.stringify(JSON.stringify(text))) > 12000
}
export function reviewText (job) {
  const text = read(path.join(dirOf(job.id), 'command'), 8192)
  if (job.state !== 'waiting_approval' || createHash('sha256').update(text).digest('hex') !== job.digest) throw Error('命令已变更，请拒绝')
  if (cannotDisplay(text)) throw Error('命令无法完整显示，请拒绝')
  return text
}
export function remaining (job, now = Date.now()) {
  if (job?.state !== 'waiting_approval' || !Number.isSafeInteger(job.time)) return 0
  const seconds = job.time + 120 - Math.floor(now / 1000)
  return seconds > 0 && seconds <= 120 ? seconds : 0
}
export function pendingDecision (job, info = status()) {
  if (!remaining(job) || !info.online || info.gen !== job.gen || info.busy !== job.id) return false
  const dir = dirOf(job.id)
  return !['deny','cancel','approve'].some(k => fs.existsSync(path.join(dir, k)))
}
export function decide (id, action, digest) {
  const job = inspectJob(id)
  const dir = dirOf(id)
  if (action === 'cancel') {
    if (!active.includes(job.state)) return false
  } else {
    if (!['approve', 'deny'].includes(action) || job.state !== 'waiting_approval' || job.digest !== digest) return false
    if (!pendingDecision(job)) return false
    if (action === 'approve') reviewText(job)
  }
  atomic(path.join(dir, action), action === 'approve' ? digest : '')
  wake()
  return true
}
export function submit (command, timeoutMs, purpose = '') {
  if (typeof command !== 'string' || !command.trim()) throw Error('命令不能为空')
  if (Buffer.byteLength(command) > 8192) throw Error('命令超过 8192 字节')
  if (cannotDisplay(command)) throw Error('命令含不可显示字符或超出显示限制，请检查后拆分')
  if (!Number.isInteger(timeoutMs) || timeoutMs < 1000 || timeoutMs > 600000) throw Error('执行限时为 1000–600000 毫秒')
  ensureQueue()
  const info = status()
  if (!info.online) throw Error(info.note)
  if (fs.readdirSync(jobs).filter(n => valid.test(n)).length >= 256) throw Error('记录达到 256 条，请先清理过期记录')
  const id = `req-${Date.now()}-${randomUUID().replaceAll('-', '')}`
  const dir = path.join(jobs, id)
  const tmp = path.join(jobs, `.${id}`)
  fs.mkdirSync(tmp, { mode: 0o700 })
  try {
    if (purpose) atomic(path.join(tmp, 'purpose'), String(purpose).replace(/[\p{Cc}\p{Cf}]/gu,' ').slice(0,120))
    atomic(path.join(tmp, 'command'), command)
    atomic(path.join(tmp, 'ready'), `${info.gen} ${Math.ceil(timeoutMs / 1000)}\n`)
    fs.renameSync(tmp, dir)
  } catch (e) {
    for (const key of ['command','ready','purpose']) fs.rmSync(path.join(tmp, key), { force: true })
    fs.rmdirSync(tmp)
    throw e
  }
  wake()
  return id
}
export function purposeOf (id) { return meta(path.join(dirOf(id), 'purpose')) }
export function result (id, limit = 65536, lines = 0) {
  const job = inspectJob(id)
  const res = { job_id: id, state: job.state, code: job.code, output: '', truncated: false, done: !active.includes(job.state) && !['missing','unknown'].includes(job.state) }
  if (job.state === 'done' || job.state === 'output_cap' || ['timeout','cancelled'].includes(job.state)) {
    try {
      Object.assign(res, read(path.join(dirOf(id), 'output'), limit, lines ? 'tail' : 'preview'))
      if (lines) res.output = res.output.replace(/\n$/, '').split('\n').slice(-lines).join('\n')
      if (job.state === 'output_cap') res.truncated = true
    } catch {
      if (job.state === 'done') return { ...res, state: 'output_error', code: null }
    }
  }
  return res
}
export async function waitFor (id, ms, signal, cancelOnAbort, limit) {
  const deadline = performance.now() + ms
  for (;;) {
    const r = result(id, limit)
    if (!active.includes(r.state)) return r
    if (signal?.aborted || performance.now() >= deadline) {
      if (!cancelOnAbort) return r
      try { decide(id, 'cancel') } catch { return { ...r, state: 'unknown' } }
      const confirmed = await waitFor(id, 3500, undefined, false, limit)
      return confirmed.done ? confirmed : { ...confirmed, state: 'cancel_pending' }
    }
    await delay(200)
  }
}
export function clean (hours) {
  if (![24, 72, 168].includes(hours)) throw Error('保留期无效')
  let n = 0
  for (const job of listJobs()) {
    if (!job.time || active.includes(job.state) || Date.now()/1000 - job.time < hours*3600) continue
    const dir = dirOf(job.id)
    if (['claimed','ready'].some(f => fs.existsSync(path.join(dir,f)))) continue
    const owned = ['output','approve','deny','cancel','command','purpose','state']
    if (fs.readdirSync(dir,{withFileTypes:true}).some(f => !f.isFile() || !owned.includes(f.name))) continue
    for (const f of owned) fs.rmSync(path.join(dir,f), { force: true })
    fs.rmdirSync(dir); n++
  }
  return n
}

export async function restart (signal) {
  const current = status()
  if (!current.online || current.busy !== '-' || listJobs().some(j => active.includes(j.state))) return '守护离线或有未完成任务'
  if (signal?.aborted) return '已取消'
  atomic(path.join(base, 'restart'), current.gen)
  wake()
  for (let i = 0; i < 40 && !signal?.aborted; i++) {
    await delay(250)
    const next = status()
    if (next.online && next.gen !== current.gen) return '已确认新守护上线'
  }
  return '未确认新守护上线，请刷新核对'
}
