import test from 'node:test'
import assert from 'node:assert/strict'

test('the prompt adapter uses the paired native window and returns Codex context without executing tasks',async()=>{
  const {promptContext}=await import('../remote/galaxy-prompt.mjs')
  const requests=[],audit=[]
  const response={schema_version:1,status:'matched',skills:[{id:'exec-known',release:'a'.repeat(64)}],additional_context:'CHECKED INLINE SKILL'}
  const output=await promptContext({hook_event_name:'UserPromptSubmit',session_id:'session-example',prompt:'Create a checked text file'},
    {config:{role:'window',token:'PRIVATE TOKEN'},request:async(config,path,input)=>{requests.push(input);return response},audit:row=>audit.push(row)})
  assert.equal(output.hookSpecificOutput.hookEventName,'UserPromptSubmit')
  assert.match(output.hookSpecificOutput.additionalContext,/CHECKED INLINE SKILL/)
  assert.equal(requests[0].operation,'skill-context')
  assert.equal(JSON.stringify(audit).includes('Create a checked text file'),false)
  assert.equal(JSON.stringify(audit).includes('PRIVATE TOKEN'),false)
  assert.equal(audit[0].status,'matched')
})

test('prompt adapter ignores internal events and reports unavailable instead of replaying a local cached skill',async()=>{
  const {promptContext}=await import('../remote/galaxy-prompt.mjs')
  let calls=0;const rows=[]
  const options={config:{role:'window'},request:async()=>{calls++;throw new Error('PRIVATE ERROR')},audit:r=>rows.push(r)}
  assert.equal(await promptContext({hook_event_name:'SessionEnd',prompt:'ignored'},options),null)
  assert.equal(await promptContext({hook_event_name:'UserPromptSubmit',prompt:'<environment_context>private</environment_context>'},options),null)
  assert.equal(calls,0)
  const result=await promptContext({hook_event_name:'UserPromptSubmit',prompt:'Create file'},options)
  assert.match(result.hookSpecificOutput.additionalContext,/未提供/)
  assert.equal(JSON.stringify(result).includes('PRIVATE ERROR'),false)
  assert.equal(rows[0].status,'unavailable')
})
