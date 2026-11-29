/**
 * 端点注册表——单剧本多通道设计的身份与地址层（原生去 QQ 化版）。
 */

export type EndpointChannelKind = string
export type EndpointOwnerKind = 'story-role' | 'participant-user' | 'group'

export const KNOWN_CHANNEL_KINDS = ['hdsi', 'wechat'] as const

/** 通道种类 → 展示名（合约/标签中心映射；未知种类回退原字符串）。 */
export function channelDisplayLabel(kind: string): string {
  if (kind === 'hdsi') return 'HDSI'
  if (kind === 'wechat') return '微信'
  return kind
}

export interface EndpointDescriptor {
  id: string
  ownerKind: EndpointOwnerKind
  ownerId: string
  channelKind: EndpointChannelKind
  platform: string
  accountKey: string
  selfId: string
  userId?: string
  channelId?: string
  groupId?: string
  conversationKind?: 'private' | 'group'
}

export interface EndpointRow extends EndpointDescriptor {
  enabled: boolean
  createdAt: Date
  updatedAt: Date
}

export function endpointAccountKey(platform: string, selfId: string) {
  const account = String(selfId || '').trim()
  return `${String(platform || 'hdsi').toLowerCase()}:${account}`
}

export function endpointUniqueKey(row: Pick<EndpointDescriptor, 'ownerKind' | 'ownerId' | 'accountKey' | 'userId' | 'channelId' | 'groupId'>): string {
  if (row.ownerKind === 'story-role') return `role:${row.accountKey}`
  if (row.ownerKind === 'participant-user') return `user:${row.ownerId}:${row.accountKey}:${row.userId ?? ''}`
  return `group:${row.accountKey}:${row.channelId ?? ''}:${row.groupId ?? ''}`
}

function defaultChannelKindForPlatform(platform: string): string {
  const p = String(platform || '').toLowerCase()
  if (p === 'wechat') return 'wechat'
  return 'hdsi'
}

export function deriveStoryRoleEndpoint(story: { id: string, platform: string, selfId: string }, now = new Date()): EndpointRow {
  return {
    id: '',
    ownerKind: 'story-role', ownerId: story.id,
    channelKind: defaultChannelKindForPlatform(story.platform), platform: story.platform,
    accountKey: endpointAccountKey(story.platform, story.selfId), selfId: String(story.selfId ?? ''),
    conversationKind: undefined,
    enabled: true, createdAt: now, updatedAt: now,
  }
}

export function deriveParticipantUserEndpoint(participant: { id: string, platform: string, selfId: string, userId: string }, now = new Date()): EndpointRow {
  return {
    id: '',
    ownerKind: 'participant-user', ownerId: participant.id,
    channelKind: defaultChannelKindForPlatform(participant.platform), platform: participant.platform,
    accountKey: endpointAccountKey(participant.platform, participant.selfId),
    selfId: String(participant.selfId ?? ''), userId: String(participant.userId ?? ''),
    conversationKind: 'private',
    enabled: true, createdAt: now, updatedAt: now,
  }
}

function normalizedGroupId(value: string) {
  return String(value ?? '').trim().replace(/^(?:group|guild):/i, '')
}

export function deriveGroupEndpoint(story: { id: string, platform: string, selfId: string }, rule: { groupId: string }, now = new Date()): EndpointRow {
  return {
    id: '',
    ownerKind: 'group', ownerId: normalizedGroupId(rule.groupId),
    channelKind: defaultChannelKindForPlatform(story.platform), platform: story.platform,
    accountKey: endpointAccountKey(story.platform, story.selfId),
    selfId: String(story.selfId ?? ''), groupId: normalizedGroupId(rule.groupId),
    conversationKind: 'group',
    enabled: true, createdAt: now, updatedAt: now,
  }
}

export function normalizeEndpointRow(raw: unknown): EndpointRow | undefined {
  if (!raw || typeof raw !== 'object') return undefined
  const row = raw as Record<string, unknown>
  const ownerKind = String(row.ownerKind ?? '')
  if (ownerKind !== 'story-role' && ownerKind !== 'participant-user' && ownerKind !== 'group') return undefined
  const id = String(row.id ?? '').trim()
  const accountKey = String(row.accountKey ?? '').trim()
  const ownerId = String(row.ownerId ?? '').trim()
  if (!id || !accountKey || !ownerId) return undefined
  const rawKind = String(row.channelKind ?? '').trim()
  const channelKind = rawKind && rawKind !== 'qq' ? rawKind : 'hdsi'
  return {
    id, ownerKind, ownerId, channelKind,
    platform: String(row.platform ?? 'hdsi'),
    accountKey, selfId: String(row.selfId ?? ''),
    ...(row.userId !== undefined && row.userId !== null && String(row.userId) !== '' ? { userId: String(row.userId) } : {}),
    ...(row.channelId !== undefined && row.channelId !== null && String(row.channelId) !== '' ? { channelId: String(row.channelId) } : {}),
    ...(row.groupId !== undefined && row.groupId !== null && String(row.groupId) !== '' ? { groupId: String(row.groupId) } : {}),
    conversationKind: row.conversationKind === 'group' ? 'group' : row.conversationKind === 'private' ? 'private' : ownerKind === 'group' ? 'group' : ownerKind === 'participant-user' ? 'private' : undefined,
    enabled: row.enabled !== false,
    createdAt: toDateValue(row.createdAt),
    updatedAt: toDateValue(row.updatedAt),
  }
}

