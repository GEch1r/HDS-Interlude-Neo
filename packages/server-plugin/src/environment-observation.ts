import { randomUUID } from 'node:crypto'
import type {
  ClientObservationState, NativeClientFrame, NativeServerFrame, ObservationCaptureMedium,
  ObservationFrameRef, ObservationPolicy, ObservationQualityFlag, ObservationResponseStatus,
  ObservationResult, ObservationSourceKind, ObservationWindow, VisionCapability,
} from '@hdsi/protocol'
import type { HdsiNativeGateway } from './gateway/native-gateway'
import type { ModelConfig, VisionDescriber } from './narrator'
import { normalizeAccountId } from './platform/identity'
import type { InterludeParticipant, InterludeStory, NarrativeRequest } from './types'

export const DEFAULT_SHARED_ENVIRONMENT_PROMPT = [
  'Write as the author of an ongoing script in which the protagonist and the user inhabit the same narrative environment.',
  'The camera- or screen-visible area bounds what she can perceive of the user’s posture, movements, surroundings, desk objects, and lighting, and grounds her presence in the scene.',
  'The user can pass through her position without touch, collision, or obstruction. She cannot move or change the user’s physical objects.',
  'She can use her own narrative objects and leave private traces in the shared space. The user cannot see or touch these directly. Messages are their only direct communication.',
  'Use observations within their stated time window and uncertainty. Let the protagonist notice, ignore, misinterpret, or remember details naturally in the script. Leave unseen conditions unknown.',
].join(' ')

export interface EnvironmentObservationConfig {
  enabled: boolean
  sharedEnvironmentEnabled: boolean
  policy: ObservationPolicy
  bufferSeconds: number
  maxFrames: number
  requestTimeoutMs: number
  reuseWindowSeconds: number
  adaptiveIdleMinutes: number
  triggerTurnOnManualSnapshot: boolean
  sharedEnvironmentPrompt: string
}

export const ENVIRONMENT_OBSERVATION_POLICIES = ['disabled', 'manual', 'on-user-message', 'on-advance', 'adaptive'] as const
export const DEFAULT_ENVIRONMENT_OBSERVATION_CONFIG: Readonly<EnvironmentObservationConfig> = {
  enabled: false,
  sharedEnvironmentEnabled: true,
  policy: 'on-user-message',
  bufferSeconds: 20,
  maxFrames: 4,
  requestTimeoutMs: 8000,
  reuseWindowSeconds: 25,
  adaptiveIdleMinutes: 20,
  triggerTurnOnManualSnapshot: false,
  sharedEnvironmentPrompt: DEFAULT_SHARED_ENVIRONMENT_PROMPT,
}

export function resolveEnvironmentObservationConfig(raw?: Partial<EnvironmentObservationConfig>): Required<EnvironmentObservationConfig> {
  const defaults = DEFAULT_ENVIRONMENT_OBSERVATION_CONFIG
  const bounded = (value: number | undefined, min: number, max: number, fallback: number) =>
    typeof value === 'number' && Number.isFinite(value) ? Math.min(max, Math.max(min, Math.floor(value))) : fallback
  return {
    enabled: raw?.enabled === true,
    sharedEnvironmentEnabled: raw?.sharedEnvironmentEnabled !== false,
    policy: raw?.policy && ENVIRONMENT_OBSERVATION_POLICIES.includes(raw.policy) ? raw.policy : defaults.policy,
    bufferSeconds: bounded(raw?.bufferSeconds, 10, 60, defaults.bufferSeconds),
    maxFrames: bounded(raw?.maxFrames, 1, 8, defaults.maxFrames),
    requestTimeoutMs: bounded(raw?.requestTimeoutMs, 1000, 30000, defaults.requestTimeoutMs),
    reuseWindowSeconds: bounded(raw?.reuseWindowSeconds, 0, 300, defaults.reuseWindowSeconds),
    adaptiveIdleMinutes: bounded(raw?.adaptiveIdleMinutes, 5, 180, defaults.adaptiveIdleMinutes),
    triggerTurnOnManualSnapshot: raw?.triggerTurnOnManualSnapshot === true,
    sharedEnvironmentPrompt: raw?.sharedEnvironmentPrompt?.trim() || DEFAULT_SHARED_ENVIRONMENT_PROMPT,
  }
}

