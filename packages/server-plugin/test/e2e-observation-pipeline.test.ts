import assert from 'node:assert/strict'
import { once } from 'node:events'
import { mkdtemp, readdir, rm } from 'node:fs/promises'
import { createServer, type Server } from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import KoishiHttp from '@koishijs/plugin-http'
import KoishiServer from '@koishijs/plugin-server'
import type { ClientObservationState, NativeClientFrame, NativeServerFrame } from '@hdsi/protocol'
import { Context } from 'koishi'
import { EnvironmentObservationCoordinator } from '../src/environment-observation'
import { HdsiNativeGateway } from '../src/gateway/native-gateway'
import { Config } from '../src/index'
import { createVisionDescriber, OpenAICompatibleNarrator } from '../src/narrator'
import type { InterludeService } from '../src/service'
import { emptyStorySetting, emptyStoryState, type InterludeStory } from '../src/types'
import { maskedObservationJpeg } from './fixtures/masked-observation-jpeg'

const host = '127.0.0.1'
const path = '/hdsi-gateway'
const token = 'observation-e2e-token'
const userId = 'owner'
const replyText = 'I see the lamp by the desk.'
const scene = {
  scene: 'A lamp stands on a desk.',
  visibleSignals: ['Light falls across the desk.'],
  temporalChanges: [],
  objects: [{ label: 'lamp', state: 'lit', relativePosition: 'right', certainty: 'confirmed' }],
  usability: 'primary',
}

async function listen(server: Server) {
  const ready = once(server, 'listening')
  server.listen(0, host)
  await ready
  const address = server.address()
  assert.ok(address && typeof address !== 'string')
  return `${host}:${address.port}`
}

