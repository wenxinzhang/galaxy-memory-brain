/**
 * 资料摄取：PDF、Word、PPT、Excel、HTML、Markdown/文本 → 纯文本 Markdown，放进 `_参考库/<分区>/<名称>/`。
 *
 * 思路参考 GoogleCloudPlatform/knowledge-compiler 的 extract_source.py（Apache-2.0），这里用 Node 标准库重写：
 *   - Office（docx/pptx/xlsx）就是 ZIP 包里的 XML：自己读 ZIP 中央目录，用 zlib.inflateRawSync 解压，再从 XML 里取文字。
 *   - PDF 调系统的 pdftotext（poppler，`brew install poppler`），不进项目依赖；没有就明确报错，不猜。
 *   - 原件按 SHA-256 记在 `来源.md` 的前言里，内容没变就跳过。
 * 安全：只解压我们要的条目；单个条目、解压总量、条目数都有上限（防 zip 炸弹）；不跟随 ZIP 里的路径写文件。
 * 原件不改动、不搬走；提取结果是 `_` 开头目录下的资料，不进知识索引。
 */
import { createHash } from 'node:crypto'
import { spawnSync } from 'node:child_process'
import { existsSync, mkdirSync, readFileSync, statSync, writeFileSync } from 'node:fs'
import { basename, extname, join } from 'node:path'
import { inflateRawSync } from 'node:zlib'
import { parseNote, serializeNote } from './frontmatter.js'

export const LIMITS = { fileBytes: 200 * 1024 * 1024, entryBytes: 50 * 1024 * 1024, totalBytes: 300 * 1024 * 1024, entries: 5000 }
export const SECTIONS = ['标准规范', '模板', '访谈与记录', '资料']

/** 读 ZIP 中央目录，返回 { names, read(name) }。只支持存储(0)和 deflate(8)。 */
export function openZip(buf) {
  if (buf.length > LIMITS.fileBytes) throw new Error('文件过大')
  let eocd = -1
  for (let i = buf.length - 22; i >= Math.max(0, buf.length - 65557); i--) if (buf.readUInt32LE(i) === 0x06054b50) { eocd = i; break }
  if (eocd < 0) throw new Error('不是有效的 ZIP（Office）文件')
  const count = buf.readUInt16LE(eocd + 10); let p = buf.readUInt32LE(eocd + 16)
  if (count > LIMITS.entries) throw new Error('ZIP 条目过多')
  const entries = new Map()
  for (let i = 0; i < count; i++) {
    if (buf.readUInt32LE(p) !== 0x02014b50) throw new Error('ZIP 目录损坏')
    const method = buf.readUInt16LE(p + 10), csize = buf.readUInt32LE(p + 20), usize = buf.readUInt32LE(p + 24)
    const nlen = buf.readUInt16LE(p + 28), xlen = buf.readUInt16LE(p + 30), clen = buf.readUInt16LE(p + 32), off = buf.readUInt32LE(p + 42)
    const name = buf.subarray(p + 46, p + 46 + nlen).toString('utf8')
    entries.set(name, { method, csize, usize, off })
    p += 46 + nlen + xlen + clen
  }
  let total = 0
  return {
    names: [...entries.keys()],
    read(name) {
      const e = entries.get(name)
      if (!e) return null
      if (e.usize > LIMITS.entryBytes) throw new Error(`条目过大：${name}`)
      const h = e.off
      if (buf.readUInt32LE(h) !== 0x04034b50) throw new Error('ZIP 条目头损坏')
      const start = h + 30 + buf.readUInt16LE(h + 26) + buf.readUInt16LE(h + 28)
      const raw = buf.subarray(start, start + e.csize)
      const out = e.method === 0 ? raw : e.method === 8 ? inflateRawSync(raw, { maxOutputLength: LIMITS.entryBytes }) : null
      if (!out) throw new Error(`不支持的压缩方式：${e.method}`)
      total += out.length
      if (total > LIMITS.totalBytes) throw new Error('解压总量超限')
      return out.toString('utf8')
    },
  }
}

