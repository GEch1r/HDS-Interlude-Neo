import assert from 'node:assert/strict'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Readable } from 'node:stream'
import test, { type TestContext } from 'node:test'
import { SQLiteDriver } from '@minatojs/driver-sqlite'
import type { NativeClientFrame, NativeServerFrame, ObservationFrameRef, ObservationResponseStatus } from '@hdsi/protocol'
import { Context } from 'koishi'
import { registerTables } from '../src/database'
import {
  EnvironmentObservationCoordinator, observationVisionCapability, resolveEnvironmentObservationConfig,
  type EnvironmentObservationConfig, type TemporalSceneMaterial,
} from '../src/environment-observation'
import { HdsiNativeGateway } from '../src/gateway/native-gateway'
import { Config } from '../src/index'
import { createVisionDescriber, toPromptPayload, type VisionDescriber } from '../src/narrator'
import { compileNarrativeContext, compiledContextConflicts } from '../src/script/context-compiler'
import type { InterludeService } from '../src/service'
import { emptyStorySetting, emptyStoryState, type InterludeStory, type NarrativeRequest } from '../src/types'
import { maskedObservationJpeg as jpeg } from './fixtures/masked-observation-jpeg'

const now = new Date('2026-11-29T12:00:00Z')
const start = new Date(now.getTime() - 60_000)
const story: InterludeStory = {
  id: 'observation-test', platform: 'hdsi', selfId: 'hdsi-main', userId: 'owner', channelId: 'private:owner',
  status: 'active', setting: emptyStorySetting(), state: emptyStoryState(),
  cursorAt: start, createdAt: start, updatedAt: start,
}
const window = { startedAt: now.toISOString(), endedAt: now.toISOString() }
type ObservationRequest = Extract<NativeServerFrame, { type: 'observation-request' }>

class Socket {
  readyState = 1
  sent: NativeServerFrame[] = []
  onRequest?: (frame: ObservationRequest) => Promise<void>
  pending?: Promise<void>
  private listeners = new Map<string, (raw?: string) => unknown>()
  on(event: string, listener: (raw?: string) => unknown) { this.listeners.set(event, listener) }
  send(raw: string) {
    const frame = JSON.parse(raw) as NativeServerFrame
    this.sent.push(frame)
    if (frame.type === 'observation-request') this.pending = this.onRequest?.(frame)
  }
  async receive(frame: NativeClientFrame) { await this.listeners.get('message')!(JSON.stringify(frame)) }
  close() { this.readyState = 3; this.listeners.get('close')?.() }
}

interface UploadContext {
  get(name: string): string
  set(name: string, value: string): void
  req: Readable
  query: Record<string, never>
  body?: { ok: boolean; ephemeralId: string }
}

