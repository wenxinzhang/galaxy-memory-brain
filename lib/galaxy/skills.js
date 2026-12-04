import {createHash} from 'node:crypto'
import {openVault} from './vault.js'
import {evaluateKnowledge,scopeMatches,conflictIds} from './lifecycle.js'

const sha=value=>createHash('sha256').update(value).digest('hex')
const json=value=>JSON.stringify(value,null,2)+'\n'

function render(name,exp,source) {
  const d=exp.definition
  return '---\nname: '+name+'\ndescription: '+JSON.stringify(d.title+'。适用于 '+exp.platform+' / '+exp.scope+' 上目标正文明确的文本文件任务，写入后需另行读回验收。')+'\n---\n\n# '+d.title
    +'\n\n使用前通过已配对通用窗口的 skill-check 检查当前 release；仅 current 可用。将 galaxy-install.json 中的 id、release 与 context 传入检查。无法连接或已失效时停止沿用此快照，向大脑获取当前可用方法。宿主权限和当前用户授权仍适用。'
    +'\n\n调用形式：`node galaxy-window.mjs skill-check <窗口状态文件> <经验ID> <release> <context JSON>`。技能不是新的执行权限；目标交给通用窗口 decide，结果通过 decision-status 和验收回执核对。'
    +'\n\n## 场景\n'+d.scenario.situation+'\n\n'+d.lesson
    +'\n\n## 适用条件\n'+d.conditions.requires.map(s=>'- '+s).join('\n')
    +'\n\n## 不适用条件\n'+d.conditions.excludes.map(s=>'- '+s).join('\n')
    +'\n\n## 步骤\n'+d.steps.map((s,i)=>(i+1)+'. '+s.action+'：'+s.instruction).join('\n')
    +'\n\n## 异常处理\n'+d.exceptions.map(s=>'- '+s.signal+'：'+s.next+'（'+s.status+'）').join('\n')
    +'\n\n## 验收\n'+d.verification.criterion+'。'+d.verification.evidence_source+'；此边界不等于独立签名证明。定义中的异常分支未必都已实测。'
    +'\n\n## 例子与来源\n例如在已授权路径写入完整正文 hello：先检查现状，按前置摘要写入，再派发新的读取比对摘要。路径和正文由当前任务提供，不复用历史设备参数。'
    +'\n\n此例仅为使用说明。实际成功案例的验证时间、方法版本和回执 ID 见 [来源](references/source.json)，可由大脑核查；不包含原任务正文、设备地址或主人资料。当前经验版本 '+source.experience_version+'，方法定义版本 '+source.definition_version+'。\n'
}

/** Read-only distribution of currently eligible execution-method snapshots. */
export function openSkills(db,{vault,learning,evidence,requireInput}) {
  function context(input={}) {
    requireInput(input && typeof input==='object' && !Array.isArray(input),'invalid skill context')
    const c={}
    for(const key of ['platform','scope','environment','scene','project']) {
      const value=input[key]??''
      requireInput(typeof value==='string' && Buffer.byteLength(value)<=512,'invalid skill context')
      c[key]=value.trim()
    }
    requireInput(/^[a-z0-9_-]{1,40}$/.test(c.platform) && ['workspace','machine'].includes(c.scope),'skill platform and scope are required')
    return c
  }
  function build(id,c,notes) {
    const exp=learning.list().find(e=>e.id===id)
    const matches=notes.filter(n=>n.id===id)
    const note=matches[0]
    if(!exp||matches.length!==1||note.kind!=='experience'||note.status!=='active'||note.meta.sensitive===true||note.meta.local_only===true) return null
    if(exp.platform!==c.platform||exp.scope!==c.scope||!scopeMatches(note.scope,c.project)) return null
    const valid=evaluateKnowledge(note,c)
    if(!valid.eligible||valid.context_unknown.length||conflictIds(note,notes,c).length) return null
    // This first exporter only packages untouched, owned structured execution exports.
    // Manual edits stay in the vault for review; they are never silently converted into methods.
    const exported=db.prepare('SELECT export_hash FROM learned_methods WHERE id=?').get(id)
    if(note.hash!==exported.export_hash||note.meta.version!==exp.version||note.meta.method_version!==exp.definition_version) return null
    const cases=exp.cases.filter(item=>{
      if(!item.receipt_id||item.definition_version!==exp.definition_version) return false
      const checked=evidence(item.task)
      return checked?.outcome==='success' && checked.learning.eligible && checked.receipt_id===item.receipt_id
        && checked.method?.definition_version===exp.definition_version
    }).slice(0,3).map(item=>({task:item.task,receipt_id:item.receipt_id,verified_at:new Date(item.verified_at).toISOString()}))
    if(!cases.length) return null
    const name='galaxy-'+exp.method.replaceAll('_','-')+'-'+exp.platform+'-'+exp.scope
    const source={schema_version:1,id:exp.id,experience_version:exp.version,definition_version:exp.definition_version,
      definition_hash:exp.definitions.find(d=>d.version===exp.definition_version).definition_hash,
      knowledge_hash:note.hash,context:c,cases}
    const files={'SKILL.md':render(name,exp,source),'references/source.json':json(source)}
    const release=sha(json({name,files}))
    return {schema_version:1,id,name,release,experience_version:exp.version,definition_version:exp.definition_version,
      files,digests:Object.fromEntries(Object.entries(files).map(([path,body])=>[path,sha(body)])),context:c}
  }
  function bundle(id,input) {
    requireInput(typeof id==='string' && /^exec-[a-f0-9]{20}$/.test(id),'invalid skill source')
    requireInput(vault,'skill vault not configured',409)
    const c=context(input),result=build(id,c,openVault(vault).scan())
    requireInput(result,'skill source is unavailable for this context',409)
    return result
  }
  function list(input) {
    requireInput(vault,'skill vault not configured',409)
    const c=context(input),notes=openVault(vault).scan()
    return learning.list().map(e=>build(e.id,c,notes)).filter(Boolean).map(({files,digests,...item})=>item)
  }
  function check(id,release,input) {
    requireInput(typeof release==='string' && /^[a-f0-9]{64}$/.test(release),'invalid skill release')
    try {const current=bundle(id,input);return {id,status:current.release===release?'current':'stale',release:current.release,
      experience_version:current.experience_version,definition_version:current.definition_version}}
    catch(error){if(error.status===409)return {id,status:'unavailable'};throw error}
  }
  return {list,bundle,check}
}
