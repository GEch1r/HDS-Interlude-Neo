/**
 * HDSI Native Gateway: Built-in WebSocket + HTTP gateway on Koishi server.
 *
 * Pure 1v1 private narrative chat + Native Moments (QQ 空间说说动态流) + Profile sync:
 *  - WS   <path>/ws            Real-time chat, presence, typing, profile sync, moments feed
 *  - GET  <path>/status        Health & character summary (avatar, signature)
 *  - POST <path>/upload        Media upload (avatar / moment image / chat image / audio / file)
 *  - POST <path>/ephemeral-observation  In-memory observation media upload
 *  - GET  <path>/media/:id     Serve uploaded media bytes
 */
import { Bot, Context, h, MessageEncoder, Session, Universal } from 'koishi'
import { createHash, randomUUID } from 'node:crypto'
import { mkdir, readFile, realpath, writeFile } from 'node:fs/promises'
import { basename, extname, isAbsolute, relative, resolve, sep } from 'node:path'
import type { IncomingMessage } from 'node:http'
import {
  HDSI_NATIVE_PLATFORM,
  HDSI_PROTOCOL_VERSION,
  NATIVE_FACE_EMOJI_MAP,
  type ClientObservationState,
  type EnvironmentObservationRequest,
  type EnvironmentObservationResponse,
  type NativeAttachment,
  type NativeCharacterPresence,
  type NativeChatMessage,
  type NativeClientFrame,
  type NativeConversationSummary,
  type NativeFaceSemantic,
  type NativeMomentComment,
  type NativeMomentPost,
  type NativeMomentVisibility,
  type NativeQuoteInfo,
  type NativeReactionName,
  type NativeServerFrame,
  type NativeStickerItem,
  type NativeUserIdentity,
  type ObservationFrameRef,
} from '@hdsi/protocol'
import type { InterludeService } from '../service'
import { normalizeAccountId } from '../platform/identity'
import { momentRowToProtocol, visibilityLabel, type MomentPostRow } from '../moments'
import { guessImageMime } from '../session-platform'
import { runStorySerialized } from '../narrative-normalizers'
import { stableStickerAssetId } from '../chat-artifacts'
import { fetchStickerSource } from './sticker-source'

export interface NativeUserRule {
  userId: string
  label?: string
  personId?: string
  profile?: string
  relationship?: string
  token?: string
  enabled?: boolean
}

export interface NativeGatewayConfig {
  enabled: boolean
  path: string
  selfId: string
  authToken?: string
  allowAnonymous?: boolean
  mediaDirectory?: string
  maxUploadSizeMB?: number
  users?: NativeUserRule[]
}

interface StoredMediaMeta {
  id: string
  filePath: string
  mime: string
  name: string
  size: number
  kind: 'image' | 'audio' | 'file'
  durationMs?: number
}

interface UserProfileMeta {
  userName: string
  avatarUrl?: string
  signature?: string
}

interface ConnectedClient {
  id: string
  socket: any
  userId: string
  userName: string
  avatarUrl?: string
  signature?: string
  deviceId?: string
  observationState?: ClientObservationState
  observationStateOrder?: number
}

interface EphemeralMediaEntry {
  ephemeralId: string
  bytes: Buffer
  mime: string
  size: number
  createdAt: number
  expiresAt: number
  userId?: string
  masked: boolean
}

interface PendingObservationRequest {
  clientId: string
  finish: (response: EnvironmentObservationResponse) => void
}

type ManualSnapshot = Extract<NativeClientFrame, { type: 'observation-push-snapshot' }>
type ManualSnapshotHandler = (userId: string, payload: ManualSnapshot) => Promise<{
  observationId?: string
  accepted: boolean
  message?: string
}>

const MAX_EPHEMERAL_UPLOAD_BYTES = 5 * 1024 * 1024
const MAX_EPHEMERAL_STORE_BYTES = 48 * 1024 * 1024
const MAX_EPHEMERAL_ENTRIES = 64
const DEFAULT_EPHEMERAL_TTL_MS = 60_000

export function normalizeGatewayPath(raw: string | undefined): string {
  const cleaned = String(raw || '/hdsi-gateway').trim().replace(/\/+$/, '')
  return cleaned.startsWith('/') ? cleaned : `/${cleaned}`
}

function inferExtension(mime: string, name?: string): string {
  if (mime === 'audio/webm') return '.webm'
  const fromName = extname(String(name || '')).toLowerCase()
  if (/^\.[a-z0-9]{1,8}$/.test(fromName)) return fromName
  const m = mime.toLowerCase()
  if (m === 'image/png') return '.png'
  if (m === 'image/jpeg') return '.jpg'
  if (m === 'image/webp') return '.webp'
  if (m === 'image/gif') return '.gif'
  if (m === 'audio/mpeg' || m === 'audio/mp3') return '.mp3'
  if (m === 'audio/wav' || m === 'audio/x-wav') return '.wav'
  if (m === 'audio/ogg') return '.ogg'
  if (m === 'audio/mp4' || m === 'audio/m4a') return '.m4a'
  return '.bin'
}

function isDescendant(root: string, path: string) {
  const child = relative(root, path)
  return !!child && !isAbsolute(child) && child !== '..' && !child.startsWith(`..${sep}`)
}

const stickerExtensions: Record<string, string> = {
  'image/png': '.png', 'image/jpeg': '.jpg', 'image/webp': '.webp', 'image/gif': '.gif',
}
const stickerRoute = '/hds-interlude/sticker'

class HdsiNativeMessenger extends MessageEncoder<any, any> {
  private buffer: h[] = []

  async flush(): Promise<void> {
    if (!this.buffer.length) return
    const msgId = await (this.bot as HdsiNativeBot).deliverFromMessenger(this.channelId, this.buffer)
    if (msgId) {
      this.results.push({ id: msgId })
    }
    this.buffer = []
  }

  async visit(element: h): Promise<void> {
    if (element.type === 'message' || element.type === 'figure') {
      await this.flush()
      await this.render(element.children)
      await this.flush()
    } else {
      this.buffer.push(element)
    }
  }
}

export class HdsiNativeBot extends Bot<any> {
  static MessageEncoder = HdsiNativeMessenger

  constructor(ctx: Context, private readonly gateway: HdsiNativeGateway, selfId: string) {
    super(ctx as any, {}, HDSI_NATIVE_PLATFORM)
    this.selfId = selfId
    this.user = {
      id: selfId,
      name: gateway.characterDisplayName(),
    }
    this.online()
  }

  async deliverFromMessenger(channelId: string, elements: h[]): Promise<string> {
    return this.gateway.deliverFromBot(channelId, elements)
  }

  async createDirectChannel(userId: string) {
    return { id: `private:${normalizeAccountId(userId)}`, type: Universal.Channel.Type.DIRECT }
  }

  async sendMessage(channelId: string, content: h.Fragment): Promise<string[]> {
    const id = await this.gateway.deliverFromBot(channelId, content)
    return id ? [id] : []
  }

  async sendPrivateMessage(userId: string, content: h.Fragment): Promise<string[]> {
    const id = await this.gateway.deliverFromBot(`private:${normalizeAccountId(userId)}`, content)
    return id ? [id] : []
  }

  async getMessage(_channelId: string, messageId: string): Promise<Universal.Message | undefined> {
    const found = this.gateway.getMessageById(messageId)
    if (!found) return undefined
    return {
      id: found.messageId,
      content: found.content,
      user: { id: found.senderId, name: found.senderName },
      timestamp: new Date(found.createdAt).getTime(),
    }
  }
}

export class HdsiNativeGateway {
  readonly basePath: string
  readonly selfId: string
  readonly mediaRoot: string
  readonly profilesPath: string
  bot!: HdsiNativeBot

  private seq = 0
  private readonly clients = new Map<string, ConnectedClient>()
  private readonly messagesByConv = new Map<string, NativeChatMessage[]>()
  private readonly messagesById = new Map<string, NativeChatMessage>()
  private readonly mediaStore = new Map<string, StoredMediaMeta>()
  private stickerSaveQueue: Promise<void> = Promise.resolve()
  private readonly ephemeralStore = new Map<string, EphemeralMediaEntry>()
  private readonly pendingObservations = new Map<string, PendingObservationRequest>()
  private observationStateOrder = 0
  private observationPolicy?: Extract<NativeServerFrame, { type: 'observation-policy-sync' }>
  private manualSnapshotHandler?: ManualSnapshotHandler
  private disposed = false
  private readonly userProfiles = new Map<string, UserProfileMeta>()
  private readonly typingByConv = new Map<string, boolean>()
  private presenceTimer?: ReturnType<typeof setInterval>
  private lastPresenceJson = ''
  private hydratedFromDb = false

  constructor(
    private readonly ctx: Context,
    private readonly service: InterludeService,
    public config: NativeGatewayConfig,
  ) {
    this.basePath = normalizeGatewayPath(config.path)
    this.selfId = String(config.selfId || 'hdsi-main').trim() || 'hdsi-main'
    this.mediaRoot = resolve(ctx.baseDir, config.mediaDirectory || 'data/hds-interlude/native-media')
    this.profilesPath = resolve(this.mediaRoot, '_user-profiles.json')
  }

  characterDisplayName(): string {
    return (this.service as any).config?.storyDefaults?.characterName || 'Interlude'
  }

