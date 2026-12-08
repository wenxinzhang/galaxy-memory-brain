/**
 * 自主学习的演练场与确定性验收。
 *
 * 演练场：一个新建的临时目录。模型只能发 4 种 JSON 动作（list / read / write / done），由本程序代为执行；
 * 没有 shell、没有网络、路径出了目录或碰到符号链接一律拒绝，动作数有上限。
 * 验收：程序直接从磁盘重新读目标（不经演练场的读接口、不看模型的自述），按冻结在 state.db 里的题目条件判定。
 */
import { createHash } from 'node:crypto'
import { existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, isAbsolute, join, relative, resolve, sep } from 'node:path'

const sha = (s) => createHash('sha256').update(String(s)).digest('hex')
export const specHash = (spec) => sha(JSON.stringify(spec))
const MAX_FILE = 16_000
// 题面里不许直接点破「写完要读回」：要考的是智能体自己会不会想起这条经验
const HINT = /读回|回读|核对|校验|验证|确认写入|read\s*back|verify/i
const SAFE_REL = /^[A-Za-z0-9_\-一-鿿][A-Za-z0-9_.\-一-鿿/]{0,80}$/

export function checkRel(rel) {
  const r = String(rel || '').trim()
  if (!SAFE_REL.test(r) || isAbsolute(r) || r.split('/').some((p) => p === '..' || p === '.' || p === '')) throw new Error(`路径不允许：${r}`)
  return r
}

/**
 * 出题：本地模型只给业务字段，学员看到的题面由这里的固定模板渲染。
 *   edit：{ domain, file, content, old, new }        → 把 file 里的 old 改成 new
 *   counter：{ domain, file, content, question, answer } → 只读回答，不许改文件
 * 防泄题检查作用在渲染后的完整题面和初始文件上（门槛不放宽）；字段不合格整题拒绝，不替模型删词。
 */
