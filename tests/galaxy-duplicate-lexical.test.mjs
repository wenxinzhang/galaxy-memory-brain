import assert from 'node:assert/strict'
import { test } from 'node:test'
import { lexicalDuplicate } from '../lib/galaxy/duplicate.js'
import { tokenize } from '../lib/galaxy/store.js'

const cand = (title, text, kind = 'experience') => ({ id: title, path: `经验/${title}.md`, sim: 0, content: { kind, title, text } })

test('词法预筛：正文几乎逐字相同才直接判重；同标题不同做法、不同类型、拿不准的交给模型', () => {
  const d = { kind: 'experience', title: 'Windows查妙控电量先找本地脚本', text: '遇到 Windows 下 Apple 外设电量读不到时先找本地专用脚本再下结论' }
  assert.equal(lexicalDuplicate(d, [cand('Windows查妙控电量先找本地脚本 a1b2c3', '同标题但做法完全不同：直接装 Magic Utilities 驱动')], tokenize), null, '同标题不同做法要分开')
  assert.equal(lexicalDuplicate(d, [cand('另一个标题', d.text + '。')], tokenize)?.why, 'jaccard')
  assert.equal(lexicalDuplicate(d, [cand('Windows查妙控电量先找本地脚本', d.text, 'principle')], tokenize), null, '类型不同不算')
  assert.equal(lexicalDuplicate(d, [cand('部署前先比对 md5', '覆盖共享环境前逐文件比对')], tokenize), null)
})
