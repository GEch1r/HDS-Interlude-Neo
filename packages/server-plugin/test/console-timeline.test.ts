import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { test } from 'node:test'
import { SQLiteDriver } from '@minatojs/driver-sqlite'
import { Context } from 'koishi'
import { registerTables } from '../src/database'
import { installTimelineRpc, type TimelineExportQuery, type TimelineExportResult, type TimelineListQuery, type TimelineListResult } from '../src/console/timeline'
import { normalizeDatabaseRow } from '../src/narrative-normalizers'

const storyTime = new Date('2026-12-01T12:05:00Z')
const earlier = new Date('2026-11-30T23:01:00Z')
const prose = '雨落下来。\n\n第二段。' + '留在书里。'.repeat(20)

function capture(host: unknown) {
  const listeners = new Map<string, { callback: (query?: unknown) => Promise<unknown>, authority: number }>()
  const ctx = { console: {
    addListener(event: string, callback: (query?: unknown) => Promise<unknown>, options: { authority: number }) {
      listeners.set(event, { callback, ...options })
    },
  } }
  installTimelineRpc(ctx as any, host as any)
  const admin = { auth: { authority: 3 } }
  return {
    listeners,
    list: (query?: TimelineListQuery) => listeners.get('hdsi/timeline/list')!.callback.call(admin, query) as Promise<TimelineListResult>,
    export: (query?: TimelineExportQuery) => listeners.get('hdsi/timeline/export')!.callback.call(admin, query) as Promise<TimelineExportResult>,
  }
}

test('timeline RPCs require an administrator before reading any data', async () => {
  const { listeners } = capture({
    dbGet: () => assert.fail('unauthorized database read'),
    getCanonicalStory: () => assert.fail('unauthorized story lookup'),
  })
  assert.deepEqual([...listeners.keys()], ['hdsi/timeline/list', 'hdsi/timeline/export'])
  for (const { authority, callback } of listeners.values()) {
    assert.equal(authority, 3)
    for (const client of [undefined, {}, { auth: {} }, { auth: { authority: 2 } }]) {
      await assert.rejects(callback.call(client), /管理员权限/)
    }
  }
})

test('empty database yields an empty list and no export', async () => {
  const rpc = capture({ dbGet: async () => [], getCanonicalStory: async () => undefined })
  assert.deepEqual(await rpc.list(), {
    rows: [], stories: [], participants: [], availableKinds: [], availableActors: [], storySummary: null,
    total: 0, hasMore: false, nextOffset: null,
  })
  assert.deepEqual(await rpc.export(), { ok: false, filename: '', markdown: '', count: 0, total: 0 })
})

