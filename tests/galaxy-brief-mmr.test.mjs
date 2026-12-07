import assert from 'node:assert/strict'
import { test } from 'node:test'
import { createRecall } from '../lib/galaxy/brief.js'

test('简报开关用相关经验替补近重复，保留硬规范和不同场景的卡', async () => {
  const experience = (id, meta = {}) => ({
    id, title: id, kind: 'experience', status: 'active', confidence: 1,
    body: id, sections: {}, meta,
  })
  const notes = [
    experience('first'),
    experience('repeat'),
    experience('distinct'),
    experience('different-scene', { applies_scene: ['release'] }),
    { ...experience('rule', { origin: 'manual' }), kind: 'principle', strength: 'must' },
  ]
  const [first, repeat, distinct, differentScene, rule] = notes
  const vectors = new Map([
    [first.id, [1, 0]], [repeat.id, [1, 0]],
    [distinct.id, [0.8, 0.6]], [differentScene.id, [1, 0]],
  ])
  const candidates = notes.filter(note => vectors.has(note.id))
  const store = {
    ftsSearch: () => candidates.map(note => ({ id: note.id, score: 1 })),
    vectorSearch: () => [...vectors].map(([id, vector]) => ({ id, score: vector[0] })),
    vectors: () => vectors,
    neighbors: () => [],
    usageCounts: () => new Map(),
    allNotes: where => where.includes('entity') ? [] : where.includes('principle') ? [rule] : notes,
    getNote: id => notes.find(note => note.id === id),
  }
  const config = { briefChars: 2400, retrieval: { briefMmr: true } }
  const recall = createRecall({ store, config, llm: { embed: async () => [[1, 0]] } })
  const scene = { scene: 'release', k: 3, log: false }
  const disabled = await recall.brief('plugin', { ...scene, briefMmr: false })
  const enabled = await recall.brief('plugin', scene)
  const ids = result => result.hits.map(hit => hit.note.id)
  assert.deepEqual(ids(disabled), ['different-scene', 'first', 'repeat'])
  assert.deepEqual(ids(enabled), ['different-scene', 'first', 'distinct'])
  assert.deepEqual(enabled.hard.map(note => note.id), ['rule'])
  assert.deepEqual(enabled.meta.briefMmr.demoted, [
    { id: 'repeat', from: 3, to: 4, similarTo: 'first', similarity: 1 },
  ])
  assert.deepEqual(ids(await recall.recall('plugin', scene)), ids(disabled))
})
