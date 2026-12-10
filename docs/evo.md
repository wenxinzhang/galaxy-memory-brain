# Evo · 软件进化闭环（开发规格 v0.1）

目标：任何一个软件登记一份进化契约后，用户反馈或运行异常会变成一条**进化请求**，
由外部 Bot 在隔离环境里改、由受保护的测试验收、由人审核合并，结果沉淀为大脑经验，并留作回放用例。

Evo 是星河大脑内部的一个子系统，不是新项目。技术完全沿用大脑：

| 关注点 | 做法 | 复用 |
|---|---|---|
| 语言/运行时 | Node ≥ 22.19，ESM，零新增依赖 | `package.json` |
| 运行状态 | `node:sqlite`，表建在 `<vault>/.galaxy/state.db`（不可重建流水） | `store.js` |
| 知识沉淀 | vault Markdown 经验卡（OKF 前言 + 显式链接） | `vault.js` / `distill.js` / `lifecycle.js` |
| 验收 | 确定性读回，不让模型自评 | `evidence.js` 的思路 |
| 入口 | `galaxy evo …` CLI + MCP 工具 | `bin/galaxy.mjs` / `mcp.js` |
| 模型调用 | 只用于分类和写提案，走现有 `llm.js` | `llm.js` |
| 外部进程 | `node:child_process` 调 git、测试命令、Bot CLI | `collect.js` |

不做：显示页面、自研 Bot 框架、模型训练、Temporal/PostgreSQL/Kafka 等新中间件。

## 1. 进化契约 `evo.json`

放在目标软件仓库根目录，Evo 只读。用 JSON 而不是 YAML，避免新增解析依赖。

```json
{
  "software": "acme/approval",
  "repo": "/abs/path/to/repo",
  "base_branch": "main",
  "editable": ["src/**"],
  "protected": ["tests/**", "evo.json", ".github/**"],
  "test": { "cmd": ["npm", "test"], "timeout_s": 600 },
  "agent": { "cmd": ["claude", "-p", "{prompt}"], "timeout_s": 1800 },
  "setup": { "cmd": ["npm", "ci"], "timeout_s": 600 },
  "max_attempts": 3,
  "reviewers": ["owner"]
}
```

- `agent.cmd` 必须含 `{prompt}`（提示词正文）或 `{prompt_file}`（提示词文件路径）。
- `setup` 可选，在 Bot 之前运行；它的产物必须被 `.gitignore` 忽略。
- `evo.json` 自动加入 `protected`。

登记时存一份契约指纹（sha256）。实验读取的是**基线提交里的** `evo.json`，指纹不一致就拒绝实验，必须由人重新 `register`，不能靠改契约放宽权限。

## 2. 数据结构（state.db）

```sql
evo_requests(id, software, kind, source, feedback, context_json, base_commit,
             status, attempts, created, updated, reason)
evo_experiments(id, request, attempt, worktree, branch, agent_cmd, exit_code,
                diff_digest, touched_protected, test_exit, test_log_path,
                started, finished)
evo_events(request, at, from_status, to_status, actor, note)   -- 审计流水，只追加
```

- `kind`：`code` | `business` | `flow`。
- `source`：`user` | `runtime` | `replay`。
- 所有文本过 `execution-store.js` 的 `redact`；日志只存路径，不存正文。

## 3. 状态机

```
received → triaged ─┬─ code ──→ experimenting ─┬→ awaiting_review → merged ──(观察期)──→ learned
                    │                          └→ failed（max_attempts 次都没过）
                    └─ business / flow → proposed → accepted | rejected → learned
failed / awaiting_review（审核打回）→ 人重新 triage → 再跑；未结束的状态都可 abandoned
```

合法迁移表在 `lib/galaxy/evo.js` 的 `TRANSITIONS`。

- 状态只能由确定性代码推进，每次迁移写一条 `evo_events`。
- `triaged`：模型给出 kind 和定位线索，人可以用 `galaxy evo triage <id> --kind` 覆盖。
- `business` / `flow` **第一版不自动改代码**，只生成带证据的提案（现状、期望、差异、影响范围），由人决定。
- `merged` 由 Evo 检查 `git merge-base --is-ancestor` 判定，不信任 Bot 回报。
- 合并后观察期（默认 7 天）满，且没有未结的回归请求（`--regression-of` 指向它）时，才进入 `learned`；人可用 `learn --force` 跳过观察期。
- squash/rebase 合并后原提交不在主干上，由人用 `merged <id> --commit <sha>` 指明，Evo 校验该提交在基线分支上且晚于实验基线。

