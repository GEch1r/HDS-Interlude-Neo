<script setup lang="ts">
import { computed, nextTick, onMounted, onScopeDispose, reactive, ref, watch, type CSSProperties } from 'vue'
import { isTauri } from '@tauri-apps/api/core'
import { listen } from '@tauri-apps/api/event'
import QuickPairing from './components/QuickPairing.vue'
import VoiceBubble from './components/VoiceBubble.vue'
import { useHdsiClient } from './composables/useHdsiClient'
import MobileIcon from './components/MobileIcon.vue'
import type {
  NativeAttachment,
  NativeChatMessage,
  NativeFaceSemantic,
  NativeMomentPost,
  NativePairingPayload,
  NativeStickerItem,
  NativeMomentVisibility,
  NativeReactionName,
  ObservationMaskRect,
} from '@hdsi/protocol'

const client = useHdsiClient()
const {
  profile,
  updateUserProfile,
  status,
  lastError,
  character,
  conversations,
  activeConversationId,
  activeConversation,
  activeMessages,
  activeTyping,
  moments,
  unreadMomentsCount, unreadChatCount, setVisibleView,
  stickers, stickersEnabled, requestStickers, sendSticker, saveAttachmentAsSticker,
  consoleUrl,
  wsUrl,
  FACE_MAP,
  REACTION_MAP,
  connect,
  disconnect,
  uploadFile,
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
  observation,
  backgroundRuntime,
} = client

const {
  runtime, preferences: backgroundPreferences, batteryUnrestricted, keepAliveRunning,
  error: backgroundError, webNotificationPermission, minimizeWindow, enterBackground,
  requestBatteryUnrestricted, refreshBatteryStatus, requestWebNotifications, android,
} = backgroundRuntime

const activeNav = ref<'chat' | 'contacts' | 'moments'>('chat')
const searchQuery = ref('')
const showProfileModal = ref(false)
const showConnectionModal = ref(false)
const showBackgroundModal = ref(false)
const backgroundDialog = ref<HTMLDialogElement | null>(null)
const showObservationModal = ref(false)
const showCharacterInfoDrawer = ref(false)
const mobileChatOpen = ref(false)
const mobileScreen = computed(() => activeNav.value === 'moments' ? 'moments' : mobileChatOpen.value ? 'conversation' : activeNav.value)
const mobileMenuOpen = ref(false)
const mobileTrayOpen = ref(false)
const mobileMessageActions = ref<string | null>(null)
const mobilePostMenu = ref<string | null>(null)
const mobileTabs = [
  { id: 'chat', label: '消息', icon: 'message' },
  { id: 'contacts', label: '联系人', icon: 'person' },
  { id: 'moments', label: '动态', icon: 'zone' },
] as const

function openMobileChat(id: string) {
  selectConversation(id)
  mobileChatOpen.value = true
  scrollToBottom()
}

function closeMobileChat() {
  mobileChatOpen.value = false
  mobileTrayOpen.value = false
  showFacePicker.value = false
  showCharacterInfoDrawer.value = false
  activeNav.value = 'chat'
}

function openMobileContact() {
  const id = activeConversationId.value || conversations.value[0]?.conversationId
  if (id) {
    openMobileChat(id)
  } else {
    mobileChatOpen.value = true
    showCharacterInfoDrawer.value = true
  }
}

const {
  preferences: observationPreferences, streamActive, permissionPending, permissionError,
  cameraAuthorized, screenAuthorized, bufferedFrameCount, livePreviewDataUrl, previewAspectRatio,
  serverPolicySync, lastWindow, lastAckStatus, snapshotPending,
  authorizeSource, captureAndPushManualSnapshot, addMask, removeMask, clearMasks,
} = observation
const observationDialog = ref<HTMLDialogElement | null>(null)
const observationSources = [
  { id: 'camera', label: '摄像头', short: '摄像头' },
  { id: 'screen', label: '屏幕/窗口', short: '屏幕' },
  { id: 'synthetic', label: '合成测试源', short: '测试源' },
] as const
const observationPolicies = {
  disabled: '关闭',
  manual: '手动快照',
  'on-user-message': '发消息时采样',
  'on-advance': '叙事推进时采样',
  adaptive: '自适应',
}
const observationPillText = computed(() => {
  if (!observationPreferences.enabled) return '共处观察'
  if (observationPreferences.paused) return '观察已暂停'
  if (!streamActive.value) return '观察待授权'
  const source = observationSources.find(item => item.id === observationPreferences.medium)
  return `共处观察中 · ${source?.short}`
})
const observationServerLabel = computed(() => {
  if (status.value !== 'connected') return '服务端未连接'
  const sync = serverPolicySync.value
  if (!sync) return '等待服务端策略'
  if (!sync.enabled || !sync.sharedEnvironmentEnabled || sync.policy === 'disabled') return '服务端未开启观察'
  return `Koishi · ${observationPolicies[sync.policy]}`
})
const observationWindowText = computed(() => {
  const window = lastWindow.value
  if (!window) return '暂无观察窗口'
  const clock = (time: string) => new Date(time).toLocaleTimeString('zh-CN', { hour12: false })
  const end = clock(window.endedAt)
  return `最近窗口 ${window.startedAt === window.endedAt ? end : `${clock(window.startedAt)}–${end}`}`
})
const snapshotReady = computed(() => status.value === 'connected' && streamActive.value)
const observationToast = ref('')
let observationToastTimer: ReturnType<typeof setTimeout> | undefined
const previewFrameStyle = computed<CSSProperties>(() => {
  const ratio = previewAspectRatio.value / (16 / 9)
  return ratio < 1 ? { width: `${ratio * 100}%`, height: '100%' } : { width: '100%', height: `${100 / ratio}%` }
})

watch(showObservationModal, (open) => {
  if (!open) return
  observationToast.value = ''
  observationDialog.value?.showModal()
}, { flush: 'post' })
watch(lastAckStatus, message => {
  if (message && observationToast.value) showObservationReceipt(message)
})
onScopeDispose(() => clearTimeout(observationToastTimer))

function showObservationReceipt(message: string) {
  observationToast.value = message
  clearTimeout(observationToastTimer)
  observationToastTimer = setTimeout(() => { observationToast.value = '' }, 6000)
}

function closeObservationModal() {
  observationDialog.value?.close()
}

function dismissObservationBackdrop(event: MouseEvent) {
  const dialog = observationDialog.value
  if (!dialog || event.target !== dialog) return
  const { left, right, top, bottom } = dialog.getBoundingClientRect()
  if (event.clientX < left || event.clientX > right || event.clientY < top || event.clientY > bottom) closeObservationModal()
}

function quickObservationSnapshot() {
  if (!snapshotReady.value) {
    showObservationModal.value = true
    return
  }
  showObservationReceipt('正在发送环境快照…')
  void captureAndPushManualSnapshot()
}

function toggleObservationPause() {
  observationPreferences.paused = !observationPreferences.paused
  if (!observationPreferences.paused && observationPreferences.medium === 'screen') showObservationModal.value = true
}

const maskDraft = ref<ObservationMaskRect | null>(null)
let maskPointer: { id: number; x: number; y: number } | undefined

function maskPosition(event: PointerEvent) {
  const bounds = (event.currentTarget as HTMLElement).getBoundingClientRect()
  const normalize = (value: number) => Math.max(0, Math.min(1, value))
  return { x: normalize((event.clientX - bounds.left) / bounds.width), y: normalize((event.clientY - bounds.top) / bounds.height) }
}

function startMask(event: PointerEvent) {
  if (event.button !== 0 || maskPointer) return
  const point = maskPosition(event)
  maskPointer = { id: event.pointerId, ...point }
  maskDraft.value = { ...point, width: 0, height: 0 }
  ;(event.currentTarget as HTMLElement).setPointerCapture(event.pointerId)
}

function drawMask(event: PointerEvent) {
  if (maskPointer?.id !== event.pointerId) return
  const point = maskPosition(event)
  maskDraft.value = {
    x: Math.min(maskPointer.x, point.x), y: Math.min(maskPointer.y, point.y),
    width: Math.abs(maskPointer.x - point.x), height: Math.abs(maskPointer.y - point.y),
  }
}

function cancelMask() {
  maskPointer = undefined
  maskDraft.value = null
}

function finishMask(event: PointerEvent) {
  if (maskPointer?.id !== event.pointerId) return
  drawMask(event)
  const rect = maskDraft.value
  cancelMask()
  if (rect && rect.width >= 0.015 && rect.height >= 0.015) addMask(rect)
}

function maskStyle(rect: ObservationMaskRect): CSSProperties {
  return { left: `${rect.x * 100}%`, top: `${rect.y * 100}%`, width: `${rect.width * 100}%`, height: `${rect.height * 100}%` }
}

function addPresetMask() {
  const offset = (observationPreferences.masks.length % 4) * 0.08
  addMask({ x: 0.72 - offset, y: 0.05 + offset, width: 0.23, height: 0.22 })
}

// Inline signature editing on topbar
const editingInlineSignature = ref(false)
const inlineSignatureDraft = ref('')
const sigInputRef = ref<HTMLInputElement | null>(null)

// Profile editor state
const profileDraft = reactive({
  userName: '',
  userSignature: '',
  userAvatar: '',
})
const avatarFileInputRef = ref<HTMLInputElement | null>(null)

// Chat composer state
const draftText = ref('')
const sendKeyMode = ref<'enter' | 'ctrl-enter'>('enter')
const showSendMenu = ref(false)
const replyingTo = ref<NativeChatMessage | null>(null)
const pendingAttachments = ref<NativeAttachment[]>([])
const uploading = ref(false)
const showFacePicker = ref(false)
const pickerTab = ref<'faces' | 'stickers'>('faces')
const stickerInput = ref<HTMLInputElement>()
const activeReactionPickerMsgId = ref<string | null>(null)

const messageListRef = ref<HTMLElement | null>(null)
const imageInputRef = ref<HTMLInputElement | null>(null)
const fileInputRef = ref<HTMLInputElement | null>(null)

// Moments composer state
const momentDraftText = ref('')
const momentVisibility = ref<NativeMomentVisibility>('friends')
const momentImages = ref<NativeAttachment[]>([])
const momentImageInputRef = ref<HTMLInputElement | null>(null)
const mobileMomentExpanded = ref(false)
const momentEditorRef = ref<HTMLTextAreaElement | null>(null)
const momentComposerOpen = computed(() => mobileMomentExpanded.value || Boolean(momentDraftText.value.trim()) || Boolean(momentImages.value.length))
const momentVisibilityLabels = { friends: '好友可见', public: '所有人可见', private: '仅自己可见' }

function focusMomentEditor() {
  mobileMomentExpanded.value = true
  nextTick(() => momentEditorRef.value?.focus())
}
const commentDrafts = reactive<Record<string, string>>({})
const activeCommentPostId = ref<string | null>(null)
const activeCommentReplyTo = ref<string>('')

const isRecordingAudio = ref(false)
const recordingPending = ref(false)
const recordingElapsed = ref(0)
const recordingWave = [6, 14, 10, 19, 12, 22, 14, 18, 9, 16, 10, 6]
let recording: { recorder: MediaRecorder; stream: MediaStream; started: number; durationMs: number; send: boolean } | undefined
let recordingTimer: ReturnType<typeof setInterval> | undefined
let activeAudio: HTMLAudioElement | undefined
let cancelAudioPermission: (() => void) | undefined
let recordingRevision = 0
let disposed = false

function claimAudio(audio: HTMLAudioElement) {
  if (activeAudio !== audio) activeAudio?.pause()
  activeAudio = audio
}

const mobileMedia = window.matchMedia('(max-width: 740px)')
const narrowLayout = ref(mobileMedia.matches)
function syncLayout(event: MediaQueryListEvent) { narrowLayout.value = event.matches }
mobileMedia.addEventListener('change', syncLayout)
const visibleChat = computed(() => narrowLayout.value ? mobileScreen.value === 'conversation' : activeNav.value === 'chat')
watch([visibleChat, activeNav, activeConversationId], ([chat, nav]) => {
  setVisibleView(nav === 'moments' ? 'moments' : chat ? 'chat' : null)
}, { immediate: true })
watch([visibleChat, activeConversationId], () => {
  stopVoiceRecording(false)
  activeAudio?.pause()
})
onScopeDispose(() => {
  disposed = true
  mobileMedia.removeEventListener('change', syncLayout)
  cancelAudioPermission?.()
  stopVoiceRecording(false)
  activeAudio?.pause()
})

const filteredConversations = computed(() => {
  const q = searchQuery.value.trim().toLowerCase()
  if (!q) return conversations.value
  return conversations.value.filter(c =>
    c.title.toLowerCase().includes(q)
    || (c.lastMessage?.content ?? '').toLowerCase().includes(q),
  )
})

const userInitial = computed(() => (profile.userName || profile.userId || 'U').slice(0, 1).toUpperCase())
const charInitial = computed(() => (character.value.characterName || 'H').slice(0, 1).toUpperCase())
const resolvedUserAvatar = computed(() => resolveMediaUrl(profile.userAvatar))
const resolvedCharAvatar = computed(() => resolveMediaUrl(character.value.avatarUrl))

function scrollToBottom(smooth = false) {
  nextTick(() => {
    const el = messageListRef.value
    if (!el) return
    el.scrollTo({
      top: el.scrollHeight,
      behavior: smooth ? 'smooth' : 'auto',
    })
  })
}

watch(
  () => activeMessages.value.length,
  () => scrollToBottom(true),
)

watch(activeConversationId, () => {
  scrollToBottom(false)
})

watch(activeNav, (nav) => {
  mobileMenuOpen.value = false
  mobileChatOpen.value = false
  mobileTrayOpen.value = false
  if (nav === 'moments') {
    syncMoments()
  }
})

watch(showBackgroundModal, open => {
  if (open) {
    refreshBatteryStatus()
    backgroundDialog.value?.showModal()
  }
}, { flush: 'post' })

function closeBackgroundModal() {
  backgroundDialog.value?.close()
}

async function backgroundFromSettings() {
  await enterBackground()
  if (!backgroundError.value) closeBackgroundModal()
}

function handleAndroidBack(event: Event) {
  if (isRecordingAudio.value) stopVoiceRecording(false)
  else if (showBackgroundModal.value) closeBackgroundModal()
  else if (showObservationModal.value) closeObservationModal()
  else if (showProfileModal.value) showProfileModal.value = false
  else if (showConnectionModal.value) showConnectionModal.value = false
  else if (showCharacterInfoDrawer.value) showCharacterInfoDrawer.value = false
  else if (mobileMenuOpen.value) mobileMenuOpen.value = false
  else if (mobileMessageActions.value) mobileMessageActions.value = null
  else if (mobilePostMenu.value) mobilePostMenu.value = null
  else if (showFacePicker.value) showFacePicker.value = false
  else if (mobileTrayOpen.value) mobileTrayOpen.value = false
  else if (activeNav.value === 'moments' && mobileMomentExpanded.value) mobileMomentExpanded.value = false
  else if (mobileChatOpen.value || activeNav.value !== 'chat') closeMobileChat()
  else if (backgroundPreferences.androidKeepAlive) void enterBackground()
  else return
  event.preventDefault()
}

