// regions.js — 脑区图谱（与 shaniu-study/sea/self/anatomy.md 对位）
// 十区调色板沿用项目既有霓虹语系（金/紫/青/薄荷/品红），补酸绿/玫瑰/橙/钢蓝。
// 分类规则：先认【脑区|X】标签（push_note --region 打的），无标签按关键词启发式归区。

export const REGIONS = [
  { key: 'hippocampus', name: '海马体',     short: '海马体', color: '#59c8ff', role: '经历编码与巩固 · raw 层 + 巩固作业' },
  { key: 'amygdala',    name: '杏仁核',     short: '杏仁核', color: '#ff5d7a', role: '情绪与重要性打标 · 纠错 = 0.9' },
  { key: 'prefrontal',  name: '前额叶',     short: '前额叶', color: '#ffc66c', role: '目标 / 红线 / 执行控制 · sea 目标簿' },
  { key: 'cerebellum',  name: '小脑',       short: '小脑',   color: '#79f3c8', role: '误差校正 · 失败 → 经验卡' },
  { key: 'basal',       name: '基底神经节', short: '基底节', color: '#bd96ff', role: '习惯与程序性记忆 · 常用 SOP' },
  { key: 'dmn',         name: '默认模式网络', short: '默认网', color: '#f9a0df', role: '空闲反刍整合 · 周复盘 / 成长叙事' },
  { key: 'insula',      name: '脑岛',       short: '脑岛',   color: '#7ef0ff', role: '内感受 · 三问自检 / 健康度' },
  { key: 'motor',       name: '运动皮层',   short: '运动区', color: '#a3e635', role: '指令变动作 · lark 工具手' },
  { key: 'thalamus',    name: '丘脑',       short: '丘脑',   color: '#ff9c36', role: '感觉中继与注意门控 · 模型路由' },
  { key: 'brainstem',   name: '脑干',       short: '脑干',   color: '#9db4d0', role: '心跳保命 · 桥接保活 / launchd' },
];

export const REGION_BY_KEY = Object.fromEntries(REGIONS.map((r) => [r.key, r]));
export const REGION_BY_NAME = Object.fromEntries(REGIONS.map((r) => [r.name, r]));

export function hexRgb01(hex) {
  const n = parseInt(hex.slice(1), 16);
  return [((n >> 16) & 255) / 255, ((n >> 8) & 255) / 255, (n & 255) / 255];
}
export const REGION_RGB = Object.fromEntries(REGIONS.map((r) => [r.key, hexRgb01(r.color)]));

const TAG = /【脑区\|([^】]+)】/;
const HEUR = [
  ['brainstem', /保活|launchd|自动重启|桥.*重启|kickstart/],
  ['thalamus', /路由|模型切换|探活|兜底|降级/],
  ['amygdala', /纠错|错了|偏好|喜欢|讨厌|语气|风格|音色|口味/],
  ['prefrontal', /目标|队列|红线|宪法|计划|pending|销账/],
  ['cerebellum', /失败|报错|EPERM|教训|翻车|修复|bug|超时|404|改判/],
  ['dmn', /复盘|反思|成长|周回顾/],
  ['basal', /流程|SOP|命令|用法|tts|whisper|脚本|手册/],
  ['insula', /状态|健康|自检|感知|三问/],
  ['motor', /发送|消息|工具手|操作|语音回复/],
];

/** 记忆文本 → 脑区 key；实体不走这里。默认归海马体（经历的原话即真相）。 */
export function regionOf(text) {
  const s = String(text || '');
  const m = s.match(TAG);
  if (m) {
    const byName = REGION_BY_NAME[m[1].trim()];
    if (byName) return byName.key;
    const byKey = REGION_BY_KEY[m[1].trim()];
    if (byKey) return byKey.key;
  }
  for (const [key, re] of HEUR) if (re.test(s)) return key;
  return 'hippocampus';
}

export function countRegions(memories) {
  const out = Object.fromEntries(REGIONS.map((r) => [r.key, 0]));
  for (const m of memories || []) out[regionOf(m.text)]++;
  return out;
}
