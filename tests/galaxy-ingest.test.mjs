import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { deflateRawSync } from 'node:zlib'
import { openGalaxy } from '../lib/galaxy/index.js'
import { extract, ingestFile, openZip } from '../lib/galaxy/ingest.js'

/** 最小 ZIP 写入器：deflate 条目 + 中央目录（CRC 写 0，读取端不校验）。 */
function zip(files) {
  const locals = []; const central = []; let off = 0
  for (const [name, text] of Object.entries(files)) {
    const data = Buffer.from(text); const comp = deflateRawSync(data); const n = Buffer.from(name)
    const h = Buffer.alloc(30); h.writeUInt32LE(0x04034b50, 0); h.writeUInt16LE(8, 8); h.writeUInt32LE(comp.length, 18); h.writeUInt32LE(data.length, 22); h.writeUInt16LE(n.length, 26)
    locals.push(h, n, comp)
    const c = Buffer.alloc(46); c.writeUInt32LE(0x02014b50, 0); c.writeUInt16LE(8, 10); c.writeUInt32LE(comp.length, 20); c.writeUInt32LE(data.length, 24); c.writeUInt16LE(n.length, 28); c.writeUInt32LE(off, 42)
    central.push(c, n); off += 30 + n.length + comp.length
  }
  const cd = Buffer.concat(central); const e = Buffer.alloc(22)
  e.writeUInt32LE(0x06054b50, 0); e.writeUInt16LE(Object.keys(files).length, 8); e.writeUInt16LE(Object.keys(files).length, 10); e.writeUInt32LE(cd.length, 12); e.writeUInt32LE(off, 16)
  return Buffer.concat([...locals, cd, e])
}

/** 手写最小 PDF：每页一行 Helvetica 文字。 */
function minimalPdf(pages) {
  const objs = ['<< /Type /Catalog /Pages 2 0 R >>', `<< /Type /Pages /Kids [${pages.map((_, i) => `${3 + i * 2} 0 R`).join(' ')}] /Count ${pages.length} >>`]
  pages.forEach((text, i) => {
    const s = `BT /F1 24 Tf 72 720 Td (${text}) Tj ET`
    objs.push(`<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Contents ${4 + i * 2} 0 R /Resources << /Font << /F1 ${3 + pages.length * 2} 0 R >> >> >>`, `<< /Length ${s.length} >>stream\n${s}\nendstream`)
  })
  objs.push('<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>')
  let out = '%PDF-1.4\n'; const offs = []
  objs.forEach((o, i) => { offs.push(out.length); out += `${i + 1} 0 obj\n${o}\nendobj\n` })
  const x = out.length
  out += `xref\n0 ${objs.length + 1}\n0000000000 65535 f \n${offs.map((o) => `${String(o).padStart(10, '0')} 00000 n \n`).join('')}trailer\n<< /Size ${objs.length + 1} /Root 1 0 R >>\nstartxref\n${x}\n%%EOF\n`
  return Buffer.from(out, 'latin1')
}

