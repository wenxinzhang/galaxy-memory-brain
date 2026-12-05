import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { openGalaxy } from '../lib/galaxy/index.js'
import { openEvo } from '../lib/galaxy/evo.js'
import { adopt, describeDraft, detect, detectStack, draftContract, softwareIdFromRemote } from '../lib/galaxy/evo-onboard.js'
import { createMcpHandlers } from '../lib/galaxy/mcp.js'

const ID = ['-c', 'user.name=t', '-c', 'user.email=t@t', '-c', 'commit.gpgsign=false']
const sh = (args, cwd) => { const r = spawnSync('git', args, { cwd, encoding: 'utf8' }); assert.equal(r.status, 0, r.stderr); return r.stdout.trim() }

function project(t, files, { remote, commit = true } = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'evo-onboard-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  const repo = join(dir, 'proj')
  for (const [rel, body] of Object.entries(files)) { mkdirSync(join(repo, rel, '..'), { recursive: true }); writeFileSync(join(repo, rel), body) }
  mkdirSync(repo, { recursive: true })
  sh(['init', '-q', '-b', 'main'], repo)
  if (remote) sh(['remote', 'add', 'origin', remote], repo)
  if (commit) { sh(['add', '-A'], repo); sh([...ID, 'commit', '-q', '--allow-empty', '-m', 'init'], repo) }
  const vault = join(dir, 'vault'); mkdirSync(vault)
  const g = openGalaxy({ vault, loopDb: join(dir, 'none.db'), claudeProjects: join(dir, 'none') }, { logger: null })
  t.after(() => g.close())
  return { repo, g, evo: openEvo(g, { workRoot: join(dir, 'evo') }) }
}

test('认技术栈：只认项目里已经写好的测试入口', (t) => {
  const node = project(t, { 'package.json': JSON.stringify({ scripts: { test: 'vitest run' } }), 'package-lock.json': '{}', 'src/a.js': '' })
  assert.deepEqual(detectStack(node.repo)[0].test.cmd, ['npm', 'test'])
  assert.deepEqual(detectStack(node.repo)[0].setup.cmd, ['npm', 'ci', '--no-audit', '--no-fund'])
  const stub = project(t, { 'package.json': JSON.stringify({ scripts: { test: 'echo "Error: no test specified" && exit 1' } }) })
  assert.equal(detectStack(stub.repo)[0].test, null, 'npm init 默认的假 test 脚本不算')
  const py = project(t, { 'pyproject.toml': '[tool.pytest.ini_options]\n', 'app/main.py': '' })
  assert.deepEqual(detectStack(py.repo).find((s) => s.stack === 'python').test.cmd, ['python', '-m', 'pytest', '-q'])
  const go = project(t, { 'go.mod': 'module x\n' })
  assert.deepEqual(detectStack(go.repo)[0].test.cmd, ['go', 'test', './...'])
  assert.equal(softwareIdFromRemote('https://github.com/acme/approval.git'), 'acme/approval')
  assert.equal(softwareIdFromRemote('git@github.com:acme/approval.git'), 'acme/approval')
  assert.equal(softwareIdFromRemote(''), null)
})

test('未登记的项目：起草契约（软件名取远程 owner/repo），只读不写文件', (t) => {
  const { repo, evo } = project(t, { 'package.json': JSON.stringify({ scripts: { test: 'node --test' } }), 'src/a.js': '', 'server/b.js': '' }, { remote: 'git@github.com:acme/approval.git' })
  const sub = detect(join(repo, 'src'), { listSoftware: evo.listSoftware })
  assert.equal(sub.ok, false, '在子目录里说话不能直接把整个仓库交给 Evo')
  assert.match(sub.reason, /只是仓库 .* 里的子目录（src\/）/)
  const info = detect(repo, { listSoftware: evo.listSoftware })
  assert.equal(info.registered, false)
  assert.equal(info.root, realpathSync(repo))
  assert.equal(info.software, 'acme/approval')
  assert.deepEqual(info.draft.editable, ['src/**', 'server/**'])
  assert.ok(info.draft.protected.includes('**/*.test.*') && info.draft.protected.includes('package.json') && info.draft.protected.includes('evo.json'))
  assert.equal(info.proposals_only, false)
  assert.ok(!existsSync(join(repo, 'evo.json')), 'detect 不写文件')
  assert.match(describeDraft(info), /还没接入 Evo[\s\S]*测试：`npm test`/)
})

