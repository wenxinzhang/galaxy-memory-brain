/** 星河大脑 · Galaxy 层入口：把 vault / 索引 / 模型 / 检索 / 提炼装配在一起。 */
import { createRecall } from './brief.js'
import { loadConfig } from './config.js'
import { createDistiller } from './distill.js'
import { createLlm } from './llm.js'
import { openStore } from './store.js'
import { openVault } from './vault.js'
import { createKnowledgeLifecycle } from './lifecycle.js'

export function openGalaxy(overrides = {}, { logger = console } = {}) {
  const config = loadConfig(overrides)
  const vault = openVault(config.vault)
  vault.init()
  const store = openStore(config)
  const llm = overrides.llm || createLlm(config)
  const recall = createRecall({ store, llm, config })
  const distiller = createDistiller({ vault, store, llm, config, recall, logger })
  const knowledge = createKnowledgeLifecycle({ vault, store })
  return { config, vault, store, llm, recall, distiller, knowledge, close: () => store.close() }
}

export { loadConfig } from './config.js'
export { PROMPT_VERSION } from './distill.js'
