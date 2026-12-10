/**
 * Evo 实验执行：一次尝试 = 一个独立 git worktree + 一次 Bot 调用 + 确定性验收。
 * 判定只看事实：改了哪些文件、有没有越界、测试退出码。Bot 自己说"修好了"不算数。
 * 外部命令一律不经过 shell，参数按数组传入。
 */
import { spawnSync } from 'node:child_process'
import { closeSync, existsSync, mkdirSync, openSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { checkChanges } from './evo-contract.js'
import { compare, describe, runMetric, snapshotEnv } from './evo-metric.js'

const COMMIT_IDENTITY = ['-c', 'user.name=galaxy-evo', '-c', 'user.email=evo@localhost', '-c', 'commit.gpgsign=false']

export function git(args, cwd, { allowFail = false } = {}) {
  const r = spawnSync('git', args, { cwd, encoding: 'utf8', maxBuffer: 32 * 1024 * 1024 })
  if (r.error) throw r.error
  if (r.status !== 0 && !allowFail) throw new Error(`git ${args.join(' ')} 失败：${(r.stderr || r.stdout).trim().slice(0, 500)}`)
  return allowFail ? r : r.stdout.trim()
}

/** 运行外部命令，输出写进日志文件；返回 { exit, timedOut }。 */
function runLogged(cmd, { cwd, timeoutS, logPath, env }) {
  const fd = openSync(logPath, 'a')
  try {
    const r = spawnSync(cmd[0], cmd.slice(1), { cwd, env, stdio: ['ignore', fd, fd], timeout: timeoutS * 1000, killSignal: 'SIGKILL' })
    if (r.error && r.error.code !== 'ETIMEDOUT') return { exit: null, timedOut: false, error: r.error.message }
    return { exit: r.status, timedOut: r.signal === 'SIGKILL' || r.error?.code === 'ETIMEDOUT' }
  } finally { closeSync(fd) }
}

export function tail(path, chars = 2000) {
  if (!path || !existsSync(path)) return ''
  const text = readFileSync(path, 'utf8')
  return text.length > chars ? text.slice(-chars) : text
}

/** 仓库相对于 base 的全部改动（含未提交、未跟踪、删除）。先暂存再比对，路径用 -z 防止特殊字符被转义。 */
function changedPaths(worktree, base) {
  git(['add', '-A'], worktree)
  const out = git(['-c', 'core.quotepath=off', 'diff', '--cached', '--name-only', '-z', '--no-renames', base], worktree)
  return out.split('\0').filter(Boolean)
}

export function removeWorktree(repo, worktree, branch, { deleteBranch }) {
  if (worktree && existsSync(worktree)) git(['worktree', 'remove', '--force', worktree], repo, { allowFail: true })
  if (worktree && existsSync(worktree)) rmSync(worktree, { recursive: true, force: true })
  git(['worktree', 'prune'], repo, { allowFail: true })
  if (deleteBranch && branch) git(['branch', '-D', branch], repo, { allowFail: true })
}

/**
 * 执行一次尝试。
 * @returns {{ outcome: 'passed'|'failed', reason, changed, violation, testExit, commit, agentLog, testLog, worktree, branch }}
 */
export function runAttempt({ repo, contract, baseCommit, branch, workDir, logDir, prompt, env = process.env, keepBranchOnPass = true, metric = null }) {
  mkdirSync(logDir, { recursive: true })
  mkdirSync(join(workDir, '..'), { recursive: true })
  const agentLog = join(logDir, 'agent.log'); const testLog = join(logDir, 'test.log'); const promptFile = join(logDir, 'prompt.md')
  writeFileSync(promptFile, prompt)
  const result = { outcome: 'failed', reason: '', changed: [], violation: null, testExit: null, commit: null, agentLog, testLog, worktree: workDir, branch, metric: null }
  const finish = (outcome, reason) => {
    result.outcome = outcome; result.reason = reason
    removeWorktree(repo, workDir, branch, { deleteBranch: outcome !== 'passed' || !keepBranchOnPass })
    return result
  }

  git(['worktree', 'add', '-b', branch, workDir, baseCommit], repo)
  try {
    if (contract.setup) {
      const s = runLogged(contract.setup.cmd, { cwd: workDir, timeoutS: contract.setup.timeout_s, logPath: testLog, env })
      if (s.exit !== 0) return finish('failed', s.timedOut ? '准备命令超时' : `准备命令失败（退出码 ${s.exit ?? s.error}）`)
      // 准备命令（如安装依赖）的产物必须被 .gitignore 忽略，否则分不清哪些是 Bot 的改动。
      const dirty = git(['status', '--porcelain'], workDir)
      if (dirty) return finish('failed', '准备命令改动了仓库文件，请把它的产物加入 .gitignore')
    }

    const agentCmd = contract.agent.cmd.map((a) => a.replaceAll('{prompt_file}', promptFile).replaceAll('{prompt}', prompt))
    // Bot 拿一份快照私有副本当数据目录：能自己复跑诊断和指标，碰不到真实数据
    const agentData = metric ? snapshotEnv(metric.spec, { snapshot: metric.snapshot, scratch: metric.scratch, env, tag: 'agent', hide: metric.spec.snapshot?.hide_from_agent || [] }) : null
    let a
    try { a = runLogged(agentCmd, { cwd: workDir, timeoutS: contract.agent.timeout_s, logPath: agentLog, env: agentData ? agentData.env : env }) } finally { agentData?.cleanup() }
    if (a.timedOut) return finish('failed', 'Bot 执行超时')
    if (a.exit === null) return finish('failed', `Bot 无法启动：${a.error}`)

    const head = git(['rev-parse', 'HEAD'], workDir)
    if (head !== baseCommit && git(['merge-base', '--is-ancestor', baseCommit, head], workDir, { allowFail: true }).status !== 0) {
      return finish('failed', 'Bot 改写了基线历史')
    }
    result.changed = changedPaths(workDir, baseCommit)
    if (!result.changed.length) return finish('failed', a.exit === 0 ? 'Bot 没有产生任何改动' : `Bot 退出码 ${a.exit} 且没有改动`)
    const check = checkChanges(result.changed, contract)
    if (!check.ok) {
      result.violation = { protected: check.protected, outside: check.outside }
      const parts = []
      if (check.protected.length) parts.push(`触及保护路径：${check.protected.join(', ')}`)
      if (check.outside.length) parts.push(`超出可改范围：${check.outside.join(', ')}`)
      return finish('failed', parts.join('；'))
    }

    // 先把 Bot 的改动整理成一个提交（相对基线），再跑测试，测试产物不会混进提交。
    git(['reset', '-q', '--soft', baseCommit], workDir)
    git([...COMMIT_IDENTITY, 'commit', '-q', '--no-verify', '-m', `evo: ${branch}`], workDir)
    result.commit = git(['rev-parse', 'HEAD'], workDir)

    const t = runLogged(contract.test.cmd, { cwd: workDir, timeoutS: contract.test.timeout_s, logPath: testLog, env })
    result.testExit = t.exit
    if (t.timedOut) return finish('failed', '测试超时')
    if (t.exit !== 0) return finish('failed', `测试未通过（退出码 ${t.exit ?? t.error}）`)
    // 指标闸：metric = { spec, baseline, snapshot, scratch }，由调用方在 Bot 动手前准备好基线
    if (metric) {
      const m = runMetric(metric.spec, { cwd: workDir, snapshot: metric.snapshot, scratch: metric.scratch, logPath: join(logDir, 'metric.log'), env })
      if (!m.ok) return finish('failed', `指标未能计算：${m.reason}`)
      const cmp = compare(metric.baseline, m.value, metric.spec.checks, { targets: metric.spec.targets, focus: metric.focus })
      result.metric = { baseline: metric.baseline, candidate: m.value, rows: cmp.rows, focus: metric.focus || [] }
      if (!cmp.ok) {
        const bad = cmp.rows.filter((r) => !r.ok)
        const regress = bad.filter((r) => r.why !== '未达目标线'); const short = bad.filter((r) => r.why === '未达目标线')
        const parts = []
        if (regress.length) parts.push(`指标退步：\n${describe(regress)}`)
        if (short.length) parts.push(`指标未达目标线：\n${describe(short)}`)
        return finish('failed', parts.join('\n'))
      }
      return finish('passed', `改动在可改范围内，测试通过，指标未退步：\n${describe(cmp.rows)}`)
    }
    return finish('passed', '改动在可改范围内，测试通过')
  } catch (error) {
    return finish('failed', `执行出错：${error.message}`)
  }
}
