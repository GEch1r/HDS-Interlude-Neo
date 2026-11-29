/** 平台身份与会话素材（HDSI 原生去 QQ 化版）：
 * story/participant/群号归一化、会话图片/语音/文件提取、超时与 MIME 探测、端点参与者匹配。
 */
import { h, Session, Universal } from 'koishi'
import type { InterludeService } from './service'
import { endpointAccountKey, EndpointRow } from './endpoints'
import { InterludeParticipant } from './types'
import { normalizeAccountId, normalizeGroupId } from './platform/identity'

export function storyIdForCharacter(platform: string, selfId: string) { return `character:${platform}:${selfId}` }

export function legacyStoryIdFor(platform: string, selfId: string, userId: string) { return `${platform}:${selfId}:${userId}` }

export function participantIdFor(platform: string, selfId: string, userId: string) { return `${platform}:${selfId}:${userId}` }

export function participantIdForStory(storyId: string, platform: string, selfId: string, userId: string) {
  return `${participantIdFor(platform, selfId, userId)}:${storyId}`.slice(0, 255)
}

export function sameParticipantEndpoint(participant: InterludeParticipant, session: Session) {
  const legacy = () => {
    return samePlatformFamily(participant.platform, session.platform)
      && normalizeAccountId(participant.selfId) === normalizeAccountId(session.selfId)
      && normalizeAccountId(participant.userId) === normalizeAccountId(session.userId)
  }
  const service = activeServiceForEndpoints as any
  if (!service?.endpointRegistryReady) return legacy()
  const rows = (service.endpointRows as EndpointRow[]).filter(row =>
    row.ownerKind === 'participant-user' && row.ownerId === participant.id && row.enabled)
  if (!rows.length) return legacy()
  const sessionAccountKey = endpointAccountKey(session.platform, String(session.selfId ?? ''))
  const sessionUserId = normalizeAccountId(session.userId)
  return rows.some(row => row.accountKey === sessionAccountKey
    && normalizeAccountId(row.userId ?? '') === sessionUserId)
}

let activeServiceForEndpoints: InterludeService | null = null

export function bindActiveServiceForEndpoints(service: InterludeService | null) {
  activeServiceForEndpoints = service
}

export function isNativePlatform(platform: string | undefined) {
  const value = String(platform ?? '').toLowerCase()
  return value === 'hdsi' || value.startsWith('hdsi:')
}

export function privateDeliveryChannelId(platform: string, userId: string | undefined, channelId: string | undefined) {
  const existing = String(channelId ?? '').trim()
  if (/^(?:private|user):/i.test(existing)) return existing

  const id = String(userId ?? '').trim()
  if (isNativePlatform(platform)) return id ? `private:${id}` : existing

  if (/^(?:group|guild):/i.test(existing)) return id || existing
  return existing || id
}

export function maskUserId(value: unknown): string {
  const s = String(value ?? '')
  if (s.length <= 4) return s
  return s.replace(/\d{5,12}/g, digits => '•'.repeat(Math.max(1, digits.length - 4)) + digits.slice(-4))
}

export function extractSessionImageSources(session: Session) {
  const raw = String(session.content ?? '')
  const sources: string[] = []
  const add = (value: unknown) => {
    const source = String(value ?? '').trim()
    if (!source || sources.includes(source)) return
    if (source.length > 8 * 1024 * 1024) return
    if (/^https?:\/\//i.test(source) || /^data:image\//i.test(source) || source.startsWith('hdsi-media:')) {
      sources.push(source)
    }
  }
  const visit = (element: any) => {
    if (!element) return
    const type = String(element.type ?? '').toLowerCase()
    if (type === 'img' || type === 'image') {
      const src = element.attrs?.src ?? element.attrs?.url ?? element.data?.src ?? element.data?.url
      if (src) add(src)
    }
    for (const child of element.children ?? []) visit(child)
  }
  try { for (const element of h.parse(raw) as any[]) visit(element) } catch {}
  if (!sources.length) {
    const pattern = /<(?:img|image)\b[^>]*(?:src|url)=["']([^"']+)["'][^>]*>/gi
    for (let match = pattern.exec(raw); match; match = pattern.exec(raw)) add(match[1])
  }
  return sources
}

