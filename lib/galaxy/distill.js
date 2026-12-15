/**
 * 提炼（L0 → L1）：把对话原文提炼成"经验卡"，写进 vault。
 *
 * 最小单位是**经验**（情境→行动→结果→教训→适用边界），不是原子事实。
 * 三道闸：
 *   1. 价值门槛（提示词 + 确定性规则）：30 天后没用的临时状态不进库。
 *   2. 权威门槛：规范（必须/禁止/倾向）只能出自用户原话；助手自己的建议最多是"候选"。
 *   3. 去重门槛：与已有笔记语义重复 → 不新建，只给旧笔记追加证据；
 *      若来自不同会话，记一次"印证"——重复出现本身就是这条经验成立的证据。
 */
import { homedir } from 'node:os'
import { existsSync, readFileSync, unlinkSync, writeFileSync } from 'node:fs'
import { basename, join } from 'node:path'
import { dot, parseJsonObject } from './llm.js'
import { goldQuestions, judgeEntity, judgeGenericBatch, rejectLog, stripGold } from './admission.js'
import { EPHEMERAL, VAGUE } from './distill-rules.js'
import { createSopIngest } from './sop-ingest.js'
import { stampGenerated } from './trust.js'
import { addRelation } from './correct.js'
export { EPHEMERAL, VAGUE }
import { buildChunks, repeatsEarlierWords, resolveRef } from './l0.js'
import { VOCABS, canonicalOf, readTypes, readVocab } from './ontology.js'
import { embedText, tokenize } from './store.js'
import { safeTitle } from './vault.js'
import { canMergeKnowledge, projectName, restrictionOf, values } from './lifecycle.js'
import { findSemanticDuplicate, lexicalDuplicate } from './duplicate.js'
import { createAssociations } from './associate.js'

// 账本版本：变了会把所有历史分块重新提炼一遍（耗模型），只在需要回填历史时才升。
export const PROMPT_VERSION = 'distill-v6'
// 提示词修订：盖在新笔记的 prompt 字段上，用来追溯这条笔记是哪一版提示词产出的；改提示词就升它。
// v6.1：经验/原则输出适用场景与环境（只收词表里的值），原则/决策输出相关实体。
export const PROMPT_REVISION = 'distill-v6.1'

