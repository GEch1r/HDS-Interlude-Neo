import assert from 'node:assert/strict'
import { mkdtemp, readdir, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { Readable } from 'node:stream'
import test, { type TestContext } from 'node:test'
import { Context } from 'koishi'
import type {
  ClientObservationState,
  EnvironmentObservationRequest,
  NativeClientFrame,
  NativeServerFrame,
  ObservationFrameRef,
} from '@hdsi/protocol'
import { HdsiNativeGateway } from '../src/gateway/native-gateway'
import type { InterludeService } from '../src/service'

class MockSocket {
  readyState = 1
  readonly sent: NativeServerFrame[] = []
  private readonly listeners = new Map<string, (raw?: string) => unknown>()

  on(event: string, listener: (raw?: string) => unknown) {
    this.listeners.set(event, listener)
  }

  send(raw: string) {
    this.sent.push(JSON.parse(raw))
  }

  async receive(frame: NativeClientFrame) {
    await this.listeners.get('message')!(JSON.stringify(frame))
  }

  close() {
    this.readyState = 3
    this.listeners.get('close')?.()
  }
}

const basePath = '/hdsi-gateway'
const timestamp = '2026-11-29T00:00:00.000Z'
const window = { startedAt: timestamp, endedAt: timestamp }
const request = {
  policy: 'manual', window, capability: { acceptsImages: true, acceptsVideo: false },
} satisfies Omit<EnvironmentObservationRequest, 'requestId'>
const state = {
  enabled: true, paused: false, cameraAuthorized: true, screenAuthorized: false, updatedAt: timestamp,
} satisfies ClientObservationState
const MiB = 1024 * 1024

function frameRef(ephemeralId: string): ObservationFrameRef {
  return { ephemeralId, frameId: ephemeralId, capturedAt: timestamp, relativeMs: 0, mime: 'image/png', reason: 'manual-snapshot' }
}

interface MockHttpContext {
  get(name: string): string
  set(name: string, value: string): void
  req: Readable
  query: { token?: string }
  status?: number
  body?: { ok: true; ephemeralId: string; expiresAt: string; size: number } | { ok: false; error: string }
}

async function fixture(t: TestContext) {
  const tempRoot = resolve(tmpdir())
  const baseDir = await mkdtemp(join(tempRoot, 'hdsi-observation-'))
  const ctx = new Context()
  const getRoutes = new Set<string>()
  const postRoutes = new Map<string, (ctx: MockHttpContext) => Promise<void>>()
  let connectSocket: (socket: MockSocket) => void
  Object.assign(ctx, {
    baseDir,
    server: {
      get(path: string) { getRoutes.add(path) },
      post(path: string, handler: (ctx: MockHttpContext) => Promise<void>) { postRoutes.set(path, handler) },
      ws(_path: string, handler: (socket: MockSocket) => void) { connectSocket = handler; return { close() {} } },
    },
  })
  const service = { config: { storyDefaults: { characterName: 'Test character' } } } as unknown as InterludeService
  const gateway = new HdsiNativeGateway(ctx, service, {
    enabled: true, path: basePath, selfId: 'hdsi-main', authToken: 'test-token', allowAnonymous: true,
  })
  t.after(async () => {
    gateway.dispose()
    assert.equal(dirname(baseDir), tempRoot)
    await rm(baseDir, { recursive: true, force: true, maxRetries: 2 })
  })
  await gateway.start()
  const post = postRoutes.get(`${basePath}/ephemeral-observation`)
  assert.ok(post)

  async function upload(bytes: Buffer, headers: Record<string, string> = { 'x-hdsi-token': 'test-token' }, token?: string) {
    const responseHeaders = new Map<string, string>()
    const ctx: MockHttpContext = {
      req: Readable.from([bytes]), query: { token },
      get: name => headers[name] ?? '',
      set: (name, value) => { responseHeaders.set(name, value) },
    }
    await post!(ctx)
    return { status: ctx.status ?? 200, body: ctx.body, headers: responseHeaders }
  }

  async function store(bytes = Buffer.from('synthetic-image'), headers: Record<string, string> = {}) {
    const { status, body } = await upload(bytes, { 'x-hdsi-token': 'test-token', ...headers })
    assert.equal(status, 200)
    assert.ok(body?.ok)
    return body
  }

  async function connect(userId = 'owner') {
    const socket = new MockSocket()
    connectSocket(socket)
    await socket.receive({ type: 'auth', version: 1, token: 'test-token', userId })
    assert.equal(socket.sent.at(-1)?.type, 'auth-ok')
    return socket
  }

  return { gateway, getRoutes, post, upload, store, connect }
}

test('ephemeral upload is authorized, size-limited, and RAM-only', async (t) => {
  const { gateway, post, getRoutes, upload } = await fixture(t)
  assert.equal(Reflect.get(post, Symbol.for('noParseBody')), true)
  assert.equal([...getRoutes].some(path => path.includes('ephemeral-observation')), false)
  const bytes = Buffer.from([0, 255, 13, 10])
  assert.equal((await upload(bytes, {})).status, 401)
  assert.equal((await upload(Buffer.alloc(0))).status, 400)
  assert.equal((await upload(Buffer.alloc(5 * MiB + 1))).status, 413)

  const now = Date.now()
  const { status, body, headers } = await upload(bytes, {
    'x-mime-type': 'IMAGE/PNG; charset=binary', 'x-user-id': 'HDsi:Owner', 'x-masked': 'true',
  }, 'test-token')
  assert.equal(status, 200)
  assert.equal(headers.get('Cache-Control'), 'no-store')
  assert.match(headers.get('Access-Control-Allow-Headers')!, /X-User-Id, X-Ttl-Ms, X-Masked/)
  assert.ok(body?.ok && body.ephemeralId)
  assert.equal(body.size, bytes.length)
  assert.equal(await gateway.resolveMediaBytes(body.ephemeralId), undefined)
  assert.deepEqual(await readdir(gateway.mediaRoot), [])
  assert.deepEqual(gateway.ephemeralStats(), { count: 1, totalBytes: bytes.length })

  assert.equal(gateway.consumeEphemeralMedia(body.ephemeralId, 'other'), undefined)
  const media = gateway.consumeEphemeralMedia(body.ephemeralId, 'owner')
  assert.ok(media && Buffer.isBuffer(media.bytes))
  assert.deepEqual(media.bytes, bytes)
  assert.equal(media.mime, 'image/png')
  assert.equal(media.masked, true)
  assert.ok(media.createdAt >= now)
  assert.equal(Date.parse(body.expiresAt) - media.createdAt, 60_000)
  assert.equal(gateway.consumeEphemeralMedia(body.ephemeralId, 'owner'), undefined)
  assert.deepEqual(gateway.ephemeralStats(), { count: 0, totalBytes: 0 })
})

test('TTL clamps at both ends and batch consumption purges expired and duplicate references', async (t) => {
  const { gateway, store } = await fixture(t)
  let now = Date.now()
  t.mock.method(Date, 'now', () => now)
  const short = await store(Buffer.from('short'), { 'x-ttl-ms': '1' })
  const expiredInBatch = await store(Buffer.from('short'), { 'x-ttl-ms': '1' })
  const long = await store(Buffer.from('long'), { 'x-ttl-ms': '200000', 'content-type': 'video/mp4' })
  assert.equal(Date.parse(short.expiresAt), now + 5_000)
  assert.equal(Date.parse(long.expiresAt), now + 120_000)
  now += 5_000
  assert.equal(gateway.consumeEphemeralMedia(short.ephemeralId), undefined)
  const longRef = frameRef(long.ephemeralId)
  assert.deepEqual(gateway.consumeObservationFrames([frameRef(expiredInBatch.ephemeralId), longRef, longRef]), [
    { frame: longRef, bytes: Buffer.from('long'), mime: 'video/mp4' },
  ])
  assert.deepEqual(gateway.ephemeralStats(), { count: 0, totalBytes: 0 })
  const aborted = await store()
  gateway.releaseEphemeralIds([aborted.ephemeralId, 'missing'])
  assert.equal(gateway.consumeEphemeralMedia(aborted.ephemeralId), undefined)
})

test('ephemeral store purges expired entries first and evicts oldest live entries at both caps', async (t) => {
  const { gateway, store } = await fixture(t)
  let now = Date.now()
  t.mock.method(Date, 'now', () => now)
  const bytes = Buffer.from([1])
  const oldest = await store(bytes)
  const expiring = await store(bytes, { 'x-ttl-ms': '5000' })
  const ids: string[] = []
  for (let i = 0; i < 62; i++) ids.push((await store(bytes)).ephemeralId)
  now += 5_000
  ids.push((await store(bytes)).ephemeralId)
  assert.equal(gateway.consumeEphemeralMedia(expiring.ephemeralId), undefined)
  assert.deepEqual(gateway.ephemeralStats(), { count: 64, totalBytes: 64 })
  ids.push((await store(bytes)).ephemeralId)
  assert.equal(gateway.consumeEphemeralMedia(oldest.ephemeralId), undefined)
  assert.deepEqual(gateway.ephemeralStats(), { count: 64, totalBytes: 64 })
  gateway.releaseEphemeralIds(ids)

  const fullSize = Buffer.alloc(5 * MiB)
  const first = await store(fullSize)
  for (let i = 0; i < 9; i++) await store(fullSize)
  assert.equal(gateway.consumeEphemeralMedia(first.ephemeralId), undefined)
  assert.deepEqual(gateway.ephemeralStats(), { count: 9, totalBytes: 45 * MiB })
})

test('observation state, preferred socket, policy sync, and matching response roundtrip', async (t) => {
  const { gateway, connect, store } = await fixture(t)
  const disabled = await connect()
  const active = await connect()
  const other = await connect('other')
  await active.receive({ type: 'observation-state-report', state })
  const disabledState = { ...state, enabled: false }
  await disabled.receive({ type: 'observation-state-report', state: disabledState })
  assert.deepEqual(gateway.getObservationState('OWNER'), disabledState)
  assert.equal(gateway.getObservationState('other'), undefined)

  const pending = gateway.requestEnvironmentObservation('owner', request)
  const sent = active.sent.at(-1)
  assert.ok(sent?.type === 'observation-request')
  const { requestId } = sent.request
  assert.ok(requestId)
  assert.deepEqual(sent.request, { ...request, requestId })
  assert.equal(disabled.sent.at(-1)?.type, 'auth-ok')
  assert.deepEqual(await gateway.requestEnvironmentObservation('owner', { ...request, requestId }), {
    requestId, status: 'unavailable', note: 'duplicate-request-id',
  })

  const { ephemeralId } = await store(Buffer.from('owner-frame'), { 'x-user-id': 'owner' })
  const response = { requestId, status: 'ready', frames: [frameRef(ephemeralId)] } as const
  await other.receive({ type: 'observation-response', response: { ...response, frames: [...response.frames] } })
  await active.receive({ type: 'observation-response', response: { ...response, frames: [...response.frames] } })
  assert.deepEqual(await pending, response)
  assert.deepEqual(gateway.consumeObservationFrames([...response.frames], 'owner')[0]?.bytes, Buffer.from('owner-frame'))

  const policy = { enabled: true, policy: 'adaptive', bufferSeconds: 15, maxFrames: 3, sharedEnvironmentEnabled: false } as const
  gateway.broadcastObservationPolicy(policy)
  for (const socket of [disabled, active, other]) {
    assert.deepEqual(socket.sent.at(-1), { type: 'observation-policy-sync', ...policy })
  }
  disabled.close()
  assert.deepEqual(gateway.getObservationState(), state)
})

test('observation requests handle offline, disabled, paused, timed out, disconnected, and disposed clients', async (t) => {
  const { gateway, connect, store } = await fixture(t)
  const query = { ...request, requestId: 'request-1' }
  assert.deepEqual(await gateway.requestEnvironmentObservation('owner', query), {
    requestId: query.requestId, status: 'unavailable', note: 'client-offline',
  })
  const socket = await connect()
  await socket.receive({ type: 'observation-state-report', state: { ...state, enabled: false } })
  assert.deepEqual(await gateway.requestEnvironmentObservation('owner', query), { requestId: query.requestId, status: 'disabled' })
  await socket.receive({ type: 'observation-state-report', state: { ...state, paused: true } })
  assert.deepEqual(await gateway.requestEnvironmentObservation('owner', query), { requestId: query.requestId, status: 'paused' })
  await socket.receive({ type: 'observation-state-report', state })
  assert.deepEqual(await gateway.requestEnvironmentObservation('owner', query, 1), {
    requestId: query.requestId, status: 'expired', note: 'timeout',
  })
  const { ephemeralId } = await store()
  await socket.receive({ type: 'observation-response', response: {
    requestId: query.requestId, status: 'ready', frames: [frameRef(ephemeralId)],
  } })
  assert.equal(gateway.ephemeralStats().count, 0)

  const disconnected = gateway.requestEnvironmentObservation('owner', query)
  socket.close()
  assert.deepEqual(await disconnected, { requestId: query.requestId, status: 'unavailable', note: 'client-disconnected' })
  await connect()
  await store()
  const disposed = gateway.requestEnvironmentObservation('owner', query)
  gateway.dispose()
  assert.deepEqual(await disposed, { requestId: query.requestId, status: 'unavailable', note: 'gateway-disposed' })
  assert.equal(gateway.ephemeralStats().count, 0)
})

test('manual snapshots acknowledge acceptance and release media on all drop paths', async (t) => {
  const { gateway, connect, store } = await fixture(t)
  const socket = await connect()
  async function push() {
    const { ephemeralId } = await store(Buffer.from('manual-frame'), { 'x-user-id': 'owner' })
    const payload = { type: 'observation-push-snapshot', window, source: 'single-frame', medium: 'synthetic', frames: [frameRef(ephemeralId)] } satisfies NativeClientFrame
    await socket.receive(payload)
    const ack = socket.sent.at(-1)
    assert.ok(ack?.type === 'observation-ack' && ack.at)
    assert.equal(gateway.ephemeralStats().count, 0)
    return { ack, payload }
  }

  assert.equal((await push()).ack.status, 'disabled')
  gateway.setManualSnapshotHandler(async () => ({ accepted: false, message: 'declined' }))
  assert.equal((await push()).ack.message, 'declined')
  assert.equal(socket.sent.at(-1)?.type === 'observation-ack' && (socket.sent.at(-1) as { status: string }).status, 'dropped')
  gateway.setManualSnapshotHandler(async () => { throw new Error('private error details') })
  const failed = await push()
  assert.equal(failed.ack.status, 'dropped')
  assert.equal(failed.ack.message, 'snapshot-handler-failed')

  let received: unknown
  gateway.setManualSnapshotHandler(async (userId, payload) => {
    received = { userId, payload, media: gateway.consumeObservationFrames(payload.frames, userId)[0]?.bytes }
    return { accepted: true, observationId: 'observation-1' }
  })
  const accepted = await push()
  assert.deepEqual(received, { userId: 'owner', payload: accepted.payload, media: Buffer.from('manual-frame') })
  assert.equal(accepted.ack.status, 'accepted')
  assert.equal(accepted.ack.observationId, 'observation-1')
})
