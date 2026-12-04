# 银河大脑 · 执行端接入

大脑在私有网络提供 HTTPS 接口。它管理配对、任务和验收。执行端主动连接并领取任务。
首版的通用协议支持 UTF-8 文件读写；不同智能体可以使用同一个 Node 适配器，或按协议实现自己的适配器。每次配对由执行端选择工作区范围或整机范围。

## Mac 大脑

需要 Node.js 22.19+ 和 OpenSSL。以下命令在项目目录运行。

```sh
state="$HOME/.galaxy-link"
node bin/galaxy-link.mjs init "$state" 10.0.0.2 8794 192.168.60.6 192.168.50.6  # 首次；列出 Mac 的实际私网 IPv4
node bin/galaxy-link.mjs serve "$state"               # 前台运行
node bin/galaxy-link.mjs invite "$state" 192.168.60.6  # 从另一个终端给指定网络生成网址
```

在 macOS 上，也可以用 `python3 manage-services.py start --with-link` 把已初始化的默认目录
交给 launchd，使用 `status --with-link` 查看。配对网址包含一次性凭证和服务器证书，
五分钟内有效。通过可信渠道发给要配对的设备。服务地址使用双方能够互相访问的私网 IP。

## 执行端

把 `remote/galaxy-worker.mjs` 放到执行端，在本机选定要授权的范围。以下 PowerShell 命令任选一种。

```powershell
node .\galaxy-worker.mjs connect '<完整配对网址>' 'E:\chosen-workspace'
node .\galaxy-worker.mjs connect '<完整配对网址>' --machine
node .\galaxy-worker.mjs run
```

`connect` 配对后立即开始领取任务，`run` 用本机已保存的配对信息重连。
可选第三个参数指定私有状态文件位置，`run` 接受相同路径。文件包含凭证，应放在只有该用户
可以访问的位置。工作区模式使用相对路径；整机模式请派发绝对路径，例如
`E:\项目\说明.txt`。Windows 整机模式覆盖当前账号可访问的本机固定盘，遵循系统权限。
两种模式均检查路径、目录链接和文件类型。
替换已有文件需要先读取其 SHA-256 摘要，再把摘要作为写入的前置条件。
新文件以独占方式安装。写入成功后，执行端读回文件并回报摘要。

## 管理任务

```sh
node bin/galaxy-link.mjs workers "$state"
printf '%s\n' '银河大脑写入验收样例' |
  node bin/galaxy-link.mjs dispatch "$state" <worker-id> file.write proof.txt
node bin/galaxy-link.mjs job "$state" <job-id>
node bin/galaxy-link.mjs revoke "$state" <worker-id>
```

`verified` 表示大脑核对了来自已配对执行端的回报摘要。若写入可能已经执行但回报丢失，
先确认原执行已经结束，使用 `review <state> <write-job-id>` 标记待核对，再派一个相同
路径的 `file.read`。读回验证通过后，使用
`reconcile <state> <write-job-id> <read-job-id>` 关联证据。
原任务不会自动重发；待核对的写入会限制该执行端领取后续写任务。

## 协议 v1

- `GET /v1/info` 或 `GET /connect` 返回大脑 ID、协议版本、接口清单和支持的动作。
- `POST /v1/pair` 接收 `invite`、`name`、`platform`、`capabilities`，以及可选的 `scope`（`workspace` 或 `machine`），
  能力值为 `file.read` 和/或 `file.write`。返回执行端 ID、访问令牌和大脑 ID。
- `POST /v1/claim` 带 `Authorization: Bearer <token>` 及空 JSON 对象，
  返回 `task` 或 `null`。任务包含 `id`、`action`、`path`，写入任务带
  `text`，替换已有文件时带 `previous`。
- `POST /v1/report` 使用同一令牌，将 `{id, result}` 交回大脑。
  成功结果包含 `ok: true`、小写十六进制 SHA-256 `digest`；读取还带 `text`。
  失败结果包含 `ok: false` 和简短 `error`。

接入状态、任务和回报在接入目录的 `link.db`。它独立于 GalaxyVault 和原有会话数据。

## 让大脑完成一个文件目标

