<script setup lang="ts">
import { computed, onMounted, onUnmounted, ref, shallowRef, watch } from 'vue'
import type { TimelineEntryView, TimelineListResult } from '../../../src/console/timeline'
import { store } from '../store'

defineOptions({ name: 'TimelinePage' })

const KIND_LABELS = new Map(Object.entries({
  prologue: '序章', script: '剧本正文', 'user-message': '用户消息', 'character-message': '角色消息',
  'group-message': '群聊消息', 'character-group-message': '角色群聊消息',
  'friend-feed': '好友动态', 'character-platform-action': '角色平台动作', 'world-event': '世界事件',
  'web-observation': '网络观察', 'admin-note': '管理备注', 'participant-joined': '参与者加入',
  'legacy-branch-merged': '旧分支合并', 'timeline-rebase': '时间线调整',
  'follow-up-promise': '后续约定', 'future-intent': '未来意图', 'intent-cancelled': '意图取消',
  'outgoing-delivery-failed': '投递失败', 'stream-finalization-failed': '流式输出收尾失败',
  'message-perceived': '消息感知', 'message-reaction': '消息回应', 'browser-intent': '浏览器意图',
}))
const ACTOR_LABELS = new Map([['character', '角色'], ['user', '用户'], ['system', '系统'], ['admin', '管理员']])
const STATUS_LABELS = new Map([['active', '运行中'], ['paused', '已暂停'], ['archived', '已归档']])

const result = shallowRef<TimelineListResult>()
const rows = shallowRef<TimelineEntryView[]>([])
const summary = computed(() => result.value?.storySummary)
const storyId = ref<string>()
const kind = ref('all')
const actor = ref('all')
const participantId = ref<string>()
const order = ref<'asc' | 'desc'>('desc')
const limit = ref(50)
const search = ref('')
const keyword = ref('')
const offset = ref(0)
const endOffset = ref(0)
const loading = ref(false)
const autoRefresh = ref(false)
const exporting = ref(false)
const error = ref('')
const feedback = ref('')
const openMetadata = ref(new Set<number>())
let listRequest = 0
let viewRevision = 0
let disposed = false
let poll: ReturnType<typeof setInterval>

const page = computed(() => Math.floor(offset.value / limit.value) + 1)
const lastPage = computed(() => Math.max(1, Math.ceil((result.value?.total ?? 0) / limit.value)))
const searchPattern = computed(() => keyword.value
  ? new RegExp('(' + keyword.value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&') + ')', 'gi')
  : undefined)

function query() {
  return { storyId: storyId.value, kind: kind.value, actor: actor.value, participantId: participantId.value, keyword: keyword.value }
}

async function load(target: number, append = false) {
  const request = ++listRequest
  const current = () => !disposed && request === listRequest
  loading.value = true
  error.value = ''
  try {
    const fresh = await store.timelineList({ ...query(), order: order.value, offset: target, limit: limit.value })
    if (!current()) return
    if (!fresh) throw new Error('Console 连接尚未就绪，请重试。')
    if (target && target >= fresh.total) {
      void load(Math.max(0, Math.ceil(fresh.total / limit.value) - 1) * limit.value)
      return
    }
    if (append && fresh.storySummary?.storyId === summary.value?.storyId) {
      const existing = new Set(rows.value.map(row => row.id))
      rows.value = [...rows.value, ...fresh.rows.filter(row => !existing.has(row.id))]
    } else {
      rows.value = fresh.rows
      offset.value = target
      openMetadata.value = new Set([...openMetadata.value].filter(id => fresh.rows.some(row => row.id === id)))
    }
    result.value = fresh
    endOffset.value = fresh.nextOffset ?? Math.min(target + limit.value, fresh.total)
  } catch (caught) {
    if (current()) error.value = caught instanceof Error ? caught.message : String(caught)
  } finally {
    if (current()) loading.value = false
  }
}