const decode = (s) => s.replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&quot;/g, '"').replace(/&apos;/g, "'")
  .replace(/&#(\d+);/g, (_, n) => String.fromCodePoint(Number(n))).replace(/&#x([0-9a-f]+);/gi, (_, n) => String.fromCodePoint(parseInt(n, 16))).replace(/&amp;/g, '&')
/** 取一段 XML 里某个标签的全部文字。 */
const texts = (xml, tag) => [...xml.matchAll(new RegExp(`<${tag}(?:\\s[^>]*)?>([^<]*)</${tag}>`, 'g'))].map((m) => decode(m[1]))

export function docxToMarkdown(zip) {
  const xml = zip.read('word/document.xml')
  if (!xml) throw new Error('docx 里没有 word/document.xml')
  const out = []
  for (const para of xml.split(/<\/w:p>/)) {
    const t = texts(para, 'w:t').join('')
    if (!t.trim()) continue
    const style = (/<w:pStyle w:val="([^"]+)"/.exec(para) || [])[1] || ''
    const level = /^(Heading|heading|标题)\s*([1-6])$/.exec(style)?.[2] || (/^[1-6]$/.test(style) ? style : '')
    if (/<w:tc[ >]/.test(para)) out.push(`| ${t} |`)
    else out.push(level ? `${'#'.repeat(Number(level) + 1)} ${t}` : t)
  }
  return out.join('\n\n').replace(/\|\n\n\|/g, '|\n|')
}

export function pptxToMarkdown(zip) {
  const slides = zip.names.filter((n) => /^ppt\/slides\/slide\d+\.xml$/.test(n)).sort((a, b) => Number(/(\d+)\.xml$/.exec(a)[1]) - Number(/(\d+)\.xml$/.exec(b)[1]))
  if (!slides.length) throw new Error('pptx 里没有幻灯片')
  return slides.map((n, i) => {
    const xml = zip.read(n)
    const paras = xml.split(/<\/a:p>/).map((p) => texts(p, 'a:t').join('')).filter((t) => t.trim())
    const notes = zip.read(n.replace('slides/slide', 'notesSlides/notesSlide'))
    const noteText = notes ? notes.split(/<\/a:p>/).map((p) => texts(p, 'a:t').join('')).filter((t) => t.trim() && !/^\d+$/.test(t)) : []
    return [`## 第 ${i + 1} 页${paras[0] ? `：${paras[0]}` : ''}`, ...paras.slice(1).map((p) => `- ${p}`), ...(noteText.length ? ['', `> 备注：${noteText.join(' ')}`] : [])].join('\n')
  }).join('\n\n')
}

export function xlsxToMarkdown(zip) {
  const shared = (zip.read('xl/sharedStrings.xml') || '').split(/<\/si>/).map((si) => texts(si, 't').join(''))
  const book = zip.read('xl/workbook.xml') || ''
  const names = [...book.matchAll(/<sheet [^>]*name="([^"]+)"/g)].map((m) => decode(m[1]))
  const sheets = zip.names.filter((n) => /^xl\/worksheets\/sheet\d+\.xml$/.test(n)).sort((a, b) => Number(/(\d+)\.xml$/.exec(a)[1]) - Number(/(\d+)\.xml$/.exec(b)[1]))
  return sheets.map((n, i) => {
    const xml = zip.read(n)
    const rows = [...xml.matchAll(/<row[^>]*>([\s\S]*?)<\/row>/g)].slice(0, 2000).map((r) => {
      const cells = []
      for (const c of r[1].matchAll(/<c ([^>]*?)(?:\/>|>([\s\S]*?)<\/c>)/g)) {
        const ref = (/r="([A-Z]+)\d+"/.exec(c[1]) || [])[1] || ''
        const col = [...ref].reduce((a, ch) => a * 26 + ch.charCodeAt(0) - 64, 0) - 1
        const v = (/<v>([^<]*)<\/v>/.exec(c[2] || '') || [])[1]
        const inline = texts(c[2] || '', 't').join('')
        const val = /t="s"/.test(c[1]) && v !== undefined ? shared[Number(v)] || '' : inline || (v !== undefined ? decode(v) : '')
        if (col >= 0) cells[col] = String(val).replace(/\|/g, '／').replace(/\n/g, ' ')
      }
      return Array.from(cells, (x) => x ?? '')
    }).filter((r) => r.some((x) => x))
    if (!rows.length) return `## ${names[i] || `表 ${i + 1}`}\n\n（空表）`
    const w = Math.max(...rows.map((r) => r.length))
    const line = (r) => `| ${Array.from({ length: w }, (_, k) => r[k] ?? '').join(' | ')} |`
    return [`## ${names[i] || `表 ${i + 1}`}`, '', line(rows[0]), `|${Array(w).fill('---').join('|')}|`, ...rows.slice(1).map(line)].join('\n')
  }).join('\n\n')
}

export function htmlToMarkdown(html) {
  return decode(String(html)
    .replace(/<(script|style|noscript)[\s\S]*?<\/\1>/gi, '')
    .replace(/<!--[\s\S]*?-->/g, '')
    .replace(/<h([1-6])[^>]*>([\s\S]*?)<\/h\1>/gi, (_, n, t) => `\n\n${'#'.repeat(Math.min(6, Number(n) + 1))} ${t.replace(/<[^>]+>/g, '').trim()}\n\n`)
    .replace(/<li[^>]*>/gi, '\n- ').replace(/<\/(p|div|tr|li|ul|ol|table|section|article)>/gi, '\n').replace(/<br\s*\/?>/gi, '\n')
    .replace(/<t[dh][^>]*>/gi, ' | ').replace(/<[^>]+>/g, ''))
    .replace(/[ \t]+\n/g, '\n').replace(/\n{3,}/g, '\n\n').trim()
}