const mobileGatewayLabel = computed(() => {
  if (status.value !== 'connected') return '未连接服务端 · 点击配置'
  if (runtime.value === 'tauri-android') {
    return keepAliveRunning.value ? '已连接 HDSI 网关 · 后台在线中' : '已连接 HDSI 网关 · 后台保活设置'
  }
  return observationPreferences.enabled ? `${observationPillText} · 点击管理` : '已连接 HDSI 网关'
})

function openMobileGatewaySettings() {
  if (status.value !== 'connected') showConnectionModal.value = true
  else if (runtime.value === 'tauri-android') showBackgroundModal.value = true
  else if (observationPreferences.enabled) showObservationModal.value = true
  else showConnectionModal.value = true
}

function navigateTarget(target: unknown) {
  if (target !== 'chat' && target !== 'moments') return
  showConnectionModal.value = false
  showProfileModal.value = false
  showCharacterInfoDrawer.value = false
  if (showBackgroundModal.value) closeBackgroundModal()
  if (showObservationModal.value) closeObservationModal()
  activeNav.value = target
  if (target === 'chat') {
    void nextTick(() => {
      mobileChatOpen.value = true
      scrollToBottom()
    })
  }
}

function handleNavigateTarget(event: Event) {
  navigateTarget((event as CustomEvent).detail)
}

let removeTargetListener: (() => void) | undefined
onMounted(() => {
  window.addEventListener('hdsi-android-back', handleAndroidBack)
  window.addEventListener('hdsi-navigate-target', handleNavigateTarget)
  android?.navigationReady?.()
  if (isTauri() && !android) {
    void listen<string>('hdsi-open-target', event => navigateTarget(event.payload)).then(unlisten => {
      if (disposed) unlisten()
      else removeTargetListener = unlisten
    }).catch(console.warn)
  }
  connect()
})
onScopeDispose(() => {
  removeTargetListener?.()
  window.removeEventListener('hdsi-navigate-target', handleNavigateTarget)
  window.removeEventListener('hdsi-android-back', handleAndroidBack)
})

function openProfileEditor() {
  profileDraft.userName = profile.userName
  profileDraft.userSignature = profile.userSignature
  profileDraft.userAvatar = profile.userAvatar
  showProfileModal.value = true
}

async function handleUserAvatarFile(ev: Event) {
  const input = ev.target as HTMLInputElement
  const file = input.files?.[0]
  if (!file) return
  uploading.value = true
  try {
    const att = await uploadFile(file)
    profileDraft.userAvatar = att.url
  } catch (err: any) {
    alert(err?.message || '头像上传失败')
  } finally {
    uploading.value = false
    input.value = ''
  }
}

function saveUserProfileModal() {
  updateUserProfile({
    userName: profileDraft.userName.trim() || profile.userId,
    avatarUrl: profileDraft.userAvatar.trim(),
    signature: profileDraft.userSignature.trim(),
  })
  showProfileModal.value = false
}

function startInlineSigEdit() {
  inlineSignatureDraft.value = profile.userSignature
  editingInlineSignature.value = true
  nextTick(() => sigInputRef.value?.focus())
}

function commitInlineSigEdit() {
  if (!editingInlineSignature.value) return
  editingInlineSignature.value = false
  if (inlineSignatureDraft.value !== profile.userSignature) {
    updateUserProfile({ signature: inlineSignatureDraft.value.trim() })
  }
}

function handleConnectSubmit() {
  connect()
  showConnectionModal.value = false
}

function connectWithPairing(payload: NativePairingPayload) {
  Object.assign(profile, {
    serverUrl: payload.serverUrl,
    gatewayPath: payload.gatewayPath,
    userId: payload.userId,
    userName: payload.userName || payload.userId,
    token: payload.token ?? '',
    ...(profile.serverUrl === payload.serverUrl && profile.userId === payload.userId
      ? {} : { userAvatar: '', userSignature: '' }),
  })
  handleConnectSubmit()
}

function togglePicker(tab: 'faces' | 'stickers' = 'faces') {
  showFacePicker.value = !showFacePicker.value || pickerTab.value !== tab
  mobileTrayOpen.value = false
  pickerTab.value = tab
  if (showFacePicker.value) requestStickers()
}

function pickSticker(item: NativeStickerItem) {
  if (sendSticker(item)) showFacePicker.value = false
  else showObservationReceipt('请先连接服务端')
}

function favoriteAttachment(att: NativeAttachment) {
  if (saveAttachmentAsSticker(att)) {
    requestStickers()
    showObservationReceipt('已提交表情收藏')
  }
  else showObservationReceipt('收藏不可用，请检查连接')
  mobileMessageActions.value = null
}

async function uploadSticker() {
  const input = stickerInput.value
  const file = input?.files?.[0]
  if (!input || !file) return
  input.value = ''
  uploading.value = true
  try {
    favoriteAttachment(await uploadFile(file))
  } catch (cause) {
    showObservationReceipt(cause instanceof Error ? cause.message : '表情上传失败')
  } finally {
    uploading.value = false
  }
}

async function handleFileSelected(ev: Event) {
  const input = ev.target as HTMLInputElement
  const files = input.files
  if (!files?.length) return
  uploading.value = true
  try {
    for (const f of Array.from(files)) {
      const att = await uploadFile(f)
      pendingAttachments.value.push(att)
    }
  } catch (err: any) {
    alert(err?.message || '文件上传失败')
  } finally {
    uploading.value = false
    input.value = ''
  }
}

async function handleMomentImagesSelected(ev: Event) {
  const input = ev.target as HTMLInputElement
  const files = input.files
  if (!files?.length) return
  uploading.value = true
  try {
    for (const f of Array.from(files)) {
      if (momentImages.value.length >= 9) break
      const att = await uploadFile(f)
      momentImages.value.push(att)
    }
  } catch (err: any) {
    alert(err?.message || '配图上传失败')
  } finally {
    uploading.value = false
    input.value = ''
  }
}

async function handlePaste(ev: ClipboardEvent) {
  const items = ev.clipboardData?.items
  if (!items) return
  for (const item of Array.from(items)) {
    if (item.kind === 'file' && item.type.startsWith('image/')) {
      const file = item.getAsFile()
      if (file) {
        ev.preventDefault()
        uploading.value = true
        try {
          const att = await uploadFile(file)
          pendingAttachments.value.push(att)
        } catch (err: any) {
          alert(err?.message || '粘贴图片失败')
        } finally {
          uploading.value = false
        }
      }
    }
  }
}

function removePendingAttachment(id: string) {
  pendingAttachments.value = pendingAttachments.value.filter(a => a.id !== id)
}

function removeMomentImage(id: string) {
  momentImages.value = momentImages.value.filter(a => a.id !== id)
}

function handleSend(face?: NativeFaceSemantic) {
  const text = draftText.value.trim()
  if (!text && !pendingAttachments.value.length && !face) return
  if (status.value !== 'connected') {
    showConnectionModal.value = true
    return
  }
  if (!sendMessage({
    content: text,
    quoteMessageId: replyingTo.value?.messageId,
    attachments: [...pendingAttachments.value],
    nativeFace: face,
  })) return
  draftText.value = ''
  replyingTo.value = null
  pendingAttachments.value = []
  showFacePicker.value = false
  mobileTrayOpen.value = false
  scrollToBottom(true)
}

function handlePublishMoment() {
  const text = momentDraftText.value.trim()
  if (!text && !momentImages.value.length) return
  if (status.value !== 'connected') {
    showConnectionModal.value = true
    return
  }
  publishMoment({
    content: text,
    images: [...momentImages.value],
    visibility: momentVisibility.value,
  })
  momentDraftText.value = ''
  momentImages.value = []
  mobileMomentExpanded.value = false
}

function openCommentBox(post: NativeMomentPost, replyTo?: string) {
  activeCommentPostId.value = post.postId
  activeCommentReplyTo.value = replyTo || ''
}

function submitMomentComment(postId: string) {
  const text = (commentDrafts[postId] || '').trim()
  if (!text) return
  commentMoment(postId, text, activeCommentReplyTo.value || undefined)
  commentDrafts[postId] = ''
  activeCommentPostId.value = null
  activeCommentReplyTo.value = ''
}

function isLikedByMe(post: NativeMomentPost): boolean {
  return post.likes.some(l => l.userId === profile.userId)
}

function handleKeydown(ev: KeyboardEvent) {
  if (sendKeyMode.value === 'enter') {
    if (ev.key === 'Enter' && !ev.shiftKey && !ev.ctrlKey) {
      ev.preventDefault()
      handleSend()
    }
  } else if (ev.key === 'Enter' && ev.ctrlKey) {
    ev.preventDefault()
    handleSend()
  }
}

function handleMobileKeydown(ev: KeyboardEvent) {
  if (ev.key !== 'Enter' || ev.shiftKey || ev.isComposing || ev.keyCode === 229) return
  ev.preventDefault()
  if (!uploading.value) handleSend()
}

function requestAudioPermission() {
  if (!android?.ensureAudioPermission) return Promise.resolve(true)
  return new Promise<boolean>((resolve, reject) => {
    const eventName = 'hdsi-android-audio-permission'
    function receive(event: Event) { finish((event as CustomEvent).detail === true) }
    function cleanup() {
      window.removeEventListener(eventName, receive)
      cancelAudioPermission = undefined
    }
    function finish(granted: boolean) {
      cleanup()
      resolve(granted)
    }
    cancelAudioPermission = () => finish(false)
    window.addEventListener(eventName, receive)
    try {
      if (android?.ensureAudioPermission?.()) finish(true)
    } catch (cause) {
      cleanup()
      reject(cause)
    }
  })
}

function stopVoiceRecording(send: boolean) {
  recordingRevision += 1
  cancelAudioPermission?.()
  const current = recording
  if (!current) return
  recording = undefined
  current.send = send
  current.durationMs = Math.max(1, Math.round(performance.now() - current.started))
  isRecordingAudio.value = false
  clearInterval(recordingTimer)
  if (current.recorder.state !== 'inactive') current.recorder.stop()
  if (!send) current.stream.getTracks().forEach(track => track.stop())
}

function formatRecordingTime(ms: number) {
  const seconds = Math.floor(ms / 1000)
  return Math.floor(seconds / 60) + ':' + String(seconds % 60).padStart(2, '0')
}

async function startVoiceRecording() {
  if (isRecordingAudio.value || recordingPending.value || uploading.value) return
  showFacePicker.value = false
  mobileTrayOpen.value = false
  if (status.value !== 'connected') {
    showConnectionModal.value = true
    return
  }
  const revision = ++recordingRevision
  const conversationId = activeConversationId.value
  const endpoint = wsUrl.value
  const userId = profile.userId
  const isCurrentConversation = () => !disposed && activeConversationId.value === conversationId
    && wsUrl.value === endpoint && profile.userId === userId
  recordingPending.value = true
  let stream: MediaStream | undefined
  try {
    const granted = await requestAudioPermission()
    if (revision !== recordingRevision) return
    if (!granted) throw new Error('未授予麦克风权限')
    stream = await navigator.mediaDevices.getUserMedia({ audio: true })
    if (revision !== recordingRevision) {
      stream.getTracks().forEach(track => track.stop())
      return
    }
    const recorder = new MediaRecorder(stream)
    const chunks: BlobPart[] = []
    const current = { recorder, stream, started: performance.now(), durationMs: 0, send: false }
    recorder.ondataavailable = event => {
      if (event.data.size) chunks.push(event.data)
    }
    recorder.onerror = () => {
      if (recording === current) stopVoiceRecording(false)
      showObservationReceipt('录音失败，请重试')
    }
    recorder.onstop = async () => {
      current.stream.getTracks().forEach(track => track.stop())
      if (recording === current) stopVoiceRecording(false)
      if (!current.send) return
      if (!chunks.length || !isCurrentConversation()) {
        recordingPending.value = false
        return
      }
      const mime = recorder.mimeType || 'audio/webm'
      const ext = mime.includes('mp4') ? 'm4a' : mime.includes('ogg') ? 'ogg' : mime.includes('wav') ? 'wav' : 'webm'
      const file = new File(chunks, `voice-${Date.now()}.${ext}`, { type: mime })
      try {
        const att = await uploadFile(file, { durationMs: current.durationMs })
        if (isCurrentConversation() && !sendMessage({ content: '', attachments: [att] })) {
          pendingAttachments.value.push(att)
          showObservationReceipt('连接中断，语音已保留在输入区')
        }
      } catch (cause) {
        if (!disposed) showObservationReceipt(cause instanceof Error ? cause.message : '语音发送失败')
      } finally {
        recordingPending.value = false
      }
    }
    recorder.start()
    recording = current
    recordingElapsed.value = 0
    isRecordingAudio.value = true
    recordingTimer = setInterval(() => { recordingElapsed.value = performance.now() - current.started }, 200)
  } catch (cause) {
    stream?.getTracks().forEach(track => track.stop())
    if (revision === recordingRevision) {
      showObservationReceipt(cause instanceof Error ? cause.message : '无法使用麦克风')
    }
  } finally {
    recordingPending.value = false
  }
}

function finishVoiceRecording() {
  recordingPending.value = true
  stopVoiceRecording(true)
}

function formatClock(iso: string) {
  try {
    const d = new Date(iso)
    return d.toLocaleTimeString('zh-CN', { hour: '2-digit', minute: '2-digit', hour12: false })
  } catch {
    return ''
  }
}

function formatDateTime(iso: string) {
  try {
    const d = new Date(iso)
    const now = new Date()
    const sameDay = d.toDateString() === now.toDateString()
    const timeStr = d.toLocaleTimeString('zh-CN', { hour: '2-digit', minute: '2-digit', hour12: false })
    if (sameDay) return `今天 ${timeStr}`
    return `${d.getMonth() + 1}月${d.getDate()}日 ${timeStr}`
  } catch {
    return ''
  }
}

function shouldShowTimestamp(index: number): boolean {
  const list = activeMessages.value
  if (index === 0) return true
  const prev = new Date(list[index - 1].createdAt).getTime()
  const curr = new Date(list[index].createdAt).getTime()
  return curr - prev > 5 * 60 * 1000
}

function groupReactions(msg: NativeChatMessage) {
  const map = new Map<NativeReactionName, { count: number; mine: boolean }>()
  for (const r of msg.reactions ?? []) {
    const cur = map.get(r.reaction) ?? { count: 0, mine: false }
    cur.count += 1
    if (r.userId === profile.userId) cur.mine = true
    map.set(r.reaction, cur)
  }
  return Array.from(map.entries())
}

function openExternalConsole() {
  window.open(consoleUrl.value, '_blank', 'noopener,noreferrer')
}
</script>

