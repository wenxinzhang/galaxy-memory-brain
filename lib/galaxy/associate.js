/**
 * 跨场景联想（「长脑子」第一轮）：把两段**独立经历**连起来，组合出一条候选做法，
 * 在之后的真实采用里验证；被独立验证够次数才长成一张经验卡。
 *
 *   片段 episode：一条经验卡在某一场会话里的出处（会话 key + L0 引用）。稳定 ID = 会话 + 引用的哈希，
 *                 原文不复制，用 resolveRef 回查。
 *   关联 link   ：两个片段之间的关系：共同流程/目标、关键差异、组合出的候选做法、工作侧可见的抽象描述。
 *   结果 outcome：某场会话里真的采用了这条候选做法，以及结果（成功/失败/待验证）。
 *                 一场会话 = 一次独立事件；同样的原话在别的会话再出现一次也不算新事件。
 *
 * 生命周期：candidate（候选）→ mature（成熟，已写成经验卡）；任何失败结果 → needs_review（复核）。
 * 只被引用、没有采用和结果的，不加分。
 *
 * 全部存在 state.db（不可重建的流水，随 backup.js 的 VACUUM INTO 一起备份）。
 * 隐私：领域与私密只认笔记 frontmatter（domain / scope / sensitive / local_only / private），模型只能收紧。
 *       两端都是明确的工作经历、都不私密，才把候选做法给工作侧；任何一端是生活、私密或范围不明时，
 *       模型写的文字一律不跨域，工作侧只能看到人在受限那端亲手写的 share_abstract（且 share_to_work: true）。
 *       这些条件在**每次召回时**按笔记当前的标注重新判定：撤销分享、改成生活/私密，立刻不可见，已成熟的经验卡也一样。
 */
import { dot, parseJsonObject } from './llm.js'
import { resolveRef, repeatsEarlierWords } from './l0.js'
import { lifecyclePatch } from './lifecycle.js'
import { queryTokens, tokenize } from './store.js'
import { sha, today } from './vault.js'
import { stampGenerated } from './trust.js'

/** 保守的初始阈值；都能在 <vault>/.galaxy/config.json 的 association 里改。 */
export const ASSOC_DEFAULTS = {
  // 默认关闭：只有 <vault>/.galaxy/config.json 里写了 "association": { "enabled": true } 才会登记片段、配对、判定采用、出联想段。
  // 关闭时不建任何 assoc_* 表、不调用模型；已存在的联想卡的隐私守卫（associationCardVisible）照常生效。
  enabled: false,
  minSim: 0.5,           // 两段经历至少这么像，才值得问模型「能不能组合」
  maxSim: null,          // 太像（≥ mergeSimilarity）就是同一条经验，不叫联想；null = 用 mergeSimilarity
  maxPairsPerRun: 6,     // 每轮整理最多问模型几对
  matureMin: 2,          // 至少几次独立的成功采用才成熟
  reviewOnFailures: 1,   // 几次失败结果触发复核
  recentDays: 30,        // 召回时「近期入库」的经历加权
  recallLimit: 3,        // 简报里最多列几条联想
}

const ID = /\bas-[0-9a-f]{10}\b/g
const clean = (s, max = 400) => String(s || '').replace(/\s+/g, ' ').trim().slice(0, max)

const PAIR_PROMPT = `你是"星河大脑"的联想器。给你两段来自不同场景的经历（A、B）。如果两段经历背后是同一种机制，而把它们放在一起能得出一个**比任何一段单独的教训更具体或适用面更广**的可执行动作，就算联想成立。
只输出一个 JSON 对象：
{
 "related": true,
 "structure": "共同结构：两段经历里同一种机制/因果链是什么（一句话，要点名机制，不能只说'都要核对'）",
 "differences": "决定做法的差异：哪一点不同，使得做法必须不同（一句话）",
 "candidate": {
   "title": "≤24字，说的是新动作",
   "action": "具体可执行的新动作：在什么时机、对什么对象、做什么操作、看什么结果（要能直接照做）",
   "from_a": "这个动作里借自 A 的部分", "from_b": "借自 B 的部分",
   "when": "什么情况下可以试"
 },
 "domains": { "A": "work|life", "B": "work|life" },
 "private": { "A": false, "B": false }
}
以下情况 related=false（其余字段可省略）：
- 只是同一主题、同一工具或同一条教训的两次出现（同质）；
- 只能得出"先核对再行动""以事实为准""先查根因"这类通用原则；
- 新动作其实就是 A 或 B 自己的教训原样复述；
- 两段经历的机制不同，硬凑在一起。
宁缺毋滥。`

const ADOPT_PROMPT = `你是"星河大脑"的采用判定器。给你一条候选做法和一段带 [mN] 编号的对话。
判断对话里助手或用户是否**真的照这条做法做了**，以及结果。只输出 JSON：
{ "adopted": true, "outcome": "success|failure|pending", "evidence": ["m4"], "why": "一句话" }
- 只是提到、引用、复述这条做法而没有照做：adopted=false。
- 照做了但对话里还看不到结果：outcome=pending。
- 照做后用户否定、实测失败、出错：outcome=failure。
- evidence 指向能证明采用和结果的消息。`