const SYSTEM_PROMPT = `你是"星河大脑"的经验提炼器。输入是一段带 [mN] 编号的对话（用户与 AI 助手）。
你的任务：提炼出**以后还用得上的经验**，而不是罗列发生过的事实。只输出一个 JSON 对象，不要任何解释。

## 什么值得提炼
对每一条候选先自问："30 天后、换一个任务，这条还有用吗？" 没用就丢掉。
- 要：踩过的坑及其真正原因、被验证有效的做法、用户明确的长期偏好与硬性要求、带理由的决定、关键对象的稳定属性。
- 不要：临时状态（git 提交号、进程号、端口是否在监听、某次下载进度、当前分支是否干净）、寒暄、对话过程复述、助手的计划与猜测、只对"这一次/当前页面"有效的要求。
- 宁缺毋滥：没有值得留的就返回空数组。禁止为凑数编造。

## 输出结构
{
 "experiences": [{
   "title": "一句话标题（≤24字，说的是教训而不是过程）",
   "situation": "什么情境下遇到的（要能让人下次认出同类情境）",
   "action": "做了什么",
   "outcome": "结果如何",
   "verified": true,            // 结论有实据（命令输出、查到的文档、实测结果或用户确认）为 true；只是助手的猜测或未执行的计划为 false
   "lesson": "下次遇到同类情境应该怎么做、先查什么（可迁移的结论）",
   "boundary": "适用边界：在什么条件下成立/不成立",
   "scope": "personal|project",  // 只对当前项目成立写 project，否则 personal
   "confidence": 0.0,           // 0~1
   "entities": ["涉及的关键对象名"],
   "tags": ["2~4个主题词"],
   "valid_until": null,         // 明显会过期的写 YYYY-MM-DD，否则 null
   "applies_scene": [],         // 教训只在某类工作场景成立时填，取自「适用场景」表；哪里都成立就留空
   "applies_environment": [],   // 教训只在智能体运行在某台机器上时成立才填（如 星舟上免密 sudo），取自「适用环境」表；被操作的服务器/测试机不算，写进 entities；哪里都成立就留空
   "evidence": ["m3","m7"]
 }],
 "principles": [{                // 只收**用户亲口说**的长期规范；evidence 必须全是用户消息
   "title": "≤24字",
   "statement": "规范本身，一句话",
   "strength": "must|must_not|prefer",
   "applies_when": "在什么场合适用",
   "local_only": false,         // 用户说的是"这次/先这样"之类的临时要求则为 true
   "applies_scene": [], "applies_environment": [],   // 同经验：只在特定场景/环境成立时填，取自表；通用的留空
   "entities": ["规范涉及的关键对象名"],
   "evidence": ["m1"]
 }],
 "decisions": [{
   "title": "≤24字", "decision": "决定了什么", "reason": "为什么这样选", "alternatives": "放弃了什么",
   "entities": ["决定涉及的关键对象名"],
   "evidence": ["m5"]
 }],
 "procedures": [{                // 做一件事的完整流程（见下方「流程」一节）；没有就空数组
   "title": "≤24字，说的是做什么事", "domain": "领域/子领域", "triggers": ["2~5 个任务说法"], "stages": ["阶段名"],
   "steps": [{
     "id": "S1", "title": "动作", "stage": "所属阶段", "how": "具体做法：参数、路径、命令、模板、责任方",
     "check": "怎么确认这一步做对了", "rules": ["这一步必须遵守的规则"],
     "exceptions": [{ "signal": "观察到的异常", "action": "怎么处置、处置后从哪一步继续", "verified": true }],
     "branch": { "question": "按什么情况分叉", "options": [{ "when": "条件", "goto": "S3" }] },   // 没有分叉就省略
     "evidence": ["m3"]
   }],
   "acceptance": "整个流程做完怎么验收", "evidence": ["m1","m9"]
 }],
 "entities": [{ "name": "对象名", "type": "类型（如 设备/模型服务/项目/工具/人物）", "description": "一句话稳定描述" }],
 "feedback": [{                  // 仅当对话内容印证或推翻了"已有笔记"时填写；判定标准见下方「印证与推翻」
   "note": "N1", "signal": "confirmed|contradicted", "why": "一句话", "evidence": ["m4"]
 }]
}

## 流程
对话里出现"做一件事的完整做法"时输出 procedures：至少 3 个有先后的动作、最后有可检验的结果（测试通过、文件生成、用户确认、服务起来）、每一步都能对上 [mN]。
- 重点写**团队自己的做法**：具体参数、模板、责任方、检查点、踩过的坑和处置。教科书式的通用步骤写一句话即可。
- 不同情况走不同做法时用 branch；某步出错的处置写进 exceptions，不要另起一个流程。
- 属于某个流程某一步的规则，写进那一步的 rules，不再单独输出成 principles（用户亲口说的长期规范除外）。
- 只是一次性操作、换个任务就用不上的，不要输出。

## 印证与推翻（feedback）
- contradicted 只用于：对话证明这条笔记的**结论本身错了，或已经过时**（用户明确否定、实测结果相反、对象已改名/退役/换了做法）。
- 下面这些**不是** contradicted，不要填：
  - 本次是另一种情况、另一个原因、另一个场景，笔记没被用上（"本次不是 X 而是 Y"）；
  - 对话没有涉及笔记所说的情况，或证据不足以下结论（"若后续证实则反转"）；
  - 同一类文档换了模板或项目，要求不同——这是作用域不同，不是笔记错了。
- 助手**没照笔记做**而出了错、被用户纠正，说明笔记是对的：填 confirmed，evidence 必须指向出错或被纠正的那条 [mN]。
- 拿不准就不填。

## 纠错信号
标为"纠错信号"的行是系统记录的用户行为：打断助手、拒绝工具调用、工具报错。它们是最接近"哪里需要改变"的材料：
- 结合信号前助手在做什么、信号后用户怎么说、助手怎么改，提炼"被纠正"的经验：situation 写被纠正前助手在做什么，lesson 写正确做法。
- 只有信号、看不出正确做法的（比如只是打断，后面没说原因），不要猜原因，不提炼。
- 纠错信号不是用户原话，不能单独作为 principles 的证据；工具报错若只是一次性的输入错误，不提炼。

## 硬性规则
1. 每条都必须有 evidence（对话里的 [mN] 编号）；找不到出处就不要输出。
2. 助手说的话不等于事实：助手的建议、推断若没被用户确认或被结果验证，verified=false。
3. 用户的短确认（"好/可以/继续"）不构成规范。
4. 用中文书写，具体、可执行，不要空话（如"注意检查配置"这种不算教训）。
5. 标为"笔记"的内容是智能体自己写的学习笔记或记账，不是用户原话：可以从中提炼经验、决策、实体，但**不能**据此输出 principles。
6. applies_scene / applies_environment 只能写下方表里的名称；没有表、或表里没有合适的就留空，不要新造。填了就意味着换个场景/环境它不成立，拿不准就留空。`


