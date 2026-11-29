import { computed, onScopeDispose, reactive, ref, shallowRef, watch } from 'vue'
import type {
  ClientObservationState,
  EnvironmentObservationRequest,
  EnvironmentObservationResponse,
  NativeClientFrame,
  NativeServerFrame,
  ObservationCaptureMedium,
  ObservationFrameRef,
  ObservationFrameSampleReason,
  ObservationMaskRect,
  ObservationPolicy,
  ObservationQualityFlag,
  ObservationWindow,
} from '@hdsi/protocol'

type SyntheticPreset = 'desk-work' | 'away-empty' | 'night-lamp' | 'returning'
type LocalMask = ObservationMaskRect & { id: string; label: string }
type Snapshot = Extract<NativeClientFrame, { type: 'observation-push-snapshot' }>
type PolicySync = Extract<NativeServerFrame, { type: 'observation-policy-sync' }>
type ObservationAck = Extract<NativeServerFrame, { type: 'observation-ack' }>
type UploadEphemeral = (
  blob: Blob, masked: boolean, signal?: AbortSignal,
) => Promise<{ ephemeralId: string; expiresAt: string }>

interface Preferences {
  enabled: boolean
  paused: boolean
  medium: ObservationCaptureMedium
  preferredPolicy: ObservationPolicy
  bufferDurationSec: number
  sampleIntervalMs: number
  maxDimension: 512 | 768 | 1024
  masks: LocalMask[]
  syntheticPreset: SyntheticPreset
}

interface BufferedKeyFrame {
  frameId: string
  capturedAt: string
  timestampMs: number
  blob: Blob
  mime: 'image/jpeg'
  width: number
  height: number
  reason: ObservationFrameSampleReason
  masked: boolean
  qualityFlags: ObservationQualityFlag[]
}

const STORAGE_KEY = 'hdsi_neo_observation_v1'
const FRAME_LIMIT = 24
const PREVIEW_INTERVAL_MS = 250
const DEFAULTS: Preferences = {
  enabled: false,
  paused: false,
  medium: 'camera',
  preferredPolicy: 'on-user-message',
  bufferDurationSec: 20,
  sampleIntervalMs: 2500,
  maxDimension: 768,
  masks: [],
  syntheticPreset: 'desk-work',
}

function clamp(value: number, min: number, max: number) {
  return Math.max(min, Math.min(max, value))
}

function makeId() {
  return globalThis.crypto?.randomUUID?.() ?? `${Date.now()}-${Math.random().toString(36).slice(2)}`
}

function normalizeMask(rect: ObservationMaskRect | null): ObservationMaskRect | undefined {
  if (!rect || ![rect.x, rect.y, rect.width, rect.height].every(Number.isFinite)) return
  const x = clamp(rect.x, 0, 1)
  const y = clamp(rect.y, 0, 1)
  const width = clamp(rect.x + rect.width, x, 1) - x
  const height = clamp(rect.y + rect.height, y, 1) - y
  if (width > 0 && height > 0) return { x, y, width, height }
}

