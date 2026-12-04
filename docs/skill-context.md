# 按场景发现与加载当前 Skill

第 8 步沿用通用窗口协议，新增 `skill-context`。输入用户当前问题与已有 platform/scope/environment/scene/project，输出最多两份当前可用的技能内联快照。没有应用名称分支。

## 选择过程

1. 使用已有 FTS + 向量混合召回与相关度阈值，排除候选、待复核、冲突、场景未知或敏感内容。
2. 与第 7 步当前可分发技能求交集。原生导出、实际成功回执、方法版本及当前来源状态仍由 skills.bundle/check 校验。
3. 对比召回前、加载时及返回前的发布摘要。期间更新或撤回的来源不沿用旧快照。
4. 最多两份完整技能，并设置总字符预算；超预算整份跳过，不截断步骤后声称完整加载。少量相关原则/决策作为参考知识供给。
5. 仅检索和校验，不安装/覆盖本地 Skill、不派发任务、不增加成功案例。索引可按源知识同步。

召回有 2.5 秒等待上限，向量调用默认上限 1.5 秒，向量失败可按已有检索逻辑降级到词法匹配。请求级超时不是依靠 HTTP requestTimeout 代替。无匹配、仅相关知识、命中技能分别为 no_match、knowledge_only、matched。

## 通用入口

```sh
printf '%s' '新建文本文件后读回验收' | node remote/galaxy-window.mjs skill-context <窗口状态文件> '{"platform":"win32","scope":"machine","environment":"windows/node","scene":"","project":""}'
```

HTTPS：POST /v1/windows/tasks，operation=skill-context，另传 query、context。首先验证未撤销的窗口令牌。旧同步操作保持同步契约，HTTPS 控制器可等待新异步操作。

宿主 CLI `galaxy-link.mjs skill-context <服务状态目录> '<context JSON>'` 同样从标准输入读取 query。

## 本机 Codex 适配

remote/galaxy-prompt.mjs 将已配对原生窗口的响应转成 UserPromptSubmit.additionalContext。Codex 本机原有 codex-galaxy.mjs 的 prompt 分支调用它，SessionEnd 的已完成问答筛选与上传分支保持原样。

默认读取 ~/.galaxy-link/window-galaxy-skills.json，平台来自本机；context 可由窗口文件 prompt_context 覆盖。机型、场景未知时不推测具体细分条件。自动加载使用当前服务器内联快照，不复制陈旧磁盘文件，不宣称已执行成功。内联清单替代磁盘 galaxy-install.json，执行前仍应查当前 release。

失败时注入“本轮没有可校验上下文”的明确状态，不使用本地旧 Skill 冒充已连接。内部事件、系统包装消息、斜杠命令和过短答复不检索。

本机 prompt-context.log 仅记录时间、会话摘要、状态、已加载经验 ID/发布摘要/版本、耗时，不记录提问正文、知识正文或凭据。该记录证明处理器收到事件和返回上下文，不单独证明模型遵守了方法；应另用真实 Codex 事件与模型可见上下文验收。

## 宿主边界

依据本机 Codex CLI 0.169.0-alpha.11.1 与 2026-11-20 获取的官方 Hooks 文档，UserPromptSubmit 支持 additionalContext；PreModelRequest 的输出仅用于诊断，不能注入上下文。未新增 PreModelRequest 注入方案。

原有 Hook 定义及信任配置不由本步骤自行扩大；若宿主要求重新审核，应审核当前具体脚本再启用。不得通过编造 trusted_hash 声称已生效。CLI 的真实事件验证与桌面端下一次提问验证分开报告。

大脑不能通过这份 Hook 覆盖宿主系统权限或强制所有未来应用接入。其他应用可调用同一 skill-context 接口，并各自将已校验的输出送入模型上下文。

官方契约：https://learn.chatgpt.com/docs/hooks.md
