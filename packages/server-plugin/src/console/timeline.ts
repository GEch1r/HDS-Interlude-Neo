import type { Client } from '@koishijs/console'
import type { Context } from 'koishi'
import type { InterludeService } from '../service'
import { formatStoryDisplayTime } from '../time'
import type { InterludeParticipant, InterludeStory, ScriptEntry } from '../types'

type TimelineHost = {
  getCanonicalStory(): Promise<InterludeStory | undefined>
  dbGet(table: string, query: unknown, options?: unknown): Promise<any[]>
}

export interface TimelineExportQuery {
  storyId?: string
  kind?: string
  actor?: string
  participantId?: string
  keyword?: string
}

export interface TimelineListQuery extends TimelineExportQuery {
  order?: 'asc' | 'desc'
  offset?: number
  limit?: number
}

export interface TimelineEntryView {
  id: number
  kind: string
  actor: string
  participantId: string
  participantName?: string
  content: string
  occurredAt: string
  occurredLocal: string
  createdAt: string
  hasEmbedding: boolean
  metadata: Record<string, unknown>
}

interface TimelineStory {
  id: string
  characterName: string
  status: string
  timezone: string
}

export interface TimelineListResult {
  rows: TimelineEntryView[]
  stories: TimelineStory[]
  participants: Array<Pick<InterludeParticipant, 'id' | 'userId' | 'displayName'>>
  availableKinds: string[]
  availableActors: string[]
  storySummary: (Omit<TimelineStory, 'id'> & { storyId: string, cursorLocal: string, totalEntries: number }) | null
  total: number
  hasMore: boolean
  nextOffset: number | null
}

export interface TimelineExportResult {
  ok: boolean
  filename: string
  markdown: string
  count: number
  total: number
}

declare module '@koishijs/console' {
  interface Events {
    'hdsi/timeline/list'(payload?: TimelineListQuery): Promise<TimelineListResult>
    'hdsi/timeline/export'(payload?: TimelineExportQuery): Promise<TimelineExportResult>
  }
}

const SCAN_BATCH = 500
const EXPORT_LIMIT = 2_000

function describeStory(story: InterludeStory): TimelineStory {
  return {
    id: story.id,
    characterName: story.setting?.character?.name || story.id,
    status: story.status,
    timezone: story.setting?.timezone || 'UTC',
  }
}

function sanitizeMetadata(value: unknown, depth = 0): unknown {
  if (depth > 20 || ArrayBuffer.isView(value) || value instanceof ArrayBuffer) return undefined
  if (Array.isArray(value)) {
    if (value.length > 256) return undefined
    return value.map(item => sanitizeMetadata(item, depth + 1))
  }
  if (!value || typeof value !== 'object' || value instanceof Date) return value
  return Object.fromEntries(Object.entries(value).flatMap(([key, item]) => {
    if (/^(embedding|vector|bytes|buffer)$/i.test(key) && Array.isArray(item)) return []
    if (key === 'data' && (value as { type?: unknown }).type === 'Buffer') return []
    const clean = sanitizeMetadata(item, depth + 1)
    return clean === undefined ? [] : [[key, clean]]
  }))
}

type EntryKey = Pick<ScriptEntry, 'id' | 'occurredAt'>
type EntryIndex = EntryKey & Pick<ScriptEntry, 'kind' | 'actor' | 'participantId' | 'content'>