/**
 * 一条经历属于哪一侧，只看笔记自己的标注：
 *   domain: life → 生活；domain: work 或作用域 project:<名> → 工作；其余 → unknown（按受限处理）。
 */
export function domainOf(note) {
  const meta = note?.meta || {}
  if (meta.domain === 'life') return 'life'
  if (meta.domain === 'work' || String(note?.scope || meta.scope || '').startsWith('project:')) return 'work'
  return 'unknown'
}
export const isPrivate = (note) => { const m = note?.meta || {}; return m.sensitive === true || m.local_only === true || m.private === true }
const restrictedNote = (n) => !n || domainOf(n) !== 'work' || isPrivate(n) || !['active', 'candidate'].includes(n.status)

/**
 * 按两端笔记**当前**的标注，算出这条联想给工作侧看什么（只读）。
 *   open：两端都是工作、都不私密 → 原样的候选做法。
 *   shared：有受限端，但每个受限端都由人标了 share_to_work: true 且写了 share_abstract、且不私密，
 *           另一端是工作 → 只给人写的那几句抽象说明，不给模型的组合文字。
 *   null：其余情况，工作侧不可见。
 */
export function workView(store, link) {
  const ep = (id) => store.state.prepare('SELECT * FROM assoc_episodes WHERE id=?').get(id)
  const [ea, eb] = [ep(link.a_episode), ep(link.b_episode)]
  if (!ea || !eb) return null
  const notes = [store.getNote(ea.note_id), store.getNote(eb.note_id)]
  if (notes.some((n) => !n)) return null
  // 入库时模型标过私密/生活的一端，之后也按受限处理（只收紧）
  const restricted = notes.filter((n, i) => restrictedNote(n) || [ea, eb][i].private || [ea, eb][i].domain !== 'work')
  if (!restricted.length && !link.mixed) return { mode: 'open', title: link.cand_title, practice: link.cand_practice, abstract: link.shared, when: link.cand_when }
  // 入库时判为受限（mixed）的联想，之后两端看起来都「放开」了也不升级为 open；没有可指认的受限端就不给看
  if (!restricted.length || restricted.length === notes.length) return null
  const ok = restricted.every((n) => n.meta.share_to_work === true && !isPrivate(n) && typeof n.meta.share_abstract === 'string' && n.meta.share_abstract.trim().length >= 6)
  if (!ok) return null
  const text = restricted.map((n) => clean(n.meta.share_abstract, 200)).join('；')
  return { mode: 'shared', title: '跨场景借鉴', practice: text, abstract: '', when: '' }
}