export function groupImageRefsForStorage(sources: string[]) {
  return sources
    .map((source, ordinal) => {
      const value = String(source ?? '').trim()
      if (!value || /^data:image\//i.test(value) || value.length > 8 * 1024 * 1024) return undefined
      const sourceType = value.startsWith('hdsi-media:') ? 'file' as const : 'url' as const
      return { source: value, ordinal, sourceType }
    })
    .filter((item): item is { source: string, ordinal: number, sourceType: 'url' | 'file' } => !!item)
}

export function extractSessionVoiceCount(session: Pick<Session, 'content'>) {
  const raw = String(session.content ?? '')
  let count = 0
  const visit = (element: any) => {
    if (!element) return
    const type = String(element.type ?? '').toLowerCase()
    if (type === 'audio' || type === 'record') count++
    for (const child of element.children ?? []) visit(child)
  }
  try { for (const element of h.parse(raw) as any[]) visit(element) } catch {}
  return count
}

export function extractSessionAudioSources(session: Session) {
  const raw = String(session.content ?? '')
  const sources: string[] = []
  const add = (value: unknown) => {
    const source = String(value ?? '').trim()
    if (!source || sources.includes(source) || source.length > 8 * 1024 * 1024) return
    if (/^data:audio\//i.test(source) || source.startsWith('hdsi-media:') || /^https?:\/\//i.test(source)) {
      sources.push(source)
    }
  }
  const visit = (element: any) => {
    if (!element) return
    const type = String(element.type ?? '').toLowerCase()
    if (type === 'audio' || type === 'record') {
      const attrs = { ...(element.attrs ?? {}), ...(element.data ?? {}) }
      add(attrs.src ?? attrs.url ?? attrs.file)
    }
    for (const child of element.children ?? []) visit(child)
  }
  try { for (const element of h.parse(raw) as any[]) visit(element) } catch {}
  if (!sources.length) {
    const pattern = /<(?:audio|record)\b[^>]*(?:file|src|url)=["']([^"']+)["'][^>]*>/gi
    for (let match = pattern.exec(raw); match; match = pattern.exec(raw)) add(match[1])
  }
  for (const fact of extractSessionFileFacts(session)) {
    if (!fact.audio) continue
    if (fact.url.startsWith('hdsi-media:')) {
      if (!sources.includes(fact.url)) sources.push(fact.url)
    } else if (/^https?:\/\//i.test(fact.url)) {
      const encoded = `file-url:${fact.url}#${encodeURIComponent(fact.name || '')}:${fact.size}`
      if (!sources.includes(encoded)) sources.push(encoded)
    }
  }
  return sources
}

export interface SessionFileFact { name: string, url: string, size: number, audio: boolean }

const AUDIO_FILE_EXTENSIONS = /\.(mp3|wav|ogg|m4a|flac|amr|aac|wma)$/i

export function extractSessionFileFacts(session: Session): SessionFileFact[] {
  const raw = String(session.content ?? '')
  const facts: SessionFileFact[] = []
  const push = (url: string, name: string, size: number) => {
    if ((!url && !name) || facts.length >= 3) return
    if (facts.some(item => item.url === url && item.name === name)) return
    facts.push({ name: name.slice(0, 200), url: url.slice(0, 1_000), size, audio: AUDIO_FILE_EXTENSIONS.test(name) })
  }
  const visit = (element: any) => {
    if (!element) return
    if (String(element.type ?? '').toLowerCase() === 'file') {
      const attrs = { ...(element.attrs ?? {}), ...(element.data ?? {}) }
      push(String(attrs.src ?? attrs.url ?? '').trim(), String(attrs.name ?? attrs.file ?? attrs.title ?? '').trim(), Number(attrs.size ?? attrs['file-size'] ?? 0) || 0)
    }
    for (const child of element.children ?? []) visit(child)
  }
  try { for (const element of h.parse(raw) as any[]) visit(element) } catch {}
  if (!facts.length) {
    const pattern = /<file\b([^>]*)\/?>/gi
    for (let match = pattern.exec(raw); match; match = pattern.exec(raw)) {
      const attrs = match[1]
      const pick = (key: string) => new RegExp(`${key}=["']([^"']*)["']`, 'i').exec(attrs)?.[1]?.trim() ?? ''
      push(pick('src') || pick('url'), pick('name') || pick('file') || pick('title'), Number(pick('size') || pick('file-size')) || 0)
    }
  }
  return facts
}

export function describeGroupAttachments(content: unknown) {
  return String(content ?? '')
    .replace(/<(?:record|audio)\b[^>]*\/?>/gi, '[语音]')
    .replace(/<(?:img|image)\b[^>]*\/?>/gi, '[图片]')
    .replace(/<video\b[^>]*\/?>/gi, '[视频]')
    .replace(/<file\b[^>]*\/?>/gi, (match) => {
      const name = /(?:name|file|title)=["']([^"']+)["']/i.exec(match)?.[1]
      return name ? `[文件：${name}]` : '[文件]'
    })
    .replace(/<\/(?:file|img|image|audio|record|video)>/gi, '')
}

export function withTransportTimeout<T>(promise: Promise<T>, label: string, timeoutMs = 30_000): Promise<T> {
  return withTimeout(promise, timeoutMs).catch(error => {
    const isTimeout = (error as { timeout?: boolean })?.timeout === true
      || String(error?.message || error).includes('timeout after')
    if (isTimeout) {
      const wrapped = new Error(`transport-timeout:${label} (结果未知)`) as Error & { transportTimeout?: boolean }
      wrapped.transportTimeout = true
      throw wrapped
    }
    throw error
  })
}

export function withTimeout<T>(promise: Promise<T>, timeoutMs: number): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error(`timeout after ${timeoutMs}ms`)), timeoutMs)
    promise.then(
      value => { clearTimeout(timer); resolve(value) },
      error => { clearTimeout(timer); reject(error) },
    )
  })
}

