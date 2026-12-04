# 知识生命周期与冲突处理

知识正文、原始出处和稳定 ID 保留在原位置。本轮不批量重标历史数据，也不改数据库表结构。

## 状态与管理

`candidate` 待验证；`active` 生效；`needs_review` 需复核；`superseded` 已被明确替代；`archived` 归档。
被反驳多于印证的非手工锁定生效知识进入需复核。普通引用次数不能让未验证经验生效。
曾要求复核的记录不能通过先改回候选、再累计旧引用自动恢复。

本机管理命令 `galaxy knowledge-state` 从 stdin 接收 JSON：

```json
{"id":"exp-example","status":"needs_review","reason":"执行遇到反例，需要补充适用条件","actor":"human:owner"}
```

重新生效需 `verified: true`、已经记录的证据，以及 `proof` 指定该证据；需复核的记录还要求不同于复核前证据的新出处。
此操作检查已有验证记录及引用，不承担工具执行真实性证明；实际执行与验收机制仍由原闭环负责。
变更在 `lifecycle_history_json` 中保存前后状态、时间、操作者、原因与出处。正文不重写。

明确替代需要 `status: superseded` 与 `replacement: <新记录稳定ID>`。
替代对象须生效、有验证及出处，且知识种类、主题组和完整适用条件相同。跨环境或范围不同的知识保留共存。
旧记录增加 `superseded_by` 并保留全文和证据。已替代和归档的历史不能通过此入口重新激活，应创建新候选。

## 适用条件与冲突元数据

```yaml
applies_environment: [windows]
applies_scene: [ssh-connect]
conflict_group: ssh-connect-method
conflicts_with: [exp-another-stable-id]
verified: true
evidence: [galaxy-link:task-id#evidence-job-id]
verified_at: "2026-11-19T01:00:00Z"
observed_at: "2026-11-18T01:00:00Z"
valid_from: "2026-11-18"
valid_until: "2027-01-01"
```

环境、场景使用调用方和知识共同约定的明确标识，不从大脑服务器所在系统推断执行环境。
没有新字段的旧笔记保持兼容，不补造历史条件或验证时间。
`conflict_group` 只是可比较的主题组，不表示成员一定矛盾；`conflicts_with` 才是明确冲突，使用稳定 ID，声明任一方向即可。
未知验证标记不会抹去生效知识已声明的冲突。

## 选择顺序

1. 排除已归档、已替代、过期、尚未生效或显式环境/场景不匹配的记录。
2. 若知识有条件、请求未提供对应信息，显示“场景信息不足”，不放进确定可用的经验或常驻规范。
3. 比较状态、已有验证与出处、适用条件匹配，再使用原相关性与反馈排序。
4. 仅同主题、同范围、同条件、同状态及证据等级的成员，按明确的验证/观察时间重排。编辑 `updated` 不作为变新的依据，未知时间不冒充最新。
5. 明确冲突未解决时显示待核对，不能因为时间较新静默判另一条错误。冲突检查不受最终返回条数影响。

`galaxy recall "SSH 连接" --environment windows --scene ssh-connect --json` 返回选择依据和候选排除原因。
`brief`、纯文本简报和 `norms` 使用一致的适用性检查；已有召回适配也可透传可选 environment/scene。

提炼入口不再仅凭同标题或高相似度合并经验；适用范围、明确条件及冲突关系须相容，情境、教训和边界一致才合并。
未验证的复述不计为执行印证。本轮采取保守去重，语义近似但未确认等价的表达可以保留为两条候选。
