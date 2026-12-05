/**
 * 任何项目都能交给 Evo：先认出是哪个项目，没登记过就起草一份进化契约给使用者确认。
 *
 *   detect(dir)   只读：找到 git 仓库根、看有没有登记、认出技术栈和测试命令、起草契约
 *   adopt(dir)    使用者同意后才调用：把草稿写成仓库根目录的 evo.json 并登记（已有 evo.json 时不覆盖）
 *
 * 起草规则（都可以让使用者改）：
 *   - 测试命令只认项目里已经写好的（package.json 的 test 脚本、pytest、go test、cargo test、mvn/gradle）；
 *     认不出就不编造——契约标成 proposals_only，Evo 只出修改提案，不自动改代码；
 *   - 可改范围：常见源码目录；受保护：测试目录、依赖清单、CI 配置、evo.json 本身；
 *   - 软件标识：优先用 git 远程的 owner/repo，没有远程就用目录名。
 */
import { spawnSync } from 'node:child_process'
import { existsSync, readFileSync, realpathSync, statSync, writeFileSync } from 'node:fs'
import { basename, join, resolve } from 'node:path'
import { CONTRACT_FILE, validateContract } from './evo-contract.js'

const git = (args, cwd) => {
  const r = spawnSync('git', args, { cwd, encoding: 'utf8' })
  return r.status === 0 ? r.stdout.trim() : null
}

const read = (p) => { try { return readFileSync(p, 'utf8') } catch { return null } }
const json = (p) => { try { return JSON.parse(read(p)) } catch { return null } }
const isDir = (p) => { try { return statSync(p).isDirectory() } catch { return false } }

/** owner/repo：从 origin 远程解析；解析不了返回 null。 */
export function softwareIdFromRemote(url) {
  const m = /[:/]([A-Za-z0-9_.-]+)\/([A-Za-z0-9_.-]+?)(?:\.git)?\/?$/.exec(String(url || '').trim())
  return m ? `${m[1]}/${m[2]}` : null
}

const SOURCE_DIRS = ['src', 'lib', 'app', 'server', 'client', 'pkg', 'cmd', 'internal', 'bin', 'web', 'packages', 'backend', 'frontend']
const TEST_GLOBS = ['tests/**', 'test/**', '__tests__/**', 'spec/**', '**/*.test.*', '**/*.spec.*', '**/*_test.go', '**/test_*.py', '**/*_test.py']
const MANIFESTS = ['package.json', 'package-lock.json', 'pnpm-lock.yaml', 'yarn.lock', 'requirements.txt', 'pyproject.toml', 'poetry.lock',
  'go.mod', 'go.sum', 'Cargo.toml', 'Cargo.lock', 'pom.xml', 'build.gradle', 'build.gradle.kts', 'vitest.config.*', 'jest.config.*', 'pytest.ini', 'tox.ini', 'setup.cfg']