export function guessImageMime(bytes: Buffer, hinted?: unknown) {
  const hint = String(hinted ?? '').toLowerCase()
  if (hint.startsWith('image/')) return hint
  if (bytes.length >= 3 && bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff) return 'image/jpeg'
  if (bytes.length >= 8 && bytes.subarray(0, 8).equals(Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]))) return 'image/png'
  if (bytes.length >= 6 && (bytes.subarray(0, 6).toString() === 'GIF87a' || bytes.subarray(0, 6).toString() === 'GIF89a')) return 'image/gif'
  if (bytes.length >= 12 && bytes.subarray(0, 4).toString() === 'RIFF' && bytes.subarray(8, 12).toString() === 'WEBP') return 'image/webp'
  return ''
}

export function guessAudioFormat(bytes: Buffer, hintedName?: string) {
  const hinted = /\.(mp3|wav|ogg|m4a|flac|amr)\b/i.exec(String(hintedName ?? ''))?.[1]?.toLowerCase()
  if (hinted) return hinted
  if (bytes.length >= 12 && bytes.subarray(0, 4).toString('ascii') === 'RIFF' && bytes.subarray(8, 12).toString('ascii') === 'WAVE') return 'wav'
  if (bytes.length >= 4 && bytes.subarray(0, 4).toString('ascii') === 'OggS') return 'ogg'
  if (bytes.length >= 8 && bytes.subarray(4, 8).toString('ascii') === 'ftyp') return 'm4a'
  if (bytes.length >= 4 && bytes.subarray(0, 4).toString('ascii') === 'fLaC') return 'flac'
  if (bytes.length >= 5 && bytes.subarray(0, 5).toString('ascii') === '#!AMR') return 'amr'
  if (bytes.length >= 3 && bytes.subarray(0, 3).toString('ascii') === 'ID3') return 'mp3'
  if (bytes.length >= 2 && bytes[0] === 0xff && (bytes[1] & 0xe0) === 0xe0) return 'mp3'
  return ''
}

export function isAnimatedImageMime(mime: string) {
  return mime === 'image/gif' || mime === 'image/webp' || mime === 'image/apng'
}

export function sessionGroupId(session: Session) {
  const raw = String((session as any).guildId || session.channelId || '')
  return normalizeGroupId(raw)
}

export function groupIdStorageVariants(value: string): Array<string | number> {
  const id = normalizeGroupId(value)
  const numeric = Number(id)
  return [...new Set<string | number>([value, id, `group:${id}`, `guild:${id}`,
    ...(id && Number.isFinite(numeric) ? [numeric] : [])])]
}

export { normalizeGroupId, normalizeAccountId } from './platform/identity'

export function samePlatformFamily(left: string | undefined, right: string | undefined) {
  return String(left ?? '').trim().toLowerCase() === String(right ?? '').trim().toLowerCase()
}

export function isBotOnlineStatus(status: unknown): boolean {
  return status === Universal.Status.ONLINE
    || status === 1
    || status === 'online'
    || status === 'active'
    || status === 'connected'
}

export interface ManageSessionDenial {
  layer: 'gateway' | 'managers'
  detail: string
}

export interface NativeAccountRule {
  userId?: string
  label?: string
  personId?: string
  profile?: string
  relationship?: string
  token?: string
  enabled?: boolean
}

export function manageSessionDenialReason(input: {
  platform?: string
  selfId?: string
  userId?: string
  nativeGateway?: { enabled?: boolean, allowAnonymous?: boolean, users?: NativeAccountRule[] }
  managers?: string[]
}): ManageSessionDenial | undefined {
  if (isNativePlatform(input.platform) && input.nativeGateway?.enabled) {
    const users = (input.nativeGateway.users ?? []).filter(u => u.enabled !== false && normalizeAccountId(u.userId))
    if (users.length > 0 && !input.nativeGateway.allowAnonymous && !isEnabledNativeUser(users, String(input.userId ?? ''))) {
      return {
        layer: 'gateway',
        detail: `用户账号 ${normalizeAccountId(input.userId) || '(空)'} 未在原生网关用户名单中启用。`,
      }
    }
  }
  const managers = (input.managers ?? []).map(value => String(value ?? '').trim()).filter(Boolean)
  if (managers.length && !managers.some(value => normalizeAccountId(value) === normalizeAccountId(input.userId))) {
    return {
      layer: 'managers',
      detail: `当前账号 ${normalizeAccountId(input.userId) || '(空)'} 不在 sharedStory.managerAccounts（现有：${managers.join('、')}）中；留空该列表即允许所有已授权账号。`,
    }
  }
  return undefined
}

export function isEnabledNativeUser(users: NativeAccountRule[] | undefined, userId: string) {
  const normalized = normalizeAccountId(userId)
  if (!normalized) return false
  return (users ?? []).some(account => account.enabled !== false && normalizeAccountId(account.userId) === normalized)
}
