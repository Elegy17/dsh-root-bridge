import test from 'node:test'
import assert from 'node:assert/strict'
import { spawn, spawnSync } from 'node:child_process'
import { once } from 'node:events'
import { setTimeout as sleep } from 'node:timers/promises'
import fs from 'node:fs'
import { fileURLToPath } from 'node:url'

const project = fileURLToPath(new URL('../', import.meta.url))
const home = fs.mkdtempSync(project + '.test-')
process.env.HOME = home
const q = await import('../plugin/local-root-bridge/lib/queue.js')
assert.ok(q.base.startsWith(home + '/'))
const { apply } = await import('../plugin/local-root-bridge/lib/index.js')
const sh = process.env.TEST_SH || '/bin/bash'
const native = process.env.TEST_TOYBOX === '1'
// In proot, Android's linker may warn before setsid execs the test payload.
// Measure its exact stderr independently. Do not filter real bridge output.
const probe = spawnSync(native ? '/system/bin/setsid' : '/usr/bin/setsid', ['/bin/bash','-c','printf sample'], {encoding:'utf8'})
assert.equal(probe.status, 0)
assert.equal(probe.stdout, 'sample')
const prefix = probe.stderr
const daemon = home + '/dsh-root.sh'
const script = fs.readFileSync(project + 'ksu-module/dsh-root.sh', 'utf8')
  .replace(/^BASE=.*/m, `BASE='${q.base}'`)
  .replace(/^SH=.*/m, 'SH=/bin/bash')
  .replace(/^PATH=.*/m, native ? 'PATH=/system/bin:/system/xbin' : 'PATH=/usr/bin:/bin')
  .replace('LIMIT=8388608', 'LIMIT=100000')
  .replace('exec "$SH" "$MODDIR/dsh-root.sh"', `exec "${sh}" "$MODDIR/dsh-root.sh"`)
assert.ok(script.includes(`BASE='${q.base}'`) && !script.includes('BASE=/data/user/'))
fs.writeFileSync(daemon, script)
fs.writeFileSync(home + '/module.prop', 'version=1.3.0\n')
const children = new Set()
const errors = []
const tools = {}
let panel
const host = { inject (_, cb) { cb(host) }, tools: { register (def) { tools[def.name] = def } },
  dshGo: { strip () {}, on () {}, panel (id, spec) { if (id === 'root-panel') panel = spec } } }