/** 认技术栈与测试命令。只认项目里已经存在的入口。 */
export function detectStack(root) {
  const has = (f) => existsSync(join(root, f))
  const found = []
  const pkg = json(join(root, 'package.json'))
  if (pkg) {
    const lock = has('pnpm-lock.yaml') ? 'pnpm' : has('yarn.lock') ? 'yarn' : 'npm'
    const script = pkg.scripts?.test
    const real = typeof script === 'string' && script.trim() && !/no test specified/i.test(script)
    found.push({
      stack: 'node',
      test: real ? { cmd: [lock, ...(lock === 'npm' ? ['test'] : ['test'])], timeout_s: 900 } : null,
      setup: has('node_modules') || has('package-lock.json') || has('pnpm-lock.yaml') || has('yarn.lock')
        ? { cmd: lock === 'npm' ? ['npm', 'ci', '--no-audit', '--no-fund'] : [lock, 'install', '--frozen-lockfile'], timeout_s: 900 } : null,
      why: real ? `package.json 的 test 脚本：${script}` : 'package.json 没有可用的 test 脚本',
    })
  }
  if (has('pyproject.toml') || has('pytest.ini') || has('setup.cfg') || has('requirements.txt')) {
    const cfg = `${read(join(root, 'pyproject.toml')) || ''}${read(join(root, 'pytest.ini')) || ''}${read(join(root, 'setup.cfg')) || ''}`
    const hasTests = isDir(join(root, 'tests')) || isDir(join(root, 'test')) || /pytest/.test(cfg)
    found.push({ stack: 'python', test: hasTests ? { cmd: ['python', '-m', 'pytest', '-q'], timeout_s: 900 } : null, setup: null, why: hasTests ? '有 tests 目录或 pytest 配置' : '没找到 Python 测试' })
  }
  if (has('go.mod')) found.push({ stack: 'go', test: { cmd: ['go', 'test', './...'], timeout_s: 900 }, setup: null, why: 'go.mod' })
  if (has('Cargo.toml')) found.push({ stack: 'rust', test: { cmd: ['cargo', 'test'], timeout_s: 1800 }, setup: null, why: 'Cargo.toml' })
  if (has('pom.xml')) found.push({ stack: 'java', test: { cmd: ['mvn', '-q', 'test'], timeout_s: 1800 }, setup: null, why: 'pom.xml' })
  else if (has('gradlew')) found.push({ stack: 'java', test: { cmd: ['./gradlew', 'test'], timeout_s: 1800 }, setup: null, why: 'gradlew' })
  return found
}

/** 起草契约。返回 { contract, proposals_only, notes }。contract 能通过 validateContract（proposals_only 时 test 用占位命令）。 */
export function draftContract(root, { software, agent } = {}) {
  const stacks = detectStack(root)
  const withTest = stacks.find((s) => s.test)
  const dirs = SOURCE_DIRS.filter((d) => isDir(join(root, d)))
  const editable = dirs.length ? dirs.map((d) => `${d}/**`) : ['**']
  const protectedPaths = [...TEST_GLOBS, ...MANIFESTS, '.github/**', '.gitlab-ci.yml', '.git/**', CONTRACT_FILE]
  const notes = stacks.map((s) => `${s.stack}：${s.why}`)
  if (!stacks.length) notes.push('没认出技术栈')
  if (!dirs.length) notes.push('没找到常见源码目录，可改范围先放成整个仓库（测试和依赖清单仍受保护），建议确认后收窄')
  const base = git(['symbolic-ref', '--short', 'HEAD'], root) || 'main'
  const raw = {
    software,
    base_branch: base,
    editable,
    protected: protectedPaths,
    test: withTest ? withTest.test : { cmd: ['false'], timeout_s: 60 },
    ...(withTest?.setup ? { setup: withTest.setup } : {}),
    agent: agent || { cmd: ['claude', '-p', '{prompt}', '--permission-mode', 'acceptEdits'], timeout_s: 1800 },
    max_attempts: 3,
    ...(withTest ? {} : { proposals_only: true }),
  }
  validateContract(raw)
  return { contract: raw, proposals_only: !withTest, notes }
}

/**
 * 认出这个目录属于哪个项目、登记了没有。只读，不改任何文件。
 * @param listSoftware evo.listSoftware
 */