function changeStory(event: Event) {
  kind.value = 'all'
  actor.value = 'all'
  participantId.value = undefined
  storyId.value = (event.target as HTMLSelectElement).value
}

function applySearch() { keyword.value = search.value.trim() }
function clearSearch() { search.value = ''; applySearch() }
function updateSearch(event: Event) { search.value = (event.target as HTMLInputElement).value }

function toggleMetadata(id: number) {
  if (openMetadata.value.has(id)) openMetadata.value.delete(id)
  else openMetadata.value.add(id)
}

async function copyEntry(content: string) {
  try {
    await navigator.clipboard.writeText(content)
    if (!disposed) feedback.value = '已复制原文。'
  } catch {
    if (!disposed) feedback.value = '无法访问剪贴板。'
  }
}

async function exportMarkdown(download: boolean) {
  if (exporting.value || loading.value || !summary.value) return
  exporting.value = true
  feedback.value = ''
  const revision = viewRevision
  try {
    const exported = await store.timelineExport({ ...query(), storyId: summary.value.storyId })
    if (disposed || revision !== viewRevision) return
    if (!exported?.ok) throw new Error('无法导出剧本。')
    if (download) {
      const url = URL.createObjectURL(new Blob([exported.markdown], { type: 'text/markdown;charset=utf-8' }))
      const link = document.createElement('a')
      link.href = url
      link.download = exported.filename
      link.click()
      setTimeout(() => URL.revokeObjectURL(url), 1000)
    } else {
      await navigator.clipboard.writeText(exported.markdown)
    }
    if (disposed || revision !== viewRevision) return
    const count = exported.count < exported.total ? exported.count + ' / ' + exported.total : exported.count
    feedback.value = (download ? '已导出 ' : '已复制 ') + count + ' 条记录。'
  } catch (caught) {
    if (!disposed && revision === viewRevision) feedback.value = caught instanceof Error ? caught.message : String(caught)
  } finally {
    if (!disposed) exporting.value = false
  }
}

watch([storyId, kind, actor, participantId, keyword, order, limit], () => {
  viewRevision++
  rows.value = []
  offset.value = 0
  endOffset.value = 0
  openMetadata.value = new Set()
  feedback.value = ''
  void load(0)
})

onMounted(() => {
  void load(0)
  poll = setInterval(() => {
    if (autoRefresh.value && !loading.value && order.value === 'desc' && offset.value === 0 && endOffset.value <= limit.value) void load(0)
  }, 5000)
})
onUnmounted(() => {
  disposed = true
  listRequest++
  clearInterval(poll)
})
</script>

