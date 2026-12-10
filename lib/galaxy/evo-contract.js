/**
 * Evo 进化契约：目标软件仓库根目录的 evo.json。
 * 它说明 Evo 能改哪里、哪里受保护、怎么验收、调用哪个 Bot。
 * 登记时记下指纹；之后仓库里的契约被改动，Evo 拒绝继续，必须由人重新登记——Bot 不能靠改契约放宽权限。
 */
import { createHash } from 'node:crypto'
import { existsSync, readFileSync, statSync } from 'node:fs'
import { isAbsolute, join, resolve } from 'node:path'

export const CONTRACT_FILE = 'evo.json'
const SOFTWARE_ID = /^[a-zA-Z0-9][a-zA-Z0-9._/-]{0,119}$/
const BRANCH = /^[a-zA-Z0-9][a-zA-Z0-9._/-]{0,119}$/

const fail = (msg) => { throw new Error(`evo.json 无效：${msg}`) }

function globList(value, field, { required = false } = {}) {
  if (value === undefined && !required) return []
  if (!Array.isArray(value) || (required && !value.length)) fail(`${field} 必须是非空的路径模式数组`)
  for (const p of value) {
    if (typeof p !== 'string' || !p.trim() || isAbsolute(p) || p.split('/').includes('..')) fail(`${field} 里的「${p}」必须是仓库内的相对路径模式`)
  }
  return value.map((p) => p.trim())
}

function command(value, field) {
  const cmd = value?.cmd
  if (!Array.isArray(cmd) || !cmd.length || cmd.some((a) => typeof a !== 'string' || !a)) fail(`${field}.cmd 必须是非空字符串数组（不经过 shell）`)
  const timeout = value.timeout_s === undefined ? 600 : value.timeout_s
  if (!Number.isInteger(timeout) || timeout < 1 || timeout > 7200) fail(`${field}.timeout_s 必须是 1–7200 的整数`)
  return { cmd: [...cmd], timeout_s: timeout }
}

/**
 * 指标闸（可选）：测试通过之后，再在基线和候选版本上各跑一次指标命令，候选不许变差。
 *   cmd        指标命令，stdout 最后一行是 JSON 对象
 *   checks     [{ key: "new.hit_rate", better: "higher"|"lower", max_regression: 0 }]
 *   snapshot   指标依赖的外部数据：{ env, exclude }
 *              env     这个环境变量指向的目录会在 Bot 动手之前拍成快照（.db 用 VACUUM INTO 保证一致），
 *                      基线和每个候选各拿一份快照副本跑，子进程里该变量改指副本——候选代码碰不到原数据
 *              exclude 快照里不要的相对路径（大体积原始数据、Evo 自己的工作目录等）
 */
function metricSpec(raw) {
  if (raw === undefined) return undefined
  if (!raw || typeof raw !== 'object') fail('metric 必须是对象')
  const checks = raw.checks
  if (!Array.isArray(checks) || !checks.length || checks.length > 20) fail('metric.checks 必须是 1–20 项')
  const norm = checks.map((c, i) => {
    if (!c || typeof c.key !== 'string' || !/^[A-Za-z0-9_]+(\.[A-Za-z0-9_]+)*$/.test(c.key)) fail(`metric.checks[${i}].key 必须是点分字段名`)
    if (!['higher', 'lower'].includes(c.better)) fail(`metric.checks[${i}].better 只能是 higher 或 lower`)
    const max = c.max_regression === undefined ? 0 : c.max_regression
    if (typeof max !== 'number' || !Number.isFinite(max) || max < 0) fail(`metric.checks[${i}].max_regression 必须是非负数`)
    return { key: c.key, better: c.better, max_regression: max }
  })
  // 目标线（可选）：{ "new.noise_chars": 300 }。请求针对的指标必须达到；其他指标基线已达到的不许跌破。
  let targets
  if (raw.targets !== undefined) {
    if (!raw.targets || typeof raw.targets !== 'object' || Array.isArray(raw.targets)) fail('metric.targets 必须是对象')
    targets = {}
    for (const [k, v] of Object.entries(raw.targets)) {
      if (!norm.some((c) => c.key === k)) fail(`metric.targets 里的「${k}」不在 checks 中`)
      if (typeof v !== 'number' || !Number.isFinite(v)) fail(`metric.targets.${k} 必须是数字`)
      targets[k] = v
    }
  }
  let snapshot
  if (raw.snapshot !== undefined) {
    const s = raw.snapshot
    if (!s || typeof s.env !== 'string' || !/^[A-Z_][A-Z0-9_]*$/.test(s.env)) fail('metric.snapshot.env 必须是环境变量名')
    // hide_from_agent：Bot 拿到的那份副本里再删掉这些（如留出评测题）；指标闸用的副本照常保留
    const hide = globList(s.hide_from_agent, 'metric.snapshot.hide_from_agent')
    snapshot = { env: s.env, exclude: globList(s.exclude, 'metric.snapshot.exclude'), ...(hide.length ? { hide_from_agent: hide } : {}) }
  }
  return { ...command(raw, 'metric'), checks: norm, ...(targets ? { targets } : {}), ...(snapshot ? { snapshot } : {}) }
}