  characterAvatarFromConfig(activeStory?: any): string | undefined {
    const storyAva = String(activeStory?.setting?.character?.avatar ?? '').trim()
    if (storyAva) return storyAva
    const defAva = String((this.service as any).config?.storyDefaults?.characterAvatar ?? '').trim()
    return defAva || undefined
  }

  characterSignatureFromConfig(activeStory?: any): string | undefined {
    const storySig = String(activeStory?.setting?.character?.signature ?? '').trim()
    if (storySig) return storySig
    const defSig = String((this.service as any).config?.storyDefaults?.characterSignature ?? '').trim()
    return defSig || undefined
  }

  async start() {
    await mkdir(this.mediaRoot, { recursive: true }).catch((): undefined => undefined)
    await this.loadPersistedUserProfiles().catch((): undefined => undefined)
    this.bot = new HdsiNativeBot(this.ctx, this, this.selfId)
    await this.hydrateHistoryFromDatabase().catch((): undefined => undefined)
    this.registerHttpRoutes()
    this.registerWsRoute()
    this.presenceTimer = setInterval(() => {
      this.purgeExpiredEphemeralMedia()
      void this.broadcastPresenceIfChanged()
    }, 2_500)
    ;(this.service as any).operationLogger?.info?.(
      'HDSI 原生客户端网关已启动 路径=%s 角色端点=%s:%s',
      this.basePath,
      HDSI_NATIVE_PLATFORM,
      this.selfId,
    )
  }

  dispose() {
    this.disposed = true
    if (this.presenceTimer) {
      clearInterval(this.presenceTimer)
      this.presenceTimer = undefined
    }
    for (const [requestId, pending] of this.pendingObservations) {
      pending.finish({ requestId, status: 'unavailable', note: 'gateway-disposed' })
    }
    this.ephemeralStore.clear()
    this.manualSnapshotHandler = undefined
    for (const client of this.clients.values()) {
      try { client.socket.close() } catch {}
    }
    this.clients.clear()
    try {
      this.bot?.offline()
      this.bot?.dispose()
    } catch {}
  }

  /** Removes an eligible media entry and transfers its buffer to the caller. */
  consumeEphemeralMedia(ephemeralId: string, expectedUserId?: string): {
    bytes: Buffer
    mime: string
    masked: boolean
    createdAt: number
  } | undefined {
    const entry = this.getEphemeralEntry(ephemeralId, expectedUserId)
    if (!entry) return undefined
    this.ephemeralStore.delete(ephemeralId)
    const { bytes, mime, masked, createdAt } = entry
    return { bytes, mime, masked, createdAt }
  }

  consumeObservationFrames(frames: ObservationFrameRef[], expectedUserId?: string): Array<{
    frame: ObservationFrameRef
    bytes: Buffer
    mime: string
  }> {
    const consumed: Array<{ frame: ObservationFrameRef; bytes: Buffer; mime: string }> = []
    for (const frame of frames) {
      const media = this.consumeEphemeralMedia(frame.ephemeralId, expectedUserId)
      if (media) consumed.push({ frame: media.masked ? { ...frame, masked: true } : frame, bytes: media.bytes, mime: media.mime })
    }
    return consumed
  }

  releaseEphemeralIds(ids: string[], expectedUserId?: string): void {
    for (const id of ids) {
      if (this.getEphemeralEntry(id, expectedUserId)) this.ephemeralStore.delete(id)
    }
  }

  ephemeralStats(): { count: number; totalBytes: number } {
    this.purgeExpiredEphemeralMedia()
    let totalBytes = 0
    for (const entry of this.ephemeralStore.values()) totalBytes += entry.size
    return { count: this.ephemeralStore.size, totalBytes }
  }

  /** Returns the most recent report from an active connection for the user. */
  getObservationState(userId?: string): ClientObservationState | undefined {
    const target = userId === undefined ? undefined : normalizeAccountId(userId)
    let latest: ConnectedClient | undefined
    for (const client of this.clients.values()) {
      if (target !== undefined && client.userId !== target) continue
      if (client.socket.readyState !== 1 || client.observationStateOrder === undefined) continue
      if (!latest || client.observationStateOrder > latest.observationStateOrder!) latest = client
    }
    return latest?.observationState
  }

  async requestEnvironmentObservation(
    userId: string,
    request: Omit<EnvironmentObservationRequest, 'requestId'> & { requestId?: string },
    timeoutMs = 8_000,
  ): Promise<EnvironmentObservationResponse> {
    const requestId = request.requestId ?? randomUUID()
    if (this.disposed) return { requestId, status: 'unavailable', note: 'gateway-disposed' }
    const target = normalizeAccountId(userId)
    let client: ConnectedClient | undefined
    for (const candidate of this.clients.values()) {
      if (candidate.userId !== target || candidate.socket.readyState !== 1) continue
      client ??= candidate
      if (candidate.observationState?.enabled && !candidate.observationState.paused) {
        client = candidate
        break
      }
    }
    if (!client) return { requestId, status: 'unavailable', note: 'client-offline' }
    if (client.observationState?.enabled === false) return { requestId, status: 'disabled' }
    if (client.observationState?.paused === true) return { requestId, status: 'paused' }
    if (this.pendingObservations.has(requestId)) {
      return { requestId, status: 'unavailable', note: 'duplicate-request-id' }
    }

    const socket = client.socket
    const clientId = client.id
    return new Promise<EnvironmentObservationResponse>((resolveRequest) => {
      const timer = setTimeout(() => finish({ requestId, status: 'expired', note: 'timeout' }), timeoutMs)
      const finish = (response: EnvironmentObservationResponse) => {
        clearTimeout(timer)
        this.pendingObservations.delete(requestId)
        resolveRequest(response)
      }
      this.pendingObservations.set(requestId, { clientId, finish })
      const frame: NativeServerFrame = { type: 'observation-request', request: { ...request, requestId } }
      try {
        socket.send(JSON.stringify(frame))
      } catch {
        finish({ requestId, status: 'unavailable', note: 'send-failed' })
      }
    })
  }

  /** An accepting handler takes responsibility for consuming or releasing the snapshot media. */
  setManualSnapshotHandler(handler?: ManualSnapshotHandler): void {
    this.manualSnapshotHandler = handler
  }

  broadcastObservationPolicy(sync: Omit<Extract<NativeServerFrame, { type: 'observation-policy-sync' }>, 'type'>): void {
    this.observationPolicy = { ...sync, type: 'observation-policy-sync' }
    this.broadcastAll(this.observationPolicy)
  }

  private getEphemeralEntry(ephemeralId: string, expectedUserId?: string): EphemeralMediaEntry | undefined {
    const entry = this.ephemeralStore.get(ephemeralId)
    if (!entry) return undefined
    if (entry.expiresAt <= Date.now()) {
      this.ephemeralStore.delete(ephemeralId)
      return undefined
    }
    if (expectedUserId !== undefined && entry.userId && entry.userId !== normalizeAccountId(expectedUserId)) return undefined
    return entry
  }

  private purgeExpiredEphemeralMedia(now = Date.now()): void {
    for (const [id, entry] of this.ephemeralStore) {
      if (entry.expiresAt <= now) this.ephemeralStore.delete(id)
    }
  }

  private releaseObservationFrameRefs(frames: ObservationFrameRef[] | undefined, userId: string): void {
    if (!Array.isArray(frames)) return
    for (const frame of frames) {
      const id = frame?.ephemeralId
      if (typeof id === 'string' && this.getEphemeralEntry(id, userId)) this.ephemeralStore.delete(id)
    }
  }

  private removeConnectedClient(client: ConnectedClient): void {
    this.clients.delete(client.id)
    for (const [requestId, pending] of this.pendingObservations) {
      if (pending.clientId === client.id) {
        pending.finish({ requestId, status: 'unavailable', note: 'client-disconnected' })
      }
    }
  }

  private async loadPersistedUserProfiles() {
    try {
      const raw = await readFile(this.profilesPath, 'utf8')
      const parsed = JSON.parse(raw)
      if (parsed && typeof parsed === 'object') {
        for (const [uid, val] of Object.entries(parsed as Record<string, any>)) {
          if (val && typeof val === 'object') {
            this.userProfiles.set(uid, {
              userName: String(val.userName || uid),
              ...(val.avatarUrl ? { avatarUrl: String(val.avatarUrl) } : {}),
              ...(val.signature !== undefined ? { signature: String(val.signature) } : {}),
            })
          }
        }
      }
    } catch {}
  }

  private async savePersistedUserProfiles() {
    try {
      const obj: Record<string, UserProfileMeta> = {}
      for (const [uid, meta] of this.userProfiles.entries()) {
        obj[uid] = meta
      }
      await writeFile(this.profilesPath, JSON.stringify(obj, null, 2), 'utf8')
    } catch {}
  }

  getMessageById(messageId: string): NativeChatMessage | undefined {
    return this.messagesById.get(String(messageId))
  }