<template>
  <div class="qq-window" :data-mobile-screen="mobileScreen" @click="showSendMenu = false; activeReactionPickerMsgId = null; mobileMessageActions = null; mobileMenuOpen = false; mobilePostMenu = null">
    <header v-if="activeNav !== 'moments'" class="mobile-only mobile-home-header">
      <button class="mobile-avatar" type="button" aria-label="编辑个人资料" @click="openProfileEditor">
        <img v-if="resolvedUserAvatar" :src="resolvedUserAvatar" alt="" />
        <span v-else>{{ userInitial }}</span>
      </button>
      <div class="mobile-home-identity">
        <button class="mobile-name" type="button" @click="openProfileEditor">{{ profile.userName || profile.userId }}</button>
        <div class="mobile-home-status">
          <button type="button" class="mobile-status" @click="status !== 'connected' && (showConnectionModal = true)">
            <i class="mobile-dot" :class="{ online: status === 'connected' }" />
            {{ status === 'connected' ? '在线 - WiFi' : status === 'connecting' || status === 'authenticating' ? '正在连接…' : '离线 · 点击重连' }}
          </button>
          <span aria-hidden="true">·</span>
          <button v-if="observationPreferences.enabled" type="button" class="mobile-signature observation-status" @click="showObservationModal = true">{{ observationPillText }}</button>
          <button v-else type="button" class="mobile-signature" @click="openProfileEditor">{{ profile.userSignature || '编辑签名' }}</button>
        </div>
      </div>
      <button class="mobile-icon-btn mobile-home-plus" type="button" aria-label="更多操作" :aria-expanded="mobileMenuOpen" @click.stop="mobileMenuOpen = !mobileMenuOpen"><MobileIcon name="plus" /></button>
      <div v-if="mobileMenuOpen" class="mobile-home-menu">
        <button type="button" @click="showConnectionModal = true"><MobileIcon name="settings" />连接设置</button>
        <button type="button" @click="showBackgroundModal = true"><MobileIcon name="bell" />后台运行与保活设置</button>
        <button type="button" @click="showObservationModal = true"><MobileIcon name="eye" />共享环境 · 单向窥视</button>
        <button type="button" @click="openProfileEditor"><MobileIcon name="person" />编辑个人资料</button>
        <button type="button" @click="openExternalConsole"><MobileIcon name="monitor" />打开 Koishi 工作台</button>
      </div>
    </header>
    <!-- Top User Bar: Click avatar/name to edit my avatar & nickname; click signature to inline-edit -->
    <header class="qq-topbar">
      <div class="qq-topbar-left">
        <div class="qq-brand-mark" title="Interlude">
          <svg viewBox="0 0 24 24" width="16" height="16" fill="currentColor">
            <path d="M12 2C6.48 2 2 6.04 2 11.02c0 2.75 1.37 5.21 3.53 6.87-.18.98-.66 2.38-1.36 3.16 1.54.15 3.31-.35 4.49-1.08.99.27 2.05.42 3.34.42 5.52 0 10-4.04 10-9.02S17.52 2 12 2z"/>
          </svg>
        </div>

        <div class="qq-self-avatar" title="点击修改我的头像与资料" @click="openProfileEditor">
          <img v-if="resolvedUserAvatar" :src="resolvedUserAvatar" alt="" />
          <span v-else>{{ userInitial }}</span>
          <i class="self-dot" :class="status" />
        </div>

        <span class="qq-self-name" title="点击修改我的资料" @click="openProfileEditor">
          {{ profile.userName || profile.userId }}
        </span>

        <input
          v-if="editingInlineSignature"
          ref="sigInputRef"
          v-model="inlineSignatureDraft"
          class="qq-sig-input"
          placeholder="编辑个性签名..."
          @blur="commitInlineSigEdit"
          @keydown.enter="commitInlineSigEdit"
        />
        <span
          v-else
          class="qq-self-sig"
          title="点击直接修改个性签名"
          @click="startInlineSigEdit"
        >
          {{ profile.userSignature || '点击编辑个性签名' }}
        </span>
      </div>
      <div class="observation-pill" :class="{ live: streamActive, paused: observationPreferences.enabled && observationPreferences.paused }">
        <button type="button" class="observation-pill-entry" :title="lastAckStatus || observationPillText" @click="showObservationModal = true">
          <i class="observation-dot" aria-hidden="true" />
          <span>{{ observationPillText }}</span>
        </button>
        <button
          v-if="observationPreferences.enabled" type="button" class="observation-pill-action"
          :title="observationPreferences.paused ? '恢复观察' : '暂停观察'"
          :aria-label="observationPreferences.paused ? '恢复观察' : '暂停观察'"
          @click="toggleObservationPause"
        >
          <svg viewBox="0 0 20 20" width="13" height="13" fill="currentColor" aria-hidden="true">
            <path v-if="observationPreferences.paused" d="M6 3.5 16 10 6 16.5Z" />
            <path v-else d="M6 4h3v12H6zm5 0h3v12h-3z" />
          </svg>
        </button>
      </div>
      <div class="observation-toast" :class="{ visible: observationToast }" role="status">{{ observationToast }}</div>
      <div v-if="runtime === 'tauri-windows'" class="qq-window-actions">
        <button type="button" title="隐藏至系统托盘保持后台运行" @click="enterBackground">
          <MobileIcon name="tray" /><span>后台挂机</span>
        </button>
        <button type="button" aria-label="最小化" title="最小化" @click="minimizeWindow">
          <MobileIcon name="minus" />
        </button>
      </div>
    </header>

    <div class="qq-main">
      <!-- Column 1: Far-left Narrow Icon Rail -->
      <nav class="qq-rail">
        <div class="rail-top">
          <button
            class="rail-btn"
            :class="{ active: activeNav === 'chat' }"
            title="消息"
            @click="activeNav = 'chat'"
          >
            <svg viewBox="0 0 24 24" width="21" height="21" fill="none" stroke="currentColor" stroke-width="1.8">
              <path d="M21 11.5a8.38 8.38 0 0 1-.9 3.8 8.5 8.5 0 0 1-7.6 4.7 8.38 8.38 0 0 1-3.8-.9L3 21l1.9-5.7a8.38 8.38 0 0 1-.9-3.8 8.5 8.5 0 0 1 4.7-7.6 8.38 8.38 0 0 1 3.8-.9h.5a8.48 8.48 0 0 1 8 8v.5z"/>
            </svg>
            <span v-if="unreadChatCount" class="rail-badge">{{ unreadChatCount > 99 ? '99+' : unreadChatCount }}</span>
          </button>

          <button
            class="rail-btn"
            :class="{ active: activeNav === 'contacts' }"
            title="联系人"
            @click="activeNav = 'contacts'"
          >
            <svg viewBox="0 0 24 24" width="21" height="21" fill="none" stroke="currentColor" stroke-width="1.8">
              <path d="M20 21v-2a4 4 0 0 0-4-4H8a4 4 0 0 0-4 4v2"/>
              <circle cx="12" cy="7" r="4"/>
            </svg>
          </button>

          <button
            class="rail-btn"
            :class="{ active: activeNav === 'moments' }"
            title="空间动态"
            @click="activeNav = 'moments'"
          >
            <svg viewBox="0 0 24 24" width="21" height="21" fill="none" stroke="currentColor" stroke-width="1.8">
              <polygon points="12 2 15.09 8.26 22 9.27 17 14.14 18.18 21.02 12 17.77 5.82 21.02 7 14.14 2 9.27 8.91 8.26 12 2"/>
            </svg>
            <span v-if="unreadMomentsCount > 0" class="rail-badge">{{ unreadMomentsCount }}</span>
          </button>
          <button type="button" class="rail-btn" :class="{ active: showObservationModal }" title="共享环境 · 单向窥视" aria-label="共享环境 · 单向窥视" @click="showObservationModal = true">
            <svg viewBox="0 0 24 24" width="21" height="21" fill="none" stroke="currentColor" stroke-width="1.8" aria-hidden="true">
              <path d="M2 12s3.5-6.5 10-6.5S22 12 22 12s-3.5 6.5-10 6.5S2 12 2 12Z" />
              <circle cx="12" cy="12" r="2.8" />
            </svg>
          </button>
        </div>

        <div class="rail-bottom">
          <button class="rail-btn" title="打开 Koishi 后台控制台" @click="openExternalConsole">
            <svg viewBox="0 0 24 24" width="20" height="20" fill="none" stroke="currentColor" stroke-width="1.8">
              <rect x="3" y="3" width="7" height="7" rx="1"/>
              <rect x="14" y="3" width="7" height="7" rx="1"/>
              <rect x="14" y="14" width="7" height="7" rx="1"/>
              <rect x="3" y="14" width="7" height="7" rx="1"/>
            </svg>
          </button>
          <button class="rail-btn" title="连接设置" @click="showConnectionModal = true">
            <svg viewBox="0 0 24 24" width="20" height="20" fill="none" stroke="currentColor" stroke-width="1.8">
              <line x1="3" y1="6" x2="21" y2="6"/>
              <line x1="3" y1="12" x2="21" y2="12"/>
              <line x1="3" y1="18" x2="21" y2="18"/>
            </svg>
          </button>
        </div>
      </nav>

      <!-- Column 2: Sessions and contacts -->
      <aside v-if="activeNav !== 'moments'" class="qq-list-pane">
        <div class="mobile-only mobile-list-tools">
          <label class="mobile-search">
            <input v-model="searchQuery" type="search" aria-label="搜索会话" placeholder=" " />
            <span><MobileIcon name="search" />搜索</span>
          </label>
          <button type="button" class="mobile-gateway" @click="openMobileGatewaySettings">
            <MobileIcon name="monitor" />
            <span>{{ mobileGatewayLabel }}</span>
            <MobileIcon name="next" />
          </button>
        </div>
        <div class="qq-search-bar">
          <div class="search-input-wrap">
            <svg viewBox="0 0 24 24" width="14" height="14" fill="none" stroke="currentColor" stroke-width="2">
              <circle cx="11" cy="11" r="8"/>
              <line x1="21" y1="21" x2="16.65" y2="16.65"/>
            </svg>
            <input v-model="searchQuery" type="text" placeholder="搜索" />
          </div>
          <button class="plus-btn" title="修改个人资料" @click="openProfileEditor">
            +
          </button>
        </div>

        <!-- Chat Sessions -->
        <div v-if="activeNav === 'chat'" class="session-scroll">
          <div
            v-for="conv in filteredConversations"
            :key="conv.conversationId"
            class="session-item"
            :class="{ active: conv.conversationId === activeConversationId }"
            tabindex="0"
            role="button"
            @click="openMobileChat(conv.conversationId)"
            @keydown.enter="openMobileChat(conv.conversationId)"
            @keydown.space.prevent="openMobileChat(conv.conversationId)"
          >
            <div class="session-avatar">
              <img v-if="resolvedCharAvatar" :src="resolvedCharAvatar" alt="" />
              <span v-else>{{ charInitial }}</span>
              <span v-if="conv.unreadCount" class="mobile-only mobile-session-badge">{{ conv.unreadCount > 99 ? '99+' : conv.unreadCount }}</span>
            </div>
            <div class="session-info">
              <div class="session-row-top">
                <span class="session-title">{{ conv.title }}</span>
                <span v-if="conv.unreadCount" class="desktop-session-badge">{{ conv.unreadCount > 99 ? '99+' : conv.unreadCount }}</span>
                <span v-if="conv.lastMessage" class="session-time">{{ formatClock(conv.lastMessage.createdAt) }}</span>
              </div>
              <div class="session-preview">
                <template v-if="activeTyping && conv.conversationId === activeConversationId">
                  <span class="typing-text">对方正在输入...</span>
                </template>
                <template v-else>
                  {{ conv.lastMessage?.content || (conv.lastMessage?.attachments?.length ? '[图片/语音]' : character.signature || '') }}
                </template>
              </div>
            </div>
          </div>
          <div v-if="!filteredConversations.length" class="mobile-only mobile-list-empty">{{ searchQuery.trim() ? '没有匹配的会话' : status === 'connected' ? '暂无会话' : '连接服务端后查看消息' }}</div>
        </div>

        <!-- Contacts View (Pure 1v1 Character Card) -->
        <div v-else class="contacts-pane">
          <div class="contact-card desktop-only" @click="activeNav = 'chat'">
            <div class="session-avatar">
              <img v-if="resolvedCharAvatar" :src="resolvedCharAvatar" alt="" />
              <span v-else>{{ charInitial }}</span>
            </div>
            <div class="session-info">
              <div class="session-title">{{ character.characterName }}</div>
              <div class="session-preview">{{ character.signature || character.location || '在线' }}</div>
            </div>
          </div>
          <button v-if="!searchQuery.trim() || character.characterName.toLowerCase().includes(searchQuery.trim().toLowerCase())" class="contact-card mobile-only mobile-contact" type="button" @click="openMobileContact">
            <div class="session-avatar">
              <img v-if="resolvedCharAvatar" :src="resolvedCharAvatar" alt="" />
              <span v-else>{{ charInitial }}</span>
            </div>
            <div class="session-info">
              <div class="session-title">{{ character.characterName }}</div>
              <div class="session-preview">{{ character.signature || character.location || (character.online ? '在线' : '离线') }}</div>
            </div>
            <MobileIcon name="next" />
          </button>
        </div>
      </aside>

      <!-- Column 3A: Qzone / Moments Space Stage (When Star Icon Selected) -->
      <section v-if="activeNav === 'moments'" class="qq-moments-stage">
        <div class="moments-scroll">
          <!-- Qzone Cover Banner -->
          <div class="qzone-banner">
            <div class="qzone-banner-overlay" />
            <div class="mobile-only mobile-zone-tools">
              <button type="button" class="mobile-icon-btn" aria-label="返回消息" @click="activeNav = 'chat'"><MobileIcon name="back" /></button>
              <button type="button" class="mobile-zone-observe" @click="showObservationModal = true"><MobileIcon name="heart" />空间共处</button>
              <button type="button" class="mobile-icon-btn" aria-label="刷新空间动态" @click="syncMoments"><MobileIcon name="bell" /></button>
              <button type="button" class="mobile-icon-btn" aria-label="连接设置" @click="showConnectionModal = true"><MobileIcon name="settings" /></button>
            </div>
            <div class="qzone-banner-tools">
              <button class="header-icon-btn qzone-back-btn" type="button" title="返回消息" aria-label="返回消息" @click="activeNav = 'chat'">
                <svg viewBox="0 0 24 24" width="18" height="18" fill="none" stroke="currentColor" stroke-width="1.7" aria-hidden="true">
                  <path d="m12 19-7-7 7-7m-7 7h14"/>
                </svg>
              </button>
              <button class="header-icon-btn" type="button" title="刷新空间动态" aria-label="刷新空间动态" @click="syncMoments">
                <svg viewBox="0 0 24 24" width="18" height="18" fill="none" stroke="currentColor" stroke-width="1.7" aria-hidden="true">
                  <polyline points="23 4 23 10 17 10"/>
                  <path d="M20.49 15a9 9 0 1 1-2.12-9.36L23 10"/>
                </svg>
              </button>
            </div>
            <div class="qzone-profile-strip">
              <div class="qzone-meta-text">
                <div class="qzone-title">{{ profile.userName || profile.userId }} 的空间</div>
                <div class="qzone-sig">{{ profile.userSignature || '记录生活里的每一个片段' }}</div>
              </div>
              <div class="qzone-big-avatar" @click="openProfileEditor">
                <img v-if="resolvedUserAvatar" :src="resolvedUserAvatar" alt="" />
                <span v-else>{{ userInitial }}</span>
              </div>
            </div>
            <div class="mobile-only mobile-zone-profile">
              <button class="mobile-avatar" type="button" aria-label="编辑个人资料" @click="openProfileEditor">
                <img v-if="resolvedUserAvatar" :src="resolvedUserAvatar" alt="" />
                <span v-else>{{ userInitial }}</span>
              </button>
              <div class="mobile-zone-identity">
                <strong>{{ profile.userName || profile.userId }}</strong>
                <span><MobileIcon name="eye" />动态 {{ moments.length }} 条 · 与 {{ character.characterName }} 共处空间</span>
                <span v-if="profile.userSignature">{{ profile.userSignature }}</span>
              </div>
            </div>
          </div>

          <nav class="mobile-only mobile-zone-actions" aria-label="空间操作">
            <button type="button" @click="focusMomentEditor"><MobileIcon name="message" />说说</button>
            <button type="button" @click="momentImageInputRef?.click()"><MobileIcon name="image" />相册</button>
            <button type="button" @click="syncMoments"><MobileIcon name="refresh" />刷新</button>
            <button type="button" @click="showObservationModal = true"><MobileIcon name="eye" />共处窥视</button>
            <button type="button" @click="openProfileEditor"><MobileIcon name="settings" />设置</button>
          </nav>
          <div v-if="!momentComposerOpen" class="mobile-only mobile-zone-compose">
            <button type="button" class="mobile-zone-placeholder" @click="focusMomentEditor">分享新鲜事...</button>
            <button type="button" class="mobile-icon-btn" aria-label="添加动态图片" @click="momentImageInputRef?.click()"><MobileIcon name="image" /></button>
            <button type="button" class="mobile-icon-btn" aria-label="展开动态编辑器" @click="focusMomentEditor"><MobileIcon name="edit" /></button>
          </div>

          <!-- Publish Shuoshuo Composer Card -->
          <div class="qzone-composer-card" :class="{ 'mobile-composer-closed': !momentComposerOpen }">
            <textarea
              ref="momentEditorRef"
              v-model="momentDraftText"
              rows="3"
              class="qzone-textarea"
              aria-label="分享新鲜事"
              placeholder="分享新鲜事...（发布后对方会在日常生活中刷到你的动态）"
              @keydown.esc="mobileMomentExpanded = false"
            />

            <div v-if="momentImages.length" class="qzone-img-preview-grid">
              <div v-for="img in momentImages" :key="img.id" class="qzone-preview-cell">
                <img :src="resolveMediaUrl(img.url)" alt="" />
                <button class="remove-dot" @click="removeMomentImage(img.id)">✕</button>
              </div>
            </div>

            <div class="qzone-composer-bar">
              <div class="qzone-composer-tools">
                <input
                  ref="momentImageInputRef"
                  type="file"
                  multiple
                  accept="image/*"
                  hidden
                  @change="handleMomentImagesSelected"
                />
                <button class="qz-tool-btn" @click="momentImageInputRef?.click()">
                  🖼 添加图片
                </button>
                <select v-model="momentVisibility" class="qz-vis-select">
                  <option value="friends">好友可见</option>
                  <option value="public">所有人可见</option>
                  <option value="private">仅自己可见（私密日记）</option>
                </select>
              </div>
              <button
                class="qz-publish-btn"
                :disabled="uploading || (!momentDraftText.trim() && !momentImages.length)"
                @click="handlePublishMoment"
              >
                {{ uploading ? '上传中...' : '发表说说' }}
              </button>
              <button v-if="!momentDraftText.trim() && !momentImages.length" type="button" class="mobile-only mobile-icon-btn" aria-label="收起动态编辑器" @click="mobileMomentExpanded = false"><MobileIcon name="back" /></button>
            </div>
          </div>

          <!-- Moments Feed List -->
          <div v-if="!moments.length" class="qzone-empty">
            还没有动态，发一条说说试试吧 ✨
          </div>

          <article v-for="post in moments" :key="post.postId" class="qzone-post-card">
            <div class="qz-post-header">
              <div class="session-avatar">
                <template v-if="post.authorRole === 'character'">
                  <img v-if="resolvedCharAvatar" :src="resolvedCharAvatar" alt="" />
                  <span v-else>{{ charInitial }}</span>
                </template>
                <template v-else>
                  <img v-if="resolveMediaUrl(post.authorAvatar) || resolvedUserAvatar" :src="resolveMediaUrl(post.authorAvatar) || resolvedUserAvatar" alt="" />
                  <span v-else>{{ userInitial }}</span>
                </template>
              </div>
              <div class="qz-post-author">
                <div class="qz-author-name">{{ post.authorName }}</div>
                <div class="qz-post-time">
                  {{ formatDateTime(post.createdAt) }}
                  <span v-if="post.visibility === 'private'" class="vis-tag">仅自己可见</span>
                </div>
              </div>
              <button
                v-if="post.authorRole === 'user'"
                class="qz-del-btn"
                title="删除说说"
                @click="deleteMoment(post.postId)"
              >
                删除
              </button>
              <div class="mobile-only mobile-post-menu">
                <button type="button" class="mobile-icon-btn" aria-label="动态选项" :aria-expanded="mobilePostMenu === post.postId" @click.stop="mobilePostMenu = mobilePostMenu === post.postId ? null : post.postId"><MobileIcon name="more" /></button>
                <div v-if="mobilePostMenu === post.postId" class="mobile-post-options">
                  <span>{{ momentVisibilityLabels[post.visibility] }}</span>
                  <button v-if="post.authorRole === 'user'" type="button" @click="deleteMoment(post.postId)">删除动态</button>
                </div>
              </div>
            </div>

            <div v-if="post.content" class="qz-post-content">{{ post.content }}</div>

            <div v-if="post.images?.length" class="qz-post-images" :class="`count-${Math.min(3, post.images.length)}`">
              <img
                v-for="img in post.images"
                :key="img.id"
                :src="resolveMediaUrl(img.url)"
                alt=""
                loading="lazy"
              />
            </div>

            <div class="qz-post-actions">
              <time class="mobile-only mobile-post-time" :datetime="post.createdAt">{{ formatDateTime(post.createdAt) }}</time>
              <button
                class="qz-act-btn"
                :class="{ liked: isLikedByMe(post) }"
                aria-label="赞"
                @click="toggleMomentLike(post.postId)"
              >
                <span class="desktop-only">{{ isLikedByMe(post) ? '❤️' : '🤍' }}</span>
                <span class="desktop-only">赞{{ post.likes.length ? ` (${post.likes.length})` : '' }}</span>
                <span class="mobile-only"><MobileIcon name="like" /></span>
              </button>
              <button class="qz-act-btn" aria-label="评论" @click="openCommentBox(post)">
                <span class="desktop-only">💬</span>
                <span class="desktop-only">评论{{ post.comments.length ? ` (${post.comments.length})` : '' }}</span>
                <span class="mobile-only"><MobileIcon name="message" /></span>
              </button>
              <button type="button" class="mobile-only mobile-icon-btn mobile-visibility" :aria-label="momentVisibilityLabels[post.visibility]" @click.stop="mobilePostMenu = mobilePostMenu === post.postId ? null : post.postId"><MobileIcon name="eye" /></button>
            </div>

            <div v-if="post.likes.length || post.comments.length || activeCommentPostId === post.postId" class="qz-social-box">
              <div v-if="post.likes.length" class="qz-likes-line">
                <span class="desktop-only">❤️</span><span class="mobile-only"><MobileIcon name="like" /></span> {{ post.likes.map(l => l.userName).join('、') }} 觉得很赞
              </div>

              <div v-if="post.comments.length" class="qz-comments-list">
                <div
                  v-for="cmt in post.comments"
                  :key="cmt.commentId"
                  class="qz-comment-row"
                  @click="openCommentBox(post, cmt.authorName)"
                >
                  <span class="cmt-author">{{ cmt.authorName }}</span>
                  <template v-if="cmt.replyToName">
                    <span class="cmt-reply-word"> 回复 </span>
                    <span class="cmt-author">{{ cmt.replyToName }}</span>
                  </template>
                  <span>：{{ cmt.content }}</span>
                </div>
              </div>

              <div v-if="activeCommentPostId === post.postId" class="qz-comment-input-row">
                <input
                  v-model="commentDrafts[post.postId]"
                  type="text"
                  :placeholder="activeCommentReplyTo ? `回复 ${activeCommentReplyTo}：` : '写评论...'"
                  @keydown.enter="submitMomentComment(post.postId)"
                />
                <button class="qz-cmt-send" @click="submitMomentComment(post.postId)">发送</button>
              </div>
            </div>
          </article>
        </div>
      </section>

      <!-- Column 3B: 1v1 Chat Stage -->
      <section v-else class="qq-chat-pane">
        <header class="mobile-only mobile-chat-header">
          <button type="button" class="mobile-icon-btn" aria-label="返回消息" @click="closeMobileChat"><MobileIcon name="back" /></button>
          <button type="button" class="mobile-peer" aria-label="查看角色资料" @click="showCharacterInfoDrawer = true">
            <strong>{{ character.characterName }}</strong>
            <span><i v-if="!activeTyping" class="mobile-dot" :class="{ online: status === 'connected' && character.online }" />
              {{ activeTyping ? '对方正在输入...' : status === 'connected' && character.online ? '在线 - WiFi' : character.location || '离线' }}
              <MobileIcon name="next" />
            </span>
          </button>
          <button type="button" class="mobile-icon-btn" :class="{ 'observation-status': streamActive }" aria-label="共享环境 · 单向窥视" @click="showObservationModal = true"><MobileIcon name="eye" /></button>
          <button type="button" class="mobile-icon-btn" aria-label="聊天详情" @click="showCharacterInfoDrawer = !showCharacterInfoDrawer"><MobileIcon name="menu" /></button>
        </header>
        <header class="chat-top-header">
          <div class="chat-title-group">
            <div class="chat-peer-texts" @click="showCharacterInfoDrawer = !showCharacterInfoDrawer">
              <div class="chat-peer-line">
                <span class="chat-peer-name">{{ activeConversation?.title || character.characterName }}</span>
                <span class="peer-status-dot" :class="{ online: status === 'connected' && character.online }" />
                <span v-if="activeTyping" class="header-typing-hint">正在输入...</span>
              </div>
              <div v-if="character.signature" class="chat-peer-sig">{{ character.signature }}</div>
            </div>
          </div>

          <div class="chat-top-tools">
            <button class="header-icon-btn" title="空间动态" @click="activeNav = 'moments'">
              <svg viewBox="0 0 24 24" width="18" height="18" fill="none" stroke="currentColor" stroke-width="1.7">
                <polygon points="12 2 15.09 8.26 22 9.27 17 14.14 18.18 21.02 12 17.77 5.82 21.02 7 14.14 2 9.27 8.91 8.26 12 2"/>
              </svg>
            </button>
            <button class="header-icon-btn" title="同步聊天记录" @click="syncHistory">
              <svg viewBox="0 0 24 24" width="18" height="18" fill="none" stroke="currentColor" stroke-width="1.7">
                <polyline points="23 4 23 10 17 10"/>
                <path d="M20.49 15a9 9 0 1 1-2.12-9.36L23 10"/>
              </svg>
            </button>
            <button class="header-icon-btn" title="详情" @click="showCharacterInfoDrawer = !showCharacterInfoDrawer">
              <svg viewBox="0 0 24 24" width="18" height="18" fill="none" stroke="currentColor" stroke-width="1.8">
                <circle cx="5" cy="12" r="1.5"/>
                <circle cx="12" cy="12" r="1.5"/>
                <circle cx="19" cy="12" r="1.5"/>
              </svg>
            </button>
          </div>
        </header>

        <div v-if="lastError && status === 'error'" class="subtle-offline-bar" @click="showConnectionModal = true">
          <span>当前未连接（{{ lastError }}），点击检查连接</span>
        </div>

        <!-- Scrollable Messages -->
        <div ref="messageListRef" class="qq-msg-scroll">
          <template v-for="(msg, idx) in activeMessages" :key="msg.messageId">
            <div v-if="shouldShowTimestamp(idx)" class="time-divider">
              <span>{{ formatClock(msg.createdAt) }}</span>
            </div>

            <div class="qq-msg-item" :class="msg.senderRole === 'user' ? 'is-self' : 'is-peer'">
              <div class="msg-avatar" @click="msg.senderRole === 'user' ? openProfileEditor() : (showCharacterInfoDrawer = true)">
                <template v-if="msg.senderRole === 'user'">
                  <img v-if="resolvedUserAvatar" :src="resolvedUserAvatar" alt="" />
                  <span v-else>{{ userInitial }}</span>
                </template>
                <template v-else>
                  <img v-if="resolvedCharAvatar" :src="resolvedCharAvatar" alt="" />
                  <span v-else>{{ charInitial }}</span>
                </template>
              </div>

              <div class="msg-content-wrap" :class="{ 'mobile-show-message-actions': mobileMessageActions === msg.messageId }">
                <div class="qq-bubble" :class="{ 'media-only': !msg.content && !msg.quote && msg.attachments?.length && msg.attachments.every(att => att.kind === 'sticker' || att.kind === 'audio') }">
                  <div v-if="msg.quote" class="qq-quote">
                    <span class="qq-quote-name">{{ msg.quote.senderName }}：</span>
                    <span>{{ msg.quote.preview }}</span>
                  </div>
                  <button type="button" class="mobile-only mobile-message-options" aria-label="消息操作" :aria-expanded="mobileMessageActions === msg.messageId" @click.stop="mobileMessageActions = mobileMessageActions === msg.messageId ? null : msg.messageId; activeReactionPickerMsgId = null"><MobileIcon name="more" /></button>

                  <div v-if="msg.content" class="qq-text">{{ msg.content }}</div>

                  <div v-if="msg.attachments?.length" class="qq-attachments">
                    <template v-for="att in msg.attachments" :key="att.id">
                      <img
                        v-if="att.kind === 'image' || att.kind === 'sticker'"
                        :src="resolveMediaUrl(att.url)"
                        :class="att.kind === 'sticker' ? 'qq-sticker' : 'qq-img'"
                        loading="lazy"
                      />
                      <VoiceBubble v-else-if="att.kind === 'audio'" :src="resolveMediaUrl(att.url)"
                        :duration-ms="att.durationMs" @play="claimAudio" />
                      <a
                        v-else
                        :href="resolveMediaUrl(att.url)"
                        target="_blank"
                        rel="noreferrer"
                        class="qq-file"
                      >
                        📄 {{ att.name || '文件' }}
                      </a>
                    </template>
                  </div>

                  <div class="bubble-actions" @click.stop>
                    <template v-if="stickersEnabled">
                      <template v-for="(att, index) in msg.attachments" :key="att.id">
                        <button v-if="att.kind === 'image' || att.kind === 'sticker'" type="button"
                          @click="favoriteAttachment(att)">收藏表情{{ msg.attachments!.length > 1 ? ' ' + (index + 1) : '' }}</button>
                      </template>
                    </template>
                    <button title="回复" @click="replyingTo = msg; mobileMessageActions = null">↩</button>
                    <button
                      title="贴表情"
                      @click="activeReactionPickerMsgId = activeReactionPickerMsgId === msg.messageId ? null : msg.messageId"
                    >
                      ☺
                    </button>
                  </div>

                  <div v-if="activeReactionPickerMsgId === msg.messageId" class="reaction-float" @click.stop>
                    <button
                      v-for="(emoji, rKey) in REACTION_MAP"
                      :key="rKey"
                      @click="toggleReaction(msg.messageId, rKey as NativeReactionName); activeReactionPickerMsgId = null"
                    >
                      {{ emoji }}
                    </button>
                  </div>
                </div>

                <div v-if="msg.reactions?.length" class="qq-reactions">
                  <button
                    v-for="[rKey, info] in groupReactions(msg)"
                    :key="rKey"
                    class="qq-reaction-pill"
                    :class="{ mine: info.mine }"
                    @click="toggleReaction(msg.messageId, rKey)"
                  >
                    <span>{{ REACTION_MAP[rKey] || '👍' }}</span>
                    <span>{{ info.count }}</span>
                  </button>
                </div>
              </div>
            </div>
          </template>
        </div>

        <!-- Bottom Split Input Area -->
        <footer class="qq-input-pane">
          <input ref="stickerInput" type="file" accept="image/*" hidden @change="uploadSticker" />
          <div v-if="showFacePicker" class="qq-face-popover" @click.stop>
            <div class="picker-tabs" aria-label="表情类型">
              <button type="button" :aria-pressed="pickerTab === 'faces'" @click="pickerTab = 'faces'">默认表情</button>
              <button type="button" :aria-pressed="pickerTab === 'stickers'" @click="pickerTab = 'stickers'; requestStickers()">我的表情</button>
            </div>
            <div v-if="pickerTab === 'faces'" class="picker-grid">
              <button v-for="(emoji, fKey) in FACE_MAP" :key="fKey" type="button" :title="fKey"
                @click="handleSend(fKey as NativeFaceSemantic)">{{ emoji }}</button>
            </div>
            <template v-else>
              <div v-if="stickersEnabled" class="picker-grid">
                <button v-for="item in stickers" :key="item.assetId" type="button" :title="item.name" @click="pickSticker(item)">
                  <img :src="resolveMediaUrl(item.url)" :alt="item.name" />
                </button>
                <button type="button" class="sticker-upload" :disabled="uploading || status !== 'connected'"
                  @click="stickerInput?.click()">＋ 上传表情</button>
              </div>
              <p v-if="status !== 'connected'">连接服务端后可查看表情。</p>
              <p v-else-if="!stickersEnabled">服务端暂未启用表情收藏。</p>
              <p v-else-if="!stickers.length">上传图片，或在聊天中选择「收藏表情」。</p>
            </template>
          </div>
          <div v-if="isRecordingAudio" class="recording-strip">
            <span class="recording-indicator">录音中</span>
            <time>{{ formatRecordingTime(recordingElapsed) }}</time>
            <span class="recording-wave" aria-hidden="true">
              <i v-for="(height, index) in recordingWave" :key="index"
                :style="{ height: height + 'px', animationDelay: index * 60 + 'ms' }" />
            </span>
            <button type="button" class="btn-secondary" @click="stopVoiceRecording(false)">丢弃</button>
            <button type="button" class="btn-primary" @click="finishVoiceRecording">确认发送</button>
          </div>

          <div class="qq-toolbar chat-toolbar">
            <div class="qq-toolbar-left">
              <input ref="imageInputRef" type="file" multiple accept="image/*" hidden @change="handleFileSelected" />
              <input ref="fileInputRef" type="file" multiple accept="*/*" hidden @change="handleFileSelected" />

              <button class="tb-icon" title="表情" @click.stop="togglePicker()">
                <svg viewBox="0 0 24 24" width="19" height="19" fill="none" stroke="currentColor" stroke-width="1.7">
                  <circle cx="12" cy="12" r="10"/>
                  <path d="M8 14s1.5 2 4 2 4-2 4-2"/>
                  <line x1="9" y1="9" x2="9.01" y2="9"/>
                  <line x1="15" y1="9" x2="15.01" y2="9"/>
                </svg>
              </button>

              <button class="tb-icon" title="发送图片" @click="imageInputRef?.click()">
                <svg viewBox="0 0 24 24" width="19" height="19" fill="none" stroke="currentColor" stroke-width="1.7">
                  <rect x="3" y="3" width="18" height="18" rx="2" ry="2"/>
                  <circle cx="8.5" cy="8.5" r="1.5"/>
                  <polyline points="21 15 16 10 5 21"/>
                </svg>
              </button>

              <button class="tb-icon" title="发送文件" @click="fileInputRef?.click()">
                <svg viewBox="0 0 24 24" width="19" height="19" fill="none" stroke="currentColor" stroke-width="1.7">
                  <path d="M22 19a2 2 0 0 1-2 2H4a2 2 0 0 1-2-2V5a2 2 0 0 1 2-2h5l2 3h9a2 2 0 0 1 2 2z"/>
                </svg>
              </button>

              <button
                class="tb-icon"
                :class="{ recording: isRecordingAudio }"
                title="语音消息"
                @click="startVoiceRecording" :disabled="recordingPending || isRecordingAudio || uploading"
              >
                <svg viewBox="0 0 24 24" width="19" height="19" fill="none" stroke="currentColor" stroke-width="1.7">
                  <path d="M12 1a3 3 0 0 0-3 3v8a3 3 0 0 0 6 0V4a3 3 0 0 0-3-3z"/>
                  <path d="M19 10v2a7 7 0 0 1-14 0v-2"/>
                  <line x1="12" y1="19" x2="12" y2="23"/>
                  <line x1="8" y1="23" x2="16" y2="23"/>
                </svg>
              </button>
              <button type="button" class="tb-icon" :disabled="snapshotPending" title="拍环境快照" aria-label="拍环境快照" @click="quickObservationSnapshot">
                <svg viewBox="0 0 24 24" width="19" height="19" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linejoin="round" aria-hidden="true">
                  <path d="M3 7h4l2-3h6l2 3h4v13H3z" />
                  <circle cx="12" cy="13" r="3.3" />
                </svg>
              </button>
            </div>

            <div class="qq-toolbar-right">
              <button class="tb-icon" title="消息记录" @click="syncHistory">
                <svg viewBox="0 0 24 24" width="18" height="18" fill="none" stroke="currentColor" stroke-width="1.7">
                  <circle cx="12" cy="12" r="10"/>
                  <polyline points="12 6 12 12 16 14"/>
                </svg>
              </button>
            </div>
          </div>

          <div v-if="replyingTo" class="qq-reply-strip">
            <span>回复 {{ replyingTo.senderName }}：{{ replyingTo.content.slice(0, 60) }}</span>
            <button @click="replyingTo = null">✕</button>
          </div>

          <div v-if="pendingAttachments.length" class="qq-att-strip">
            <div v-for="att in pendingAttachments" :key="att.id" class="att-thumb">
              <img v-if="att.kind === 'image'" :src="resolveMediaUrl(att.url)" alt="" />
              <span v-else>{{ att.name || att.kind }}</span>
              <button @click="removePendingAttachment(att.id)">✕</button>
            </div>
          </div>

          <textarea
            v-model="draftText"
            class="qq-editor"
            placeholder=""
            @keydown="handleKeydown"
            @paste="handlePaste"
          />

          <div class="qq-send-row">
            <div class="qq-send-split" @click.stop>
              <button
                class="send-main"
                :disabled="uploading || (!draftText.trim() && !pendingAttachments.length)"
                @click="handleSend()"
              >
                {{ uploading ? '发送中' : '发送' }}
              </button>
              <button class="send-arrow" @click="showSendMenu = !showSendMenu">▾</button>

              <div v-if="showSendMenu" class="send-mode-menu">
                <button :class="{ selected: sendKeyMode === 'enter' }" @click="sendKeyMode = 'enter'; showSendMenu = false">
                  按 Enter 键发送消息
                </button>
                <button :class="{ selected: sendKeyMode === 'ctrl-enter' }" @click="sendKeyMode = 'ctrl-enter'; showSendMenu = false">
                  按 Ctrl+Enter 键发送消息
                </button>
              </div>
            </div>
          </div>

          <div class="mobile-only mobile-input-bar">
            <button type="button" class="mobile-icon-btn" :class="{ 'mobile-recording': isRecordingAudio }" aria-label="开始录音" :aria-pressed="isRecordingAudio" @click="startVoiceRecording" :disabled="recordingPending || isRecordingAudio || uploading"><MobileIcon name="mic" /></button>
            <textarea v-model="draftText" rows="1" class="mobile-editor" aria-label="消息输入" enterkeyhint="send" @keydown="handleMobileKeydown" @paste="handlePaste" @focus="mobileTrayOpen = false; showFacePicker = false" />
            <button type="button" class="mobile-icon-btn" aria-label="表情" :aria-expanded="showFacePicker" @click.stop="togglePicker()"><MobileIcon name="smile" /></button>
            <button v-if="draftText.trim() || pendingAttachments.length" type="button" class="mobile-send" :disabled="uploading" @click="handleSend()">{{ uploading ? '发送中' : '发送' }}</button>
            <button v-else type="button" class="mobile-icon-btn" aria-label="聊天更多操作" :aria-expanded="mobileTrayOpen" @click="mobileTrayOpen = !mobileTrayOpen; showFacePicker = false"><MobileIcon name="circlePlus" /></button>
          </div>
          <div v-if="mobileTrayOpen" class="mobile-only mobile-chat-tray">
            <button type="button" @click="togglePicker('stickers')"><MobileIcon name="smile" />我的表情</button>
            <button type="button" @click="imageInputRef?.click(); mobileTrayOpen = false"><MobileIcon name="image" />相册图片</button>
            <button type="button" @click="fileInputRef?.click(); mobileTrayOpen = false"><MobileIcon name="file" />文件</button>
            <button type="button" :disabled="snapshotPending" @click="quickObservationSnapshot(); mobileTrayOpen = false"><MobileIcon name="camera" />拍环境快照</button>
            <button type="button" @click="showObservationModal = true; mobileTrayOpen = false"><MobileIcon name="eye" />共享环境设置</button>
            <button type="button" @click="syncHistory(); mobileTrayOpen = false"><MobileIcon name="history" />同步记录</button>
          </div>
        </footer>

        <!-- Right Detail Drawer (Read-only Character Profile synced from Koishi) -->
        <aside v-if="showCharacterInfoDrawer" class="qq-detail-drawer">
          <div class="drawer-head">
            <span>资料卡</span>
            <button class="tb-icon" @click="showCharacterInfoDrawer = false">✕</button>
          </div>
          <div class="drawer-card">
            <div class="session-avatar large">
              <img v-if="resolvedCharAvatar" :src="resolvedCharAvatar" alt="" />
              <span v-else>{{ charInitial }}</span>
            </div>
            <div class="drawer-name">{{ character.characterName }}</div>
            <div v-if="character.signature" class="drawer-sig">「{{ character.signature }}」</div>
            <div v-if="character.location" class="drawer-meta">位置：{{ character.location }}</div>
            <div v-if="character.activity" class="drawer-meta">状态：{{ character.activity }}</div>
            <button class="drawer-link-btn" @click="activeNav = 'moments'; showCharacterInfoDrawer = false">
              查看空间动态 ↗
            </button>
          </div>
          <div class="drawer-tip">
            注：对方头像、姓名与签名均由 Koishi 后台「HDS Interlude → 当前故事 / 故事档案」管理并实时同步。
          </div>
        </aside>
        <button v-if="showCharacterInfoDrawer" type="button" class="mobile-only mobile-drawer-backdrop" aria-label="关闭聊天详情" @click="showCharacterInfoDrawer = false" />
      </section>
    </div>
    <nav class="mobile-only mobile-tabbar" aria-label="主导航">
      <button v-for="tab in mobileTabs" :key="tab.id" type="button" :aria-current="activeNav === tab.id ? 'page' : undefined" @click="activeNav = tab.id">
        <span><MobileIcon :name="tab.icon" /><i v-if="(tab.id === 'moments' && unreadMomentsCount) || (tab.id === 'chat' && unreadChatCount)" class="mobile-moments-dot"
          :aria-label="tab.id === 'chat' ? unreadChatCount + ' 条未读消息' : unreadMomentsCount + ' 条未读动态'" /></span>
        {{ tab.label }}
      </button>
    </nav>
    <div v-if="observationToast" class="mobile-only mobile-observation-toast" role="status">{{ observationToast }}</div>

    <dialog
      v-if="showObservationModal" ref="observationDialog" class="observation-dialog"
      aria-labelledby="observation-title" @close="showObservationModal = false; cancelMask()" @click="dismissObservationBackdrop"
    >
      <div class="modal-head">
        <span id="observation-title">环境共处与隐私</span>
        <button type="button" class="tb-icon" aria-label="关闭环境共处设置" autofocus @click="closeObservationModal">✕</button>
      </div>
      <div class="observation-body">
        <div class="observation-settings">
          <label class="observation-switch">
            <input v-model="observationPreferences.enabled" type="checkbox" role="switch" />
            启用单向环境共处
          </label>
          <label class="observation-switch">
            <input v-model="observationPreferences.paused" type="checkbox" role="switch" :disabled="!observationPreferences.enabled" />
            临时暂停观察
          </label>
          <span class="observation-badge">{{ observationServerLabel }}</span>
        </div>
        <div class="observation-settings">
          <div class="observation-sources" role="group" aria-label="画面来源">
            <button
              v-for="source in observationSources" :key="source.id" type="button"
              :aria-pressed="source.id === observationPreferences.medium"
              @click="observationPreferences.medium = source.id"
            >{{ source.label }}</button>
          </div>
          <select v-if="observationPreferences.medium === 'synthetic'" v-model="observationPreferences.syntheticPreset" aria-label="合成场景">
            <option value="desk-work">桌前工作</option>
            <option value="away-empty">暂时离开</option>
            <option value="night-lamp">夜间台灯</option>
            <option value="returning">回到座位</option>
          </select>
          <span v-else-if="streamActive" class="observation-badge">
            {{ observationPreferences.medium === 'camera' && cameraAuthorized ? '摄像头已授权' : screenAuthorized ? '屏幕共享已授权' : '画面已就绪' }}
          </span>
          <button
            v-else type="button" class="btn-secondary small"
            :disabled="!observationPreferences.enabled || observationPreferences.paused || permissionPending"
            @click="authorizeSource"
          >{{ permissionPending ? '等待授权…' : observationPreferences.medium === 'camera' ? '授权开启摄像头' : '授权选择屏幕窗口' }}</button>
        </div>
        <p v-if="permissionError" class="observation-error" role="alert">{{ permissionError }}</p>
        <p class="observation-privacy">默认静默 · 绝不采集麦克风音频 · 原始画面仅驻留内存阅后即焚</p>
        <div class="observation-strategy">
          <label class="form-field">
            首选观察策略
            <select v-model="observationPreferences.preferredPolicy">
              <option v-if="observationPreferences.preferredPolicy === 'disabled'" value="disabled">关闭</option>
              <option value="manual">手动快照</option>
              <option value="on-user-message">发消息时采样</option>
              <option value="on-advance">叙事推进时采样</option>
              <option value="adaptive">自适应</option>
            </select>
          </label>
          <label class="form-field">
            <span class="observation-range-label"><span>保留最近 {{ observationPreferences.bufferDurationSec }} 秒</span><span>内存缓冲 {{ bufferedFrameCount }} 帧</span></span>
            <input v-model.number="observationPreferences.bufferDurationSec" type="range" min="10" max="60" />
          </label>
        </div>
        <div class="observation-preview-head">
          <strong>实时预览与隐私遮罩</strong><span>拖动画面可添加遮罩</span>
        </div>
        <div class="observation-preview">
          <span v-if="!livePreviewDataUrl" class="observation-preview-empty">{{ observationPillText }}</span>
          <div class="observation-frame" :style="previewFrameStyle" aria-label="隐私遮罩绘制区域"
            @pointerdown="startMask" @pointermove="drawMask" @pointerup="finishMask"
            @pointercancel="cancelMask" @lostpointercapture="cancelMask"
          >
            <img v-if="livePreviewDataUrl" :src="livePreviewDataUrl" alt="应用隐私遮罩后的实时画面" draggable="false" />
            <div v-for="mask in observationPreferences.masks" :key="mask.id" class="observation-mask" :style="maskStyle(mask)">
              <button type="button" :aria-label="`删除${mask.label}`" :title="`删除${mask.label}`" @pointerdown.stop @click="removeMask(mask.id)">×</button>
            </div>
            <div v-if="maskDraft" class="observation-mask draft" :style="maskStyle(maskDraft)" />
          </div>
        </div>
        <div class="observation-settings">
          <button type="button" class="btn-secondary small" @click="addPresetMask">+ 添加预设遮罩</button>
          <button type="button" class="btn-secondary small" :disabled="!observationPreferences.masks.length" @click="clearMasks">清空遮罩</button>
          <span class="observation-mask-count">{{ observationPreferences.masks.length }} 个遮罩</span>
        </div>
      </div>
      <div class="modal-foot observation-footer">
        <div class="observation-receipt">
          <span>{{ observationWindowText }}</span>
          <span role="status">{{ lastAckStatus || '暂无发送回执' }}</span>
        </div>
        <button type="button" class="btn-primary" :disabled="!snapshotReady || snapshotPending" @click="captureAndPushManualSnapshot()">
          {{ snapshotPending ? '正在发送…' : '立即发送单张环境快照' }}
        </button>
      </div>
    </dialog>

    <!-- Modal 1: Edit My Avatar, Nickname & Signature -->
    <div v-if="showProfileModal" class="modal-mask" @click.self="showProfileModal = false">
      <div class="modal-dialog">
        <div class="modal-head">
          <span>编辑个人资料</span>
          <button class="tb-icon" @click="showProfileModal = false">✕</button>
        </div>
        <div class="modal-body">
          <div class="avatar-edit-box">
            <div class="avatar-preview-circle" @click="avatarFileInputRef?.click()">
              <img v-if="resolveMediaUrl(profileDraft.userAvatar)" :src="resolveMediaUrl(profileDraft.userAvatar)" alt="" />
              <span v-else>{{ (profileDraft.userName || 'U').slice(0, 1).toUpperCase() }}</span>
              <div class="avatar-hover-mask">更换</div>
            </div>
            <input ref="avatarFileInputRef" type="file" accept="image/*" hidden @change="handleUserAvatarFile" />
            <div class="avatar-edit-tips">
              <button class="btn-secondary small" @click="avatarFileInputRef?.click()">上传本地图片</button>
              <span>支持 JPG / PNG / WebP / GIF</span>
            </div>
          </div>

          <label class="form-field">
            <span>昵称</span>
            <input v-model="profileDraft.userName" placeholder="输入你的昵称" />
          </label>
          <label class="form-field">
            <span>个性签名</span>
            <input v-model="profileDraft.userSignature" placeholder="写一句个性签名..." />
          </label>
          <label class="form-field">
            <span>或直接填写头像图片 URL</span>
            <input v-model="profileDraft.userAvatar" placeholder="https://..." />
          </label>
        </div>
        <div class="modal-foot">
          <div style="flex: 1" />
          <button class="btn-secondary" @click="showProfileModal = false">取消</button>
          <button class="btn-primary" @click="saveUserProfileModal">保存</button>
        </div>
      </div>
    </div>

    <!-- Modal 2: Underlying Server Connection Settings (Bottom-left Hamburger Menu) -->
    <div v-if="showConnectionModal" class="modal-mask" @click.self="showConnectionModal = false">
      <div class="modal-dialog">
        <div class="modal-head">
          <span>连接设置</span>
          <button class="tb-icon" @click="showConnectionModal = false">✕</button>
        </div>
        <div class="modal-body">
          <QuickPairing @pair="connectWithPairing" />
          <div class="form-row-2">
            <label class="form-field">
              <span>服务端地址</span>
              <input v-model="profile.serverUrl" placeholder="http://127.0.0.1:5140" />
            </label>
            <label class="form-field">
              <span>网关路径</span>
              <input v-model="profile.gatewayPath" placeholder="/hdsi-gateway" />
            </label>
          </div>
          <div class="form-row-2">
            <label class="form-field">
              <span>登录账号 ID</span>
              <input v-model="profile.userId" placeholder="owner" />
            </label>
            <label class="form-field">
              <span>访问密钥（未设置留空）</span>
              <input v-model="profile.token" type="password" placeholder="可选" />
            </label>
          </div>
          <button type="button" class="btn-secondary background-settings-entry" @click="showBackgroundModal = true">
            <MobileIcon name="bell" />后台运行与通知
          </button>
        </div>
        <div class="modal-foot">
          <button v-if="status === 'connected'" class="btn-secondary danger" @click="disconnect">断开连接</button>
          <div style="flex: 1" />
          <button class="btn-secondary" @click="showConnectionModal = false">取消</button>
          <button class="btn-primary" @click="handleConnectSubmit">连接</button>
        </div>
      </div>
    </div>
    <dialog
      v-if="showBackgroundModal" ref="backgroundDialog" class="background-dialog"
      aria-labelledby="background-title" @close="showBackgroundModal = false"
    >
      <div class="modal-head">
        <span id="background-title">{{ runtime === 'tauri-android' ? '后台在线与消息保活' : '后台运行与通知' }}</span>
        <button type="button" class="tb-icon" aria-label="关闭后台设置" autofocus @click="closeBackgroundModal">✕</button>
      </div>
      <div class="background-dialog-body">
        <label v-if="runtime === 'tauri-windows'" class="background-setting">
          <span>关闭窗口时最小化到系统托盘保持运行</span>
          <input v-model="backgroundPreferences.closeToTray" type="checkbox" role="switch" />
        </label>
        <label v-else-if="runtime === 'tauri-android'" class="background-setting">
          <span>QQ 式常驻后台运行<small>{{ keepAliveRunning ? '前台保活服务运行中' : '前台保活服务未运行' }}</small></span>
          <input v-model="backgroundPreferences.androidKeepAlive" type="checkbox" role="switch" />
        </label>
        <label class="background-setting">
          <span>{{ runtime === 'tauri-windows' ? '后台收到角色新消息时提醒' : '后台新消息系统通知提醒' }}</span>
          <input v-model="backgroundPreferences.backgroundNotifications" type="checkbox" role="switch" />
        </label>
        <div v-if="runtime === 'tauri-android'" class="background-battery">
          <span>省电白名单 · {{ batteryUnrestricted ? '已允许无限制后台' : '未加入白名单' }}</span>
          <button v-if="!batteryUnrestricted" type="button" class="btn-secondary" @click="requestBatteryUnrestricted">
            申请后台无限制省电权限
          </button>
        </div>
        <button
          v-if="runtime === 'web' && webNotificationPermission === 'default'" type="button"
          class="btn-secondary" @click="requestWebNotifications"
        >允许浏览器通知</button>
        <p v-if="backgroundError" class="background-error" role="alert">{{ backgroundError }}</p>
      </div>
      <div v-if="runtime !== 'web'" class="modal-foot background-dialog-footer">
        <button type="button" class="btn-primary" @click="backgroundFromSettings">
          {{ runtime === 'tauri-android' ? '立即退入后台挂机运行' : '立即转入后台托盘运行' }}
        </button>
      </div>
    </dialog>
  </div>