export function detect(dir, { listSoftware }) {
  const start = resolve(dir || process.cwd())
  const root = git(['rev-parse', '--show-toplevel'], start)
  if (!root) return { ok: false, reason: `${start} 不在任何 git 仓库里。Evo 需要 git 来隔离每次试验，先 git init 再来。` }
  const real = (p) => { try { return realpathSync(p) } catch { return resolve(p) } }
  const registered = listSoftware().find((s) => s.repo && real(s.repo) === real(root))
  if (registered) return { ok: true, root, registered: true, software: registered.software, executor: registered.executor }
  // 说话的目录不是仓库根：可能是"大仓库里的一个子项目"。不能悄悄把整个大仓库交给 Evo。
  const subdir = git(['rev-parse', '--show-prefix'], start)?.replace(/\/+$/, '')
  if (subdir) {
    const top = subdir.split('/')[0]
    return { ok: false, root, subdir, reason: `${start} 只是仓库 ${root} 里的子目录（${top}/）。Evo 按整个 git 仓库试验和验收；` +
      `如果 ${top} 是一个独立项目，先把它拆成自己的仓库；如果就是要接入整个仓库，请在仓库根目录 ${root} 里说。` }
  }
  const fromRemote = softwareIdFromRemote(git(['remote', 'get-url', 'origin'], root))
  const software = fromRemote || basename(root).replace(/[^A-Za-z0-9._-]/g, '-').replace(/^[^A-Za-z0-9]+/, '') || 'project'
  const taken = listSoftware().find((s) => s.software === software)
  const id = taken ? `${software}-${basename(root)}`.slice(0, 120) : software
  const existing = existsSync(join(root, CONTRACT_FILE))
  if (existing) return { ok: true, root, registered: false, software: id, has_contract: true, next: '仓库里已有 evo.json，确认后直接登记即可' }
  if (!git(['rev-parse', '--verify', 'HEAD'], root)) return { ok: false, root, reason: '这个仓库还没有任何提交，Evo 需要一个基线提交才能开始。' }
  const draft = draftContract(root, { software: id })
  return { ok: true, root, registered: false, software: id, has_contract: false, draft: draft.contract, proposals_only: draft.proposals_only, notes: draft.notes }
}

/**
 * 使用者同意后：写 evo.json（不覆盖已有的）并登记。evo.json 需要进到基线提交里，
 * 所以这里还会把它单独提交一次（只提交这一个文件，不碰工作区其他改动）。
 */
export function adopt(dir, { evo, draft, commit = true }) {
  const info = detect(dir, { listSoftware: evo.listSoftware })
  if (!info.ok) throw new Error(info.reason)
  if (info.registered) return { ...info, adopted: false }
  const file = join(info.root, CONTRACT_FILE)
  if (!existsSync(file)) {
    const content = draft || info.draft
    validateContract(content)
    writeFileSync(file, JSON.stringify(content, null, 2) + '\n')
  }
  if (commit) {
    const add = spawnSync('git', ['add', '--', CONTRACT_FILE], { cwd: info.root, encoding: 'utf8' })
    if (add.status !== 0) throw new Error(`git add evo.json 失败：${add.stderr.trim()}`)
    const staged = git(['diff', '--cached', '--name-only', '--', CONTRACT_FILE], info.root)
    if (staged) {
      const c = spawnSync('git', ['-c', 'commit.gpgsign=false', 'commit', '-q', '--only', '-m', 'evo: 接入星河大脑 Evo（进化契约）', '--', CONTRACT_FILE], { cwd: info.root, encoding: 'utf8' })
      if (c.status !== 0) throw new Error(`提交 evo.json 失败：${(c.stderr || c.stdout).trim()}`)
    }
  }
  const r = evo.register(info.root)
  return { ...info, adopted: true, registered: true, software: r.software }
}

/** 给人看的草稿说明。 */
export function describeDraft(info) {
  if (!info.ok) return info.reason
  if (info.registered) return `已登记为 ${info.software}（${info.executor === 'local' ? '由 Evo 在本机试验' : `交给 ${info.executor}`}）。`
  if (info.has_contract) return `${info.root} 里已有 evo.json，同意后登记为 ${info.software}。`
  const c = info.draft
  return [
    `${info.root} 还没接入 Evo。起草的进化契约：`,
    `- 软件标识：${c.software}`,
    `- 基线分支：${c.base_branch}`,
    `- 可改：${c.editable.join('、')}`,
    `- 受保护（Bot 一碰就判失败）：测试、依赖清单、CI 配置、evo.json`,
    info.proposals_only ? '- 测试：没认出自动测试——Evo 只能出修改提案，不会自动改代码' : `- 测试：\`${c.test.cmd.join(' ')}\`${c.setup ? `（每次先跑 \`${c.setup.cmd.join(' ')}\`）` : ''}`,
    ...info.notes.map((n) => `- 识别依据：${n}`),
    '',
    `同意后会在仓库根目录写入 evo.json 并单独提交这一个文件，然后登记。`,
  ].join('\n')
}