  async resolveMediaBytes(mediaId: string): Promise<{ bytes: Buffer; mime: string; name: string } | undefined> {
    if (mediaId.startsWith('sticker:')) return this.resolveStickerBytes(mediaId.slice('sticker:'.length))
    const cleanId = String(mediaId || '').replace(/[^a-zA-Z0-9._-]/g, '')
    if (!cleanId || cleanId.startsWith('_')) return undefined
    const meta = this.mediaStore.get(cleanId)
    if (meta) {
      try {
        const bytes = await readFile(meta.filePath)
        return { bytes, mime: meta.mime, name: meta.name }
      } catch {
        return undefined
      }
    }
    try {
      const { readdir } = await import('node:fs/promises')
      const files = await readdir(this.mediaRoot)
      const hit = files.find(f => f === cleanId || f.startsWith(`${cleanId}.`))
      if (!hit) return undefined
      const full = resolve(this.mediaRoot, hit)
      const bytes = await readFile(full)
      const ext = extname(hit).toLowerCase()
      const mime = ext === '.png' ? 'image/png'
        : ext === '.jpg' || ext === '.jpeg' ? 'image/jpeg'
        : ext === '.webp' ? 'image/webp'
        : ext === '.gif' ? 'image/gif'
        : ext === '.mp3' ? 'audio/mpeg'
        : ext === '.wav' ? 'audio/wav'
        : ext === '.ogg' ? 'audio/ogg'
        : ext === '.m4a' ? 'audio/mp4'
        : ext === '.webm' ? 'audio/webm'
        : 'application/octet-stream'
      return { bytes, mime, name: hit }
    } catch {
      return undefined
    }
  }

  private stickerCatalogFrame(): Extract<NativeServerFrame, { type: 'stickers-catalog' }> {
    const enabled = Boolean(this.service.stickerConfig?.enabled)
    const prefix = this.service.stickerRouteRegistered ? stickerRoute : `${this.basePath}/sticker`
    const stickers: NativeStickerItem[] = enabled ? Array.from(this.service.stickerById.values(), asset => ({
      assetId: asset.assetId,
      url: `${prefix}/${encodeURIComponent(asset.assetId)}`,
      mime: asset.mimeType,
      name: asset.aliases?.[0] || basename(asset.filePath, extname(asset.filePath)),
      group: asset.group,
      ...(asset.description ? { description: asset.description } : {}),
      animated: asset.animated,
    })) : []
    return { type: 'stickers-catalog', stickers, enabled }
  }

  private async resolveStickerBytes(id: string) {
    const asset = this.service.stickerById?.get(id)
    if (!this.service.stickerConfig?.enabled || asset?.status !== 'active') return
    try {
      const root = await realpath(resolve(this.ctx.baseDir, this.service.stickerConfig.directory))
      const path = await realpath(resolve(root, asset.filePath))
      if (!isDescendant(root, path)) return
      return { bytes: await readFile(path), mime: asset.mimeType, name: basename(asset.filePath) }
    } catch {
      return undefined
    }
  }

  private localAttachmentRef(url: string) {
    let path: string
    try {
      path = new URL(url, 'http://hdsi.local').pathname
    } catch {
      return
    }
    for (const [prefix, kind] of [
      [`${this.basePath}/media/`, 'media'],
      [`${this.basePath}/sticker/`, 'sticker'],
      [`${stickerRoute}/`, 'sticker'],
    ]) {
      if (!path.startsWith(prefix)) continue
      try {
        const id = decodeURIComponent(path.slice(prefix.length))
        if (kind === 'sticker' ? this.service.stickerById?.has(id) : /^[a-z0-9._-]+$/i.test(id)) return { kind, id }
      } catch {
        return
      }
    }
  }

  private async saveSticker(frame: Extract<NativeClientFrame, { type: 'save-sticker' }>) {
    const config = this.service.stickerConfig
    if (!config?.enabled) throw new Error('表情包库未启用')
    const maxBytes = config.maxFileSizeMB * 1024 * 1024
    const local = typeof frame.url === 'string' ? this.localAttachmentRef(frame.url) : undefined
    const attachmentId = typeof frame.attachmentId === 'string' ? frame.attachmentId : ''
    const stored = /^[a-z0-9._-]+$/i.test(attachmentId) ? await this.resolveMediaBytes(attachmentId) : undefined
    const media = stored ?? (local?.kind === 'media' ? await this.resolveMediaBytes(local.id)
      : local?.kind === 'sticker' ? await this.resolveStickerBytes(local.id) : undefined)
    const inline = typeof frame.url === 'string' && frame.url.length <= Math.ceil(maxBytes / 3) * 4 + 40
      ? /^data:image\/(?:png|jpeg|gif|webp);base64,([a-z0-9+/=]+)$/i.exec(frame.url) : null
    const bytes = media?.bytes ?? (inline ? Buffer.from(inline[1], 'base64')
      : !local && typeof frame.url === 'string' ? await fetchStickerSource(frame.url, maxBytes) : undefined)
    if (!bytes?.length || bytes.length > maxBytes) throw new Error('找不到可保存的图片，或图片超出大小限制')
    const mime = guessImageMime(bytes)
    const ext = stickerExtensions[mime]
    if (!ext) throw new Error('只支持 PNG、JPEG、WebP 和 GIF 图片')

    const sha1 = createHash('sha1').update(bytes).digest('hex')
    const hash = createHash('sha256').update(bytes).digest('hex')
    if (![...this.service.stickerById.values()].some(asset => asset.hash === hash)) {
      const root = resolve(this.ctx.baseDir, config.directory)
      const directory = resolve(root, 'client-saved')
      await mkdir(directory, { recursive: true })
      const [realRoot, realDirectory] = await Promise.all([realpath(root), realpath(directory)])
      if (!isDescendant(realRoot, realDirectory)) throw new Error('表情包目录无效')
      const filename = `${sha1}${ext}`
      const path = resolve(realDirectory, filename)
      await writeFile(path, bytes, { flag: 'wx' }).catch(async (error: NodeJS.ErrnoException) => {
        if (error.code !== 'EEXIST' || !isDescendant(realRoot, await realpath(path)) || !(await readFile(path)).equals(bytes)) throw error
      })
      const filePath = `client-saved/${filename}`
      const name = typeof frame.name === 'string' ? frame.name.trim().slice(0, 128) : ''
      const now = new Date()
      await this.ctx.database.upsert('interlude_sticker', [{
        assetId: stableStickerAssetId(filePath, hash),
        filePath, group: 'client-saved', mimeType: mime, animated: mime === 'image/gif',
        size: bytes.length, hash, description: '', aliases: name ? [name] : [],
        status: 'active', createdAt: now, updatedAt: now,
      }], ['assetId'])
    }
    await this.service.refreshStickerCatalog()
    this.broadcastAll(this.stickerCatalogFrame())
  }

  setConversationTyping(conversationId: string, typing: boolean) {
    const prev = this.typingByConv.get(conversationId) === true
    if (prev === typing) return
    this.typingByConv.set(conversationId, typing)
    this.broadcastToConversation(conversationId, {
      type: 'typing-state',
      conversationId,
      typing,
    })
  }

  async addBotReaction(channelId: string, messageId: string, reaction: string): Promise<boolean> {
    const msg = this.messagesById.get(String(messageId))
    if (!msg) return false
    const mapped = (reaction === 'like' ? 'thumbsup' : reaction) as NativeReactionName
    const reactions = msg.reactions ?? (msg.reactions = [])
    if (!reactions.some(r => r.userId === this.selfId && r.reaction === mapped)) {
      reactions.push({
        userId: this.selfId,
        userName: this.characterDisplayName(),
        reaction: mapped,
        createdAt: new Date().toISOString(),
      })
      this.broadcastToConversation(msg.conversationId, {
        type: 'message-updated',
        message: msg,
      })
    }
    void channelId
    return true
  }

  async deliverFromBot(rawChannelId: string, fragment: h.Fragment): Promise<string> {
    const elements = h.normalize(fragment)
    const textParts: string[] = []
    const attachments: NativeAttachment[] = []
    let quoteMessageId: string | undefined
    let nativeFace: NativeFaceSemantic | undefined

    const visit = (el: h) => {
      if (!el) return
      if (el.type === 'text') {
        const t = String(el.attrs?.content ?? '')
        if (t && t !== '\u200b') textParts.push(t)
        return
      }
      if (el.type === 'quote') {
        if (el.attrs?.id) quoteMessageId = String(el.attrs.id)
        return
      }
      if (el.type === 'face') {
        const sem = String(el.attrs?.semantic || el.attrs?.id || '') as NativeFaceSemantic
        if (sem && sem in NATIVE_FACE_EMOJI_MAP) {
          nativeFace = sem
        }
        return
      }
      if (el.type === 'img' || el.type === 'image') {
        const src = String(el.attrs?.src ?? el.attrs?.url ?? '')
        if (src) {
          const isSticker = src.includes('/hds-interlude/sticker/')
          attachments.push({
            id: `att-${randomUUID().slice(0, 8)}`,
            kind: isSticker ? 'sticker' : 'image',
            url: this.normalizeClientMediaUrl(src),
            mime: el.attrs?.mime,
          })
        }
        return
      }
      if (el.type === 'audio' || el.type === 'record') {
        const src = String(el.attrs?.src ?? el.attrs?.url ?? '')
        if (src) {
          attachments.push({
            id: `att-${randomUUID().slice(0, 8)}`,
            kind: 'audio',
            url: this.normalizeClientMediaUrl(src),
          })
        }
        return
      }
      for (const child of el.children ?? []) visit(child)
    }
    for (const el of elements) visit(el)

    let content = textParts.join('').trim()
    if (!content && nativeFace) {
      content = NATIVE_FACE_EMOJI_MAP[nativeFace] || `[${nativeFace}]`
    }

    const targetId = normalizeAccountId(rawChannelId)
    const conversationId = `private:${targetId}`

    const character = await this.buildCharacterPresence()
    const quote = quoteMessageId ? this.buildQuoteInfo(quoteMessageId) : undefined

    const message: NativeChatMessage = {
      seq: ++this.seq,
      messageId: `srv-${Date.now()}-${this.seq}`,
      conversationId,
      conversationKind: 'private',
      senderRole: 'character',
      senderId: this.selfId,
      senderName: character.characterName,
      ...(character.avatarUrl ? { senderAvatar: character.avatarUrl } : {}),
      content,
      ...(attachments.length ? { attachments } : {}),
      ...(nativeFace ? { nativeFace } : {}),
      ...(quote ? { quote } : {}),
      createdAt: new Date().toISOString(),
    }

    this.storeMessage(message)
    this.setConversationTyping(conversationId, false)
    this.broadcastToConversation(conversationId, {
      type: 'message-created',
      message,
    })
    return message.messageId
  }