</template>

<style scoped>
.qq-window {
  display: flex;
  flex-direction: column;
  width: 100%;
  height: 100%;
  background: var(--qq-bg-chat);
  color: var(--qq-text);
}

.qq-topbar {
  height: 38px;
  background: var(--qq-bg-rail);
  border-bottom: 1px solid var(--qq-border);
  display: flex;
  align-items: center;
  justify-content: space-between;
  padding: 0 14px;
  flex-shrink: 0;
}

.qq-topbar-left {
  display: flex;
  align-items: center;
  gap: 9px;
  min-width: 0;
  flex: 1;
}

.qq-brand-mark {
  color: var(--qq-text-sub);
  display: flex;
  align-items: center;
  margin-right: 4px;
}

.qq-self-avatar {
  position: relative;
  width: 24px;
  height: 24px;
  border-radius: 50%;
  background: #334155;
  display: flex;
  align-items: center;
  justify-content: center;
  font-size: 11px;
  font-weight: 600;
  cursor: pointer;
  flex-shrink: 0;
}

.qq-self-avatar img {
  width: 100%;
  height: 100%;
  border-radius: 50%;
  object-fit: cover;
}

.self-dot {
  position: absolute;
  right: -1px;
  bottom: -1px;
  width: 7px;
  height: 7px;
  border-radius: 50%;
  background: #6b7280;
  border: 1.5px solid var(--qq-bg-rail);
}

