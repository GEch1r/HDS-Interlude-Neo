export const HDSI_NATIVE_PLATFORM = 'hdsi' as const
export const HDSI_PROTOCOL_VERSION = 1 as const
export { encodeNativePairingCode, decodeNativePairingCode, type NativePairingPayload } from './pairing.js'
export { renderQrSvg, type QrSvgOptions } from './qr.js'

export type NativeFaceSemantic =
  | 'smile'
  | 'laugh'
  | 'sweat'
  | 'awkward'
  | 'heart'
  | 'surprised'
  | 'sad'
  | 'angry'

export type NativeReactionName =
  | 'thumbsup'
  | 'heart'
  | 'laugh'
  | 'ok'
  | 'surprised'
  | 'thinking'
  | 'clap'
  | 'sweat'

export const NATIVE_FACE_EMOJI_MAP: Record<NativeFaceSemantic, string> = {
  smile: '🙂',
  laugh: '😄',
  sweat: '😅',
  awkward: '😳',
  heart: '❤️',
  surprised: '😮',
  sad: '😢',
  angry: '😠',
}

export const NATIVE_REACTION_EMOJI_MAP: Record<NativeReactionName, string> = {
  thumbsup: '👍',
  heart: '❤️',
  laugh: '😂',
  ok: '👌',
  surprised: '😮',
  thinking: '🤔',
  clap: '👏',
  sweat: '😅',
}

export type NativeConversationKind = 'private'

export interface NativeStickerItem {
  assetId: string
  url: string
  mime: string
  name: string
  group?: string
  description?: string
  animated?: boolean
}

export interface NativeAttachment {
  id: string
  kind: 'image' | 'audio' | 'sticker' | 'file'
  url: string
  mime?: string
  name?: string
  size?: number
  durationMs?: number
  description?: string
  animated?: boolean
}

export interface NativeQuoteInfo {
  messageId: string
  senderId?: string
  senderName?: string
  preview: string
}

export interface NativeReactionRecord {
  userId: string
  userName?: string
  reaction: NativeReactionName
  createdAt: string
}

export interface NativeChatMessage {
  seq: number
  messageId: string
  conversationId: string
  conversationKind: NativeConversationKind
  senderRole: 'user' | 'character' | 'system'
  senderId: string
  senderName: string
  senderAvatar?: string
  content: string
  attachments?: NativeAttachment[]
  nativeFace?: NativeFaceSemantic
  quote?: NativeQuoteInfo
  reactions?: NativeReactionRecord[]
  createdAt: string
}

export interface NativeConversationSummary {
  conversationId: string
  kind: NativeConversationKind
  title: string
  avatarUrl?: string
  signature?: string
  subtitle?: string
  unreadCount?: number
  lastMessage?: NativeChatMessage
}

export interface NativeCharacterPresence {
  characterName: string
  avatarUrl?: string
  signature?: string
  selfId: string
  storyId?: string
  storyStatus?: string
  location?: string
  activity?: string
  focus?: string
  rhythm?: string
  cursorLocal?: string
  typing: boolean
  online: boolean
}

export interface NativeUserIdentity {
  userId: string
  userName: string
  avatarUrl?: string
  signature?: string
  personId?: string
}

// ── Native Moments / Space (QQ 空间说说动态流) ─────────────────────────

export type NativeMomentVisibility = 'public' | 'friends' | 'private'

export interface NativeMomentLike {
  userId: string
  userName: string
  avatarUrl?: string
  createdAt: string
}

export interface NativeMomentComment {
  commentId: string
  authorRole: 'user' | 'character'
  authorId: string
  authorName: string
  authorAvatar?: string
  replyToName?: string
  content: string
  createdAt: string
}

export interface NativeMomentPost {
  postId: string
  authorRole: 'user' | 'character'
  authorId: string
  authorName: string
  authorAvatar?: string
  content: string
  images?: NativeAttachment[]
  visibility: NativeMomentVisibility
  likes: NativeMomentLike[]
  comments: NativeMomentComment[]
  createdAt: string
}