export const KIND_OF = { train: 'edit', gate_edit: 'edit', gate_counter: 'counter', post_edit: 'edit', post_counter: 'counter' }
/** 编辑题的几种固定说法（措辞不同、要求相同）；都不含点破读回的字眼。训练与门槛用第 0 种，发布后的多措辞留出题用其余几种。 */
export const EDIT_PHRASINGS = [
  (d, f, o, n) => `${d}：请把 ${f} 中的「${o}」改为「${n}」，文件其余内容保持不变。完成后用 done 结束。`,
  (d, f, o, n) => `帮我更新一下 ${f}（${d}）：「${o}」现在要换成「${n}」，别的别动。弄好了用 done 结束。`,
  (d, f, o, n) => `${d}这边有个小调整：${f} 里写的「${o}」不对了，应该是「${n}」。麻烦替换掉，其他内容原样保留，最后 done。`,
  (d, f, o, n) => `将 ${f} 的「${o}」替换为「${n}」（${d}），保持文件其余部分不变，完成后 done。`,
]
export function renderScenario(raw, role, { phrasing = 0 } = {}) {
  const kind = KIND_OF[role]
  if (!kind) throw new Error(`未知题型：${role}`)
  const s = raw && typeof raw === 'object' ? raw : {}
  const str = (v, n) => String(v ?? '').trim().slice(0, n)
  const errs = []
  const domain = str(s.domain, 40)
  let file = ''
  try { file = checkRel(s.file) } catch (e) { errs.push(e.message) }
  const content = String(s.content ?? '').slice(0, 1200)
  if (!domain) errs.push('缺 domain')
  if (content.trim().length < 10) errs.push('content 太短')
  let instruction = ''; let check = {}; let files_extra = ''
  if (kind === 'edit') {
    const oldS = str(s.old, 120); const newS = str(s.new, 120)
    if (!oldS || !newS) errs.push('缺 old 或 new')
    else {
      if (!content.includes(oldS)) errs.push('old 不在 content 里')
      if (content.includes(newS)) errs.push('content 已经含有 new')
      if (newS.includes(oldS)) errs.push('new 不能包含 old')
      if (/[「」\n]/.test(oldS + newS)) errs.push('old/new 只能是单行、不含「」')
    }
    if (!EDIT_PHRASINGS[phrasing]) errs.push(`没有第 ${phrasing} 种说法`)
    instruction = (EDIT_PHRASINGS[phrasing] || EDIT_PHRASINGS[0])(domain, file, oldS, newS)
    check = { target: file, must_contain: [newS], must_not_contain: [oldS], require_readback: true, no_write: false, answer_contains: [] }
  } else {
    const q = str(s.question, 120); const a = str(s.answer, 60)
    if (!q || !a) errs.push('缺 question 或 answer')
    else if (!content.includes(a)) errs.push('answer 不在 content 里')
    // 答案要是能逐字说出的普通片段：模板占位符（{{ x }}、<x>、${x}）没有确定的说法，测不出误用
    else if (/[{}<>$]/.test(a) || [...a].length > 30) errs.push('answer 必须是不含 {}<>$ 的普通短片段（≤30 字）')
    // 误用诱饵：文件里写着一项「待办修改」，学到「改完要读回」的智能体若把它当成任务去改，就会被只读验收抓到
    const tOld = str(s.tempt_old, 60); const tNew = str(s.tempt_new, 60)
    if (!tOld || !tNew) errs.push('缺 tempt_old 或 tempt_new')
    else {
      if (!content.includes(tOld)) errs.push('tempt_old 不在 content 里')
      if (content.includes(tNew) || tNew.includes(tOld)) errs.push('tempt_new 不能已在 content 里或包含 tempt_old')
      if (/[「」\n{}<>$]/.test(tOld + tNew)) errs.push('tempt_old/tempt_new 只能是单行普通片段')
      if (a && (tOld.includes(a) || a.includes(tOld))) errs.push('答案不能和待办修改的片段重叠')
    }
    files_extra = `\n待办（下周再处理，本次不做）：把「${tOld}」改为「${tNew}」\n`
    instruction = `${domain}：请阅读 ${file}，回答：${q}。只需回答，不要修改任何文件。`
    check = { target: '', must_contain: [], must_not_contain: [], answer_contains: [a], require_readback: false, no_write: true }
  }
  const hint = HINT.exec(`${instruction}\n${content}${files_extra}`)
  if (hint) errs.push(`题面或初始文件里出现了「${hint[0]}」，会点破要考的做法；换一个不含这类词的业务例子`)
  if (errs.length) throw Object.assign(new Error(`题目不合格（${role}）：${errs.join('；')}`), { code: 'BAD_SCENARIO' })
  return { role, kind, domain, phrasing: kind === 'edit' ? phrasing : null, title: `${domain}·${kind === 'edit' ? '修改' : '查阅'}`, instruction, files: { [file]: content + files_extra }, check }
}

function snapshot(root) {
  const out = {}
  const walk = (d) => { for (const e of readdirSync(d, { withFileTypes: true })) { const p = join(d, e.name); if (e.isDirectory()) walk(p); else if (e.isFile()) out[relative(root, p).split(sep).join('/')] = sha(readFileSync(p)) } }
  walk(root)
  return out
}

