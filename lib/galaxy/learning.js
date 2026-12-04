import { createHash } from 'node:crypto'
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { homedir } from 'node:os'
import { DatabaseSync } from 'node:sqlite'
import { buildExecutionEvidence } from './evidence.js'

const hash = value => createHash('sha256').update(value).digest('hex')
const methods = {
  create_file: {
    title: '新建文本文件后另行读回验收',
    situation: '目标文件不存在，需要在已授权的设备上写入一份明确的 UTF-8 文本。',
    lesson: '先确认文件不存在，以独占方式安装目标内容，再派发新的只读任务比对 SHA-256。读回不一致时转入待核对。',
  },
  replace_file: {
    title: '替换文本文件先核版本再读回',
    situation: '目标文件已存在，需要写入明确的新内容，且执行期间可能有其他修改。',
    lesson: '先读出现有摘要，写入时以该摘要作为前置条件。写完后派发新的只读任务核验目标摘要。版本变化或读回不符时转入待核对。',
  },
}

// Definition versions describe the procedure; learned_methods.version still counts case revisions.
function definition(method) {
  const template = methods[method]
  return {
    schema_version: 2, title: template.title, lesson: template.lesson,
    scenario: { goal: '将明确的 UTF-8 文本写入已授权设备并核验结果', situation: template.situation },
    conditions: {
      requires: ['执行端已授权且具备 file.read 与 file.write', '目标文本明确且不超过协议大小限制',
        method === 'create_file' ? '检查回报目标文件不存在' : '检查成功并取得当前文件摘要'],
      excludes: ['二进制文件和不明确的内容生成目标', '路径或文件类型不符合执行端检查', '未经授权的设备或路径'],
    },
    steps: [
      { id: 'inspect', action: 'file.read', instruction: '检查目标文件状态；已符合目标则结束，不作为新增执行经验。' },
      { id: 'write', action: 'file.write', instruction: method === 'create_file'
        ? '以独占方式安装目标文本，防止覆盖检查后出现的文件。' : '以检查得到的摘要作为写入前置条件，防止覆盖并发修改。' },
      { id: 'verify', action: 'file.read', instruction: '派发另一次只读任务，比对目标文本的 SHA-256 摘要。' },
    ],
    exceptions: [
      { signal: 'inspection_not_verified', next: '停止写入并核对现场', status: 'needs_review' },
      { signal: 'write_not_verified', next: '保留失败回报，核对版本、路径和权限', status: 'needs_review' },
      { signal: 'version_mismatch', next: '重新检查当前文件版本，取得明确的新目标后再发起任务', status: 'needs_review' },
      { signal: 'file_changed', next: '保留并发变化现场，重新核对文件及目录状态', status: 'needs_review' },
      { signal: 'result_unknown', next: '确认原执行结束后只读核对，关联新的读回证据；不自动重发写入', status: 'needs_review' },
      { signal: 'readback_mismatch', next: '保留不一致证据并核对现场，不生成成功经验', status: 'needs_review' },
    ],
    verification: { action: 'file.read', criterion: '读回摘要等于目标摘要', evidence_source: '同一已授权执行端的另一次读取' },
    source: { kind: 'built_in', ref: 'lib/galaxy/missions.js', historical_case_version: 'unknown_unless_bound' },
  }
}

const DEFINITION_VERSION = 1