.self-dot.connected { background: var(--qq-online); }
.self-dot.error { background: var(--qq-danger); }

.qq-self-name {
  font-size: 12.5px;
  color: var(--qq-text);
  cursor: pointer;
  flex-shrink: 0;
}

.qq-self-sig {
  font-size: 12px;
  color: var(--qq-text-muted);
  white-space: nowrap;
  overflow: hidden;
  text-overflow: ellipsis;
  max-width: 380px;
  cursor: pointer;
  padding: 2px 6px;
  border-radius: 4px;
}

.qq-self-sig:hover {
  background: rgba(255, 255, 255, 0.05);
  color: var(--qq-text-sub);
}

.qq-sig-input {
  width: 260px;
  max-width: 50vw;
  background: #222;
  border: 1px solid var(--qq-blue);
  border-radius: 4px;
  padding: 2px 7px;
  font-size: 12px;
  color: var(--qq-text);
  outline: none;
}

.qq-main {
  flex: 1;
  min-height: 0;
  display: flex;
  position: relative;
}

/* Column 1: Icon Rail */
.qq-rail {
  width: 58px;
  flex-shrink: 0;
  background: var(--qq-bg-rail);
  border-right: 1px solid var(--qq-border);
  display: flex;
  flex-direction: column;
  justify-content: space-between;
  align-items: center;
  padding: 12px 0;
}