export function observationVisionCapability(
  cfg: EnvironmentObservationConfig, vision: ModelConfig['vision'], sidecarAvailable: boolean, mainAvailable: boolean,
): VisionCapability {
  return {
    acceptsVideo: false,
    acceptsImages: vision?.enabled === true && (sidecarAvailable || (vision.mode !== 'sidecar' && mainAvailable)),
    maxFrames: cfg.maxFrames,
    supportsTemporalEvents: true,
  }
}

export interface TemporalSceneMaterial {
  frames: Array<{ capturedAt: string; relativeMs: number; reason: string; dataUri: string; masked?: boolean }>
  window: ObservationWindow
  source: ObservationSourceKind
  medium?: ObservationCaptureMedium
  qualityFlags?: ObservationQualityFlag[]
  timeoutMs: number
}

export interface SharedEnvironmentContextBlock {
  prompt: string
  observationStatus: ObservationResponseStatus | 'idle'
}

export interface EnvironmentObservationContext {
  sharedEnvironment?: SharedEnvironmentContextBlock
  observation?: ObservationResult
  statusNote?: string
}

interface ObservationTarget {
  story: InterludeStory
  userId: string
}

interface CollectionParams {
  story: InterludeStory
  participant: InterludeParticipant | null
  phase: NarrativeRequest['phase']
  from: Date
  now: Date
  turnId?: string
}

interface CoordinatorOptions {
  vision: () => { describer: VisionDescriber; config: ModelConfig['vision']; mainAvailable: boolean }
  resolveUser: (story: InterludeStory, participant: InterludeParticipant | null, phase: NarrativeRequest['phase']) => Promise<string | undefined>
  resolveManualStory: (userId: string) => Promise<InterludeStory | undefined>
  advanceIfIdle: (story: InterludeStory) => void
}

interface CachedObservation {
  userId: string
  result: ObservationResult
  unread: boolean
}

interface StoryObservations {
  recent: CachedObservation[]
  lastRequestAt: Map<string, number>
}

type Snapshot = Extract<NativeClientFrame, { type: 'observation-push-snapshot' }>
type Status = SharedEnvironmentContextBlock['observationStatus']

const statusNotes: Partial<Record<Status, string>> = {
  paused: 'user-paused-observation',
  'permission-denied': 'camera-or-screen-permission-denied',
  disabled: 'observation-disabled',
  unavailable: 'observation-unavailable',
  expired: 'observation-expired',
}

function captureBlock(state?: ClientObservationState): ObservationResponseStatus | undefined {
  if (state?.paused) return 'paused'
  if (state?.enabled === false) return 'disabled'
  if (state && ((state.activeMedium === 'camera' && !state.cameraAuthorized)
    || (state.activeMedium === 'screen' && !state.screenAuthorized))) return 'permission-denied'
}

export class EnvironmentObservationCoordinator {
  private cfg: EnvironmentObservationConfig
  private gateway?: HdsiNativeGateway
  private readonly stories = new Map<string, StoryObservations>()
  private readonly pendingSnapshots = new Map<string, ObservationResult>()
  private revision = 0

  constructor(raw: Partial<EnvironmentObservationConfig> | undefined, private readonly options: CoordinatorOptions) {
    this.cfg = resolveEnvironmentObservationConfig(raw)
  }

  attach(gateway?: HdsiNativeGateway) {
    this.gateway?.setManualSnapshotHandler(undefined)
    this.clearEnvironmentObservations()
    this.gateway = gateway
    gateway?.setManualSnapshotHandler((userId, snapshot) => this.acceptManualSnapshot(gateway, userId, snapshot))
    this.syncPolicy()
  }