function loadPreferences(): Preferences {
  try {
    const saved: Partial<Preferences> = JSON.parse(localStorage.getItem(STORAGE_KEY) || '{}')
    const masks = Array.isArray(saved.masks) ? saved.masks.flatMap((mask, index) => {
      const rect = normalizeMask(mask)
      return rect ? [{
        ...rect,
        id: typeof mask.id === 'string' && mask.id ? mask.id : makeId(),
        label: typeof mask.label === 'string' ? mask.label : `遮罩 ${index + 1}`,
      }] : []
    }) : []
    return {
      enabled: saved.enabled === true,
      paused: saved.paused === true,
      medium: saved.medium === 'screen' || saved.medium === 'synthetic' ? saved.medium : DEFAULTS.medium,
      preferredPolicy: saved.preferredPolicy && ['disabled', 'manual', 'on-user-message', 'on-advance', 'adaptive'].includes(saved.preferredPolicy)
        ? saved.preferredPolicy : DEFAULTS.preferredPolicy,
      bufferDurationSec: typeof saved.bufferDurationSec === 'number' && Number.isFinite(saved.bufferDurationSec)
        ? clamp(saved.bufferDurationSec, 10, 60) : DEFAULTS.bufferDurationSec,
      sampleIntervalMs: typeof saved.sampleIntervalMs === 'number' && Number.isFinite(saved.sampleIntervalMs)
        ? clamp(saved.sampleIntervalMs, PREVIEW_INTERVAL_MS, 60_000) : DEFAULTS.sampleIntervalMs,
      maxDimension: saved.maxDimension === 512 || saved.maxDimension === 1024 ? saved.maxDimension : DEFAULTS.maxDimension,
      masks,
      syntheticPreset: saved.syntheticPreset && ['desk-work', 'away-empty', 'night-lamp', 'returning'].includes(saved.syntheticPreset)
        ? saved.syntheticPreset : DEFAULTS.syntheticPreset,
    }
  } catch {
    return { ...DEFAULTS, masks: [] }
  }
}

function paintMasks(ctx: CanvasRenderingContext2D, masks: ObservationMaskRect[]) {
  const { width, height } = ctx.canvas
  ctx.fillStyle = '#090b10'
  for (const mask of masks) {
    const left = Math.floor(mask.x * width)
    const top = Math.floor(mask.y * height)
    const right = Math.ceil((mask.x + mask.width) * width)
    const bottom = Math.ceil((mask.y + mask.height) * height)
    ctx.fillRect(left, top, right - left, bottom - top)
  }
}

function encodeJpeg(canvas: HTMLCanvasElement): Promise<Blob> {
  return new Promise((resolve, reject) => {
    canvas.toBlob(blob => {
      if (blob?.type === 'image/jpeg') resolve(blob)
      else reject(new Error('无法编码环境画面'))
    }, 'image/jpeg', 0.82)
  })
}

function drawSynthetic(ctx: CanvasRenderingContext2D, preset: SyntheticPreset, now: number) {
  const { width, height } = ctx.canvas
  ctx.save()
  ctx.scale(width / 768, height / 432)
  const night = preset === 'night-lamp'
  const present = preset !== 'away-empty'
  const wall = ctx.createLinearGradient(0, 0, 0, 432)
  wall.addColorStop(0, night ? '#101322' : '#303e50')
  wall.addColorStop(1, night ? '#20212d' : '#1b2434')
  ctx.fillStyle = wall
  ctx.fillRect(0, 0, 768, 432)
  const glow = ctx.createRadialGradient(500, 228, 8, 500, 228, 210)
  glow.addColorStop(0, night ? '#df9e5566' : '#83b6e353')
  glow.addColorStop(1, '#00000000')
  ctx.fillStyle = glow
  ctx.fillRect(265, 10, 480, 402)
  ctx.fillStyle = '#39313a'
  ctx.fillRect(0, 315, 768, 117)
  ctx.fillStyle = '#221f2a'
  ctx.fillRect(0, 332, 768, 100)
  ctx.fillStyle = '#121825'
  ctx.fillRect(303, 114, 232, 154)
  ctx.fillRect(410, 266, 16, 45)
  ctx.fillRect(376, 307, 84, 8)
  ctx.fillStyle = '#48749a'
  ctx.fillRect(312, 123, 214, 134)
  ctx.fillStyle = '#93c6e8'
  for (let row = 0; row < 5; row++) {
    ctx.fillRect(332, 151 + row * 16, 47 + (row * 29) % 93, 4)
  }
  ctx.strokeStyle = '#c2a088'
  ctx.lineWidth = 5
  ctx.strokeRect(574, 286, 22, 16)
  ctx.fillStyle = '#d4a589'
  ctx.fillRect(555, 279, 29, 36)
  ctx.strokeStyle = '#352a31'
  ctx.lineWidth = 8
  ctx.beginPath()
  ctx.moveTo(675, 306)
  ctx.lineTo(661, 176)
  ctx.lineTo(623, 187)
  ctx.stroke()
  ctx.fillStyle = night ? '#f0b86b' : '#88808c'
  ctx.beginPath()
  ctx.ellipse(622, 194, 27, 11, 0, 0, Math.PI * 2)
  ctx.fill()
  ctx.fillStyle = '#151925'
  ctx.fillRect(139, 324, 112, 108)
  if (present) {
    const motion = Math.sin(now / 850) * 5
    const x = preset === 'returning' ? 196 + Math.sin(now / 1800) * 95 : 228 + motion
    const y = preset === 'returning' ? 205 + motion : 247 + motion
    ctx.fillStyle = '#222a38'
    ctx.beginPath()
    ctx.ellipse(x, y + 94, 66, 73, -0.11, 0, Math.PI * 2)
    ctx.fill()
    ctx.fillStyle = '#a88377'
    ctx.beginPath()
    ctx.ellipse(x + 8, y, 28, 35, -0.14, 0, Math.PI * 2)
    ctx.fill()
    ctx.fillStyle = '#282733'
    ctx.beginPath()
    ctx.ellipse(x + 4, y - 12, 30, 25, -0.14, Math.PI, 2 * Math.PI)
    ctx.fill()
  }
  ctx.fillStyle = '#d6dce7'
  ctx.font = '17px monospace'
  ctx.fillText(new Date(now).toLocaleTimeString('en-GB'), 642, 37)
  ctx.restore()
}

