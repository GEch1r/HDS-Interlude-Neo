import assert from 'node:assert/strict'
import { mkdtemp, readdir, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { EventEmitter } from 'node:events'
import { Readable } from 'node:stream'
import test from 'node:test'
import { Context } from 'koishi'
import { SQLiteDriver } from '@minatojs/driver-sqlite'
import { decodeNativePairingCode, encodeNativePairingCode, renderQrSvg, type NativeClientFrame, type NativeServerFrame } from '@hdsi/protocol'
import { gatewayPairingInfo, installGatewayPairingRpc } from '../src/console/pairing'
import { registerTables } from '../src/database'
import { HdsiNativeGateway } from '../src/gateway/native-gateway'
import { evaluateMomentsCadence, resolveMomentsConfig, type MomentPostRow } from '../src/moments'
import { InterludeService, resolveNarrativeContractFeatures } from '../src/service'
import { refreshStickerCatalog } from '../src/sticker-library'

const gatewayConfig = { enabled: true, path: '/native', selfId: 'character', authToken: 'admin-test-token' }
const pairingPayload = { v: 1 as const, serverUrl: 'https://example.test', gatewayPath: '/native', userId: 'owner', userName: '角色🙂', token: '密钥' }

test('pairing accepts URI, unpadded base64url and raw JSON and validates the payload', () => {
  const code = encodeNativePairingCode(pairingPayload)
  assert.match(code, /^hdsi:\/\/pair\?d=[\w-]+$/)
  for (const input of [code, code.split('=')[1], JSON.stringify(pairingPayload)]) {
    assert.deepEqual(decodeNativePairingCode(input), pairingPayload)
  }
  assert.equal(decodeNativePairingCode(JSON.stringify({ ...pairingPayload, gatewayPath: 'native' }))?.gatewayPath, '/native')
  for (const input of ['%', 'hdsi://other?d=' + code.split('=')[1], 'hdsi://pair?d=_w', 'null', ...[
    { v: 2 }, { userId: '  ' }, { userName: 12 }, { token: null }, { serverUrl: 'ws://test' }, { serverUrl: 'http://' },
  ].map(fields => JSON.stringify({ ...pairingPayload, ...fields }))]) {
    assert.equal(decodeNativePairingCode(input), null)
  }
})

test('QR SVG has finder and timing modules, valid format bits and Reed–Solomon codewords', () => {
  const svg = renderQrSvg('Hello')
  assert.equal(svg, renderQrSvg('Hello'))
  assert.match(svg, /^<svg .*viewBox="0 0 29 29".*<path d="M.*<\/svg>$/)
  const matrix = Array.from({ length: 21 }, () => Array<number>(21).fill(0))
  for (const [, x, y] of svg.matchAll(/M(\d+) (\d+)h1v1h-1z/g)) matrix[+y - 4][+x - 4] = 1
  const finder = ['1111111', '1000001', '1011101', '1011101', '1011101', '1000001', '1111111']
  for (const [x, y] of [[0, 0], [14, 0], [0, 14]]) {
    assert.deepEqual(matrix.slice(y, y + 7).map(row => row.slice(x, x + 7).join('')), finder)
  }
  assert.equal(matrix[6].slice(8, 13).join(''), '10101')
  assert.equal(matrix.slice(8, 13).map(row => row[6]).join(''), '10101')
  const format = matrix[8].slice(13).reverse().concat(matrix.slice(14).map(row => row[8]))
    .reduce((value, bit, index) => value | bit << index, 0)
  const mask = [0x77c4, 0x72f3, 0x7daa, 0x789d, 0x662f, 0x6318, 0x6c41, 0x6976].indexOf(format)
  assert.ok(mask >= 0)
  const masks = [(x: number, y: number) => (x+y)%2, (_x: number, y: number) => y%2,
    (x: number) => x%3, (x: number, y: number) => (x+y)%3,
    (x: number, y: number) => (Math.floor(y/2)+Math.floor(x/3))%2,
    (x: number, y: number) => x*y%2+x*y%3,
    (x: number, y: number) => (x*y%2+x*y%3)%2,
    (x: number, y: number) => ((x+y)%2+x*y%3)%2]
  const bits: number[] = []
  let up = true
  for (let right = 20; right >= 1; right -= 2, up = !up) {
    if (right === 6) right--
    for (let row = 0; row < 21; row++) {
      const y = up ? 20 - row : row
      for (const x of [right, right - 1]) {
        if (x === 6 || y === 6 || (x <= 8 && (y <= 8 || y >= 13)) || (x >= 13 && y <= 8)) continue
        bits.push(matrix[y][x] ^ Number(masks[mask](x, y) === 0))
      }
    }
  }
  const words = Array.from({ length: 26 }, (_, i) => parseInt(bits.slice(i * 8, i * 8 + 8).join(''), 2))
  assert.deepEqual(words.slice(0, 7), [0x40, 0x54, 0x86, 0x56, 0xc6, 0xc6, 0xf0])
  const log: number[] = [], exp: number[] = []
  for (let i = 0, value = 1; i < 255; i++) {
    log[value] = i
    exp.push(value)
    value <<= 1
    if (value & 0x100) value ^= 0x11d
  }
  for (let root = 0; root < 7; root++) {
    assert.equal(words.reduce((value, word) => (value ? exp[(log[value] + root) % 255] : 0) ^ word, 0), 0)
  }
  assert.match(renderQrSvg('a'.repeat(18)), /viewBox="0 0 33 33"/)
  assert.match(renderQrSvg('a'.repeat(271)), /viewBox="0 0 65 65"/)
  assert.throws(() => renderQrSvg('a'.repeat(272)), RangeError)
})

test('pairing resolves LAN candidates, live binding, user credentials and authority', () => {
  const interfaces = { Ethernet: [
    { address: '192.168.0.50', family: 'IPv4', internal: false, netmask: '', mac: '', cidr: null },
    { address: '127.0.0.1', family: 'IPv4', internal: true, netmask: '', mac: '', cidr: null },
  ] } as const
  const config = { ...gatewayConfig, users: [{ userId: 'alice', token: 'user-token', label: 'Alice' }] }
  const loopback = gatewayPairingInfo(config, { host: '127.0.0.1', port: 5140 }, {}, { Ethernet: [...interfaces.Ethernet] })
  assert.equal(loopback.lanListening, false)
  assert.equal(loopback.loopbackOnly, true)
  assert.deepEqual(loopback.candidates, [
    { url: 'http://192.168.0.50:5140', reachable: false }, { url: 'http://127.0.0.1:5140', reachable: true },
  ])
  const lan = gatewayPairingInfo(config, { config: { host: '127.0.0.1', port: 5140 },
    _http: { address: () => ({ address: '0.0.0.0', port: 5141 }) } }, {}, { Ethernet: [...interfaces.Ethernet] })
  assert.equal(lan.lanListening, true)
  assert.equal(lan.serverUrl, 'http://192.168.0.50:5141')
  assert.deepEqual(decodeNativePairingCode(lan.pairingCode!), {
    v: 1, gatewayPath: '/native', serverUrl: lan.serverUrl, userId: 'alice', userName: 'Alice', token: 'user-token',
  })
  assert.match(lan.qrSvg!, /^<svg /)
  let handler: Function | undefined
  const ctx = { server: { host: '0.0.0.0', port: 5140 }, console: {
    addListener(name: string, callback: Function, options: unknown) {
      assert.equal(name, 'hdsi/gateway/pairing-info')
      assert.deepEqual(options, { authority: 3 })
      handler = callback
    },
  } }
  installGatewayPairingRpc(ctx as unknown as Context, { config: { nativeGateway: config } } as InterludeService)
  assert.throws(() => handler!.call({}))
  assert.throws(() => handler!.call({ auth: { authority: 2 } }))
  const result = handler!.call({ auth: { authority: 3 } }, { serverUrl: 'https://remote.test' })
  assert.equal(decodeNativePairingCode(result.pairingCode)?.serverUrl, 'https://remote.test')
})

class MockSocket extends EventEmitter {
  readyState = 1
  sent: NativeServerFrame[] = []
  send(raw: string) { this.sent.push(JSON.parse(raw)) }
  close() { this.readyState = 3; this.emit('close') }
  async receive(frame: NativeClientFrame) { await this.listeners('message')[0](JSON.stringify(frame)) }
}

async function withDatabase(task: (ctx: Context) => Promise<void>) {
  const app = new Context()
  app.plugin(SQLiteDriver, { path: ':memory:' })
  const finished = new Promise<void>((resolve, reject) => app.inject(['database'], async ctx => {
    try {
      registerTables(ctx)
      await task(ctx)
      resolve()
    } catch (error) { reject(error) }
  }))
  try {
    await app.start()
    await finished
  } finally { await app.stop() }
}

const now = new Date('2026-12-08T00:00:00Z')
function moment(overrides: Partial<MomentPostRow> = {}): MomentPostRow {
  return { postId: 'post', storyId: 'story', authorRole: 'user', authorId: 'owner', authorName: 'Owner', authorAvatar: '',
    content: 'Hello', images: [], visibility: 'friends', likes: [], comments: [], createdAt: now, updatedAt: now, ...overrides }
}

test('Moments cadence applies rolling caps, post spacing, and duplicate interaction rules', () => {
  const character = 'character'
  const cfg = resolveMomentsConfig({ dailyPostCap: 1, dailyInteractCap: 1, minIntervalMinutes: 30 })
  const recentPost = moment({ authorRole: 'character', authorId: character, createdAt: new Date(now.getTime() - 600_000) })
  const post = { action: 'post', content: 'Hi' } as const
  assert.equal(evaluateMomentsCadence([], post, { ...cfg, dailyPostCap: 0 }, character, now).reason, 'daily-post-cap')
  assert.equal(evaluateMomentsCadence([recentPost], post, cfg, character, now).reason, 'daily-post-cap')
  assert.equal(evaluateMomentsCadence([recentPost], post, { ...cfg, dailyPostCap: 2 }, character, now).reason, 'post-cooldown')
  recentPost.createdAt = new Date(now.getTime() - 86_400_000)
  assert.equal(evaluateMomentsCadence([recentPost], post, cfg, character, now).allowed, true)
  const liked = moment({ likes: [{ userId: character, userName: 'Character', createdAt: now.toISOString() }] })
  assert.equal(evaluateMomentsCadence([liked], { action: 'like', postId: 'post' }, cfg, character, now).reason, 'duplicate-like')
  const comment = { action: 'comment', postId: 'post', content: 'Hi' } as const
  assert.equal(evaluateMomentsCadence([liked], comment, cfg, character, now).reason, 'daily-interaction-cap')
  liked.comments.push({ authorRole: 'character', authorId: character, authorName: 'Character', commentId: 'c',
    content: 'Earlier', createdAt: recentPost.createdAt.toISOString() })
  assert.equal(evaluateMomentsCadence([liked], comment, cfg, character, now).reason, 'consecutive-comment')
  assert.equal(resolveNarrativeContractFeatures({ momentsEnabled: true } as Parameters<typeof resolveNarrativeContractFeatures>[0]).moments, true)
})

test('gateway routes persist saved stickers and WebM metadata, and Moments intents enforce cadence against SQLite', async () => {
  await withDatabase(async ctx => {
    const baseDir = await mkdtemp(join(tmpdir(), 'hdsi-phase2-'))
    const routes = new Map<string, (ctx: any) => Promise<void>>()
    let connect!: (socket: MockSocket) => void
    Object.assign(ctx, { baseDir, server: {
      get(path: string, handler: (ctx: any) => Promise<void>) { routes.set(path, handler) },
      post(path: string, handler: (ctx: any) => Promise<void>) { routes.set(path, handler) },
      ws(_path: string, handler: typeof connect) { connect = handler; return { close() {} } },
    } })
    const service = {
      ctx, config: { storyDefaults: { characterName: 'Character', characterAvatar: '/avatar.png' },
        moments: { dailyPostCap: 2, dailyInteractCap: 2, minIntervalMinutes: 30 } },
      stickerConfig: { enabled: true, directory: 'stickers', maxFileSizeMB: 1 },
      stickerById: new Map(), refreshStickerCatalog() { return refreshStickerCatalog(this) },
      dbGet: (...args: Parameters<Context['database']['get']>) => ctx.database.get(...args),
      dbSet: async () => {}, report: (_level: string, _story: unknown, _phase: string, _message: string, error: unknown) => { throw error },
      executeMomentsIntentUnlocked: (InterludeService.prototype as any).executeMomentsIntentUnlocked,
    }
    const gateway = new HdsiNativeGateway(ctx, service as unknown as InterludeService, gatewayConfig)
    try {
      await gateway.start()
      async function request(path: string, headers: Record<string, string> = {}, bytes = Buffer.alloc(0), params = {}) {
        const response: any = { params, req: Readable.from([bytes]), get: (key: string) => headers[key] ?? '', set() {} }
        await routes.get('/native/' + path)!(response)
        return response
      }
      const token = { 'x-hdsi-token': gatewayConfig.authToken }
      const audio = Buffer.from('test webm bytes')
      const recording = JSON.parse((await request('upload', {
        ...token, 'content-type': 'audio/webm;codecs=opus', 'x-duration-ms': '900000',
      }, audio)).body).attachment
      assert.equal(recording.durationMs, 600_000)
      assert.equal(recording.mime, 'audio/webm')
      assert.match(recording.url, /\.webm$/)
      assert.deepEqual((await gateway.resolveMediaBytes(recording.id))?.bytes, audio)
      const restarted = new HdsiNativeGateway(ctx, service as unknown as InterludeService, gatewayConfig)
      assert.equal((await restarted.resolveMediaBytes(recording.id))?.mime, 'audio/webm')
      assert.equal((await request('stickers')).status, 401)
      assert.deepEqual((await request('stickers', token)).body, { type: 'stickers-catalog', enabled: true, stickers: [] })

      const socket = new MockSocket()
      connect(socket)
      await socket.receive({ type: 'auth', token: gatewayConfig.authToken, version: 1, userId: 'owner' })
      assert.equal(socket.sent.at(-1)?.type, 'auth-ok')
      const png = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+jfZsAAAAASUVORK5CYII=', 'base64')
      const image = JSON.parse((await request('upload', { ...token, 'x-mime-type': 'image/png', 'x-duration-ms': '50' }, png)).body).attachment
      assert.equal(image.durationMs, undefined)
      await Promise.all([
        socket.receive({ type: 'save-sticker', attachmentId: image.id, name: 'First' }),
        socket.receive({ type: 'save-sticker', url: image.url }),
      ])
      await socket.receive({ type: 'list-stickers' })
      const catalog = socket.sent.at(-1)
      assert.equal(catalog?.type, 'stickers-catalog')
      assert.equal(catalog.stickers.length, 1)
      const [sticker] = catalog.stickers
      assert.equal(sticker.name, 'First')
      assert.match(sticker.url, /^\/native\/sticker\//)
      assert.equal((await readdir(join(baseDir, 'stickers', 'client-saved'))).length, 1)
      assert.equal((await ctx.database.get('interlude_sticker', {})).length, 1)
      assert.deepEqual((await request('sticker/:assetId', {}, undefined, { assetId: sticker.assetId })).body, png)
      service.stickerById.clear()
      await service.refreshStickerCatalog()
      assert.deepEqual((await request('stickers', token)).body, catalog)
      assert.deepEqual((await gateway.resolveMediaBytes(`sticker:${sticker.assetId}`))?.bytes, png)
      let inbound = ''
      gateway.bot.dispatch = session => { inbound = session.content }
      await socket.receive({ type: 'send-message', clientMsgId: 'sticker-message', content: 'help',
        attachments: [{ id: sticker.assetId, kind: 'sticker', url: sticker.url, mime: sticker.mime }] })
      assert.ok(socket.sent.some(frame => frame.type === 'message-ack' && frame.message.attachments?.[0]?.kind === 'sticker'))
      assert.match(inbound, /<img src="hdsi-media:sticker:.*" sub-type="1"\/>/)
      await socket.receive({ type: 'save-sticker', attachmentId: recording.id })
      assert.equal(socket.sent.at(-1)?.type, 'error')
      await socket.receive({ type: 'save-sticker', url: 'http://127.0.0.1/secret.png' })
      assert.equal(socket.sent.at(-1)?.type, 'error')

      const host = Object.assign(service, { nativeGateway: gateway }) as unknown as InterludeService
      await ctx.database.create('interlude_moment_post', moment())
      const execute = (payload: object, at = now) => InterludeService.prototype.executeMomentsIntent.call(
        host, { id: 'story' } as any, { id: 1, payload } as any, at,
      )
      await execute({ action: 'post', content: 'first' })
      await execute({ action: 'post', content: 'too soon' })
      await execute({ action: 'post', content: 'second' }, new Date(now.getTime() + 1_800_000))
      await execute({ action: 'post', content: 'daily cap' }, new Date(now.getTime() + 3_600_000))
      assert.deepEqual((await ctx.database.get('interlude_moment_post', { authorRole: 'character' })).map(row => row.content), ['first', 'second'])

      await execute({ action: 'like', postId: 'post' })
      await execute({ action: 'like', postId: 'post' })
      await execute({ action: 'comment', postId: 'post', content: 'Nice' })
      await execute({ action: 'comment', postId: 'post', content: 'Duplicate' })
      await ctx.database.create('interlude_moment_post', moment({ postId: 'another' }))
      await execute({ action: 'like', postId: 'another' })
      const updated = socket.sent.filter(frame => frame.type === 'moment-updated')
      assert.equal(updated.length, 2)
      assert.equal(updated.at(-1)?.post.likes[0]?.userName, 'Character')
      assert.equal(updated.at(-1)?.post.likes[0]?.avatarUrl, '/avatar.png')
      assert.equal(updated.at(-1)?.post.comments[0]?.authorName, 'Character')
      assert.equal(updated.at(-1)?.post.comments[0]?.authorAvatar, '/avatar.png')
      assert.deepEqual((await ctx.database.get('interlude_moment_post', { postId: 'another' }))[0].likes, [])
    } finally {
      gateway.dispose()
      await rm(baseDir, { recursive: true, force: true })
    }
  })
})
