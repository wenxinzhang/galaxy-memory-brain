/** vault 的初始文件：给人看的说明、Obsidian 基本配置、笔记模板。已存在的文件一律不覆盖。 */
import { existsSync, mkdirSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'

const README = `# 星河大脑 · 知识库

这里是星河大脑的**真相源**。你在这里看到的每一篇笔记，就是模型会"想起来"的东西；
你改了、删了，模型下次想起来的就跟着变。数据库只是索引，随时可以从这些文件重建。

## 目录

| 目录 | 放什么 | 一句话 |
|---|---|---|
| 经验/ | 情境 → 行动 → 结果 → 教训 → 适用边界 | 踩过的坑、验证过的做法 |
| 原则/ | 必须 / 禁止 / 倾向 | 你亲口说的要求，或多次经验归纳出来的规律 |
| 决策/ | 决定 + 理由 + 放弃的方案 | 为什么当初这样选 |
| 实体/ | 设备、项目、工具、模型服务、人 | 经验里反复出现的对象 |
| 事实/ | 稳定的事实 | 不常变、值得记住的信息 |
| _本体/ | 类型与关系的定义 | 从真实领域里长出来的分类 |

## 你可以做什么

- **改正文**：直接改。机器只会新建笔记、改顶部属性、追加证据，不会重写你写过的正文。
- **确认一条候选**：把顶部 \`status: candidate\` 改成 \`status: active\`。
- **让一条失效**：改成 \`status: archived\`，或者直接删文件。
- **设有效期**：\`valid_until: 2027-01-01\`，到期后不再被想起。
- **自己写一条**：在对应目录新建笔记即可，不写任何属性也行。
- **限定范围**：\`scope: personal\`（处处适用）或 \`scope: project:项目名\`。

## 顶部属性的含义

| 属性 | 含义 |
|---|---|
| status | candidate 候选（会被想起，但标注"未确认"）· active 已生效 · superseded 已被取代 · archived 已归档 |
| confidence | 0~1，把握有多大 |
| strength | 仅原则：must 必须 · must_not 禁止 · prefer 倾向 |
| origin | stated 你亲口说的 · distilled 从对话提炼 · induced 从多条经验归纳 · manual 你手写的 · legacy 旧库迁移 |
| evidence | 出处：指向原始对话里的具体消息，原文不复制、不改写 |
| sessions | 在哪些会话里出现过。出现的会话越多，越可信 |
| uses / confirmed / contradicted | 被引用、被印证、被反驳的次数（机器自动回写） |

## 权重怎么来

一条知识的分量不取决于"记下来了"，而取决于：被用到、在别的会话里再次被印证、有没有被反驳。
长期没人用、只出现过一次的候选会自动归档——遗忘也是一种能力。
`

const TEMPLATE_EXP = `---
kind: experience
status: active
confidence: 0.8
scope: personal
origin: manual
---
# 标题：一句话说清教训

## 情境
什么情况下遇到的（要能让人下次认出同类情境）

## 行动
做了什么

## 结果
结果如何

## 教训
下次遇到同类情境应该怎么做、先查什么

## 适用边界
在什么条件下成立 / 不成立
`

const TEMPLATE_PRI = `---
kind: principle
status: active
strength: prefer
scope: personal
origin: manual
---
# 标题

## 原则
规范本身，一句话

## 适用
在什么场合适用
`

export function writeSeedFiles(g) {
  const files = {
    '_系统/README.md': README,
    '_系统/模板/经验.md': TEMPLATE_EXP,
    '_系统/模板/原则.md': TEMPLATE_PRI,
    '.obsidian/app.json': JSON.stringify({ alwaysUpdateLinks: true, newFileLocation: 'folder', newFileFolderPath: '经验', userIgnoreFilters: ['.galaxy/'] }, null, 2),
    '.obsidian/templates.json': JSON.stringify({ folder: '_系统/模板' }, null, 2),
    '.obsidian/core-plugins.json': JSON.stringify({ 'file-explorer': true, 'global-search': true, graph: true, backlink: true, 'outgoing-link': true, 'tag-pane': true, properties: true, templates: true, 'page-preview': true, switcher: true, 'command-palette': true, outline: true }, null, 2),
    '.galaxy/config.json': JSON.stringify({ loopDb: g.config.loopDb, llmEndpoint: g.config.llmEndpoint, llmModel: g.config.llmModel, embedEndpoint: g.config.embedEndpoint, embedModel: g.config.embedModel }, null, 2),
    '.gitignore': '.galaxy/index.db*\n.obsidian/workspace*.json\n.DS_Store\n',
  }
  const written = []
  for (const [rel, content] of Object.entries(files)) {
    const p = join(g.config.vault, rel)
    if (existsSync(p)) continue
    mkdirSync(dirname(p), { recursive: true })
    writeFileSync(p, content)
    written.push(rel)
  }
  return written
}