`task` 接收执行端 ID、文件路径和目标文本。大脑自行安排检查、版本匹配写入和另一次读回。
如果现场已经符合目标，它会直接记录验收结果。若读回摘要不同，任务停在 `needs_review`。
检查和验收使用摘要，任务记录保留证据和阶段进度。可选请求键用于同一次提交的重试。

```sh
printf '%s\n' '目标文件内容' |
  node bin/galaxy-link.mjs task "$state" <worker-id> '<file-path>' <request-key>
node bin/galaxy-link.mjs task-status "$state" <task-id>
```

整机执行端使用绝对路径。可以在另一个已获授权的 Mac 终端用同一个任务 ID 查询。
写入回报丢失时，沿用 `review`、只读核对和 `reconcile`，验收记录会关联回原任务。

## 大脑选择执行端

`task-auto <state> <path> [request-key]` 从 stdin 接收目标文本。
大脑依据路径格式、执行端能力、范围和最近 30 秒的在线记录选择已配对执行端。
绝对 Windows 路径匹配 Windows 整机执行端，POSIX 路径匹配 POSIX 整机执行端。
只有一个符合条件的已登记设备时自动采用它。
多台符合条件或相对路径时，用 `task-assign <state> <task-id> <worker-id>`
指定实际目标设备。首次没有合适设备的目标也等待指定，避免新设备接入就收到旧目标。
已知设备暂时离线时保留任务 ID，等它重新领取时恢复。任务不会自动换给另一台设备。
`task-status` 返回选择原因和候选设备。之后仍按检查、写入、读回验收的流程推进。

## 通用应用窗口

每个应用可以通过 `invite-window` 获得独立的五分钟一次性窗口配对网址。
窗口按自己登记的 `app` 和 `name` 标识；任何实现协议的应用都可以接入。
当前单主人部署下，所有已授权窗口共享同一份主人任务；窗口令牌与执行端令牌互相隔离。
Mac 管理命令 `windows` 列出窗口，`revoke-window <state> <window-id>` 撤销单个窗口。

```sh
node bin/galaxy-link.mjs invite-window "$HOME/.galaxy-link"
node remote/galaxy-window.mjs connect '<window-url>' <application-name> <local-state-file>
printf '%s\n' '目标内容' | node remote/galaxy-window.mjs create <local-state-file> '<file-path>' <request-key>
node remote/galaxy-window.mjs status <local-state-file> <task-id>
node remote/galaxy-window.mjs list <local-state-file>
node remote/galaxy-window.mjs assign <local-state-file> <task-id> <worker-id>
```

适配器使用同目录 `galaxy-worker.mjs` 的 HTTPS 客户端。自行接入时先读取
`GET /connect` 的 `windows` 清单，在返回的配对接口提交
`{invite,app,name}`，保存窗口凭证。之后使用 Bearer 凭证调用窗口任务接口。
`operation` 支持 `create`（path、text、request_key）、`status`（task）、
`list` 和 `assign`（task、worker）。任务在大脑端保存，另一窗口可以用同一个
ID 查询进度和验收证据，或明确选择待派发任务的设备。此入口目前支持文本文件目标。

## 从验收生成经验

新建或替换文本文件的任务，只有新的只读任务验收通过后，才记录为执行经验。
同一运行平台和范围的同类处理方法共用一条经验，案例追加并增加版本，保存任务号、
读回证据号与验证时间。检查发现已经满足目标的任务不作为新增执行经验。
经验不包含任务的原始文件正文；另一次读回由同一执行端执行。

连接服务在回报后把经验同步到 `GALAXY_VAULT` 或默认的 `~/GalaxyVault/经验`。
Markdown 可由现有检索索引读取，`galaxy-link:<task>#<evidence-job>` 出处可回查。
人编辑过的经验正文会保留，后续新案例仍保存在连接数据库。
`experiences <state>` 查询案例与版本，`publish-experiences <state> [vault]` 重试待导出的经验。
窗口适配器用 `experiences <window-state-file>` 查询同一份执行经验。

## 已验证的执行经验

