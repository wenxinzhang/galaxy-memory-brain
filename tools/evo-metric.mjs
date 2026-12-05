#!/usr/bin/env node
/**
 * Evo 指标闸专用（受保护，Bot 不能改）：在当前目录（基线或候选的 worktree）里，
 * 用 GALAXY_VAULT 指向的快照副本跑金标集，最后一行输出一个 JSON 对象。
 * 不跑旧系统对比、不调用回答模型，只看简报本身：命中率、篇幅、负例安静度、噪声篇幅。
 */
import { openGalaxy } from '../lib/galaxy/index.js'
import { runEval } from '../lib/galaxy/eval.js'

const g = openGalaxy({}, { logger: null })
try {
  const { summary } = await runEval(g, { legacy: false })
  console.log(JSON.stringify(summary))
} finally {
  g.close()
}