  private normalizeClientMediaUrl(src: string): string {
    if (src.startsWith('hdsi-media:')) {
      const id = src.slice('hdsi-media:'.length)
      if (id.startsWith('sticker:')) return `${this.basePath}/sticker/${encodeURIComponent(id.slice('sticker:'.length))}`
      return `${this.basePath}/media/${encodeURIComponent(id)}`
    }
    try {
      const parsed = new URL(src)
      if (this.localAttachmentRef(src)) {
        return parsed.pathname
      }
    } catch {}
    return src
  }

  private buildQuoteInfo(messageId: string): NativeQuoteInfo | undefined {
    const target = this.messagesById.get(messageId)
    if (!target) return undefined
    return {
      messageId: target.messageId,
      senderId: target.senderId,
      senderName: target.senderName,
      preview: (target.content || (target.attachments?.length ? '[附件]' : '')).slice(0, 80),
    }
  }

  private storeMessage(msg: NativeChatMessage) {
    this.messagesById.set(msg.messageId, msg)
    let list = this.messagesByConv.get(msg.conversationId)
    if (!list) {
      list = []
      this.messagesByConv.set(msg.conversationId, list)
    }
    list.push(msg)
    if (list.length > 1000) {
      const removed = list.splice(0, list.length - 1000)
      for (const r of removed) this.messagesById.delete(r.messageId)
    }
  }

  private async hydrateHistoryFromDatabase() {
    if (this.hydratedFromDb) return
    this.hydratedFromDb = true
    const db = (this.ctx as any).database
    if (!db?.get) return
    const entries = await db.get('interlude_script_entry', {}, {
      sort: { id: 'asc' },
      limit: 600,
    }) as any[]
    const participants = await db.get('interlude_participant', {}) as any[]
    const participantUserMap = new Map<string, { userId: string; name: string }>()
    for (const p of participants) {
      participantUserMap.set(String(p.id), {
        userId: normalizeAccountId(p.userId),
        name: String(p.displayName || p.name || p.userId || 'User'),
      })
    }
    const charPresence = await this.buildCharacterPresence()
    for (const row of entries) {
      const kind = String(row.kind || '')
      if (kind !== 'user-message' && kind !== 'character-message') continue
      const meta = (row.metadata && typeof row.metadata === 'object') ? row.metadata : {}
      const createdAt = row.occurredAt instanceof Date ? row.occurredAt.toISOString() : new Date(row.occurredAt || Date.now()).toISOString()

      const part = row.participantId ? participantUserMap.get(String(row.participantId)) : undefined
      const userId = part?.userId || normalizeAccountId(meta.userId || 'owner')
      if (!userId) continue
      const conversationId = `private:${userId}`
      const isUser = kind === 'user-message'
      const msgId = String(meta.messageId || `db-${row.id}`)
      if (this.messagesById.has(msgId)) continue
      const uProf = this.userProfiles.get(userId)
      const msg: NativeChatMessage = {
        seq: ++this.seq,
        messageId: msgId,
        conversationId,
        conversationKind: 'private',
        senderRole: isUser ? 'user' : 'character',
        senderId: isUser ? userId : this.selfId,
        senderName: isUser ? (uProf?.userName || part?.name || userId) : charPresence.characterName,
        ...(isUser && uProf?.avatarUrl ? { senderAvatar: uProf.avatarUrl } : {}),
        ...(!isUser && charPresence.avatarUrl ? { senderAvatar: charPresence.avatarUrl } : {}),
        content: String(row.content || ''),
        createdAt,
      }
      this.storeMessage(msg)
    }
  }

  // ── Native Moments (QQ 空间说说动态流) ────────────────────────────────

  private async activeStory(): Promise<any | undefined> {
    const stories = (await (this.ctx as any).database?.get?.('interlude_story', {}).catch((): any[] => [])) ?? []
    return stories.find((s: any) => s.status === 'active') ?? stories[0]
  }

  private async ensureStoryForUser(userId: string, userName: string): Promise<any | undefined> {
    let story = await this.activeStory()
    if (story) return story
    // Auto-create canonical story if runtime.autoCreate is on
    if ((this.service as any).config?.runtime?.autoCreate) {
      const session = this.bot.session({
        type: 'message',
        selfId: this.selfId,
        platform: HDSI_NATIVE_PLATFORM,
        user: { id: userId, name: userName },
        channel: { id: `private:${userId}`, type: Universal.Channel.Type.DIRECT },
      }) as Session
      story = await (this.service as any).createStory?.(session)
    }
    return story
  }

  async listMoments(limit = 50): Promise<NativeMomentPost[]> {
    const db = (this.ctx as any).database
    if (!db?.get) return []
    const story = await this.activeStory()
    const query = story ? { storyId: story.id } : {}
    const rows = (await db.get('interlude_moment_post', query, {
      sort: { createdAt: 'desc' },
      limit: Math.min(100, Math.max(1, limit)),
    }).catch((): any[] => [])) as MomentPostRow[]

    const charPresence = await this.buildCharacterPresence()
    const userMap = new Map<string, { name: string; avatar?: string }>()
    for (const [uid, meta] of this.userProfiles.entries()) {
      userMap.set(uid, { name: meta.userName, avatar: meta.avatarUrl })
    }

    return rows
      .filter(r => !(r.authorRole === 'character' && r.visibility === 'private'))
      .map(r => momentRowToProtocol(r, {
        characterName: charPresence.characterName,
        characterAvatar: charPresence.avatarUrl,
        userNames: userMap,
      }))
  }

  async publishCharacterMoment(
    storyId: string,
    input: { content: string; images?: NativeAttachment[]; visibility?: NativeMomentVisibility },
    now = new Date(),
  ): Promise<NativeMomentPost | undefined> {
    const text = String(input.content ?? '').trim()
    if (!text) return undefined
    const db = (this.ctx as any).database
    if (!db?.create) return undefined

    const charPresence = await this.buildCharacterPresence()
    const postId = `mom-${now.getTime()}-${randomUUID().slice(0, 6)}`
    const visibility: NativeMomentVisibility = input.visibility || 'friends'

    const row: MomentPostRow = {
      postId,
      storyId,
      authorRole: 'character',
      authorId: this.selfId,
      authorName: charPresence.characterName,
      authorAvatar: charPresence.avatarUrl || '',
      content: text,
      images: Array.isArray(input.images) ? input.images : [],
      visibility,
      likes: [],
      comments: [],
      createdAt: now,
      updatedAt: now,
    }
    await db.create('interlude_moment_post', row)

    // Record in HDSI script ledger so she remembers publishing it
    await runStorySerialized(this.service, storyId, async () => {
      await (this.service as any).appendEntry?.(storyId, {
        kind: 'character-platform-action',
        actor: 'character',
        content: `[空间动态] 她发表了空间说说（postId=${postId}，${visibilityLabel(visibility)}）：${text.slice(0, 160)}`,
        occurredAt: now.toISOString(),
        metadata: { platform: HDSI_NATIVE_PLATFORM, action: 'moment-post', postId, visibility },
      }, now)
    })

    const post = momentRowToProtocol(row, {
      characterName: charPresence.characterName,
      characterAvatar: charPresence.avatarUrl,
    })
    if (visibility !== 'private') {
      this.broadcastAll({ type: 'moment-created', post })
    }
    return post
  }