.rail-top, .rail-bottom {
  display: flex;
  flex-direction: column;
  gap: 10px;
  align-items: center;
}

.rail-btn {
  position: relative;
  width: 38px;
  height: 38px;
  border-radius: 10px;
  border: none;
  background: transparent;
  color: var(--qq-text-sub);
  display: flex;
  align-items: center;
  justify-content: center;
  cursor: pointer;
  transition: background 0.15s, color 0.15s;
}

.rail-btn:hover {
  background: rgba(255, 255, 255, 0.06);
  color: var(--qq-text);
}

.rail-btn.active {
  background: rgba(0, 153, 255, 0.16);
  color: var(--qq-blue);
}

.rail-badge {
  position: absolute;
  top: 3px;
  right: 3px;
  min-width: 15px;
  height: 15px;
  padding: 0 4px;
  border-radius: 99px;
  background: #ef4444;
  color: #fff;
  font-size: 10px;
  line-height: 15px;
  font-weight: 600;
}

/* Column 2: List Pane */
.qq-list-pane {
  width: 260px;
  flex-shrink: 0;
  background: var(--qq-bg-list);
  border-right: 1px solid var(--qq-border);
  display: flex;
  flex-direction: column;
}

.qq-search-bar {
  height: 54px;
  padding: 12px 12px 10px;
  display: flex;
  align-items: center;
  gap: 8px;
  flex-shrink: 0;
}

.search-input-wrap {
  flex: 1;
  height: 30px;
  background: var(--qq-bg-input-pill);
  border-radius: 6px;
  display: flex;
  align-items: center;
  gap: 6px;
  padding: 0 9px;
  color: var(--qq-text-muted);
}

.search-input-wrap input {
  flex: 1;
  width: 0;
  background: transparent;
  border: none;
  outline: none;
  font-size: 12.5px;
  color: var(--qq-text);
}

.plus-btn {
  width: 30px;
  height: 30px;
  border-radius: 6px;
  border: none;
  background: var(--qq-bg-input-pill);
  color: var(--qq-text-sub);
  font-size: 16px;
  cursor: pointer;
}

.plus-btn:hover {
  background: var(--qq-bg-list-active);
  color: var(--qq-text);
}

.session-scroll {
  flex: 1;
  overflow-y: auto;
}

.session-item {
  height: 66px;
  padding: 0 12px;
  display: flex;
  align-items: center;
  gap: 11px;
  cursor: pointer;
  transition: background 0.12s;
}

.session-item:hover { background: var(--qq-bg-list-hover); }
.session-item.active { background: var(--qq-bg-list-active); }

.session-avatar {
  width: 42px;
  height: 42px;
  border-radius: 50%;
  background: #3b4a6b;
  color: #fff;
  display: flex;
  align-items: center;
  justify-content: center;
  font-size: 15px;
  font-weight: 600;
  flex-shrink: 0;
  overflow: hidden;
}

.session-avatar.large {
  width: 60px;
  height: 60px;
  font-size: 22px;
}

.session-avatar img {
  width: 100%;
  height: 100%;
  object-fit: cover;
}

.session-info {
  flex: 1;
  min-width: 0;
}

.session-row-top {
  display: flex;
  justify-content: space-between;
  align-items: baseline;
  gap: 6px;
}

.session-title {
  font-size: 14px;
  color: var(--qq-text);
  white-space: nowrap;
  overflow: hidden;
  text-overflow: ellipsis;
}

.session-time {
  font-size: 11px;
  color: var(--qq-text-muted);
  flex-shrink: 0;
}

.session-preview {
  font-size: 12px;
  color: var(--qq-text-sub);
  margin-top: 4px;
  white-space: nowrap;
  overflow: hidden;
  text-overflow: ellipsis;
}

.typing-text { color: var(--qq-online); }

.contacts-pane {
  padding: 8px 10px;
  display: flex;
  flex-direction: column;
  gap: 4px;
}

.contact-card {
  display: flex;
  align-items: center;
  gap: 11px;
  padding: 10px;
  border-radius: 8px;
  cursor: pointer;
}

.contact-card:hover { background: var(--qq-bg-list-hover); }

/* Column 3A: Qzone / Moments Space */
.qq-moments-stage {
  flex: 1;
  min-width: 0;
  background: var(--qq-bg-chat);
  display: flex;
  flex-direction: column;
}