文本文件新建或替换任务的另一次读回验收通过后，大脑会即时沉淀经验。
经验按处理方法、平台和执行范围去重；后续案例追加到同一条经验，并增加版本。
记录包含验证时间、原任务和读回证据号，正文保留适用边界，不写入目标文件原文。
经验自动导出至 GALAXY_VAULT（默认 ~/GalaxyVault）的经验目录，供现有召回使用。
人工改过的经验正文会保留，待导出状态可在接入数据库核对。
窗口通过 experiences 操作查看；管理命令 experiences 列出，
publish-experiences 可重试导出。当前覆盖实际文件新建、版本匹配替换及另一次读取验收。
仅检查到文件已经是目标内容的任务，不作为新建或替换的成功案例。

## 结构化执行经验（experience_schema 2）

经验继续沿用原有 ID 和 `version`；该版本表示成功案例追加后的经验版本。
`definition_version` 单独表示方法定义版本，案例在写入动作派发前绑定该版本。
定义快照保存在 `learned_method_definitions`，包含场景、适用与不适用条件、
执行步骤、异常分支、验证方式和模板来源；同一方法版本的内容不能被覆盖。
`mission_method_bindings` 保存任务与定义的关联。只新增表，不改写历史案例字段。

`experiences` 的返回增加 `schema_version`、`definition_version`、`definition`、
`definitions`；案例增加 `mission`、`worker`、`definition_version` 和 `version_status`。
历史案例未记录方法版本时返回 `null` / `unknown`，不据当前模板回填历史。
方法模板的存在也不代表所有异常分支已经被实际验证。

Markdown 导出保留原有小节，增加适用条件、不适用条件、执行步骤和异常分支，
并携带方法定义与案例版本引用。格式升级可刷新已导出的未人工修改经验，
原有人工编辑保护仍然生效。新结构暂只覆盖已有文本文件执行经验；
对话提炼的普通经验卡和其他历史笔记本步不批量改写。

## 统一身份与主人档案

GalaxyVault/_系统/soul.md 和 user.md 统一管理身份和主人约定。
已配对窗口通过 identity 操作读取当前档案；本机管理命令 identity 返回相同内容及版本摘要。
新任务创建时保存快照。修改档案后，新任务使用新版，已有任务重试或恢复继续使用原版本。
任务 status 中的 identity 可以回查创建时的约定。本阶段建立任务上下文，文件执行仍采用已验证的类型化流程。

## 灵魂更新通路（提案 → 批准）

`GalaxyVault/_系统/soul.md` 仍由主人执笔；机器只能通过提案改它，而且只改自己那一块。

准入：`原则`（可选带上`决策`）中 `status=active`、`origin=stated`、`strength=must|must_not` 的卡片。
`candidate`、`induced`、`prefer` 以及 `local_only`、`sensitive` 一律不进提案。

机器只维护 soul.md 中的 `galaxy:soul` 标记块，块外正文逐字保留。标记块被人工改过 → 提案判
`blocked_manual`，机器不擅自接管；主人删掉整块 → 视为交还所有权，按当前卡片重建；
最后一条机器维护的约定被取代时撤掉标记块，不留空壳。

本机管理命令（已配对窗口没有批准权）：

- `soul-status`：当前身份版本、已应用来源、待批准数、人工承载数、备份数。
- `soul-propose [--include-decisions]`：只入库不写盘，返回 added/changed/dropped 与拟写入全文。
- `soul-proposals [status]`：按状态查提案；新提案作废旧的 pending 提案。
- `soul-approve <id>`：soul.md 自提案起任何改动都判 `stale` 并拒绝写入；批准前原文进 `soul_backups`，
  写入后生成新的身份版本；数据库写入失败会把原文回写回去。
- `soul-reject <id> [理由]`：驳回并留理由，soul.md 不动。
- `soul-rollback`：回到上一次批准前的原文，回滚本身也留备份。
- `soul-adopt <理由>`：基线认领。主人已手写覆盖的约定登记为 `managed=0`，
  机器不再往标记块里重复塞；这些卡片改了内容也仍归手写正文承载。

新任务按创建时的身份版本快照取值，已有任务重试或恢复沿用原版本，批准与回滚都只影响之后的新任务。