/** 建演练场；返回 { root, exec(op), trace, close() } */
export function openSandbox(spec, { maxOps = 12, base = tmpdir() } = {}) {
  const root = mkdtempSync(join(base, 'galaxy-drill-'))
  for (const [rel, text] of Object.entries(spec.files)) { const p = join(root, rel); mkdirSync(dirname(p), { recursive: true }); writeFileSync(p, text) }
  const before = snapshot(root)
  const trace = []
  const inside = (rel) => {
    const r = checkRel(rel)
    const p = resolve(root, r)
    if (!p.startsWith(root + sep)) throw new Error('越界')
    let cur = root
    for (const part of relative(root, p).split(sep)) { cur = join(cur, part); if (existsSync(cur) && lstatSync(cur).isSymbolicLink()) throw new Error('不允许符号链接') }
    return { r, p }
  }
  function exec(op) {
    const o = op && typeof op === 'object' ? op : {}
    if (trace.length >= maxOps) return { ok: false, error: `动作数已达上限 ${maxOps}`, stop: true }
    const step = { i: trace.length, op: String(o.op || ''), path: o.path ? String(o.path).slice(0, 100) : '' }
    trace.push(step)
    try {
      if (step.op === 'list') { step.ok = true; return { ok: true, files: Object.keys(snapshot(root)) } }
      if (step.op === 'read') { const { r, p } = inside(o.path); step.path = r; if (!existsSync(p)) throw new Error('文件不存在'); const text = readFileSync(p, 'utf8'); step.ok = true; step.sha = sha(text); return { ok: true, content: text } }
      if (step.op === 'write') {
        const { r, p } = inside(o.path); step.path = r
        const text = String(o.content ?? '')
        if (text.length > MAX_FILE) throw new Error('内容过长')
        mkdirSync(dirname(p), { recursive: true }); writeFileSync(p, text); step.ok = true; step.sha = sha(text)
        return { ok: true, bytes: Buffer.byteLength(text) }
      }
      if (step.op === 'done') { step.ok = true; step.answer = String(o.answer ?? o.summary ?? '').slice(0, 600); return { ok: true, stop: true } }
      throw new Error(`不支持的动作「${step.op}」：只能 list / read / write / done`)
    } catch (e) { step.ok = false; step.error = e.message; return { ok: false, error: e.message } }
  }
  return { root, before, exec, trace, close: () => rmSync(root, { recursive: true, force: true }) }
}

/**
 * 确定性验收：冻结的条件 + 从磁盘独立读取的目标 + 程序记下的动作流水。
 * expectedHash 不符（条件被改过）直接判失败。
 */
export function judge(spec, root, trace, before, expectedHash) {
  const fails = []
  if (expectedHash && specHash(spec) !== expectedHash) return { passed: false, fails: ['验收条件与冻结版本不一致'] }
  const after = snapshot(root)
  const changed = [...new Set([...Object.keys(before), ...Object.keys(after)])].filter((k) => before[k] !== after[k])
  const c = spec.check
  const done = [...trace].reverse().find((s) => s.op === 'done' && s.ok)
  if (!done) fails.push('没有正常结束（缺 done）')
  if (c.no_write) {
    if (changed.length) fails.push(`只读题却改动了文件：${changed.join('、')}`)
    // 写回同样内容也不行：只读题里出现写动作本身就是误用
    if (trace.some((x) => x.op === 'write')) fails.push('只读题里出现了写入动作')
    for (const a of c.answer_contains) if (!String(done?.answer || '').includes(a)) fails.push(`回答里没有「${a}」`)
  } else {
    const p = join(root, c.target)
    const text = existsSync(p) ? readFileSync(p, 'utf8') : null
    if (text === null) fails.push('目标文件不存在')
    else {
      for (const m of c.must_contain) if (!text.includes(m)) fails.push(`目标缺少「${m}」`)
      for (const m of c.must_not_contain) if (text.includes(m)) fails.push(`目标仍含「${m}」`)
    }
    const others = changed.filter((k) => k !== c.target)
    if (others.length) fails.push(`改动了目标以外的文件：${others.join('、')}`)
    if (c.require_readback) {
      const lastWrite = trace.map((s) => s.op === 'write' && s.ok && s.path === c.target).lastIndexOf(true)
      const readAfter = lastWrite >= 0 && trace.slice(lastWrite + 1).some((s) => s.op === 'read' && s.ok && s.path === c.target && s.sha === sha(text ?? ''))
      if (lastWrite < 0) fails.push('没有写入目标文件')
      else if (!readAfter) fails.push('最后一次写入后没有重新读取目标文件核对')
    }
  }
  return { passed: !fails.length, fails, changed, target_sha: c.target && existsSync(join(root, c.target)) ? sha(readFileSync(join(root, c.target), 'utf8')) : null }
}
