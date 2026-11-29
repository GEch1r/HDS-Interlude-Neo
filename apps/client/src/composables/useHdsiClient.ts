import { computed, onScopeDispose, reactive, ref, watch } from 'vue'
import {
  HDSI_PROTOCOL_VERSION,
  NATIVE_FACE_EMOJI_MAP,
  NATIVE_REACTION_EMOJI_MAP,
  type NativeAttachment,
  type NativeCharacterPresence,
  type NativeChatMessage,
  type NativeClientFrame,
  type NativeConversationSummary,
  type NativeFaceSemantic,
  type NativeMomentPost,
  type NativeMomentVisibility,
  type NativeReactionName,
  type NativeServerFrame,
  type NativeUserIdentity,
} from '@hdsi/protocol'
import { useEnvironmentObservation } from './useEnvironmentObservation'
import { useBackgroundRuntime } from './useBackgroundRuntime'

export interface ConnectionProfile {
  serverUrl: string
  gatewayPath: string
  userId: string
  userName: string
  userSignature: string
  userAvatar: string
  token: string
}

const STORAGE_KEY = 'hdsi_neo_connection_v2'

interface ObservationConnection {
  socket: WebSocket
  httpBase: string
  userId: string
  token: string
  abort: AbortController
}

function loadSavedProfile(): ConnectionProfile {
  try {
    const raw = localStorage.getItem(STORAGE_KEY) || localStorage.getItem('hdsi_neo_connection_v1')
    if (raw) {
      const parsed = JSON.parse(raw)
      return {
        serverUrl: parsed.serverUrl || 'http://127.0.0.1:5140',
        gatewayPath: parsed.gatewayPath || '/hdsi-gateway',
        userId: parsed.userId || 'owner',
        userName: parsed.userName || '',
        userSignature: parsed.userSignature ?? '',
        userAvatar: parsed.userAvatar || '',
        token: parsed.token || '',
      }
    }
  } catch {}
  return {
    serverUrl: 'http://127.0.0.1:5140',
    gatewayPath: '/hdsi-gateway',
    userId: 'owner',
    userName: '',
    userSignature: '',
    userAvatar: '',
    token: '',
  }
}

