/**
 * 星河大脑 · 神经层
 *
 * 在闭环存储（记忆 / 规则 / 本体对象）之上叠加一层「用进废退」的联想结构：
 *   - 神经元：记忆、规则、本体对象被真实使用时放电，记录强度与放电次数；
 *   - 突触：同一次调用里一起放电的神经元建立连接（赫布学习），长期不用按遗忘曲线衰减；
 *   - 场景：项目 + 业务对象 + 问题线索，相似场景再次出现时预激活它关联的神经元；
 *   - 习惯路径：场景下顺利完成任务的工具顺序，下次作为参考路径给出。
 *
 * 边界：神经层只调整「已通过 owner / 范围 / 敏感过滤」的记忆的排序，不新增可见内容，
 * 不改变规则治理状态，也不影响硬约束的确定性加载。
 */

const DAY = 86_400_000
const now = () => new Date().toISOString()
const uid = (p) => `${p}_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 8)}`
const clamp01 = (v) => Math.max(0, Math.min(1, Number(v) || 0))
const parse = (v, fallback) => { try { return v == null ? fallback : JSON.parse(v) } catch { return fallback } }

export const REGIONS = {
  prefrontal: { name: '前额叶', role: '执行控制：约束、决策、待办与硬规则' },
  hippocampus: { name: '海马体', role: '情景记忆：事件与经历' },
  temporal: { name: '颞叶', role: '语义记忆：事实与业务对象' },
  basal_ganglia: { name: '基底节', role: '程序记忆：方法、工作流与习惯路径' },
  amygdala: { name: '杏仁核', role: '价值评估：偏好与取舍' },
}

const MEMORY_REGION = {
  constraint: 'prefrontal', decision: 'prefrontal', todo: 'prefrontal',
  event: 'hippocampus', fact: 'temporal', method: 'basal_ganglia', preference: 'amygdala',
}

/** 知识归属的脑区。kind: memory | rule | object。 */
export function regionOf(kind, row = {}) {
  if (kind === 'object') return 'temporal'
  if (kind === 'rule') {
    const hard = ['must', 'must_not'].includes(row.strength)
    if (row.category === 'workflow' && !hard) return 'basal_ganglia'
    if (row.category === 'personal_preference' && !hard) return 'amygdala'
    return 'prefrontal'
  }
  return MEMORY_REGION[row.type] || 'temporal'
}

/**
 * 遗忘曲线：保持率随时间指数衰减，放电次数越多越稳固（间隔重复）。
 * @param {string|null} lastFiredAt 最近一次放电时间
 * @param {number} count 放电次数
 * @param {number} baseDays 只放电过一次时的稳定期（天）
 */
export function retention(lastFiredAt, count = 0, baseDays = 7, at = Date.now()) {
  if (!lastFiredAt) return 0
  const age = (at - Date.parse(lastFiredAt)) / DAY
  if (!Number.isFinite(age)) return 0
  return Math.exp(-Math.max(0, age) / (baseDays * (1 + Math.min(20, Number(count) || 0))))
}

const SCENE_MIN_TOKENS = 2
const SCENE_MATCH = 0.5
const SCENE_OBJECT_BONUS = 0.3
const SCENE_CUE_LIMIT = 40
const SCENE_LIMIT = 300
const ACTIVATION_LOG_LIMIT = 500
const FIRED_LIMIT = 8
const PATH_STEP_LIMIT = 12
const POSITIVE = ['useful', 'helpful']
const NEGATIVE = ['problem', 'incorrect']

