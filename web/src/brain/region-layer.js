// region-layer.js — 把「脑区图谱」叠到上游 3D 皮层上（星河大脑版）
// 上游 updateFilters 每帧按半球/类别重写 aColor/aAlpha/aSize；这里包一层，
// 在它跑完后按脑区覆写记忆星的颜色/透明度。类型模式下零开销直接返回。
// 不修改 vendor；setData 换节点后自动重建映射（懒检测 nodes 引用）。
import { REGION_RGB, regionOf } from '../regions.js';

// 加色混合 + 泛光会把 >1 的通道冲白：归一化到 max=1 保住色相，亮度靠 alpha/尺寸补。
const REGION_NORM = Object.fromEntries(
  Object.entries(REGION_RGB).map(([k, rgb]) => {
    const m = Math.max(...rgb) || 1;
    return [k, rgb.map((v) => v / m)];
  })
);

export function createRegionLayer(brain) {
  const scene = brain.scene;
  const state = { mode: 'type', focus: null };
  const regionById = new Map();
  let lastNodes = null;

  function rebuild() {
    regionById.clear();
    for (const n of scene.nodes || []) {
      if (n.category === 'memory') regionById.set(n.id, regionOf(n.label));
    }
    lastNodes = scene.nodes;
  }
  function ensure() {
    if (scene.nodes !== lastNodes) rebuild();
  }
  ensure();

  function paint() {
    // 脑区模式：星群透显（关深度测试），色群才读得出来；类型模式恢复实体遮挡
    if (scene.nodePoints) scene.nodePoints.material.depthTest = state.mode !== 'region';
    if (state.mode !== 'region') return;
    ensure();
    const g = scene.nodeGeometry;
    if (!g) return;
    const col = g.attributes.aColor.array;
    const al = g.attributes.aAlpha.array;
    const sz = g.attributes.aSize.array;
    const nodes = scene.nodes || [];
    for (let i = 0; i < nodes.length; i++) {
      const key = regionById.get(nodes[i].id);
      if (!key) { al[i] = Math.min(al[i], 0.10); continue; } // 实体星退为背景
      const dim = state.focus && state.focus !== key;
      const rgb = REGION_NORM[key];
      const boost = dim ? 0.15 : (state.focus === key ? 1.0 : 0.85);
      col[i * 3] = rgb[0] * boost;
      col[i * 3 + 1] = rgb[1] * boost;
      col[i * 3 + 2] = rgb[2] * boost;
      al[i] = dim ? 0.05 : (state.focus === key ? 1 : 0.95);
      sz[i] = Math.max(sz[i], state.focus === key ? 13 : 9);
    }
    g.attributes.aColor.needsUpdate = true;
    g.attributes.aAlpha.needsUpdate = true;
    g.attributes.aSize.needsUpdate = true;
  }

  const orig = scene.updateFilters.bind(scene);
  scene.updateFilters = (o) => { orig(o); paint(); };

  return {
    get mode() { return state.mode; },
    get focus() { return state.focus; },
    setMode(m) {
      state.mode = m === 'region' ? 'region' : 'type';
      if (state.mode === 'type') state.focus = null;
      scene.filterKey = ''; // 迫使上游下一帧重算基色
      paint();
    },
    setFocus(key) {
      state.focus = key || null;
      if (state.focus) state.mode = 'region';
      scene.filterKey = '';
      paint();
    },
    counts() {
      ensure();
      const out = {};
      for (const k of regionById.values()) out[k] = (out[k] || 0) + 1;
      return out;
    },
    dispose() { scene.updateFilters = orig; },
  };
}