function toDateValue(value: unknown) {
  if (value instanceof Date) return value
  if (typeof value === 'string' || typeof value === 'number') return new Date(value)
  return new Date()
}

export interface InboundSource {
  platform: string
  selfId: string
  userId?: string
  groupId?: string
  channelId?: string
}

export interface InboundResolution {
  roleEndpoint: EndpointRow
  userEndpoint?: EndpointRow
  groupEndpoint?: EndpointRow
  duplicateRoleAccountKeys?: string[]
}

export function resolveInboundEndpoint(rows: ReadonlyArray<EndpointRow>, source: InboundSource): InboundResolution | undefined {
  const accountKey = endpointAccountKey(source.platform, source.selfId)
  const roleMatches = rows.filter(row => row.ownerKind === 'story-role' && row.accountKey === accountKey && row.enabled)
  const roleEndpoint = roleMatches[0]
  if (!roleEndpoint) return undefined
  const resolution: InboundResolution = { roleEndpoint }
  if (roleMatches.length > 1) resolution.duplicateRoleAccountKeys = [accountKey]
  if (source.groupId) {
    const groupId = normalizedGroupId(String(source.groupId))
    const groupEndpoint = rows.find(row => row.ownerKind === 'group' && row.accountKey === accountKey
      && row.groupId === groupId && row.enabled)
    if (groupEndpoint) resolution.groupEndpoint = groupEndpoint
  } else if (source.userId) {
    const userEndpoint = rows.find(row => row.ownerKind === 'participant-user' && row.accountKey === accountKey
      && row.userId === String(source.userId) && row.enabled)
    if (userEndpoint) resolution.userEndpoint = userEndpoint
  }
  return resolution
}

export function channelContextMetadata(endpoint: EndpointDescriptor, extra: { userId?: string, groupId?: string, channelId?: string } = {}) {
  return {
    endpointId: endpoint.id,
    channelKind: endpoint.channelKind,
    platform: endpoint.platform,
    accountKey: endpoint.accountKey,
    selfId: endpoint.selfId,
    conversationKind: endpoint.conversationKind ?? (endpoint.ownerKind === 'group' ? 'group' : 'private'),
    ...(extra.channelId !== undefined && extra.channelId !== '' ? { channelId: extra.channelId } : {}),
    ...(extra.userId !== undefined && extra.userId !== '' ? { userId: extra.userId } : {}),
    ...(extra.groupId !== undefined && extra.groupId !== '' ? { groupId: extra.groupId } : {}),
  }
}

export interface EndpointState {
  endpointId: string
  connection: { online: boolean, observedAt: number }
  deliverable: { allowed: boolean, checkedAt: number, cooldownUntil?: number, note?: string }
  initiate?: { allowed: boolean, observedAt: number, expiresAt?: number, reason?: string }
}

export interface EndpointStateRecord {
  endpointId: string
  state: EndpointState
  updatedAt: Date
}

function finiteTimestamp(value: unknown, fallback: number) {
  const number = typeof value === 'number' ? value : Number(value)
  return Number.isFinite(number) ? number : fallback
}

export function normalizeEndpointState(raw: unknown, endpointId?: string): EndpointState | undefined {
  if (!raw || typeof raw !== 'object') return undefined
  const row = raw as Record<string, unknown>
  const source = row.state && typeof row.state === 'object' ? row.state as Record<string, unknown> : row
  const id = String(endpointId ?? source.endpointId ?? row.endpointId ?? '').trim()
  if (!id) return undefined
  const connection = source.connection && typeof source.connection === 'object' ? source.connection as Record<string, unknown> : {}
  const deliverable = source.deliverable && typeof source.deliverable && typeof source.deliverable === 'object' ? source.deliverable as Record<string, unknown> : {}
  const initiate = source.initiate && typeof source.initiate === 'object' ? source.initiate as Record<string, unknown> : undefined
  const now = Date.now()
  const state: EndpointState = {
    endpointId: id,
    connection: {
      online: connection.online === true,
      observedAt: finiteTimestamp(connection.observedAt, now),
    },
    deliverable: {
      allowed: deliverable.allowed === true,
      checkedAt: finiteTimestamp(deliverable.checkedAt, now),
      ...(Number.isFinite(Number(deliverable.cooldownUntil)) ? { cooldownUntil: Number(deliverable.cooldownUntil) } : {}),
      ...(typeof deliverable.note === 'string' && deliverable.note ? { note: deliverable.note.slice(0, 500) } : {}),
    },
    ...(initiate ? {
      initiate: {
        allowed: initiate.allowed === true,
        observedAt: finiteTimestamp(initiate.observedAt, now),
        ...(Number.isFinite(Number(initiate.expiresAt)) ? { expiresAt: Number(initiate.expiresAt) } : {}),
        ...(typeof initiate.reason === 'string' && initiate.reason ? { reason: initiate.reason.slice(0, 500) } : {}),
      },
    } : {}),
  }
  return state
}

