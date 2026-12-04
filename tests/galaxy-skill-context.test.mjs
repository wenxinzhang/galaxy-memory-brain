import test from 'node:test'
import assert from 'node:assert/strict'

test('semantic matches load only freshly checked skills and preserve current knowledge context',async()=>{
  const {createSkillContext}=await import('../lib/galaxy/skill-context.js')
  const context={platform:'win32',scope:'machine',environment:'windows/node',scene:'file',project:''}
  const release='a'.repeat(64),calls=[]
  const bundle={id:'exec-known',name:'galaxy-fixture',release,context,experience_version:7,definition_version:1,
    files:{'SKILL.md':'# Checked procedure\nDo read, write, new read.',
      'references/source.json':JSON.stringify({id:'exec-known',cases:[{receipt_id:'review-known'}]})}}
  const skills={list:()=>[{id:bundle.id,release}],bundle:id=>{calls.push(id);return bundle},check:()=>({status:'current',release})}
  const loader=createSkillContext({skills,recall:async()=>({hits:[{note:{id:bundle.id,kind:'experience',status:'active',meta:{},title:'checked',sections:{教训:'Use fresh readback'}},selection:{context_unknown:[],conflicts:[]}}],hard:[]})})
  const result=await loader.load('Create a checked text file',context)
  assert.equal(result.status,'matched')
  assert.equal(result.skills[0].release,release)
  assert.match(result.additional_context,/Checked procedure/)
  assert.match(result.additional_context,/review-known/)
  assert.equal(calls.length,1)
  loader.close()
})

test('unrelated, sensitive and changing sources never inject stale skills and timeout is bounded',async()=>{
  const {createSkillContext}=await import('../lib/galaxy/skill-context.js')
  let changed=false
  const skills={list:()=>[{id:'exec-known',release:'old'}],bundle:()=>({id:'exec-known',release:'new'}),check:()=>({status:'current',release:'new'})}
  const hit={note:{id:'exec-known',kind:'experience',status:'active',meta:{},title:'fixture'},selection:{context_unknown:[],conflicts:[]}}
  const loader=createSkillContext({skills,recall:async()=>({hits:[hit],hard:[]})})
  assert.equal((await loader.load('Write a file',{})).skills.length,0)
  const timed=createSkillContext({skills,timeoutMs:15,recall:()=>new Promise(()=>{})})
  await assert.rejects(timed.load('Write a file',{}),/timed out/)
  loader.close();timed.close()
})

test('no semantic match or private notes do not load any skill or leak private knowledge',async()=>{
  const {createSkillContext}=await import('../lib/galaxy/skill-context.js')
  let bundles=0
  const privateNote={id:'private-note',kind:'principle',status:'active',meta:{sensitive:true},title:'PRIVATE OWNER INFO'}
  const skills={list:()=>[{id:'eligible',release:'stable'}],bundle:()=>{bundles++;throw new Error('must not load')}}
  const loader=createSkillContext({skills,recall:async()=>({hits:[{note:privateNote,selection:{context_unknown:[],conflicts:[]}}],hard:[privateNote]})})
  const result=await loader.load('Explain tomorrow weather',{})
  assert.equal(result.status,'no_match');assert.equal(result.additional_context,'');assert.equal(bundles,0)
  loader.close()
})
