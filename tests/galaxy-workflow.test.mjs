import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { test } from 'node:test'
import { openGalaxy } from '../lib/galaxy/index.js'
import { createMcpHandlers } from '../lib/galaxy/mcp.js'

test('a different task can verify a learned branch and publish a new workflow version', async (t) => {
  const vault = mkdtempSync(join(tmpdir(), 'galaxy-workflow-'))
  t.after(() => rmSync(vault, { recursive: true, force: true }))
  const cli = fileURLToPath(new URL('../bin/galaxy.mjs', import.meta.url))
  const definition = {
    id: 'report-check', project: 'demo/reports', title: '核对报告', triggers: ['核对报告', 'git'],
    steps: [{ id: 'read', instruction: '读取合成报告' }], acceptance: '内容完整且单元测试通过',
  }
  const seed = spawnSync(process.execPath, [cli, 'workflow-register'], {
    input: JSON.stringify(definition), env: { ...process.env, GALAXY_VAULT: vault }, encoding: 'utf8',
  })
  assert.equal(seed.status, 0, seed.stderr)
  const connect = (name) => {
    const g = openGalaxy({ vault })
    t.after(() => g.close())
    return createMcpHandlers(g, { session: name })
  }
  const claude = connect('claude')
  const codex = connect('codex')
  const task = { project: definition.project, query: '请核对报告', environment: 'windows/node' }
  assert.equal((await codex.brain_workflow_start({ ...task, query: 'inspect a digital signal', task_id: 'no-trigger' })).status, 'no_match')
  assert.equal((await codex.brain_workflow_start({ ...task, project: 'other/reports', task_id: 'unrelated' })).status, 'no_match')
  const first = await claude.brain_workflow_start({ ...task, task_id: 'first' })
  assert.equal(first.workflow.version, 1)
  const report = {
    run_id: first.run_id, step_id: 'read', signal: 'BOM', outcome: 'resolved',
    action: '按 UTF-8 读取，并移除文件开头的 BOM。', proof: '样例 A 的解析测试通过。',
  }
  const candidate = await claude.brain_workflow_report(report)
  assert.equal(candidate.status, 'candidate')
  assert.deepEqual(await claude.brain_workflow_report(report), candidate)
  const sameTask = await codex.brain_workflow_start({ ...task, task_id: 'first' })
  assert.equal(sameTask.run_id, first.run_id)
  const sameStep = { run_id: sameTask.run_id, step_id: 'read', signal: 'bom' }
  assert.equal((await codex.brain_workflow_step(sameStep)).status, 'no_branch')
  const second = await codex.brain_workflow_start({ ...task, task_id: 'second' })
  const step = { run_id: second.run_id, step_id: 'read', signal: 'bom' }
  const feedback = { ...step, branch_id: candidate.branch_id, outcome: 'passed', proof: '样例 B 的解析测试通过。' }
  await assert.rejects(codex.brain_workflow_report(feedback), /先调用/)
  assert.equal((await codex.brain_workflow_step({ ...step, signal: 'empty' })).status, 'no_branch')
  const trial = await codex.brain_workflow_step(step)
  assert.equal(trial.status, 'candidate')
  assert.equal(trial.branch.id, candidate.branch_id)
  const conflict = await codex.brain_workflow_report({ ...report, run_id: second.run_id, action: '使用 UTF-16 读取' })
  assert.equal(conflict.status, 'conflict')
  assert.equal(conflict.existing_action, report.action)
  await assert.rejects(codex.brain_workflow_report({ ...feedback, proof: report.proof }), /独立/)
  const result = await codex.brain_workflow_report(feedback)
  assert.equal(result.status, 'active')
  assert.equal(result.version, 2)
  assert.deepEqual(await codex.brain_workflow_report(feedback), result)
  const third = await claude.brain_workflow_start({ ...task, task_id: 'third' })
  assert.equal(third.workflow.version, 2)
  const active = await claude.brain_workflow_step({ ...step, run_id: third.run_id })
  assert.equal(active.status, 'active')
  assert.equal(active.branch.action, report.action)
  const otherEnv = await codex.brain_workflow_start({ ...task, environment: 'macos/node', task_id: 'other-env' })
  assert.deepEqual(otherEnv.signals, [])
  assert.equal((await codex.brain_workflow_step({ ...step, run_id: otherEnv.run_id })).status, 'no_branch')
  const paused = await claude.brain_workflow_report({
    ...feedback, run_id: third.run_id, outcome: 'failed', proof: '样例 C 修复后仍解析失败。',
  })
  assert.deepEqual(paused, { status: 'paused', version: 3, branch_id: candidate.branch_id })
  const fourth = await codex.brain_workflow_start({ ...task, task_id: 'fourth' })
  assert.equal(fourth.workflow.version, 3)
  assert.deepEqual(fourth.signals, [])
})