export function pdfToMarkdown(file) {
  const r = spawnSync('pdftotext', ['-layout', '-enc', 'UTF-8', file, '-'], { encoding: 'utf8', maxBuffer: LIMITS.totalBytes, timeout: 300_000 })
  if (r.error?.code === 'ENOENT') throw new Error('读 PDF 需要 pdftotext：brew install poppler')
  if (r.status !== 0) throw new Error(`pdftotext 失败：${(r.stderr || '').slice(0, 200)}`)
  // 换页符 → 页码分隔，便于引用「第 N 页」
  return r.stdout.split('\f').map((p, i) => (p.trim() ? `<!-- 第 ${i + 1} 页 -->\n${p.replace(/\s+$/gm, '')}` : '')).filter(Boolean).join('\n\n')
}

export function extract(file) {
  const ext = extname(file).toLowerCase()
  if (ext === '.pdf') return { format: 'pdf', text: pdfToMarkdown(file) }
  const buf = readFileSync(file)
  if (['.docx', '.pptx', '.xlsx'].includes(ext)) {
    const zip = openZip(buf)
    const text = ext === '.docx' ? docxToMarkdown(zip) : ext === '.pptx' ? pptxToMarkdown(zip) : xlsxToMarkdown(zip)
    return { format: ext.slice(1), text }
  }
  if (['.html', '.htm'].includes(ext)) return { format: 'html', text: htmlToMarkdown(buf.toString('utf8')) }
  if (['.md', '.txt', '.csv'].includes(ext)) return { format: ext.slice(1), text: buf.toString('utf8') }
  if (['.doc', '.ppt', '.xls'].includes(ext)) throw new Error(`旧版 Office 格式 ${ext} 不支持，请另存为 ${ext}x`)
  throw new Error(`不支持的格式：${ext || '（无扩展名）'}`)
}

const safeName = (s) => String(s).replace(/[\\/:*?"<>|#^[\]]/g, '-').replace(/\s+/g, ' ').trim().slice(0, 80)

/**
 * 摄取一个文件到 `_参考库/<section>/<name>/`：原文.md + 来源.md（含 sha256、格式、页数/字数）。
 * 同一原件内容没变 → 跳过；变了 → 覆盖原文.md，来源.md 记新的哈希与时间。
 */
export function ingestFile(g, file, { section = '资料', name = '', note = '' } = {}) {
  if (!SECTIONS.includes(section)) throw new Error(`分区只能是：${SECTIONS.join('、')}`)
  if (!existsSync(file) || !statSync(file).isFile()) throw new Error(`文件不存在：${file}`)
  if (statSync(file).size > LIMITS.fileBytes) throw new Error('文件过大')
  const sha = createHash('sha256').update(readFileSync(file)).digest('hex')
  const title = safeName(name || basename(file, extname(file)))
  const dir = join(g.config.vault, '_参考库', section, title)
  const metaFile = join(dir, '来源.md')
  if (existsSync(metaFile)) {
    const { meta } = parseNote(readFileSync(metaFile, 'utf8'))
    if (meta.source_sha256 === sha && existsSync(join(dir, '原文.md'))) return { status: 'unchanged', dir, sha256: sha }
  }
  const { format, text } = extract(file)
  if (!text.trim()) throw new Error('没有提取到文字（可能是扫描件，需要先做文字识别）')
  mkdirSync(dir, { recursive: true })
  writeFileSync(join(dir, '原文.md'), `# ${title}\n\n> 由 galaxy ingest 从 ${basename(file)} 提取，原件未改动。\n\n${text}\n`)
  const pages = (text.match(/<!-- 第 \d+ 页 -->/g) || []).length
  const meta = { kind: 'source', title, format, source_file: basename(file), source_sha256: sha, ingested_at: new Date().toISOString(), chars: text.length, ...(pages ? { pages } : {}) }
  writeFileSync(metaFile, serializeNote(meta, `# ${title}\n\n- 原件：${basename(file)}（${format}${pages ? `，${pages} 页` : ''}，${text.length} 字）\n- 摄取：${meta.ingested_at.slice(0, 10)}\n- 使用条件：${note || '仅在本库内查阅，不外传'}\n- 提取文本：[[原文]]\n`))
  return { status: 'ingested', dir, sha256: sha, format, chars: text.length, pages }
}
