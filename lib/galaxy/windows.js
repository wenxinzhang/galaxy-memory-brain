import { randomUUID } from 'node:crypto'

export function openWindows(db, { id, digest, secret, isText, requireInput, transaction, routing, learning, identity, evidence, decisions, skills, skillContext, evo }) {
  db.exec(`
    CREATE TABLE IF NOT EXISTS app_windows (
      id TEXT PRIMARY KEY, token_digest TEXT UNIQUE NOT NULL, app TEXT NOT NULL, name TEXT NOT NULL,
      created INTEGER NOT NULL, revoked INTEGER
    );
    CREATE TABLE IF NOT EXISTS window_tasks (
      task TEXT PRIMARY KEY REFERENCES auto_routes(id), window TEXT NOT NULL REFERENCES app_windows(id),
      created INTEGER NOT NULL
    );
  `)

  function pair({ invite, app, name }) {
    requireInput(isText(invite, 80), 'invalid invite', 401)
    requireInput(isText(app, 80) && /^[a-z0-9][a-z0-9_.-]*$/i.test(app)
      && isText(name, 120) && name.trim(), 'invalid window identity')
    return transaction(() => {
      const used = db.prepare("DELETE FROM invites WHERE digest=? AND expires>? AND kind='window'")
        .run(digest(invite), Date.now())
      requireInput(used.changes === 1, 'window invite expired or used', 401)
      const window = randomUUID()
      const token = secret()
      db.prepare('INSERT INTO app_windows(id,token_digest,app,name,created) VALUES (?,?,?,?,?)')
        .run(window, digest(token), app, name.trim(), Date.now())
      return { id: window, token, brain_id: id, role: 'window' }
    })
  }

  function authenticate(token) {
    const window = isText(token, 80)
      && db.prepare('SELECT id, app FROM app_windows WHERE token_digest=? AND revoked IS NULL').get(digest(token))
    requireInput(window, 'window authorization required', 401)
    return window
  }

  function detail(task) {
    const source = db.prepare('SELECT app_windows.app, window_tasks.window FROM window_tasks JOIN app_windows ON app_windows.id=window_tasks.window WHERE task=?').get(task)
    requireInput(source, 'unknown shared task', 404)
    return { ...routing.detail(task), window: { created_by: source.app, id: source.window, owner: id } }
  }

  function tasks(token, input) {
    const window = authenticate(token)
    if (input.operation === 'identity') return { brain_id: id, ...identity.current() }
    if (input.operation === 'experiences') return { experiences: learning.list() }
    requireInput(input && typeof input === 'object', 'invalid task operation')
    if (['evo-claim', 'evo-intake', 'evo-report', 'evo-status'].includes(input.operation)) {
      requireInput(evo, 'evo unavailable', 503)
      return evo(input.operation, input, window)
    }
    if(input.operation==='skill-context')return skillContext.load(input.query,input.context)
    if(input.operation==='skills') return {skills:skills.list(input.context)}
    if(input.operation==='skill') return skills.bundle(input.id,input.context)
    if(input.operation==='skill-check') return skills.check(input.id,input.release,input.context)
    if(input.operation==='decide') {
      requireInput(isText(input.request_key,90) && /^[A-Za-z0-9_.:-]{1,90}$/.test(input.request_key),'decide needs a stable request key')
      return {decision:decisions.submit({...input,request_key:'window:'+input.request_key})}
    }
    if(input.operation==='decisions') return {decisions:decisions.list()}
    if(['decision-status','decision-run','decision-continue','decision-assign'].includes(input.operation)) {
      requireInput(isText(input.decision,40) && input.decision,'invalid decision ID')
      if(input.operation==='decision-status') {
        const result=decisions.detail(input.decision,input.full===true);requireInput(result,'unknown decision',404);return result
      }
      if(input.operation==='decision-run') return {decision:decisions.run(input.decision)}
      if(input.operation==='decision-continue') return {decision:decisions.resume(input.decision,input.clarification||'')}
      requireInput(Number.isInteger(input.position) && isText(input.worker,40),'invalid decision assignment')
      return {decision:decisions.assign(input.decision,input.position,input.worker)}
    }
    if (input.operation === 'create') {
      requireInput(isText(input.request_key, 100) && /^[A-Za-z0-9_.:-]{1,100}$/.test(input.request_key), 'create needs a stable request_key')
      return transaction(() => {
        const task = routing.submitInTransaction(input.path, input.text, 'window:' + input.request_key)
        db.prepare('INSERT OR IGNORE INTO window_tasks VALUES (?,?,?)').run(task, window.id, Date.now())
        return { task }
      })
    }
    if (input.operation === 'list') {
      const recent = db.prepare('SELECT task FROM window_tasks ORDER BY created DESC, rowid DESC LIMIT 50').all()
      return { tasks: recent.map(row => detail(row.task)) }
    }
    requireInput(typeof input.task === 'string' && input.task.length <= 40, 'invalid task ID')
    const task = detail(input.task)
    if (input.operation === 'evidence') return evidence(input.task)
    if (input.operation === 'status') return task
    if (input.operation === 'assign') {
      requireInput(typeof input.worker === 'string' && input.worker.length <= 40, 'invalid worker ID')
      routing.assign(input.task, input.worker)
      return detail(input.task)
    }
    throw Object.assign(new Error('unknown window operation'), { status: 400 })
  }

  function revoke(window) {
    requireInput(typeof window === 'string', 'invalid window ID')
    const result = db.prepare('UPDATE app_windows SET revoked=coalesce(revoked,?) WHERE id=?').run(Date.now(), window)
    requireInput(result.changes === 1, 'unknown window', 404)
    return { status: 'revoked' }
  }

  function list() {
    return db.prepare('SELECT id, app, name, created, revoked FROM app_windows ORDER BY created').all()
  }

  return { pair, tasks, revoke, list }
}