export function useHdsiClient() {
  const backgroundRuntime = useBackgroundRuntime()
  const profile = reactive<ConnectionProfile>(loadSavedProfile())
  const status = ref<'disconnected' | 'connecting' | 'authenticating' | 'connected' | 'error'>('disconnected')
  const lastError = ref('')
  const currentUser = ref<NativeUserIdentity | null>(null)
  const character = ref<NativeCharacterPresence>({
    characterName: 'Interlude',
    selfId: 'hdsi-main',
    typing: false,
    online: false,
  })
  const conversations = ref<NativeConversationSummary[]>([])
  const activeConversationId = ref<string>('')
  const messagesMap = reactive<Record<string, NativeChatMessage[]>>({})
  const typingMap = reactive<Record<string, boolean>>({})
  const moments = ref<NativeMomentPost[]>([])
  const unreadMomentsCount = ref(0)
  const latestSeq = ref(0)

  let socket: WebSocket | null = null
  let reconnectTimer: ReturnType<typeof setTimeout> | null = null
  let pingTimer: ReturnType<typeof setInterval> | null = null
  let manualDisconnect = false
  let observationConnection: ObservationConnection | undefined

  const normalizedHttpBase = computed(() => {
    const base = profile.serverUrl.trim().replace(/\/+$/, '')
    const path = profile.gatewayPath.trim().replace(/\/+$/, '')
    const normPath = path.startsWith('/') ? path : `/${path}`
    return { origin: base, full: `${base}${normPath}`, path: normPath }
  })

  const wsUrl = computed(() => {
    const { full } = normalizedHttpBase.value
    if (full.startsWith('https://')) return `wss://${full.slice('https://'.length)}/ws`
    if (full.startsWith('http://')) return `ws://${full.slice('http://'.length)}/ws`
    return `ws://${full}/ws`
  })

  const consoleUrl = computed(() => `${normalizedHttpBase.value.origin}`)
  const observation = useEnvironmentObservation({
    getSnapshotTransport: () => {
      const connection = observationConnection
      if (!connection) return
      return {
        uploadEphemeral: (blob, masked, signal) => uploadEphemeralObservation(blob, { masked, signal }, connection),
        pushSnapshot: frame => observationConnection === connection && sendFrame(frame),
      }
    },
  })

  function reportObservationState() {
    if (observationConnection) sendFrame({ type: 'observation-state-report', state: observation.stateReport.value })
  }

  watch(observation.stateReport, reportObservationState)
  document.addEventListener('visibilitychange', reconnectWhenVisible)
  window.addEventListener('online', recoverConnection)
  onScopeDispose(() => {
    document.removeEventListener('visibilitychange', reconnectWhenVisible)
    window.removeEventListener('online', recoverConnection)
    disconnect()
  })

  const activeMessages = computed<NativeChatMessage[]>(() => {
    const convId = activeConversationId.value
    if (!convId) return []
    return messagesMap[convId] ?? []
  })

  const activeConversation = computed(() =>
    conversations.value.find(c => c.conversationId === activeConversationId.value) ?? null,
  )

  const activeTyping = computed(() => {
    const convId = activeConversationId.value
    return (convId && typingMap[convId]) || character.value.typing
  })

  function saveProfile() {
    try {
      localStorage.setItem(STORAGE_KEY, JSON.stringify({ ...profile }))
    } catch {}
  }

  function resolveMediaUrl(rawUrl: string | undefined): string {
    if (!rawUrl) return ''
    if (/^(?:https?:|data:|blob:)/i.test(rawUrl)) return rawUrl
    const origin = normalizedHttpBase.value.origin
    return rawUrl.startsWith('/') ? `${origin}${rawUrl}` : `${origin}/${rawUrl}`
  }

  function upsertMessage(msg: NativeChatMessage) {
    if (msg.seq > latestSeq.value) latestSeq.value = msg.seq
    const list = messagesMap[msg.conversationId] ?? (messagesMap[msg.conversationId] = [])
    const idx = list.findIndex(item => item.messageId === msg.messageId)
    if (idx >= 0) {
      list[idx] = msg
    } else {
      list.push(msg)
      list.sort((a, b) => a.seq - b.seq)
    }
    const conv = conversations.value.find(c => c.conversationId === msg.conversationId)
    if (conv) {
      conv.lastMessage = msg
    } else {
      conversations.value.push({
        conversationId: msg.conversationId,
        kind: 'private',
        title: character.value.characterName,
        avatarUrl: character.value.avatarUrl,
        signature: character.value.signature,
        lastMessage: msg,
      })
    }
    return idx < 0
  }

  function upsertMoment(post: NativeMomentPost, isNew = false) {
    const idx = moments.value.findIndex(p => p.postId === post.postId)
    if (idx >= 0) {
      moments.value[idx] = post
    } else {
      moments.value.unshift(post)
      moments.value.sort((a, b) => new Date(b.createdAt).getTime() - new Date(a.createdAt).getTime())
      if (isNew && post.authorRole === 'character') {
        unreadMomentsCount.value += 1
      }
    }
    return idx < 0
  }

  function sendFrame(frame: NativeClientFrame) {
    if (socket && socket.readyState === WebSocket.OPEN) {
      socket.send(JSON.stringify(frame))
      return true
    }
    return false
  }

  function clearObservationConnection() {
    observationConnection?.abort.abort()
    observationConnection = undefined
    observation.updateServerPolicy()
  }

  function ping() {
    return sendFrame({ type: 'ping', ts: Date.now() })
  }

  function recoverConnection() {
    if (manualDisconnect) return
    if (status.value === 'connected' && ping()) return
    connect()
  }

  function reconnectWhenVisible() {
    if (document.visibilityState === 'visible') recoverConnection()
  }

  function connect() {
    saveProfile()
    manualDisconnect = false
    clearObservationConnection()
    if (reconnectTimer) {
      clearTimeout(reconnectTimer)
      reconnectTimer = null
    }
    if (socket) {
      try { socket.close() } catch {}
      socket = null
    }
    if (pingTimer) {
      clearInterval(pingTimer)
      pingTimer = null
    }

    status.value = 'connecting'
    lastError.value = ''

    try {
      socket = new WebSocket(wsUrl.value)
    } catch (err: any) {
      status.value = 'error'
      lastError.value = String(err?.message || err)
      return
    }

    const connectedSocket = socket
    const httpBase = normalizedHttpBase.value.full
    const token = profile.token.trim()
    connectedSocket.onopen = () => {
      if (socket !== connectedSocket) return
      status.value = 'authenticating'
      sendFrame({
        type: 'auth',
        version: HDSI_PROTOCOL_VERSION,
        userId: profile.userId.trim() || 'owner',
        userName: profile.userName.trim() || undefined,
        avatarUrl: profile.userAvatar.trim() || undefined,
        signature: profile.userSignature,
        token: token || undefined,
      })
      if (pingTimer) clearInterval(pingTimer)
      pingTimer = setInterval(ping, 20_000)
    }

    connectedSocket.onmessage = (ev) => {
      if (socket !== connectedSocket) return
      let frame: NativeServerFrame
      try {
        frame = JSON.parse(String(ev.data))
      } catch {
        return
      }
      if (frame.type === 'auth-ok') {
        observationConnection = { socket: connectedSocket, httpBase, token, userId: frame.user.userId, abort: new AbortController() }
      }
      handleServerFrame(frame)
    }

    connectedSocket.onerror = () => {
      if (socket !== connectedSocket) return
      if (status.value !== 'connected') {
        lastError.value = `无法连接到服务端 (${profile.serverUrl})`
      }
    }

    connectedSocket.onclose = () => {
      if (socket !== connectedSocket) return
      socket = null
      clearObservationConnection()
      if (pingTimer) {
        clearInterval(pingTimer)
        pingTimer = null
      }
      character.value.online = false
      if (!manualDisconnect) {
        if (status.value !== 'error') status.value = 'disconnected'
        reconnectTimer = setTimeout(() => {
          if (!manualDisconnect) connect()
        }, 3_500)
      } else {
        status.value = 'disconnected'
      }
    }
  }

  function disconnect() {
    manualDisconnect = true
    clearObservationConnection()
    if (reconnectTimer) {
      clearTimeout(reconnectTimer)
      reconnectTimer = null
    }
    if (pingTimer) {
      clearInterval(pingTimer)
      pingTimer = null
    }
    if (socket) {
      try { socket.close() } catch {}
      socket = null
    }
    status.value = 'disconnected'
    character.value.online = false
  }

  function handleServerFrame(frame: NativeServerFrame) {
    switch (frame.type) {
      case 'auth-ok': {
        status.value = 'connected'
        ping()
        reportObservationState()
        lastError.value = ''
        currentUser.value = frame.user
        if (frame.user.userName) profile.userName = frame.user.userName
        if (frame.user.avatarUrl) profile.userAvatar = frame.user.avatarUrl
        if (frame.user.signature !== undefined) profile.userSignature = frame.user.signature
        saveProfile()

        character.value = frame.character
        conversations.value = frame.conversations
        moments.value = frame.moments ?? []
        latestSeq.value = frame.latestSeq
        if (!activeConversationId.value || !frame.conversations.some(c => c.conversationId === activeConversationId.value)) {
          activeConversationId.value = frame.conversations[0]?.conversationId || `private:${frame.user.userId}`
        }
        for (const conv of frame.conversations) {
          sendFrame({
            type: 'sync-history',
            conversationId: conv.conversationId,
            limit: 100,
          })
        }
        break
      }
      case 'auth-error': {
        manualDisconnect = true
        status.value = 'error'
        lastError.value = frame.reason
        socket?.close()
        break
      }
      case 'user-profile-updated': {
        currentUser.value = frame.user
        profile.userName = frame.user.userName
        profile.userAvatar = frame.user.avatarUrl || ''
        if (frame.user.signature !== undefined) profile.userSignature = frame.user.signature
        saveProfile()
        break
      }
      case 'history-batch': {
        const list = messagesMap[frame.conversationId] ?? (messagesMap[frame.conversationId] = [])
        for (const msg of frame.messages) {
          if (!list.some(item => item.messageId === msg.messageId)) {
            list.push(msg)
          }
        }
        list.sort((a, b) => a.seq - b.seq)
        const last = list[list.length - 1]
        const conv = conversations.value.find(c => c.conversationId === frame.conversationId)
        if (conv && last) conv.lastMessage = last
        break
      }
      case 'message-ack':
      case 'message-updated': {
        upsertMessage(frame.message)
        break
      }
      case 'message-created': {
        const message = frame.message
        if (upsertMessage(message) && message.senderRole === 'character') {
          backgroundRuntime.notifyIfBackground(message.senderName, message.content || '[发来一条新消息]')
        }
        break
      }
      case 'typing-state': {
        typingMap[frame.conversationId] = frame.typing
        break
      }
      case 'presence-update': {
        character.value = frame.character
        for (const conv of conversations.value) {
          conv.title = frame.character.characterName
          conv.avatarUrl = frame.character.avatarUrl
          conv.signature = frame.character.signature
        }
        break
      }
      case 'moments-batch': {
        moments.value = frame.moments
        break
      }
      case 'moment-created': {
        const post = frame.post
        if (upsertMoment(post, true) && post.authorRole === 'character') {
          backgroundRuntime.notifyIfBackground(post.authorName, post.content || '[发布了一条新动态]')
        }
        break
      }
      case 'moment-updated': {
        upsertMoment(frame.post, false)
        break
      }
      case 'moment-deleted': {
        moments.value = moments.value.filter(p => p.postId !== frame.postId)
        break
      }
      case 'observation-request': {
        const connection = observationConnection
        if (!connection) break
        void observation.fulfillObservationRequest(frame.request, (blob, masked, signal) =>
          uploadEphemeralObservation(blob, { masked, signal }, connection),
        ).then(response => {
          if (observationConnection === connection) sendFrame({ type: 'observation-response', response })
        })
        break
      }
      case 'observation-ack': {
        if (observationConnection) observation.acceptAck(frame)
        break
      }
      case 'observation-policy-sync': {
        if (observationConnection) observation.updateServerPolicy(frame)
        break
      }
      case 'error': {
        lastError.value = frame.message
        break
      }
    }
  }

  async function uploadFile(file: File): Promise<NativeAttachment> {
    const { full } = normalizedHttpBase.value
    const headers: Record<string, string> = {
      'Content-Type': file.type || 'application/octet-stream',
      'X-Mime-Type': file.type || 'application/octet-stream',
      'X-File-Name': encodeURIComponent(file.name || 'upload'),
    }
    if (profile.token.trim()) {
      headers['X-Hdsi-Token'] = profile.token.trim()
    }
    const resp = await fetch(`${full}/upload`, {
      method: 'POST',
      headers,
      body: await file.arrayBuffer(),
    })
    const data = await resp.json()
    if (!resp.ok || !data?.ok || !data?.attachment) {
      throw new Error(data?.error || `上传失败 (${resp.status})`)
    }
    return data.attachment as NativeAttachment
  }

  async function uploadEphemeralObservation(
    blob: Blob,
    options: { masked?: boolean; ttlMs?: number; signal?: AbortSignal } = {},
    connection = observationConnection,
  ): Promise<{ ephemeralId: string; expiresAt: string; size: number }> {
    if (!connection || observationConnection !== connection || connection.socket.readyState !== WebSocket.OPEN) {
      throw new Error('请先连接服务端')
    }
    const mime = blob.type || 'image/jpeg'
    const headers: Record<string, string> = {
      'Content-Type': mime,
      'X-Mime-Type': mime,
      'X-User-Id': connection.userId,
      'X-Ttl-Ms': String(options.ttlMs ?? 60_000),
      'X-Masked': options.masked ? '1' : '0',
    }
    if (connection.token) headers['X-Hdsi-Token'] = connection.token
    const signal = options.signal
      ? AbortSignal.any([options.signal, connection.abort.signal])
      : connection.abort.signal
    const response = await fetch(`${connection.httpBase}/ephemeral-observation`, {
      method: 'POST',
      headers,
      body: blob,
      signal,
      cache: 'no-store',
    })
    const data = await response.json().catch(() => null)
    if (!response.ok || data?.ok !== true || typeof data.ephemeralId !== 'string' || typeof data.expiresAt !== 'string' || typeof data.size !== 'number') {
      throw new Error(data?.error || `环境快照上传失败 (${response.status})`)
    }
    return { ephemeralId: data.ephemeralId, expiresAt: data.expiresAt, size: data.size }
  }

  function updateUserProfile(patch: { userName?: string; avatarUrl?: string; signature?: string }) {
    if (patch.userName !== undefined) profile.userName = patch.userName
    if (patch.avatarUrl !== undefined) profile.userAvatar = patch.avatarUrl
    if (patch.signature !== undefined) profile.userSignature = patch.signature
    saveProfile()
    sendFrame({
      type: 'update-user-profile',
      userName: profile.userName,
      avatarUrl: profile.userAvatar,
      signature: profile.userSignature,
    })
  }

  function sendMessage(input: {
    content: string
    quoteMessageId?: string
    attachments?: NativeAttachment[]
    nativeFace?: NativeFaceSemantic
  }) {
    const convId = activeConversationId.value || `private:${profile.userId}`
    sendFrame({
      type: 'send-message',
      clientMsgId: `cli-${Date.now()}-${Math.random().toString(36).slice(2, 7)}`,
      conversationId: convId,
      content: input.content,
      ...(input.quoteMessageId ? { quoteMessageId: input.quoteMessageId } : {}),
      ...(input.attachments?.length ? { attachments: input.attachments } : {}),
      ...(input.nativeFace ? { nativeFace: input.nativeFace } : {}),
    })
  }

  function publishMoment(input: { content: string; images?: NativeAttachment[]; visibility?: NativeMomentVisibility }) {
    sendFrame({
      type: 'publish-moment',
      content: input.content,
      ...(input.images?.length ? { images: input.images } : {}),
      visibility: input.visibility || 'friends',
    })
  }

  function toggleMomentLike(postId: string) {
    sendFrame({ type: 'toggle-moment-like', postId })
  }

  function commentMoment(postId: string, content: string, replyToName?: string) {
    sendFrame({
      type: 'comment-moment',
      postId,
      content,
      ...(replyToName ? { replyToName } : {}),
    })
  }

  function deleteMoment(postId: string) {
    sendFrame({ type: 'delete-moment', postId })
  }

  function syncMoments() {
    unreadMomentsCount.value = 0
    sendFrame({ type: 'sync-moments', limit: 60 })
  }

  function syncHistory() {
    const convId = activeConversationId.value
    if (!convId) return
    sendFrame({
      type: 'sync-history',
      conversationId: convId,
      limit: 120,
    })
  }

  function toggleReaction(messageId: string, reaction: NativeReactionName) {
    const convId = activeConversationId.value
    if (!convId) return
    sendFrame({
      type: 'react-message',
      conversationId: convId,
      messageId,
      reaction,
    })
  }

  function selectConversation(conversationId: string) {
    activeConversationId.value = conversationId
    if (!messagesMap[conversationId]?.length) {
      sendFrame({
        type: 'sync-history',
        conversationId,
        limit: 100,
      })
    }
  }

  return {
    backgroundRuntime,
    profile,
    saveProfile,
    updateUserProfile,
    status,
    lastError,
    currentUser,
    character,
    conversations,
    activeConversationId,
    activeConversation,
    activeMessages,
    activeTyping,
    moments,
    unreadMomentsCount,
    wsUrl,
    consoleUrl,
    FACE_MAP: NATIVE_FACE_EMOJI_MAP,
    REACTION_MAP: NATIVE_REACTION_EMOJI_MAP,
    connect,
    disconnect,
    uploadFile,
    uploadEphemeralObservation,
    observation,
    sendMessage,
    publishMoment,
    toggleMomentLike,
    commentMoment,
    deleteMoment,
    syncMoments,
    syncHistory,
    toggleReaction,
    selectConversation,
    resolveMediaUrl,
  }
}