## 4. 实验与评估（code 线）

1. 从 `base_commit` 创建 `git worktree`，分支名为 `evo/<id>-<attempt>`。
2. 组装提示词：反馈、上下文、`brain_recall` 得到的相关经验、可改路径清单。
3. 在 worktree 里调用 `agent.cmd`，带超时。
4. 评估，全部是确定性步骤：
   - 没有改动、改写了基线历史 → 判失败。
   - 改动触及 `protected` 或不在 `editable` 内 → 判失败，不跑测试。所以测试文件在验收时一定是基线版本。
   - 把改动整理成一个相对基线的提交，再运行 `test.cmd`，以退出码为准。
   - 配了 `metric` 时再过指标闸：基线和候选在同一份数据快照上各跑一次，逐项不许退步超过 `max_regression`。
   - 目标线 `metric.targets`（如 `{"new.noise_chars": 300}`）：请求针对的指标（`context.metric`，侦察提交的取 `context.key`）
     必须达到目标线，"没退步但没达标"判这次尝试失败；其他有目标线的指标，基线已达到的不许跌破（容差内也不行），基线没达到的不强求。
   - 失败原因和测试输出末尾会写进下一次尝试的提示词。
   - 评测集分两份（E1）：公开题在 `_系统/评测/gold.json`，留出题在 `gold-留出.json`，按题面哈希固定划分（`galaxy gold split` 迁移，先备份）。
     指标闸两份都算，`split.public` / `split.holdout` 分开报；契约 `metric.snapshot.hide_from_agent` 把留出文件从 Bot 的副本里删掉，
     诊断也只列公开题。Bot 照着公开题硬改，留出题的分数会露馅。
   - 诊断 `diagnose`（可选，必须同时配 `metric`）：Bot 动手前，在基线 worktree 和指标快照上跑一次，逐题列出召回内容、
     相似度和入选原因，按 `max_chars` 截断后写进提示词，完整输出留在 `logs/<id>/baseline-diagnose.log`。诊断失败不挡实验，只在提示词里写明原因。
     Bot 运行时，快照环境变量指向一份私有副本，它可以自己复跑诊断和指标，但碰不到真实数据。大脑用的是 `tools/evo-diagnose.mjs`（受保护）。
5. 通过 → `awaiting_review`，在本地分支提交。**推送和建 PR 只由人执行 `galaxy evo pr <id>` 触发**，Evo 永不自动合并。

## 5. 沉淀与回放

- `learned` 时写一张经验卡（`kind: experience`，`status: candidate`，`origin: evo`），
  正文用现有五段格式：情境、行动、结果、教训、适用边界，并链接 `[[<software>]]` 实体。
  转正走现有 `lifecycle.js`，不另造一套。
- 同时写回放用例到 `<vault>/_系统/评测/evo-replay/<id>.json`（个人数据，不进代码仓库）：
  反馈、契约指纹、base_commit、通过时用的测试命令。
- `galaxy evo replay [--software]`：对每个用例重新从 base_commit 跑一遍，统计解决率、平均尝试次数、耗时。
  这个数字就是以后判断"Evo 是否在进化"的基线（L3 的前提）。
- 每次回放写入 `evo_replay_runs`，记下 Evo 源码指纹（`lib/galaxy/evo*.js` 的 sha256）。
  和同一范围的上一次比较：解决率下降，或上次解决的用例这次没解决，就判为退步，CLI 退出码为 1。
- 回放用例里存着原版修复的指标（`reference_metric`）。回放通过后再和原版比：每项指标都不比原版差（容差同指标闸）记为 `match`，否则 `below`，
  没有指标可比记为 `unknown`。结果里的 `at_reference_rate` 是达到原版质量的比例；上次 `match` 的用例这次不是，也算退步。
- `galaxy evo replay --if-due`：只在 Evo 源码改过、或还没有基线时才回放；`--history` 列出历次结果。
- `galaxy evo replay --runs N [--min-pass M]`：Bot 每次的结果不一样，所以每个用例可以跑 N 次（1–10）。
  达标次数 ≥ M（默认过半）才算解决，达到原版质量也按同样的次数判。结果里有 `passes` / `matches` / `requests`。
  跑多次的结果只和同样 N、M 的上一次比较（scope 带 `|runs:N/M`），不和单次回放混在一起。
- 回放会真的调用 Bot，耗时可能几十分钟，所以不放进 `npm test`。`cycle` 里的 `tick` 只在该重跑时输出 `replay_due` 提醒。

