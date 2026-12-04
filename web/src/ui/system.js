// system.js — 星河大脑内置「系统星图」视图：谁依赖谁，改名不漏
// 数据: data/system-graph.json（由 fuxing-study/system/graph.json 同步）
const KIND = { service: '#5ee7f2', tool: '#f6b954', host: '#ad74ff', model: '#79f3c8', data: '#f9a0df', remote: '#9db4d0', env: '#8fa3bf' }

export async function openSystem() {
  const res = await fetch(new URL('data/system-graph.json', location.href), { cache: 'no-store' })
  const G = await res.json()
  const wrap = document.createElement('div')
  wrap.id = 'system-overlay'
  wrap.innerHTML = `
  <style>
   #system-overlay{position:fixed;inset:0;z-index:60;background:rgba(3,7,15,.96);backdrop-filter:blur(6px)}
   #system-overlay canvas{display:block;width:100%;height:100%}
   #sys-hd{position:absolute;top:14px;left:18px;color:#9fd8e8;font-size:13px;letter-spacing:.12em}
   #sys-hd b{color:#eafcff;font-size:16px;letter-spacing:.2em}
   #sys-x{position:absolute;top:14px;right:16px;background:rgba(10,26,39,.8);border:1px solid rgba(94,231,242,.35);color:#dff6ff;border-radius:8px;padding:6px 12px;cursor:pointer;font-size:13px}
   #sys-tip{position:absolute;pointer-events:none;background:rgba(6,14,26,.92);border:1px solid rgba(94,231,242,.35);color:#dff6ff;padding:6px 10px;border-radius:8px;font-size:12px;display:none;max-width:280px}
   #sys-lg{position:absolute;bottom:14px;left:18px;color:#7d93a8;font-size:11px}
  </style>
  <canvas></canvas>
  <div id="sys-hd"><b>系统星图</b> · 谁依赖谁 · 改名不漏</div>
  <button id="sys-x" type="button">✕ 关闭</button>
  <div id="sys-tip"></div><div id="sys-lg">拖拽旋转 · 滚轮缩放 · 悬停看路径</div>`
  document.body.appendChild(wrap)
  const close = () => { cancelAnimationFrame(raf); wrap.remove() }
  wrap.querySelector('#sys-x').addEventListener('click', close)
  const onKey = (e) => { if (e.key === 'Escape') close() }
  document.addEventListener('keydown', onKey)

  const cv = wrap.querySelector('canvas'), cx = cv.getContext('2d'), tip = wrap.querySelector('#sys-tip')
  let W, H, DPR, raf = 0
  const rs = () => { DPR = devicePixelRatio || 1; W = innerWidth; H = innerHeight; cv.width = W * DPR; cv.height = H * DPR; cx.setTransform(DPR, 0, 0, DPR, 0, 0) }
  rs(); addEventListener('resize', rs)
  const N = G.nodes.map((n, i) => { const phi = Math.acos(1 - 2 * (i + .5) / G.nodes.length), th = Math.PI * (1 + Math.sqrt(5)) * i; return { ...n, x: Math.cos(th) * Math.sin(phi), y: Math.cos(phi), z: Math.sin(th) * Math.sin(phi) } })
  const idx = Object.fromEntries(N.map(n => [n.id, n]))
  let ry = 0, rx = .3, zoom = 1, drag = null, mouse = [-1, -1]
  cv.addEventListener('pointerdown', e => drag = [e.clientX, e.clientY])
  addEventListener('pointerup', () => drag = null)
  addEventListener('pointermove', e => { if (drag) { ry += (e.clientX - drag[0]) * .005; rx += (e.clientY - drag[1]) * .003; drag = [e.clientX, e.clientY] } mouse = [e.clientX, e.clientY] })
  addEventListener('wheel', e => { zoom = Math.max(.5, Math.min(2.5, zoom - e.deltaY * .001)) }, { passive: true })
  const proj = n => { const cy = Math.cos(ry), sy = Math.sin(ry), cr = Math.cos(rx), sx = Math.sin(rx); const x = n.x * cy + n.z * sy, z = -n.x * sy + n.z * cy; const y2 = n.y * cr - z * sx, z2 = n.y * sx + z * cr; const s = zoom * 300 / (z2 + 3.2); return [W / 2 + x * s, H / 2 + y2 * s, z2, s] }
  const draw = () => {
    cx.clearRect(0, 0, W, H)
    cx.lineWidth = 1; cx.strokeStyle = 'rgba(94,231,242,.16)'
    for (const e of G.edges) { const a = idx[e.from], b = idx[e.to]; if (!a || !b) continue; const pa = proj(a), pb = proj(b); cx.beginPath(); cx.moveTo(pa[0], pa[1]); cx.lineTo(pb[0], pb[1]); cx.stroke() }
    const P = N.map(n => ({ n, p: proj(n) })).sort((a, b) => a.p[2] - b.p[2])
    let hov = null
    for (const { n, p } of P) { const r = Math.max(2.5, p[3] * .02), col = KIND[n.kind] || '#fff'; cx.shadowColor = col; cx.shadowBlur = 12; cx.fillStyle = col; cx.beginPath(); cx.arc(p[0], p[1], r, 0, 7); cx.fill(); cx.shadowBlur = 0; cx.fillStyle = 'rgba(230,246,255,.85)'; cx.font = '11px sans-serif'; cx.fillText(n.label, p[0] + r + 4, p[1] + 3); if (Math.hypot(mouse[0] - p[0], mouse[1] - p[1]) < r + 6) hov = n }
    if (hov) { tip.style.display = 'block'; tip.style.left = (mouse[0] + 14) + 'px'; tip.style.top = (mouse[1] + 10) + 'px'; tip.innerHTML = '<b>' + hov.label + '</b><br>' + hov.path } else tip.style.display = 'none'
    raf = requestAnimationFrame(draw)
  }
  draw()
}
