/**
 * 原生空间动态（Moments / 说说空间）数据模型与意图解析。
 *
 * 用户与主角共用一个自有空间流：
 * - 用户在客户端点击星星进入空间，可发布带图说说、给主角点赞或评论；
 * - 主角可通过主叙事排程 `moments-action`（或兼容别名 `qzone-action`）意图
 *   自主发表说说、给用户的说说点赞或评论；
 * - 双方动作均按 HDSI 的 SOCIAL SURFACE 证据规则写入剧本（`[好友动态]` / `[空间动态]`），
 *   不强行伪造“手机立刻弹窗看见”，而是在后续推进或对话中自然感知。
 */
import type {
  NativeAttachment,
  NativeMomentComment,
  NativeMomentLike,
  NativeMomentPost,
  NativeMomentVisibility,
} from '@hdsi/protocol'

export interface MomentPostRow {
  id?: number
  postId: string
  storyId: string
  authorRole: 'user' | 'character'
  authorId: string
  authorName: string
  authorAvatar: string
  content: string
  images: NativeAttachment[]
  visibility: NativeMomentVisibility
  likes: NativeMomentLike[]
  comments: NativeMomentComment[]
  createdAt: Date
  updatedAt: Date
}

export interface MomentsConfig {
  enabled: boolean
  characterCanPost: boolean
  dailyPostCap: number
  dailyInteractCap: number
  minIntervalMinutes: number
}

export const DEFAULT_MOMENTS_CONFIG: MomentsConfig = {
  enabled: true,
  characterCanPost: true,
  dailyPostCap: 3,
  dailyInteractCap: 12,
  minIntervalMinutes: 30,
}

export function resolveMomentsConfig(raw?: Partial<MomentsConfig>): MomentsConfig {
  return {
    enabled: raw?.enabled !== false,
    characterCanPost: raw?.characterCanPost !== false,
    dailyPostCap: Math.max(0, Math.min(20, Math.floor(Number(raw?.dailyPostCap ?? 3)))),
    dailyInteractCap: Math.max(0, Math.min(60, Math.floor(Number(raw?.dailyInteractCap ?? 12)))),
    minIntervalMinutes: Math.max(1, Math.min(1440, Math.floor(Number(raw?.minIntervalMinutes ?? 30)))),
  }
}

export function momentRowToProtocol(
  row: MomentPostRow,
  overrides?: { characterName?: string; characterAvatar?: string; userNames?: Map<string, { name: string; avatar?: string }> },
): NativeMomentPost {
  const isChar = row.authorRole === 'character'
  const userOverride = !isChar ? overrides?.userNames?.get(row.authorId) : undefined
  const authorName = isChar
    ? (overrides?.characterName || row.authorName)
    : (userOverride?.name || row.authorName)
  const authorAvatar = isChar
    ? (overrides?.characterAvatar ?? row.authorAvatar)
    : (userOverride?.avatar ?? row.authorAvatar)

  return {
    postId: row.postId,
    authorRole: row.authorRole,
    authorId: row.authorId,
    authorName,
    ...(authorAvatar ? { authorAvatar } : {}),
    content: row.content,
    ...(Array.isArray(row.images) && row.images.length ? { images: row.images } : {}),
    visibility: row.visibility || 'friends',
    likes: Array.isArray(row.likes) ? row.likes : [],
    comments: Array.isArray(row.comments) ? row.comments : [],
    createdAt: row.createdAt instanceof Date ? row.createdAt.toISOString() : new Date(row.createdAt).toISOString(),
  }
}

export interface MomentsActionRequest {
  action: 'post' | 'comment' | 'like'
  postId?: string
  content?: string
  visibility?: NativeMomentVisibility
}

export function evaluateMomentsCadence(rows: MomentPostRow[], req: MomentsActionRequest, cfg: MomentsConfig, selfId: string, now: Date): { allowed: boolean; reason?: string } {
  const cutoff = now.getTime() - 24 * 60 * 60_000
  const recent = (date: Date | string) => {
    const time = new Date(date).getTime()
    return time > cutoff && time <= now.getTime()
  }
  if (!cfg.enabled) return { allowed: false, reason: 'disabled' }
  if (req.action === 'post') {
    if (!cfg.characterCanPost) return { allowed: false, reason: 'posting-disabled' }
    const posts = rows.filter(row => row.authorRole === 'character' && row.authorId === selfId && recent(row.createdAt))
    if (posts.length >= cfg.dailyPostCap) return { allowed: false, reason: 'daily-post-cap' }
    if (posts.some(row => now.getTime() - new Date(row.createdAt).getTime() < cfg.minIntervalMinutes * 60_000)) {
      return { allowed: false, reason: 'post-cooldown' }
    }
  } else {
    const target = rows.find(row => row.postId === req.postId)
    if (!target) return { allowed: false, reason: 'missing-post' }
    const isCharacterComment = (comment?: NativeMomentComment) => comment?.authorRole === 'character' && comment.authorId === selfId
    if (req.action === 'like' && target.likes?.some(like => like.userId === selfId)) {
      return { allowed: false, reason: 'duplicate-like' }
    }
    if (req.action === 'comment' && isCharacterComment(target.comments?.at(-1))) {
      return { allowed: false, reason: 'consecutive-comment' }
    }
    const interactions = rows.reduce((count, row) => count
      + (row.likes ?? []).filter(like => like.userId === selfId && recent(like.createdAt)).length
      + (row.comments ?? []).filter(comment => isCharacterComment(comment) && recent(comment.createdAt)).length, 0)
    if (interactions >= cfg.dailyInteractCap) return { allowed: false, reason: 'daily-interaction-cap' }
  }
  return { allowed: true }
}

export function momentsIntentFromPayload(payload: unknown): MomentsActionRequest | null {
  if (!payload || typeof payload !== 'object') return null
  const row = payload as Record<string, unknown>
  const action = String(row.action ?? '').trim()
  if (action !== 'post' && action !== 'comment' && action !== 'like') return null

  const content = typeof row.content === 'string' ? row.content.trim() : ''
  const postId = String(row.postId ?? row.tid ?? '').trim()
  const rawVis = row.visibility ?? (row.ugcRight === 64 ? 'private' : row.ugcRight === 1 ? 'public' : 'friends')
  const visibility: NativeMomentVisibility = rawVis === 'private' || rawVis === 'public' ? rawVis : 'friends'

  if (action === 'post') {
    if (!content || content.length > 2000) return null
    return { action: 'post', content, visibility }
  }
  if (!postId || postId.length > 80) return null
  if (action === 'comment') {
    if (!content || content.length > 500) return null
    return { action: 'comment', postId, content }
  }
  return { action: 'like', postId }
}

export function visibilityLabel(vis: NativeMomentVisibility): string {
  if (vis === 'private') return '仅自己可见'
  if (vis === 'public') return '公开'
  return '好友可见'
}