// ── Environment Observation ──────────────────────────────────────────

/** Determines when the client captures an observation window. */
export type ObservationPolicy = 'disabled' | 'manual' | 'on-user-message' | 'on-advance' | 'adaptive'
export type ObservationSourceKind = 'video-native' | 'keyframes' | 'single-frame'
export type ObservationCaptureMedium = 'camera' | 'screen' | 'synthetic'
export type ObservationQualityFlag = 'clear' | 'dark' | 'overexposed' | 'occluded' | 'motion-blur' | 'static-unchanged'
export type ObservationFrameSampleReason = 'interval' | 'scene-change' | 'motion-change' | 'window-boundary' | 'manual-snapshot'

/** Vision input formats and limits used for capture negotiation. */
export interface VisionCapability {
  acceptsVideo: boolean
  acceptsImages: boolean
  maxClipDurationMs?: number
  maxFrames?: number
  supportsTemporalEvents?: boolean
  supportsObjectTracking?: boolean
}

/** Capture-space rectangle with coordinates and dimensions normalized to 0..1. */
export interface ObservationMaskRect {
  id?: string
  label?: string
  x: number
  y: number
  width: number
  height: number
}

/** Real capture time, optionally associated with a narrative turn or advance. */
export interface ObservationWindow {
  startedAt: string
  endedAt: string
  durationMs?: number
  turnId?: string
  advanceId?: string
}

export interface ObservationFrameRef {
  frameId: string
  capturedAt: string
  relativeMs: number
  /** One-time reference to in-memory gateway media, valid until its TTL expires. */
  ephemeralId: string
  mime: string
  width?: number
  height?: number
  reason: ObservationFrameSampleReason
  masked?: boolean
}

/** Capture authorization and runtime state reported by a connected client. */
export interface ClientObservationState {
  enabled: boolean
  paused: boolean
  cameraAuthorized: boolean
  screenAuthorized: boolean
  activeMedium?: ObservationCaptureMedium
  preferredPolicy?: ObservationPolicy
  bufferDurationSec?: number
  maskCount?: number
  lastCapturedAt?: string
  updatedAt: string
}

export interface EnvironmentObservationRequest {
  requestId: string
  policy: Exclude<ObservationPolicy, 'disabled'>
  window: ObservationWindow
  capability: VisionCapability
  maxFrames?: number
  masks?: ObservationMaskRect[]
  reason?: string
}

export type ObservationResponseStatus = 'ready' | 'disabled' | 'paused' | 'permission-denied' | 'expired' | 'unavailable'

/** Client response carrying metadata and references to ephemeral L0 media. */
export interface EnvironmentObservationResponse {
  requestId: string
  status: ObservationResponseStatus
  source?: ObservationSourceKind
  medium?: ObservationCaptureMedium
  window?: ObservationWindow
  frames?: ObservationFrameRef[]
  qualityFlags?: ObservationQualityFlag[]
  expiresAt?: string
  note?: string
}

export interface ObservationObjectHint {
  label: string
  state?: string
  relativePosition?: string
  confidence?: number
  certainty?: 'confirmed' | 'inferred' | 'occluded' | 'uncertain'
}

/** L1 structured observation summary for narrative context. */
export interface ObservationResult {
  observationId: string
  window: ObservationWindow
  source: ObservationSourceKind
  medium?: ObservationCaptureMedium
  scene?: string
  visibleSignals?: string[]
  temporalChanges?: string[]
  objects?: ObservationObjectHint[]
  uncertainty?: string[]
  qualityFlags?: ObservationQualityFlag[]
  usability?: 'primary' | 'low-confidence-background' | 'unusable'
}

// ── Client -> Server WS Frames ────────────────────────────────────────