<template>
  <section class="timeline">
    <header class="page-head">
      <div>
        <h2>剧本时间线</h2>
        <div v-if="summary" class="story">
          <select v-if="(result?.stories.length ?? 0) > 1" aria-label="故事" :value="summary.storyId" @change="changeStory">
            <option v-for="item in result?.stories" :key="item.id" :value="item.id">
              {{ item.characterName }} · {{ STATUS_LABELS.get(item.status) ?? item.status }} · {{ item.id }}
            </option>
          </select>
          <strong v-else>{{ summary.characterName }}</strong>
          <span>{{ STATUS_LABELS.get(summary.status) ?? summary.status }} · {{ summary.timezone }}</span>
          <span>故事时钟 {{ summary.cursorLocal }} · 共 {{ summary.totalEntries }} 条</span>
        </div>
      </div>
      <div class="tools">
        <label class="live" title="在最新优先的第一页自动刷新"><input v-model="autoRefresh" type="checkbox"> 自动刷新 (5s)</label>
        <button type="button" :disabled="loading" @click="load(offset)">刷新</button>
        <button type="button" :disabled="loading || exporting || !summary" @click="exportMarkdown(false)">复制剧本 Markdown</button>
        <button type="button" :disabled="loading || exporting || !summary" @click="exportMarkdown(true)">下载 Markdown</button>
      </div>
    </header>

    <div v-if="summary" class="filters">
      <form class="search" @submit.prevent="applySearch">
        <input :value="search" type="search" aria-label="关键词" placeholder="搜索正文、类型、作者或 #ID" @input="updateSearch" @search="applySearch">
        <button type="submit">搜索</button>
        <button v-if="search || keyword" type="button" @click="clearSearch">清除</button>
      </form>
      <select v-model="kind" aria-label="条目类型">
        <option value="all">全部类型</option>
        <option v-for="item in result?.availableKinds" :key="item" :value="item">{{ KIND_LABELS.get(item) ?? item }}</option>
      </select>
      <select v-model="actor" aria-label="作者">
        <option value="all">全部作者</option>
        <option v-for="item in result?.availableActors" :key="item" :value="item">{{ ACTOR_LABELS.get(item) ?? item }}</option>
      </select>
      <select v-model="participantId" aria-label="参与者">
        <option :value="undefined">全部参与者</option>
        <option value="">全局 / 幕后</option>
        <option v-for="item in result?.participants" :key="item.id" :value="item.id">{{ item.displayName || item.userId || item.id }}</option>
      </select>
      <label class="sort">排序
        <select v-model="order" aria-label="排序">
          <option value="desc">最新优先 · 调试</option>
          <option value="asc">从序章读起 · 正序</option>
        </select>
      </label>
    </div>

    <p v-if="error" class="error" role="alert">{{ error }}</p>
    <p v-if="feedback" role="status">{{ feedback }}</p>
    <p v-if="loading && !rows.length" class="muted" role="status">正在读取剧本…</p>
    <p v-else-if="!rows.length && !error" class="muted">{{ summary ? '没有符合条件的剧本条目。' : '暂无故事。' }}</p>

    <div v-if="rows.length" class="stream" :aria-busy="loading">
      <article v-for="row in rows" :key="row.id" class="entry" :data-kind="row.kind">
        <header class="entry-head">
          <strong class="entry-id">#{{ row.id }}</strong>
          <time :datetime="row.occurredAt" :title="row.occurredAt">{{ row.occurredLocal }}</time>
          <span class="kind">{{ KIND_LABELS.get(row.kind) ?? row.kind }}</span>
          <span>{{ ACTOR_LABELS.get(row.actor) ?? row.actor }}</span>
          <span v-if="row.participantId" :title="row.participantId">{{ row.participantName || row.participantId }}</span>
          <span v-if="row.hasEmbedding" class="embedding">● 已向量化</span>
          <div class="entry-tools">
            <button type="button" @click="copyEntry(row.content)">复制原文</button>
            <button type="button" :aria-expanded="openMetadata.has(row.id)" @click="toggleMetadata(row.id)">{{ openMetadata.has(row.id) ? '收起元数据' : '查看元数据' }}</button>
          </div>
        </header>
        <div class="content"><template v-for="(part, index) in searchPattern ? row.content.split(searchPattern) : [row.content]" :key="index"><mark v-if="index % 2">{{ part }}</mark><template v-else>{{ part }}</template></template></div>
        <div v-if="openMetadata.has(row.id)" class="metadata">
          <div v-if="Array.isArray(row.metadata.deliveryActions) || row.metadata.observationId" class="metadata-tags">
            <span v-if="Array.isArray(row.metadata.deliveryActions)">投递动作 {{ row.metadata.deliveryActions.length }}</span>
            <span v-if="row.metadata.observationId">观察编号 {{ row.metadata.observationId }}</span>
          </div>
          <pre>{{ JSON.stringify(row.metadata, null, 2) }}</pre>
        </div>
      </article>
    </div>

    <footer v-if="summary" class="pagination">
      <span aria-live="polite">第 {{ page }} / {{ lastPage }} 页 · 共 {{ result?.total ?? 0 }} 条匹配<template v-if="rows.length"> · 第 {{ offset + 1 }}–{{ endOffset }} 条</template></span>
      <label>每页
        <select v-model.number="limit" aria-label="每页条数">
          <option v-for="size in [50, 100, 200]" :key="size" :value="size">{{ size }} 条</option>
        </select>
      </label>
      <button type="button" :disabled="loading || offset === 0" @click="load(Math.max(0, offset - limit))">上一页</button>
      <button type="button" :disabled="loading || offset + limit >= (result?.total ?? 0)" @click="load(offset + limit)">下一页</button>
      <button type="button" :disabled="loading || result?.nextOffset == null" @click="load(endOffset, true)">加载更多</button>
    </footer>
  </section>
