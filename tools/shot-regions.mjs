// shot-regions.mjs — 星河大脑·脑区图谱三态截图（still 模式）
// 用法: node tools/shot-regions.mjs [--url http://127.0.0.1:18912/]
import { launch, sleep } from './mycdp.mjs'
import { writeFileSync, mkdirSync } from 'node:fs'

const ui = process.argv.indexOf('--url')
const url = (ui >= 0 ? process.argv[ui + 1] : '') || 'http://127.0.0.1:18912/'
const b = await launch({ width: 1819, height: 865, dpr: 1 })
await b.send('Page.navigate', { url: url + (url.includes('?') ? '&' : '?') + 'still=1' })
await sleep(1500)
for (let i = 0; i < 100; i++) {
  const st = await b.evaluate(`!!(window.__BRAIN && window.__REGION_LAYER)`).catch(() => false)
  if (st) break
  await sleep(250)
}
mkdirSync('shots', { recursive: true })
const shot = async (name) => {
  const { data } = await b.send('Page.captureScreenshot', { format: 'png', captureBeyondViewport: false })
  writeFileSync(`shots/${name}.png`, Buffer.from(data, 'base64'))
  console.log('shot →', name)
}
// 走真实 UI 路径：开抽屉 → 切脑区 → 关抽屉
await b.evaluate(`window.__APP.openConsole()`)
await sleep(400)
await b.evaluate(`[...document.querySelectorAll('[data-mode]')].find((x) => x.dataset.mode === 'region')?.click()`)
await sleep(300)
await b.evaluate(`document.querySelector('.drawer-close')?.click()`)
await sleep(600)
await shot('regions-mode')
await b.evaluate(`document.querySelector('#region-strip .rchip[data-region="amygdala"]')?.click()`)
await sleep(500)
await shot('regions-focus')
await b.evaluate(`window.__APP.openConsole()`)
await sleep(500)
await shot('regions-settings')
const st = await b.evaluate(`(() => ({ mode: window.__REGION_LAYER.mode, focus: window.__REGION_LAYER.focus, strip: !document.getElementById('region-strip').hidden, counts: window.__REGION_LAYER.counts() }))()`)
console.log('state:', JSON.stringify(st))
b.close()
