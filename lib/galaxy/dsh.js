/**
 * DSH 适配：把 Galaxy 层接到现有闭环运行时上，不改 loop.js。
 *   - 每次构建上下文时，附带一份"经验简报"（sections.experience_brief）。
 *   - 后台定时把所有来源的新对话（DSH、Claude、语音、飞书、学习笔记等自定义入口）提炼进 vault，并做巩固。
 * 任何失败只记日志：经验层坏了，原有的记忆/规则注入照常工作。
 */
import { createNorms } from './norms.js'
import { homedir } from 'node:os'
import { join } from 'node:path'
import { createConsolidator } from './consolidate.js'
import { openGalaxy } from './index.js'
import { listAllConversations } from './l0.js'

const expandHome = (p) => p.startsWith('~') ? join(homedir(), p.slice(1)) : p

export function attachGalaxy({ loop, config = {}, logger } = {}) {
  const vault = String(config.galaxyVault || '').trim()
  if (!vault) return null
  let g
  try { g = openGalaxy({ vault: expandHome(vault), loopDb: loop.dbPath }, { logger }) }
  catch (e) { logger?.warn?.(`[memory-brain] galaxy 层未启用：${e.message}`); return null }

  let lastSync = 0
  const cache = new Map()
  const baseBuild = loop.buildContext
  let norms = null
  loop.buildContext = async (body = {}) => {
    const context = await baseBuild(body)
    if (!context?.ok) return context
    try {
      const query = String(body.query || body.task || '').trim()
      if (query.length < 4) return context
      // vault 是真相源：人在 Obsidian 里的修改最迟 20 秒后生效。
      if (Date.now() - lastSync > 20_000) { await g.store.sync(g.vault, null); lastSync = Date.now() }
      const key = `${body.project || ''}\n${query}`
      let hit = cache.get(key)
      // 同一轮里的多个 step 问的是同一句话，不重复检索。
      if (!hit || Date.now() - hit.at > 60_000) {
        const r = await g.recall.brief(query.slice(0, 1200), { project: body.project || '', session: body.task_id ? `loop:${body.task_id}` : '', k: 5 })
        hit = { at: Date.now(), text: r.text }
        cache.clear(); cache.set(key, hit)
      }
      // DSH 没有"会话开始"钩子：常驻规范每轮都带（有缓存，10 分钟编译一次）；相关经验只在有关时才带。
      if (!norms || Date.now() - norms.at > 600_000) norms = { at: Date.now(), text: createNorms(g).compile({ audience: 'agent', project: body.project || '' }).text || '' }
      if (norms.text) context.sections.standing_norms = norms.text
      if (hit.text) context.sections.experience_brief = hit.text
    } catch (e) { logger?.warn?.(`[memory-brain] 经验简报不可用：${e.message}`) }
    return context
  }

  const minutes = Number(config.galaxyDistillMinutes ?? 30)
  let running = false
  async function tick() {
    if (running) return
    running = true
    try {
      const totals = await g.distiller.run(listAllConversations(g.config))
      if (totals.busy) return
      if (totals.created || totals.merged || totals.feedback || totals.cited) {
        const c = await createConsolidator({ ...g, logger }).run()
        logger?.info?.(`[memory-brain] galaxy 提炼：新建 ${totals.created}，并入 ${totals.merged}，反馈 ${totals.feedback + totals.cited}；归纳原则 ${c.induced}`)
      } else {
        // 没有新知识也推进上轮留下的待配对联想片段
        const { createAssociations } = await import('./associate.js')
        const a = createAssociations({ ...g, logger })
        if (a.pending()) { await g.store.sync(g.vault, g.llm); await a.buildLinks() }
      }
    } catch (e) { logger?.warn?.(`[memory-brain] galaxy 提炼失败：${e.message}`) } finally { running = false }
  }
  let timer = null
  if (minutes > 0) { timer = setInterval(tick, minutes * 60_000); timer.unref?.() }

  return { galaxy: g, tick, close: () => { if (timer) clearInterval(timer); loop.buildContext = baseBuild; g.close() } }
}