async function setup(t: TestContext, cfg: Partial<EnvironmentObservationConfig> = {}, sqlite = false) {
  const app = new Context()
  let ctx = app
  if (sqlite) {
    app.plugin(SQLiteDriver, { path: ':memory:' })
    const ready = new Promise<Context>(resolve => app.inject(['database'], context => {
      registerTables(context)
      resolve(context)
    }))
    await app.start()
    ctx = await ready
    t.after(() => app.stop())
  }
  const baseDir = await mkdtemp(join(tmpdir(), 'hdsi-environment-'))
  const posts = new Map<string, (ctx: UploadContext) => Promise<void>>()
  let connect!: (socket: Socket) => void
  Object.assign(ctx, { baseDir, server: {
    get() {},
    post(path: string, handler: (ctx: UploadContext) => Promise<void>) { posts.set(path, handler) },
    ws(_path: string, listener: (socket: Socket) => void) { connect = listener; return { close() {} } },
  } })
  const gateway = new HdsiNativeGateway(ctx, { config: { storyDefaults: {} } } as InterludeService, {
    enabled: true, path: '/hdsi-gateway', selfId: 'hdsi-main', authToken: 'test', allowAnonymous: true,
  })
  t.after(async () => {
    gateway.dispose()
    // Authentication starts a detached profile save.
    await rm(baseDir, { recursive: true, force: true, maxRetries: 3 })
  })
  let failVision = false
  let visionEnabled = true
  const seen: Array<{ count: number; masked?: boolean; window: TemporalSceneMaterial['window'] }> = []
  const vision: VisionDescriber = {
    available: () => true,
    async describeImages() { return undefined },
    async describeTemporalScene(material) {
      const { window, source, medium, frames, qualityFlags } = material
      assert.equal(gateway.ephemeralStats().count, 0)
      assert.equal(frames[0]?.dataUri, `data:image/jpeg;base64,${jpeg.toString('base64')}`)
      seen.push({ count: frames.length, masked: frames[0]?.masked, window })
      if (failVision) throw new Error(frames[0]?.dataUri)
      return {
        observationId: 'model-id', window, source, medium, qualityFlags,
        scene: 'A desk lamp illuminates the visible desk.', temporalChanges: ['The light stays steady.'],
        uncertainty: ['part of the desk is occluded'], usability: 'primary',
      }
    },
  }
  let advances = 0
  const coordinator = new EnvironmentObservationCoordinator({ enabled: true, ...cfg }, {
    vision: () => ({ describer: vision, config: { enabled: visionEnabled, mode: 'sidecar' }, mainAvailable: false }),
    resolveUser: async () => 'owner',
    resolveManualStory: async () => story,
    advanceIfIdle: () => { advances++ },
  })
  coordinator.attach(gateway)
  await gateway.start()
  const socket = new Socket()
  connect(socket)
  await socket.receive({ type: 'auth', version: 1, userId: 'owner', token: 'test' })
  const upload = async (userId = 'owner'): Promise<ObservationFrameRef> => {
    const headers: Record<string, string> = { 'x-hdsi-token': 'test', 'x-user-id': userId, 'x-mime-type': 'image/jpeg', 'x-masked': '1' }
    const req: UploadContext = { get: name => headers[name] ?? '', set() {}, req: Readable.from([jpeg]), query: {} }
    await posts.get('/hdsi-gateway/ephemeral-observation')!(req)
    assert.ok(req.body?.ok)
    return { ephemeralId: req.body.ephemeralId, frameId: 'frame', reason: 'window-boundary', mime: 'image/jpeg', capturedAt: now.toISOString(), relativeMs: 0 }
  }
  let status: ObservationResponseStatus = 'ready'
  socket.onRequest = async ({ request }) => {
    const frames = status === 'ready' ? [await upload()] : undefined
    await socket.receive({ type: 'observation-response', response: { requestId: request.requestId, status, frames, medium: 'camera', source: 'single-frame' } })
  }
  const collect = async (phase: NarrativeRequest['phase'], offsetSeconds = 0) => {
    const result = await coordinator.collectForTurn({ story, participant: null, from: start, now: new Date(now.getTime() + offsetSeconds * 1000), phase, turnId: 'test-turn' })
    await socket.pending
    return result
  }
  const push = async () => {
    await socket.receive({
      type: 'observation-push-snapshot', window, source: 'single-frame', medium: 'camera',
      frames: [await upload()], qualityFlags: ['dark', 'occluded'],
    })
    const ack = socket.sent.at(-1)
    assert.equal(ack?.type, 'observation-ack')
    return ack
  }
  return {
    ctx, gateway, socket, coordinator, seen, collect, push, upload,
    requests: () => socket.sent.filter(frame => frame.type === 'observation-request'),
    status: (next: ObservationResponseStatus) => { status = next },
    failVision: () => { failVision = true },
    disableVision: () => { visionEnabled = false },
    advances: () => advances,
  }
}

test('auth and live config updates sync policy and disabled modes omit capture', async t => {
  const f = await setup(t, { enabled: false })
  assert.deepEqual(f.socket.sent.slice(0, 2).map(frame => frame.type), ['auth-ok', 'observation-policy-sync'])
  assert.equal(await f.collect('user-message'), undefined)
  assert.equal((await f.push())?.message, '服务端未开启共享环境观察')
  assert.equal(f.gateway.ephemeralStats().count, 0)
  f.coordinator.updateConfig({ enabled: true, policy: 'disabled', bufferSeconds: 30 })
  assert.deepEqual(f.socket.sent.at(-1), { type: 'observation-policy-sync', enabled: true, policy: 'disabled', bufferSeconds: 30, maxFrames: 4, sharedEnvironmentEnabled: true })
  assert.equal((await f.collect('user-message'))?.sharedEnvironment?.observationStatus, 'disabled')
  assert.equal(f.requests().length, 0)
  assert.equal(f.seen.length, 0)
})

