# 经验到 Skill：通用分发与更新

## 来源和范围

当前只分发大脑自身导出的结构化执行经验。经验必须当前 active、适用平台和执行范围匹配、未过期、场景条件已知且匹配、无未解决冲突，且不是 sensitive/local_only。手工改过的导出文件保留原样，不自动转为可执行方法。

至少一个实际成功案例必须关联已存档验收回执、同一方法定义版本，且重新核对原流水仍允许学习。旧案例没有回执或方法版本时不会补造证明。第一版只有已有的 create_file/replace_file 文本目标方法；不是把所有知识直接变成技能。

发布是只读的当前快照，不建新表、不回填历史。版本包括 experience_version（案例修订）、definition_version（方法定义），以及 release（完整内容摘要）。新增案例可能改变 release，但不冒充方法升级。旧快照由客户端及本地更新备份保留，服务端只提供当前可用版。

SKILL.md 只含方法、条件、边界、异常分支和一个标为说明的例子。references/source.json 保留来源、版本、抽象案例时间和回执 ID。没有原任务正文、历史目标路径、设备地址、令牌或 soul/user 正文。异常分支定义不代表都已实测。

## 协议与命令

沿用已配对窗口的 POST /v1/windows/tasks，新增 skills、skill、skill-check。任意应用名称均使用同一协议，鉴权和撤销沿用现有窗口规则。

context 必须含 platform 和 scope；另可传 environment、scene、project。这些条件决定快照用途，并非给客户端增加权限。

```sh
node remote/galaxy-window.mjs skills <窗口状态文件> '{"platform":"win32","scope":"machine","environment":"windows/node","scene":"file"}'
node remote/galaxy-window.mjs skill <窗口状态文件> <经验ID> '<context JSON>'
node remote/galaxy-window.mjs skill-check <窗口状态文件> <经验ID> <release> '<context JSON>'
node remote/galaxy-window.mjs skill-install <窗口状态文件> <经验ID> <本地技能根目录> '<context JSON>'
```

宿主 CLI galaxy-link.mjs 同样支持 skills/skill/skill-check，首参数改为服务状态目录。窗口 CLI 的 skill-install 是客户端本地动作，不接受服务端任意输出路径。需同时带上同目录 galaxy-worker.mjs 和 galaxy-skills.mjs。

## 安装和加载

安装器只接受 SKILL.md、references/source.json 两份文字文件，校验每份摘要、release 与来源字段；写入独立技能目录，附 galaxy-install.json。更新前逐份核对旧内容和目录结构，人工修改、额外文件、符号链接或未知目录都拒绝覆盖。正常更新保留整个旧目录为隐藏备份，暂存目录完成后再切换。并发安装同一技能通过目录锁串行拒绝；进程崩溃残留锁需核清进程后人工移除。

使用前读取 galaxy-install.json，调用 skill-check。current 才可沿用；stale 要重新安装当前版本；unavailable 表示来源撤回、冲突、场景不符、被人工改过或缺少可信证据。检查失败时不能把磁盘快照视为大脑当前指令。离线文件本身无法被远端强制撤销，宿主必须遵守检查步骤。

安装成功只证明文件校验和落盘。应用是否重新扫描技能目录、是否在特定聊天中触发该技能，需要该应用单独验收，不据此声称所有应用聊天已自动接管。不会改写宿主全局规则、身份文件或权限。

## 落点审核

内容是特定文本目标的操作方法，按场景触发进入 skills。知识及方法定义仍在大脑作为唯一来源；客户端是有版本的分发快照。先放使用前检查和授权边界，再放适用条件、步骤、异常、验收与案例来源。未修改 CLAUDE.md 或全局 rules；身份和主人约定继续由大脑管理。