/** 由联想长成的经验卡：工作侧能不能看，按来源联想当前的 workView 判定（只读）。 */
export function associationCardVisible(store, note) {
  const id = note?.meta?.association
  if (!id) return true
  const db = store.state
  if (!db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='assoc_links'").get()) return false
  const link = db.prepare('SELECT * FROM assoc_links WHERE id=?').get(String(id))
  return !!link && workView(store, link)?.mode === 'open'
}

// 通用原则：只说"先核对/以事实为准/先查根因"，没有对象和操作 → 不算具体新动作
const GENERIC = /^(先|要|需|应|必须)?(核对|核实|确认|查证|验证|检查|对齐|盘点|定位|如实|以[^，。]{0,6}为准)/
const ACTION_HINT = /(运行|执行|跑|写|改|加|删|配置|设置|调用|备份|导出|导入|切换|重启|对比|diff|打开|关闭|登记|提交|发送|标注|列出|生成|建|拷|复制|测|ping|ssh|sql|命令|脚本|参数|字段|文件|目录|端口|日志|表|接口|版本)/i
const bigrams = (t) => { const out = new Set(); const x = String(t || '').replace(/[\s，。；、：:,.]/g, ''); for (let i = 0; i + 2 <= x.length; i++) out.add(x.slice(i, i + 2)); return out }
const overlap = (a, b) => { const A = bigrams(a); const B = bigrams(b); if (!A.size) return 0; let n = 0; for (const g of A) if (B.has(g)) n++; return n / A.size }

/**
 * 模型说相关之后的确定性复核：缺共同结构/差异、动作泛化、动作只是某一端教训的复述、没有分别借两端 → 拒。
 * 返回拒绝原因，通过返回 ''。
 */
export function rejectReason({ structure, differences, practice, fromA, fromB }, notes = []) {
  if (structure.length < 8 || differences.length < 6) return 'missing_structure'
  if (practice.length < 16 || (GENERIC.test(practice) && !ACTION_HINT.test(practice))) return 'generic'
  if (!ACTION_HINT.test(practice)) return 'not_actionable'
  if (fromA.length < 4 || fromB.length < 4) return 'one_sided'
  for (const n of notes) if (n && overlap(practice, `${n.sections?.['教训'] || ''}`) >= 0.6) return 'restates_one_side'
  return ''
}

/**
 * 配对前的确定性预筛（不调模型）：
 *   - 同一项目的两段经历不叫跨场景；
 *   - 标题几乎一样（同质）；
 *   - 两端都受限（工作侧看不到任何结果）且没有人授权分享 → 白问。
 * 返回跳过原因，''=值得问。
 */
export function skipPairReason(na, nb, epA, epB) {
  const scope = (n) => (n.scope || '').startsWith('project:') ? n.scope : ''
  if (scope(na) && scope(na) === scope(nb)) return 'same_project'
  if (overlap(na.title, nb.title) >= 0.5 || overlap(nb.title, na.title) >= 0.5) return 'homogeneous'
  const blocked = (n, ep) => domainOf(n) !== 'work' || isPrivate(n) || ep.private || ep.domain !== 'work'
  const shareable = (n) => n.meta?.share_to_work === true && !isPrivate(n) && String(n.meta?.share_abstract || '').trim().length >= 6
  const ba = blocked(na, epA); const bb = blocked(nb, epB)
  if (ba && bb) return 'both_restricted'
  if ((ba && !shareable(na)) || (bb && !shareable(nb))) return 'unshareable'
  return ''
}

export const associationEnabled = (config) => config?.association?.enabled === true

/** 关闭时的空实现：不碰数据库，所有写入口都是空操作。 */
function disabledAssociations(A) {
  const zero = { judged: 0, adopted: 0, pending: 0, failures: 0, duplicates: 0, mentions: 0, matured: 0, reviewed: 0 }
  return {
    enabled: false, config: A,
    recordEpisode: () => null, backfill: () => ({ disabled: true }), buildLinks: async () => ({ asked: 0, linked: 0, rejected: 0, errors: 0, disabled: true }),
    pending: () => 0, pair: async () => null, recordAdoptions: async () => ({ ...zero }), afterDistill: async () => ({ ...zero }),
    settle: () => null, tally: () => ({ success: [], failure: [], pending: [] }), list: () => [], getLink: () => null, getEpisode: () => null,
  }
}

export function createAssociations({ store, vault, llm, config, logger = console }) {
  const A = { ...ASSOC_DEFAULTS, ...(config.association || {}), enabled: associationEnabled(config) }
  if (!A.enabled) return disabledAssociations(A)
  const maxSim = A.maxSim ?? config.mergeSimilarity ?? 0.86
  const db = store.state
  const stats = { rejectReasons: {}, skipped: {} }
  db.exec(`
    CREATE TABLE IF NOT EXISTS assoc_episodes (
      id TEXT PRIMARY KEY, note_id TEXT NOT NULL, conv_key TEXT NOT NULL, refs_json TEXT NOT NULL,
      domain TEXT NOT NULL DEFAULT 'unknown', private INTEGER NOT NULL DEFAULT 0,
      paired INTEGER NOT NULL DEFAULT 0, ts TEXT NOT NULL
    );
    CREATE INDEX IF NOT EXISTS idx_assoc_ep_note ON assoc_episodes(note_id);
    CREATE TABLE IF NOT EXISTS assoc_links (
      id TEXT PRIMARY KEY, a_episode TEXT NOT NULL, b_episode TEXT NOT NULL,
      status TEXT NOT NULL, shared TEXT NOT NULL DEFAULT '', differences TEXT NOT NULL DEFAULT '',
      cand_title TEXT NOT NULL DEFAULT '', cand_practice TEXT NOT NULL DEFAULT '', cand_when TEXT NOT NULL DEFAULT '',
      work_title TEXT, work_practice TEXT, work_abstract TEXT, mixed INTEGER NOT NULL DEFAULT 0,
      card_note_id TEXT, history_json TEXT NOT NULL DEFAULT '[]', created TEXT NOT NULL, updated TEXT NOT NULL,
      UNIQUE(a_episode, b_episode)
    );
    CREATE TABLE IF NOT EXISTS assoc_outcomes (
      id INTEGER PRIMARY KEY AUTOINCREMENT, link_id TEXT NOT NULL, event_key TEXT NOT NULL, content_key TEXT NOT NULL,
      kind TEXT NOT NULL, result TEXT NOT NULL, refs_json TEXT NOT NULL DEFAULT '[]', detail TEXT NOT NULL DEFAULT '',
      judged_hash TEXT NOT NULL DEFAULT '', ts TEXT NOT NULL, updated TEXT NOT NULL,
      UNIQUE(link_id, event_key)
    );
    CREATE INDEX IF NOT EXISTS idx_assoc_out_content ON assoc_outcomes(link_id, content_key);
  `)
  const now = () => new Date().toISOString()
  const getLink = (id) => db.prepare('SELECT * FROM assoc_links WHERE id=?').get(id)
  const getEpisode = (id) => db.prepare('SELECT * FROM assoc_episodes WHERE id=?').get(id)
  const refsOf = (ep) => JSON.parse(ep?.refs_json || '[]')
  const rawOf = (ep) => refsOf(ep).map((r) => { try { return resolveRef(r, config)?.content || '' } catch { return '' } }).filter(Boolean)
  const noteText = (n) => n ? `${n.title}\n${n.sections?.['情境'] || ''}\n${n.sections?.['教训'] || ''}` : ''

  /* ------------------------------------------------------------ 片段：提炼写卡时登记 */
  /** 一条经验在一场会话里的出处 = 一个事件片段。同一会话同一组引用重复登记是幂等的。 */
  function recordEpisode({ noteId, convKey, refs, note = null }) {
    if (!A.enabled || !noteId || !convKey || !refs?.length) return null
    const sorted = [...new Set(refs.map(String))].sort()
    const id = `ep-${sha(`${convKey}\n${sorted.join('\n')}`).slice(0, 12)}`
    const priv = isPrivate(note) ? 1 : 0
    const domain = domainOf(note)
    db.prepare('INSERT OR IGNORE INTO assoc_episodes(id,note_id,conv_key,refs_json,domain,private,ts) VALUES(?,?,?,?,?,?,?)')
      .run(id, noteId, convKey, JSON.stringify(sorted), domain, priv, now())
    return id
  }

  /* ------------------------------------------------------------ 关联：整理时配对 */
  async function pair(epA, epB) {
    const [na, nb] = [store.getNote(epA.note_id), store.getNote(epB.note_id)]
    if (!na || !nb) return null
    const desc = (n) => `标题：${n.title}\n情境：${clean(n.sections['情境'], 200)}\n行动：${clean(n.sections['行动'], 200)}\n结果：${clean(n.sections['结果'], 160)}\n教训：${clean(n.sections['教训'], 240)}`
    const obj = parseJsonObject(await llm.chat([{ role: 'system', content: PAIR_PROMPT }, { role: 'user', content: `【A】\n${desc(na)}\n\n【B】\n${desc(nb)}` }]))
    const [a, b] = [epA.id, epB.id].sort()
    const id = `as-${sha(`${a}\n${b}`).slice(0, 10)}`
    const t = now()
    const c = obj.candidate || {}
    const practice = clean(c.action || c.practice)
    const reject = obj.related !== true || !practice ? 'unrelated' : rejectReason({ structure: clean(obj.structure || obj.shared), differences: clean(obj.differences), practice, fromA: clean(c.from_a), fromB: clean(c.from_b) }, [na, nb])
    if (reject) {
      stats.rejectReasons[reject] = (stats.rejectReasons[reject] || 0) + 1
      db.prepare('INSERT OR IGNORE INTO assoc_links(id,a_episode,b_episode,status,created,updated) VALUES(?,?,?,?,?,?)').run(id, a, b, 'rejected', t, t)
      return { id, status: 'rejected', reason: reject }
    }
    // 领域与私密只认笔记自己的标注（确定性来源）；模型判断只能收紧、不能放宽。范围不明按受限处理。
    // 只要有一端受限，模型组合出的文字就一律不给工作侧（改写后的私密事实拦不住），work_* 留空；
    // 工作侧能看到的只有人在那条笔记上亲手写的 share_abstract，而且每次召回时按当时的标注重新判定。
    // 收紧是粘性的：这个片段以前被判为受限，之后别的配对里模型说是工作也不放宽回去
    const sides = [[epA, 'A', na], [epB, 'B', nb]].map(([ep, k, n]) => {
      const now = domainOf(n)
      const domain = now === 'life' ? 'life' : now === 'work' && ep.domain === 'work' && obj.domains?.[k] !== 'life' ? 'work' : 'unknown'
      return { ep, domain, private: isPrivate(n) || ep.private || obj.private?.[k] === true ? 1 : 0 }
    })
    for (const s of sides) db.prepare('UPDATE assoc_episodes SET domain=?, private=? WHERE id=?').run(s.domain, s.private, s.ep.id)
    const mixed = sides.some((s) => s.domain !== 'work' || s.private) ? 1 : 0
    const work = { title: null, practice: null, abstract: null }
    db.prepare(`INSERT OR IGNORE INTO assoc_links(id,a_episode,b_episode,status,shared,differences,cand_title,cand_practice,cand_when,work_title,work_practice,work_abstract,mixed,history_json,created,updated)
      VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`).run(id, a, b, 'candidate', clean(obj.structure || obj.shared), clean(obj.differences), clean(c.title, 48), practice, clean(c.when, 200),
      work.title, work.practice, work.abstract, mixed, JSON.stringify([{ to: 'candidate', at: t, reason: '联想生成' }]), t, t)
    return { id, status: 'candidate', mixed: !!mixed, work_visible: !!work.practice }
  }

  /** 给还没配过对的片段找另一场景里「像但不是同一条」的经历，问模型能否组合。 */
  async function buildLinks() {
    const out = { asked: 0, linked: 0, rejected: 0, errors: 0 }
    if (!A.enabled || !llm) return out
    const vectors = store.vectors()
    const eps = db.prepare('SELECT * FROM assoc_episodes ORDER BY ts').all()
    const live = (ep) => { const n = store.getNote(ep.note_id); return n && ['active', 'candidate'].includes(n.status) && n.kind === 'experience' }
    const have = new Set(db.prepare('SELECT a_episode || char(10) || b_episode AS k FROM assoc_links').all().map((r) => r.k))
    for (const ep of eps.filter((e) => !e.paired)) {
      if (out.asked >= A.maxPairsPerRun) break
      // 笔记已归档/删除才算消费完；暂缺向量（向量服务没起）留到下一轮再配
      if (!live(ep)) { db.prepare('UPDATE assoc_episodes SET paired=1 WHERE id=?').run(ep.id); continue }
      const v = vectors.get(ep.note_id)
      if (!v) { out.waiting = (out.waiting || 0) + 1; continue }
      const self = store.getNote(ep.note_id)
      // 按相似度从高到低找第一对过得了预筛的（预筛不调模型，被跳过的原因记进 stats.skipped）
      const others = []
      for (const x of eps.filter((o) => o.id !== ep.id && o.conv_key !== ep.conv_key && o.note_id !== ep.note_id && vectors.has(o.note_id) && live(o))
        .map((o) => ({ o, sim: dot(v, vectors.get(o.note_id)) }))
        .filter((x) => x.sim >= A.minSim && x.sim < maxSim && !have.has([ep.id, x.o.id].sort().join('\n')))
        .sort((x, y) => y.sim - x.sim)) {
        const why = A.prefilter === false ? '' : skipPairReason(self, store.getNote(x.o.note_id), ep, x.o)
        if (why) { stats.skipped[why] = (stats.skipped[why] || 0) + 1; continue }
        others.push(x); break
      }
      // 本轮额度用完时不消费：要配的那一对留给下一轮
      if (others.length && out.asked >= A.maxPairsPerRun) break
      let ok = true
      for (const { o } of others) {
        out.asked++
        try { const r = await pair(ep, o); if (r?.status === 'candidate') out.linked++; else out.rejected++; have.add([ep.id, o.id].sort().join('\n')) }
        catch (e) { ok = false; out.errors++; logger?.warn?.(`[galaxy] 联想失败 ${ep.id}: ${e.message}`) }
      }
      if (ok) db.prepare('UPDATE assoc_episodes SET paired=1 WHERE id=?').run(ep.id)
    }
    out.skipped = { ...stats.skipped }; out.rejectReasons = { ...stats.rejectReasons }
    return out
  }

  /* ------------------------------------------------------------ 存量回填（手动） */
  /**
   * 给已入库的经验补登记事件片段：不重新提炼，只按卡片自己记下的 sessions 与 evidence。
   * 片段 = （会话，该会话名下的证据引用）；证据引用必须能用 resolveRef 回查到原文才登记（可核验出处）。
   * 有界：limit 张卡（按 created 由新到旧，可用 since 限日期、projects 限作用域）；
   * dryRun 只返回将要登记的计数，不写库；重跑幂等（片段 ID 由会话与引用算出）。
   * 隐私门槛不变：领域/私密照样只看笔记标注，范围不明的片段之后照样按受限处理。
   */
  function backfill({ limit = 200, since = '', projects = null, dryRun = true, verify = true } = {}) {
    const out = { scanned: 0, cards: 0, episodes: 0, existing: 0, skipped: { no_session_evidence: 0, unresolvable: 0, not_live: 0, private: 0 }, dryRun }
    const notes = store.allNotes("kind='experience' AND status IN ('active','candidate')")
      .filter((n) => !since || String(n.meta.created || '') >= since)
      .filter((n) => !projects || projects.some((p) => n.scope === `project:${p}` || (p === 'personal' && n.scope === 'personal')))
      .sort((a, b) => String(b.meta.created || '').localeCompare(String(a.meta.created || '')) || a.id.localeCompare(b.id))
      .slice(0, limit)
    const resolvable = new Map()
    const canResolve = (ref) => {
      if (!verify) return true
      if (!resolvable.has(ref)) { let ok = false; try { ok = !!resolveRef(ref, config)?.content } catch { ok = false } resolvable.set(ref, ok) }
      return resolvable.get(ref)
    }
    for (const n of notes) {
      out.scanned++
      const ev = (Array.isArray(n.meta.evidence) ? n.meta.evidence : []).map(String)
      const sessions = (Array.isArray(n.meta.sessions) ? n.meta.sessions : []).map(String)
      let any = false
      for (const sess of sessions) {
        // 证据引用里属于这场会话的那些：claude:<id>#… / loop:… 等按会话前缀认；认不出会话归属的不登记
        const sid = sess.replace(/^claude:/, '')
        const refs = ev.filter((r) => r.startsWith(`${sess}#`) || r.startsWith(`claude:${sid}#`) || (sess.startsWith('inbox:') && r.startsWith(`inbox:${sess.split(':')[1]}/`)))
        if (!refs.length) { out.skipped.no_session_evidence++; continue }
        const ok = refs.filter(canResolve)
        if (!ok.length) { out.skipped.unresolvable++; continue }
        const sorted = [...new Set(ok)].sort()
        const id = `ep-${sha(`${sess}\n${sorted.join('\n')}`).slice(0, 12)}`
        if (db.prepare('SELECT 1 FROM assoc_episodes WHERE id=?').get(id)) { out.existing++; any = true; continue }
        if (!dryRun) recordEpisode({ noteId: n.id, convKey: sess, refs: sorted, note: n })
        out.episodes++; any = true
      }
      if (any) out.cards++
    }
    return out
  }
  /* ------------------------------------------------------------ 结果：提炼时判定真实采用 */
  const openLinks = () => db.prepare("SELECT * FROM assoc_links WHERE status IN ('candidate','mature','needs_review')").all()
  const titleOf = (l) => l.cand_title

  /** 这场会话里提到了哪些联想（编号或标题）。只是提到不算采用，要再交给模型判定。 */
  function mentionedIn(conv) {
    const text = conv.messages.map((m) => m.content).join('\n')
    const ids = new Set(text.match(ID) || [])
    return openLinks().filter((l) => ids.has(l.id) || (titleOf(l) && titleOf(l).length >= 6 && text.includes(titleOf(l))))
  }

  async function recordAdoptions(conv) {
    const out = { judged: 0, adopted: 0, pending: 0, failures: 0, duplicates: 0, mentions: 0, matured: 0, reviewed: 0 }
    if (!A.enabled || !llm) return out
    const convHash = sha(conv.messages.map((m) => `${m.role}:${m.content}`).join('\n'))
    for (const l of mentionedIn(conv)) {
      // 联想自己的两端经历所在的会话不算采用
      const sources = [getEpisode(l.a_episode), getEpisode(l.b_episode)].map((e) => e?.conv_key)
      if (sources.includes(conv.key)) continue
      const prev = db.prepare('SELECT * FROM assoc_outcomes WHERE link_id=? AND event_key=?').get(l.id, conv.key)
      if (prev && (prev.judged_hash === convHash || ['success', 'failure'].includes(prev.result))) continue
      const map = new Map(conv.messages.map((m, i) => [`m${i + 1}`, m]))
      const lines = conv.messages.map((m, i) => `[m${i + 1}] ${m.role === 'user' ? '用户' : m.role === 'note' ? '笔记' : '助手'}: ${clean(m.content, 800)}`).join('\n')
      let obj
      try { obj = parseJsonObject(await llm.chat([{ role: 'system', content: ADOPT_PROMPT }, { role: 'user', content: `候选做法（${l.id}）：${titleOf(l)}\n${l.work_practice || l.cand_practice}\n\n对话：\n${lines.slice(0, 9000)}` }])) }
      catch (e) { logger?.warn?.(`[galaxy] 采用判定失败 ${l.id}: ${e.message}`); continue }
      out.judged++
      const refs = [...new Set((Array.isArray(obj.evidence) ? obj.evidence : []).map((t) => map.get(String(t).replace(/[[\]]/g, ''))?.ref).filter(Boolean))]
      const adopted = obj.adopted === true && refs.length > 0
      const result = !adopted ? 'none' : ['success', 'failure', 'pending'].includes(obj.outcome) ? obj.outcome : 'pending'
      const kind = adopted ? 'adopted' : 'mention'
      // 独立事件：同一段原话在另一场会话（重复导入、复制粘贴）里再出现，内容键相同，不算第二次
      const contentKey = adopted ? sha(refs.map((r) => clean(map.get([...map.keys()].find((k) => map.get(k).ref === r))?.content, 2000)).join('\n')).slice(0, 16) : ''
      const dupe = adopted && (db.prepare('SELECT 1 FROM assoc_outcomes WHERE link_id=? AND content_key=? AND event_key<>? LIMIT 1').get(l.id, contentKey, conv.key)
        || repeatsEarlierWords(config, db.prepare("SELECT refs_json FROM assoc_outcomes WHERE link_id=? AND kind='adopted' AND event_key<>?").all(l.id, conv.key).flatMap((r) => JSON.parse(r.refs_json)), refs))
      const t = now()
      db.prepare(`INSERT INTO assoc_outcomes(link_id,event_key,content_key,kind,result,refs_json,detail,judged_hash,ts,updated) VALUES(?,?,?,?,?,?,?,?,?,?)
        ON CONFLICT(link_id,event_key) DO UPDATE SET content_key=excluded.content_key,kind=excluded.kind,result=excluded.result,refs_json=excluded.refs_json,detail=excluded.detail,judged_hash=excluded.judged_hash,updated=excluded.updated`)
        .run(l.id, conv.key, dupe ? `dup:${contentKey}` : contentKey, dupe ? 'duplicate' : kind, result, JSON.stringify(refs), clean(obj.why, 300), convHash, prev?.ts || t, t)
      if (dupe) { out.duplicates++; continue }
      if (!adopted) { out.mentions++; continue }
      out.adopted++
      if (result === 'pending') out.pending++
      if (result === 'failure') out.failures++
      const r = settle(l.id)
      if (r === 'mature') out.matured++
      if (r === 'needs_review') out.reviewed++
    }
    return out
  }

  /** 只统计独立的真实采用：去重后的成功/失败事件。 */
  function tally(linkId) {
    const rows = db.prepare("SELECT event_key, content_key, result, refs_json FROM assoc_outcomes WHERE link_id=? AND kind='adopted'").all(linkId)
    const distinct = (res) => { const seen = new Set(); return rows.filter((r) => r.result === res && !seen.has(r.content_key) && seen.add(r.content_key)) }
    return { success: distinct('success'), failure: distinct('failure'), pending: distinct('pending') }
  }

  const pushHistory = (l, to, reason) => JSON.stringify([...JSON.parse(l.history_json || '[]'), { from: l.status, to, at: now(), reason }])

  /** 按结果推进生命周期：失败 → 复核；独立成功够数且无失败 → 成熟并写经验卡。 */
  function settle(linkId) {
    const l = getLink(linkId)
    if (!l) return null
    const c = tally(linkId)
    if (c.failure.length >= A.reviewOnFailures && l.status !== 'needs_review') {
      db.prepare('UPDATE assoc_links SET status=?, history_json=?, updated=? WHERE id=?').run('needs_review', pushHistory(l, 'needs_review', `采用后失败 ${c.failure.length} 次`), now(), l.id)
      if (l.card_note_id) {
        const card = store.getNote(l.card_note_id)
        if (card && card.status === 'active') {
          vault.updateMeta(card.path, lifecyclePatch(card, 'needs_review', { actor: 'process:associate', reason: `联想 ${l.id} 采用后出现反例` }))
          store.logUsage(card.id, 'contradicted', { session: c.failure.at(-1).event_key, ref: JSON.parse(c.failure.at(-1).refs_json)[0] || '', detail: `联想 ${l.id} 反例` })
        }
      }
      return 'needs_review'
    }
    if (l.status === 'candidate' && !c.failure.length && c.success.length >= A.matureMin) {
      // 经验卡只给两端都是工作经历的联想写（卡片会进普通召回）；含受限一端的只记成熟，不出卡
      const visible = workView(store, l)?.mode === 'open'
      let cardId = null
      if (visible) {
        const [ea, eb] = [getEpisode(l.a_episode), getEpisode(l.b_episode)]
        const [na, nb] = [store.getNote(ea?.note_id), store.getNote(eb?.note_id)]
        const evidence = [...new Set(c.success.flatMap((r) => JSON.parse(r.refs_json)))]
        const sessions = [...new Set(c.success.map((r) => r.event_key))]
        const card = vault.create({
          kind: 'experience', title: l.cand_title || l.cand_practice.slice(0, 24),
          meta: stampGenerated({ status: 'active', confidence: 0.75, scope: 'personal', domain: 'work', origin: 'associated', verified: true, evidence, sessions,
            association: l.id, tags: ['联想'], derived_from: [`[[${na.title}]]`, `[[${nb.title}]]`] }, { by: 'process:associate' }),
          body: `## 情境\n${l.shared}${l.cand_when ? `；可在以下情况试：${l.cand_when}` : ''}\n\n## 行动\n${l.cand_practice}\n\n## 结果\n独立采用 ${c.success.length} 次成功，无失败（联想 ${l.id}）。\n\n## 教训\n${l.cand_practice}\n\n## 适用边界\n${l.differences || '（未说明）'}\n\n## 联想自\n- [[${na.title}]]\n- [[${nb.title}]]`,
        })
        cardId = card.id
      }
      db.prepare('UPDATE assoc_links SET status=?, card_note_id=?, history_json=?, updated=? WHERE id=?')
        .run('mature', cardId, pushHistory(l, 'mature', `独立成功 ${c.success.length} 次${visible ? '' : '；含受限一端，不出经验卡'}`), now(), l.id)
      return 'mature'
    }
    return l.status
  }

  /** 提炼一批会话后调用：每场会话判定一次。 */
  async function afterDistill(conversations) {
    const totals = { judged: 0, adopted: 0, pending: 0, failures: 0, duplicates: 0, mentions: 0, matured: 0, reviewed: 0 }
    if (!A.enabled) return totals
    for (const conv of conversations) {
      const r = await recordAdoptions(conv)
      for (const k of Object.keys(totals)) totals[k] += r[k]
    }
    return totals
  }

  /** 还有没配完的片段（向量暂缺、上轮额度用完、模型出错）：cycle 据此决定无新增知识时也推进一次。 */
  const pending = () => db.prepare('SELECT COUNT(*) AS n FROM assoc_episodes WHERE paired=0').get().n

  const list = (where = '1=1', ...args) => db.prepare(`SELECT * FROM assoc_links WHERE ${where} ORDER BY updated DESC`).all(...args)
    .map((l) => ({ ...l, outcomes: db.prepare('SELECT event_key, kind, result, refs_json, detail FROM assoc_outcomes WHERE link_id=? ORDER BY id').all(l.id) }))

  return { enabled: true, recordEpisode, backfill, buildLinks, pending, pair, recordAdoptions, afterDistill, settle, tally, list, getLink, getEpisode, config: A }
}

/**
 * 召回侧（只读）：表不存在就什么也不给，不建表、不写任何流水。
 * 只返回工作侧许可字段；私密/生活一端的原文、标题都不出现在结果里。
 */
export function recallAssociations(store, query, { project = '', config = {}, limit = null } = {}) {
  const A = { ...ASSOC_DEFAULTS, ...(config.association || {}), enabled: associationEnabled(config) }
  if (!A.enabled) return { links: [], recent: [] }
  const db = store.state
  const exists = (t) => db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name=?").get(t)
  if (!exists('assoc_links') || !exists('assoc_episodes')) return { links: [], recent: [] }
  const q = queryTokens(query)
  if (!q.length) return { links: [], recent: [] }
  const cutoff = new Date(Date.now() - A.recentDays * 86_400_000).toISOString()
  const cover = (text) => { const set = new Set(tokenize(text)); const m = q.filter((t) => set.has(t)); return { n: m.length, c: m.length / q.length } }
  const ok = (x) => x.n >= 2 && x.c >= 0.3
  const max = limit ?? A.recallLimit
  const links = []
  for (const l of db.prepare("SELECT * FROM assoc_links WHERE status IN ('candidate','mature','needs_review')").all()) {
    // 每次召回都按两端笔记当前的标注重新判定可见性（撤销分享、改为生活/私密后立即不可见）
    const view = workView(store, l)
    if (!view?.practice) continue
    // 开放联想两端都是可见的工作经历：用两端卡片的标题与情境帮着判断「当前任务是不是这个场景」；受限联想只看人写的摘要
    const ends = view.mode === 'open' ? [l.a_episode, l.b_episode].map((id) => store.getNote(db.prepare('SELECT note_id FROM assoc_episodes WHERE id=?').get(id)?.note_id)).filter(Boolean)
      .map((n) => `${n.title} ${n.sections?.['情境'] || ''}`).join(' ') : ''
    const m = cover(`${view.title} ${view.practice} ${view.abstract} ${view.when} ${ends}`)
    if (!ok(m)) continue
    const card = view.mode === 'open' && l.card_note_id ? store.getNote(l.card_note_id) : null
    const eps = [l.a_episode, l.b_episode].map((id) => db.prepare('SELECT ts FROM assoc_episodes WHERE id=?').get(id)).filter(Boolean)
    const recent = eps.some((e) => e.ts >= cutoff)
    const weight = (l.status === 'mature' ? 2 : l.status === 'candidate' ? 1 : 0.5) * (recent ? 1.3 : 1)
    links.push({ id: l.id, status: l.status, mode: view.mode, title: view.title, practice: view.practice, abstract: view.abstract,
      card: card && card.status === 'active' ? card.title : null, score: m.c * weight, recent })
  }
  links.sort((a, b) => b.score - a.score)
  // 当前任务 → 近期入库、来自另一个场景（另一个项目）的经历：只给非私密、已知是工作侧的
  const recent = []
  const seen = new Set()
  for (const ep of db.prepare("SELECT * FROM assoc_episodes WHERE ts>=? AND private=0 AND domain='work' ORDER BY ts DESC LIMIT 200").all(cutoff)) {
    if (seen.has(ep.note_id)) continue
    const n = store.getNote(ep.note_id)
    if (!n || n.status !== 'active' || restrictedNote(n) || !associationCardVisible(store, n)) continue
    const other = String(n.scope || '').replace(/^project:/, '')
    if (!n.scope.startsWith('project:') || (project && String(project).replace(/\/+$/, '').endsWith(other))) continue
    const m = cover(`${n.title} ${n.sections['情境'] || ''} ${n.sections['教训'] || ''}`)
    if (!ok(m)) continue
    seen.add(ep.note_id)
    recent.push({ title: n.title, scene: other, lesson: clean(n.sections['教训'], 140), score: m.c })
  }
  recent.sort((a, b) => b.score - a.score)
  return { links: links.slice(0, max), recent: recent.slice(0, max) }
}

export function renderAssociations({ links, recent }) {
  const lines = []
  const mature = links.filter((l) => l.status === 'mature')
  const cand = links.filter((l) => l.status === 'candidate')
  const review = links.filter((l) => l.status === 'needs_review')
  if (mature.length) lines.push('## 联想成熟做法（多次独立采用成功）', ...mature.map((l) => `- ${clean(l.practice, 160)}${l.card ? ` [[${l.card}]]` : ''}（${l.id}）`))
  if (cand.length) lines.push('## 跨场景联想（候选，未验证，不能当作已确认做法）', ...cand.map((l) => `- ${clean(l.title, 40)}：${clean(l.practice, 150)}${l.abstract ? `；依据：${clean(l.abstract, 80)}` : ''}（${l.id}）`),
    '照这条候选做法做了，请在回复里写上它的编号（如 as-xxxx）和结果，才会被记为一次采用。')
  if (review.length) lines.push('## 联想需复核（采用后出现过失败，不能直接采用）', ...review.map((l) => `- ${clean(l.title, 40)}（${l.id}）`))
  if (recent.length) lines.push('## 其他场景的近期经历（可借鉴，注意场景差异）', ...recent.map((r) => `- 〔${r.scene}〕${r.lesson || r.title} [[${r.title}]]`))
  return lines.join('\n')
}