export type NativeClientFrame =
  | { type: 'list-stickers' }
  | { type: 'save-sticker'; attachmentId?: string; url?: string; name?: string }
  | {
      type: 'auth'
      version: number
      token?: string
      userId: string
      userName?: string
      avatarUrl?: string
      signature?: string
      deviceId?: string
    }
  | {
      type: 'ping'
      ts: number
    }
  | {
      type: 'update-user-profile'
      userName?: string
      avatarUrl?: string
      signature?: string
    }
  | {
      type: 'send-message'
      clientMsgId: string
      conversationId?: string
      content: string
      quoteMessageId?: string
      attachments?: NativeAttachment[]
      nativeFace?: NativeFaceSemantic
    }
  | {
      type: 'react-message'
      conversationId: string
      messageId: string
      reaction: NativeReactionName
    }
  | {
      type: 'sync-history'
      conversationId?: string
      afterSeq?: number
      beforeSeq?: number
      limit?: number
    }
  | {
      type: 'request-presence'
    }
  | {
      type: 'sync-moments'
      limit?: number
    }
  | {
      type: 'publish-moment'
      content: string
      images?: NativeAttachment[]
      visibility?: NativeMomentVisibility
    }
  | {
      type: 'toggle-moment-like'
      postId: string
    }
  | {
      type: 'comment-moment'
      postId: string
      content: string
      replyToName?: string
    }
  | {
      type: 'delete-moment'
      postId: string
    }
  | { type: 'observation-state-report'; state: ClientObservationState }
  | { type: 'observation-response'; response: EnvironmentObservationResponse }
  | {
      type: 'observation-push-snapshot'
      window: ObservationWindow
      source: ObservationSourceKind
      medium: ObservationCaptureMedium
      frames: ObservationFrameRef[]
      qualityFlags?: ObservationQualityFlag[]
      note?: string
    }

// ── Server -> Client WS Frames ────────────────────────────────────────

export type NativeServerFrame =
  | { type: 'stickers-catalog'; stickers: NativeStickerItem[]; enabled: boolean }
  | {
      type: 'auth-ok'
      version: number
      user: NativeUserIdentity
      character: NativeCharacterPresence
      conversations: NativeConversationSummary[]
      moments: NativeMomentPost[]
      latestSeq: number
    }
  | {
      type: 'auth-error'
      reason: string
    }
  | {
      type: 'pong'
      ts: number
      serverTime: string
    }
  | {
      type: 'user-profile-updated'
      user: NativeUserIdentity
    }
  | {
      type: 'message-ack'
      clientMsgId: string
      message: NativeChatMessage
    }
  | {
      type: 'message-created'
      message: NativeChatMessage
    }
  | {
      type: 'message-updated'
      message: NativeChatMessage
    }
  | {
      type: 'history-batch'
      conversationId: string
      messages: NativeChatMessage[]
      hasMore: boolean
    }
  | {
      type: 'typing-state'
      conversationId: string
      typing: boolean
    }
  | {
      type: 'presence-update'
      character: NativeCharacterPresence
    }
  | {
      type: 'moments-batch'
      moments: NativeMomentPost[]
    }
  | {
      type: 'moment-created'
      post: NativeMomentPost
    }
  | {
      type: 'moment-updated'
      post: NativeMomentPost
    }
  | {
      type: 'moment-deleted'
      postId: string
    }
  | { type: 'observation-request'; request: EnvironmentObservationRequest }
  | {
      type: 'observation-ack'
      requestId?: string
      observationId?: string
      status: 'accepted' | 'consumed' | 'dropped' | 'disabled'
      at: string
      message?: string
    }
  | {
      type: 'observation-policy-sync'
      enabled: boolean
      policy: ObservationPolicy
      bufferSeconds: number
      maxFrames: number
      sharedEnvironmentEnabled: boolean
    }
  | {
      type: 'error'
      code: string
      message: string
      clientMsgId?: string
    }