function setup(t) {
  const dir = mkdtempSync(join(tmpdir(), 'galaxy-ingest-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  const g = openGalaxy({ vault: join(dir, 'vault'), loopDb: join(dir, 'none.db'), claudeProjects: join(dir, 'none'), llm: null }, { logger: null })
  t.after(() => g.close())
  return { dir, g }
}

test('docx：标题样式变成 Markdown 标题，实体字符解码', (t) => {
  const { dir } = setup(t)
  const f = join(dir, '需规.docx')
  writeFileSync(f, zip({ 'word/document.xml': '<w:document><w:body><w:p><w:pPr><w:pStyle w:val="Heading1"/></w:pPr><w:r><w:t>1 范围</w:t></w:r></w:p><w:p><w:r><w:t>本系统 &amp; 接口</w:t></w:r><w:r><w:t>说明</w:t></w:r></w:p></w:body></w:document>' }))
  assert.equal(extract(f).text, '## 1 范围\n\n本系统 & 接口说明')
})

test('pptx 按页、xlsx 按表转成 Markdown', (t) => {
  const { dir } = setup(t)
  const p = join(dir, '汇报.pptx')
  writeFileSync(p, zip({ 'ppt/slides/slide2.xml': '<a:p><a:t>第二页标题</a:t></a:p>', 'ppt/slides/slide1.xml': '<a:p><a:t>项目汇报</a:t></a:p><a:p><a:t>要点一</a:t></a:p>' }))
  assert.equal(extract(p).text, '## 第 1 页：项目汇报\n- 要点一\n\n## 第 2 页：第二页标题')
  const x = join(dir, '清单.xlsx')
  writeFileSync(x, zip({
    'xl/workbook.xml': '<workbook><sheets><sheet name="交付清单" sheetId="1"/></sheets></workbook>',
    'xl/sharedStrings.xml': '<sst><si><t>文档</t></si><si><t>版本</t></si><si><t>需规</t></si></sst>',
    'xl/worksheets/sheet1.xml': '<sheetData><row r="1"><c r="A1" t="s"><v>0</v></c><c r="B1" t="s"><v>1</v></c></row><row r="2"><c r="A2" t="s"><v>2</v></c><c r="B2"><v>1.2</v></c></row></sheetData>',
  }))
  assert.equal(extract(x).text, '## 交付清单\n\n| 文档 | 版本 |\n|---|---|\n| 需规 | 1.2 |')
})

test('解压量超限的 ZIP（炸弹）被拒绝；不认识的格式和旧版 Office 明确报错', (t) => {
  const { dir } = setup(t)
  const bomb = join(dir, 'bomb.docx')
  writeFileSync(bomb, zip({ 'word/document.xml': 'a'.repeat(60 * 1024 * 1024) }))
  assert.throws(() => extract(bomb), /条目过大|exceeded|maxOutputLength|Cannot create a Buffer/i)
  writeFileSync(join(dir, 'x.doc'), 'x'); assert.throws(() => extract(join(dir, 'x.doc')), /另存为/)
  assert.throws(() => openZip(Buffer.from('not a zip')), /不是有效的 ZIP/)
})

test('PDF 用 pdftotext 按页提取；摄取到参考库，内容没变就跳过，变了就更新哈希', (t) => {
  const { dir, g } = setup(t)
  const pdf = join(dir, '标准.pdf')
  if (spawnSync('pdftotext', ['-v']).error) { t.skip('本机没有 pdftotext（brew install poppler）'); return }
  writeFileSync(pdf, minimalPdf(['Chapter 4 database design', 'Page two']))
  const r1 = ingestFile(g, pdf, { section: '标准规范', name: 'SY-T-6227-2005' })
  assert.equal(r1.status, 'ingested'); assert.equal(r1.format, 'pdf'); assert.equal(r1.pages, 2)
  const body = readFileSync(join(r1.dir, '原文.md'), 'utf8')
  assert.match(body, /<!-- 第 1 页 -->\nChapter 4 database design[\s\S]*<!-- 第 2 页 -->\nPage two/)
  assert.match(readFileSync(join(r1.dir, '来源.md'), 'utf8'), new RegExp(`source_sha256: ${r1.sha256}`))
  assert.equal(ingestFile(g, pdf, { section: '标准规范', name: 'SY-T-6227-2005' }).status, 'unchanged')
  const md = join(dir, 'n.md'); writeFileSync(md, 'v1'); ingestFile(g, md, { name: 'n' })
  writeFileSync(md, 'v2'); const r3 = ingestFile(g, md, { name: 'n' })
  assert.equal(r3.status, 'ingested', '内容变了重新摄取')
  assert.throws(() => ingestFile(g, md, { section: '../外面' }), /分区只能是/)
  assert.ok(!existsSync(join(g.config.vault, '外面')))
})