/** 进程间互斥：锁文件里记 pid；持有者已不在或超过 40 分钟视为失效。拿不到锁返回 null。 */
export function acquireLock(path, staleMs = 40 * 60_000) {
  try {
    if (existsSync(path)) {
      const [pid, at] = readFileSync(path, 'utf8').split(' ').map(Number)
      let alive = false
      try { process.kill(pid, 0); alive = true } catch { alive = false }
      if (alive && Date.now() - at < staleMs) return null
      unlinkSync(path)
    }
    const owner = `${process.pid} ${Date.now()}`
    writeFileSync(path, owner, { flag: 'wx' })
    return () => { try { if (readFileSync(path, 'utf8') === owner) unlinkSync(path) } catch { /* 已被清理 */ } }
  } catch { return null }
}

const str = (v) => typeof v === 'string' ? v.trim() : v == null ? '' : String(v).trim()
const num = (v, d) => Number.isFinite(Number(v)) ? Math.max(0, Math.min(1, Number(v))) : d
const list = (v) => Array.isArray(v) ? v.map(str).filter(Boolean) : []

export function createDistiller({ vault, store, llm, config, recall = null, logger = console }) {
  // 跨场景联想：经验卡在每场会话里的出处登记成事件片段；会话里对联想做法的真实采用在这里判定
  let assoc
  const associations = () => assoc ??= createAssociations({ store, vault, llm, config, logger })
  // 项目名取目录名（Windows 路径也拆得开）；用户主目录、默认工作区不是项目，按个人范围存
  const scopeFor = (raw, conv) => {
    const name = projectName(conv.project)
    return str(raw.scope) === 'project' && name ? `project:${name}` : 'personal'
  }

  function resolveEvidence(tags, chunk) {
    const msgs = list(tags).map((t) => chunk.map.get(t.replace(/[\[\]]/g, ''))).filter(Boolean)
    return {
      refs: [...new Set(msgs.map((m) => m.ref))], hasUser: msgs.some((m) => m.role === 'user'),
      allUser: msgs.length > 0 && msgs.every((m) => m.role === 'user'),
      // 证据全是智能体自己的笔记：这是"学来的"，不是"经历过并验证的"。
      allNote: msgs.length > 0 && msgs.every((m) => m.role === 'note'),
    }
  }

  /** 确定性闸门：把模型输出规整成待写入的笔记草稿；不合格的带原因丢弃。 */
  function gate(obj, chunk, conv, vocab = {}) {
    const drafts = []; const dropped = []; const unlisted = []
    const drop = (kind, title, reason) => dropped.push({ kind, title: str(title).slice(0, 40), reason })
    // 适用场景/环境只收词表里的值（_本体/场景.md、_本体/环境.md，人可改）；词表外的叫法不进笔记，记进入库记录。
    // 没有词表就不填：召回端对没写适用条件的笔记一律视为通用，不会因此漏召回。
    const applies = (raw, title) => {
      const out = {}
      for (const [d, label] of Object.entries(VOCABS)) {
        const table = vocab[d] || []
        if (!table.length) continue
        const picked = []
        for (const v of values(raw['applies_' + d])) {
          const c = canonicalOf(table, v)
          if (c) { if (!picked.includes(c)) picked.push(c) } else unlisted.push({ kind: 'applies_' + d, title: str(title).slice(0, 40), reason: `不在${label}表：${v.slice(0, 30)}` })
        }
        if (picked.length) out['applies_' + d] = picked
      }
      return out
    }
    const LINKS = '\u0000LINKS\u0000'
    for (const e of Array.isArray(obj.experiences) ? obj.experiences : []) {
      const title = str(e.title); const lesson = str(e.lesson); const situation = str(e.situation)
      const ev = resolveEvidence(e.evidence, chunk)
      if (!title || lesson.length < 8 || situation.length < 6) { drop('experience', title, '缺少情境或教训'); continue }
      if (!ev.refs.length) { drop('experience', title, '没有可核对的证据'); continue }
      if (EPHEMERAL.test(`${title} ${lesson}`)) { drop('experience', title, '临时状态'); continue }
      if (VAGUE.test(lesson)) { drop('experience', title, '教训过于空泛'); continue }
      const verified = e.verified === true
      const confidence = num(e.confidence, 0.6)
      const entities = list(e.entities).slice(0, 6)
      drafts.push({
        kind: 'experience', title,
        meta: {
          // 学来的知识（证据只有笔记）先作候选，靠之后被用到、被印证来转正。
          status: verified && confidence >= 0.65 && !ev.allNote ? 'active' : 'candidate',
          confidence: verified && !ev.allNote ? confidence : Math.min(confidence, 0.6), scope: scopeFor(e, conv),
          valid_until: /^\d{4}-\d{2}-\d{2}$/.test(str(e.valid_until)) ? str(e.valid_until) : null,
          origin: ev.allNote ? 'learned' : 'distilled', verified, tags: list(e.tags).slice(0, 5),
          ...applies(e, title),
        },
        body: `## 情境\n${situation}\n\n## 行动\n${str(e.action) || '（未记录）'}\n\n## 结果\n${str(e.outcome) || '（未记录）'}${verified ? '' : '\n\n> 结果未在对话中得到验证。'}\n\n## 教训\n${lesson}\n\n## 适用边界\n${str(e.boundary) || '（未说明）'}${LINKS}`,
        evidence: ev.refs, entities,
      })
    }
    for (const p of Array.isArray(obj.principles) ? obj.principles : []) {
      const title = str(p.title); const statement = str(p.statement)
      const ev = resolveEvidence(p.evidence, chunk)
      if (!title || statement.length < 4) { drop('principle', title, '缺少内容'); continue }
      if (!ev.allUser) { drop('principle', title, '规范必须出自用户原话'); continue }
      if (p.local_only === true) { drop('principle', title, '只对这一次有效'); continue }
      const strength = ['must', 'must_not', 'prefer'].includes(p.strength) ? p.strength : 'prefer'
      drafts.push({
        kind: 'principle', title,
        meta: { status: 'active', strength, confidence: 0.85, scope: scopeFor(p, conv), origin: 'stated', ...applies(p, title) },
        body: `## 原则\n${statement}\n\n## 适用\n${str(p.applies_when) || '（未说明）'}${LINKS}`,
        evidence: ev.refs, entities: list(p.entities).slice(0, 6),
      })
    }
    for (const d of Array.isArray(obj.decisions) ? obj.decisions : []) {
      const title = str(d.title); const decision = str(d.decision)
      const ev = resolveEvidence(d.evidence, chunk)
      if (!title || decision.length < 4 || !ev.refs.length) { drop('decision', title, '缺少内容或证据'); continue }
      if (EPHEMERAL.test(`${title} ${decision}`)) { drop('decision', title, '临时状态'); continue }
      drafts.push({
        kind: 'decision', title,
        meta: { status: ev.hasUser ? 'active' : 'candidate', confidence: ev.hasUser ? 0.8 : 0.5, scope: scopeFor(d, conv), origin: ev.allNote ? 'learned' : 'distilled' },
        body: `## 决定\n${decision}\n\n## 理由\n${str(d.reason) || '（未记录）'}\n\n## 放弃的方案\n${str(d.alternatives) || '（未记录）'}${LINKS}`,
        evidence: ev.refs, entities: list(d.entities).slice(0, 6),
      })
    }
    const wanted = new Set(drafts.flatMap((d) => d.entities.map(safeTitle)))
    const entities = (Array.isArray(obj.entities) ? obj.entities : [])
      .map((e) => ({ name: safeTitle(str(e.name)), type: str(e.type) || '对象', description: str(e.description) }))
      .filter((e) => e.name.length >= 2 && e.name.length <= 30 && wanted.has(e.name) && e.description)
    // 只链接真实存在（或本次会新建）的实体，不留悬空链接。
    const linkable = new Set(entities.map((e) => e.name))
    for (const d of drafts) {
      const names = [...new Set(d.entities.map(safeTitle))].filter((n) => linkable.has(n) || store.getByTitle(n)?.kind === 'entity')
      d.entities = names
      d.body = d.body.replace(LINKS, names.length ? `\n\n## 相关\n${names.map((n) => `[[${n}]]`).join(' ')}` : '')
    }
    const feedback = (Array.isArray(obj.feedback) ? obj.feedback : [])
      .map((f) => ({ note: str(f.note), signal: str(f.signal), why: str(f.why), ev: resolveEvidence(f.evidence, chunk) }))
      .filter((f) => ['confirmed', 'contradicted'].includes(f.signal) && f.ev.refs.length)
    return { drafts, entities, feedback, dropped, unlisted }
  }

  /** 写入：语义重复则并入旧笔记，否则新建。 */
  async function commit(draft, conv, catalog, echoes, chunk) {
    const probe = { title: draft.title, body: draft.body }
    let vec = null
    try { vec = (await llm.embed([embedText(probe)], { timeout: 20_000 }))[0] } catch { vec = null }
    const lexical = new Set(store.ftsSearch(embedText(probe), 12).map(hit => hit.id))
    const candidates = []
    let exact = null
    const body = note => note.body.replace(/^# [^\n]+\n*/, '').trim()
    const decisionEvidence = refs => refs.slice(0, 4).map(ref => {
      const inChunk = [...chunk.map.values()].find(message => message.ref === ref)
      let message = inChunk
      if (!message) {
        try { message = resolveRef(ref, config) } catch { message = null }
      }
      return { ref, excerpt: message?.content?.slice(0, 500) }
    })
    const details = note => ({
      kind: note.kind, title: note.title, text: body(note), scope: note.meta.scope,
      strength: note.meta.strength, verified: note.meta.verified,
      evidence: note.kind === 'decision' ? decisionEvidence(note.evidence) : undefined,
    })
    for (const [id, entry] of catalog) {
      const sim = vec ? dot(vec, entry.vec) : 0
      if (entry.title !== safeTitle(draft.title) && !entry.sameBatch && !entry.sessions.includes(conv.key)
        && sim < config.mergeSimilarity && !lexical.has(id)) continue
      const note = vault.read(entry.path)
      if (!canMergeKnowledge(note, draft)) continue
      if (note.kind === draft.kind && note.meta.verified === draft.meta.verified && body(note) === body(draft)
        && (draft.kind !== 'decision' || draft.evidence.some(ref => note.evidence.includes(ref)))) {
        exact = { id, sim: 1, path: note.path }
        break
      }
      candidates.push({ id, sim, path: note.path, content: details(note),
        local: entry.sameBatch || entry.sessions.includes(conv.key) })
    }
    candidates.sort((a, b) => Number(b.local) - Number(a.local) || b.sim - a.sim)
    const best = exact || lexicalDuplicate(details(draft), candidates, tokenize) || await findSemanticDuplicate(details(draft), candidates.slice(0, 10), messages => llm.chat(messages))
    if (best) {
      const before = vault.read(best.path)
      if (!before) return { action: 'skipped' }
      // 回声不是证据：这条笔记本来就是在这场会话里被想起来、喂给模型的，
      // 模型照着它回答之后再被提炼出来，不能算"在另一场会话里独立印证"。
      if (echoes.has(best.id)) return { action: 'echo', id: best.id }
      // 复述不是印证：同一段原话（比如反复粘贴的提示词）在另一场会话里再出现，只补证据，不加分。
      const newSession = !before.sessions.includes(conv.key) && !repeatsEarlierWords(config, before.evidence, draft.evidence)
      const note = vault.addEvidence(best.path, { evidence: draft.evidence, sessions: [conv.key] })
      catalog.get(best.id).sessions = note.sessions
      if (note.kind === 'experience' && newSession) associations().recordEpisode({ noteId: best.id, convKey: conv.key, refs: draft.evidence, note })
      if (exact && newSession && (draft.kind !== 'experience' || draft.meta.verified === true)) {
        store.logUsage(best.id, 'confirmed', { session: conv.key, ref: draft.evidence[0] || '', detail: `再次出现：${draft.title}` })
      }
      return { action: 'merged', id: best.id, sim: best.sim }
    }
    const note = vault.create({
      kind: draft.kind, title: draft.title,
      meta: stampGenerated({ ...draft.meta, prompt: PROMPT_REVISION, sessions: [conv.key], evidence: draft.evidence }, { by: `model:${llm.lastModel || config.llmModel}` }),
      body: draft.body,
    })
    catalog.set(note.id, { vec, title: note.title, path: note.path, sessions: note.sessions, sameBatch: true })
    if (note.kind === 'experience') associations().recordEpisode({ noteId: note.id, convKey: conv.key, refs: draft.evidence, note })
    return { action: 'created', id: note.id, path: note.path }
  }

  /** 对话原文里出现了哪些受限条目的原话：返回要继承的岗位与私有标记；没有返回 null。 */
  function restrictedEchoes(text) {
    const flat = String(text || '').normalize('NFKC').replace(/\s+/g, '')
    if (!flat) return null
    const ids = []; const audience = new Set(); let priv = false
    for (const n of store.allNotes("kind IN ('principle','decision','experience','fact','procedure')")) {
      const r = restrictionOf(n)
      if (!r) continue
      const keys = [n.meta?.source_quote, n.sections?.['决定'], n.sections?.['原则'], n.sections?.['教训'], n.title]
        .map((k) => String(k || '').normalize('NFKC').replace(/\s+/g, '').replace(/…$/, '')).filter((k) => k.length >= 8)
      if (!keys.some((k) => flat.includes(k))) continue
      ids.push(n.id); r.audience.forEach((a) => audience.add(a)); if (r.visibility === 'private') priv = true
    }
    return ids.length ? { ids, audience: [...audience], private: priv } : null
  }

  async function distillChunk(conv, chunk, catalog) {
    // 给模型看几条相关的已有笔记，让它判断这段对话是印证还是推翻了它们（自动反馈的来源）。
    let known = []
    if (recall) {
      const userText = [...chunk.map.values()].filter((m) => m.role === 'user').map((m) => m.content).join('\n').slice(0, 600)
      try { known = (await recall.recall(userText, { project: conv.project, k: 5, log: false })).hits.map((h) => h.note) } catch { known = [] }
    }
    const knownText = known.length
      ? `\n\n## 已有笔记（若本段对话印证或推翻了其中某条，填进 feedback；不要重复提炼它们）\n${known.map((n, i) => `[N${i + 1}] ${n.title}：${(n.sections['教训'] || n.sections['原则'] || n.sections['决定'] || n.sections._lead || '').replace(/\s+/g, ' ').slice(0, 140)}`).join('\n')}`
      : ''
    const types = readTypes(config)
    const vocab = Object.fromEntries(Object.entries(VOCABS).map(([d, name]) => [d, readVocab(config, name)]))
    const vocabText = Object.entries(VOCABS).map(([d, name]) => vocab[d].length
      ? `\n\n## 适用${name}（applies_${d} 只能填这里的名称）\n${vocab[d].map((t) => `${t.name}：${t.description}`).join('\n')}` : '').join('')
    const typeText = types.length ? `\n\n## 实体类型（entities[].type 优先从中选择，都不合适才新造）\n${types.map((t) => `${t.name}：${t.description}`).join('\n')}` : ''
    const messages = [
      { role: 'system', content: SYSTEM_PROMPT },
      { role: 'user', content: `对话标题：${conv.title}\n\n${chunk.text}${knownText}${typeText}${vocabText}\n\n请输出 JSON。` },
    ]
    // 本地小模型偶尔吐出坏 JSON：重试一次；仍然不行就让这一块记为失败，下次再提炼，绝不猜。
    let obj
    try { obj = parseJsonObject(await llm.chat(messages)) }
    catch (e) { if (!/JSON/i.test(e.message) || e.code === 'TRUNCATED') throw e; obj = parseJsonObject(await llm.chat(messages, { temperature: 0.4 })) }
    const { drafts, entities, feedback, dropped, unlisted } = gate(obj, chunk, conv, vocab)
    // 权限继承：这段对话原文里出现了受限条目（岗位限定或私有）的原话，提炼出的卡一律继承同样的限制并保持候选，
    // 不能把受限内容洗成不限岗位、已生效的公开卡。拿不准就按受限处理。
    const inherited = restrictedEchoes(chunk.text)
    if (inherited) for (const d of drafts) {
      d.meta = { ...d.meta, status: 'candidate', confidence: Math.min(Number(d.meta.confidence) || 0.5, 0.5),
        ...(inherited.audience.length ? { audience: inherited.audience } : {}), ...(inherited.private ? { visibility: 'private' } : {}),
        restricted_from: inherited.ids }
    }
    const echoes = new Set(store.recalledIn(conv.key))
    const result = { created: 0, merged: 0, dropped: dropped.length, feedback: 0, notes: [], dropped_detail: dropped }
    // 实体也要过入库准则：文件名、文档版本、通用常识不建卡；被拒的记进入库记录
    const reject = rejectLog(config.vault)
    const where = [...chunk.map.values()].map((m) => m.ref).filter(Boolean).slice(0, 2)
    // 新建实体时就按类型表归一（别名 → 规范类型），入库判定也按规范类型走；表里没有的叫法照写，记进入库记录，等 galaxy ontology 统一
    const fresh = entities.filter((e) => !store.getByTitle(e.name) && !vault.read(`实体/${e.name}.md`))
      .map((e) => { const canon = canonicalOf(types, e.type); return { ...e, type: canon || e.type, typeListed: !types.length || !!canon } })
    const ruled = fresh.map((e) => ({ e, j: judgeEntity({ title: e.name, body: e.description, meta: { type: e.type } }, { inbound: 1 }) }))
    const ask = ruled.filter((x) => x.j.keep && x.j.needsModel)
    const verdicts = ask.length ? await judgeGenericBatch(llm, ask.map((x) => ({ title: x.e.name, body: x.e.description, meta: { type: x.e.type } })), parseJsonObject) : []
    ask.forEach((x, i) => { x.j = verdicts[i] })
    for (const { e, j } of ruled) {
      if (!j.keep) { dropped.push({ kind: 'entity', title: e.name, reason: j.reason }); continue }
      if (!e.typeListed) unlisted.push({ kind: 'entity_type', title: e.name, reason: `类型不在类型表：${e.type}` })
      vault.create({ kind: 'entity', title: e.name, meta: { status: 'active', type: e.type, origin: 'distilled', confidence: 0.6 }, body: `${e.description}` })
    }
    const refused = new Set(ruled.filter((x) => !x.j.keep).map((x) => x.e.name))
    if (refused.size) for (const d of drafts) {
      d.entities = d.entities.filter((n) => !refused.has(n))
      d.body = d.body.replace(/\[\[([^\]]+)\]\]/g, (all, t) => (refused.has(t) ? t : all)).replace(/\n\n## 相关\n[^\[\n]*$/, '')
    }
    for (const d of dropped) reject({ source: 'distill', kind: d.kind, title: d.title, reason: d.reason, session: conv.key, evidence: where })
    // 不是拒收，是"本体里还没有这个叫法"：照样入库，只留记录给人或 galaxy ontology 处理
    for (const u of unlisted) reject({ source: 'distill', kind: u.kind, title: u.title, reason: u.reason, session: conv.key, evidence: where, unlisted: true })
    result.dropped = dropped.length
    if (Array.isArray(obj.procedures) && obj.procedures.length) {
      const ingest = createSopIngest({ store, vault, llm, config })
      for (const p of obj.procedures.slice(0, 3)) {
        const r = await ingest.ingest(p, { resolve: (tags) => resolveEvidence(tags, chunk), session: conv.key })
        if (r.action === 'created') { result.created++; result.notes.push(r.path); result.procedures = (result.procedures || 0) + 1 }
        else if (r.action === 'revised') result.merged++
        else if (r.action === 'rejected') result.dropped++
      }
    }
    const gold = goldQuestions(config.vault)
    for (const d of drafts) {
      if (gold.length) { d.title = stripGold(d.title, gold).text; d.body = stripGold(d.body, gold).text }
      const r = await commit(d, conv, catalog, echoes, chunk)
      if (r.action === 'created') { result.created++; result.notes.push(r.path) }
      else if (r.action === 'merged') result.merged++
    }
    for (const f of feedback) {
      const n = known[Number(/^N(\d+)$/.exec(f.note)?.[1]) - 1]
      // 同样的回声规则：被想起过的笔记在本场会话里"被印证"不作数；"被反驳"是真信息，照记。
      if (n && f.signal === 'confirmed' && echoes.has(n.id)) continue
      if (n && store.logUsage(n.id, f.signal, { session: conv.key, ref: f.ev.refs[0], detail: f.why })) {
        result.feedback++
        // 反驳关系持久化（不再每次运行时临时推断）：记下是哪场会话、为什么
        if (f.signal === 'contradicted') try { vault.updateMeta(n.path, { relations: addRelation(n.meta, 'contradicted_by', `${conv.key}#${f.ev.refs[0] || ''}`) }) } catch { /* 写失败不挡提炼 */ }
      }
    }
    return result
  }

  /** 助手在回答里用 [[标题]] 标注了哪条笔记 → 记一次"被引用"。 */
  function detectCitations(conv) {
    let n = 0
    for (const m of conv.messages) {
      if (m.role !== 'assistant' || !m.content.includes('[[')) continue
      for (const mm of m.content.matchAll(/\[\[([^\]|#\n]+)/g)) {
        const note = store.getByTitle(mm[1].trim())
        if (note && store.logUsage(note.id, 'cited', { session: conv.key, ref: m.ref })) n++
      }
    }
    return n
  }

  /**
   * 提炼一批对话。台账按 "对话#分块" 记 hash：内容没变就跳过，所以可以反复安全地跑。
   * @param {{force?: boolean, idleMinutes?: number, limit?: number, onProgress?: Function}} opts
   */
  async function run(conversations, { force = false, idleMinutes = 20, limit = Infinity, onProgress = null } = {}) {
    const totals = { conversations: 0, chunks: 0, skipped: 0, created: 0, merged: 0, dropped: 0, feedback: 0, cited: 0, errors: 0 }
    // 同一时间只允许一个提炼在跑（DSH 定时、launchd 定时、会话结束的 hook 可能撞车），否则会重复建卡。
    const release = acquireLock(join(config.stateDir, 'distill.lock'))
    if (!release) return { ...totals, busy: true }
    try { return await runLocked(conversations, { force, idleMinutes, limit, onProgress }, totals) } finally { release() }
  }

  async function runLocked(conversations, { force, idleMinutes, limit, onProgress }, totals) {
    await store.sync(vault, llm)
    const vectors = store.vectors()
    const catalog = new Map(store.allNotes().filter(n => ['experience', 'principle', 'decision'].includes(n.kind))
      .map(n => [n.id, { vec: vectors.get(n.id), title: n.title, path: n.path, sessions: list(n.meta.sessions) }]))
    const cutoff = new Date(Date.now() - idleMinutes * 60_000).toISOString()
    let done = 0
    for (const conv of conversations) {
      // 还在进行中的对话先不碰，等它安静下来再提炼，避免对半截内容下结论。
      // 笔记写完就是完整的，不用等。
      const live = conv.messages.some((m) => m.role !== 'note')
      if (!force && live && conv.lastTime && conv.lastTime > cutoff) { totals.skipped++; continue }
      totals.conversations++
      for (const chunk of buildChunks(conv)) {
        if (done >= limit) break
        const key = `${conv.key}#${chunk.index}`
        const prev = store.ledgerGet(key)
        if (prev && prev.hash === chunk.hash && prev.prompt_version === PROMPT_VERSION && prev.status === 'ok') { totals.skipped++; continue }
        // 同一段内容刚失败过：一天内不再重试，免得每半小时白耗一次模型。
        if (prev && prev.hash === chunk.hash && prev.prompt_version === PROMPT_VERSION && prev.status === 'error' && !force && Date.now() - Date.parse(prev.ts) < 86_400_000) { totals.skipped++; continue }
        if (!chunk.hasUser && !chunk.hasNote) { store.ledgerPut(key, { hash: chunk.hash, prompt_version: PROMPT_VERSION, status: 'ok' }); continue }
        try {
          const r = await distillChunk(conv, chunk, catalog)
          store.ledgerPut(key, { hash: chunk.hash, prompt_version: PROMPT_VERSION, status: 'ok', created: r.created, merged: r.merged, dropped: r.dropped })
          totals.chunks++; totals.created += r.created; totals.merged += r.merged; totals.dropped += r.dropped; totals.feedback += r.feedback
          onProgress?.({ key, title: conv.title, ...r })
          if (r.created) await store.sync(vault, null)
        } catch (e) {
          totals.errors++
          store.ledgerPut(key, { hash: chunk.hash, prompt_version: PROMPT_VERSION, status: 'error', error: e.message })
          logger?.warn?.(`[galaxy] 提炼失败 ${key}: ${e.message}`)
        }
        done++
      }
      totals.cited += detectCitations(conv)
      // 对已有联想做法的真实采用与结果（只被提到不算）；同一场会话内容没变不重复判定
      try {
        const a = await associations().recordAdoptions(conv)
        for (const [k, v] of Object.entries(a)) if (v) { totals.associations = totals.associations || {}; totals.associations[k] = (totals.associations[k] || 0) + v }
      } catch (e) { logger?.warn?.(`[galaxy] 联想采用记录失败 ${conv.key}: ${e.message}`) }
    }
    await store.sync(vault, llm)
    return totals
  }

  return { run, gate, detectCitations, associations }
}