  async interactCharacterOnMoment(
    storyId: string,
    action: 'like' | 'comment',
    postId: string,
    commentText?: string,
    now = new Date(),
  ): Promise<boolean> {
    const db = (this.ctx as any).database
    if (!db?.get || !db?.set) return false
    const [row] = (await db.get('interlude_moment_post', { postId, storyId })) as MomentPostRow[]
    if (!row) return false

    const charPresence = await this.buildCharacterPresence()

    if (action === 'like') {
      const likes = Array.isArray(row.likes) ? [...row.likes] : []
      if (likes.some(l => l.userId === this.selfId)) return false
      likes.push({
        userId: this.selfId,
        userName: charPresence.characterName,
        ...(charPresence.avatarUrl ? { avatarUrl: charPresence.avatarUrl } : {}),
        createdAt: now.toISOString(),
      })
      await db.set('interlude_moment_post', { postId }, { likes, updatedAt: now })
      row.likes = likes
      await runStorySerialized(this.service, storyId, async () => {
        await (this.service as any).appendEntry?.(storyId, {
          kind: 'character-platform-action',
          actor: 'character',
          content: `[空间动态] 她给 ${row.authorName} 的说说（postId=${postId}）点了赞。`,
          occurredAt: now.toISOString(),
          metadata: { platform: HDSI_NATIVE_PLATFORM, action: 'moment-like', postId },
        }, now)
      })
    } else if (action === 'comment' && commentText?.trim()) {
      const comments = Array.isArray(row.comments) ? [...row.comments] : []
      const latest = comments.at(-1)
      if (latest?.authorRole === 'character' && latest.authorId === this.selfId) return false
      const newComment: NativeMomentComment = {
        commentId: `cmt-${now.getTime()}-${randomUUID().slice(0, 5)}`,
        authorRole: 'character',
        authorId: this.selfId,
        authorName: charPresence.characterName,
        ...(charPresence.avatarUrl ? { authorAvatar: charPresence.avatarUrl } : {}),
        content: commentText.trim().slice(0, 500),
        createdAt: now.toISOString(),
      }
      comments.push(newComment)
      await db.set('interlude_moment_post', { postId }, { comments, updatedAt: now })
      row.comments = comments
      await runStorySerialized(this.service, storyId, async () => {
        await (this.service as any).appendEntry?.(storyId, {
          kind: 'character-platform-action',
          actor: 'character',
          content: `[空间动态] 她评论了 ${row.authorName} 的说说（postId=${postId}）：${newComment.content.slice(0, 100)}`,
          occurredAt: now.toISOString(),
          metadata: { platform: HDSI_NATIVE_PLATFORM, action: 'moment-comment', postId },
        }, now)
      })
    } else return false

    const updated = momentRowToProtocol(row, {
      characterName: charPresence.characterName,
      characterAvatar: charPresence.avatarUrl,
    })
    if (updated.visibility !== 'private') this.broadcastAll({ type: 'moment-updated', post: updated })
    else if (updated.authorRole === 'user') this.broadcastToConversation(`private:${updated.authorId}`, { type: 'moment-updated', post: updated })
    return true
  }

  private registerHttpRoutes() {
    const server = (this.ctx as any).server
    if (!server?.get || !server?.post) return

    const setCors = (koaCtx: any) => {
      koaCtx.set('Access-Control-Allow-Origin', '*')
      koaCtx.set('Access-Control-Allow-Methods', 'GET, POST, OPTIONS')
      koaCtx.set('Access-Control-Allow-Headers', 'Content-Type, Authorization, X-Hdsi-Token, X-File-Name, X-Mime-Type, X-User-Id, X-Ttl-Ms, X-Masked, X-Duration-Ms')
    }

    server.options?.(`${this.basePath}/(.*)`, async (koaCtx: any) => {
      setCors(koaCtx)
      koaCtx.status = 204
    })

    server.get(`${this.basePath}/status`, async (koaCtx: any) => {
      setCors(koaCtx)
      const character = await this.buildCharacterPresence()
      koaCtx.type = 'application/json'
      koaCtx.body = JSON.stringify({
        ok: true,
        version: HDSI_PROTOCOL_VERSION,
        platform: HDSI_NATIVE_PLATFORM,
        selfId: this.selfId,
        wsPath: `${this.basePath}/ws`,
        character,
      })
    })

    server.get(`${this.basePath}/stickers`, async (koaCtx: any) => {
      setCors(koaCtx)
      const token = String(koaCtx.get('x-hdsi-token') || koaCtx.query?.token || '').trim()
      if (!this.verifyTokenOnly(token)) {
        koaCtx.status = 401
        koaCtx.body = { ok: false, error: 'unauthorized' }
        return
      }
      koaCtx.set('Cache-Control', 'no-store')
      koaCtx.body = this.stickerCatalogFrame()
    })

    server.get(`${this.basePath}/sticker/:assetId`, async (koaCtx: any) => {
      setCors(koaCtx)
      const asset = await this.resolveStickerBytes(String(koaCtx.params?.assetId || ''))
      if (!asset) {
        koaCtx.status = 404
        return
      }
      koaCtx.set('X-Content-Type-Options', 'nosniff')
      koaCtx.type = asset.mime
      koaCtx.body = asset.bytes
    })

    const uploadHandler = async (koaCtx: any) => {
      setCors(koaCtx)
      const token = String(koaCtx.get('x-hdsi-token') || koaCtx.query?.token || '').trim()
      if (!this.verifyTokenOnly(token)) {
        koaCtx.status = 401
        koaCtx.body = { ok: false, error: 'unauthorized' }
        return
      }
      const maxBytes = Math.max(1, Number(this.config.maxUploadSizeMB ?? 15)) * 1024 * 1024
      try {
        const chunks: Buffer[] = []
        let total = 0
        await new Promise<void>((resolveReq, rejectReq) => {
          koaCtx.req.on('data', (chunk: Buffer) => {
            total += chunk.length
            if (total > maxBytes) {
              rejectReq(new Error('payload-too-large'))
              return
            }
            chunks.push(chunk)
          })
          koaCtx.req.on('end', () => resolveReq())
          koaCtx.req.on('error', rejectReq)
        })
        const bytes = Buffer.concat(chunks)
        if (!bytes.length) {
          koaCtx.status = 400
          koaCtx.body = { ok: false, error: 'empty-file' }
          return
        }
        const rawMime = String(koaCtx.get('x-mime-type') || koaCtx.get('content-type') || 'application/octet-stream').split(';')[0].trim().toLowerCase()
        const rawName = decodeURIComponent(String(koaCtx.get('x-file-name') || 'upload'))
        const hash = createHash('sha1').update(bytes).digest('hex').slice(0, 16)
        const ext = inferExtension(rawMime, rawName)
        const id = `${Date.now()}-${hash}${ext}`
        const filePath = resolve(this.mediaRoot, id)
        await writeFile(filePath, bytes)

        const kind: 'image' | 'audio' | 'file' = rawMime.startsWith('image/')
          ? 'image'
          : rawMime.startsWith('audio/')
            ? 'audio'
            : 'file'
        const requestedDuration = Number(koaCtx.get('x-duration-ms'))
        const durationMs = kind === 'audio' && Number.isFinite(requestedDuration)
          ? Math.min(600_000, Math.max(0, Math.round(requestedDuration))) : 0
        const meta: StoredMediaMeta = {
          id,
          filePath,
          mime: rawMime,
          name: rawName,
          size: bytes.length,
          kind,
          ...(durationMs ? { durationMs } : {}),
        }
        this.mediaStore.set(id, meta)
        const attachment: NativeAttachment = {
          id,
          kind,
          url: `${this.basePath}/media/${encodeURIComponent(id)}`,
          mime: rawMime,
          name: rawName,
          size: bytes.length,
          ...(meta.durationMs ? { durationMs: meta.durationMs } : {}),
        }
        koaCtx.type = 'application/json'
        koaCtx.body = JSON.stringify({ ok: true, attachment, internalRef: `hdsi-media:${id}` })
      } catch (err: any) {
        koaCtx.status = String(err?.message).includes('payload-too-large') ? 413 : 500
        koaCtx.body = { ok: false, error: String(err?.message || err) }
      }
    }
    ;(uploadHandler as any)[Symbol.for('noParseBody')] = true
    server.post(`${this.basePath}/upload`, uploadHandler)

    const ephemeralUploadHandler = async (koaCtx: any) => {
      setCors(koaCtx)
      koaCtx.set('Cache-Control', 'no-store')
      const token = String(koaCtx.get('x-hdsi-token') || koaCtx.query?.token || '').trim()
      if (!this.verifyTokenOnly(token)) {
        koaCtx.status = 401
        koaCtx.body = { ok: false, error: 'unauthorized' }
        return
      }

      const req: IncomingMessage = koaCtx.req
      const chunks: Buffer[] = []
      let size = 0
      try {
        for await (const chunk of req.iterator({ destroyOnReturn: false })) {
          size += chunk.length
          if (size > MAX_EPHEMERAL_UPLOAD_BYTES) break
          chunks.push(chunk)
        }
      } catch {
        koaCtx.status = 400
        koaCtx.body = { ok: false, error: 'invalid-body' }
        return
      }
      if (size > MAX_EPHEMERAL_UPLOAD_BYTES) {
        req.resume()
        koaCtx.status = 413
        koaCtx.body = { ok: false, error: 'payload-too-large' }
        return
      }
      if (!size) {
        koaCtx.status = 400
        koaCtx.body = { ok: false, error: 'empty-file' }
        return
      }
      if (this.disposed) {
        koaCtx.status = 503
        koaCtx.body = { ok: false, error: 'gateway-disposed' }
        return
      }

      const rawTtl = koaCtx.get('x-ttl-ms').trim()
      const requestedTtl = Number(rawTtl)
      const ttlMs = rawTtl && Number.isFinite(requestedTtl)
        ? Math.max(5_000, Math.min(120_000, Math.trunc(requestedTtl)))
        : DEFAULT_EPHEMERAL_TTL_MS
      const mime = String(koaCtx.get('x-mime-type') || koaCtx.get('content-type') || 'application/octet-stream').split(';')[0].trim().toLowerCase()
      const userId = normalizeAccountId(koaCtx.get('x-user-id')) || undefined
      const masked = ['1', 'true'].includes(koaCtx.get('x-masked'))
      const ephemeralId = randomUUID()
      const createdAt = Date.now()
      const expiresAt = createdAt + ttlMs
      let { totalBytes } = this.ephemeralStats()
      for (const [id, entry] of this.ephemeralStore) {
        if (this.ephemeralStore.size < MAX_EPHEMERAL_ENTRIES && totalBytes + size <= MAX_EPHEMERAL_STORE_BYTES) break
        this.ephemeralStore.delete(id)
        totalBytes -= entry.size
      }
      const bytes = Buffer.concat(chunks, size)
      this.ephemeralStore.set(ephemeralId, { ephemeralId, bytes, mime, size, createdAt, expiresAt, userId, masked })
      koaCtx.body = { ok: true, ephemeralId, expiresAt: new Date(expiresAt).toISOString(), size }
    }
    ;(ephemeralUploadHandler as any)[Symbol.for('noParseBody')] = true
    server.post(`${this.basePath}/ephemeral-observation`, ephemeralUploadHandler)

    server.get(`${this.basePath}/media/:id`, async (koaCtx: any) => {
      setCors(koaCtx)
      const id = String(koaCtx.params?.id || '')
      const resolved = await this.resolveMediaBytes(id)
      if (!resolved) {
        koaCtx.status = 404
        return
      }
      koaCtx.type = resolved.mime
      koaCtx.set('Cache-Control', 'private, max-age=3600')
      koaCtx.body = resolved.bytes
    })
  }