/**
 * 诊断命令（可选，E4）：{ cmd, timeout_s, max_chars }。在指标快照上逐题列出召回明细，只读。
 * 跑在指标快照上，所以必须同时配 metric；max_chars 是写进提示词的上限（默认 8000）。
 */
function diagnoseSpec(raw, metric) {
  if (metric === undefined) fail('diagnose 需要同时配置 metric（诊断跑在指标快照上）')
  const max = raw?.max_chars === undefined ? 8000 : raw.max_chars
  if (!Number.isInteger(max) || max < 500 || max > 50000) fail('diagnose.max_chars 必须是 500–50000 的整数')
  return { ...command(raw, 'diagnose'), max_chars: max }
}

/** 校验契约对象，返回规范化后的副本。 */
export function validateContract(raw) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) fail('顶层必须是对象')
  if (typeof raw.software !== 'string' || !SOFTWARE_ID.test(raw.software)) fail('software 必须是稳定标识，如 owner/repo')
  const base = raw.base_branch === undefined ? 'main' : raw.base_branch
  if (typeof base !== 'string' || !BRANCH.test(base)) fail('base_branch 不是合法分支名')
  const protectedPaths = [...new Set([...globList(raw.protected, 'protected'), CONTRACT_FILE])]
  const agent = command(raw.agent, 'agent')
  if (!agent.cmd.some((a) => a.includes('{prompt}') || a.includes('{prompt_file}'))) fail('agent.cmd 必须包含 {prompt} 或 {prompt_file} 占位符')
  const reviewers = raw.reviewers === undefined ? [] : raw.reviewers
  if (!Array.isArray(reviewers) || reviewers.some((r) => typeof r !== 'string')) fail('reviewers 必须是字符串数组')
  const max = raw.max_attempts === undefined ? 3 : raw.max_attempts
  if (!Number.isInteger(max) || max < 1 || max > 10) fail('max_attempts 必须是 1–10 的整数')
  return {
    software: raw.software, base_branch: base,
    editable: globList(raw.editable, 'editable', { required: true }),
    protected: protectedPaths,
    test: command(raw.test, 'test'), agent, reviewers, max_attempts: max,
    ...(raw.setup === undefined ? {} : { setup: command(raw.setup, 'setup') }),
    ...(raw.metric === undefined ? {} : { metric: metricSpec(raw.metric) }),
    ...(raw.diagnose === undefined ? {} : { diagnose: diagnoseSpec(raw.diagnose, raw.metric) }),
    // 没有自动测试的项目：只出修改提案，不让 Bot 自动改代码（没有裁判就不比赛）
    ...(raw.proposals_only === true ? { proposals_only: true } : {}),
  }
}

export const fingerprint = (text) => createHash('sha256').update(text).digest('hex')

/** 读取仓库里的契约；返回 { repo, contract, fingerprint }。 */
export function readContract(repoPath) {
  const repo = resolve(repoPath)
  if (!existsSync(repo) || !statSync(repo).isDirectory()) throw new Error(`仓库目录不存在：${repo}`)
  const file = join(repo, CONTRACT_FILE)
  if (!existsSync(file)) throw new Error(`仓库里没有 ${CONTRACT_FILE}：${repo}`)
  const text = readFileSync(file, 'utf8')
  let raw
  try { raw = JSON.parse(text) } catch (e) { fail(`不是合法 JSON（${e.message}）`) }
  return { repo, contract: validateContract(raw), fingerprint: fingerprint(text) }
}

/** 路径模式 → 正则。支持 `**`（跨目录）、`*`（单层）、`?`；以 / 结尾或不含通配的目录前缀也按整棵子树匹配。 */
export function globToRegExp(pattern) {
  let p = pattern.replace(/^\.\//, '')
  if (p.endsWith('/')) p += '**'
  let out = ''
  for (let i = 0; i < p.length; i++) {
    const c = p[i]
    if (c === '*' && p[i + 1] === '*') {
      i++
      if (p[i + 1] === '/') { i++; out += '(?:.*/)?' } else out += '.*'
    } else if (c === '*') out += '[^/]*'
    else if (c === '?') out += '[^/]'
    else out += c.replace(/[.+^${}()|[\]\\]/g, '\\$&')
  }
  return new RegExp(`^${out}(?:/.*)?$`)
}

export function matchesAny(path, patterns) {
  return patterns.some((p) => globToRegExp(p).test(path))
}

/** 按契约检查改动清单：触及受保护路径或不在可改范围内的都算违规。 */
export function checkChanges(paths, contract) {
  const protectedHits = paths.filter((p) => matchesAny(p, contract.protected))
  const outside = paths.filter((p) => !protectedHits.includes(p) && !matchesAny(p, contract.editable))
  return { ok: !protectedHits.length && !outside.length, protected: protectedHits, outside }
}
