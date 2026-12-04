import { createHash, randomUUID } from 'node:crypto'
import { validateActionTask } from './actions.js'
import { win32, posix } from 'node:path'

const hash = value => createHash('sha256').update(JSON.stringify(value)).digest('hex')
const parse = value => value ? JSON.parse(value) : null
const text = (v, max) => typeof v === 'string' && Buffer.byteLength(v) <= max
function targetKey(path, context) {
  const bodies=(context.workers||[]).filter(w=>!context.request.constraints.worker || w.id===context.request.constraints.worker)
  const windows=/^[a-z]:[\\/]/i.test(path) || /^\\\\/.test(path) || (!posix.isAbsolute(path) && bodies.length>0 && bodies.every(w=>w.platform==='win32'))
  return windows ? win32.normalize(path).toLowerCase() : posix.normalize(path)
}

function validateProposal(result, context, requireInput) {
  requireInput(result && ['ready','needs_input','unsupported'].includes(result.status), 'invalid model status')
  requireInput(text(result.reason, 1600), 'invalid decision reason')
  const used = result.used_knowledge || []
  const available = new Set((context.knowledge || []).map(n => n.id))
  requireInput(Array.isArray(used) && used.length <= 12 && used.every(id => available.has(id)), 'unknown knowledge reference')
  if (result.status !== 'ready') return { status: result.status, reason: result.reason, used_knowledge: used,
    questions: Array.isArray(result.questions) ? result.questions.filter(q => text(q, 600)).slice(0, 3) : [], steps: [] }
  requireInput(Array.isArray(result.steps) && result.steps.length > 0 && result.steps.length <= 5, 'plan requires 1-5 steps')
  const targets = context.request.constraints.targets
  const steps = result.steps.map(step => {
    requireInput(step?.kind === 'file_target' && Object.keys(step).every(k => ['kind','path','text'].includes(k)), 'unsupported plan capability')
    const checked = validateActionTask({ action: 'file.write', path: step.path, text: step.text })
    requireInput(checked.ok, checked.error)
    requireInput(!targets || targets.includes(step.path), 'target outside decision constraints')
    return { kind: 'file_target', path: step.path, text: step.text }
  })
  requireInput(new Set(steps.map(s => targetKey(s.path,context))).size === steps.length, 'duplicate plan target')
  return { status: 'ready', reason: result.reason, used_knowledge: used, steps }
}