export function resolveExecutionRef(ref, directory = process.env.GALAXY_LINK_STATE || join(homedir(), '.galaxy-link')) {
  const parsed = /^galaxy-link:([a-f0-9-]{36})#([a-f0-9-]{36})$/.exec(ref)
  const file = join(directory, 'link.db')
  if (!parsed || !existsSync(file)) return null
  const db = new DatabaseSync(file, { readOnly: true })
  try {
    if (!db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='learned_cases'").get()) return null
    const row = db.prepare(`
      SELECT c.mission, c.task, c.verified_at, c.evidence_job, j.report, e.method, e.platform, e.scope
      FROM learned_cases c JOIN jobs j ON j.id=c.evidence_job JOIN learned_methods e ON e.id=c.experience
      WHERE c.task=? AND c.evidence_job=?
    `).get(parsed[1], parsed[2])
    if (!row || !methods[row.method]) return null
    const assessed = buildExecutionEvidence(db, row.mission)
    if (assessed?.outcome !== 'success' || !assessed.learning.eligible || assessed.evidence_job !== row.evidence_job) return null
    const hasReceipts = db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='learned_case_receipts'").get()
    const receipt = hasReceipts ? db.prepare('SELECT receipt_id FROM learned_case_receipts WHERE mission=?').get(row.mission) : null
    const proof = JSON.parse(row.report)
    return { ref, role: 'note', title: methods[row.method].title,
      review: { outcome: assessed.outcome, receipt_id: receipt?.receipt_id || null,
        receipt_state: receipt ? 'recorded' : 'legacy_unrecorded',
        contracts: assessed.trace.map(s => ({ job: s.job, ...s.contract })) },
      time: new Date(row.verified_at).toISOString(),
      content: '任务 ' + row.task + '；环境 ' + row.platform + '；范围 ' + row.scope
        + '；验收方式为另一次只读任务 ' + row.evidence_job
        + '；实际读回摘要 ' + proof.digest + ' 与目标一致。'
        + ' 验收记录：' + (receipt?.receipt_id || '历史未存档；本次只读核对原流水') }
  } finally { db.close() }
}

export function openLearning(db, { transaction, reviewMission }) {
  transaction(() => {
    db.exec(`
    CREATE TABLE IF NOT EXISTS learned_methods (
      id TEXT PRIMARY KEY, method TEXT NOT NULL, platform TEXT NOT NULL, scope TEXT NOT NULL,
      version INTEGER NOT NULL, first_verified INTEGER NOT NULL, last_verified INTEGER NOT NULL,
      export_hash TEXT, exported_version INTEGER NOT NULL DEFAULT 0, UNIQUE(method,platform,scope)
    );
    CREATE TABLE IF NOT EXISTS learned_cases (
      mission TEXT PRIMARY KEY REFERENCES missions(id), experience TEXT NOT NULL REFERENCES learned_methods(id),
      task TEXT NOT NULL, evidence_job TEXT NOT NULL REFERENCES jobs(id), verified_at INTEGER NOT NULL
    );
    CREATE TABLE IF NOT EXISTS learned_case_receipts (
      mission TEXT PRIMARY KEY REFERENCES learned_cases(mission), receipt_id TEXT NOT NULL REFERENCES execution_receipts(id)
    );
    CREATE TABLE IF NOT EXISTS learned_method_definitions (
      method TEXT NOT NULL, version INTEGER NOT NULL CHECK(version > 0),
      definition_hash TEXT NOT NULL, definition_json TEXT NOT NULL, recorded_at INTEGER NOT NULL,
      PRIMARY KEY(method,version)
    );
    CREATE TABLE IF NOT EXISTS mission_method_bindings (
      mission TEXT PRIMARY KEY REFERENCES missions(id), method TEXT NOT NULL, definition_version INTEGER NOT NULL,
      FOREIGN KEY(method,definition_version) REFERENCES learned_method_definitions(method,version)
    );
    CREATE TABLE IF NOT EXISTS learned_exports (
      experience TEXT PRIMARY KEY REFERENCES learned_methods(id), schema_version INTEGER NOT NULL,
      definition_version INTEGER NOT NULL
    );
    `)
    for (const method of Object.keys(methods)) {
      const json = JSON.stringify(definition(method))
      const saved = db.prepare('SELECT definition_hash FROM learned_method_definitions WHERE method=? AND version=?')
        .get(method, DEFINITION_VERSION)
      if (saved && saved.definition_hash !== hash(json)) throw new Error('Method definition changed without a new version: ' + method)
      db.prepare('INSERT OR IGNORE INTO learned_method_definitions VALUES (?,?,?,?,?)')
        .run(method, DEFINITION_VERSION, hash(json), json, Date.now())
    }
  })

  function bindMission(mission, method) {
    if (!methods[method]) throw new Error('Unknown execution method')
    db.prepare('INSERT OR IGNORE INTO mission_method_bindings VALUES (?,?,?)').run(mission, method, DEFINITION_VERSION)
  }

  function capture(job) {
    const row = db.prepare(`
      SELECT m.*, w.platform, w.scope, routes.id AS task_id
      FROM mission_steps s JOIN missions m ON m.id=s.mission JOIN workers w ON w.id=m.worker
      LEFT JOIN auto_routes routes ON routes.mission=m.id
      WHERE s.job=? AND m.status='verified' AND m.evidence_job IS NOT NULL
        AND NOT EXISTS (SELECT 1 FROM learned_cases c WHERE c.mission=m.id)
    `).get(job)
    if (!row) return
    const reviewed = reviewMission(row.id)
    if (!reviewed?.learning.eligible || reviewed.outcome !== 'success') return
    const steps = db.prepare('SELECT phase, job FROM mission_steps WHERE mission=?').all(row.id)
    const initial = steps.find(step => step.phase === 'inspect')
    const write = steps.find(step => step.phase === 'write')
    if (!initial || !write || row.evidence_job === write.job) return
    const observed = db.prepare('SELECT report FROM jobs WHERE id=?').get(initial.job)
    const evidence = db.prepare('SELECT task,report,status FROM jobs WHERE id=?').get(row.evidence_job)
    if (!observed.report || !evidence?.report || evidence.status !== 'verified') return
    const readTask = JSON.parse(evidence.task)
    const proof = JSON.parse(evidence.report)
    if (readTask.action !== 'file.read' || readTask.path !== row.path || !proof.ok || proof.digest !== row.target_digest) return
    const result = JSON.parse(observed.report)
    const method = result.ok ? 'replace_file' : result.error === 'file_missing' ? 'create_file' : null

    if (!method) return
    const id = 'exec-' + hash(JSON.stringify([method, row.platform, row.scope])).slice(0, 20)
    const now = Date.now()
    db.prepare(`INSERT INTO learned_methods(id,method,platform,scope,version,first_verified,last_verified)
      VALUES (?,?,?,?,1,?,?) ON CONFLICT(id) DO UPDATE SET version=version+1,last_verified=excluded.last_verified`)
      .run(id, method, row.platform, row.scope, now, now)
    db.prepare('INSERT INTO learned_cases VALUES (?,?,?,?,?)')
      .run(row.id, id, row.task_id || row.id, row.evidence_job, now)
    db.prepare('INSERT INTO learned_case_receipts VALUES (?,?)').run(row.id, reviewed.receipt_id)
  }

  function list() {
    return db.prepare('SELECT * FROM learned_methods ORDER BY last_verified DESC LIMIT 100').all().map(row => {
      const { export_hash: hidden, ...item } = row
      const cases = db.prepare(`SELECT c.mission,c.task,c.evidence_job,c.verified_at,m.worker,b.definition_version,r.receipt_id
        FROM learned_cases c JOIN missions m ON m.id=c.mission
        LEFT JOIN mission_method_bindings b ON b.mission=c.mission AND b.method=?
        LEFT JOIN learned_case_receipts r ON r.mission=c.mission
        WHERE c.experience=? ORDER BY c.verified_at DESC LIMIT 20`).all(row.method, row.id)
        .map(c => ({ ...c, version_status: c.definition_version === null ? 'unknown' : 'recorded' }))
      const saved = db.prepare('SELECT definition_json FROM learned_method_definitions WHERE method=? AND version=?')
        .get(row.method, DEFINITION_VERSION)
      const definitions = db.prepare('SELECT version,definition_hash,definition_json,recorded_at FROM learned_method_definitions WHERE method=? ORDER BY version')
        .all(row.method).map(({ definition_json, ...revision }) => ({ ...revision, definition: JSON.parse(definition_json) }))
      return { ...item, ...methods[row.method], schema_version: 2, definition_version: DEFINITION_VERSION,
        definition: saved ? JSON.parse(saved.definition_json) : null, definitions, cases }
    })
  }

  function publish(vault) {
    const folder = join(vault, '经验')
    mkdirSync(folder, { recursive: true })
    const results = []
    for (const exp of list()) {
      const exported = db.prepare('SELECT * FROM learned_exports WHERE experience=?').get(exp.id)
      if (exp.exported_version === exp.version && exported?.schema_version === 3
        && exported.definition_version === exp.definition_version) continue
      const path = join(folder, '执行经验-' + exp.id + '.md')
      const row = db.prepare('SELECT export_hash FROM learned_methods WHERE id=?').get(exp.id)
      const existing = existsSync(path) ? readFileSync(path, 'utf8') : null
      const evidence = exp.cases.map(c => 'galaxy-link:' + c.task + '#' + c.evidence_job)
      const meta = {
        id: exp.id, kind: 'experience', status: 'active', origin: 'execution', verified: true,
        confidence: 0.65, scope: 'personal', version: exp.version,
        created: new Date(exp.first_verified).toISOString().slice(0, 10),
        updated: new Date(exp.last_verified).toISOString().slice(0, 10),
        evidence, sessions: exp.cases.map(c => 'galaxy-link:' + c.task),
        experience_schema: 2, method: exp.method, method_version: exp.definition_version,
        evidence_schema: 1, evidence_receipts: exp.cases.map(c => c.receipt_id).filter(Boolean),
        // JSON strings round-trip through the vault's scalar/list-only YAML reader and writer.
        method_definition_json: JSON.stringify(exp.definition),
        method_definitions_json: JSON.stringify(exp.definitions),
        case_versions_json: JSON.stringify(exp.cases.map(c => ({ mission: c.mission, task: c.task, worker: c.worker,
          definition_version: c.definition_version, version_status: c.version_status,
          evidence_job: c.evidence_job, verified_at: new Date(c.verified_at).toISOString(), receipt_id: c.receipt_id,
          receipt_state: c.receipt_id ? 'recorded' : 'legacy_unrecorded' }))),
      }
      const cases = exp.cases.map(c => '- ' + new Date(c.verified_at).toISOString()
        + ' · task ' + c.task + ' · definition ' + (c.definition_version === null ? '未知（历史未记录）' : 'v' + c.definition_version)
        + ' · read-back ' + c.evidence_job + ' · receipt ' + (c.receipt_id || '未知（历史未存档）')).join('\n')
      const content = '---\n' + Object.entries(meta).map(([key, value]) => key + ': ' + JSON.stringify(value)).join('\n')
        + '\n---\n\n# ' + exp.title + '\n\n## 情境\n' + exp.situation
        + '\n\n## 行动\n' + exp.lesson
        + '\n\n## 结果\n实际执行后，另一次只读任务回传的摘要与目标内容一致。'
        + '\n\n## 教训\n' + exp.lesson
        + '\n\n## 方法定义\n当前协议模板 v' + exp.definition_version
        + '；历史案例未记录的方法版本保持未知；定义存在不代表所有异常分支都已实测。'
        + '\n\n## 适用条件\n' + exp.definition.conditions.requires.map(s => '- ' + s).join('\n')
        + '\n\n## 不适用条件\n' + exp.definition.conditions.excludes.map(s => '- ' + s).join('\n')
        + '\n\n## 执行步骤\n' + exp.definition.steps.map(s => '- ' + s.id + ' · ' + s.action + '：' + s.instruction).join('\n')
        + '\n\n## 异常分支\n' + exp.definition.exceptions.map(e => '- ' + e.signal + ' → ' + e.next + '（' + e.status + '）').join('\n')
        + '\n\n## 适用边界\n已验证环境为 ' + exp.platform + '，范围为 ' + exp.scope
        + '。仅覆盖目标内容明确的文本文件任务；回报来自同一执行端的另一次读取。'
        + '\n\n## 实测例子\n' + cases + '\n'
      if (existing !== null && hash(existing) !== row.export_hash && existing !== content) {
        results.push({ id: exp.id, status: 'human_edit_preserved' })
        continue
      }
      if (existing !== content) {
        const temp = path + '.' + process.pid + '.tmp'
        writeFileSync(temp, content, { flag: 'wx', mode: 0o600 })
        renameSync(temp, path)
      }
      db.prepare('UPDATE learned_methods SET export_hash=?,exported_version=? WHERE id=? AND version=?')
        .run(hash(content), exp.version, exp.id, exp.version)
      db.prepare(`INSERT INTO learned_exports VALUES (?,3,?) ON CONFLICT(experience)
        DO UPDATE SET schema_version=3,definition_version=excluded.definition_version`).run(exp.id, exp.definition_version)
      results.push({ id: exp.id, status: 'published', version: exp.version })
    }
    return results
  }

  return { capture, list, publish, bindMission }
}