test('user-message captures masked JPEG once and reuses only L1 across turns', async t => {
  const f = await setup(t, {}, true)
  assert.equal((await f.collect('advance'))?.sharedEnvironment?.observationStatus, 'idle')
  const first = await f.collect('user-message')
  const observation = first?.observation
  assert.ok(observation)
  assert.equal(observation.window.turnId, 'test-turn')
  assert.equal(observation.window.durationMs, 20_000)
  assert.deepEqual(observation.uncertainty, ['user-masked regions', 'part of the desk is occluded'])
  assert.deepEqual(observation.temporalChanges, ['The light stays steady.'])
  assert.deepEqual(f.seen, [{ count: 1, masked: true, window: observation.window }])
  assert.equal(f.gateway.ephemeralStats().count, 0)
  assert.equal((await f.collect('user-message', 8))?.observation, observation)
  assert.equal(f.requests().length, 1)
  f.coordinator.clearEnvironmentObservations(story.id)
  assert.equal((await f.collect('intent-due', 9))?.observation, undefined)
  assert.notEqual((await f.collect('user-message', 9))?.observation?.observationId, observation.observationId)
  assert.equal(f.requests().length, 2)
  for (const table of ['interlude_fact', 'interlude_memory', 'interlude_script_entry'] as const) {
    assert.equal((await f.ctx.database.get(table, {})).length, 0)
  }
})

test('manual observations are read once outside the reuse TTL and may ask for an advance', async t => {
  const f = await setup(t, { policy: 'manual', reuseWindowSeconds: 0 })
  assert.equal((await f.collect('user-message'))?.observation, undefined)
  const ack = await f.push()
  assert.equal(ack?.status, 'accepted')
  assert.equal(f.advances(), 0)
  assert.equal((await f.collect('advance', 30))?.observation?.observationId, ack?.observationId)
  assert.equal((await f.collect('user-message', 31))?.observation, undefined)
  assert.equal(f.requests().length, 0)
  f.coordinator.updateConfig({ enabled: true, policy: 'manual', triggerTurnOnManualSnapshot: true })
  await f.push()
  assert.equal(f.advances(), 1)
})

test('on-advance and adaptive policy honor their phases and cadence', async t => {
  const f = await setup(t, { policy: 'on-advance', reuseWindowSeconds: 0 })
  await f.collect('user-message')
  await f.collect('intent-due')
  assert.equal(f.requests().length, 0)
  await f.collect('advance', 1)
  await f.collect('conversation-follow-up', 2)
  assert.deepEqual(f.requests().map(frame => frame.request.reason), ['advance', 'conversation-follow-up'])
  assert.equal(f.requests()[0].request.window.advanceId, 'test-turn')
  f.coordinator.updateConfig({ enabled: true, policy: 'adaptive', adaptiveIdleMinutes: 5, reuseWindowSeconds: 0 })
  await f.collect('user-message', 10)
  await f.collect('advance', 309)
  await f.collect('advance', 310)
  await f.collect('conversation-follow-up', 311)
  assert.deepEqual(f.requests().slice(2).map(frame => frame.request.reason), ['user-message', 'advance', 'conversation-follow-up'])
})

test('provider failure and denied, paused, or unavailable capture yield only honest metadata', async t => {
  const f = await setup(t, { reuseWindowSeconds: 0 })
  f.failVision()
  const result = await f.collect('user-message')
  assert.equal(result?.observation?.usability, 'unusable')
  assert.equal(result?.observation?.scene, undefined)
  assert.equal(f.gateway.ephemeralStats().count, 0)
  for (const [status, note] of [
    ['paused', 'user-paused-observation'], ['permission-denied', 'camera-or-screen-permission-denied'],
    ['expired', 'observation-expired'], ['unavailable', 'observation-unavailable'],
  ] as const) {
    f.status(status)
    const context = await f.collect('user-message', 1)
    assert.equal(context?.statusNote, note)
    assert.equal(context?.sharedEnvironment?.observationStatus, status)
    assert.equal(context?.observation, undefined)
  }
  f.disableVision()
  const before = f.requests().length
  assert.equal((await f.collect('user-message', 2))?.statusNote, 'vision-unavailable')
  assert.equal(f.requests().length, before)
  const ack = await f.push()
  assert.equal(ack?.status, 'accepted')
  const manual = (await f.collect('user-message', 3))?.observation
  assert.equal(manual?.scene, undefined)
  assert.deepEqual(manual?.qualityFlags, ['dark', 'occluded'])
  assert.ok(manual?.uncertainty?.includes('vision-unavailable'))
  assert.equal(f.seen.length, 1)
  assert.equal(f.gateway.ephemeralStats().count, 0)
})

