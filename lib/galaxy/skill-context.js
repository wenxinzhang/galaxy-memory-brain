import {openGalaxy} from './index.js'
import {loadConfig} from './config.js'
import {createLlm} from './llm.js'
import {settled} from './lifecycle.js'

const safe=note=>note?.status==='active' && note.meta?.sensitive!==true && note.meta?.local_only!==true
const empty=()=>({schema_version:1,status:'no_match',skills:[],additional_context:''})
const fail=message=>{throw Object.assign(new Error(message),{status:400})}

/** Load a bounded, current skill context through the existing semantic recall pipeline. */
export function createSkillContext({vault,skills,recall,timeoutMs=2500,maxChars=5200}={}) {
  let galaxy,closed=false
  async function retrieve(query,context) {
    if(recall)return recall(query,context)
    if(!galaxy){const config=loadConfig({vault});galaxy=openGalaxy({vault,llm:createLlm({...config,embedTimeoutMs:1500})})}
    await galaxy.store.sync(galaxy.vault,null)
    return galaxy.recall.recall(query,{...context,k:8,kinds:['experience','principle','decision'],includeCandidates:false,log:false})
  }
  async function load(query,context) {
    if(closed)throw new Error('Skill context is closed')
    if(typeof query!=='string'||Buffer.byteLength(query)>8000)fail('invalid skill query')
    const available=new Map(skills.list(context).map(item=>[item.id,item]))
    if(query.trim().length<4||/^\s*[</]/.test(query))return empty()
    let timer
    const result=await Promise.race([retrieve(query,context),new Promise((_,reject)=>{
      timer=setTimeout(()=>reject(Object.assign(new Error('skill recall timed out'),{status:503})),timeoutMs)
    })]).finally(()=>clearTimeout(timer))
    if(closed)return empty()
    const hits=(result.hits||[]).filter(hit=>safe(hit.note)&&settled(hit))
    const selected=[],parts=[]
    const knowledge=[...(result.hard||[]).filter(safe),...hits.filter(h=>h.note.kind!=='experience').map(h=>h.note)]
    const brief=[...new Map(knowledge.map(n=>[n.id,n])).values()].slice(0,5).map(n=>{
      const sections=n.sections||{}
      return '- '+n.id+'：'+String(sections['原则']||sections['决定']||sections._lead||n.title).replace(/\s+/g,' ').slice(0,150)
    }).join('\n')
    if(brief)parts.push('# 银河大脑相关知识\n参考资料需结合当前任务与宿主权限使用。\n'+brief)
    for(const hit of hits) {
      if(selected.length>=2)break
      const prior=available.get(hit.note.id)
      if(!prior)continue
      let bundle
      try{bundle=skills.bundle(prior.id,context)}catch(error){if(error.status===409)continue;throw error}
      if(bundle.release!==prior.release)continue
      const checked=skills.check(bundle.id,bundle.release,context)
      if(checked.status!=='current'||checked.release!==bundle.release)continue
      const manifest={id:bundle.id,release:bundle.release,context:bundle.context,experience_version:bundle.experience_version,
        definition_version:bundle.definition_version}
      const block='# 银河大脑已校验 Skill：'+bundle.name+'\n以下为本次提问按语义召回的内联快照，不会自行派发任务。内联清单替代读取本地 galaxy-install.json；所需窗口适配器与状态文件由接入端提供。执行前仍需核对当前 release。\n'
        +'内联清单：'+JSON.stringify(manifest)+'\n\n'+bundle.files['SKILL.md']
        +'\n\nreferences/source.json（内联）：\n'+bundle.files['references/source.json']
      if(parts.join('\n\n').length+block.length>maxChars)continue
      parts.push(block);selected.push({...manifest,name:bundle.name})
    }
    // Re-check after the full selection pass: a later lookup may have observed a new revision.
    if(selected.some(s=>{const c=skills.check(s.id,s.release,context);return c.status!=='current'||c.release!==s.release}))return empty()
    return {schema_version:1,status:selected.length?'matched':parts.length?'knowledge_only':'no_match',skills:selected,
      checked_at:new Date().toISOString(),additional_context:parts.join('\n\n')}
  }
  return {load,close(){closed=true;galaxy?.close()}}
}
