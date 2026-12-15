/**
 * 星河大脑 · Galaxy 层配置。
 * 优先级：环境变量 > <vault>/.galaxy/config.json > 默认值。不写死任何用户目录。
 */
import { existsSync, readFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const PKG_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..', '..')

export function loadConfig(overrides = {}) {
  const env = process.env
  const vault = resolve(overrides.vault || env.GALAXY_VAULT || join(homedir(), 'GalaxyVault'))
  let file = {}
  const cfgPath = join(vault, '.galaxy', 'config.json')
  if (existsSync(cfgPath)) { try { file = JSON.parse(readFileSync(cfgPath, 'utf8')) } catch { file = {} } }
  const pick = (key, envKey, fallback) => overrides[key] ?? (envKey && env[envKey]) ?? file[key] ?? fallback
  return {
    vault,
    // 只允许代码里显式覆盖（实验、测试用临时目录）；不读环境变量和配置文件，避免把正式库指错
    stateDir: overrides.stateDir ? resolve(overrides.stateDir) : join(vault, '.galaxy'),
    loopDb: resolve(pick('loopDb', 'GALAXY_LOOP_DB', join(PKG_ROOT, 'web', 'data', 'loop.db'))),
    inboxDir: join(vault, '_原始'),
    // 学习笔记目录（可多个，支持 ~），例如自己维护的 notes 目录。
    notesDirs: [].concat(pick('notesDirs', null, [])).map((d) => resolve(String(d).replace(/^~(?=\/|$)/, homedir()))),
    // 旧"忆核大脑"的归档库（只读）。
    brainDb: resolve(pick('brainDb', 'GALAXY_BRAIN_DB', join(vault, '_原始', '忆核归档', 'brain.db'))),
    // 别的电脑送来的 Claude 会话原文（<机器名>/<会话>.jsonl），和本机会话同等对待。
    remoteSessionsDir: join(vault, '_原始', '远程会话'),
    claudeProjects: resolve(pick('claudeProjects', 'GALAXY_CLAUDE_PROJECTS', join(homedir(), '.claude', 'projects'))),
    llmEndpoint: String(pick('llmEndpoint', 'GALAXY_LLM_ENDPOINT', 'http://127.0.0.1:8080/v1')).replace(/\/+$/, ''),
    llmModel: String(pick('llmModel', 'GALAXY_LLM_MODEL', 'qwen3.8-flash-next')),
    llmApiKeyEnv: String(pick('llmApiKeyEnv', 'GALAXY_LLM_API_KEY_ENV', '')),
    llmMaxTokens: Number(pick('llmMaxTokens', 'GALAXY_LLM_MAX_TOKENS', 16_000)),
    // 提炼是结构化抽取，不需要长思考：关掉思考后本机模型快 4~5 倍，也不会因思考占满额度而截断。
    // 换成不认识这个字段的服务时，在 config.json 里把 llmExtraBody 设为 {}。
    llmExtraBody: pick('llmExtraBody', null, { chat_template_kwargs: { enable_thinking: false } }),
    // 好的模型排在前面，本地 llmModel 最后兜底：[{ endpoint, model, apiKeyEnv, extraBody?, timeoutMs? }]。apiKeyEnv 对应的环境变量没设就跳过这一项。
    llmChain: pick('llmChain', null, []),
    // 检索实验开关（第 2 批）：默认关闭，离线评测证明不退步才打开。每项见 docs/upgrade-plan-2026-12.md R1–R6
    retrieval: { fieldWeights: false, cjkSingle: false, camel: false, queryPrefix: '', hubPenalty: 0, uncitedPenalty: 0, untrustedTag: false, briefMmr: false, ...(pick('retrieval', null, {}) || {}) },
    llmTimeoutMs: Number(pick('llmTimeoutMs', 'GALAXY_LLM_TIMEOUT_MS', 600_000)),
    embedEndpoint: String(pick('embedEndpoint', 'GALAXY_EMBED_ENDPOINT', 'http://127.0.0.1:8781/v1/embeddings')),
    embedModel: String(pick('embedModel', 'GALAXY_EMBED_MODEL', 'bge-small-zh-v1.5')),
    embedTimeoutMs: Number(pick('embedTimeoutMs', 'GALAXY_EMBED_TIMEOUT_MS', 4000)),
    briefChars: Number(pick('briefChars', 'GALAXY_BRIEF_CHARS', 2400)),
    // 常驻规范的字数上限：每次会话都整段加载，所以要逼它只留真正管用的。
    normsChars: Number(pick('normsChars', 'GALAXY_NORMS_CHARS', 4000)),
    // 同一模式出现在多少个不同会话里才晋升为原则候选。
    promoteMinSessions: Number(pick('promoteMinSessions', null, 3)),
    mergeSimilarity: Number(pick('mergeSimilarity', null, 0.86)),
    clusterSimilarity: Number(pick('clusterSimilarity', null, 0.78)),
    // 跨场景联想的阈值（见 associate.js 的 ASSOC_DEFAULTS）：minSim / maxSim / matureMin / reviewOnFailures / recentDays …
    association: pick('association', null, {}) || {},
    // doctor 额外检查的使用者进程（可选）
    doctorProcesses: pick('doctorProcesses', null, []),
    // 主动通知（可选）：{ feishu: { chatId, larkCli } }
    notify: pick('notify', null, null),
    // 主助手协作的本机所有者（只读 config.json，不读环境变量）：仅用于 galaxy partner init 首次初始化
    partnerOwner: String(file.partnerOwner ?? overrides.partnerOwner ?? ''),
    // 委托（第二阶段）：都只读本机 config.json，不读环境变量或工具参数
    //   partnerVerifier：独立验收身份；partnerAgents：{执行者: {cmd, args[], host, timeout_ms}}；partnerNotify：{cmd, args[]}
    partnerVerifier: String(file.partnerVerifier ?? overrides.partnerVerifier ?? ''),
    partnerAgents: (file.partnerAgents && typeof file.partnerAgents === 'object') ? file.partnerAgents : (overrides.partnerAgents || {}),
    partnerNotify: (file.partnerNotify && typeof file.partnerNotify === 'object') ? file.partnerNotify : (overrides.partnerNotify || null),
    //   partnerCli：写进派工简报里的大脑命令（默认 galaxy；隔离联调时指向本工作区入口）
    partnerCli: String(file.partnerCli ?? overrides.partnerCli ?? ''),
    //   partnerProjects：{登记名: [目录…]}，区分目录名相同的不同项目
    partnerProjects: (file.partnerProjects && typeof file.partnerProjects === 'object') ? file.partnerProjects : (overrides.partnerProjects || {}),
    pkgRoot: PKG_ROOT,
  }
}