test('接入：写 evo.json、只提交这一个文件、登记；工作区其他改动不受影响；已登记的直接认出', (t) => {
  const { repo, evo } = project(t, { 'package.json': JSON.stringify({ scripts: { test: 'node --test' } }), 'src/a.js': 'x\n' })
  writeFileSync(join(repo, 'src/a.js'), 'dirty\n')
  const r = adopt(repo, { evo })
  assert.equal(r.adopted, true)
  assert.equal(sh(['log', '-1', '--format=%s'], repo), 'evo: 接入星河大脑 Evo（进化契约）')
  assert.deepEqual(sh(['show', '--name-only', '--format=', 'HEAD'], repo).split('\n'), ['evo.json'])
  assert.equal(readFileSync(join(repo, 'src/a.js'), 'utf8'), 'dirty\n', '未提交的改动原样保留')
  assert.match(sh(['status', '--short'], repo), /src\/a\.js/)
  const again = detect(repo, { listSoftware: evo.listSoftware })
  assert.equal(again.registered, true)
  assert.equal(again.software, r.software)
  assert.equal(adopt(repo, { evo }).adopted, false, '重复接入不做事')
})

test('没有自动测试：只能出提案，run 被拒绝', async (t) => {
  const { repo, evo } = project(t, { 'README.md': '# x\n', 'src/a.txt': '' })
  const info = detect(repo, { listSoftware: evo.listSoftware })
  assert.equal(info.proposals_only, true)
  assert.match(describeDraft(info), /没认出自动测试——Evo 只能出修改提案/)
  const r = adopt(repo, { evo })
  const req = evo.submit({ software: r.software, feedback: '按钮点了没反应', kind: 'code' })
  await assert.rejects(() => evo.run(req.id), /只能出修改提案/)
})

test('不在 git 仓库或没有任何提交：说清楚原因，不起草', (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'evo-nogit-')); t.after(() => rmSync(dir, { recursive: true, force: true }))
  const vault = join(dir, 'v'); mkdirSync(vault)
  const g = openGalaxy({ vault, loopDb: join(dir, 'n.db'), claudeProjects: join(dir, 'n') }, { logger: null }); t.after(() => g.close())
  const evo = openEvo(g, { workRoot: join(dir, 'evo') })
  assert.match(detect(dir, { listSoftware: evo.listSoftware }).reason, /不在任何 git 仓库里/)
  const empty = project(t, { 'src/a.js': '' }, { commit: false })
  assert.match(detect(empty.repo, { listSoftware: empty.evo.listSoftware }).reason, /还没有任何提交/)
})

test('MCP：在未登记项目里提交 → 返回草稿；用户同意后 adopt → 再提交成功；不同意不能接入', async (t) => {
  const { repo, g } = project(t, { 'package.json': JSON.stringify({ scripts: { test: 'node --test' } }), 'src/a.js': '' }, { remote: 'https://github.com/acme/kanban.git' })
  const h = createMcpHandlers(g, { session: 'chat', cwd: repo })
  const first = await h.brain_evo_submit({ feedback: '导入飞书时重复' })
  assert.equal(first.needs_adoption, true)
  assert.equal(first.software, 'acme/kanban')
  assert.match(first.message, /同意后会在仓库根目录写入 evo.json/)
  await assert.rejects(() => h.brain_evo_adopt({ project: repo, confirmed: false }), /明确同意/)
  assert.ok(!existsSync(join(repo, 'evo.json')))
  const ok = await h.brain_evo_adopt({ project: repo, confirmed: true })
  assert.equal(ok.adopted, true)
  const second = await h.brain_evo_submit({ feedback: '导入飞书时重复' })
  assert.equal(second.software, 'acme/kanban')
  assert.equal(second.status, 'received')
})

test('草稿本身能通过契约校验', (t) => {
  const { repo } = project(t, { 'Cargo.toml': '[package]\nname="x"\n', 'src/main.rs': '' })
  const { contract, proposals_only } = draftContract(repo, { software: 'x/y' })
  assert.equal(proposals_only, false)
  assert.deepEqual(contract.test.cmd, ['cargo', 'test'])
})
