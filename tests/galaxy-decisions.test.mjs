import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp, mkdir, writeFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { openLinkStore } from '../lib/galaxy/link.js'
import { execute } from '../remote/galaxy-worker.mjs'
import { openGalaxy } from '../lib/galaxy/index.js'
import { createDecisionProvider } from '../lib/galaxy/decision-provider.js'
import { openVault } from '../lib/galaxy/vault.js'
import { actionContracts } from '../lib/galaxy/actions.js'
import { DatabaseSync } from 'node:sqlite'

test('the real context builder excludes sensitive cards and notices a cited experience becoming invalid', async t => {
  const root=await mkdtemp(join(tmpdir(),'galaxy-context-'))
  const vault=join(root,'vault'),llm={embed:async()=>{throw new Error('lexical only')}}
  const g=openGalaxy({vault,llm})
  const good=g.vault.create({kind:'experience',title:'文本文件读回验收',meta:{status:'active',verified:true,evidence:['fixture:good']},
    body:'## 情境\n文本文件写入后读回验收\n\n## 教训\n文本文件写入后派发新的读取核对摘要'})
  g.vault.create({kind:'experience',title:'文本文件读回敏感验收',meta:{status:'active',sensitive:true},
    body:'## 情境\n文本文件写入后读回验收\n\n## 教训\nPRIVATE SENSITIVE CARD'})
  g.close()
  const provider=createDecisionProvider({vault,llm})
  t.after(async()=>{provider.close();await rm(root,{recursive:true,force:true})})
  const context=await provider.buildContext({request:{goal:'文本文件读回验收',environment:'',scene:'',project:'',constraints:{}},
    identity:{version:'fixture',soul:'brain',user:'owner'},workers:[],contracts:actionContracts()})
  assert.ok(context.knowledge.some(n=>n.id===good.id))
  assert.equal(JSON.stringify(context).includes('PRIVATE SENSITIVE CARD'),false)
  assert.equal(provider.isContextValid(context,[good.id]),true)
  openVault(vault).updateMeta(good.path,{status:'needs_review'})
  assert.equal(provider.isContextValid(context,[good.id]),false)
})

async function fixture(t, generate) {
  const root = await mkdtemp(join(tmpdir(), 'galaxy-decisions-'))
  const identity = join(root, 'identity')
  await mkdir(identity)
  await writeFile(join(identity, 'soul.md'), 'Original brain identity')
  await writeFile(join(identity, 'user.md'), 'Owner prefers checked results')
  const contexts = []
  const provider = {
    async buildContext(input) { const c = { ...input, knowledge: [{ id: 'exp-known', version: 1, hash: 'known' }] }; contexts.push(c); return c },
    generate,
  }
  const options={ identityDirectory: identity, decisionProvider: provider }
  let store = openLinkStore(join(root, 'link.db'), options)
  t.after(async () => { store.close(); await rm(root, { recursive: true, force: true }) })
  const worker = store.pair({ invite: store.invite(), name: 'body', platform: process.platform,
    capabilities: ['file.read', 'file.write'] })
  const next = async () => { const job = store.claim(worker.id); assert.ok(job); store.report(worker.id, job.id, await execute(root, job)) }
  return { root, identity, store, worker, contexts, next, reopen(){store.close();store=openLinkStore(join(root,'link.db'),options);return store} }
}

test('the central decision freezes identity, cites known experience and advances only after accepted receipts', async t => {
  const { store, worker, contexts, identity, next } = await fixture(t, async () => ({ status: 'ready',
    reason: 'Use the checked file procedure', used_knowledge: ['exp-known'], steps: [
      { kind: 'file_target', path: 'first.txt', text: 'FIRST PRIVATE' },
      { kind: 'file_target', path: 'second.txt', text: 'SECOND PRIVATE' },
    ] }))
  assert.equal(typeof store.submitDecision, 'function')
  const id = store.submitDecision({ goal: 'Create two checked files', mode: 'execute', request_key: 'decision-one',
    environment: 'test', constraints: { targets: ['first.txt', 'second.txt'], worker: worker.id } })
  assert.equal(store.decisionStatus(id).status, 'planning')
  await writeFile(join(identity, 'soul.md'), 'Changed identity after submission')
  await store.pumpDecisions()
  let state = store.decisionStatus(id)
  assert.equal(contexts[0].identity.soul, 'Original brain identity')
  assert.equal(state.status, 'running')
  assert.ok(state.steps[0].task)
  assert.equal(state.steps[1].task, null)
  assert.equal(store.missionStatus(state.steps[0].task).identity.version, state.identity_version)
  assert.equal(JSON.stringify(state).includes('FIRST PRIVATE'), false)
  for (let i = 0; i < 3; i++) await next()
  await store.pumpDecisions()
  state = store.decisionStatus(id)
  assert.ok(state.steps[0].receipt_id)
  assert.ok(state.steps[1].task)
  for (let i = 0; i < 3; i++) await next()
  await store.pumpDecisions()
  state = store.decisionStatus(id)
  assert.equal(state.status, 'completed')
  assert.ok(state.steps.every(step => step.receipt_id))
  assert.deepEqual(state.used_knowledge, ['exp-known'])
})

