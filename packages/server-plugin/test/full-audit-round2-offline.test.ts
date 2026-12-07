import assert from 'node:assert/strict'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test, { type TestContext } from 'node:test'
import { Context } from 'koishi'
import type { NativeClientFrame, NativeServerFrame } from '@hdsi/protocol'
import { HdsiNativeGateway } from '../src/gateway/native-gateway'
import type { InterludeService } from '../src/service'

class HistorySocket {
  readyState = 1
  readonly frames: NativeServerFrame[] = []
  private readonly handlers = new Map<string, (raw?: string) => unknown>()

  on(event: string, handler: (raw?: string) => unknown) {
    this.handlers.set(event, handler)
  }

  send(raw: string) {
    this.frames.push(JSON.parse(raw))
  }

  async receive(frame: NativeClientFrame) {
    await this.handlers.get('message')!(JSON.stringify(frame))
  }

  close() {
    this.readyState = 3
    this.handlers.get('close')?.()
  }
}

async function nativeHistory(t: TestContext) {
  const baseDir = await mkdtemp(join(tmpdir(), 'hdsi-history-'))
  const ctx = new Context()
  let accept: (socket: HistorySocket) => void
  Object.assign(ctx, {
    baseDir,
    server: {
      get() {},
      post() {},
      ws(_path: string, handler: (socket: HistorySocket) => void) {
        accept = handler
        return { close() {} }
      },
    },
  })
  const service = { config: { storyDefaults: { characterName: 'Example character' } } } as InterludeService
  const gateway = new HdsiNativeGateway(ctx, service, {
    enabled: true, path: '/hdsi-gateway', selfId: 'bot-1', authToken: 'test-token', allowAnonymous: true,
  })
  t.after(async () => {
    gateway.dispose()
    await rm(baseDir, { recursive: true, force: true })
  })
  await gateway.start()
  return {
    gateway,
    async connect(userId: string) {
      const socket = new HistorySocket()
      accept(socket)
      await socket.receive({ type: 'auth', version: 1, token: 'test-token', userId })
      assert.equal(socket.frames.at(-1)?.type, 'auth-ok')
      return socket
    },
  }
}

test('native reconnect sync resumes after the last received message in sequence order', async t => {
  const { gateway, connect } = await nativeHistory(t)
  const firstConnection = await connect('user-1001')
  const [firstId] = await gateway.bot.sendPrivateMessage('user-1001', 'first')
  const first = gateway.getMessageById(firstId)!
  assert.ok(firstConnection.frames.some(frame => frame.type === 'message-created' && frame.message.messageId === firstId))
  firstConnection.close()

  await gateway.bot.sendPrivateMessage('user-1001', 'while offline')
  await gateway.bot.sendPrivateMessage('user-1002', 'other conversation')
  await gateway.bot.sendPrivateMessage('user-1001', 'still offline')

  const reconnect = await connect('user-1001')
  await reconnect.receive({ type: 'sync-history', afterSeq: first.seq })
  const batch = reconnect.frames.at(-1)
  assert.ok(batch?.type === 'history-batch')
  assert.equal(batch.conversationId, 'private:user-1001')
  assert.deepEqual(batch.messages.map(message => message.content), ['while offline', 'still offline'])
  assert.ok(batch.messages[0].seq > first.seq && batch.messages[1].seq > batch.messages[0].seq)
})

test('native history pages backwards within the authenticated conversation', async t => {
  const { gateway, connect } = await nativeHistory(t)
  await gateway.bot.sendPrivateMessage('user-1001', 'first')
  await gateway.bot.sendPrivateMessage('user-1002', 'other conversation')
  const [middleId] = await gateway.bot.sendPrivateMessage('user-1001', 'middle')
  await gateway.bot.sendPrivateMessage('user-1001', 'last')

  const socket = await connect('user-1001')
  await socket.receive({ type: 'sync-history', limit: 2 })
  const latest = socket.frames.at(-1)
  assert.ok(latest?.type === 'history-batch')
  assert.deepEqual(latest.messages.map(message => message.content), ['middle', 'last'])
  assert.equal(latest.hasMore, true)

  await socket.receive({ type: 'sync-history', beforeSeq: gateway.getMessageById(middleId)!.seq, limit: 2 })
  const older = socket.frames.at(-1)
  assert.ok(older?.type === 'history-batch')
  assert.deepEqual(older.messages.map(message => message.content), ['first'])
})