.moments-scroll {
  flex: 1;
  overflow-y: auto;
  padding-bottom: 40px;
  user-select: text;
}

.qzone-banner {
  position: relative;
  height: 185px;
  background: linear-gradient(135deg, #1e293b 0%, #0f172a 55%, #1d3557 100%);
  display: flex;
  align-items: flex-end;
  justify-content: flex-end;
  padding: 18px 28px;
  margin-bottom: 24px;
}

.qzone-banner-overlay {
  position: absolute;
  inset: 0;
  background: radial-gradient(circle at 25% 30%, rgba(0, 153, 255, 0.18), transparent 60%);
}

.qzone-banner-tools {
  position: absolute;
  inset: 12px 12px auto;
  display: flex;
  justify-content: flex-end;
}

.qzone-banner-tools .qzone-back-btn {
  display: none;
  margin-right: auto;
}

.qzone-profile-strip {
  position: relative;
  display: flex;
  align-items: center;
  gap: 14px;
  z-index: 2;
}

.qzone-meta-text {
  text-align: right;
}

.qzone-title {
  font-size: 17px;
  font-weight: 600;
  color: #fff;
  text-shadow: 0 2px 8px rgba(0, 0, 0, 0.5);
}

.qzone-sig {
  font-size: 12.5px;
  color: rgba(255, 255, 255, 0.78);
  margin-top: 3px;
}

.qzone-big-avatar {
  width: 64px;
  height: 64px;
  border-radius: 50%;
  border: 2.5px solid rgba(255, 255, 255, 0.85);
  background: #334155;
  color: #fff;
  font-size: 22px;
  font-weight: 600;
  display: flex;
  align-items: center;
  justify-content: center;
  overflow: hidden;
  cursor: pointer;
  transform: translateY(18px);
  box-shadow: 0 6px 20px rgba(0, 0, 0, 0.45);
}

.qzone-big-avatar img {
  width: 100%;
  height: 100%;
  object-fit: cover;
}

.qzone-composer-card, .qzone-post-card {
  max-width: 660px;
  margin: 0 auto 16px;
  background: #1c1c1e;
  border: 1px solid var(--qq-border);
  border-radius: 10px;
  padding: 14px 16px;
}

.qzone-textarea {
  width: 100%;
  background: #141416;
  border: 1px solid var(--qq-border);
  border-radius: 8px;
  padding: 10px 12px;
  color: var(--qq-text);
  font-size: 13.5px;
  line-height: 1.55;
  resize: vertical;
  outline: none;
}

.qzone-textarea:focus {
  border-color: var(--qq-blue);
}

.qzone-img-preview-grid {
  display: flex;
  flex-wrap: wrap;
  gap: 8px;
  margin-top: 10px;
}

.qzone-preview-cell {
  position: relative;
  width: 76px;
  height: 76px;
  border-radius: 6px;
  overflow: hidden;
}

.qzone-preview-cell img {
  width: 100%;
  height: 100%;
  object-fit: cover;
}

.remove-dot {
  position: absolute;
  top: 3px;
  right: 3px;
  width: 18px;
  height: 18px;
  border-radius: 50%;
  border: none;
  background: rgba(0, 0, 0, 0.68);
  color: #fff;
  font-size: 11px;
  cursor: pointer;
}

.qzone-composer-bar {
  margin-top: 10px;
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 10px;
}

.qzone-composer-tools {
  display: flex;
  align-items: center;
  gap: 8px;
}

.qz-tool-btn {
  background: #262629;
  border: 1px solid var(--qq-border);
  border-radius: 6px;
  padding: 5px 10px;
  font-size: 12.5px;
  color: var(--qq-text-sub);
  cursor: pointer;
}

.qz-tool-btn:hover {
  color: var(--qq-text);
}

.qz-vis-select {
  background: #262629;
  border: 1px solid var(--qq-border);
  border-radius: 6px;
  padding: 5px 8px;
  font-size: 12px;
  color: var(--qq-text-sub);
  outline: none;
}

.qz-publish-btn {
  background: var(--qq-blue);
  color: #fff;
  border: none;
  border-radius: 6px;
  padding: 6px 18px;
  font-size: 13px;
  font-weight: 500;
  cursor: pointer;
}

.qz-publish-btn:disabled {
  opacity: 0.5;
  cursor: default;
}

.qzone-empty {
  text-align: center;
  color: var(--qq-text-muted);
  padding: 48px 20px;
  font-size: 13.5px;
}

.qz-post-header {
  display: flex;
  align-items: center;
  gap: 11px;
}

.qz-post-author {
  flex: 1;
}

.qz-author-name {
  font-size: 14px;
  font-weight: 500;
}

.qz-post-time {
  font-size: 11.5px;
  color: var(--qq-text-muted);
  margin-top: 2px;
  display: flex;
  align-items: center;
  gap: 6px;
}

.vis-tag {
  background: rgba(255, 255, 255, 0.07);
  padding: 1px 6px;
  border-radius: 4px;
  font-size: 10.5px;
}

.qz-del-btn {
  background: transparent;
  border: none;
  color: var(--qq-text-muted);
  font-size: 12px;
  cursor: pointer;
}

.qz-del-btn:hover {
  color: var(--qq-danger);
}

.qz-post-content {
  margin-top: 11px;
  font-size: 14px;
  line-height: 1.6;
  white-space: pre-wrap;
  word-break: break-word;
}

.qz-post-images {
  margin-top: 10px;
  display: grid;
  gap: 6px;
}

.qz-post-images.count-1 {
  grid-template-columns: minmax(0, 280px);
}

.qz-post-images.count-2 {
  grid-template-columns: repeat(2, minmax(0, 180px));
}

.qz-post-images.count-3 {
  grid-template-columns: repeat(3, minmax(0, 150px));
}

.qz-post-images img {
  width: 100%;
  max-height: 240px;
  border-radius: 6px;
  object-fit: cover;
}

.qz-post-actions {
  margin-top: 12px;
  padding-top: 10px;
  border-top: 1px solid var(--qq-border);
  display: flex;
  gap: 18px;
}

.qz-act-btn {
  background: transparent;
  border: none;
  color: var(--qq-text-sub);
  font-size: 12.5px;
  display: inline-flex;
  align-items: center;
  gap: 5px;
  cursor: pointer;
}

.qz-act-btn:hover, .qz-act-btn.liked {
  color: var(--qq-text);
}

.qz-social-box {
  margin-top: 10px;
  background: #151517;
  border-radius: 8px;
  padding: 9px 12px;
  display: flex;
  flex-direction: column;
  gap: 7px;
  font-size: 12.5px;
}

.qz-likes-line {
  color: #93c5fd;
  font-size: 12px;
}

.qz-comments-list {
  display: flex;
  flex-direction: column;
  gap: 5px;
}

.qz-comment-row {
  line-height: 1.45;
  cursor: pointer;
}

.cmt-author {
  color: #93c5fd;
  font-weight: 500;
}

.cmt-reply-word {
  color: var(--qq-text-muted);
}

.qz-comment-input-row {
  display: flex;
  gap: 8px;
  margin-top: 3px;
}

.qz-comment-input-row input {
  flex: 1;
  background: #222226;
  border: 1px solid var(--qq-border);
  border-radius: 6px;
  padding: 5px 9px;
  font-size: 12.5px;
  color: var(--qq-text);
  outline: none;
}

.qz-cmt-send {
  background: var(--qq-blue);
  color: #fff;
  border: none;
  border-radius: 6px;
  padding: 0 12px;
  font-size: 12px;
  cursor: pointer;
}

/* Column 3B: Chat Stage */
.qq-chat-pane {
  flex: 1;
  min-width: 0;
  display: flex;
  flex-direction: column;
  position: relative;
  background: var(--qq-bg-chat);
}

.chat-top-header {
  height: 54px;
  padding: 0 20px;
  border-bottom: 1px solid var(--qq-border);
  display: flex;
  align-items: center;
  justify-content: space-between;
  flex-shrink: 0;
}

.chat-title-group {
  display: flex;
  align-items: center;
  gap: 8px;
  min-width: 0;
}

.chat-peer-texts {
  display: flex;
  flex-direction: column;
  cursor: pointer;
  min-width: 0;
}

.chat-peer-line {
  display: flex;
  align-items: center;
  gap: 8px;
}

.chat-peer-sig {
  font-size: 11.5px;
  color: var(--qq-text-muted);
  white-space: nowrap;
  overflow: hidden;
  text-overflow: ellipsis;
  max-width: 420px;
}

.chat-peer-name {
  font-size: 15.5px;
  font-weight: 500;
}

.peer-status-dot {
  width: 9px;
  height: 9px;
  border-radius: 50%;
  background: #52525b;
}

.peer-status-dot.online { background: var(--qq-online); }

.header-typing-hint {
  font-size: 12px;
  color: var(--qq-text-sub);
}

.chat-top-tools {
  display: flex;
  align-items: center;
  gap: 6px;
}

.header-icon-btn {
  width: 32px;
  height: 32px;
  border-radius: 6px;
  border: none;
  background: transparent;
  color: var(--qq-text-sub);
  display: flex;
  align-items: center;
  justify-content: center;
  cursor: pointer;
}

.header-icon-btn:hover {
  background: rgba(255, 255, 255, 0.06);
  color: var(--qq-text);
}

.subtle-offline-bar {
  background: rgba(239, 68, 68, 0.14);
  color: #fca5a5;
  font-size: 12px;
  padding: 6px 20px;
  cursor: pointer;
}

.qq-msg-scroll {
  flex: 1;
  overflow-y: auto;
  padding: 18px 22px;
  display: flex;
  flex-direction: column;
  gap: 14px;
  user-select: text;
}

.time-divider {
  align-self: center;
  font-size: 11.5px;
  color: var(--qq-text-muted);
  margin: 4px 0;
  user-select: none;
}

.qq-msg-item {
  display: flex;
  align-items: flex-start;
  gap: 10px;
  max-width: 75%;
}

.qq-msg-item.is-self {
  align-self: flex-end;
  flex-direction: row-reverse;
}

.msg-avatar {
  width: 34px;
  height: 34px;
  border-radius: 50%;
  background: #3b4a6b;
  color: #fff;
  display: flex;
  align-items: center;
  justify-content: center;
  font-size: 13px;
  font-weight: 600;
  flex-shrink: 0;
  overflow: hidden;
  user-select: none;
  cursor: pointer;
}

.msg-avatar img {
  width: 100%;
  height: 100%;
  object-fit: cover;
}

.msg-content-wrap {
  display: flex;
  flex-direction: column;
  gap: 4px;
  min-width: 0;
}

.is-self .msg-content-wrap { align-items: flex-end; }

.qq-bubble {
  position: relative;
  padding: 9px 13px;
  border-radius: 10px;
  background: var(--qq-bubble-char);
  color: var(--qq-text);
  font-size: 14px;
  line-height: 1.52;
  word-break: break-word;
}

.is-self .qq-bubble { background: var(--qq-bubble-user); }

.qq-text { white-space: pre-wrap; }

.qq-quote {
  font-size: 12px;
  color: var(--qq-text-sub);
  padding: 5px 8px;
  margin-bottom: 6px;
  background: rgba(255, 255, 255, 0.05);
  border-left: 2px solid var(--qq-text-muted);
  border-radius: 4px;
}

.qq-attachments {
  display: flex;
  flex-direction: column;
  gap: 6px;
  margin-top: 4px;
}

.qq-img {
  max-width: 280px;
  max-height: 300px;
  border-radius: 8px;
  object-fit: cover;
}

.qq-sticker {
  max-width: 136px;
  max-height: 136px;
  object-fit: contain;
}

.qq-window .qq-bubble.media-only {
  padding: 0;
  background: transparent;
}
.desktop-session-badge {
  background: var(--qq-danger);
  color: #fff;
  border-radius: 10px;
  padding: 0 6px;
  font-variant-numeric: tabular-nums;
}
.recording-strip {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: 8px;
  padding: 8px 10px;
  border-bottom: 1px solid var(--qq-border);
}
.recording-strip time { font-variant-numeric: tabular-nums; }
.recording-indicator { color: var(--qq-danger); }
.recording-wave { display: flex; align-items: center; gap: 3px; margin-inline-end: auto; }
.recording-wave i {
  width: 3px;
  border-radius: 3px;
  background: var(--qq-danger);
  animation: recording-wave .6s ease-in-out alternate infinite;
}
@keyframes recording-wave { to { transform: scaleY(.35); } }
@media (prefers-reduced-motion: reduce) {
  .recording-wave i { animation: none; }
}
@media (max-width: 740px) {
  .desktop-session-badge { display: none; }
}

.qq-file {
  color: var(--qq-blue);
  text-decoration: none;
  font-size: 13px;
}

.bubble-actions {
  position: absolute;
  top: -12px;
  right: 6px;
  display: none;
  gap: 2px;
  background: #222;
  border: 1px solid var(--qq-border);
  border-radius: 6px;
  padding: 1px 4px;
}

.is-self .bubble-actions {
  right: auto;
  left: 6px;
}

.qq-bubble:hover .bubble-actions { display: flex; }

.bubble-actions button {
  background: transparent;
  border: none;
  color: var(--qq-text-sub);
  font-size: 12px;
  padding: 2px 4px;
  cursor: pointer;
}

.bubble-actions button:hover { color: var(--qq-text); }

.reaction-float {
  position: absolute;
  bottom: calc(100% + 6px);
  left: 0;
  background: #222;
  border: 1px solid var(--qq-border);
  border-radius: 99px;
  padding: 4px 8px;
  display: flex;
  gap: 4px;
  z-index: 20;
}

.reaction-float button {
  background: transparent;
  border: none;
  font-size: 16px;
  cursor: pointer;
  padding: 2px 3px;
}

.qq-reactions {
  display: flex;
  gap: 4px;
  flex-wrap: wrap;
}

.qq-reaction-pill {
  display: inline-flex;
  align-items: center;
  gap: 4px;
  padding: 2px 7px;
  border-radius: 99px;
  font-size: 11.5px;
  background: #202020;
  border: 1px solid var(--qq-border);
  cursor: pointer;
}

.qq-reaction-pill.mine {
  border-color: var(--qq-blue);
  background: rgba(0, 153, 255, 0.14);
}

.qq-input-pane {
  height: 175px;
  border-top: 1px solid var(--qq-border);
  background: var(--qq-bg-chat);
  display: flex;
  flex-direction: column;
  position: relative;
  flex-shrink: 0;
}

.qq-face-popover {
  position: absolute;
  bottom: calc(100% + 6px);
  left: 14px;
  background: #222;
  border: 1px solid var(--qq-border);
  border-radius: 10px;
  padding: 8px 10px;
  display: grid;
  gap: 6px;
  width: min(320px, calc(100% - 28px));
  box-shadow: 0 10px 28px rgba(0, 0, 0, 0.45);
  z-index: 25;
}

.qq-face-popover button {
  background: transparent;
  border: none;
  font-size: 20px;
  padding: 4px;
  border-radius: 6px;
  cursor: pointer;
}

.qq-face-popover button:hover,
.qq-face-popover button[aria-pressed="true"] { background: rgba(255, 255, 255, 0.08); }

.picker-tabs { display: flex; gap: 4px; }
.picker-tabs button, .qq-face-popover .sticker-upload {
  color: var(--qq-text);
  font-size: 13px;
  padding: 6px 8px;
}
.picker-grid {
  display: grid;
  grid-template-columns: repeat(auto-fill, minmax(42px, 1fr));
  gap: 4px;
  max-height: 180px;
  overflow-y: auto;
}
.picker-grid button { min-height: 42px; }
.picker-grid img { display: block; width: 100%; height: 36px; object-fit: contain; }
.picker-grid .sticker-upload { grid-column: span 2; }
.qq-face-popover p { margin: 0; color: var(--qq-text-sub); }
.bubble-actions { white-space: nowrap; }

.qq-toolbar {
  height: 38px;
  padding: 4px 14px 0;
  display: flex;
  align-items: center;
  justify-content: space-between;
}

.qq-toolbar-left, .qq-toolbar-right {
  display: flex;
  align-items: center;
  gap: 4px;
}

.tb-icon {
  width: 30px;
  height: 30px;
  border-radius: 6px;
  border: none;
  background: transparent;
  color: var(--qq-text-sub);
  display: flex;
  align-items: center;
  justify-content: center;
  cursor: pointer;
}

.tb-icon:hover {
  background: rgba(255, 255, 255, 0.06);
  color: var(--qq-text);
}

.tb-icon.recording { color: var(--qq-danger); }

.qq-reply-strip {
  margin: 2px 18px 0;
  padding: 4px 10px;
  background: #202020;
  border-radius: 6px;
  font-size: 12px;
  color: var(--qq-text-sub);
  display: flex;
  justify-content: space-between;
  align-items: center;
}

.qq-reply-strip button {
  background: transparent;
  border: none;
  cursor: pointer;
}

.qq-att-strip {
  margin: 4px 18px 0;
  display: flex;
  gap: 8px;
  overflow-x: auto;
}

.att-thumb {
  background: #222;
  border: 1px solid var(--qq-border);
  border-radius: 6px;
  padding: 3px 7px;
  display: flex;
  align-items: center;
  gap: 6px;
  font-size: 12px;
}

.att-thumb img {
  width: 34px;
  height: 34px;
  object-fit: cover;
  border-radius: 4px;
}

.att-thumb button {
  background: transparent;
  border: none;
  cursor: pointer;
}

.qq-editor {
  flex: 1;
  width: 100%;
  padding: 6px 18px;
  background: transparent;
  border: none;
  outline: none;
  resize: none;
  font-size: 14px;
  line-height: 1.5;
  color: var(--qq-text);
}

.qq-send-row {
  padding: 4px 16px 12px;
  display: flex;
  justify-content: flex-end;
}

.qq-send-split {
  position: relative;
  display: inline-flex;
  align-items: center;
  background: var(--qq-blue);
  border-radius: 6px;
  height: 30px;
}

.qq-send-split:hover { background: var(--qq-blue-hover); }

.send-main {
  background: transparent;
  border: none;
  color: #fff;
  font-size: 13px;
  padding: 0 16px 0 18px;
  height: 100%;
  cursor: pointer;
}

.send-main:disabled {
  opacity: 0.55;
  cursor: default;
}

.send-arrow {
  background: transparent;
  border: none;
  border-left: 1px solid rgba(255, 255, 255, 0.22);
  color: #fff;
  padding: 0 8px;
  height: 100%;
  font-size: 11px;
  cursor: pointer;
}

.send-mode-menu {
  position: absolute;
  bottom: calc(100% + 6px);
  right: 0;
  width: 185px;
  background: #242424;
  border: 1px solid var(--qq-border);
  border-radius: 8px;
  padding: 4px;
  display: flex;
  flex-direction: column;
  box-shadow: 0 8px 24px rgba(0, 0, 0, 0.45);
  z-index: 30;
}

.send-mode-menu button {
  background: transparent;
  border: none;
  text-align: left;
  padding: 7px 10px;
  font-size: 12.5px;
  border-radius: 5px;
  cursor: pointer;
  color: var(--qq-text-sub);
}

.send-mode-menu button.selected, .send-mode-menu button:hover {
  background: rgba(255, 255, 255, 0.06);
  color: var(--qq-text);
}

/* Right Detail Drawer */
.qq-detail-drawer {
  position: absolute;
  top: 54px;
  right: 0;
  bottom: 0;
  width: 260px;
  background: var(--qq-bg-list);
  border-left: 1px solid var(--qq-border);
  padding: 14px;
  display: flex;
  flex-direction: column;
  gap: 12px;
  z-index: 20;
}

.drawer-head {
  display: flex;
  justify-content: space-between;
  align-items: center;
  font-size: 13.5px;
  font-weight: 500;
}

.drawer-card {
  display: flex;
  flex-direction: column;
  align-items: center;
  gap: 8px;
  padding: 18px 12px;
  background: #202020;
  border-radius: 10px;
  text-align: center;
}

.drawer-name {
  font-size: 15px;
  font-weight: 600;
}

.drawer-sig {
  font-size: 12px;
  color: #93c5fd;
  line-height: 1.45;
}

.drawer-meta {
  font-size: 12px;
  color: var(--qq-text-sub);
}

.drawer-link-btn {
  margin-top: 6px;
  background: #2b2b2f;
  border: 1px solid var(--qq-border);
  border-radius: 6px;
  padding: 6px 12px;
  font-size: 12px;
  cursor: pointer;
}

.drawer-tip {
  font-size: 11.5px;
  color: var(--qq-text-muted);
  line-height: 1.5;
  padding: 0 4px;
}

/* Modals */
.modal-mask {
  position: fixed;
  inset: 0;
  background: rgba(0, 0, 0, 0.6);
  display: flex;
  align-items: center;
  justify-content: center;
  z-index: 60;
  padding: 16px;
}

.modal-dialog {
  width: 100%;
  max-width: 420px;
  background: #1e1e1e;
  border: 1px solid var(--qq-border);
  border-radius: 12px;
  overflow: hidden;
}

.modal-head {
  padding: 13px 16px;
  border-bottom: 1px solid var(--qq-border);
  display: flex;
  justify-content: space-between;
  align-items: center;
  font-size: 14px;
  font-weight: 500;
}

.modal-body {
  padding: 16px;
  display: flex;
  flex-direction: column;
  gap: 12px;
}

.avatar-edit-box {
  display: flex;
  align-items: center;
  gap: 16px;
  padding-bottom: 4px;
}

.avatar-preview-circle {
  position: relative;
  width: 64px;
  height: 64px;
  border-radius: 50%;
  background: #334155;
  color: #fff;
  font-size: 22px;
  font-weight: 600;
  display: flex;
  align-items: center;
  justify-content: center;
  overflow: hidden;
  cursor: pointer;
  flex-shrink: 0;
}

.avatar-preview-circle img {
  width: 100%;
  height: 100%;
  object-fit: cover;
}

.avatar-hover-mask {
  position: absolute;
  inset: 0;
  background: rgba(0, 0, 0, 0.45);
  font-size: 12px;
  display: none;
  align-items: center;
  justify-content: center;
}

.avatar-preview-circle:hover .avatar-hover-mask {
  display: flex;
}

.avatar-edit-tips {
  display: flex;
  flex-direction: column;
  align-items: flex-start;
  gap: 5px;
  font-size: 11.5px;
  color: var(--qq-text-muted);
}

.form-row-2 {
  display: grid;
  grid-template-columns: 1fr 1fr;
  gap: 10px;
}

.form-field {
  display: flex;
  flex-direction: column;
  gap: 4px;
  font-size: 12px;
  color: var(--qq-text-sub);
}

.form-field input {
  background: #282828;
  border: 1px solid var(--qq-border);
  border-radius: 6px;
  padding: 7px 9px;
  font-size: 13px;
  color: var(--qq-text);
  outline: none;
}

.form-field input:focus { border-color: var(--qq-blue); }

.modal-foot {
  padding: 11px 16px;
  border-top: 1px solid var(--qq-border);
  display: flex;
  gap: 8px;
}

.btn-secondary {
  background: #2a2a2a;
  border: 1px solid var(--qq-border);
  padding: 6px 14px;
  border-radius: 6px;
  font-size: 12.5px;
  cursor: pointer;
}

.btn-secondary.small {
  padding: 5px 10px;
  font-size: 12px;
}

.btn-secondary.danger { color: var(--qq-danger); }

.btn-primary {
  background: var(--qq-blue);
  color: #fff;
  border: none;
  padding: 6px 16px;
  border-radius: 6px;
  font-size: 12.5px;
  cursor: pointer;
}

.observation-pill {
  flex: none;
  display: flex;
  align-items: center;
  margin-left: 8px;
  color: var(--qq-text-sub);
  background: #242424;
  border: 1px solid var(--qq-border);
  border-radius: 14px;
  font-size: 11px;
}
.observation-pill-entry, .observation-pill-action {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  gap: 6px;
  min-height: 24px;
  padding: 0 8px;
  border: 0;
  border-radius: inherit;
  background: transparent;
  color: inherit;
  white-space: nowrap;
  cursor: pointer;
}
.observation-pill-action { padding-inline: 6px; }
.observation-pill button:hover { background: #ffffff12; color: var(--qq-text); }
.observation-dot { width: 6px; height: 6px; border-radius: 50%; background: #7c838c; }
.observation-pill.live .observation-dot { background: #62c397; animation: observation-pulse 2.4s ease-out infinite; }
.observation-pill.paused .observation-dot { background: #e5b561; }
@keyframes observation-pulse {
  from { box-shadow: 0 0 0 0 #62c39766; }
  to { box-shadow: 0 0 0 5px #62c39700; }
}
@media (prefers-reduced-motion: reduce) { .observation-pill.live .observation-dot { animation: none; } }
.observation-toast {
  position: fixed;
  z-index: 40;
  right: 14px;
  bottom: 52px;
  max-width: calc(100% - 28px);
  pointer-events: none;
  overflow-wrap: anywhere;
}
.observation-toast.visible {
  padding: 7px 12px;
  background: #252629;
  border: 1px solid #44484f;
  border-radius: 6px;
  color: var(--qq-text);
  font-size: 12px;
}
.observation-dialog {
  position: fixed;
  inset: 0;
  margin: auto;
  width: min(680px, calc(100% - 24px));
  max-height: calc(100dvh - 24px);
  padding: 0;
  color: var(--qq-text);
  background: #202020;
  border: 1px solid var(--qq-border);
  border-radius: 12px;
  overflow: hidden;
}
.observation-dialog[open] { display: flex; flex-direction: column; }
.observation-dialog::backdrop { background: #000a; }
.observation-dialog .modal-head, .observation-dialog .modal-foot { flex-shrink: 0; }
.observation-body { display: grid; gap: 10px; padding: 12px 16px; overflow: auto; }
.observation-settings { display: flex; flex-wrap: wrap; gap: 8px 12px; align-items: center; }
.observation-switch {
  display: inline-flex;
  gap: 7px;
  align-items: center;
  font-size: 12px;
  cursor: pointer;
}
.observation-switch input {
  appearance: none;
  margin: 0;
  width: 29px;
  height: 17px;
  border-radius: 12px;
  background: #4b4e54;
  cursor: inherit;
}
.observation-switch input::before {
  content: '';
  display: block;
  margin: 3px;
  width: 11px;
  height: 11px;
  border-radius: 50%;
  background: #fff;
}
.observation-switch input:checked { background: var(--qq-blue); }
.observation-switch input:checked::before { transform: translateX(12px); }
.observation-switch input:disabled { opacity: .45; }
.observation-badge, .observation-privacy {
  width: fit-content;
  max-width: 100%;
  margin: 0;
  padding: 4px 8px;
  border-radius: 5px;
  background: #2a2a2a;
  color: var(--qq-text-sub);
  font-size: 11px;
}
.observation-dialog select {
  min-width: 0;
  min-height: 30px;
  padding: 4px 8px;
  border: 1px solid var(--qq-border);
  border-radius: 6px;
  background: #292929;
  color: var(--qq-text);
  color-scheme: dark;
  font-size: 12px;
}
.observation-sources {
  display: inline-flex;
  gap: 2px;
  padding: 2px;
  background: #171717;
  border-radius: 6px;
}
.observation-sources button {
  min-height: 26px;
  padding: 3px 8px;
  border: 0;
  border-radius: 4px;
  color: var(--qq-text-sub);
  background: transparent;
  font-size: 12px;
  cursor: pointer;
}
.observation-sources button[aria-pressed="true"] { color: #d7ebff; background: #283c52; }
.observation-strategy { display: grid; grid-template-columns: 1fr 1.2fr; gap: 16px; }
.observation-range-label { display: flex; justify-content: space-between; flex-wrap: wrap; gap: 2px 8px; }
.observation-strategy input[type="range"] { min-width: 0; padding: 0; margin: 4px 0; accent-color: var(--qq-blue); }
.observation-preview-head { display: flex; justify-content: space-between; flex-wrap: wrap; gap: 4px 12px; font-size: 12px; }
.observation-preview-head span, .observation-mask-count { color: var(--qq-text-sub); font-size: 11px; }
.observation-preview {
  position: relative;
  display: grid;
  place-items: center;
  width: min(100%, 520px);
  aspect-ratio: 16 / 9;
  justify-self: center;
  border-radius: 7px;
  overflow: hidden;
  background: #111318;
  outline: 1px solid var(--qq-border);
}
.observation-preview-empty { color: var(--qq-text-sub); font-size: 12px; }
.observation-frame { position: absolute; touch-action: none; cursor: crosshair; }
.observation-frame img { display: block; width: 100%; height: 100%; pointer-events: none; }
.observation-mask {
  position: absolute;
  border: 1px solid #7d9cb4;
  background: repeating-linear-gradient(135deg, #090b10 0 6px, #141922 6px 7px);
  pointer-events: none;
}
.observation-mask.draft { border-style: dashed; border-color: #9fd6ff; }
.observation-mask button {
  position: absolute;
  top: 0;
  right: 0;
  width: 22px;
  height: 22px;
  padding: 0;
  border: 0;
  border-radius: 4px;
  background: #263344;
  color: #fff;
  cursor: pointer;
  pointer-events: auto;
}
.observation-footer { justify-content: space-between; align-items: center; flex-wrap: wrap; }
.observation-receipt { display: grid; gap: 3px; color: var(--qq-text-sub); font-size: 11px; overflow-wrap: anywhere; }
.observation-footer .btn-primary { min-height: 34px; }
.observation-dialog button:disabled, .chat-toolbar button:disabled { opacity: .5; cursor: default; }
.observation-error { margin: 0; color: var(--qq-danger); font-size: 12px; overflow-wrap: anywhere; }

@media (max-width: 450px) {
  .qq-topbar { padding-inline: 8px; }
  .qq-topbar-left { gap: 5px; }
  .qq-self-name { flex-shrink: 1; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
  .qq-sig-input { min-width: 0; }
  .observation-body { padding-inline: 12px; }
  .observation-strategy { grid-template-columns: 1fr; gap: 8px; }
  .observation-footer .btn-primary { flex: 1 0 100%; }
}
</style>