export function createNeuralLayer(db) {
  db.exec('CREATE TABLE IF NOT EXISTS loop_neural_migrations(version INTEGER PRIMARY KEY, applied_at TEXT NOT NULL)')
  const latest = db.prepare('SELECT MAX(version) AS version FROM loop_neural_migrations').get().version || 0
  if (latest > 1) throw new Error('unsupported_neural_schema')
  if (latest < 1) {
    db.exec('BEGIN')
    try {
      db.exec(`
        CREATE TABLE loop_neurons(
          owner TEXT NOT NULL, id TEXT NOT NULL, kind TEXT NOT NULL, ref_id TEXT NOT NULL, region TEXT NOT NULL,
          strength REAL NOT NULL DEFAULT 0.5, fire_count INTEGER NOT NULL DEFAULT 0, last_fired_at TEXT,
          created_at TEXT NOT NULL, PRIMARY KEY(owner, id));
        CREATE INDEX idx_loop_neuron_recent ON loop_neurons(owner, last_fired_at);
        CREATE TABLE loop_synapses(
          owner TEXT NOT NULL, src TEXT NOT NULL, dst TEXT NOT NULL, weight REAL NOT NULL DEFAULT 0,
          co_fire_count INTEGER NOT NULL DEFAULT 0, last_fired_at TEXT, created_at TEXT NOT NULL,
          PRIMARY KEY(owner, src, dst));
        CREATE INDEX idx_loop_synapse_dst ON loop_synapses(owner, dst);
        CREATE TABLE loop_scenes(
          id TEXT PRIMARY KEY, owner TEXT NOT NULL, project TEXT NOT NULL DEFAULT '', name TEXT NOT NULL DEFAULT '',
          cue_json TEXT NOT NULL DEFAULT '{}', object_id TEXT, hits INTEGER NOT NULL DEFAULT 0,
          last_seen_at TEXT NOT NULL, created_at TEXT NOT NULL);
        CREATE INDEX idx_loop_scene_owner ON loop_scenes(owner, project, last_seen_at);
        CREATE TABLE loop_scene_neurons(
          scene_id TEXT NOT NULL, neuron_id TEXT NOT NULL, weight REAL NOT NULL DEFAULT 0,
          fires INTEGER NOT NULL DEFAULT 0, last_fired_at TEXT, PRIMARY KEY(scene_id, neuron_id));
        CREATE TABLE loop_pathways(
          id TEXT PRIMARY KEY, owner TEXT NOT NULL, scene_id TEXT NOT NULL, signature TEXT NOT NULL,
          steps_json TEXT NOT NULL, count INTEGER NOT NULL DEFAULT 0, last_used_at TEXT NOT NULL,
          created_at TEXT NOT NULL, UNIQUE(scene_id, signature));
        CREATE TABLE loop_neural_activations(
          id TEXT PRIMARY KEY, owner TEXT NOT NULL, run_id TEXT, scene_id TEXT,
          fired_json TEXT NOT NULL DEFAULT '[]', feedback TEXT, created_at TEXT NOT NULL);
        CREATE INDEX idx_loop_neural_run ON loop_neural_activations(run_id);
      `)
      db.prepare('INSERT INTO loop_neural_migrations VALUES(1,?)').run(now())
      db.exec('COMMIT')
    } catch (e) { db.exec('ROLLBACK'); throw e }
  }

  const atomic = (fn) => {
    db.exec('BEGIN')
    try { const value = fn(); db.exec('COMMIT'); return value } catch (e) { db.exec('ROLLBACK'); throw e }
  }

  const sceneJson = (row, similarity) => row && ({
    id: row.id, name: row.name, project: row.project, object_id: row.object_id, hits: row.hits,
    last_seen_at: row.last_seen_at, ...(similarity == null ? {} : { similarity: Number(similarity.toFixed(2)) }),
  })

  /**
   * 相似场景：同一项目内，线索词的重合度（按较短一方计，换个问法也能认出来），同一业务对象加分。
   */
  function matchScene({ owner, project = '', tokens = [], objectId = null }) {
    const query = new Set(tokens)
    if (query.size < SCENE_MIN_TOKENS) return null
    let best = null
    for (const row of db.prepare('SELECT * FROM loop_scenes WHERE owner=? AND project=? ORDER BY last_seen_at DESC LIMIT ?').all(owner, project, SCENE_LIMIT)) {
      const cue = parse(row.cue_json, {})
      let shared = 0
      for (const token of query) if (cue[token]) shared++
      if (shared < SCENE_MIN_TOKENS) continue
      const overlap = shared / Math.max(1, Math.min(query.size, Object.keys(cue).length))
      const similarity = Math.min(1, overlap + (objectId && row.object_id === objectId ? SCENE_OBJECT_BONUS : 0))
      if (similarity < SCENE_MATCH) continue
      if (!best || similarity > best.similarity || (similarity === best.similarity && row.hits > best.row.hits)) best = { row, similarity }
    }
    return best
  }

  function habitsOf(sceneId, limit = 2) {
    return db.prepare('SELECT steps_json,count,last_used_at FROM loop_pathways WHERE scene_id=? AND count>=2 ORDER BY count DESC, last_used_at DESC LIMIT ?')
      .all(sceneId, limit).map((row) => ({ steps: parse(row.steps_json, []), times: row.count, last_used_at: row.last_used_at }))
  }

  const synapsesOf = db.prepare(`SELECT CASE WHEN src=? THEN dst ELSE src END AS other, weight, co_fire_count, last_fired_at
    FROM loop_synapses WHERE owner=? AND (src=? OR dst=?) ORDER BY weight DESC LIMIT 12`)

  /**
   * 只读召回：场景预激活 + 沿突触扩散两跳，给候选记忆算联想加分。
   * @param {{memories: {id: string}[], seeds: {memory_id: string, score: number}[]}} input
   *   memories 必须是已经通过范围与敏感过滤的候选；神经层不会给候选之外的记忆加分。
   */
  function recall({ owner, project = '', tokens = [], objectId = null, memories = [], seeds = [] }) {
    const candidates = new Set(memories.map((m) => `m:${m.id}`))
    const matched = matchScene({ owner, project, tokens, objectId })
    const received = new Map()
    const via = new Map()
    const give = (id, amount, label) => {
      if (!candidates.has(id) || amount <= 0.01) return false
      received.set(id, (received.get(id) || 0) + amount)
      if (!via.has(id)) via.set(id, new Set())
      via.get(id).add(label)
      return true
    }
    let frontier = new Map()
    const top = Math.max(0, ...seeds.map((s) => Number(s.score) || 0))
    if (top > 0) for (const s of seeds.slice(0, FIRED_LIMIT)) frontier.set(`m:${s.memory_id}`, clamp01(s.score / top))
    if (objectId) frontier.set(`o:${objectId}`, 1)
    if (matched) {
      const links = db.prepare('SELECT neuron_id,weight FROM loop_scene_neurons WHERE scene_id=? ORDER BY weight DESC LIMIT 16').all(matched.row.id)
      for (const link of links) {
        const amount = link.weight * matched.similarity
        give(link.neuron_id, amount, '场景')
        // 本次不可见的记忆不作为扩散的中转。
        if (link.neuron_id.startsWith('m:') && !candidates.has(link.neuron_id)) continue
        frontier.set(link.neuron_id, Math.max(frontier.get(link.neuron_id) || 0, amount))
      }
    }
    for (const [label, gain] of [['联想', 0.6], ['二级联想', 0.3]]) {
      const next = new Map()
      for (const [id, activation] of frontier) {
        for (const synapse of synapsesOf.all(id, owner, id, id)) {
          const amount = activation * synapse.weight * retention(synapse.last_fired_at, synapse.co_fire_count, 30) * gain
          // 扩散只经过本次可见的记忆，不借道范围外的知识。
          if (give(synapse.other, amount, label)) next.set(synapse.other, Math.max(next.get(synapse.other) || 0, amount))
        }
      }
      frontier = next
    }
    const neurons = new Map(db.prepare("SELECT id,strength,fire_count,last_fired_at FROM loop_neurons WHERE owner=? AND kind='memory' ORDER BY last_fired_at DESC LIMIT 1000").all(owner).map((n) => [n.id, n]))
    const bonus = new Map()
    const reasons = new Map()
    const at = Date.now()
    for (const id of candidates) {
      const neuron = neurons.get(id)
      const spread = received.get(id) || 0
      const labels = [...(via.get(id) || [])]
      let value = spread > 0 ? 4 * clamp01(spread) * (neuron ? 0.5 + 0.5 * neuron.strength : 0.75) : 0
      // 基础激活：常用且近期用过的知识更容易想起。
      const base = neuron ? 0.8 * neuron.strength * retention(neuron.last_fired_at, neuron.fire_count, 7, at) : 0
      if (base > 0.05) { value += base; labels.push('常用') }
      if (value <= 0.05) continue
      bonus.set(id.slice(2), Number(value.toFixed(3)))
      reasons.set(id.slice(2), labels)
    }
    return {
      scene: matched ? sceneJson(matched.row, matched.similarity) : null,
      bonus, via: reasons,
      habits: matched ? habitsOf(matched.row.id) : [],
    }
  }

  function upsertScene({ owner, project, tokens, objectId, query }) {
    const matched = matchScene({ owner, project, tokens, objectId })
    const at = now()
    if (!matched) {
      const id = uid('scene')
      const cue = Object.fromEntries([...new Set(tokens)].slice(0, SCENE_CUE_LIMIT).map((t) => [t, 1]))
      db.prepare('INSERT INTO loop_scenes(id,owner,project,name,cue_json,object_id,hits,last_seen_at,created_at) VALUES(?,?,?,?,?,?,1,?,?)')
        .run(id, owner, project, String(query || '').slice(0, 40), JSON.stringify(cue), objectId, at, at)
      const stale = db.prepare('SELECT id FROM loop_scenes WHERE owner=? AND project=? ORDER BY last_seen_at DESC LIMIT -1 OFFSET ?').all(owner, project, SCENE_LIMIT)
      for (const row of stale) {
        db.prepare('DELETE FROM loop_scene_neurons WHERE scene_id=?').run(row.id)
        db.prepare('DELETE FROM loop_pathways WHERE scene_id=?').run(row.id)
        db.prepare('DELETE FROM loop_scenes WHERE id=?').run(row.id)
      }
      return { id, created: true }
    }
    const cue = parse(matched.row.cue_json, {})
    for (const token of new Set(tokens)) cue[token] = (cue[token] || 0) + 1
    const kept = Object.fromEntries(Object.entries(cue).sort((a, b) => b[1] - a[1]).slice(0, SCENE_CUE_LIMIT))
    db.prepare('UPDATE loop_scenes SET cue_json=?,hits=hits+1,last_seen_at=?,object_id=COALESCE(object_id,?) WHERE id=?')
      .run(JSON.stringify(kept), at, objectId, matched.row.id)
    return { id: matched.row.id, created: false }
  }

  /**
   * 一次真实调用后的学习：神经元放电、突触增强、场景关联。
   * @param {{fired: {kind: string, ref_id: string, region: string}[]}} input fired 按重要性排序
   */
  function learn({ owner, project = '', tokens = [], objectId = null, query = '', fired = [], runId = null }) {
    const unique = [...new Map(fired.filter((n) => n?.kind && n.ref_id).map((n) => [`${n.kind[0]}:${n.ref_id}`, n])).entries()]
    if (!unique.length && new Set(tokens).size < SCENE_MIN_TOKENS) return null
    return atomic(() => {
      const at = now()
      const scene = new Set(tokens).size >= SCENE_MIN_TOKENS ? upsertScene({ owner, project, tokens, objectId, query }) : null
      for (const [id, n] of unique) {
        db.prepare(`INSERT INTO loop_neurons(owner,id,kind,ref_id,region,strength,fire_count,last_fired_at,created_at) VALUES(?,?,?,?,?,0.5,1,?,?)
          ON CONFLICT(owner,id) DO UPDATE SET strength=strength+0.05*(1-strength),fire_count=fire_count+1,last_fired_at=excluded.last_fired_at,region=excluded.region`)
          .run(owner, id, n.kind, n.ref_id, n.region || regionOf(n.kind, n), at, at)
        if (scene) db.prepare(`INSERT INTO loop_scene_neurons(scene_id,neuron_id,weight,fires,last_fired_at) VALUES(?,?,0.2,1,?)
          ON CONFLICT(scene_id,neuron_id) DO UPDATE SET weight=weight+0.2*(1-weight),fires=fires+1,last_fired_at=excluded.last_fired_at`).run(scene.id, id, at)
      }
      const ids = unique.slice(0, FIRED_LIMIT).map(([id]) => id).sort()
      for (let i = 0; i < ids.length; i++) for (let j = i + 1; j < ids.length; j++) {
        db.prepare(`INSERT INTO loop_synapses(owner,src,dst,weight,co_fire_count,last_fired_at,created_at) VALUES(?,?,?,0.15,1,?,?)
          ON CONFLICT(owner,src,dst) DO UPDATE SET weight=weight+0.15*(1-weight),co_fire_count=co_fire_count+1,last_fired_at=excluded.last_fired_at`)
          .run(owner, ids[i], ids[j], at, at)
      }
      db.prepare('INSERT INTO loop_neural_activations(id,owner,run_id,scene_id,fired_json,created_at) VALUES(?,?,?,?,?,?)')
        .run(uid('fire'), owner, runId, scene?.id || null, JSON.stringify(unique.map(([id]) => id)), at)
      db.prepare('DELETE FROM loop_neural_activations WHERE owner=? AND id NOT IN (SELECT id FROM loop_neural_activations WHERE owner=? ORDER BY created_at DESC LIMIT ?)')
        .run(owner, owner, ACTIVATION_LOG_LIMIT)
      return scene ? { scene_id: scene.id, scene_created: scene.created, fired: unique.length } : { scene_id: null, fired: unique.length }
    })
  }

  /**
   * 用户对某次调用的评价：有用则强化当时放电的神经元与连接，有问题则削弱。只影响排序。
   * 调用方负责事务（与反馈记录一起提交）。
   */
  function feedback({ owner, run_id: runId, outcome }) {
    const direction = POSITIVE.includes(outcome) ? 1 : NEGATIVE.includes(outcome) ? -1 : 0
    if (!runId || !direction) return null
    const row = db.prepare('SELECT * FROM loop_neural_activations WHERE run_id=? AND owner=? ORDER BY created_at DESC LIMIT 1').get(runId, owner)
    if (!row) return null
    const ids = parse(row.fired_json, [])
    const adjust = direction > 0 ? (column) => `${column}=${column}+0.1*(1-${column})` : (column) => `${column}=${column}*0.8`
    for (const id of ids) {
      db.prepare(`UPDATE loop_neurons SET ${adjust('strength')} WHERE owner=? AND id=?`).run(owner, id)
      if (row.scene_id) db.prepare(`UPDATE loop_scene_neurons SET ${adjust('weight')} WHERE scene_id=? AND neuron_id=?`).run(row.scene_id, id)
    }
    const sorted = [...ids].sort()
    for (let i = 0; i < sorted.length; i++) for (let j = i + 1; j < sorted.length; j++) {
      db.prepare(`UPDATE loop_synapses SET ${adjust('weight')} WHERE owner=? AND src=? AND dst=?`).run(owner, sorted[i], sorted[j])
    }
    db.prepare('UPDATE loop_neural_activations SET feedback=? WHERE id=?').run(outcome, row.id)
    return { neurons: ids.length, direction }
  }

  /** 记录场景下顺利完成一轮任务所用的工具顺序；只存工具名，不存参数。 */
  function recordPathway({ owner, scene_id: sceneId, steps = [] }) {
    const names = []
    for (const step of steps) {
      const name = String(step || '').trim().slice(0, 80)
      if (name && names.at(-1) !== name) names.push(name)
    }
    if (!sceneId || names.length < 2) return null
    if (!db.prepare('SELECT 1 FROM loop_scenes WHERE id=? AND owner=?').get(sceneId, owner)) return null
    const kept = names.slice(0, PATH_STEP_LIMIT)
    const signature = kept.join('>')
    const at = now()
    db.prepare(`INSERT INTO loop_pathways(id,owner,scene_id,signature,steps_json,count,last_used_at,created_at) VALUES(?,?,?,?,?,1,?,?)
      ON CONFLICT(scene_id,signature) DO UPDATE SET count=count+1,last_used_at=excluded.last_used_at`)
      .run(uid('path'), owner, sceneId, signature, JSON.stringify(kept), at, at)
    return { scene_id: sceneId, steps: kept, times: db.prepare('SELECT count FROM loop_pathways WHERE scene_id=? AND signature=?').get(sceneId, signature).count }
  }

  /** 已学到的突触里，两端都在给定节点集合内的那些（供图谱展示）。 */
  function synapsesAmong(owner, ids, limit = 200) {
    const present = new Set(ids)
    return db.prepare('SELECT src,dst,weight,co_fire_count FROM loop_synapses WHERE owner=? ORDER BY weight DESC LIMIT 2000').all(owner)
      .filter((s) => present.has(s.src) && present.has(s.dst)).slice(0, limit)
  }

  function overview(owner) {
    const regions = Object.fromEntries(Object.entries(REGIONS).map(([key, meta]) => [key, { key, ...meta, memories: 0, rules: 0, objects: 0, fired: 0 }]))
    for (const row of db.prepare("SELECT type, COUNT(*) AS n FROM loop_memories WHERE owner=? AND status IN ('confirmed','proposed','needs_confirmation','conflict') GROUP BY type").all(owner)) {
      regions[regionOf('memory', row)].memories += row.n
    }
    for (const row of db.prepare("SELECT category,strength,COUNT(*) AS n FROM loop_rules WHERE owner=? AND governance_status IN ('active','candidate','paused') GROUP BY category,strength").all(owner)) {
      regions[regionOf('rule', row)].rules += row.n
    }
    regions.temporal.objects = db.prepare("SELECT COUNT(*) AS n FROM loop_ontology_instances WHERE owner=? AND status='active'").get(owner).n
    for (const row of db.prepare('SELECT region, COUNT(*) AS n FROM loop_neurons WHERE owner=? GROUP BY region').all(owner)) {
      if (regions[row.region]) regions[row.region].fired = row.n
    }
    const scenes = db.prepare('SELECT * FROM loop_scenes WHERE owner=? ORDER BY hits DESC, last_seen_at DESC LIMIT 30').all(owner).map((row) => ({
      ...sceneJson(row),
      cues: Object.entries(parse(row.cue_json, {})).sort((a, b) => b[1] - a[1]).slice(0, 8).map(([token]) => token),
      neurons: db.prepare('SELECT COUNT(*) AS n FROM loop_scene_neurons WHERE scene_id=?').get(row.id).n,
      habits: habitsOf(row.id, 3),
    }))
    return {
      regions: Object.values(regions),
      scenes,
      counts: {
        neurons: db.prepare('SELECT COUNT(*) AS n FROM loop_neurons WHERE owner=?').get(owner).n,
        synapses: db.prepare('SELECT COUNT(*) AS n FROM loop_synapses WHERE owner=?').get(owner).n,
        scenes: db.prepare('SELECT COUNT(*) AS n FROM loop_scenes WHERE owner=?').get(owner).n,
        pathways: db.prepare('SELECT COUNT(*) AS n FROM loop_pathways WHERE owner=?').get(owner).n,
      },
      strongest: db.prepare('SELECT src,dst,weight,co_fire_count,last_fired_at FROM loop_synapses WHERE owner=? ORDER BY weight DESC LIMIT 20').all(owner),
    }
  }

  return { recall, learn, feedback, recordPathway, synapsesAmong, overview }
}
