import test from 'node:test'
import assert from 'node:assert/strict'
import {mkdtemp,rm,readFile,appendFile} from 'node:fs/promises'
import {tmpdir} from 'node:os'
import {join} from 'node:path'
import {openLinkStore} from '../lib/galaxy/link.js'
import {execute} from '../remote/galaxy-worker.mjs'
import {openVault} from '../lib/galaxy/vault.js'
import {DatabaseSync} from 'node:sqlite'

async function fixture(t) {
  const root=await mkdtemp(join(tmpdir(),'galaxy-skills-'))
  const vault=join(root,'vault'),store=openLinkStore(join(root,'link.db'),{skillVault:vault})
  t.after(async()=>{store.close();await rm(root,{recursive:true,force:true})})
  const worker=store.pair({invite:store.invite(),name:'body',platform:process.platform,capabilities:['file.read','file.write']})
  async function learn(path='target.txt') {
    store.submitMission(worker.id,path,'PRIVATE TARGET BODY')
    for(let i=0;i<3;i++){const job=store.claim(worker.id);store.report(worker.id,job.id,await execute(root,job))}
    store.publishExperiences(vault)
  }
  const context={platform:process.platform,scope:'workspace',environment:'test/node',scene:'file',project:''}
  return {root,vault,store,worker,learn,context}
}

test('a portable skill is built from a current method with actual successful receipt provenance',async t=>{
  const {store,learn,context}=await fixture(t)
  assert.equal(typeof store.listSkills,'function')
  assert.deepEqual(store.listSkills(context),[])
  await learn()
  const [item]=store.listSkills(context)
  assert.ok(item.id)
  const bundle=store.skillBundle(item.id,context)
  assert.match(bundle.files['SKILL.md'],/^---\nname: galaxy-/)
  assert.match(bundle.files['SKILL.md'],/## 适用条件/)
  assert.match(bundle.files['SKILL.md'],/result_unknown/)
  const source=JSON.parse(bundle.files['references/source.json'])
  assert.ok(source.cases[0].receipt_id)
  assert.equal(source.definition_version,1)
  assert.equal(JSON.stringify(bundle).includes('PRIVATE TARGET BODY'),false)
  assert.equal(JSON.stringify(bundle).includes(workerSecretMarker),false)
  assert.equal(store.checkSkill(item.id,bundle.release,context).status,'current')
})
const workerSecretMarker='token_digest'

test('new evidence updates a release while withdrawn or human-edited sources become unavailable',async t=>{
  const {store,learn,context,vault}=await fixture(t)
  await learn()
  const [item]=store.listSkills(context),first=store.skillBundle(item.id,context)
  await learn('second.txt')
  const next=store.skillBundle(item.id,context)
  assert.notEqual(next.release,first.release)
  assert.equal(next.experience_version,2)
  assert.equal(next.definition_version,1)
  assert.equal(store.checkSkill(item.id,first.release,context).status,'stale')
  const v=openVault(vault),note=v.scan().find(n=>n.id===item.id)
  v.updateMeta(note.path,{status:'needs_review'})
  assert.deepEqual(store.listSkills(context),[])
  assert.equal(store.checkSkill(item.id,next.release,context).status,'unavailable')
})

test('portable installation verifies bytes, updates owned releases, and preserves local edits',async t=>{
  const {installSkill}=await import('../remote/galaxy-skills.mjs')
  const {store,learn,context,root}=await fixture(t)
  await learn();const [item]=store.listSkills(context)
  const first=store.skillBundle(item.id,context),directory=join(root,'skills')
  const installed=await installSkill(directory,first)
  assert.equal(installed.status,'installed')
  assert.equal(await readFile(join(installed.path,'SKILL.md'),'utf8'),first.files['SKILL.md'])
  assert.equal((await installSkill(directory,first)).status,'unchanged')
  await learn('update.txt');const second=store.skillBundle(item.id,context)
  const updated=await installSkill(directory,second)
  assert.equal(updated.status,'updated')
  assert.equal(await readFile(join(updated.backup,'SKILL.md'),'utf8'),first.files['SKILL.md'])
  await appendFile(join(updated.path,'SKILL.md'),'\nLOCAL CUSTOMIZATION\n')
  await assert.rejects(installSkill(directory,first),/local changes/)
  assert.match(await readFile(join(updated.path,'SKILL.md'),'utf8'),/LOCAL CUSTOMIZATION/)
  await assert.rejects(installSkill(directory,{...first,files:{...first.files,'../escape':'bad'}}),/invalid skill/)
})

test('arbitrary application windows share current skill releases and revoked windows cannot read them',async t=>{
  const {store,learn,context}=await fixture(t);await learn()
  const a=store.pairWindow({invite:store.invite('window'),app:'future-app-a',name:'A'})
  const b=store.pairWindow({invite:store.invite('window'),app:'future-app-b',name:'B'})
  const [item]=store.windowTasks(a.token,{operation:'skills',context}).skills
  const bundle=store.windowTasks(b.token,{operation:'skill',id:item.id,context})
  assert.equal(bundle.release,item.release)
  assert.equal(store.windowTasks(a.token,{operation:'skill-check',id:item.id,release:bundle.release,context}).status,'current')
  store.revokeWindow(b.id)
  assert.throws(()=>store.windowTasks(b.token,{operation:'skill',id:item.id,context}),/authorization/)
})

test('wrong environment, conflicts, sensitive content and missing or stale receipts never publish a skill',async t=>{
  const {store,learn,context,vault,root}=await fixture(t);await learn()
  const [item]=store.listSkills(context)
  assert.deepEqual(store.listSkills({...context,platform:'different-platform'}),[])
  assert.deepEqual(store.listSkills({...context,scope:'machine'}),[])
  const v=openVault(vault),note=v.scan().find(n=>n.id===item.id)
  v.create({kind:'experience',title:'Conflicting method',meta:{status:'active',conflicts_with:[item.id]},body:'Do not use old method'})
  assert.deepEqual(store.listSkills(context),[])
  const conflict=v.scan().find(n=>n.id!==item.id);v.updateMeta(conflict.path,{status:'archived'})
  assert.equal(store.listSkills(context).length,1)
  const db=new DatabaseSync(join(root,'link.db'))
  const receipt=db.prepare('SELECT * FROM learned_case_receipts').get()
  db.prepare('DELETE FROM learned_case_receipts').run()
  assert.deepEqual(store.listSkills(context),[])
  db.prepare('INSERT INTO learned_case_receipts VALUES (?,?)').run(receipt.mission,receipt.receipt_id)
  const binding=db.prepare('SELECT * FROM mission_method_bindings').get()
  db.prepare('DELETE FROM mission_method_bindings').run()
  assert.deepEqual(store.listSkills(context),[])
  db.prepare('INSERT INTO mission_method_bindings VALUES (?,?,?)').run(binding.mission,binding.method,binding.definition_version)
  db.close()
  assert.equal(store.listSkills(context).length,1)
  v.updateMeta(note.path,{sensitive:true})
  assert.deepEqual(store.listSkills(context),[])
})
