import assert from 'node:assert/strict'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { Context } from 'koishi'
import { Config } from '../src/index'
import { HdsiNativeGateway } from '../src/gateway/native-gateway'
import type { InterludeService } from '../src/service'

test('NativeGateway schema defaults are enabled and ready out of the box', () => {
  const resolved: any = (Config as any)({})
  assert.equal(resolved.nativeGateway.enabled, true)
  assert.equal(resolved.nativeGateway.path, '/hdsi-gateway')
  assert.equal(resolved.nativeGateway.selfId, 'hdsi-main')
  assert.equal(resolved.nativeGateway.allowAnonymous, true)
  assert.equal(resolved.onebot, undefined, 'OneBot config section is completely removed')
  assert.equal(resolved.qzone, undefined, 'Qzone config section is completely removed')
})

test('HdsiNativeGateway registers HTTP & WS routes and delivers bot messages', async (t) => {
  const getRoutes = new Map<string, any>()
  const postRoutes = new Map<string, any>()
  const wsRoutes = new Map<string, any>()

  const ctx = new Context()
  const baseDir = await mkdtemp(join(tmpdir(), 'hdsi-unit-gateway-'))
  t.after(() => rm(baseDir, { recursive: true, force: true }))
  ;(ctx as any).baseDir = baseDir
  ;(ctx as any).server = {
    get(p: string, h: any) { getRoutes.set(p, h) },
    post(p: string, h: any) { postRoutes.set(p, h) },
    ws(p: string, cb: any) { wsRoutes.set(p, cb); return { close() {} } },
  }

  const fakeSvc = {
    config: { storyDefaults: { characterName: '测试主角' } },
    operationLogger: { info() {}, warn() {}, error() {} },
    turnEngine: { narrating: new Set() },
  } as unknown as InterludeService

  const gateway = new HdsiNativeGateway(ctx, fakeSvc, {
    enabled: true,
    path: '/hdsi-gateway',
    selfId: 'hdsi-main',
    allowAnonymous: true,
  })

  await gateway.start()
  assert.ok(getRoutes.has('/hdsi-gateway/status'))
  assert.ok(postRoutes.has('/hdsi-gateway/upload'))
  assert.ok(getRoutes.has('/hdsi-gateway/media/:id'))
  assert.ok(wsRoutes.has('/hdsi-gateway/ws'))

  const msgId = await gateway.bot.sendPrivateMessage('owner', '你好，世界！')
  assert.equal(msgId.length, 1)
  const stored = gateway.getMessageById(msgId[0])
  assert.ok(stored)
  assert.equal(stored.content, '你好，世界！')
  assert.equal(stored.senderName, '测试主角')

  gateway.dispose()
})
