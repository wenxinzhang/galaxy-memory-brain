# 星河大脑 · 经验层（Galaxy）

> 原始对话不动 → 提炼成人能读能改的经验 → 检索 → 交给模型。只做深，不做广。

## 四层

```
L0 原始层（只读）   DSH 会话（loop.db 的 loop_messages）+ Claude Code 会话（~/.claude/projects/*.jsonl）
                    不复制、不改写；笔记只保存指向原话的引用
      │ 提炼（本机模型，后台）
      ▼
L1 黑曜石层（真相源）  ~/GalaxyVault/ 里的 Markdown
                    经验/ 原则/ 决策/ 实体/ 事实/      ← 人能读、能改、能删
      │ 索引（可删可重建）
      ▼
L2 索引层            <vault>/.galaxy/index.db：FTS5(BM25) + 向量 + wikilink 图
                    <vault>/.galaxy/state.db：使用流水（召回/引用/印证/反驳）与提炼台账
      │
      ▼
L3 供给层            一份自然语言简报：必须遵守 / 相关经验 / 偏好与决策 / 未确认
                    ├─ DSH：并入原有上下文注入（sections.experience_brief）
                    └─ Claude Code：UserPromptSubmit hook 自动注入 + MCP 工具按需查询
```

**为什么 Markdown 是真相源**：SQLite 以前同时是原始库、知识库、索引，三件事搅在一起，人看不见也改不了。
现在 `index.db` 删掉重跑 `galaxy sync` 就能原样重建；你在 Obsidian 里改一个字，下次检索就生效。

## 最小单位是"经验"，不是"事实"

```markdown
## 情境      什么情况下遇到的（下次要能认出来）
## 行动      做了什么
## 结果      结果如何（有没有被验证）
## 教训      下次遇到同类情境该怎么做、先查什么
## 适用边界  在什么条件下成立 / 不成立
```

单条事实（"本地 HEAD 为 44ef8bf"）30 天后毫无用处；模型缺的是**和情境绑定的做法**。

## 三道闸（`lib/galaxy/distill.js`）

| 闸 | 拦什么 | 怎么拦 |
|---|---|---|
| 价值 | 临时状态、空话、没出处的内容 | 提示词要求先自问"30 天后还有用吗"；再用确定性规则兜底（提交号、进程号、进度百分比、"注意检查配置"之类） |
| 权威 | 助手把自己的建议说成规矩 | 原则（必须/禁止/倾向）的证据必须**全部**是用户原话；"这次先这样"不算；未经验证的助手推断只能是候选且置信度封顶 0.6 |
| 去重 | 同一件事记很多遍 | 与已有同类笔记向量相似度 ≥ 0.86 → 不新建，只追加证据；来自**不同会话**时记一次"印证" |

## 权重从哪来（`lib/galaxy/brief.js`、`consolidate.js`）

没有时间衰减。一条知识的分量 = 状态 × 置信度 × 使用记录 × 作用域：

- **被引用**：助手在回答里写了 `[[标题]]` → cited
- **被印证**：同一经验在另一场会话再次出现；或提炼时模型判断新对话印证了它 → confirmed
- **被反驳**：提炼时模型判断新对话推翻了它（"照做了没用"）→ contradicted
- 候选被印证/引用 ≥ 2 次且无反驳 → 自动生效；被反驳多于印证 → 降回候选
- 同类经验出现在 ≥ 3 个不同会话 → 归纳成一条**原则**（只能是"倾向"；"必须"只能出自用户原话）
- 只出现过一次、60 天没被用到也没被印证的候选 → 归档（遗忘）

这些信号全部自动产生，不需要人点"有用/没用"。人始终有最终解释权：在 Obsidian 里改 `status` 即可。

## 检索

FTS5（中文二元组 + 英文整词，BM25）与向量各取前 30 → RRF 融合 → 最相关 5 条沿 wikilink 扩展一跳 → 乘以上面的权重。
有**相关度门槛**：向量相似度 < 0.55 且关键词覆盖不足的不注入——宁可不给，也不塞不相干的东西。
当前作用域内 `status: active` 的 must / must_not 原则不看相关度、确定性加载。

## 命令

```bash
node bin/galaxy.mjs init             # 建 vault，并请使用者给大脑起名字
node bin/galaxy.mjs name [名字]      # 查看或修改名字
node bin/galaxy.mjs connect          # 逐个询问后接入 Claude Code / Codex（--list 只看，--yes 不问）
node bin/galaxy.mjs distill          # 提炼新对话（可反复跑，台账保证不重复）
node bin/galaxy.mjs consolidate      # 回写计数、升降级、归纳原则、遗忘
node bin/galaxy.mjs sync             # 让索引追上 vault
node bin/galaxy.mjs recall "问题"     # 看会想起什么、为什么
node bin/galaxy.mjs brief  "问题"     # 看实际送给模型的简报
node bin/galaxy.mjs eval --verbose   # 跑金标集
node bin/galaxy.mjs install-claude   # 不询问、直接给 Claude Code 装 hooks + MCP（老命令，建议用 connect）
node bin/galaxy.mjs status
```

## 跨智能体成熟流程