  updateConfig(raw?: Partial<EnvironmentObservationConfig>) {
    const next = resolveEnvironmentObservationConfig(raw)
    if (next.enabled !== this.cfg.enabled || next.policy !== this.cfg.policy) this.clearEnvironmentObservations()
    this.cfg = next
    this.syncPolicy()
  }

  clearEnvironmentObservations(storyId?: string) {
    // The revision also invalidates conversions already in flight.
    this.revision++
    if (storyId === undefined) {
      this.stories.clear()
      this.pendingSnapshots.clear()
    } else this.stories.delete(storyId)
  }

  private syncPolicy() {
    const { enabled, policy, bufferSeconds, maxFrames, sharedEnvironmentEnabled } = this.cfg
    const sync: Omit<Extract<NativeServerFrame, { type: 'observation-policy-sync' }>, 'type'> =
      { enabled, policy, bufferSeconds, maxFrames, sharedEnvironmentEnabled }
    this.gateway?.broadcastObservationPolicy(sync)
  }

  private context(status: Status, observation?: ObservationResult, statusNote = statusNotes[status]): EnvironmentObservationContext | undefined {
    if (!this.cfg.enabled) return undefined
    const sharedEnvironment = this.cfg.sharedEnvironmentEnabled
      ? { prompt: this.cfg.sharedEnvironmentPrompt, observationStatus: status } : undefined
    return sharedEnvironment || observation || statusNote ? { sharedEnvironment, observation, statusNote } : undefined
  }

  private storyCache(storyId: string): StoryObservations {
    const state = this.stories.get(storyId) ?? { recent: [], lastRequestAt: new Map<string, number>() }
    this.stories.delete(storyId)
    this.stories.set(storyId, state)
    if (this.stories.size > 64) this.stories.delete(this.stories.keys().next().value!)
    return state
  }

  private remember(target: ObservationTarget, result: ObservationResult, unread: boolean) {
    const state = this.storyCache(target.story.id)
    state.recent.unshift({ userId: target.userId, result, unread })
    state.recent.sort((a, b) => Date.parse(b.result.window.endedAt) - Date.parse(a.result.window.endedAt))
    state.recent.length = Math.min(3, state.recent.length)
  }

