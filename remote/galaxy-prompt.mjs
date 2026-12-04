import {readFile,appendFile} from 'node:fs/promises'
import {homedir} from 'node:os'
import {join} from 'node:path'
import {createHash} from 'node:crypto'
import {galaxyRequest} from './galaxy-worker.mjs'

const internal=/^\s*[</]|<task-notification>|\[SYSTEM NOTIFICATION/i
const failed='银河大脑本次未提供可校验的 Skill 上下文。不得把本地缓存视为大脑当前决策，也不要声称本轮已加载成功。'

/** Adapt a prompt lifecycle event to native, freshly checked brain context. */
export async function promptContext(input,options={}) {
  if(input?.hook_event_name!=='UserPromptSubmit'||typeof input.prompt!=='string'||internal.test(input.prompt)||input.prompt.trim().length<4)return null
  const start=Date.now(),stateFile=options.stateFile||join(homedir(),'.galaxy-link','window-galaxy-skills.json')
  const session=createHash('sha256').update(String(input.session_id||'')).digest('hex').slice(0,12)
  let status='unavailable',skills=[],context=failed
  try {
    const config=options.config||JSON.parse(await readFile(stateFile,'utf8'))
    if(config.role!=='window')throw new Error('Use a paired window')
    const selection={platform:process.platform,scope:'machine',environment:process.platform==='win32'?'windows/node':process.platform+'/node',
      scene:'',project:'',...(config.prompt_context||{}),...(options.context||{})}
    const result=await (options.request||galaxyRequest)(config,'/v1/windows/tasks',{
      operation:'skill-context',query:input.prompt.slice(0,1200),context:selection})
    if(result?.schema_version!==1||!['matched','knowledge_only','no_match'].includes(result.status)
      ||!Array.isArray(result.skills)||result.skills.length>2||typeof result.additional_context!=='string'||result.additional_context.length>6000
      ||result.skills.some(s=>typeof s.id!=='string'||!/^exec-/.test(s.id)||!/^[a-f0-9]{64}$/.test(s.release)))throw new Error('Invalid context response')
    status=result.status;skills=result.skills.map(s=>({id:s.id,release:s.release,experience_version:s.experience_version,definition_version:s.definition_version}))
    context=result.additional_context
    if(status==='matched')context+='\n\n本机通用窗口入口：'+join(homedir(),'.galaxy-link','galaxy-window.mjs')+'；配对状态文件：'+stateFile+'。这些路径是当前接入参数，不是执行授权。'
  } catch { /* Never reuse a stale local skill on failure. */ }
  const row={at:new Date().toISOString(),event:'UserPromptSubmit',session,status,skills,elapsed_ms:Date.now()-start}
  try {
    if(options.audit)await options.audit(row)
    else await appendFile(join(homedir(),'.codex','galaxy','prompt-context.log'),JSON.stringify(row)+'\n',{mode:0o600})
  } catch { /* Audit failure must not expose prompt or credentials. */ }
  return context?{hookSpecificOutput:{hookEventName:'UserPromptSubmit',additionalContext:context}}:null
}