  private registerWsRoute() {
    const server = (this.ctx as any).server
    if (!server?.ws) return

    const layer = server.ws(`${this.basePath}/ws`, (socket: any, _req: IncomingMessage) => {
      let authedClient: ConnectedClient | undefined

      const send = (frame: NativeServerFrame) => {
        try {
          if (socket.readyState === 1) {
            socket.send(JSON.stringify(frame))
          }
        } catch {}
      }

      socket.on('message', async (raw: Buffer | string) => {
        if (this.disposed) return
        let frame: NativeClientFrame
        try {
          frame = JSON.parse(typeof raw === 'string' ? raw : raw.toString('utf8'))
        } catch {
          send({ type: 'error', code: 'invalid-json', message: 'Invalid JSON frame' })
          return
        }
        if (!frame || typeof frame.type !== 'string') return

        if (frame.type === 'ping') {
          send({ type: 'pong', ts: frame.ts, serverTime: new Date().toISOString() })
          return
        }

        if (frame.type === 'auth') {
          const authOutcome = this.authenticateUser(frame.userId, frame.userName, frame.token)
          if (authOutcome.ok === false) {
            send({ type: 'auth-error', reason: authOutcome.reason })
            return
          }
          const savedProf = this.userProfiles.get(authOutcome.userId)
          const mergedName = frame.userName?.trim() || savedProf?.userName || authOutcome.userName
          const mergedAvatar = frame.avatarUrl?.trim() || savedProf?.avatarUrl
          const mergedSig = frame.signature !== undefined ? frame.signature : savedProf?.signature

          this.userProfiles.set(authOutcome.userId, {
            userName: mergedName,
            ...(mergedAvatar ? { avatarUrl: mergedAvatar } : {}),
            ...(mergedSig !== undefined ? { signature: mergedSig } : {}),
          })
          void this.savePersistedUserProfiles()

          if (authedClient) this.removeConnectedClient(authedClient)
          const clientId = randomUUID()
          authedClient = {
            id: clientId,
            socket,
            userId: authOutcome.userId,
            userName: mergedName,
            avatarUrl: mergedAvatar,
            signature: mergedSig,
            deviceId: frame.deviceId,
          }
          this.clients.set(clientId, authedClient)
          if (this.bot && this.bot.status !== Universal.Status.ONLINE) {
            this.bot.online()
          }
          const character = await this.buildCharacterPresence(authOutcome.userId)
          const conversations = await this.buildConversationsForUser(authOutcome.userId, character)
          const moments = await this.listMoments(50)
          send({
            type: 'auth-ok',
            version: HDSI_PROTOCOL_VERSION,
            user: {
              userId: authOutcome.userId,
              userName: mergedName,
              ...(mergedAvatar ? { avatarUrl: mergedAvatar } : {}),
              ...(mergedSig !== undefined ? { signature: mergedSig } : {}),
              personId: authOutcome.personId,
            },
            character,
            conversations,
            moments,
            latestSeq: this.seq,
          })
          if (this.observationPolicy) send(this.observationPolicy)
          return
        }

        if (!authedClient) {
          send({ type: 'error', code: 'unauthenticated', message: 'Send auth frame first' })
          return
        }

        if (frame.type === 'observation-state-report') {
          const state = frame.state
          if (typeof state?.enabled === 'boolean' && typeof state.paused === 'boolean'
            && typeof state.cameraAuthorized === 'boolean' && typeof state.screenAuthorized === 'boolean'
            && typeof state.updatedAt === 'string') {
            authedClient.observationState = state
            authedClient.observationStateOrder = ++this.observationStateOrder
          }
          return
        }

        if (frame.type === 'observation-response') {
          const response = frame.response
          const pending = this.pendingObservations.get(response?.requestId)
          if (pending?.clientId === authedClient.id) {
            if (response.status !== 'ready') this.releaseObservationFrameRefs(response.frames, authedClient.userId)
            pending.finish(response)
          } else {
            this.releaseObservationFrameRefs(response?.frames, authedClient.userId)
          }
          return
        }

        if (frame.type === 'observation-push-snapshot') {
          await this.handleManualSnapshot(authedClient.userId, frame, send)
          return
        }

        if (frame.type === 'update-user-profile') {
          const prev = this.userProfiles.get(authedClient.userId) ?? { userName: authedClient.userName }
          const nextName = frame.userName !== undefined ? (frame.userName.trim() || authedClient.userId) : prev.userName
          const nextAvatar = frame.avatarUrl !== undefined ? (frame.avatarUrl.trim() || undefined) : prev.avatarUrl
          const nextSig = frame.signature !== undefined ? frame.signature.trim() : prev.signature

          const updatedMeta: UserProfileMeta = {
            userName: nextName,
            ...(nextAvatar ? { avatarUrl: nextAvatar } : {}),
            ...(nextSig !== undefined ? { signature: nextSig } : {}),
          }
          this.userProfiles.set(authedClient.userId, updatedMeta)
          await this.savePersistedUserProfiles()

          for (const c of this.clients.values()) {
            if (c.userId === authedClient.userId) {
              c.userName = nextName
              c.avatarUrl = nextAvatar
              c.signature = nextSig
            }
          }

          // Also sync participant displayName in DB if story exists
          const db = (this.ctx as any).database
          if (db?.set) {
            await db.set('interlude_participant', { userId: authedClient.userId }, { displayName: nextName }).catch((): undefined => undefined)
          }

          const identity: NativeUserIdentity = {
            userId: authedClient.userId,
            userName: nextName,
            ...(nextAvatar ? { avatarUrl: nextAvatar } : {}),
            ...(nextSig !== undefined ? { signature: nextSig } : {}),
          }
          this.broadcastToConversation(`private:${authedClient.userId}`, {
            type: 'user-profile-updated',
            user: identity,
          })
          return
        }

        if (frame.type === 'request-presence') {
          const character = await this.buildCharacterPresence(authedClient.userId)
          send({ type: 'presence-update', character })
          return
        }

        if (frame.type === 'sync-moments') {
          const moments = await this.listMoments(frame.limit ?? 50)
          send({ type: 'moments-batch', moments })
          return
        }

        if (frame.type === 'publish-moment') {
          await this.handleUserPublishMoment(authedClient, frame, send)
          return
        }

        if (frame.type === 'toggle-moment-like') {
          await this.handleUserToggleMomentLike(authedClient, frame.postId)
          return
        }

        if (frame.type === 'comment-moment') {
          await this.handleUserCommentMoment(authedClient, frame.postId, frame.content, frame.replyToName)
          return
        }

        if (frame.type === 'delete-moment') {
          await this.handleUserDeleteMoment(authedClient, frame.postId)
          return
        }

        if (frame.type === 'sync-history') {
          const convId = `private:${authedClient.userId}`
          const all = this.messagesByConv.get(convId) ?? []
          const limit = Math.min(200, Math.max(1, Number(frame.limit ?? 80)))
          let slice = all
          if (typeof frame.afterSeq === 'number') {
            slice = all.filter(m => m.seq > frame.afterSeq!)
          } else if (typeof frame.beforeSeq === 'number') {
            const older = all.filter(m => m.seq < frame.beforeSeq!)
            slice = older.slice(-limit)
          } else {
            slice = all.slice(-limit)
          }
          send({
            type: 'history-batch',
            conversationId: convId,
            messages: slice,
            hasMore: all.length > slice.length,
          })
          return
        }

        if (frame.type === 'react-message') {
          const target = this.messagesById.get(frame.messageId)
          if (target) {
            const reactions = target.reactions ?? (target.reactions = [])
            const existingIdx = reactions.findIndex(r => r.userId === authedClient!.userId && r.reaction === frame.reaction)
            if (existingIdx >= 0) reactions.splice(existingIdx, 1)
            else reactions.push({
              userId: authedClient.userId,
              userName: authedClient.userName,
              reaction: frame.reaction,
              createdAt: new Date().toISOString(),
            })
            this.broadcastToConversation(target.conversationId, {
              type: 'message-updated',
              message: target,
            })
          }
          return
        }

        if (frame.type === 'send-message') {
          await this.handleClientInboundMessage(authedClient, frame, send)
        } else if (frame.type === 'list-stickers') {
          send(this.stickerCatalogFrame())
        } else if (frame.type === 'save-sticker') {
          const saving = this.stickerSaveQueue.then(() => this.saveSticker(frame))
          this.stickerSaveQueue = saving.catch(() => {})
          try {
            await saving
          } catch {
            send({ type: 'error', code: 'save-sticker-failed', message: '保存表情包失败，请确认图片格式、大小和表情包库设置' })
          }
        }
      })

      socket.on('close', () => {
        if (authedClient) {
          this.removeConnectedClient(authedClient)
          authedClient = undefined
        }
      })
    })

    this.ctx.on('dispose', () => {
      layer?.close?.()
    })
  }