test('unknown execution stops the sequence and model review cannot replay its write', async t => {
  const { root, store, worker, next } = await fixture(t, async (_context,{kind}) => kind==='advice'
    ? {next:'inspect',reason:'Resolve the original result before doing anything else'}
    : {status:'ready',reason:'One target',used_knowledge:[],steps:[{kind:'file_target',path:'unknown.txt',text:'target'}]})
  const id=store.submitDecision({goal:'Write a checked file',mode:'execute',request_key:'unknown-one',constraints:{worker:worker.id}})
  await store.pumpDecisions();await next()
  const write=store.claim(worker.id)
  await execute(root,write)
  store.review(write.id)
  await store.pumpDecisions()
  const state=store.decisionStatus(id)
  assert.equal(state.status,'needs_review')
  assert.ok(state.review,'a model review should be retained')
  assert.equal(state.review.response.next,'inspect')
  assert.equal(store.claim(worker.id),null)
  assert.equal(typeof store.continueDecision,'function')
  assert.throws(()=>store.continueDecision(id,'try again'),/unknown|unfinished/)
})

test('plan mode stays read-only until an explicit run uses the saved plan', async t => {
  const { store, worker } = await fixture(t, async () => ({status:'ready',reason:'A bounded target',used_knowledge:[],
    steps:[{kind:'file_target',path:'draft.txt',text:'draft'}]}))
  const input={goal:'Draft one file',request_key:'plan-only',constraints:{targets:['draft.txt'],worker:worker.id}}
  const id=store.submitDecision(input)
  assert.equal(store.submitDecision(input),id)
  await store.pumpDecisions()
  assert.equal(store.decisionStatus(id).status,'ready')
  assert.equal(store.claim(worker.id),null)
  assert.equal(typeof store.runDecision,'function')
  store.runDecision(id)
  await store.pumpDecisions()
  assert.ok(store.decisionStatus(id).steps[0].task)
})

test('invalid model capabilities, fabricated references and out-of-bounds targets never reach a body', async t => {
  const responses=[
    {status:'ready',reason:'bad action',used_knowledge:[],steps:[{kind:'shell',command:'not allowed'}]},
    {status:'ready',reason:'bad source',used_knowledge:['made-up'],steps:[{kind:'file_target',path:'allowed.txt',text:'x'}]},
    {status:'ready',reason:'bad target',used_knowledge:[],steps:[{kind:'file_target',path:'other.txt',text:'x'}]},
  ]
  for(const [index,response] of responses.entries()) {
    const {store,worker}=await fixture(t,async()=>response)
    const id=store.submitDecision({goal:'One bounded file',mode:'execute',request_key:'invalid-'+index,constraints:{targets:['allowed.txt'],worker:worker.id}})
    await store.pumpDecisions()
    assert.equal(store.decisionStatus(id).status,'needs_input')
    assert.ok(store.decisionStatus(id).failure?.code,'a rejected model plan needs an inspectable failure code')
    assert.equal(store.claim(worker.id),null)
    assert.deepEqual(store.decisionStatus(id).steps,[])
  }
})

test('model latency does not hold the SQLite transaction or duplicate a stable request', async t => {
  let release, calls=0
  const gate=new Promise(resolve=>{release=resolve})
  const {store,worker}=await fixture(t,async()=>{calls++;await gate;return {status:'needs_input',reason:'Need complete target text',used_knowledge:[],steps:[]}})
  const input={goal:'Need a concrete target',mode:'plan',request_key:'slow-one',constraints:{worker:worker.id}}
  const id=store.submitDecision(input)
  const running=store.pumpDecisions()
  try {
    await new Promise(resolve=>setImmediate(resolve))
    assert.equal(store.decisionStatus(id).status,'planning')
    assert.equal(store.submitDecision(input),id)
    assert.doesNotThrow(()=>store.pair({invite:store.invite(),name:'another-body',platform:process.platform,capabilities:['file.read']}))
    await store.pumpDecisions()
    assert.equal(calls,1)
  } finally {release();await running}
  assert.equal(store.decisionStatus(id).status,'needs_input')
})

test('restart reclaims an expired model lease and never dispatches an accepted step twice', async t => {
  let calls=0
  const f=await fixture(t,async()=>{calls++;return {status:'ready',reason:'Two targets',used_knowledge:[],steps:[
    {kind:'file_target',path:'restart-one.txt',text:'one'},{kind:'file_target',path:'restart-two.txt',text:'two'}]}})
  let store=f.store
  const id=store.submitDecision({goal:'Two targets',mode:'execute',request_key:'restart',constraints:{worker:f.worker.id}})
  const db=new DatabaseSync(join(f.root,'link.db'))
  db.prepare("UPDATE brain_decision_revisions SET status='generating',lease='expired-process',lease_until=0 WHERE decision=?").run(id);db.close()
  store=f.reopen();await store.pumpDecisions()
  const firstTask=store.decisionStatus(id).steps[0].task
  for(let i=0;i<3;i++) await f.next()
  store=f.reopen();await store.pumpDecisions()
  assert.equal(calls,1)
  const current=store.decisionStatus(id)
  assert.equal(current.steps[0].task,firstTask)
  assert.equal(current.steps[0].status,'completed')
  assert.ok(current.steps[1].task)
  assert.equal(current.history.filter(e=>e.event==='step_dispatched'&&e.payload.position===0).length,1)
})

