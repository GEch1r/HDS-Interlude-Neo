import assert from 'node:assert/strict'
import test from 'node:test'
import { Context } from 'koishi'
import Http from '@koishijs/plugin-http'
import { SQLiteDriver } from '@minatojs/driver-sqlite'
import * as InterludePlugin from '../src/index'

test('first startup registers the service, management commands, and native Moments table', async () => {
  const app = new Context()
  app.plugin(Http)
  app.plugin(SQLiteDriver, { path: ':memory:' })
  const config = InterludePlugin.Config({
    runtime: { autoAdvanceEnabled: false },
    memory: { enabled: false },
    schedulePreplan: { enabled: false },
    weather: { enabled: false },
    stickers: { enabled: false },
    presetSync: { enabled: false },
    nativeGateway: { enabled: false },
  })
  app.plugin(InterludePlugin, config)
  try {
    await app.start()
    assert.ok(app.interlude, 'service registered after startup')
    assert.deepEqual(await app.database.get('interlude_moment_post', {}), [])
    assert.ok(app.$commander.get('interlude.status'), '重载后的命令仍已登记')
    assert.deepEqual(await app.database.get('interlude_story', {}), [])
    assert.equal((await app.interlude.consoleOverview()).version, InterludePlugin.version)
  } finally {
    await app.stop()
  }
})