function prioritizeFrames(frames: BufferedKeyFrame[], limit: number) {
  if (frames.length <= limit) return frames
  const first = frames[0]!
  const last = frames[frames.length - 1]!
  const order: ObservationFrameSampleReason[] = ['window-boundary', 'scene-change', 'motion-change', 'manual-snapshot', 'interval']
  const middle = frames.slice(1, -1).sort((a, b) => order.indexOf(a.reason) - order.indexOf(b.reason) || b.timestampMs - a.timestampMs)
  return [last, first, ...middle].slice(0, limit).sort((a, b) => a.timestampMs - b.timestampMs)
}

export function useEnvironmentObservation(transport: {
  getSnapshotTransport: () => {
    uploadEphemeral: UploadEphemeral
    pushSnapshot: (frame: Snapshot) => boolean
  } | undefined
}) {
  const preferences = reactive(loadPreferences())
  const cameraAuthorized = ref(false)
  const screenAuthorized = ref(false)
  const permissionError = ref('')
  const permissionPending = ref(false)
  const streamActive = ref(false)
  const livePreviewDataUrl = ref('')
  const previewAspectRatio = ref(16 / 9)
  const lastCapturedAt = ref('')
  const lastWindow = shallowRef<ObservationWindow>()
  const lastAckStatus = ref('')
  const serverPolicySync = shallowRef<PolicySync>()
  const snapshotPending = ref(false)
  const frames = shallowRef<BufferedKeyFrame[]>([])
  const bufferedFrameCount = computed(() => frames.value.length)
  const stateReport = computed<ClientObservationState>(() => ({
    enabled: preferences.enabled,
    paused: preferences.paused,
    cameraAuthorized: cameraAuthorized.value,
    screenAuthorized: screenAuthorized.value,
    activeMedium: preferences.medium,
    preferredPolicy: preferences.preferredPolicy,
    bufferDurationSec: preferences.bufferDurationSec,
    maskCount: preferences.masks.length,
    lastCapturedAt: lastCapturedAt.value || undefined,
    updatedAt: new Date().toISOString(),
  }))

  let mediaGeneration = 0
  let captureSession = new AbortController()
  let stream: MediaStream | undefined
  let video: HTMLVideoElement | undefined
  let timer: ReturnType<typeof setInterval> | undefined
  let canvas: HTMLCanvasElement | undefined
  let lumaCanvas: HTMLCanvasElement | undefined
  let previousLuma: Float32Array | undefined
  let lastSampleAt = -Infinity
  let lastPeriodicEncode: Promise<BufferedKeyFrame | undefined> | undefined
  let lastSentFrameCount = 0

  function prune(now = Date.now()) {
    const oldest = now - preferences.bufferDurationSec * 1000
    const current = frames.value
    const start = current.findIndex(frame => frame.timestampMs >= oldest)
    if (start === -1 && current.length) frames.value = []
    if (start > 0) frames.value = current.slice(start)
  }

  function clearFrames() {
    captureSession.abort()
    captureSession = new AbortController()
    frames.value = []
    livePreviewDataUrl.value = ''
    previousLuma = undefined
    lastSampleAt = -Infinity
    if (canvas) canvas.width = 0
    if (lumaCanvas) lumaCanvas.width = 0
    canvas = undefined
    lumaCanvas = undefined
  }

  function stopCapture() {
    mediaGeneration++
    permissionPending.value = false
    streamActive.value = false
    screenAuthorized.value = false
    clearInterval(timer)
    timer = undefined
    if (video) {
      video.pause()
      video.srcObject = null
      video = undefined
    }
    stream?.getTracks().forEach(track => track.stop())
    stream = undefined
    clearFrames()
  }

  function measure(ctx: CanvasRenderingContext2D) {
    if (!lumaCanvas) {
      lumaCanvas = document.createElement('canvas')
      lumaCanvas.width = 32
      lumaCanvas.height = 18
    }
    const small = lumaCanvas.getContext('2d', { willReadFrequently: true })!
    small.drawImage(ctx.canvas, 0, 0, 32, 18)
    const pixels = small.getImageData(0, 0, 32, 18).data
    const luma = new Float32Array(32 * 18)
    let total = 0
    let delta = 0
    for (let i = 0; i < luma.length; i++) {
      const offset = i * 4
      const value = pixels[offset]! * 0.2126 + pixels[offset + 1]! * 0.7152 + pixels[offset + 2]! * 0.0722
      luma[i] = value
      total += value
      if (previousLuma) delta += Math.abs(value - previousLuma[i]!)
    }
    const mean = total / luma.length
    const diff = previousLuma ? delta / luma.length : Infinity
    previousLuma = luma
    const flags: ObservationQualityFlag[] = []
    if (mean < 18) flags.push('dark')
    if (mean > 238) flags.push('overexposed')
    if (diff < 2.5) flags.push('static-unchanged')
    if (!flags.length) flags.push('clear')
    const change: ObservationFrameSampleReason | undefined = Number.isFinite(diff) && diff > 12
      ? (diff > 32 ? 'scene-change' : 'motion-change') : undefined
    return { flags, change }
  }

  function renderFrame(now: number) {
    const synthetic = preferences.medium === 'synthetic'
    if (!streamActive.value || (!synthetic && (!video || video.readyState < 2))) return
    const sourceWidth = synthetic ? 768 : video!.videoWidth
    const sourceHeight = synthetic ? 432 : video!.videoHeight
    if (!sourceWidth || !sourceHeight) return
    const scale = Math.min(1, preferences.maxDimension / Math.max(sourceWidth, sourceHeight))
    const width = Math.max(1, Math.round(sourceWidth * scale))
    const height = Math.max(1, Math.round(sourceHeight * scale))
    canvas ??= document.createElement('canvas')
    if (canvas.width !== width) canvas.width = width
    if (canvas.height !== height) canvas.height = height
    const ctx = canvas.getContext('2d', { alpha: false })!
    if (synthetic) drawSynthetic(ctx, preferences.syntheticPreset, now)
    else ctx.drawImage(video!, 0, 0, width, height)
    paintMasks(ctx, preferences.masks)
    previewAspectRatio.value = width / height
    return ctx
  }

  async function storeFrame(
    ctx: CanvasRenderingContext2D, now: number, flags: ObservationQualityFlag[], reason: ObservationFrameSampleReason,
  ): Promise<BufferedKeyFrame | undefined> {
    const { signal } = captureSession
    const { width, height } = ctx.canvas
    const masked = preferences.masks.length > 0
    const blob = await encodeJpeg(ctx.canvas)
    if (signal.aborted) return
    const frame: BufferedKeyFrame = {
      frameId: makeId(),
      capturedAt: new Date(now).toISOString(),
      timestampMs: now,
      blob,
      mime: 'image/jpeg',
      width,
      height,
      reason,
      masked,
      qualityFlags: flags,
    }
    frames.value = [...frames.value, frame].sort((a, b) => a.timestampMs - b.timestampMs).slice(-FRAME_LIMIT)
    prune()
    if (!lastCapturedAt.value || lastCapturedAt.value < frame.capturedAt) lastCapturedAt.value = frame.capturedAt
    return frame
  }

  function tick() {
    const now = Date.now()
    prune(now)
    const ctx = renderFrame(now)
    if (!ctx) return
    livePreviewDataUrl.value = ctx.canvas.toDataURL('image/jpeg', 0.65)
    if (lastPeriodicEncode) return
    const { flags, change } = measure(ctx)
    const elapsed = now - lastSampleAt
    const reason = change && elapsed >= 750 ? change : elapsed >= preferences.sampleIntervalMs ? 'interval' : undefined
    if (reason) {
      lastSampleAt = now
      lastPeriodicEncode = storeFrame(ctx, now, flags, reason)
      void lastPeriodicEncode.catch(() => {}).finally(() => { lastPeriodicEncode = undefined })
    }
  }

  function startSampling() {
    streamActive.value = true
    tick()
    timer = setInterval(tick, PREVIEW_INTERVAL_MS)
  }

  async function authorizeSource() {
    const medium = preferences.medium
    if (!preferences.enabled || preferences.paused || permissionPending.value || streamActive.value) return
    permissionError.value = ''
    if (medium === 'synthetic') {
      startSampling()
      return
    }
    const generation = ++mediaGeneration
    permissionPending.value = true
    try {
      const devices = navigator.mediaDevices
      if (!devices) throw new Error('当前环境不支持媒体授权，请使用 HTTPS 或本地地址')
      const nextStream = medium === 'camera'
        ? await devices.getUserMedia({ video: { width: { ideal: 1280 }, height: { ideal: 720 } }, audio: false })
        : await devices.getDisplayMedia({ video: true, audio: false })
      if (generation !== mediaGeneration) {
        nextStream.getTracks().forEach(track => track.stop())
        return
      }
      stream = nextStream
      const track = stream.getVideoTracks()[0]
      if (!track || track.readyState === 'ended') throw new Error('未收到有效画面')
      track.addEventListener('ended', () => {
        if (stream !== nextStream) return
        stopCapture()
        if (medium === 'camera') cameraAuthorized.value = false
        permissionError.value = '画面共享已结束，请重新授权'
      }, { once: true })
      video = document.createElement('video')
      video.muted = true
      video.playsInline = true
      video.srcObject = stream
      await video.play()
      if (generation !== mediaGeneration) return
      if (medium === 'camera') cameraAuthorized.value = true
      else screenAuthorized.value = true
      startSampling()
    } catch (error) {
      if (generation !== mediaGeneration) return
      stopCapture()
      if (medium === 'camera') cameraAuthorized.value = false
      permissionError.value = error instanceof Error ? error.message : '无法取得画面授权'
    } finally {
      if (generation === mediaGeneration) permissionPending.value = false
    }
  }

  watch(() => [preferences.enabled, preferences.paused, preferences.medium] as const, ([enabled, paused, medium]) => {
    stopCapture()
    permissionError.value = ''
    if (enabled && !paused && (medium === 'synthetic' || (medium === 'camera' && cameraAuthorized.value))) {
      void authorizeSource()
    }
  }, { immediate: true, flush: 'sync' })
  watch(() => [preferences.masks, preferences.syntheticPreset, preferences.maxDimension], () => {
    clearFrames()
    if (streamActive.value) tick()
  }, { deep: true, flush: 'sync' })
  watch(() => preferences.bufferDurationSec, () => prune())
  watch(preferences, () => {
    try { localStorage.setItem(STORAGE_KEY, JSON.stringify(preferences)) } catch {}
  })
  onScopeDispose(stopCapture)

  function addMask(rect: ObservationMaskRect) {
    const normalized = normalizeMask(rect)
    if (!normalized) return
    const index = preferences.masks.length + 1
    preferences.masks = [...preferences.masks, { ...normalized, id: makeId(), label: rect.label || `遮罩 ${index}` }]
  }

  function removeMask(id: string) {
    preferences.masks = preferences.masks.filter(mask => mask.id !== id)
  }

  function clearMasks() {
    preferences.masks = []
  }

  function unavailable(): { status: EnvironmentObservationResponse['status']; note?: string } | undefined {
    if (!preferences.enabled) return { status: 'disabled' }
    if (preferences.paused) return { status: 'paused' }
    if (!streamActive.value && preferences.medium !== 'synthetic') {
      return { status: 'permission-denied', note: permissionError.value || '请先授权当前画面来源' }
    }
  }

  function captureImmediate(reason: ObservationFrameSampleReason) {
    const now = Date.now()
    const ctx = renderFrame(now)
    if (!ctx) return
    livePreviewDataUrl.value = ctx.canvas.toDataURL('image/jpeg', 0.65)
    return storeFrame(ctx, now, measure(ctx).flags, reason)
  }

  async function addRequestMasks(frame: BufferedKeyFrame, masks: ObservationMaskRect[], signal: AbortSignal) {
    if (!masks.length) return frame.blob
    const bitmap = await createImageBitmap(frame.blob)
    const surface = document.createElement('canvas')
    try {
      if (signal.aborted) throw new Error('观察状态已变更')
      surface.width = frame.width
      surface.height = frame.height
      const ctx = surface.getContext('2d', { alpha: false })!
      ctx.drawImage(bitmap, 0, 0)
      paintMasks(ctx, [...preferences.masks, ...masks])
      return await encodeJpeg(surface)
    } finally {
      bitmap.close()
      surface.width = 0
    }
  }

  async function uploadFrame(frame: BufferedKeyFrame, startedAt: number, upload: UploadEphemeral, masks: ObservationMaskRect[], signal: AbortSignal) {
    const blob = await addRequestMasks(frame, masks, signal)
    if (signal.aborted) throw new Error('观察状态已变更')
    const masked = frame.masked || masks.length > 0
    const { ephemeralId, expiresAt } = await upload(blob, masked, signal)
    if (signal.aborted) throw new Error('观察状态已变更')
    const ref: ObservationFrameRef = {
      frameId: frame.frameId,
      capturedAt: frame.capturedAt,
      relativeMs: frame.timestampMs - startedAt,
      ephemeralId,
      mime: frame.mime,
      width: frame.width,
      height: frame.height,
      reason: frame.reason,
      masked,
    }
    return { ref, expiresAt }
  }

  async function fulfillObservationRequest(req: EnvironmentObservationRequest, uploadEphemeral: UploadEphemeral): Promise<EnvironmentObservationResponse> {
    const { requestId, window } = req
    const blocked = unavailable()
    if (blocked) return { requestId, ...blocked }
    if (!req.capability.acceptsImages) return { requestId, status: 'unavailable' }
    const start = Date.parse(window.startedAt)
    const end = Date.parse(window.endedAt)
    if (!Number.isFinite(start) || !Number.isFinite(end) || end < start) return { requestId, status: 'unavailable' }
    const { signal } = captureSession
    try {
      await captureImmediate('window-boundary')
      await lastPeriodicEncode
      if (signal.aborted) return { requestId, ...(unavailable() ?? { status: 'unavailable' }) }
      prune()
      const requestedLimit = req.maxFrames || req.capability.maxFrames || 4
      const capabilityLimit = req.capability.maxFrames || FRAME_LIMIT
      const limit = clamp(Math.floor(Math.min(requestedLimit, capabilityLimit)), 1, FRAME_LIMIT)
      const selected = prioritizeFrames(frames.value.filter(frame => frame.timestampMs >= start && frame.timestampMs <= end), limit)
      if (!selected.length) {
        return { requestId, status: end < Date.now() - preferences.bufferDurationSec * 1000 ? 'expired' : 'unavailable' }
      }
      const masks = (req.masks ?? []).flatMap(mask => normalizeMask(mask) ?? [])
      const uploaded = []
      for (const frame of selected) uploaded.push(await uploadFrame(frame, start, uploadEphemeral, masks, signal))
      lastWindow.value = window
      lastSentFrameCount = uploaded.length
      lastAckStatus.value = `环境观察已发送 · ${uploaded.length} 帧 · 等待确认`
      return {
        requestId, status: 'ready', source: uploaded.length > 1 ? 'keyframes' : 'single-frame',
        medium: preferences.medium, window, frames: uploaded.map(entry => entry.ref),
        qualityFlags: [...new Set(selected.flatMap(frame => frame.qualityFlags))],
        expiresAt: uploaded.map(entry => entry.expiresAt).sort()[0],
      }
    } catch (error) {
      const blocked = unavailable()
      if (blocked) return { requestId, ...blocked }
      return { requestId, status: 'unavailable', note: error instanceof Error ? error.message : '环境观察上传失败' }
    }
  }

  async function captureAndPushManualSnapshot(note?: string) {
    if (snapshotPending.value) return
    const connection = transport.getSnapshotTransport()
    if (unavailable() || !connection || !streamActive.value) {
      lastAckStatus.value = !connection ? '请先连接服务端' : '请先开启观察并授权画面来源'
      return
    }
    const { signal } = captureSession
    snapshotPending.value = true
    try {
      const frame = await captureImmediate('manual-snapshot')
      if (!frame) throw new Error('当前没有可用的画面')
      const uploaded = await uploadFrame(frame, frame.timestampMs, connection.uploadEphemeral, [], signal)
      const window = { startedAt: frame.capturedAt, endedAt: frame.capturedAt, durationMs: 0 }
      if (!connection.pushSnapshot({
        type: 'observation-push-snapshot', window, source: 'single-frame', medium: preferences.medium,
        frames: [uploaded.ref], qualityFlags: frame.qualityFlags, note,
      })) throw new Error('连接已断开，快照未发送')
      lastWindow.value = window
      lastSentFrameCount = 1
      lastAckStatus.value = '快照已发送 · 等待服务端确认'
    } catch (error) {
      lastAckStatus.value = signal.aborted ? '观察状态已变更，快照已取消' : error instanceof Error ? error.message : '快照发送失败'
    } finally {
      snapshotPending.value = false
    }
  }

  function acceptAck(ack: ObservationAck) {
    const count = lastSentFrameCount ? ` · ${lastSentFrameCount} 帧` : ''
    const messages = {
      accepted: `已送达最近快照${count}`,
      consumed: `服务端已读取环境画面${count}`,
      dropped: '服务端未接收环境画面',
      disabled: '服务端未开启观察',
    }
    lastAckStatus.value = ack.message ? `${messages[ack.status]} · ${ack.message}` : messages[ack.status]
  }

  function updateServerPolicy(policy?: PolicySync) {
    serverPolicySync.value = policy
    if (policy && (!policy.enabled || !policy.sharedEnvironmentEnabled || policy.policy === 'disabled')) {
      lastAckStatus.value = '服务端未开启观察'
    }
  }

  return {
    preferences, cameraAuthorized, screenAuthorized, permissionError, permissionPending, streamActive,
    livePreviewDataUrl, previewAspectRatio, lastCapturedAt, lastWindow, lastAckStatus, serverPolicySync,
    snapshotPending, bufferedFrameCount, stateReport, authorizeSource, addMask, removeMask, clearMasks,
    fulfillObservationRequest, captureAndPushManualSnapshot, acceptAck, updateServerPolicy,
  }
}