test('different app windows share one decision and revocation blocks further access', async t => {
  const {store,worker}=await fixture(t,async()=>({status:'ready',reason:'Concrete target',used_knowledge:[],
    steps:[{kind:'file_target',path:'shared.txt',text:'shared'}]}))
  const first=store.pairWindow({invite:store.invite('window'),app:'future-app-a',name:'first'})
  const second=store.pairWindow({invite:store.invite('window'),app:'future-app-b',name:'second'})
  const {decision}=store.windowTasks(first.token,{operation:'decide',goal:'Shared target',request_key:'shared',constraints:{worker:worker.id}})
  await store.pumpDecisions()
  assert.equal(store.windowTasks(second.token,{operation:'decision-status',decision}).status,'ready')
  store.windowTasks(second.token,{operation:'decision-run',decision})
  await store.pumpDecisions()
  assert.equal(store.windowTasks(first.token,{operation:'decision-status',decision}).status,'running')
  assert.ok(store.claim(worker.id))
  store.revokeWindow(second.id)
  assert.throws(()=>store.windowTasks(second.token,{operation:'decision-status',decision}),/authorization/)
})

test('Windows path aliases cannot cause duplicate target writes in a plan', async t => {
  const {store,worker}=await fixture(t,async()=>({status:'ready',reason:'alias',used_knowledge:[],steps:[
    {kind:'file_target',path:'same.txt',text:'one'},
    {kind:'file_target',path:'SAME.txt',text:'two'}]}))
  const windows=store.pair({invite:store.invite(),name:'Windows',platform:'win32',capabilities:['file.read','file.write']})
  const id=store.submitDecision({goal:'Two aliases',mode:'execute',request_key:'aliases',constraints:{worker:windows.id}})
  await store.pumpDecisions()
  assert.equal(store.decisionStatus(id).status,'needs_input')
  assert.equal(store.claim(worker.id),null)
})

test('failed model review keeps its raw output behind full status', async t => {
  const {root,store,worker,next}=await fixture(t,async(_c,{kind})=>kind==='advice'
    ? {next:'shell',text:'PRIVATE_REVIEW_RAW'}
    : {status:'ready',reason:'target',used_knowledge:[],steps:[{kind:'file_target',path:'review.txt',text:'x'}]})
  const id=store.submitDecision({goal:'One target',mode:'execute',request_key:'private-review',constraints:{worker:worker.id}})
  await store.pumpDecisions();await next()
  const write=store.claim(worker.id);await execute(root,write);store.review(write.id)
  await store.pumpDecisions()
  assert.equal(store.decisionStatus(id).review.status,'model_error')
  assert.equal(JSON.stringify(store.decisionStatus(id)).includes('PRIVATE_REVIEW_RAW'),false)
  assert.equal(JSON.stringify(store.decisionStatus(id,true)).includes('PRIVATE_REVIEW_RAW'),true)
})

test('known failure requires explicit continuation and replanning cannot replay an accepted target', async t => {
  let plans=0
  const {store,worker,next,contexts}=await fixture(t,async(_c,{kind})=>{
    if(kind==='advice') return {next:'request_input',reason:'Resolve failed inspection'}
    plans++
    return {status:'ready',reason:'target',used_knowledge:[],steps:plans===1
      ? [{kind:'file_target',path:'done.txt',text:'done'},{kind:'file_target',path:'failed.txt',text:'retry'}]
      : [{kind:'file_target',path:'done.txt',text:'replay'}]}
  })
  const id=store.submitDecision({goal:'Two targets',mode:'execute',request_key:'failure-resume',constraints:{worker:worker.id}})
  await store.pumpDecisions();for(let i=0;i<3;i++) await next();await store.pumpDecisions()
  const read=store.claim(worker.id);store.report(worker.id,read.id,{ok:false,error:'EACCES'})
  await store.pumpDecisions()
  assert.equal(store.decisionStatus(id).status,'needs_review')
  assert.equal(store.claim(worker.id),null)
  store.continueDecision(id,'Correct permissions then retry the remaining target')
  await store.pumpDecisions()
  assert.equal(contexts.at(-1).completed[0].path,'done.txt')
  assert.equal(contexts.at(-1).feedback.outcome,'failure')
  assert.equal(store.decisionStatus(id).revision,2)
  assert.equal(store.decisionStatus(id).status,'needs_input')
  assert.equal(store.claim(worker.id),null)
})