test('chat captures masked frames once, reuses structured observation, and honors pause', { timeout: 15_000 }, async t => {
  const baseDir = await mkdtemp(join(tmpdir(), 'hdsi-observation-e2e-'))
  const app = new Context()
  app.baseDir = baseDir
  let gateway: HdsiNativeGateway | undefined
  let socket: WebSocket | undefined
  const visionCalls: Array<{ body: string; storedFrames: number }> = []
  const mainCalls: string[] = []
  const provider = createServer(async (req, res) => {
    const chunks: Buffer[] = []
    for await (const chunk of req) chunks.push(chunk)
    const body = Buffer.concat(chunks).toString()
    let completion: object
    if (req.method === 'POST' && req.url === '/vision/v1/chat/completions') {
      visionCalls.push({ body, storedFrames: gateway!.ephemeralStats().count })
      completion = scene
    } else if (req.method === 'POST' && req.url === '/main/v1/chat/completions') {
      mainCalls.push(body)
      completion = { script: 'She looks toward the desk.', interaction: { seen: true, reply: { mode: 'immediate', content: replyText } } }
    } else {
      res.writeHead(404).end()
      return
    }
    res.writeHead(200, { 'content-type': 'application/json' })
      .end(JSON.stringify({ choices: [{ finish_reason: 'stop', message: { content: JSON.stringify(completion) } }] }))
  })
  t.after(async () => {
    socket?.close()
    gateway?.dispose()
    const providerClosed = new Promise<void>(resolve => provider.close(() => resolve()))
    provider.closeAllConnections()
    await Promise.all([app.stop(), providerClosed])
    await rm(baseDir, { recursive: true, force: true, maxRetries: 3 })
  })

  const providerAddress = await listen(provider)
  const model = Config({ model: {
    providers: [
      { enabled: true, label: 'Main', endpoint: `http://${providerAddress}/main/v1/chat/completions`, model: 'main', useForMain: true },
      { enabled: true, label: 'Vision', endpoint: `http://${providerAddress}/vision/v1/chat/completions`, model: 'vision', useForVision: true },
    ],
    vision: { enabled: true, mode: 'sidecar' },
  } }).model
  const narrator = new OpenAICompatibleNarrator(app, model, true)
  const describer = createVisionDescriber(app, model, true)
  const coordinator = new EnvironmentObservationCoordinator({
    enabled: true, policy: 'on-user-message', reuseWindowSeconds: 30, requestTimeoutMs: 4000,
  }, {
    vision: () => ({ describer, config: model.vision, mainAvailable: true }),
    resolveUser: async () => userId,
    resolveManualStory: async () => undefined,
    advanceIfIdle() {},
  })
  app.plugin(KoishiHttp)
  app.plugin(KoishiServer, {})
  await app.start()
  // Koishi requires a truthy configured port for automatic binding. Bind its
  // actual HTTP/WS server directly so the OS chooses the port atomically.
  const address = await listen(app.server._http)
  const nativeGateway = gateway = new HdsiNativeGateway(app, { config: { storyDefaults: {} } } as InterludeService, {
    enabled: true, path, selfId: 'hdsi-main', authToken: token, allowAnonymous: true,
  })
  await nativeGateway.start()
  coordinator.attach(nativeGateway)

  const createdAt = new Date()
  const story: InterludeStory = {
    id: 'observation-e2e', platform: 'hdsi', selfId: 'hdsi-main', userId, channelId: `private:${userId}`,
    status: 'active', setting: emptyStorySetting(), state: emptyStoryState(),
    cursorAt: createdAt, createdAt, updatedAt: createdAt,
  }
  let failTurn!: (error: unknown) => void
  const turnFailure = new Promise<never>((_, reject) => { failTurn = reject })
  // The fixture routes the real Koishi session into the production turn components.
  app.middleware(async session => {
    try {
      const now = new Date()
      const turn = { story, participant: null, phase: 'user-message' as const, from: createdAt, now, turnId: session.messageId }
      const environmentObservation = await coordinator.collectForTurn(turn)
      const decision = await narrator.decide({
        ...turn, environmentObservation, userMessage: session.content, participants: [],
        shareParticipantDetails: false, dueIntents: [], activeConsequences: [], supersededIntents: [], recentEntries: [], memories: [],
      })
      const reply = decision.interaction?.reply
      assert.ok(reply?.mode === 'immediate' && reply.content)
      await session.bot.sendPrivateMessage(session.userId, reply.content)
    } catch (error) {
      failTurn(error)
    }
  })

  const client = socket = new WebSocket(`ws://${address}${path}/ws`)
  const frames: NativeServerFrame[] = []
  const events = new EventTarget()
  client.addEventListener('message', event => {
    frames.push(JSON.parse(String(event.data)))
    events.dispatchEvent(new Event('frame'))
  })
  function receive<K extends NativeServerFrame['type']>(
    type: K, after = 0, match: (frame: Extract<NativeServerFrame, { type: K }>) => boolean = () => true,
  ) {
    const signal = AbortSignal.timeout(6000)
    const frame = new Promise<Extract<NativeServerFrame, { type: K }>>((resolve, reject) => {
      const check = () => {
        const found = frames.slice(after).find((frame): frame is Extract<NativeServerFrame, { type: K }> =>
          frame.type === type && match(frame as Extract<NativeServerFrame, { type: K }>))
        if (!found) return
        events.removeEventListener('frame', check)
        resolve(found)
      }
      events.addEventListener('frame', check, { signal })
      signal.addEventListener('abort', () => reject(new Error(`Waiting for ${type}. Received ${frames.map(f => f.type).join(', ')}`)), { once: true })
      check()
    })
    return Promise.race([frame, turnFailure])
  }
  function send(frame: NativeClientFrame) {
    client.send(JSON.stringify(frame))
  }
  await once(client, 'open', { signal: AbortSignal.timeout(4000) })
  send({ type: 'auth', version: 1, token, userId })
  assert.equal((await receive('auth-ok')).user.userId, userId)
  const policy = await receive('observation-policy-sync')
  assert.equal(policy.enabled, true)
  assert.equal(policy.sharedEnvironmentEnabled, true)
  assert.equal(policy.policy, 'on-user-message')
  // Login persists its profile here. No observation media may appear alongside it.
  async function assertNoMediaFiles() {
    const files = await readdir(nativeGateway.mediaRoot, { recursive: true })
    assert.deepEqual(files.filter(file => file !== '_user-profiles.json'), [])
  }

  const state: ClientObservationState = {
    enabled: true, paused: false, cameraAuthorized: true, screenAuthorized: false,
    activeMedium: 'synthetic', updatedAt: new Date().toISOString(),
  }
  send({ type: 'observation-state-report', state })
  function sendChat(clientMsgId: string, content: string) {
    const after = frames.length
    send({ type: 'send-message', clientMsgId, content })
    return {
      after,
      ack: () => receive('message-ack', after, frame => frame.clientMsgId === clientMsgId),
      reply: () => receive('message-created', after, frame => frame.message.senderRole === 'character'),
    }
  }
  const firstMessage = 'How does the desk look?'
  const first = sendChat('first', firstMessage)
  const { message } = await first.ack()
  const { request } = await receive('observation-request', first.after)
  assert.equal(request.window.turnId, message.messageId)
  assert.equal(request.capability.acceptsImages, true)
  assert.deepEqual(nativeGateway.getObservationState(userId), state)

  const upload = await fetch(`http://${address}${path}/ephemeral-observation`, {
    method: 'POST',
    headers: { 'x-hdsi-token': token, 'x-user-id': userId, 'content-type': 'image/jpeg', 'x-masked': 'true' },
    body: new Uint8Array(maskedObservationJpeg),
    signal: AbortSignal.timeout(4000),
  })
  assert.equal(upload.status, 200)
  const { ok, ephemeralId, size } = await upload.json() as { ok: boolean; ephemeralId: string; size: number }
  assert.ok(ok && ephemeralId)
  assert.equal(size, maskedObservationJpeg.length)
  assert.deepEqual(nativeGateway.ephemeralStats(), { count: 1, totalBytes: size })
  send({ type: 'observation-response', response: {
    requestId: request.requestId, status: 'ready', medium: 'synthetic', qualityFlags: ['clear'],
    frames: [{
      ephemeralId, frameId: 'masked-frame', capturedAt: request.window.endedAt, relativeMs: request.window.durationMs ?? 0,
      mime: 'image/jpeg', masked: true, reason: 'window-boundary',
    }],
  } })
  assert.equal((await first.reply()).message.content, replyText)
  assert.equal(visionCalls.length, 1)
  assert.equal(visionCalls[0].storedFrames, 0)
  const visionParts = JSON.parse(visionCalls[0].body).messages[1].content
  assert.deepEqual(visionParts.filter((part: { type: string }) => part.type === 'image_url'), [
    { type: 'image_url', image_url: { url: `data:image/jpeg;base64,${maskedObservationJpeg.toString('base64')}`, detail: 'auto' } },
  ])
  assert.equal(JSON.parse(visionParts[1].text).masked, true)
  assert.deepEqual(nativeGateway.ephemeralStats(), { count: 0, totalBytes: 0 })
  assert.equal(nativeGateway.consumeEphemeralMedia(ephemeralId, userId), undefined)
  await assertNoMediaFiles()

  function mainPrompt(index: number) {
    const { content } = JSON.parse(mainCalls[index]).messages.find((message: { role: string }) => message.role === 'user')
    assert.equal(typeof content, 'string')
    assert.ok(!content.includes(ephemeralId))
    assert.ok(!content.includes('data:image/'))
    return JSON.parse(content)
  }
  assert.equal(mainCalls.length, 1)
  const firstPrompt = mainPrompt(0)
  assert.equal(firstPrompt.incomingEvent.event.content, firstMessage)
  assert.equal(firstPrompt.storyIdentity.sharedEnvironment.observationStatus, 'ready')
  assert.ok(firstPrompt.storyIdentity.sharedEnvironment.prompt)
  const observation = firstPrompt.currentSceneEvidence.environmentObservation.observation
  assert.ok(observation.observationId)
  assert.equal(observation.window.turnId, message.messageId)
  assert.equal(observation.scene, scene.scene)
  assert.deepEqual(observation.objects, scene.objects)
  assert.equal(observation.medium, 'synthetic')
  assert.equal(observation.usability, 'primary')
  assert.deepEqual(observation.uncertainty, ['user-masked regions'])

  const rapid = sendChat('rapid', 'Is the lamp still there?')
  assert.equal((await rapid.reply()).message.content, replyText)
  assert.equal(mainCalls.length, 2)
  const rapidPrompt = mainPrompt(1)
  assert.equal(rapidPrompt.storyIdentity.sharedEnvironment.observationStatus, 'ready')
  assert.deepEqual(rapidPrompt.currentSceneEvidence.environmentObservation.observation, observation)

  send({ type: 'observation-state-report', state: { ...state, paused: true, updatedAt: new Date().toISOString() } })
  const paused = sendChat('paused', 'Did you see anything else?')
  assert.equal((await paused.reply()).message.content, replyText)
  assert.equal(mainCalls.length, 3)
  const pausedPrompt = mainPrompt(2)
  assert.equal(pausedPrompt.storyIdentity.sharedEnvironment.observationStatus, 'paused')
  assert.deepEqual(pausedPrompt.currentSceneEvidence.environmentObservation, { statusNote: 'user-paused-observation' })
  assert.equal(frames.filter(frame => frame.type === 'observation-request').length, 1)
  assert.equal(visionCalls.length, 1)
  assert.deepEqual(nativeGateway.ephemeralStats(), { count: 0, totalBytes: 0 })
  await assertNoMediaFiles()
})
