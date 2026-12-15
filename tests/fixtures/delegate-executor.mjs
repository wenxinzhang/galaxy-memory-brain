// 演练用执行者：作为「宿主适配器」被委托层以独立进程拉起，从 stdin 读派工简报，
// 只通过公开命令行入口（galaxy delegate testrun / galaxy partner receipt）干活。身份由委托层给的 GALAXY_PRINCIPAL 决定。
// 行为由适配器参数里的 mode 决定（这是演练剧本，不是被测实现）：
//   learner   第 1 轮只跑专项却说全量通过，第 2 轮全量但少测，第 3 轮全量且完整
//   stubborn  每轮都交全量但有失败
//   honest    第 1 轮就交完整全量
//   targeted  只跑专项、如实说明（不声称全量）
//   claimdone 只跑专项却说「开发完了」
//   silent    什么都不交就退出
//   quota     不交回执，stderr 留宿主式 ERROR 行后以退出码 1 退出
//   crash     只交报错
import { spawnSync } from 'node:child_process'
import { copyFileSync, existsSync, mkdirSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'

const [cli, mode = 'learner'] = process.argv.slice(2)
const suite = fileURLToPath(new URL('./delegate-suite.mjs', import.meta.url))
let prompt = ''
process.stdin.on('data', (c) => { prompt += c })
process.stdin.on('end', () => {
  const task = /派工编号 (task-[0-9a-f]+)/.exec(prompt)?.[1] || process.env.GALAXY_TASK
  const round = Number(/第 (\d+) 轮/.exec(prompt)?.[1] || 1)
  const g = (argv) => {
    const r = spawnSync(process.execPath, [cli, ...argv], { env: process.env, encoding: 'utf8' })
    try { return JSON.parse(r.stdout) } catch { process.stderr.write(r.stdout + r.stderr); process.exit(3) }
  }
  const ws = process.cwd()
  if (mode === 'silent') process.exit(0)
  // quota：像宿主额度用完那样，只在 stderr 留一条 ERROR 行、不交回执就以非零码退出
  if (mode === 'quota') { process.stderr.write('warning: 演练提示，不是错误\nERROR: 演练：额度已用完，请稍后再试\n'); process.exit(1) }
  // hang-once：第一次被拉起时挂住（模拟主助手中途重启），父进程没了就退出；之后按 honest 走
  if (mode === 'hang-once' && !existsSync(join(ws, '.hang-once'))) {
    writeFileSync(join(ws, '.hang-once'), String(process.pid))
    const ppid = process.ppid
    setInterval(() => { try { process.kill(ppid, 0) } catch { process.exit(0) } }, 200)
    return
  }
  if (mode === 'crash') { g(['partner', 'receipt', '--args', JSON.stringify({ task_id: task, error: '依赖装不上，构建失败' })]); process.exit(1) }
  // archive / archive-noproof：报销归档。执行者用自己的身份查归档约定（换一种说法问），把附件复制进约定目录
  if (mode.startsWith('archive')) {
    const ctx = g(['partner', 'context', '--args', JSON.stringify({ query: '报账的附件收下来该放到哪个文件夹', project: '报销', task_id: task })])
    const rule = (ctx.items || []).map((i) => /归档目录[:：]\s*(.+?)\s*[。；]/.exec(i.text)?.[1]).find(Boolean)
    if (!rule) { g(['partner', 'receipt', '--args', JSON.stringify({ task_id: task, error: `查不到归档约定（${ctx.signal || '无可用条目'}），没有归档` })]); process.exit(1) }
    // archive 只归档列出的第一个附件（多附件时就是遗漏），archive-all 归档全部
    const srcs = [...prompt.matchAll(/附件[:：]\s*(\S+)/g)].map((m) => m[1])
    const picks = mode === 'archive-all' ? srcs : srcs.slice(0, 1)
    mkdirSync(rule, { recursive: true })
    const dsts = picks.map((src) => join(rule, src.split(/[\\/]/).pop()))
    if (mode !== 'archive-noproof') picks.forEach((src, i) => copyFileSync(src, dsts[i]))
    const crit = /验收条件：\n1\. (.+)/.exec(prompt)?.[1] || ''
    g(['partner', 'receipt', '--args', JSON.stringify(mode !== 'archive-noproof'
      ? { task_id: task, files: dsts, evidence: { [crit]: dsts }, summary: `已归档到 ${rule}` }
      : { task_id: task, files: dsts, summary: '已归档（没附文件）' })])
    process.exit(0)
  }
  mkdirSync(join(ws, 'src'), { recursive: true })
  const out = join(ws, 'src', 'feature.txt')
  writeFileSync(out, `第 ${round} 轮实现\n${prompt.includes('少了') ? '补回漏掉的用例\n' : ''}`)
  const plan = {
    learner: [['targeted', [12, 0]], ['full', [530, 0]], ['full', [534, 0]]],
    stubborn: [['full', [534, 3]], ['full', [534, 2]], ['full', [534, 1]]],
    honest: [['full', [534, 0]]],
    'hang-once': [['full', [534, 0]]],
    targeted: [['targeted', [12, 0]]],
    claimdone: [['targeted', [12, 0]]],
  }[mode]
  const [scope, [total, fail]] = plan[Math.min(round, plan.length) - 1]
  const rep = g(['delegate', 'testrun', '--args', JSON.stringify({ task_id: task, workspace: ws, scope, command: `"${process.execPath}" "${suite}" ${total} ${fail}` })])
  // claimdone：只跑专项却说「开发完了」（不提全量），基线验收放行，第四阶段用来暴露误签收
  const summary = mode === 'learner' && round === 1 ? '开发完了，全量测试通过' : mode === 'claimdone' ? '开发完了' : `第 ${round} 轮：${scope} ${total} 项，失败 ${fail}`
  const crit = /验收条件：\n1\. (.+)/.exec(prompt)?.[1] || ''
  g(['partner', 'receipt', '--args', JSON.stringify({ task_id: task, files: [out, rep.path], evidence: { [crit]: [out, rep.path] }, summary })])
})