export function restoreEndpointState(endpointId: string, snapshot: EndpointState | undefined, now = Date.now()): EndpointState {
  const state = snapshot ? normalizeEndpointState(snapshot, endpointId) : undefined
  if (!state) return freshEndpointState(endpointId, now)
  return {
    ...state,
    endpointId,
    connection: { online: false, observedAt: now },
    deliverable: { ...state.deliverable, note: state.deliverable.note ?? 'restart-awaiting-connection' },
  }
}

export function freshEndpointState(endpointId: string, now = Date.now()): EndpointState {
  return {
    endpointId,
    connection: { online: false, observedAt: now },
    deliverable: { allowed: false, checkedAt: now, note: 'fresh-start' },
  }
}

export function stateAfterConnection(state: EndpointState, online: boolean, now = Date.now()): EndpointState {
  return { ...state, connection: { online, observedAt: now } }
}

export function stateAfterInbound(state: EndpointState, now = Date.now()): EndpointState {
  const cooldown = state.deliverable?.cooldownUntil
  const cooldownActive = cooldown != null && now < cooldown
  return {
    ...state,
    connection: { online: true, observedAt: now },
    deliverable: cooldownActive
      ? { ...state.deliverable, checkedAt: now }
      : { allowed: true, checkedAt: now },
    ...(state.initiate && !cooldownActive ? { initiate: { ...state.initiate, allowed: true, observedAt: now } } : {}),
  }
}

export function stateAfterOutbound(state: EndpointState, ok: boolean, note: string, cooldownMs = 0, now = Date.now()): EndpointState {
  return {
    ...state,
    deliverable: ok
      ? { allowed: true, checkedAt: now }
      : { allowed: false, checkedAt: now, ...(cooldownMs > 0 ? { cooldownUntil: now + cooldownMs } : {}), note },
  }
}

export const ENDPOINT_DELIVERABLE_TTL_MS = 24 * 3_600_000

export function isEndpointDeliverable(
  state: EndpointState | undefined,
  now = Date.now(),
  endpoint?: Pick<EndpointDescriptor, 'channelKind' | 'platform'>,
  options?: { ignoreCooldown?: boolean },
): boolean {
  if (!state) return false
  if (state.connection.online === false) return false
  if (state.deliverable.cooldownUntil && now < state.deliverable.cooldownUntil && !options?.ignoreCooldown) return false
  if (state.deliverable.allowed) {
    return now - state.deliverable.checkedAt <= ENDPOINT_DELIVERABLE_TTL_MS
      || endpoint?.channelKind === 'hdsi'
  }
  if (state.deliverable.cooldownUntil) return now >= state.deliverable.cooldownUntil || options?.ignoreCooldown === true
  return state.deliverable.note === 'fresh-start'
    || state.deliverable.note === 'restart-awaiting-connection'
}

export function isEndpointInitiateAllowed(state: EndpointState | undefined, now = Date.now()): boolean {
  if (!state?.initiate) return false
  if (state.initiate.expiresAt !== undefined && now >= state.initiate.expiresAt) return false
  return state.initiate.allowed
}

export interface StoryAliasRecord {
  aliasStoryId: string
  canonicalStoryId: string
  reason: string
  createdAt: Date
}

export function normalizeStoryAliasRow(raw: unknown): StoryAliasRecord | undefined {
  if (!raw || typeof raw !== 'object') return undefined
  const row = raw as Record<string, unknown>
  const aliasStoryId = String(row.aliasStoryId ?? '').trim()
  const canonicalStoryId = String(row.canonicalStoryId ?? '').trim()
  if (!aliasStoryId || !canonicalStoryId || aliasStoryId === canonicalStoryId) return undefined
  return {
    aliasStoryId, canonicalStoryId,
    reason: String(row.reason ?? '').slice(0, 255),
    createdAt: row.createdAt instanceof Date ? row.createdAt
      : typeof row.createdAt === 'string' || typeof row.createdAt === 'number' ? new Date(row.createdAt)
        : new Date(),
  }
}

export interface StoryAliasResolution {
  canonicalStoryId?: string
  problem?: 'chain'
}

export function resolveStoryAlias(rows: ReadonlyArray<StoryAliasRecord>, aliasStoryId: string): StoryAliasResolution {
  const row = rows.find(item => item.aliasStoryId === aliasStoryId)
  if (!row) return {}
  if (rows.some(item => item.aliasStoryId === row.canonicalStoryId)) return { problem: 'chain' }
  return { canonicalStoryId: row.canonicalStoryId }
}

export function channelKindForAccount(rows: ReadonlyArray<EndpointRow>, accountKey: string): string {
  const row = rows.find(item => item.accountKey === accountKey && item.enabled)
  return row?.channelKind || 'hdsi'
}