</template>

<style scoped>
.timeline { --line: var(--bg3, rgba(128, 128, 128, .26)); --panel: var(--bg1, rgba(128, 128, 128, .06)); }
.page-head, .tools, .story, .filters, .search, .sort, .entry-head, .entry-tools, .metadata-tags, .pagination {
  display: flex; align-items: center; flex-wrap: wrap; gap: 8px;
}
.page-head { justify-content: space-between; align-items: flex-end; gap: 14px; margin-bottom: 16px; }
h2 { margin: 0 0 5px; font-size: 19px; font-weight: 700; }
h2::before { content: ""; display: inline-block; width: 10px; height: 10px; margin: 0 10px 2px 2px; background: var(--fg3, #3b82f6); transform: rotate(45deg); }
.story, .live, .pagination, .filters { font-size: 13px; }
.filters { border-block: 1px solid var(--line); padding: 10px 0; margin-bottom: 14px; }
.search input { width: min(240px, 100%); }
input:not([type=checkbox]), select, button { border: 1px solid var(--line); border-radius: 3px; background: var(--panel); color: inherit; font: inherit; padding: 4px 8px; max-width: 100%; }
button, select, .live { cursor: pointer; }
button:disabled { opacity: .5; cursor: default; }
button:enabled:hover { border-color: currentColor; }
.stream { display: grid; gap: 10px; }
.entry { --accent: #64748b; min-width: 0; border: 1px solid var(--line); border-inline-start: 3px solid var(--accent); background: var(--panel); }
.entry[data-kind=script], .entry[data-kind=prologue] { --accent: #a16ad4; }
.entry[data-kind=user-message], .entry[data-kind=group-message] { --accent: #328bc9; }
.entry[data-kind=character-message], .entry[data-kind=character-group-message] { --accent: #2d9b7d; }
.entry[data-kind=friend-feed], .entry[data-kind=character-platform-action] { --accent: #c98138; }
.entry[data-kind=world-event], .entry[data-kind=web-observation] { --accent: #b45b81; }
.entry[data-kind=admin-note] { --accent: #cf5f59; }
.entry-head { padding: 8px 12px; border-bottom: 1px solid var(--line); font-size: 12px; }
.entry-id, time { font-variant-numeric: tabular-nums; }
.kind, .metadata-tags span { border-radius: 3px; padding: 1px 6px; background: color-mix(in srgb, var(--accent) 19%, transparent); }
.embedding { opacity: .75; }
.entry-tools { margin-inline-start: auto; }
.content { white-space: pre-wrap; overflow-wrap: anywhere; padding: 12px 16px; line-height: 1.7; }
.entry[data-kind=script] .content, .entry[data-kind=prologue] .content { font-family: "Noto Serif CJK SC", "Songti SC", SimSun, serif; font-size: 16px; padding: 16px 20px; }
mark { background: #f8cf67; color: #221a09; border-radius: 2px; }
.metadata { padding: 10px 16px; border-top: 1px solid var(--line); }
.metadata pre { margin: 4px 0 0; overflow: auto; max-height: 24rem; font-size: 12px; }
.pagination { margin-top: 14px; }
.pagination > span { margin-inline-end: auto; }
.muted { opacity: .7; }
.error { color: #e66e6e; }
</style>