async function scanStory(host: TimelineHost, storyId: string, query: TimelineExportQuery) {
  const keyword = typeof query.keyword === 'string' ? query.keyword.trim().toLowerCase() : ''
  const fields = ['id', 'occurredAt', 'kind', 'actor', 'participantId', ...(keyword ? ['content'] : [])]
  const kinds = new Set<string>()
  const actors = new Set<string>()
  const matches: EntryKey[] = []
  let totalEntries = 0
  let lastId = -1

  // Bound the scan at the newest ID seen when this request starts. Read the
  // entry bodies (including debug metadata and embeddings) only for the page.
  const [newest] = await host.dbGet('interlude_script_entry', { storyId }, {
    fields: ['id'], sort: { id: 'desc' }, limit: 1,
  }) as EntryKey[]
  while (newest && lastId < newest.id) {
    const batch = await host.dbGet('interlude_script_entry', {
      storyId, id: { $gt: lastId, $lte: newest.id },
    }, { fields, sort: { id: 'asc' }, limit: SCAN_BATCH }) as EntryIndex[]
    if (!batch.length) break
    lastId = batch[batch.length - 1].id
    totalEntries += batch.length

    for (const entry of batch) {
      kinds.add(entry.kind)
      actors.add(entry.actor)
      if (query.kind && query.kind !== 'all' && entry.kind !== query.kind) continue
      if (query.actor && query.actor !== 'all' && entry.actor !== query.actor) continue
      if (typeof query.participantId === 'string' && (entry.participantId ?? '') !== query.participantId) continue
      if (keyword && ![entry.content, entry.kind, entry.actor, '#' + entry.id, String(entry.id)]
        .some(field => field?.toLowerCase().includes(keyword))) continue
      matches.push({ id: entry.id, occurredAt: entry.occurredAt })
    }
  }
  matches.sort((a, b) => (a.occurredAt?.getTime() ?? 0) - (b.occurredAt?.getTime() ?? 0) || a.id - b.id)
  return { matches, totalEntries, availableKinds: [...kinds].sort(), availableActors: [...actors].sort() }
}

async function readEntries(host: TimelineHost, storyId: string, keys: EntryKey[], fields?: string[]) {
  const ordered: ScriptEntry[] = []
  // Keep the IN query bounded on drivers with a parameter limit.
  for (let offset = 0; offset < keys.length; offset += SCAN_BATCH) {
    const ids = keys.slice(offset, offset + SCAN_BATCH).map(entry => entry.id)
    const rows = await host.dbGet('interlude_script_entry', { storyId, id: { $in: ids } },
      fields ? { fields } : undefined) as ScriptEntry[]
    const byId = new Map(rows.map(row => [row.id, row]))
    for (const id of ids) {
      const row = byId.get(id)
      if (row) ordered.push(row)
    }
  }
  return ordered
}

function participantsFor(host: TimelineHost, storyId: string): Promise<TimelineListResult['participants']> {
  return host.dbGet('interlude_participant', { storyId }, { fields: ['id', 'userId', 'displayName'], sort: { displayName: 'asc', id: 'asc' } })
    .then(rows => rows.map(({ id, userId, displayName }) => ({ id, userId, displayName })))
}

async function selectStory(host: TimelineHost, storyId?: string) {
  // The canonical resolver can archive redundant active stories. Read their
  // statuses after it has finished so the selector reflects that change.
  const canonical = storyId ? undefined : await host.getCanonicalStory()
  const stories = await host.dbGet('interlude_story', {}, {
    fields: ['id', 'status', 'setting', 'cursorAt'], sort: { updatedAt: 'desc', id: 'asc' },
  }) as InterludeStory[]
  const story = storyId ? stories.find(item => item.id === storyId) : canonical ?? stories[0]
  return { story, stories: stories.map(describeStory) }
}

function boundedInteger(value: unknown, fallback: number, min: number, max: number) {
  return typeof value === 'number' && Number.isFinite(value) ? Math.max(min, Math.min(max, Math.floor(value))) : fallback
}