## 6. 入口

CLI（完整用法见 `bin/galaxy.mjs` 中 `evo` 命令的注释）：
`register`、`submit`、`triage`、`run`、`propose`、`decide`、`pr`、`merged`、`learn`、`abandon`、`tick`、`replay`、`status`。
`galaxy cycle` 每次也会跑一遍 `tick`：检查待审请求是否已合并、到期沉淀。

MCP（只开两个，写操作仍受 `readOnly` 控制）：`brain_evo_submit`、`brain_evo_status`。

## 7. 新增文件

- `lib/galaxy/evo.js`：建表、状态机、迁移校验、审计、提案、沉淀、回放。
- `lib/galaxy/evo-contract.js`：契约读取、校验、指纹、路径匹配。
- `lib/galaxy/evo-run.js`：worktree、Bot 调用、保护路径检查、测试执行、清理。
- `tests/galaxy-evo.test.mjs`：用临时 git 仓库和假 Bot 脚本测试。
- `bin/galaxy.mjs`、`lib/galaxy/mcp.js`：加入口（MCP 只读模式下不提供 `brain_evo_submit`）。

## 8. 验收

自动化（`npm test`）：

1. 假 Bot 正确修复 → 状态走到 `awaiting_review`，本地分支存在且测试通过。
2. 假 Bot 修改了 `tests/` → 判失败，原因是"触及保护路径"，测试不被执行。
3. 假 Bot 只删掉失败的断言 → 保护路径重新检出后测试仍然失败。
4. 连续失败 3 次 → `failed`，worktree 全部清理。
5. `business` 类请求只产出提案，没有任何 worktree 或分支。
6. 非法状态迁移抛错，`evo_events` 完整记录每一步。

人工验收：在一个真实软件上，从提交反馈到人工合并、经验卡出现在 vault、回放用例可重跑，完整走通一次。

## 9. 分期

| 阶段 | 内容 |
|---|---|
| P1 | 第 1–4、6–8 节：code 线闭环 |
| P2 | business / flow 提案：结合动态本体和需求文档做"期望 vs 实现 vs 实际"对比 |
| P3 | 回放统计成为每次改 Evo 后必跑的基线（已实现：指纹判断是否该跑、与上次比较、退步非零退出） |
| P4 | L3：Evo 根据回放结果**提议**改 Skill、诊断策略、模型路由，人批准后生效；契约、评估、权限永不自改 |

## 10. 外部执行器（看板负责修，Evo 负责观察和学习）

适用于自带修复 Bot 的软件，比如 bug 修复看板（`wenxinzhang/claude-task-workspace`）。Evo 不在本机调用 Bot，也不需要仓库和 `evo.json`。

```
看板新任务（飞书导入 / 手动新建） ── evo-intake ──▶ 进化请求 delegated
看板一轮执行结束（done/review/blocked） ── evo-report ──▶ 记录一次尝试
      通过 + 有提交 → merged → 观察期满、无回归 → learned（经验卡）
      blocked → 记失败，仍是 delegated，人处理后重跑会再回报
```

- 通道：`galaxy-link` 的 `/v1/windows/tasks`，看板以窗口身份配对。只能由办公电脑主动连 Mac，不需要反向连接。
- 权限：窗口只能操作 `executor` 等于自己 app 名的软件。看板用 `bug-board` 配对，就只能写 `executor=bug-board` 的软件。
- 幂等：`external_key` 是看板任务 id，`attempt_ref` 是"任务 id:时间戳"，重复上报不会重复记录。
- 信任边界：`merged` 只认"通过且带提交哈希"的回报。大脑不能反向核对办公电脑上的仓库，这是这条线和本地执行最大的区别。
- 看板端：`server/galaxy-evo.ts`。只有 `data/galaxy-evo.json` 存在时才启用。大脑不可达时，消息暂存到 `data/galaxy-evo-outbox.jsonl`，下次补发。上报失败不影响看板自己的流程。

接入步骤：

```sh
# Mac
galaxy evo register-external wenxinzhang/claude-task-workspace --executor bug-board
node bin/galaxy-link.mjs invite-window ~/.galaxy-link <办公电脑能访问到的 Mac IP>
```

```powershell
# 办公电脑，在看板项目根目录
node <memory-brain>\remote\galaxy-window.mjs connect '<上一步的网址>' bug-board .\data\galaxy-evo.json
# 再在 data\galaxy-evo.json 里加一行 "software": "wenxinzhang/claude-task-workspace"，然后重启看板
```
