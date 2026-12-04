# 中枢决策（第 6 步）

应用窗口提交目标，大脑冻结身份与主人资料，召回适用经验，调用已配置模型规划，再按行动契约交给身体执行。任务 ID 属于大脑，任意已配对、未撤销的同主人窗口均可接续，不按应用名称分支。

## 第一版能力

当前只支持 `file_target`：明确完整文件路径及目标正文。每个计划 1–5 个目标，严格串行；沿用读取现状 → CAS 写入 → 新任务读回的文件执行流程。只有获得规范化成功验收回执才进入下一步并沉淀经验。没有验收的模型判断不会成为成功经验。

不支持的操作返回待补充信息。结果未知时停在 `needs_review`，不会自动重放写操作。模型复盘仅提供 `inspect`、`request_input`、`stop` 建议；继续必须显式调用，且未知结果须先核清。

## 通用窗口调用

先按已有 `/connect` 邀请配对窗口，状态文件包含凭据，勿公开。

```sh
printf '%s' '{"goal":"在指定位置创建完整正文为 hello 的文件","mode":"plan","request_key":"example-1","environment":"windows/node","constraints":{"targets":["E:/example.txt"],"worker":"已配对身体ID"}}' | node remote/galaxy-window.mjs decide /private/window.json
node remote/galaxy-window.mjs decision-status /private/window.json 决策ID --full
node remote/galaxy-window.mjs decision-run /private/window.json 决策ID
node remote/galaxy-window.mjs decisions /private/window.json
printf '%s' '补充目标或修正现场信息' | node remote/galaxy-window.mjs decision-continue /private/window.json 决策ID
node remote/galaxy-window.mjs decision-assign /private/window.json 决策ID 步骤序号 身体ID
```

`plan` 为默认模式，生成计划后等待显式 run；`execute` 表示允许按生成并校验通过的计划执行。`targets`、`worker` 可进一步限定这次任务，不能突破身体已有权限。省略 worker 时仍按既有路由规则选择：歧义需指定身体，离线任务保留指向。步骤序号从 0 开始。

同一 request_key 与相同输入幂等；同 key 不同输入拒绝。窗口 key 在同主人大脑范围共享，跨应用重试须复用原 key。原生 `/v1/windows/tasks` 使用同名 operation、decision 字段。主机 CLI `bin/galaxy-link.mjs` 亦提供 decide、decision-status、decision-run、decision-continue、decision-assign、decisions。

## 异步与审计

提交只保存任务并迅速返回 ID。常驻 `galaxy-link serve` 每秒推进队列，模型调用在 SQLite 事务外完成，最长 60 秒。模型任务租约 120 秒；服务重启后回收过期租约，保留已派发任务 ID，避免重复执行。单独运行提交 CLI 不负责后台推进，须有常驻服务。

状态包括 planning、ready、running、needs_input、needs_review、completed。常规查询包含身份版本、引用知识版本和摘要、子任务及验收回执、事件时间轴；完整查询增加目标正文与模型提案。模型超时、截断、格式或计划不合法均留下失败记录，停止派发。

身份文件由大脑管理，提交时冻结；规划上下文包含适用、有效、无未解决冲突的经验与规则、身体能力及现场反馈。标记 sensitive/local_only 的知识卡不进入模型上下文。每步派发前复查已引用知识语义与行动契约，变化则暂停；新增实测例子本身不使同一方法失效。

失败后可补充信息创建新规划版本（最多 4 版）；已完成目标及回执作为上下文，不能在新版本中静默重放。模型复盘不会自行扩大权限，也不能将未知结果改判为成功。

这提供通用窗口协议与适配器，不等于第三方应用原生聊天界面已经自动拦截并交由大脑处理；各应用须实际调用该协议。