  private async handleManualSnapshot(userId: string, frame: ManualSnapshot, send: (frame: NativeServerFrame) => void) {
    const handler = this.manualSnapshotHandler
    const ack: Extract<NativeServerFrame, { type: 'observation-ack' }> = {
      type: 'observation-ack', status: handler ? 'dropped' : 'disabled', at: '',
    }
    if (handler) {
      if (Array.isArray(frame.frames) && frame.frames.every(ref => typeof ref?.ephemeralId === 'string')) {
        try {
          const result = await handler(userId, frame)
          ack.status = result.accepted ? 'accepted' : 'dropped'
          ack.observationId = result.observationId
          ack.message = result.message
        } catch {
          ack.message = 'snapshot-handler-failed'
        }
      } else {
        ack.message = 'invalid-snapshot-frames'
      }
    }
    if (ack.status !== 'accepted') this.releaseObservationFrameRefs(frame.frames, userId)
    send({ ...ack, at: new Date().toISOString() })
  }

  private async handleUserPublishMoment(
    client: ConnectedClient,
    frame: Extract<NativeClientFrame, { type: 'publish-moment' }>,
    send: (f: NativeServerFrame) => void,
  ) {
    const content = String(frame.content ?? '').trim()
    const images = Array.isArray(frame.images) ? frame.images : []
    if (!content && !images.length) {
      send({ type: 'error', code: 'empty-moment', message: '说说内容不能为空' })
      return
    }
    const db = (this.ctx as any).database
    if (!db?.create) return

    const story = await this.ensureStoryForUser(client.userId, client.userName)
    const storyId = story?.id || `character:${HDSI_NATIVE_PLATFORM}:${this.selfId}`
    const now = new Date()
    const postId = `mom-${now.getTime()}-${randomUUID().slice(0, 6)}`
    const visibility: NativeMomentVisibility = frame.visibility || 'friends'

    const row: MomentPostRow = {
      postId,
      storyId,
      authorRole: 'user',
      authorId: client.userId,
      authorName: client.userName,
      authorAvatar: client.avatarUrl || '',
      content,
      images,
      visibility,
      likes: [],
      comments: [],
      createdAt: now,
      updatedAt: now,
    }
    await db.create('interlude_moment_post', row)

    // Write into HDSI script as [好友动态] (if visible to character) so she naturally perceives it!
    if (story && visibility !== 'private') {
      const imgHint = images.length ? ` [配图${images.length}张]` : ''
      await (this.service as any).serial?.(story.id, async () => {
        await (this.service as any).appendEntry?.(story.id, {
          kind: 'friend-feed',
          actor: 'system',
          content: `[好友动态] ${client.userName}发布了空间说说（postId=${postId}）：${content.slice(0, 160)}${imgHint}`,
          occurredAt: now.toISOString(),
          metadata: {
            platform: HDSI_NATIVE_PLATFORM,
            momentPostId: postId,
            authorId: client.userId,
            authorName: client.userName,
            imageCount: images.length,
          },
        }, now)
      })
    }

    const post = momentRowToProtocol(row)
    this.broadcastAll({ type: 'moment-created', post })
  }

  private async handleUserToggleMomentLike(client: ConnectedClient, postId: string) {
    const db = (this.ctx as any).database
    if (!db?.get || !db?.set) return
    const [row] = (await db.get('interlude_moment_post', { postId }).catch((): any[] => [])) as MomentPostRow[]
    if (!row) return

    const now = new Date()
    const likes = Array.isArray(row.likes) ? [...row.likes] : []
    const idx = likes.findIndex(l => l.userId === client.userId)
    let added = false
    if (idx >= 0) {
      likes.splice(idx, 1)
    } else {
      likes.push({
        userId: client.userId,
        userName: client.userName,
        ...(client.avatarUrl ? { avatarUrl: client.avatarUrl } : {}),
        createdAt: now.toISOString(),
      })
      added = true
    }
    await db.set('interlude_moment_post', { postId }, { likes, updatedAt: now })
    row.likes = likes

    // If user liked the character's post, record [空间动态] evidence
    if (added && row.authorRole === 'character' && row.storyId) {
      const story = await this.activeStory()
      if (story && story.id === row.storyId) {
        const excerpt = row.content.slice(0, 36)
        await (this.service as any).serial?.(story.id, async () => {
          await (this.service as any).appendEntry?.(story.id, {
            kind: 'friend-feed',
            actor: 'system',
            content: `[空间动态] ${client.userName}给她的说说「${excerpt}」（postId=${postId}）点了赞。`,
            occurredAt: now.toISOString(),
            metadata: { platform: HDSI_NATIVE_PLATFORM, momentPostId: postId, action: 'user-like' },
          }, now)
        })
      }
    }

    const charPresence = await this.buildCharacterPresence()
    const updated = momentRowToProtocol(row, {
      characterName: charPresence.characterName,
      characterAvatar: charPresence.avatarUrl,
    })
    this.broadcastAll({ type: 'moment-updated', post: updated })
  }

  private async handleUserCommentMoment(client: ConnectedClient, postId: string, rawContent: string, replyToName?: string) {
    const content = String(rawContent ?? '').trim()
    if (!content) return
    const db = (this.ctx as any).database
    if (!db?.get || !db?.set) return
    const [row] = (await db.get('interlude_moment_post', { postId }).catch((): any[] => [])) as MomentPostRow[]
    if (!row) return

    const now = new Date()
    const comments = Array.isArray(row.comments) ? [...row.comments] : []
    const comment: NativeMomentComment = {
      commentId: `cmt-${now.getTime()}-${randomUUID().slice(0, 5)}`,
      authorRole: 'user',
      authorId: client.userId,
      authorName: client.userName,
      ...(client.avatarUrl ? { authorAvatar: client.avatarUrl } : {}),
      ...(replyToName ? { replyToName } : {}),
      content: content.slice(0, 500),
      createdAt: now.toISOString(),
    }
    comments.push(comment)
    await db.set('interlude_moment_post', { postId }, { comments, updatedAt: now })
    row.comments = comments

    if (row.storyId) {
      const story = await this.activeStory()
      if (story && story.id === row.storyId) {
        const excerpt = row.content.slice(0, 36)
        const targetDesc = row.authorRole === 'character' ? `她的说说「${excerpt}」` : `${row.authorName}的说说「${excerpt}」`
        await (this.service as any).serial?.(story.id, async () => {
          await (this.service as any).appendEntry?.(story.id, {
            kind: 'friend-feed',
            actor: 'system',
            content: `[空间动态] ${client.userName}评论了${targetDesc}（postId=${postId}）：${comment.content.slice(0, 100)}`,
            occurredAt: now.toISOString(),
            metadata: { platform: HDSI_NATIVE_PLATFORM, momentPostId: postId, action: 'user-comment' },
          }, now)
        })
      }
    }

    const charPresence = await this.buildCharacterPresence()
    const updated = momentRowToProtocol(row, {
      characterName: charPresence.characterName,
      characterAvatar: charPresence.avatarUrl,
    })
    this.broadcastAll({ type: 'moment-updated', post: updated })
  }

  private async handleUserDeleteMoment(client: ConnectedClient, postId: string) {
    const db = (this.ctx as any).database
    if (!db?.get || !db?.remove) return
    const [row] = (await db.get('interlude_moment_post', { postId }).catch((): any[] => [])) as MomentPostRow[]
    if (!row || row.authorId !== client.userId) return
    await db.remove('interlude_moment_post', { postId })
    this.broadcastAll({ type: 'moment-deleted', postId })
  }

  private verifyTokenOnly(token: string): boolean {
    const globalToken = String(this.config.authToken || '').trim()
    if (!globalToken) return true
    if (token === globalToken) return true
    return (this.config.users ?? []).some(u => u.enabled !== false && u.token?.trim() === token)
  }