test('compiler projects transient observation evidence in both prompt layouts', async t => {
  const f = await setup(t)
  const environment = await f.collect('user-message')
  assert.ok(environment?.observation)
  const legacy = { setting: story.setting, state: story.state, recentScript: [], phase: 'user-message' }
  const compiled = compileNarrativeContext(legacy, undefined, undefined, environment)
  assert.equal(compiled.storyIdentity.sharedEnvironment, environment.sharedEnvironment)
  assert.deepEqual(compiled.currentSceneEvidence.environmentObservation, { observation: environment.observation })
  assert.deepEqual(compiledContextConflicts(legacy, compiled), [])
  f.coordinator.updateConfig({ enabled: false })
  const disabled = await f.collect('user-message')
  const request: NarrativeRequest = {
    phase: 'user-message', story, from: start, now, userMessage: 'hello', participant: null, participants: [],
    shareParticipantDetails: false, dueIntents: [], activeConsequences: [], supersededIntents: [], recentEntries: [], memories: [],
  }
  for (const cacheFirst of [false, true]) {
    const enabled = toPromptPayload({ ...request, environmentObservation: environment }, { cacheFirst })
    assert.equal(enabled.storyIdentity.sharedEnvironment, environment.sharedEnvironment)
    assert.deepEqual(enabled.currentSceneEvidence.environmentObservation, { observation: environment.observation })
    assert.equal(
      JSON.stringify(toPromptPayload({ ...request, environmentObservation: disabled }, { cacheFirst })),
      JSON.stringify(toPromptPayload(request, { cacheFirst })),
    )
  }
})

test('temporal vision uses the assigned sidecar or native main route and tolerates prose', async () => {
  const messages: Array<{ endpoint: string; body: any }> = []
  let content = '{"scene":"A desk.","objects":[{"label":"lamp","certainty":"confirmed"}],"usability":"primary"}'
  const ctx = { http: { async post(endpoint: string, body: unknown) {
    messages.push({ endpoint, body })
    return { choices: [{ message: { content }, finish_reason: 'stop' }] }
  } } } as unknown as Context
  const main = { enabled: true, label: 'Main', endpoint: 'http://main.test/v1/chat/completions', model: 'main', useForMain: true }
  const sidecar = { enabled: true, label: 'Sidecar', endpoint: 'http://vision.test/v1/chat/completions', model: 'vision', useForVision: true }
  const nativeConfig = Config({ model: { providers: [main], vision: { enabled: true, mode: 'native' } } }).model
  const sidecarConfig = Config({ model: { providers: [main, sidecar], vision: { enabled: true, mode: 'sidecar' } } }).model
  const native = createVisionDescriber(ctx, nativeConfig, true)
  const vision = createVisionDescriber(ctx, sidecarConfig, true)
  const cfg = resolveEnvironmentObservationConfig({ maxFrames: 2 })
  assert.deepEqual(observationVisionCapability(cfg, nativeConfig.vision, native.available(), true), {
    acceptsVideo: false, acceptsImages: true, maxFrames: 2, supportsTemporalEvents: true,
  })
  assert.equal(observationVisionCapability(cfg, sidecarConfig.vision, false, true).acceptsImages, false)
  const material: TemporalSceneMaterial = {
    frames: [0, 1].map(relativeMs => ({ capturedAt: now.toISOString(), relativeMs, reason: 'interval', masked: true, dataUri: 'data:image/jpeg;base64,AA==' })),
    window, source: 'keyframes', medium: 'camera', timeoutMs: 1000,
  }
  assert.equal((await native.describeTemporalScene(material))?.objects?.[0].certainty, 'confirmed')
  assert.equal(messages[0].endpoint, main.endpoint)
  assert.match(messages[0].body.messages[0].content, /#090b10.*never guess/i)
  assert.equal(messages[0].body.messages[1].content.filter((part: { type: string }) => part.type === 'image_url').length, 2)
  assert.equal(messages[0].body.response_format, undefined)
  content = 'A desk lamp is visible.'
  assert.equal((await vision.describeTemporalScene(material))?.usability, 'low-confidence-background')
  assert.equal(messages[1].endpoint, sidecar.endpoint)
  assert.equal((await vision.describeTemporalScene({ ...material, qualityFlags: ['occluded'] }))?.scene, undefined)
})