  async collectForTurn({ story, participant, phase, from, now, turnId }: CollectionParams): Promise<EnvironmentObservationContext | undefined> {
    if (!this.cfg.enabled) return undefined
    if (this.cfg.policy === 'disabled') return this.context('disabled')
    const gateway = this.gateway
    if (!gateway) return this.context('unavailable')
    const revision = this.revision
    const userId = normalizeAccountId(await this.options.resolveUser(story, participant, phase))
    if (revision !== this.revision) return undefined
    if (!userId) return this.context('idle')
    const state = gateway.getObservationState(userId)
    const blocked = captureBlock(state)
    if (blocked) return this.context(blocked)
    const pending = this.pendingSnapshots.get(userId)
    if (pending) {
      this.pendingSnapshots.delete(userId)
      this.remember({ story, userId }, pending, true)
    }

    const time = now.getTime()
    const cache = this.stories.get(story.id)
    const recent = cache?.recent.find(entry => entry.userId === userId && entry.unread) ?? cache?.recent.find(entry => {
      if (entry.userId !== userId) return false
      const age = time - Date.parse(entry.result.window.endedAt)
      return this.cfg.reuseWindowSeconds > 0 && age >= 0 && age <= this.cfg.reuseWindowSeconds * 1000
    })
    if (recent) {
      recent.unread = false
      return this.context('ready', recent.result, recent.result.usability === 'unusable' ? 'observation-unusable' : undefined)
    }

    const { policy, adaptiveIdleMinutes, bufferSeconds, maxFrames, requestTimeoutMs } = this.cfg
    const previousRequest = cache?.lastRequestAt.get(userId) ?? -Infinity
    const shouldRequest = (policy === 'on-user-message' && phase === 'user-message')
      || (policy === 'on-advance' && (phase === 'advance' || phase === 'conversation-follow-up'))
      || (policy === 'adaptive' && (phase === 'user-message' || phase === 'conversation-follow-up'
        || (phase === 'advance' && time - previousRequest >= adaptiveIdleMinutes * 60_000)))
    if (!shouldRequest) return this.context('idle')
    const { describer, config, mainAvailable } = this.options.vision()
    const capability = observationVisionCapability(this.cfg, config, describer.available(), mainAvailable)
    if (!capability.acceptsImages) return this.context('unavailable', undefined, 'vision-unavailable')
    if (policy === 'adaptive') {
      const requests = this.storyCache(story.id).lastRequestAt
      requests.delete(userId)
      requests.set(userId, time)
      if (requests.size > 32) requests.delete(requests.keys().next().value!)
    }
    const startedAt = Math.min(time, Math.max(from.getTime(), time - bufferSeconds * 1000))
    const id = turnId ?? randomUUID()
    const window: ObservationWindow = {
      startedAt: new Date(startedAt).toISOString(), endedAt: now.toISOString(), durationMs: time - startedAt,
      ...(phase === 'user-message' ? { turnId: id } : { advanceId: id }),
    }
    const response = await gateway.requestEnvironmentObservation(userId, { policy, window, capability, maxFrames, reason: phase }, requestTimeoutMs)
    if (response.status !== 'ready') return revision === this.revision ? this.context(response.status) : undefined
    const blockedAfterCapture = captureBlock(gateway.getObservationState(userId))
    const result = await this.consume(gateway, userId, {
      ...response, window,
    }, revision === this.revision && !blockedAfterCapture ? describer : undefined)
    if (revision !== this.revision) return undefined
    const blockedAfterVision = blockedAfterCapture ?? captureBlock(gateway.getObservationState(userId))
    if (blockedAfterVision) return this.context(blockedAfterVision)
    if (!result) return this.context('expired')
    this.remember({ story, userId }, result, false)
    return this.context('ready', result, result.usability === 'unusable' ? 'observation-unusable' : undefined)
  }

  private async acceptManualSnapshot(gateway: HdsiNativeGateway, userId: string, snapshot: Snapshot) {
    const revision = this.revision
    const enabled = this.cfg.enabled && this.cfg.policy !== 'disabled'
    const blocked = captureBlock(gateway.getObservationState(userId))
    const vision = enabled && !blocked ? this.options.vision() : undefined
    const describer = vision && observationVisionCapability(this.cfg, vision.config, vision.describer.available(), vision.mainAvailable).acceptsImages
      ? vision.describer : undefined
    // Consume synchronously before resolving a story or awaiting the provider.
    const result = await this.consume(gateway, userId, snapshot, describer)
    if (!enabled) return { accepted: false, message: '服务端未开启共享环境观察' }
    const captureStatus = blocked ?? captureBlock(gateway.getObservationState(userId))
    if (captureStatus) return { accepted: false, message: statusNotes[captureStatus] }
    if (!result || revision !== this.revision) return { accepted: false, message: 'observation-expired' }
    const story = await this.options.resolveManualStory(userId)
    if (revision !== this.revision) return { accepted: false, message: 'observation-expired' }
    const targetUser = normalizeAccountId(userId)
    if (story) {
      this.remember({ story, userId: targetUser }, result, true)
      if (this.cfg.triggerTurnOnManualSnapshot) this.options.advanceIfIdle(story)
    } else {
      this.pendingSnapshots.delete(targetUser)
      this.pendingSnapshots.set(targetUser, result)
      if (this.pendingSnapshots.size > 32) this.pendingSnapshots.delete(this.pendingSnapshots.keys().next().value!)
    }
    return { accepted: true, observationId: result.observationId }
  }