async function listTimeline(host: TimelineHost, query: TimelineListQuery): Promise<TimelineListResult> {
  const { story, stories } = await selectStory(host, query.storyId)
  if (!story) {
    return { rows: [], stories, participants: [], availableKinds: [], availableActors: [], storySummary: null, total: 0, hasMore: false, nextOffset: null }
  }
  const offset = boundedInteger(query.offset, 0, 0, Number.MAX_SAFE_INTEGER)
  const limit = boundedInteger(query.limit, 50, 1, 200)
  const [index, participants] = await Promise.all([scanStory(host, story.id, query), participantsFor(host, story.id)])
  const { matches, totalEntries, availableKinds, availableActors } = index
  if (query.order !== 'asc') matches.reverse()
  const keys = matches.slice(offset, offset + limit)
  const entries = await readEntries(host, story.id, keys)
  const names = new Map(participants.map(item => [item.id, item.displayName || item.userId]))
  const { id: storyId, characterName, status, timezone } = describeStory(story)
  const rows = entries.map((entry): TimelineEntryView => ({
    id: entry.id,
    kind: entry.kind,
    actor: entry.actor,
    participantId: entry.participantId ?? '',
    participantName: names.get(entry.participantId),
    content: entry.content ?? '',
    occurredAt: entry.occurredAt?.toISOString() ?? '',
    occurredLocal: formatStoryDisplayTime(entry.occurredAt, timezone),
    createdAt: entry.createdAt?.toISOString() ?? '',
    hasEmbedding: Array.isArray(entry.embedding) && entry.embedding.length > 0,
    metadata: (sanitizeMetadata(entry.metadata) as Record<string, unknown> | undefined) ?? {},
  }))
  const hasMore = offset + keys.length < matches.length
  return {
    rows, stories, participants, availableKinds, availableActors, total: matches.length, hasMore,
    nextOffset: hasMore ? offset + keys.length : null,
    storySummary: { storyId, characterName, status, timezone, cursorLocal: formatStoryDisplayTime(story.cursorAt, timezone), totalEntries },
  }
}

function markdownLabel(value: string) {
  return value.replace(/[\r\n]+/g, ' ').replace(/[\\&<>\x60*_{}[\]()#!~|]/g, '\\$&')
}

async function exportTimeline(host: TimelineHost, query: TimelineExportQuery): Promise<TimelineExportResult> {
  const { story } = await selectStory(host, query.storyId)
  if (!story) return { ok: false, filename: '', markdown: '', count: 0, total: 0 }
  const { characterName, timezone } = describeStory(story)
  const [{ matches }, participants] = await Promise.all([scanStory(host, story.id, query), participantsFor(host, story.id)])
  const rows = await readEntries(host, story.id, matches.slice(0, EXPORT_LIMIT),
    ['id', 'occurredAt', 'kind', 'actor', 'participantId', 'content'])
  const names = new Map(participants.map(item => [item.id, item.displayName || item.userId]))
  const blocks = [
    '# ' + markdownLabel(characterName) + ' · 剧本时间线 (' + markdownLabel(timezone) + ')',
    '共导出 ' + rows.length + ' / ' + matches.length + ' 条记录，按故事时间排序。',
  ]
  for (const row of rows) {
    const labels = [row.kind, row.actor, names.get(row.participantId) ?? row.participantId].filter(Boolean).map(markdownLabel)
    blocks.push('## #' + row.id + ' · ' + formatStoryDisplayTime(row.occurredAt, timezone) + ' · ' + labels.join(' / '), row.content ?? '')
  }
  const filename = 'hdsi-timeline-' + story.id.replace(/[<>:"/\\|?*\x00-\x1f]/g, '_').slice(0, 120) + '.md'
  return { ok: true, filename, markdown: blocks.join('\n\n') + '\n', count: rows.length, total: matches.length }
}

function requireAdmin(client: Client) {
  const auth = (client as Client & { auth?: { authority?: number } })?.auth
  if (!(Number(auth?.authority) >= 3)) throw new Error('需要 Koishi 管理员权限')
}

export function installTimelineRpc(ctx: Context, service: InterludeService) {
  const host = service as unknown as TimelineHost
  ctx.console.addListener('hdsi/timeline/list', async function (this: Client, query) {
    requireAdmin(this)
    return listTimeline(host, query ?? {})
  }, { authority: 3 })
  ctx.console.addListener('hdsi/timeline/export', async function (this: Client, query) {
    requireAdmin(this)
    return exportTimeline(host, query ?? {})
  }, { authority: 3 })
}