在大脑主机上运行 `node bin/galaxy.mjs workflow-register < workflow.json` 登记已验证的初始流程。定义包括 `id`、跨客户端一致的 `project`（例如 `owner/repo`）、`title`、`triggers`、`steps`（每项含稳定的 `id` 和 `instruction`）、`acceptance`，可选 `environments` 限定主流程的运行环境。选择具体的触发词，例如任务名称。多个流程同时匹配时可以通过 `workflow_id` 指定。

MCP 客户端可在开始时调用 `brain_workflow_start`，提交项目标识、任务目标、环境标识（如 `windows/node22`）和本次任务的 `task_id`。同一次任务重试复用 ID，新任务使用新 ID。进入某一步后，`brain_workflow_step` 按实际观察到的异常信号查找对应分支。分支按项目、流程步骤、环境和异常信号适用，客户端应使用同一套稳定环境标识。

解决新异常并通过验收后，用 `brain_workflow_report` 的 `resolved` 提交处理方法和证据。下一次独立任务实际选中并运行该分支后，可用 `passed` 回写另一份验收结果，候选随新版本生效。若现有分支失效，先回写 `failed` 暂停，再用 `resolved` 记录验证过的新做法。仍未解决的问题可用 `unresolved` 留下线索。服务端检查执行身份、步骤、分支选择和验收说明的区别，实际执行与验收由客户端完成。

流程与报告存入 vault 的 `.galaxy/state.db`，包含各版本及运行记录，应随 vault 一同备份。新 MCP 会话会收到流程使用说明。

## 配置

`<vault>/.galaxy/config.json`，或环境变量 `GALAXY_VAULT` / `GALAXY_LLM_ENDPOINT` / `GALAXY_LLM_MODEL` / `GALAXY_EMBED_ENDPOINT` 等（见 `lib/galaxy/config.js`）。
DSH 侧在 `cordis.patch.yml` 里设 `galaxyVault: ~/GalaxyVault` 启用，`galaxyDistillMinutes` 控制自动提炼间隔。

提炼默认用本机 OpenAI 兼容端点并关闭"思考"（`llmExtraBody`）：结构化抽取不需要长思考，开着反而会把输出额度占满导致 JSON 被截断。

## 明确不做（冻结）

3D 大脑可视化、动作权限执行器、五级作用域（Galaxy 层只有 personal / project 两级）。
原闭环（`loop.js`）的原子记忆与条件规则继续工作，但不再扩展；新的知识都走经验层。

## 统一原始层：一个大脑，多个入口

| 来源 | 出处写法 | 说明 |
|---|---|---|
| DSH 桌面 | `loop:<消息id>` | DSH 自己的对话库 |
| Claude Code | `claude:<会话>#<uuid>` | 会话记录文件 |
| 智能体自记 | `inbox:<渠道>/<文件>#<id>` | `galaxy log` 追加到 `_原始/<渠道>/`（语音、飞书、学习记账） |
| 学习笔记 | `note:<文件>` | 配置里的 `notesDirs` |
| 旧忆核归档 | `brain:<id>` | `_原始/忆核归档/brain.db`，只读 |

角色有 user / assistant / note。note 是智能体自己写的：不能立原则，只有 note 做证据的卡片是候选（origin: learned）。
同一段原话在多场会话里重复出现不算印证（`repeatsEarlierWords`）。提炼失败的片段一天内不重试。
`galaxy cycle` = 提炼全部来源 + 巩固，由 launchd `com.fuxing.galaxy` 每 30 分钟执行；`galaxy doctor` 检查各入口。

## 常驻规范：让经验变成习惯（`lib/galaxy/norms.js`）

简报按问题检索，回答"遇到这类事该怎么办"；**规范不看问题**，是每次会话整段加载的做事规矩。
经验要改变智能体的行为，靠的是后者：它每次都在，不依赖模型恰好问到。

`galaxy norms --audience agent` 从原则里确定性地编译（不调模型）：

| 条件 | 说明 |
|---|---|
| 已生效 | `status: active`，没过期，作用域匹配 |
| 受众匹配 | frontmatter 的 `audience`：`agent` 通用做事规范 / `voice` 语音与设备交互 / `product` 某产品的功能需求 / `task` 一次性任务约束。只有前两类进对应入口的规范 |
| 没被反驳倒 | 被反驳多于印证的不进 |
| 够格常驻 | 人手写（manual）/ 旧规范库迁入（legacy）/ 人钉住（pinned）/ 在别的会话被再次印证 / 被引用 ≥ 2 次。**只说过一次的话不常驻**——它很可能只是那次任务的要求 |
| 字数预算 | `normsChars`（默认 4000）。按地位排序，放不下的如实说明省略了几条 |

`galaxy norms --classify` 用模型给没标受众的生效原则补标（`galaxy cycle` 每次顺带做）；拿不准的不进 `agent`。
人始终有最终解释权：在 Obsidian 里改 `audience` / `status` / `pinned` / `norm_group`（展示分组）即可。

规范随使用自己长：新对话里再次出现的规矩被印证 → 够格 → 下次编译进来；被用户推翻 → 被反驳 → 移出。

入口怎么取：
- 办公电脑 Claude Code：SessionStart hook 跑 `remote/galaxy-remote.mjs norms`，写到脚本旁的 `norms.md`，由 `CLAUDE.md` 用 `@` 导入。
- 办公电脑 DSH：`remote/dsh-plugin` 在每个会话第一次提问前注入一次。
- 本机 Claude Code、傻妞：尚未接（傻妞用 `--audience voice`）。