apply(host)
const scope = { sessionId: 'one' }
function start () {
  const p = spawn(sh, [daemon], { cwd: home, stdio: ['ignore','ignore','pipe'] })
  p.stderr.on('data', e => errors.push(e.toString()))
  children.add(p); p.once('exit', () => children.delete(p))
  return p
}
async function until (fn, ms = 10000) {
  const deadline = Date.now() + ms
  while (Date.now() < deadline) { if (fn()) return; await sleep(50) }
  throw Error(`timeout ${fn} ${errors.join('').slice(-500)} ${JSON.stringify(q.status())}`)
}
const dir = id => `${q.base}/jobs/${id}`
function snapshot () {
  let data
  const dispose = panel.data(scope, d => { data = d }); dispose()
  assert.ok(Buffer.byteLength(JSON.stringify(data)) < 32768)
  return data
}
async function approve (id) {
  await until(() => q.inspectJob(id).state === 'waiting_approval')
  panel.actions.open(scope, { value: { id } })
  const entry = snapshot().operations.find(i => i.action?.id === 'approve')
  assert.ok(entry)
  assert.match(panel.actions.approve(scope, { value: entry.action.args }).toast, /已提交/)
}
test('isolated review1 bridge', { timeout: 80000 }, async t => {
  t.after(async () => {
    await Promise.all([...children].map(async p => { const ended = once(p,'exit'); p.kill('SIGTERM'); await ended }))
    fs.rmSync(home, { recursive:true, force:true })
  })
  q.ensureQueue()
  await t.test('offline: no submission, invalid IDs and byte limit rejected', () => {
    assert.throws(() => q.submit('true', 1000), /握手/)
    assert.throws(() => q.submit('中'.repeat(3000), 1000), /8192/)
    assert.equal(q.inspectJob('../bad').state, 'missing')
    assert.equal(q.listJobs().length, 0)
  })
  let worker = start()
  await until(() => q.status().online)
  await t.test('concurrent launch: one worker and one side effect', async () => {
    const gen = q.status().gen
    const others = Array.from({length:8}, start)
    await until(() => others.every(p => p.exitCode !== null))
    assert.equal(q.status().gen,gen)
    const cmd = `printf x >> '${home}/counter'; printf '  preserved  \\n'; exit 127`
    const id = q.submit(cmd, 3000)
    await approve(id)
    const r = await q.waitFor(id, 7000)
    assert.equal(r.code,127); assert.equal(r.output,prefix+'  preserved  \n')
    assert.equal(fs.readFileSync(home+'/counter','utf8'),'x')
  })
  await t.test('review tied to exact job and command; denied stays denied', async () => {
    const id = q.submit('printf denied', 3000)
    await until(() => q.inspectJob(id).state === 'waiting_approval')
    const j = q.inspectJob(id)
    assert.equal(q.decide(id,'approve','different'),false)
    assert.match(panel.actions.approve({sessionId:'other'}, {value:j}).toast,/切换/)
    fs.writeFileSync(dir(id)+'/command','printf changed')
    assert.throws(() => q.decide(id,'approve',j.digest), /变更/)
    q.decide(id,'deny',j.digest)
    const r = await tools.root_run_poll.execute({job_id:id,timeout_ms:5000},{})
    assert.equal(r.state,'refused');assert.equal(r.code,null);assert.match(r.error,/拒绝/)
  })
  await t.test('queue, confirmed cancel, display budgets', async () => {
    const id = q.submit('printf first', 5000)
    await until(() => q.inspectJob(id).state === 'waiting_approval')
    const queued = q.submit('printf second', 5000)
    assert.equal(snapshot().queued,'1')
    q.decide(queued,'cancel'); q.decide(id,'cancel')
    for(const job of [id,queued]) assert.equal((await q.waitFor(job,6000)).state,'cancelled')
    for (const page of ['overview','tasks','system','settings','log']) {
      panel.actions[page](scope); const view = panel.view(scope)
      for (const el of view.children) if (el.type==='actions') assert.ok(el.items.length<=4)
      snapshot()
    }
  })
  await t.test('execution timeout is distinct from a real exit code 124', async () => {
    for(const [cmd,state] of [['sleep 10','timeout'],['exit 124','done']]) {
      const id=q.submit(cmd,cmd==='sleep 10'?1000:4000); await approve(id)
      const r=await q.waitFor(id,6000);assert.equal(r.state,state);assert.equal(r.code,state==='done'?124:null)
    }
  })
  await t.test('cancel running only confirmed by terminal state', async () => {
    const id=q.submit('sleep 20',30000); await approve(id)
    await until(()=>q.inspectJob(id).state==='running')
    const r=await tools.root_run_cancel.execute({job_id:id},{})
    assert.equal(r.state,'cancelled'); assert.equal(r.done,true)
  })
  await t.test('bounded output, large UTF-8 preview, invalid results', async () => {
    const id=q.submit('/usr/bin/head -c 300000 /dev/zero',5000); await approve(id)
    const r=await q.waitFor(id,7000); assert.equal(r.state,'output_cap'); assert.equal(r.code,null)
    assert.equal(fs.statSync(dir(id)+'/output').size,100000)
    fs.writeFileSync(dir(id)+'/output','前'+'中😀'.repeat(1200000)+'尾')
    const s=q.result(id).output;assert.ok(s.startsWith('前')&&s.endsWith('尾')&&!s.includes('�'));assert.ok(Buffer.byteLength(s)<=65536)
    for(const bad of ['', 'xxx', 'done 256 100 1-1','done NaN 100 1-1']) {
      fs.writeFileSync(dir(id)+'/state',bad);assert.equal(q.result(id).state,'unknown')
    }
    fs.writeFileSync(dir(id)+'/state','done 0 100 1-1');fs.unlinkSync(dir(id)+'/output')
    assert.equal(q.result(id).state,'output_error');assert.equal(q.result(id).code,null)
    assert.equal(q.clean(24),1)
  })
  await t.test('FIFO rebuild, interruption does not replay; stale jobs expire', async () => {
    fs.unlinkSync(q.base+'/wake'); q.ensureQueue()
    const id=q.submit('printf must-not-run', 5000)
    await until(()=>q.inspectJob(id).state==='waiting_approval')
    const queued=q.submit('printf stale', 5000)
    const ended=once(worker,'exit');worker.kill('SIGKILL');await ended
    worker=start()
    await until(()=>q.inspectJob(id).state==='interrupted'&&q.inspectJob(queued).state==='expired')
    assert.equal(fs.existsSync(dir(id)+'/output'),false)
  })
  await t.test('idle restart verifies changed generation',async()=>{
    assert.match(await q.restart(),/已确认/)
    const cli=spawn('bash',[project+'plugin/rootctl/root-run.sh'], {env:{...process.env,HOME:home}})
    const ended=once(cli,'exit');cli.stdin.end('printf sample; exit 7')
    let text='';cli.stdout.on('data',data=>{text+=data})
    await until(()=>q.listJobs().some(j=>j.state==='waiting_approval'))
    await approve(q.listJobs().find(j=>j.state==='waiting_approval').id)
    assert.equal((await ended)[0],7);assert.equal(text,prefix+'sample')
  })
  await t.test('background tool, stale decision, purpose, guarded cleanup', async () => {
    const job = await tools.root_run.execute({command: 'printf safe', description:'离线模拟', run_in_background:true},{})
    const id = job.job_id
    await until(() => q.inspectJob(id).state==='waiting_approval')
    panel.actions.open(scope,{value:{id}})
    assert.match(snapshot().detail,/离线模拟/)
    assert.match(await q.restart(),/未完成/)
    await approve(id)
    const r = await q.waitFor(id,5000); assert.equal(r.output,prefix+'safe')
    assert.equal(q.decide(id,'approve','old'),false)
    await until(()=>!fs.existsSync(dir(id)+'/claimed'))
    fs.writeFileSync(dir(id)+'/state','done 0 100 1-1')
    fs.writeFileSync(dir(id)+'/user-data','keep')
    assert.equal(q.clean(24),0); assert.equal(fs.readFileSync(dir(id)+'/user-data','utf8'),'keep')
    assert.equal(q.result(id).output,prefix+'safe')
  })
  await t.test('disable while waiting never launches command',async()=>{
    const id=q.submit('printf disabled',3000)
    await until(()=>q.inspectJob(id).state==='waiting_approval')
    const ended=once(worker,'exit'); fs.writeFileSync(home+'/disable',''); await ended
    assert.equal(q.status().online,false);assert.equal(q.result(id).state,'interrupted')
    assert.ok(!fs.existsSync(dir(id)+'/output'))
  })
})