test('SQLite timeline switches stories, sorts by story time, pages, filters and exports full prose', async () => {
  const app = new Context()
  app.plugin(SQLiteDriver, { path: ':memory:' })
  let finish!: () => void, fail!: (error: unknown) => void
  const finished = new Promise<void>((resolve, reject) => { finish = resolve; fail = reject })
  app.inject(['database'], async ctx => {
    try {
      registerTables(ctx)
      const database = ctx.database
      const active = await database.create('interlude_story', {
        id: 'character:active', status: 'active', setting: { character: { name: '小雨' }, timezone: 'Asia/Tokyo' } as any,
        cursorAt: storyTime, updatedAt: earlier,
      })
      await database.create('interlude_story', {
        id: 'old/story', status: 'archived', setting: { character: { name: '旧*篇' }, timezone: 'UTC' } as any,
        cursorAt: storyTime, updatedAt: storyTime,
      })
      await database.create('interlude_story', { id: 'empty', status: 'paused', updatedAt: earlier })
      await database.create('interlude_participant', { id: 'p', storyId: active.id, userId: '42', displayName: '小林' })
      await database.create('interlude_participant', { id: 'other', storyId: 'old/story', userId: '77', displayName: '旧友' })
      await database.upsert('interlude_script_entry', [
        { id: 10, storyId: active.id, kind: 'script', actor: 'character', participantId: '', content: prose,
          occurredAt: storyTime, createdAt: storyTime, embedding: [1, 2],
          metadata: { phase: 'advance', deliveryActions: [{ platform: 'hdsi', vector: [1, 2] }],
            nested: { observationId: 5, samples: Array(300).fill(1) } } },
        { id: 20, storyId: active.id, kind: 'user-message', actor: 'user', participantId: 'p', content: 'A RaInY day',
          occurredAt: storyTime, createdAt: storyTime },
        { id: 30, storyId: active.id, kind: 'prologue', actor: 'system', participantId: '', content: '序章',
          occurredAt: earlier, createdAt: storyTime },
        { id: 40, storyId: 'old/story', kind: 'admin-note', actor: 'admin', participantId: 'other', content: '私有记录',
          occurredAt: earlier, createdAt: storyTime },
      ])
      let canonical: typeof active | undefined = active
      const rpc = capture({
        getCanonicalStory: async () => canonical,
        dbGet: async (table: any, query: any, options: any) =>
          (await database.get(table, query, options)).map(row => normalizeDatabaseRow(table, row)),
      })
      const first = await rpc.list({ limit: 2 })
      assert.deepEqual(first.rows.map(row => row.id), [20, 10])
      assert.equal(first.rows[0].participantName, '小林')
      assert.deepEqual(first.rows[1], {
        id: 10, kind: 'script', actor: 'character', participantId: '', participantName: undefined, content: prose,
        occurredAt: storyTime.toISOString(), occurredLocal: '2026-12-01 21:05:00 GMT+9', createdAt: storyTime.toISOString(),
        hasEmbedding: true, metadata: { phase: 'advance', deliveryActions: [{ platform: 'hdsi' }], nested: { observationId: 5 } },
      })
      assert.equal(first.rows[0].hasEmbedding, false)
      assert.equal(first.total, 3)
      assert.equal(first.hasMore, true)
      assert.equal(first.nextOffset, 2)
      assert.deepEqual(first.storySummary, {
        storyId: active.id, characterName: '小雨', status: 'active', timezone: 'Asia/Tokyo',
        cursorLocal: '2026-12-01 21:05:00 GMT+9', totalEntries: 3,
      })
      assert.deepEqual(first.stories.map(story => story.status), ['archived', 'active', 'paused'])
      assert.deepEqual(first.participants, [{ id: 'p', userId: '42', displayName: '小林' }])
      assert.deepEqual(first.availableKinds, ['prologue', 'script', 'user-message'])
      assert.deepEqual(first.availableActors, ['character', 'system', 'user'])
      const last = await rpc.list({ offset: first.nextOffset! })
      assert.deepEqual(last.rows.map(row => row.id), [30])
      assert.equal(last.hasMore, false)
      assert.equal(last.nextOffset, null)
      const ids = async (query: TimelineListQuery) => (await rpc.list(query)).rows.map(row => row.id)
      assert.deepEqual(await ids({ order: 'asc' }), [30, 10, 20])
      assert.deepEqual(await ids({ kind: 'script', participantId: '' }), [10])
      assert.deepEqual(await ids({ actor: 'system' }), [30])
      assert.deepEqual(await ids({ participantId: '' }), [10, 30])
      assert.deepEqual(await ids({ participantId: 'p', keyword: '  RAINY ' }), [20])
      assert.deepEqual(await ids({ keyword: 'USER-MESSAGE' }), [20])
      assert.deepEqual(await ids({ keyword: 'CHARACTER' }), [10])
      assert.deepEqual(await ids({ keyword: '#30' }), [30])
      assert.deepEqual(await ids({ keyword: '.*' }), [])
      const filtered = await rpc.list({ kind: 'script', actor: 'user' })
      assert.equal(filtered.total, 0)
      assert.equal(filtered.storySummary?.totalEntries, 3)
      assert.deepEqual(filtered.availableKinds, first.availableKinds)
      assert.deepEqual(await ids({ storyId: 'old/story' }), [40])
      assert.equal((await rpc.list({ storyId: 'old/story' })).participants[0].displayName, '旧友')
      assert.equal((await rpc.list({ storyId: 'empty' })).storySummary?.totalEntries, 0)
      assert.equal((await rpc.list({ storyId: 'missing' })).storySummary, null)

      const doc = await rpc.export()
      assert.equal(doc.ok, true)
      assert.equal(doc.filename, 'hdsi-timeline-character_active.md')
      assert.equal(doc.count, 3)
      assert.match(doc.markdown, /^# 小雨 · 剧本时间线 \(Asia\/Tokyo\)/)
      assert.deepEqual([...doc.markdown.matchAll(/^## #(\d+)/gm)].map(match => match[1]), ['30', '10', '20'])
      assert.ok(doc.markdown.includes(prose))
      assert.match(doc.markdown, /user-message \/ user \/ 小林/)
      assert.equal((await rpc.export({ participantId: '', kind: 'script', keyword: '第二段' })).count, 1)
      const archived = await rpc.export({ storyId: 'old/story', actor: 'admin' })
      assert.equal(archived.filename, 'hdsi-timeline-old_story.md')
      assert.ok(archived.markdown.startsWith('# 旧\\*篇'))
      canonical = undefined
      assert.equal((await rpc.list()).storySummary?.storyId, 'old/story')

      await database.upsert('interlude_script_entry', Array.from({ length: 505 }, (_, i) => ({
        id: 100 + i, storyId: active.id, kind: 'world-event', actor: 'system', occurredAt: storyTime, createdAt: storyTime,
      })))
      const capped = await rpc.list({ storyId: active.id, limit: 999 })
      assert.equal(capped.rows.length, 200)
      assert.equal(capped.total, 508)
      assert.equal(capped.nextOffset, 200)
      assert.equal((await rpc.list({ storyId: active.id })).rows.length, 50)
      assert.deepEqual(await ids({ storyId: active.id, offset: 504, limit: 50 }), [100, 20, 10, 30])
      finish()
    } catch (error) { fail(error) }
  })
  try {
    await app.start()
    await finished
  } finally {
    await app.stop()
  }
})

test('workbench registers the timeline route and excludes it from the overview gate', () => {
  const app = readFileSync(new URL('../client/src/HdsiApp.vue', import.meta.url), 'utf8')
  assert.match(app, /id: 'timeline', path: '\/hdsi\/timeline', label: '剧本时间线'/)
  assert.match(app, /needsOverview = computed\(\(\) => !\[[^\]]*'timeline'\]/)
})
