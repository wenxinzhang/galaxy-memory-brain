// 2026-12-06：硬规范超过 12 条时，选哪 12 条取决于 SQLite 行序；新建索引与旧索引选出的不同，
// 同一份知识库在本机和星舟上评测差了 0.05。修复：排序加 id 作次序。
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { openGalaxy } from '../lib/galaxy/index.js'

// 增量同步会把改过的笔记删掉重插，排到行尾：同样的内容，旧索引和新建索引的行序不同
test('硬规范超过上限时，选出的条目不随索引行序变化', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'galaxy-hard-'))
  const cfg = { vault: dir, loopDb: join(dir, 'x.db'), claudeProjects: join(dir, 'x') }
  const g = openGalaxy(cfg, { logger: null })
  try {
    for (let i = 0; i < 15; i++) {
      const id = `pri-${String(i).padStart(2, '0')}`
      const meta = { id, status: 'active', strength: 'must', origin: 'manual' }
      g.vault.create({ kind: 'principle', title: `规范${i}`, meta, body: `## 原则\n第${i}条` })
    }
    await g.store.sync(g.vault, null)
    const ask = async () => (await g.recall.recall('今天天气怎么样', { log: false })).hard.map((n) => n.id)
    const first = await ask()
    // 改前 3 条：增量同步把它们删了重插，排到行尾
    for (const n of g.vault.scan().filter((n) => /规范[012]$/.test(n.title))) {
      g.vault.updateMeta(n.path, { note: 'touched' })
    }
    await g.store.sync(g.vault, null)
    const second = await ask()
    assert.equal(first.length, 12)
    assert.deepEqual(second, first)
  } finally { g.close(); rmSync(dir, { recursive: true, force: true }) }
})