  private authenticateUser(
    rawUserId: string,
    rawUserName: string | undefined,
    rawToken: string | undefined,
  ): { ok: true; userId: string; userName: string; personId?: string } | { ok: false; reason: string } {
    const userId = normalizeAccountId(rawUserId)
    if (!userId) return { ok: false, reason: '用户 ID 不能为空' }

    const configuredUsers = (this.config.users ?? []).filter(u => u.enabled !== false && normalizeAccountId(u.userId))
    const matchedRule = configuredUsers.find(u => normalizeAccountId(u.userId) === userId)

    if (configuredUsers.length > 0 && !this.config.allowAnonymous && !matchedRule) {
      return { ok: false, reason: `用户 ${userId} 未在 HDSI 原生客户端用户名单中授权` }
    }

    const token = String(rawToken || '').trim()
    const ruleToken = String(matchedRule?.token || '').trim()
    const globalToken = String(this.config.authToken || '').trim()

    if (ruleToken) {
      if (token !== ruleToken && (!globalToken || token !== globalToken)) {
        return { ok: false, reason: '用户专属访问令牌（Token）校验失败' }
      }
    } else if (globalToken && token !== globalToken) {
      return { ok: false, reason: '网关访问令牌（Token）校验失败' }
    }

    const userName = String(matchedRule?.label || rawUserName || userId).trim() || userId
    return {
      ok: true,
      userId,
      userName,
      ...(matchedRule?.personId ? { personId: matchedRule.personId } : {}),
    }
  }

  private async buildConversationsForUser(userId: string, character: NativeCharacterPresence): Promise<NativeConversationSummary[]> {
    const privId = `private:${userId}`
    const privMsgs = this.messagesByConv.get(privId) ?? []
    return [
      {
        conversationId: privId,
        kind: 'private',
        title: character.characterName,
        ...(character.avatarUrl ? { avatarUrl: character.avatarUrl } : {}),
        ...(character.signature ? { signature: character.signature } : {}),
        subtitle: character.signature || '',
        lastMessage: privMsgs[privMsgs.length - 1],
      },
    ]
  }

  private async handleClientInboundMessage(
    client: ConnectedClient,
    frame: Extract<NativeClientFrame, { type: 'send-message' }>,
    send: (f: NativeServerFrame) => void,
  ) {
    const text = String(frame.content ?? '').trim()
    const attachments = Array.isArray(frame.attachments) ? frame.attachments : []
    if (!text && !attachments.length && !frame.nativeFace) {
      send({ type: 'error', code: 'empty-message', message: '消息内容不能为空', clientMsgId: frame.clientMsgId })
      return
    }

    const conversationId = `private:${client.userId}`
    const now = new Date()
    const messageId = `usr-${now.getTime()}-${++this.seq}`
    const quote = frame.quoteMessageId ? this.buildQuoteInfo(frame.quoteMessageId) : undefined

    const displayContent = text || (frame.nativeFace ? NATIVE_FACE_EMOJI_MAP[frame.nativeFace] : '')

    const userMsg: NativeChatMessage = {
      seq: this.seq,
      messageId,
      conversationId,
      conversationKind: 'private',
      senderRole: 'user',
      senderId: client.userId,
      senderName: client.userName,
      ...(client.avatarUrl ? { senderAvatar: client.avatarUrl } : {}),
      content: displayContent,
      ...(attachments.length ? { attachments } : {}),
      ...(frame.nativeFace ? { nativeFace: frame.nativeFace } : {}),
      ...(quote ? { quote } : {}),
      createdAt: now.toISOString(),
    }

    this.storeMessage(userMsg)
    send({
      type: 'message-ack',
      clientMsgId: frame.clientMsgId,
      message: userMsg,
    })
    this.broadcastToConversation(conversationId, {
      type: 'message-created',
      message: userMsg,
    }, client.id)

    const koishiContentParts: string[] = []
    if (quote) {
      koishiContentParts.push(`<quote id="${quote.messageId}"/>`)
    }
    if (displayContent) {
      koishiContentParts.push(h.escape(displayContent))
    }
    for (const att of attachments) {
      const local = this.localAttachmentRef(att.url)
      const internalSrc = local?.kind === 'media' ? `hdsi-media:${local.id}`
        : local?.kind === 'sticker' ? `hdsi-media:sticker:${local.id}` : att.url
      if (att.kind === 'image' || att.kind === 'sticker') {
        koishiContentParts.push(`<img src="${h.escape(internalSrc)}"${att.kind === 'sticker' ? ' subType="1"' : ''}/>`)
      } else if (att.kind === 'audio') {
        koishiContentParts.push(`<audio src="${h.escape(internalSrc)}"/>`)
      } else {
        koishiContentParts.push(`<file src="${h.escape(internalSrc)}" name="${h.escape(att.name || 'file')}" size="${att.size || 0}"/>`)
      }
    }

    const rawKoishiContent = koishiContentParts.join('')
    const session = this.bot.session({
      type: 'message',
      timestamp: now.getTime(),
      selfId: this.selfId,
      platform: HDSI_NATIVE_PLATFORM,
      user: {
        id: client.userId,
        name: client.userName,
      },
      channel: {
        id: conversationId,
        type: Universal.Channel.Type.DIRECT,
      },
      message: {
        id: messageId,
        content: rawKoishiContent,
        elements: h.parse(rawKoishiContent),
        ...(quote ? {
          quote: {
            id: quote.messageId,
            content: quote.preview,
            user: { id: quote.senderId || '', name: quote.senderName || '' },
          },
        } : {}),
      },
    }) as Session

    session.content = rawKoishiContent
    session.type = 'message'
    session.messageId = messageId

    const trimmedCmdCheck = displayContent.trim()
    const isCommandLike = /^[!/.]?interlude(?:\s|$|\.)/i.test(trimmedCmdCheck)
      || /^[!/.]?(?:help|status|timer|usage)\b/i.test(trimmedCmdCheck)

    if (!isCommandLike) {
      this.setConversationTyping(conversationId, true)
    }

    this.bot.dispatch(session)

    if (isCommandLike) {
      this.setConversationTyping(conversationId, false)
    } else {
      setTimeout(() => {
        const storyActive = Array.from((this.service as any).turnEngine?.turns?.values?.() ?? []).length > 0
          || ((this.service as any).turnEngine?.narrating?.size ?? 0) > 0
        if (!storyActive) {
          this.setConversationTyping(conversationId, false)
        }
      }, 1500)
    }
  }

  async buildCharacterPresence(forUserId?: string): Promise<NativeCharacterPresence> {
    const active = await this.activeStory()
    const convId = forUserId ? `private:${forUserId}` : undefined
    const typing = convId ? (this.typingByConv.get(convId) === true || this.isNarratingForStory(active?.id)) : this.isNarratingForStory(active?.id)
    const avatarUrl = this.characterAvatarFromConfig(active)
    const signature = this.characterSignatureFromConfig(active)

    if (!active) {
      return {
        characterName: this.characterDisplayName(),
        ...(avatarUrl ? { avatarUrl } : {}),
        ...(signature ? { signature } : {}),
        selfId: this.selfId,
        typing,
        online: true,
      }
    }

    return {
      characterName: active.setting?.character?.name || this.characterDisplayName(),
      ...(avatarUrl ? { avatarUrl } : {}),
      ...(signature ? { signature } : {}),
      selfId: this.selfId,
      storyId: active.id,
      storyStatus: active.status,
      location: active.state?.scene?.location || active.setting?.location || undefined,
      activity: active.state?.scene?.activity || undefined,
      focus: active.state?.focus?.summary || undefined,
      rhythm: active.state?.lifeRhythm?.pace || undefined,
      cursorLocal: active.narrativeCursorAt ? active.narrativeCursorAt.toISOString() : undefined,
      typing,
      online: true,
    }
  }

  private isNarratingForStory(storyId: string | undefined): boolean {
    if (!storyId) return false
    const narrating = (this.service as any).turnEngine?.narrating as Set<string> | undefined
    return narrating?.has(storyId) === true
  }

  async broadcastPresenceNow() {
    const presence = await this.buildCharacterPresence()
    this.lastPresenceJson = JSON.stringify(presence)
    this.broadcastAll({ type: 'presence-update', character: presence })
  }

  private async broadcastPresenceIfChanged() {
    if (!this.clients.size) return
    const presence = await this.buildCharacterPresence()
    const serialized = JSON.stringify(presence)
    if (serialized === this.lastPresenceJson) return
    this.lastPresenceJson = serialized
    this.broadcastAll({ type: 'presence-update', character: presence })
  }

  private broadcastAll(frame: NativeServerFrame) {
    const raw = JSON.stringify(frame)
    for (const client of this.clients.values()) {
      try {
        if (client.socket.readyState === 1) {
          client.socket.send(raw)
        }
      } catch {}
    }
  }

  private broadcastToConversation(conversationId: string, frame: NativeServerFrame, excludeClientId?: string) {
    const targetUserId = conversationId.slice('private:'.length)
    const raw = JSON.stringify(frame)
    for (const client of this.clients.values()) {
      if (excludeClientId && client.id === excludeClientId) continue
      if (client.userId !== targetUserId) continue
      try {
        if (client.socket.readyState === 1) {
          client.socket.send(raw)
        }
      } catch {}
    }
  }
}
