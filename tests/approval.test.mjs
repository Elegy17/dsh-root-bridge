import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import { createHash } from 'node:crypto'
import { setTimeout as sleep } from 'node:timers/promises'
import { fileURLToPath } from 'node:url'

// No daemon or command interpreter. Only simulated review records under a private HOME.
const home = fs.mkdtempSync(fileURLToPath(new URL('../.test-approval-', import.meta.url)))
process.env.HOME = home
const q = await import('../plugin/local-root-bridge/lib/queue.js')
assert.ok(q.base.startsWith(home + '/'))
const { apply } = await import('../plugin/local-root-bridge/lib/index.js')
const panels = {}, tools = {}, hooks = {}, requests = [], agent = {id:'test'}
const agents = new Map()
let dispose, answerer
const ctx = {
  inject (_, run) { run(ctx) }, effect (fn) { dispose = fn() },
  get (key) { if(key==='agents') return agents; assert.equal(key,'userQuestions'); return answerer },
  on (name, handler) { hooks[name]=handler },
  dshGo: {strip (id,fn) { hooks.strip=fn }, on (id,fn) { hooks[id]=fn }, panel (id,p) { panels[id]=p }},
  tools: {register (t) { tools[t.name]=t }},
}
apply(ctx)
const sheet = panels['root-review']
const display = (feed,scope={}) => { let value; const stop = feed(scope, v=>{value=v}); stop(); return value }
const now = () => Math.floor(Date.now()/1000)
const status = id => fs.writeFileSync(q.base+'/status',`review1 1-2 1.3.0 ${now()} 0 0 ${id} -`)
const tick = async fn => {
  for(let i=0;i<80;i++){ if(fn()) return; await sleep(25) }
  assert.fail('timeout waiting for '+fn)
}
async function prepare (command='printf sample', triggered=true, caller=agent) {
  status('-')
  const count=requests.length
  const ctrl=new AbortController()
  const job=await tools.root_run.execute({command,description:'只读检查',run_in_background:true},{agent:caller,signal:ctrl.signal})
  const id=job.job_id
  assert.equal(job.state,'queued')
  const dir=q.base+'/jobs/'+id+'/'
  const digest=createHash('sha256').update(command).digest('hex')
  const setTime = t => fs.writeFileSync(dir+'state',`waiting_approval ${digest} ${t} 1-2`)
  status(id);setTime(now())
  if(triggered) await tick(()=>requests.length>count)
  const r=requests[count]
  return {id,dir,ctrl,setTime,r,digest,reply(a){r.resolve({answers:[{id,selected:['允许本次'],...a}]})}}
}
test('approval UI in an isolated queue', async t=>{
  t.after(()=>{dispose();fs.rmSync(home,{recursive:true,force:true})})
  q.ensureQueue()
  const interactive={ask(req){return new Promise(resolve=>requests.push({...req,resolve}))}}
  answerer=interactive
  await t.test('review subscription opened idle follows a later job, expiry and a new request',async t=>{
    const clock=t.mock.timers
    clock.enable({apis:['setTimeout','Date'],now:Date.now()})
    status('-')
    const frames=[]
    const stop=sheet.data({},frame=>frames.push(frame))
    t.after(stop)
    const latest=()=>frames.at(-1)
    assert.deepEqual(sheet.view().children,{$:'data.content'})
    assert.deepEqual(latest().content.map(x=>x.type),['text','actions'])
    const j=await prepare('printf first',false)
    for (let elapsed=1; elapsed<=120; elapsed++) {
      if (elapsed%15===0) status(j.id)
      clock.tick(1000)
      const frame=latest()
      assert.equal(frame.seconds,120-elapsed)
      if(elapsed===120) break
      const progress=frame.content[0]
      assert.equal(progress.type,'progress');assert.equal(progress.max,120)
      assert.equal(progress.value,120-elapsed)
      assert.equal(progress.label,`剩余 ${120-elapsed} 秒`)
      assert.match(frame.content[1].text,/printf first/)
      assert.deepEqual(frame.content[2].items.map(x=>x.label),['拒绝','允许本次'])
    }
    assert.deepEqual(latest().operations,[])
    assert.deepEqual(latest().content.map(x=>x.type),['text','actions'])
    assert.ok(!fs.existsSync(j.dir+'approve'))
    const next=await prepare('printf second',false)
    clock.tick(1000);assert.match(latest().detail,/printf second/)
    const count=frames.length;stop();next.ctrl.abort();clock.tick(3000)
    assert.equal(frames.length,count)
  })
  await t.test('live feed drops old actions on replacement and does not reset a partial countdown',async t=>{
    const clock=t.mock.timers
    clock.enable({apis:['setTimeout','Date'],now:Date.now()})
    const a=await prepare('printf original',false)
    a.setTime(now()-22)
    let frame
    const stop=sheet.data({},v=>{frame=v});t.after(stop)
    assert.equal(frame.seconds,98)
    const old=frame.content[2].items.find(x=>x.action.id==='approve').action.args
    const b=await prepare('printf replacement',false)
    clock.tick(1000);assert.equal(frame.operations.length,0);assert.match(frame.detail,/变化/)
    clock.tick(1000);assert.equal(frame.seconds,118);assert.match(frame.detail,/replacement/)
    assert.match(sheet.actions.approve({},{value:old}).toast,/变化/)
    assert.equal(fs.existsSync(b.dir+'approve'),false)
    q.decide(b.id,'cancel');clock.tick(1000)
    assert.equal(frame.seconds,0);assert.deepEqual(frame.operations,[])
    assert.ok(!frame.content.some(x=>x.type==='progress'))
    a.ctrl.abort();b.ctrl.abort();stop()
  })
  await t.test('one blocking question; exact single answer; no policy or remember',async()=>{
    const previous=requests.length
    const task=await prepare('printf "a"\n  printf "b"')
    const {r,dir,id}=task
    assert.equal(r.agent,agent);assert.equal(r.wait,undefined);assert.equal(r.questions.length,1)
    const prompt=r.questions[0]
    assert.equal(prompt.intent.kind,'approval');assert.equal(prompt.intent.remember,undefined)
    assert.equal(prompt.id,id);assert.match(prompt.question,/只读检查/);assert.ok(prompt.question.includes('printf "a"\n  printf "b"'))
    assert.equal(prompt.header,'Root 桥 · 权限申请')
    assert.match(prompt.detail,/\d{2}:\d{2}:\d{2} 前有效 · 超时不执行/)
    assert.ok(prompt.intent.display.detail.zh.includes(prompt.detail))
    assert.deepEqual(prompt.options.map(i=>i.label),['拒绝','允许本次'])
    assert.equal(hooks['root-status']().open,'panel:root-review')
    assert.match(display(hooks.strip).text,/待确认/)
    const card=display(sheet.data)
    assert.ok(card.seconds>0 && card.seconds<=120)
    assert.match(card.detail,/只读检查/);assert.ok(!card.detail.includes(id.slice(-8)))
    await sleep(300);assert.equal(requests.length-previous,1)
    task.reply(); await tick(()=>r.signal.aborted)
    assert.equal(fs.readFileSync(dir+'approve','utf8'),task.digest)
    assert.equal(hooks['root-status']().open,'panel:root-panel')
    assert.equal(q.decide(id,'deny',task.digest),false)
  })
  await t.test('direct refusal cannot be replaced by an approval',async()=>{
    const j=await prepare();j.reply({selected:['拒绝']});await tick(()=>j.r.signal.aborted)
    assert.ok(fs.existsSync(j.dir+'deny'));assert.ok(!fs.existsSync(j.dir+'approve'))
    assert.equal(q.decide(j.id,'approve',j.digest),false)
  })
  await t.test('unrecognized, stale and ambiguous answers never grant',async()=>{
    for(const a of [{id:'old'},{selected:[]},{selected:['允许本次','拒绝']},{custom:'yes'},{selected:['yes']}]){
      const j=await prepare();j.reply(a);await tick(()=>j.r.signal.aborted)
      assert.equal(fs.existsSync(j.dir+'approve'),false)
    }
  })
  await t.test('expiry, changed command and abort reject late answers',async()=>{
    for(const mutate of [j=>j.setTime(now()-120), j=>fs.writeFileSync(j.dir+'command','changed'), j=>j.ctrl.abort()]){
      const j=await prepare();mutate(j);j.reply();await tick(()=>j.r.signal.aborted)
      assert.equal(fs.existsSync(j.dir+'approve'),false)
    }
    assert.equal(q.remaining({state:'waiting_approval',time:100},219999),1)
    assert.equal(q.remaining({state:'waiting_approval',time:100},220000),0)
  })
  await t.test('long command requires full sheet; old sheet cannot act on next job',async()=>{
    const cmd='x'.repeat(8192); const j=await prepare(cmd)
    assert.equal(j.r.questions[0].intent,undefined)
    const card=display(sheet.data);assert.ok(card.detail.includes(cmd))
    const value=card.operations.find(i=>i.action.id==='approve').action.args
    j.reply();await tick(()=>j.r.signal.aborted);assert.equal(fs.existsSync(j.dir+'approve'),false)
    const second=await prepare()
    assert.match(sheet.actions.approve({}, {value}).toast,/变化/)
    const current=display(sheet.data).operations.find(i=>i.action.id==='deny').action.args
    assert.match(sheet.actions.deny({}, {value:current}).toast,/已提交/)
    second.reply();await sleep(20)
    assert.equal(fs.existsSync(second.dir+'approve'),false)
  })
  await t.test('no provider leaves manual approval available',async()=>{
    answerer=undefined
    const j=await prepare('printf sample',false)
    const card=display(sheet.data);const value=card.operations.find(i=>i.action.id==='approve').action.args
    assert.match(sheet.actions.approve({}, {value}).toast,/已提交/)
    assert.ok(fs.existsSync(j.dir+'approve'));answerer=interactive
  })
  await t.test('one clean card after 8 seconds and through expiry; late approval ignored',async t=>{
    const clock=t.mock.timers
    clock.enable({apis:['setTimeout','Date'],now:Date.now()})
    const j=await prepare('id',false)
    const start=requests.length
    clock.tick(250)
    const card=requests[start]
    assert.equal(card.questions[0].intent.kind,'approval')
    assert.equal(card.questions[0].question,'允许本次 Root 操作吗？\n\n请求目的\n只读检查\n\n执行命令\nid')
    for (let i=0;i<119;i++) {
      clock.tick(1000)
      if (i%15===0) status(j.id)
      assert.equal(requests.length,start+1)
      if(i===9) assert.equal(card.signal.aborted,false)
    }
    clock.tick(1000);assert.equal(requests.length,start+1);assert.equal(card.signal.aborted,true)
    card.resolve({answers:[{id:j.id,selected:['允许本次']}]});await Promise.resolve()
    assert.ok(!fs.existsSync(j.dir+'approve')&&!fs.existsSync(j.dir+'deny'))
  })
  await t.test('early decisions, cancellation, stale state and long command suppress extra notice',async t=>{
    const clock=t.mock.timers
    clock.enable({apis:['setTimeout','Date'],now:Date.now()})
    for(const mode of ['允许本次','拒绝','cancel','expired','changed','long','almost']){
      const n=requests.length
      const j=await prepare(mode==='long'?'x'.repeat(8192):'printf sample',false)
      if(mode==='almost') j.setTime(now()-108)
      clock.tick(250)
      const card=requests[n]
      if(mode==='cancel') j.ctrl.abort()
      if(mode==='changed') status('-')
      if(mode==='expired') j.setTime(now()-120)
      if(['允许本次','拒绝'].includes(mode)) card.resolve({answers:[{id:j.id,selected:[mode]}]})
      await Promise.resolve();clock.tick(8500)
      assert.equal(requests.length,n+1,mode)
      j.ctrl.abort();assert.equal(card.signal.aborted,true)
    }
  })
  await t.test('tab markers only affect display and invisible controls are rejected',async()=>{
    const cmd='printf a\n\tprintf "b"'
    const j=await prepare(cmd)
    assert.ok(j.r.questions[0].question.includes('⇥printf "b"'))
    assert.equal(q.reviewText(q.inspectJob(j.id)),cmd)
    j.reply({selected:['拒绝']});await tick(()=>j.r.signal.aborted)
    for (const text of ['a\u2028b','a\u0085b','a\t⇥b','a\u202eb']) assert.throws(()=>q.submit(text,1000),/不可显示/)
  })
  const main = panels['root-panel']
  const register = (id,origin) => {
    const a={id,session:{id,header:{origin}}}; agents.set(id,a);return a
  }
  const choose = async (caller,cmd,label) => {
    const j=await prepare(cmd,true,caller)
    const p=j.r.questions[0]
    assert.deepEqual(p.options.map(x=>x.label),['拒绝','允许本次','会话授权','会话拒绝'])
    assert.deepEqual(p.intent.remember,{approve:'会话授权',reject:'会话拒绝'})
    assert.match(p.detail,/本会话/);assert.equal(j.r.wait,undefined)
    j.reply({selected:[label]});await tick(()=>j.r.signal.aborted)
    return j
  }
  const reuse = async (caller,cmd,marker) => {
    const n=requests.length
    const j=await prepare(cmd,false,caller)
    await tick(()=>fs.existsSync(j.dir+marker));assert.equal(requests.length,n)
    if(marker==='approve') assert.equal(fs.readFileSync(j.dir+marker,'utf8'),j.digest)
    else assert.equal(fs.existsSync(j.dir+'approve'),false)
  }
  await t.test('exact query only, current chat, strip and revoke',async()=>{
    const a=register('A'), b=register('B'),scope={sessionId:a.id}
    await choose(a,'id','会话授权');await reuse(a,'id','approve')
    status('-');assert.match(display(hooks.strip,scope).text,/授1/)
    assert.equal(display(main.data,scope).sessionRules[0].subtitle,'id')
    assert.doesNotMatch(display(hooks.strip,{sessionId:b.id}).text,/授1/)
    await choose(b,'id','拒绝');await choose(a,'id -u','允许本次')
    await choose(a,'id -u','拒绝')
    main.actions.revokeSession({sessionId:b.id});await reuse(a,'id','approve')
    assert.match(main.actions.revokeSession(scope).toast,/已撤销/)
    await choose(a,'id','拒绝')
  })
  await t.test('session refusal stays specific and revocable',async()=>{
    const a=register('deny-chat')
    await choose(a,'uptime','会话拒绝');await reuse(a,'uptime','deny')
    await choose(a,'uname -m','允许本次')
    main.actions.revokeSession({sessionId:a.id});await choose(a,'uptime','允许本次')
  })
  await t.test('unlisted inputs cannot create a session choice',async()=>{
    const a=register('limited')
    await choose(a,'id','会话授权')
    for(const cmd of ['id ', 'id\n', 'id; printf x','id > result','id | cat','uname -a','echo id']){
      const j=await prepare(cmd,true,a)
      const p=j.r.questions[0];assert.equal(p.intent.remember,undefined);assert.equal(p.options.length,2)
      j.reply({selected:['会话授权']});await tick(()=>j.r.signal.aborted)
      assert.ok(!fs.existsSync(j.dir+'approve'))
    }
  })
  await t.test('sheet grants only for verified owner and same snapshot',async()=>{
    const a=register('sheet-owner'),scope={sessionId:a.id}
    const j=await prepare('uname -r',true,a)
    const sheetData=display(sheet.data,scope)
    assert.equal(sheetData.operations.length,4);assert.equal(display(sheet.data,{}).operations.length,2)
    assert.deepEqual(sheetData.content.slice(2,4).map(row=>row.items.length),[2,2])
    const value=sheetData.operations.find(x=>x.action.id==='sessionAllow').action.args
    sheet.actions.sessionAllow({sessionId:'A'},{value});assert.ok(!fs.existsSync(j.dir+'approve'))
    sheet.actions.sessionAllow(scope,{value:{...value,time:value.time+1}});assert.ok(!fs.existsSync(j.dir+'approve'))
    assert.match(sheet.actions.sessionAllow(scope,{value}).toast,/已提交/)
    assert.ok(j.r.signal.aborted);await reuse(a,'uname -r','approve')
    const k=await prepare('id -g',true,a);main.actions.open(scope,{value:{id:k.id}})
    const denial=display(main.data,scope).operations.find(x=>x.action.id==='sessionDeny').action.args
    assert.match(main.actions.sessionDeny(scope,{value:denial}).toast,/已提交/)
    await reuse(a,'id -g','deny')
  })
  await t.test('session disposal, replacement and subagents never inherit',async()=>{
    const a=register('lifetime');await choose(a,'id','会话授权')
    hooks['agent/disposed']({agent:a});await choose(a,'id','会话授权')
    const next=register(a.id);await choose(next,'id','会话授权')
    const sub=register('child','subagent');const j=await prepare('id',true,sub)
    assert.equal(j.r.questions[0].intent.remember,undefined);j.ctrl.abort()
    const stale=await prepare('id',true,a);assert.equal(stale.r.questions[0].intent.remember,undefined);stale.ctrl.abort()
    next.session={...next.session};await choose(next,'id','拒绝')
  })
  await t.test('revocation invalidates pending choices and plugin reload clears memory',async()=>{
    const a=register('restart');await choose(a,'id','会话授权')
    const j=await prepare('uptime',true,a)
    main.actions.revokeSession({sessionId:a.id});j.reply({selected:['会话授权']})
    await tick(()=>j.r.signal.aborted);assert.ok(!fs.existsSync(j.dir+'approve'))
    await choose(a,'uptime','会话授权');dispose();apply(ctx);await choose(a,'uptime','拒绝')
  })
  await t.test('plugin teardown withdraws outstanding prompt',async()=>{
    const j=await prepare();dispose();assert.equal(j.r.signal.aborted,true);j.reply();await sleep(10)
    assert.equal(fs.existsSync(j.dir+'approve'),false)
  })
})
