# 星河大脑（Galaxy Brain）

> DeepSeek Harness 里的本地优先记忆闭环插件：把历史对话变成可追溯的原子记忆、
> 动态本体、可执行规则和可解释上下文，并用版本与反馈形成闭环。

[![license: MIT](https://img.shields.io/badge/license-MIT-blue.svg)](LICENSE)


## 经验层（Galaxy）· 新

原始对话不动 → 提炼成人能读能改的**经验卡**（情境 / 行动 / 结果 / 教训 / 适用边界）→ 存进 Obsidian vault（真相源）
→ 可重建的索引（FTS5 + 向量 + wikilink）→ 给模型一份自然语言简报。DSH 和 Claude Code 共用同一个经验库。

```bash
node bin/galaxy.mjs init               # 建 vault，并请你给大脑起名字（程序不预设名字）
node bin/galaxy.mjs connect            # 检测本机的 Claude Code / Codex，逐个问你要不要接入
node bin/galaxy.mjs distill && node bin/galaxy.mjs consolidate
node bin/galaxy.mjs brief "strata 升级以后第一句回复特别慢"
```

- **名字**由你来起：`galaxy init` 会问，之后可以用 `galaxy name <名字>` 改。没起名字时，智能体不会自报或自拟名字。
- **接入智能体**一律先问：`galaxy connect` 会列出要改的文件，你同意了才改，并先备份成 `.bak-galaxy`。`galaxy connect --list` 只看不改；脚本里用 `--yes`。
  `galaxy onboard --apply` 默认不装 hook；如果你希望它自动接，在 `<vault>/.galaxy/config.json` 里写 `"autoConnect": true`。

设计、三道闸、权重规则、评测方法见 [docs/galaxy.md](docs/galaxy.md)。下面是原有的闭环（原子记忆 / 本体 / 规则），继续工作但不再扩展。

## 它解决什么问题

聊天记录能翻找，但不能可靠复用。星河大脑把对话当**证据**，从里面拆出事实、偏好、约束、
决策、事件、待办和方法；再映射到动态本体与业务规则；需要时按用户/项目/任务/业务对象/
当前状态组装上下文，并把执行结果、用户纠正回写成新版本。

```
原始对话 → 原子记忆 → 动态本体 → 规则候选 → 确认/生效
      → 上下文（适用记忆 + 硬约束）→ 执行反馈 → 版本化更新
```

## 功能

- **聊天后自动整理**：正常完成的新轮次自动保存可见对话并入持久队列，复用该轮模型提取记忆；助手推断保留候选，原文可追溯。失败保留原文并可手动重试，不回扫历史聊天。
- **对话导入**：JSON / Markdown / TXT / 粘贴；角色修正、归属、附件元数据、重复导入去重、增量追加。
- **持久后台队列**：导入/拆解/向量化任务写入 SQLite；重启/关页面不丢；支持取消与重试。
- **原子记忆**：模型建议默认候选；用户确认/纠正生成受保护版本；冲突保留；证据可回到原文。
- **动态本体**：类型/属性/关系/状态机；属性类型/枚举/单位校验；结构候选、版本快照、差异、回滚。
- **规则中心**：受限 JSON 条件（不使用 eval/SQL）；来源权威性与优先级；冲突检测与人工裁决；提炼审核三档模式（全自动 / 半自动·重要规则人工 / 手动）。
- **上下文**：确定性加载硬约束；关键词/证据/范围/本体关联重排；可选向量召回；预算与 `why` 解释。
- **类脑神经层**：知识按脑区归属（前额叶/海马体/颞叶/基底节/杏仁核）；一起用过的知识建立联想连接，用进废退；相似场景再次出现时预激活相关知识，并给出该场景下做熟了的工具路径。只调整排序，不越过范围、敏感和权限边界。见 [类脑架构](docs/brain-architecture.md)。
- **动作权限**：规则生效不等于执行授权；不自动调用外部业务动作。
- **反馈演进**：区分规则内容/范围、状态、未执行、工具失败；只生成候选版本，不自动训练/发布。
- **三维大脑**：Three.js 皮层可视化，可把闭环真实图谱投射到中央大脑。
- **单用户本地边界**：数据默认只在本机 SQLite；不伪装多租户安全。

## 快速开始

### 作为 DSH 插件

```bash
git clone https://github.com/wenxinzhang/galaxy-memory-brain.git ~/dsh-workspace/memory-brain
cd ~/dsh-workspace/memory-brain
node tools/seed-sample.mjs             # 可选；数据库已存在时拒绝覆盖
```

在 DSH 中用 Plugin Manager 安装本地目录：

```
plugin_manager install_bundle target: ~/dsh-workspace/memory-brain
```

安装成功后打开 Web GUI → 任意会话 →「星河大脑」→ 顶栏「闭环」。

### 独立开发 / 验收（不启动 DSH）

```bash
cd ~/dsh-workspace/memory-brain
node tools/seed-sample.mjs --db web/data/loop-demo.db
node tools/loop-dev-server.mjs --port 18912 --db web/data/loop-demo.db
# 浏览器打开 http://127.0.0.1:18912/ → 顶栏「闭环」
```

## 数据与隐私

**代码开源，数据不开源。** 仓库与 npm 包只包含源码、文档和完全合成的样例数据：

- 不包含真实对话、`loop.db`、`payload.json`、`rules.json`、工作区语料、个人截图；
- 运行时数据只写本机 SQLite；
- 模型/embedding 端点必须显式配置，不默认把完整历史外传；
- 向量不可用时显式降级词法，不伪造结果；
- 敏感记忆默认不进入上下文；单用户运行边界，不是多租户安全系统。

详见 [DATA-POLICY.md](DATA-POLICY.md) 与 [软件说明](docs/software-description.md)。

## 架构

```
DSH host（lib/index.js）
 ├─ /memory-brain/* 静态页面 + 数据 API + 闭环 API
 ├─ lib/loop.js：SQLite（node:sqlite）
 │   ├─ 来源 / 消息 / 记忆 / 证据
 │   ├─ 本体定义 / 实例 / 状态历史 / 结构版本
 │   ├─ 规则 / 规则版本 / 冲突裁决 / 评估
 │   ├─ 持久任务（loop_jobs，租约 worker）
 │   ├─ embedding（可选）
 │   └─ 运行 / 反馈 / 审计
 └─ web/src：原生 ES Modules + Three.js 3D 大脑
```

不引入图数据库/向量数据库；对象、关系、版本和证据链都在 SQLite。

## 目录

```
memory-brain/
├─ lib/index.js          host 路由 + 静态服务
├─ lib/loop.js           记忆闭环运行时（导入/记忆/本体/规则/上下文/队列/向量）
├─ lib/rules.js          原有规则提炼接口（可选）
├─ lib/client.js         conversation.view tab
├─ web/                  页面、样式、3D 资源
├─ web/data/             运行时数据目录（不入库，运行 node tools/seed-sample.mjs 生成样例）
├─ tests/                运行时、宿主契约、前端和回归测试
├─ tools/                样例数据、独立 dev server、浏览器 E2E
├─ docs/                 软件说明、契约、验收记录
├─ cordis.patch.yml      DSH bundle patch
└─ package.json          npm + DSH bundle 清单
```

## 配置

在 DSH profile 的 `cordis.patch.yml` 覆盖 `memory-brain` 行（整份替换）：

```yaml
- id: memory-brain
  config:
    prefix: /memory-brain
    root: ~/dsh-workspace/memory-brain/web
    payload: ~/dsh-workspace/memory-brain/web/data/payload.json
    loopDb: ~/dsh-workspace/memory-brain/web/data/loop.db
    rulesEndpoint: http://127.0.0.1:8080/v1
    rulesModel: qwen3.8-flash-next
    loopEmbedEndpoint: http://127.0.0.1:8781/v1/embeddings
    loopEmbedModel: bge-m3
```

| 字段 | 默认 | 说明 |
|---|---|---|
| `prefix` | `/memory-brain` | 页面/API 前缀 |
| `root` | 包内 `web/` | 页面根目录 |
| `payload` | `<root>/data/payload.json` → `demo.json` → `sample-payload.json` | 3D 大脑数据包 |
| `loopDb` | `<root>/data/loop.db` | 闭环 SQLite |
| `rulesEndpoint` / `rulesModel` | 本机 OpenAI 兼容端点 | 抽取模型 |
| `rulesApiKeyEnv` | 空 | 模型 Key 环境变量名 |
| `loopEmbedEndpoint` / `loopEmbedModel` / `loopEmbedApiKeyEnv` | 本机 bge-m3 | 可选向量召回 |
| `loopWorkerIntervalMs` | 1200 | 后台任务轮询 |
| `loopAutoExtract` | true | 正常聊天结束后自动提取；会额外调用该轮模型处理本轮可见文字。会话高级设置可单独关闭 |
| `loopContextChars` | 20000 | 上下文硬约束预算 |
| `contextWindow` | 0（不声明） | 宿主没有模型窗口元数据时的回退 token 窗口；0 = 窗口未知时跳过请求预算拦截，交给宿主压缩 |
| `reservedOutput` | 2048 | 模型未给出 `maxTokens` 时的回答预留（token） |

## 跨场景联想与本地自学习

两项功能都默认关闭，可独立开启。配置写在目标知识库的 `.galaxy/config.json`，将下面的字段合并到现有 JSON。以下命令在仓库根目录执行，`VAULT` 指向你的知识库。

```sh
export VAULT=/path/to/your/vault
```

### 跨场景联想

在配置中加入：

```json
{
  "association": {
    "enabled": true
  }
}
```

运行提炼与巩固，再用简报查看相关候选：

```sh
GALAXY_VAULT="$VAULT" node bin/galaxy.mjs cycle
GALAXY_VAULT="$VAULT" node bin/galaxy.mjs brief "这次数据库迁移怎么验证结果？" --project demo
```

联想沿用知识库已有的提炼和向量配置。开启后，新提炼经验的片段会参与配对。此前已提炼的存量不会自动回填。简报和 MCP 的 `brain_recall` 会显示相关候选及其联想编号。实际采用时，在会话里记录编号（例如 `as-…`）、采取的动作和结果，方便后续提炼核对。默认两次独立成功才会让符合条件的关联形成经验，失败会触发复核。

生活或范围不明的经历默认对工作侧隐藏。经人工确认可以共享时，在该笔记的 YAML 元数据设置 `share_to_work: true`，并在 `share_abstract` 写入允许共享的摘要。工作侧只看到该摘要，标为私密的经历仍受限。

### 本地自学习与导师续行

先启动实际在本机推理的 OpenAI 兼容聊天与向量服务。下面是配置模板，将模型名、端口、程序路径和权重路径替换为本机实际值。顶层 `embedModel` 须与知识库现用的向量模型及 `selfLearn.embed.model` 一致。

```json
{
  "embedModel": "your-local-embedding-model",
  "selfLearn": {
    "enabled": true,
    "chat": {
      "endpoint": "http://127.0.0.1:8080/v1",
      "model": "your-local-chat-model",
      "backend": {
        "command": ["/absolute/path/to/chat-server"],
        "weights": ["/absolute/path/to/chat-weights"],
        "requireOpenWeights": true
      }
    },
    "embed": {
      "endpoint": "http://127.0.0.1:8781/v1/embeddings",
      "model": "your-local-embedding-model",
      "backend": {
        "command": ["/absolute/path/to/embedding-server"],
        "weights": ["/absolute/path/to/embedding-weights"]
      }
    }
  }
}
```

`backend.command` 填监听进程实际执行的程序或脚本的绝对路径，`weights` 填本机权重文件或目录。先用 `status` 检查是否已启用且没有 `backend_error`。学习过程使用经核实的本地模型，后端不可用时会报错停止。

```sh
node bin/galaxy.mjs self-learn status --vault "$VAULT"
node bin/galaxy.mjs self-learn run --vault "$VAULT" --source "已有经验、规则或流程的标题"
node bin/galaxy.mjs self-learn report RUN_ID --vault "$VAULT"
```

把示例里的标题和运行 ID 换成实际值。第一版演练中文单文件内容修改与写后读回，在临时目录完成操作。候选经过独立场景与只读反例的复测，并验证正常召回后，才会写成候选经验供下次使用。

如果返回 `awaiting_mentor`（退出码 4），查看输出中的求助单路径，人工核对可分享内容和可能冲突的旧经验，取得建议后将其保存为文本，再用同一次运行继续本地复测：

```sh
node bin/galaxy.mjs self-learn reply RUN_ID --vault "$VAULT" --from claude --file ./reply.txt
```

`--from` 也可填 `yaoguang`。求助单由人转交，系统保留失败证据。若处理回复时遇到可重试的模型故障，可用相同运行 ID 和导师来源重跑 `reply`，省略 `--file` 以复用已保存的回复。

## API 摘要

| 路径 | 说明 |
|---|---|
| `GET /memory-brain/api/health` | 页面数据健康检查 |
| `GET /memory-brain/api/all` | 3D 大脑数据包 |
| `/memory-brain/api/loop/*` | 闭环 API：导入/记忆/本体/规则/上下文/反馈/Skill/图谱/任务/向量 |
| `GET /memory-brain/api/loop/jobs` | 持久任务队列 |
| `GET /memory-brain/api/loop/ontology/versions` | 本体结构版本 |
| `GET /memory-brain/api/loop/embeddings/status` | 向量配置与索引状态 |

完整契约见 [docs/loop-api-v2.md](docs/loop-api-v2.md)（接口 v3 / schema v4）。

## 模型调用接入（本次开发）

新增服务端 DSH 调用接缝、独立上下文编译器和 SQLite 调用账本，不依赖打开大脑面板。真实事件契约、迁移及验证边界见 [模型接入说明](docs/model-integration.md)。

发流前的请求预算使用宿主同款密度启发式（中文按 1 token/字 修正，`ctx.tokenMeter` 可用时取较大值）；模型窗口取当前路由的 `requestContext()` 或已声明配置，窗口未知时不拦截，避免大历史被字节估算误杀整轮对话。

该能力仍需要在当前 DSH 进程装载插件后进行真实集成验收；合成模型测试不等于真实 GUI 已验收。原有手动 `/context`、规则管理和持久队列接口继续保留。

## 测试

```bash
npm run check
npm test
```

```bash
node --test tests/loop.test.mjs

# 浏览器 E2E（独立 dev server，不污染演示库）
cp web/data/loop.db web/data/loop-verify.db
node tools/seed-v4-fixtures.mjs web/data/loop-verify.db
node tools/loop-dev-server.mjs --port 18912 --db web/data/loop-verify.db
node tools/loop-e2e.mjs http://127.0.0.1:18912/ /tmp/loop-shots
node tools/loop-e2e-manage.mjs http://127.0.0.1:18912/ /tmp/loop-manage
```

当前自动化验证为 146 项测试通过，覆盖导入、范围隔离、规则权限、调用预算、自动聊天抽取、归档撤回、插件停用清理和前端交互。宿主接入与真实环境验证边界见 [模型接入说明](docs/model-integration.md)。

## 文档

- [软件说明](docs/software-description.md)
- [记忆闭环说明](docs/memory-loop.md)
- [API 契约](docs/loop-api-v2.md)
- [数据政策](DATA-POLICY.md)
- [上游提案：工具布尔参数容错](docs/upstream-dsh-boolean-args.md)

## 许可证

代码 MIT。第三方前端资源遵循各自许可证（见 `web/assets/*LICENSE*` 与 [THIRD-PARTY-NOTICES.md](THIRD-PARTY-NOTICES.md)）。
数据不在开源许可范围内，详见 [DATA-POLICY.md](DATA-POLICY.md)。

## 数据不随仓库发布

本仓库只包含程序。下面这些数据需要在本地生成或另外获取：

- `web/data/`：3D 面板的数据包。没有时页面会显示空图谱，运行 `node tools/seed-sample.mjs` 可以生成合成样例。
- `web/assets/cortex/`：3D 大脑的皮层网格（`lh.bin`、`rh.bin`、`*.hologram.bin`、`*.fibers.bin`），来自上游 dafeiyu-3d-brain，皮层数据为 Anderson Winkler 的 CC BY-SA 3.0。缺少时 3D 视图会提示"皮层数据加载失败"，记忆闭环、MCP、Evo 等其余功能不受影响。
- 你的 vault（默认 `~/GalaxyVault`）和各类 `.db` 文件都只在本机，从不入库。