  private async consume(
    gateway: HdsiNativeGateway, userId: string,
    input: { frames?: ObservationFrameRef[]; window: ObservationWindow; medium?: ObservationCaptureMedium; qualityFlags?: ObservationQualityFlag[] },
    describer?: VisionDescriber,
  ): Promise<ObservationResult | undefined> {
    const refs = Array.isArray(input.frames) ? input.frames.filter(frame => typeof frame?.ephemeralId === 'string') : []
    const { maxFrames, requestTimeoutMs } = this.cfg
    const preferred = refs.slice().sort((a, b) => framePriority(b) - framePriority(a)).slice(0, maxFrames)
    const ids = refs.map(frame => frame.ephemeralId)
    let consumed: ReturnType<HdsiNativeGateway['consumeObservationFrames']> = []
    try {
      consumed = gateway.consumeObservationFrames(preferred, userId)
        .filter(({ mime }) => /^image\/[a-z0-9.+-]+$/.test(mime))
    } finally {
      gateway.releaseEphemeralIds(ids, userId)
    }
    try {
      const started = Date.parse(input.window?.startedAt)
      const ended = Date.parse(input.window?.endedAt)
      if (!consumed.length || !Number.isFinite(started) || !Number.isFinite(ended) || ended < started) return undefined
      const window: ObservationWindow = {
        startedAt: new Date(started).toISOString(), endedAt: new Date(ended).toISOString(), durationMs: ended - started,
        ...(input.window.turnId ? { turnId: input.window.turnId } : {}),
        ...(input.window.advanceId ? { advanceId: input.window.advanceId } : {}),
      }
      const source = consumed.length === 1 ? 'single-frame' : 'keyframes'
      const qualityFlags = Array.isArray(input.qualityFlags) ? [...new Set(input.qualityFlags)]
        .filter(flag => ['clear', 'dark', 'overexposed', 'occluded', 'motion-blur', 'static-unchanged'].includes(flag)) : undefined
      const medium = input.medium === 'camera' || input.medium === 'screen' || input.medium === 'synthetic' ? input.medium : undefined
      const metadata = { observationId: randomUUID(), window, source, medium, qualityFlags } as const
      const uncertainty: string[] = []
      if (consumed.some(({ frame }) => frame.masked)) uncertainty.push('user-masked regions')
      if (consumed.length < refs.length) uncertainty.push('Some frames were omitted or expired.')
      const lowQuality = !qualityFlags?.includes('clear') && qualityFlags?.some(flag => flag === 'dark' || flag === 'occluded' || flag === 'overexposed')
      if (lowQuality) uncertainty.push('Capture quality limits what can be seen.')
      if (!describer) return { ...metadata, uncertainty: [...uncertainty, 'vision-unavailable'], usability: 'unusable' }
      const frames = consumed.sort((a, b) => a.frame.relativeMs - b.frame.relativeMs).map(({ frame, bytes, mime }) => ({
        capturedAt: frame.capturedAt, relativeMs: frame.relativeMs, reason: frame.reason, masked: frame.masked,
        dataUri: `data:${mime};base64,${bytes.toString('base64')}`,
      }))
      consumed.length = 0
      try {
        const result = await describer.describeTemporalScene({ frames, window, source, medium, qualityFlags, timeoutMs: requestTimeoutMs })
        if (result) {
          const combined = [...new Set([...uncertainty, ...(result.uncertainty ?? [])])]
          const evidence = result.usability === 'unusable' ? {} : {
            scene: result.scene, visibleSignals: result.visibleSignals, temporalChanges: result.temporalChanges, objects: result.objects,
          }
          return {
            ...metadata, ...evidence,
            usability: lowQuality && result.usability === 'primary' ? 'low-confidence-background' : result.usability,
            uncertainty: combined.length ? combined : undefined,
          }
        }
      } catch {
        // Provider errors may echo the request body. Keep only a fixed status.
      } finally {
        frames.length = 0
      }
      return { ...metadata, uncertainty: [...uncertainty, 'vision-description-unavailable'], usability: 'unusable' }
    } finally {
      consumed.length = 0
    }
  }
}

function framePriority(frame: ObservationFrameRef) {
  if (frame.reason === 'manual-snapshot' || frame.reason === 'window-boundary') return 2
  return frame.reason === 'motion-change' || frame.reason === 'scene-change' ? 1 : 0
}