export function openDecisions(db, { transaction, requireInput, identity, workers, contracts, routing, evidence, provider }) {
  transaction(()=>db.exec(`CREATE TABLE IF NOT EXISTS brain_decisions (
    id TEXT PRIMARY KEY, request_key TEXT UNIQUE NOT NULL, input_hash TEXT NOT NULL, request_json TEXT NOT NULL,
    identity_version TEXT NOT NULL REFERENCES identity_versions(version), mode TEXT NOT NULL,
    status TEXT NOT NULL, revision INTEGER NOT NULL, reason TEXT NOT NULL, created INTEGER NOT NULL, updated INTEGER NOT NULL
  ); CREATE TABLE IF NOT EXISTS brain_decision_revisions (
    decision TEXT NOT NULL REFERENCES brain_decisions(id), version INTEGER NOT NULL, kind TEXT NOT NULL,
    request_json TEXT NOT NULL, context_json TEXT, response_json TEXT, status TEXT NOT NULL,
    lease TEXT, lease_until INTEGER, created INTEGER NOT NULL, finished INTEGER,
    PRIMARY KEY(decision,version,kind)
  ); CREATE TABLE IF NOT EXISTS brain_decision_steps (
    decision TEXT NOT NULL REFERENCES brain_decisions(id), revision INTEGER NOT NULL, position INTEGER NOT NULL,
    goal_json TEXT NOT NULL, task TEXT REFERENCES auto_routes(id), status TEXT NOT NULL, receipt_id TEXT,
    PRIMARY KEY(decision,revision,position)
  ); CREATE TABLE IF NOT EXISTS brain_decision_events (
    id INTEGER PRIMARY KEY AUTOINCREMENT, decision TEXT NOT NULL REFERENCES brain_decisions(id),
    event TEXT NOT NULL, payload_json TEXT NOT NULL, at INTEGER NOT NULL
  ); CREATE INDEX IF NOT EXISTS brain_decision_jobs ON brain_decision_revisions(status,lease_until);`))
  let working = false; let closed = false
  const enabled = !!provider?.buildContext && !!provider?.generate
  const find = id => db.prepare('SELECT * FROM brain_decisions WHERE id=?').get(id)
  const revision = row => db.prepare("SELECT * FROM brain_decision_revisions WHERE decision=? AND version=? AND kind='plan'").get(row.id,row.revision)
  const event = (id, name, payload = {}) => db.prepare('INSERT INTO brain_decision_events(decision,event,payload_json,at) VALUES (?,?,?,?)')
    .run(id,name,JSON.stringify(payload),Date.now())
  function state(id, status, reason) { db.prepare('UPDATE brain_decisions SET status=?,reason=?,updated=? WHERE id=?').run(status,reason,Date.now(),id) }
  function submit(input) {
    requireInput(enabled, 'Decision provider is not configured', 409)
    requireInput(input && text(input.goal,8000) && input.goal.trim(), 'a concrete goal is required')
    requireInput(text(input.request_key,100) && /^[A-Za-z0-9_.:-]{1,100}$/.test(input.request_key), 'stable request_key is required')
    const constraints = input.constraints || {}
    requireInput(!constraints.targets || (Array.isArray(constraints.targets) && constraints.targets.length <= 5
      && constraints.targets.every(p => text(p,512) && p)), 'invalid target constraints')
    requireInput(!constraints.worker || text(constraints.worker,40), 'invalid worker constraint')
    const request = { goal: input.goal.trim(), environment: input.environment || '', scene: input.scene || '', project: input.project || '',
      mode: input.mode || 'plan', constraints: { ...(constraints.targets && { targets: [...new Set(constraints.targets)].sort() }), ...(constraints.worker && { worker: constraints.worker }) } }
    requireInput(['plan','execute'].includes(request.mode) && ['environment','scene','project'].every(k => text(request[k],512)), 'invalid decision context')
    const previous = db.prepare('SELECT * FROM brain_decisions WHERE request_key=?').get(input.request_key)
    if (previous) { requireInput(previous.input_hash === hash(request), 'decision request key conflict',409); return previous.id }
    const profile = identity.current()
    return transaction(() => {
      const again = db.prepare('SELECT * FROM brain_decisions WHERE request_key=?').get(input.request_key)
      if (again) { requireInput(again.input_hash === hash(request),'decision request key conflict',409); return again.id }
      const id = randomUUID(), now = Date.now()
      db.prepare('INSERT INTO brain_decisions VALUES (?,?,?,?,?,?,?,?,?,?,?)')
        .run(id,input.request_key,hash(request),JSON.stringify(request),profile.version,request.mode,'planning',1,'queued',now,now)
      db.prepare('INSERT INTO brain_decision_revisions VALUES (?,1,?,?,NULL,NULL,?,NULL,NULL,?,NULL)')
        .run(id,'plan',JSON.stringify(request),'queued',now)
      event(id,'submitted',{mode:request.mode,identity_version:profile.version})
      return id
    })
  }
  function detail(id, includeContent = false) {
    const row = find(id)
    if (!row) return null
    const r = revision(row), context = parse(r?.context_json), response = parse(r?.response_json)
    const review = db.prepare("SELECT status,response_json FROM brain_decision_revisions WHERE decision=? AND version=? AND kind='advice'").get(id,row.revision)
    const steps = db.prepare('SELECT * FROM brain_decision_steps WHERE decision=? AND revision=? ORDER BY position').all(id,row.revision)
      .map(s => ({ position:s.position,status:s.status,task:s.task,receipt_id:s.receipt_id,
        ...(includeContent && { goal:parse(s.goal_json) }), ...(s.task && { routing:routing.detail(s.task)?.routing }) }))
    return { id,status:row.status,reason:row.reason,mode:row.mode,revision:row.revision,identity_version:row.identity_version,
      created:row.created,updated:row.updated,used_knowledge:response?.used_knowledge || [],questions:response?.questions || [],steps,
      basis:context ? { hash:hash(context),knowledge:(context.knowledge || []).map(n => ({id:n.id,version:n.version,hash:n.hash})) } : null,
      review:review ? {status:review.status,response:!includeContent && review.status==='model_error' ? {code:parse(review.response_json)?.code} : parse(review.response_json)} : null,
      failure:response?.status==='rejected' ? {code:response.code} : null,
      ...(includeContent && { request:parse(r.request_json),proposal:response }),
      history:db.prepare('SELECT event,payload_json,at FROM brain_decision_events WHERE decision=? ORDER BY id').all(id)
        .map(({payload_json,...e})=>({...e,payload:parse(payload_json)})) }
  }
  function advance() {
    if (closed) return
    for (const row of db.prepare("SELECT * FROM brain_decisions WHERE status IN ('ready','running') AND mode='execute'").all()) {
      try { transaction(() => {
        const current = find(row.id)
        if (!['ready','running'].includes(current.status)) return
        const context = parse(revision(current).context_json)
        requireInput(hash(context.contracts) === hash(contracts()), 'action contracts changed',409)
        const steps = db.prepare('SELECT * FROM brain_decision_steps WHERE decision=? AND revision=? ORDER BY position').all(row.id,current.revision)
        for (const step of steps) {
          if (step.status === 'completed') continue
          if (step.task) {
            const accepted = evidence.forTask(step.task)
            if (accepted?.outcome === 'success' && accepted.receipt_id) {
              db.prepare("UPDATE brain_decision_steps SET status='completed',receipt_id=? WHERE decision=? AND revision=? AND position=?")
                .run(accepted.receipt_id,row.id,current.revision,step.position)
              event(row.id,'step_accepted',{position:step.position,task:step.task,receipt_id:accepted.receipt_id})
              continue
            }
            if (accepted && ['failure','unknown'].includes(accepted.outcome)) {
              state(row.id,'needs_review',accepted.reason)
              event(row.id,'execution_stopped',{position:step.position,outcome:accepted.outcome,receipt_id:accepted.receipt_id})
              const request = {...parse(revision(current).request_json),feedback:accepted}
              db.prepare("INSERT OR IGNORE INTO brain_decision_revisions VALUES (?,?,'advice',?,NULL,NULL,'queued',NULL,NULL,?,NULL)")
                .run(row.id,current.revision,JSON.stringify(request),Date.now())
            }
            return
          }
          const request = parse(revision(current).request_json)
          const available = workers().filter(w=>w.revoked===null && ['file.read','file.write'].every(a=>w.capabilities.includes(a)))
          requireInput(available.some(w=>!request.constraints.worker || w.id===request.constraints.worker),'no compatible body',409)
          const goal = parse(step.goal_json)
          requireInput(!provider.isContextValid || provider.isContextValid(context,parse(revision(current).response_json).used_knowledge), 'knowledge basis changed',409)
          const task = routing.submitInTransaction(goal.path,goal.text,'decision:'+row.id+':'+current.revision+':'+step.position,
            { identityVersion:row.identity_version,worker:request.constraints.worker })
          db.prepare("UPDATE brain_decision_steps SET task=?,status='running' WHERE decision=? AND revision=? AND position=?")
            .run(task,row.id,current.revision,step.position)
          state(row.id,'running','awaiting_acceptance');event(row.id,'step_dispatched',{position:step.position,task})
          return
        }
        state(row.id,'completed','all_steps_accepted');event(row.id,'completed')
      }) } catch(error) { transaction(()=>{
        const reason={'knowledge basis changed':'knowledge_basis_changed','action contracts changed':'action_contracts_changed','no compatible body':'no_compatible_body'}[error.message] || 'dispatch_rejected'
        state(row.id,'needs_input',reason);event(row.id,'dispatch_rejected',{reason})
      }) }
    }
  }
  function run(id) {
    return transaction(()=>{
      const row=find(id);requireInput(row,'unknown decision',404)
      if(['running','completed'].includes(row.status)) return id
      requireInput(row.status==='ready','decision is not ready',409)
      db.prepare("UPDATE brain_decisions SET mode='execute',updated=? WHERE id=?").run(Date.now(),id)
      event(id,'run_requested');return id
    })
  }
  function assign(id, position, worker) {
    const row=find(id);requireInput(row,'unknown decision',404)
    const request=parse(revision(row).request_json)
    requireInput(!request.constraints.worker || request.constraints.worker===worker,'worker outside decision constraints',409)
    const step=db.prepare('SELECT * FROM brain_decision_steps WHERE decision=? AND revision=? AND position=?').get(id,row.revision,position)
    requireInput(row.status==='running' && step?.task && step.status!=='completed','no assignable decision step',409)
    routing.assign(step.task,worker)
    transaction(()=>event(id,'worker_selected',{position,worker,task:step.task}))
    return id
  }
  function resume(id, clarification = '') {
    requireInput(text(clarification,4000),'invalid clarification')
    return transaction(()=>{
      const row=find(id);requireInput(row,'unknown decision',404)
      requireInput(['ready','needs_input','needs_review'].includes(row.status),'decision is still running',409)
      const steps=db.prepare('SELECT * FROM brain_decision_steps WHERE decision=? AND revision=? ORDER BY position').all(id,row.revision)
      for(const step of steps.filter(s=>s.task && s.status!=='completed')) {
        const accepted=evidence.forTask(step.task)
        requireInput(accepted && !['pending','unknown'].includes(accepted.outcome),'Resolve unknown or unfinished execution before replanning',409)
        if(accepted.outcome==='success' && accepted.receipt_id) db.prepare("UPDATE brain_decision_steps SET status='completed',receipt_id=? WHERE decision=? AND revision=? AND position=?")
          .run(accepted.receipt_id,id,row.revision,step.position)
      }
      if(row.status==='needs_review' && !clarification.trim() && steps.every(s=>!s.task || evidence.forTask(s.task)?.outcome==='success')) {
        state(id,'running','resuming_accepted_plan');event(id,'resumed');return id
      }
      requireInput(row.revision<4,'decision revision limit reached',409)
      const request=parse(revision(row).request_json)
      if(clarification.trim()) request.goal+='\n补充：'+clarification.trim()
      requireInput(text(request.goal,16000),'clarified goal is too large')
      request.feedback=steps.filter(s=>s.task).map(s=>evidence.forTask(s.task)).find(r=>r?.outcome==='failure') || null
      db.prepare("UPDATE brain_decision_revisions SET status='superseded',lease=NULL,lease_until=NULL WHERE decision=? AND status IN ('queued','generating')").run(id)
      db.prepare("INSERT INTO brain_decision_revisions VALUES (?,?,'plan',?,NULL,NULL,'queued',NULL,NULL,?,NULL)")
        .run(id,row.revision+1,JSON.stringify(request),Date.now())
      db.prepare("UPDATE brain_decisions SET revision=revision+1,status='planning',reason='replanning',updated=? WHERE id=?").run(Date.now(),id)
      event(id,'continuation_requested',{version:row.revision+1,clarification_hash:hash(clarification)})
      return id
    })
  }
  async function pump() {
    if (closed || !enabled) return
    advance()
    if (working) return
    working = true
    try {
      const job = transaction(() => {
        const row = db.prepare(`SELECT r.* FROM brain_decision_revisions r JOIN brain_decisions d ON d.id=r.decision
          WHERE r.version=d.revision AND (r.status='queued' OR (r.status='generating' AND r.lease_until<?)) ORDER BY r.created LIMIT 1`).get(Date.now())
        if (!row) return null
        const lease = randomUUID()
        db.prepare("UPDATE brain_decision_revisions SET status='generating',lease=?,lease_until=? WHERE decision=? AND version=? AND kind=?")
          .run(lease,Date.now()+120_000,row.decision,row.version,row.kind)
        return {...row,lease}
      })
      if (!job) return
      let attemptedResult
      try {
        const decision = find(job.decision)
        const profile = db.prepare('SELECT version,soul,owner_profile AS user FROM identity_versions WHERE version=?').get(decision.identity_version)
        const request=parse(job.request_json)
        const completed=db.prepare("SELECT goal_json,receipt_id FROM brain_decision_steps WHERE decision=? AND status='completed'").all(job.decision)
          .map(s=>({path:parse(s.goal_json).path,receipt_id:s.receipt_id}))
        const context = await provider.buildContext({ request,identity:profile,workers:workers(),contracts:contracts(),
          feedback:request.feedback || null,completed,previous_plan:parse((job.kind==='advice'?revision(decision):db.prepare("SELECT response_json FROM brain_decision_revisions WHERE decision=? AND version=? AND kind='plan'").get(job.decision,job.version-1))?.response_json) })
        if (closed) return
        const owns = () => db.prepare('SELECT lease FROM brain_decision_revisions WHERE decision=? AND version=? AND kind=?')
          .get(job.decision,job.version,job.kind)?.lease === job.lease && find(job.decision).revision === job.version
        transaction(()=>{if(owns()) db.prepare('UPDATE brain_decision_revisions SET context_json=? WHERE decision=? AND version=? AND kind=?')
          .run(JSON.stringify(context),job.decision,job.version,job.kind)})
        const result = await provider.generate(context,{kind:job.kind})
        attemptedResult=result
        if (closed) return
        let proposal
        if(job.kind==='advice') {
          requireInput(result && ['inspect','request_input','stop'].includes(result.next) && text(result.reason,1600),'invalid review response')
          proposal={next:result.next,reason:result.reason}
        } else {
          proposal=validateProposal(result,context,requireInput)
          requireInput(proposal.steps.every(s=>!completed.some(c=>targetKey(c.path,context)===targetKey(s.path,context))),'completed targets cannot be silently replayed')
        }
        transaction(()=>{
          if (!owns()) return
          db.prepare('UPDATE brain_decision_revisions SET response_json=?,status=?,finished=?,lease=NULL,lease_until=NULL WHERE decision=? AND version=? AND kind=?')
            .run(JSON.stringify(proposal),job.kind==='advice'?'advised':proposal.status,Date.now(),job.decision,job.version,job.kind)
          if(job.kind==='advice') {event(job.decision,'review_generated',{version:job.version,next:proposal.next});return}
          if (proposal.status==='ready') for(const [position,goal] of proposal.steps.entries()) {
            db.prepare("INSERT INTO brain_decision_steps VALUES (?,?,?,?,NULL,'waiting',NULL)").run(job.decision,job.version,position,JSON.stringify(goal))
          }
          state(job.decision,proposal.status==='unsupported'?'needs_input':proposal.status,proposal.reason)
          event(job.decision,'plan_generated',{version:job.version,status:proposal.status,used_knowledge:proposal.used_knowledge})
        })
      } catch(error) {
        if (!closed) transaction(()=>{
          const row = db.prepare('SELECT lease FROM brain_decision_revisions WHERE decision=? AND version=? AND kind=?').get(job.decision,job.version,job.kind)
          if(row?.lease!==job.lease) return
          const code=error.code==='TRUNCATED'?'response_truncated':error.name==='TimeoutError'?'model_timeout':'model_or_plan_invalid'
          const rejected={status:'rejected',code,detail:String(error.message).slice(0,300),raw_result:attemptedResult??error.model_output??null}
          db.prepare("UPDATE brain_decision_revisions SET status='model_error',response_json=?,finished=?,lease=NULL,lease_until=NULL WHERE decision=? AND version=? AND kind=?")
            .run(JSON.stringify(rejected),Date.now(),job.decision,job.version,job.kind)
          if(job.kind==='plan') state(job.decision,'needs_input','planning_failed')
          event(job.decision,job.kind==='plan'?'planning_failed':'review_failed')
        })
      }
      advance()
    } finally { working = false }
  }
  return { enabled,submit,detail,pump,advance,run,resume,assign,
    list:()=>db.prepare('SELECT id,status,mode,revision,identity_version,created,updated FROM brain_decisions ORDER BY created DESC LIMIT 50').all(),
    close(){closed=true;provider?.close?.()} }
}
