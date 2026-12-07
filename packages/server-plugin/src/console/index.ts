/**
 * HDSI Console 服务端：DataService 快照（P1 只读）+ 配置读写 RPC（P2）
 * + 客户端 bundle 入口。Console 未安装时完全不影响后端（可选依赖注入）。
 */
import { Context } from 'koishi'
import { dirname, resolve } from 'node:path'
import { existsSync } from 'node:fs'
import type { Schema } from 'koishi'
import { DataService } from '@koishijs/console'
import type { InterludeService } from '../service'
import type { AttentionTier, FixedAttentionEvent } from '../script/event-attention'
import { installConfigRpc } from './rpc'
import { installConfigCenterRpc } from './config-center'
import { installActionsRpc } from './actions'
import { installTimelineRpc } from './timeline'
import { installGatewayPairingRpc } from './pairing'

/** 快照形状（客户端与服务端共享的唯一契约）。 */
export interface HdsiOverview {
  version: string
  story: {
    found: boolean
    characterName: string
    participantCount: number
    entryCount: number
    status: string
    cursorLocal: string
    rhythm: string
    /** Read-only estimate at overview time; not a record of a narrative request. */
    eventAttention?: {
      status: 'current' | 'missing' | 'stale' | 'legacy'
      assessedAtLocal?: string
      tiers: Record<FixedAttentionEvent, AttentionTier>
    }
    location?: string
    activity?: string
    focus?: string
    timezone?: string
    nextAdvanceLocal?: string
    lastAdvanceLocal?: string
    followUpCount?: number
  }
  models: Array<{ task: string, provider: string, model: string, available: boolean, reason?: string }>
  switches: Array<{ key: string, label: string, value: string, ok: boolean | null }>
  research: {
    enabled: boolean
    backend: string
    deskEntries: number
    counters: { offered: number, reused: number, evicted: number }
    cache: { size: number, hits: number, misses: number }
    jev: { enabled: boolean, keyConfigured: boolean, calls: number, triggered: number }
  }
  density: {
    counts: { count5: number, count15: number, count30: number }
    tier: string
    effectiveLimit: number
    budgets?: { private: { count: number, minutes: number, mode: string }, group: { count: number, minutes: number, mode: string } }
    mode: string
    anchor: number
    globalMode: string
    scopes: { private: import('../context-density').ScopeContextEntryConfig, group: import('../context-density').ScopeContextEntryConfig }
  }
  health: { successes: number, retries: number, failures: number, avgLatencyMs: number }
}

declare module '@koishijs/console' {
  interface Events {
    'hdsi-overview/get'(): Promise<HdsiOverview>
    'hdsi/actions/list'(payload: { cursor?: string, limit?: number }): Promise<import('./actions').CommunicationActionsListResult>
    'hdsi/actions/get'(payload: { id: string }): Promise<import('./actions').CommunicationActionDetail | undefined>
    'hdsi/actions/cancel'(payload: { id: string }): Promise<import('./actions').CommunicationActionResult>
    'hdsi/actions/verify'(payload: { id: string, outcome: 'delivered' | 'not-sent' }): Promise<import('./actions').CommunicationActionResult>
  }

  namespace Console {
    interface Services {
      'hdsi-overview': OverviewProvider
    }
  }
}

export class OverviewProvider extends DataService<HdsiOverview> {
  static inject = ['interlude']

  constructor(ctx: Context, private readonly host: InterludeService) {
    super(ctx, 'hdsi-overview', { authority: 1 })
  }

  async get(): Promise<HdsiOverview> {
    return this.host.consoleOverview()
  }
}

/** 安装入口：数据服务 + 配置 RPC + 配置中心 RPC + 客户端 bundle。
 * configSchema 是 index.ts 导出的 Config Schema 实例——配置中心用它做
 * 序列化渲染与保存前预校验；经参数传入以避免 service/console 与 index
 * 之间的运行时循环引用。
 * bundle 产物在 client-dist/（vite 构建产出，随包发布）；从打包后的
 * lib/ 解析必须用 ../client-dist/——指向 ../client/ 是 CEV 侧遗留的
 * 路径缺陷（client/ 只有源码，安装环境必抛 MODULE_NOT_FOUND）。 */
export function installHdsiConsole(ctx: Context, host: InterludeService, configSchema: Schema): void {
  ctx.plugin(OverviewProvider, host)
  // DataService 推送与显式读取共用同一快照源；读取 RPC 沿用相同权限。
  ctx.console.addListener('hdsi-overview/get', () => host.consoleOverview(), { authority: 1 })
  installConfigRpc(ctx, host, configSchema)
  installConfigCenterRpc(ctx, host, configSchema)
  installActionsRpc(ctx, host)
  installTimelineRpc(ctx, host)
  installGatewayPairingRpc(ctx, host)
  try {
    // Koishi Console static asset guard rejects paths outside console.root unless
    // the path contains 'node_modules'. In a pnpm workspace, require.resolve('../client-dist/index.js')
    // follows the junction to realpath packages/server-plugin/client-dist (no 'node_modules' segment),
    // causing HTTP 403 when loading /@plugin-xxx/index.js in browser!
    let dist: string | undefined
    const candidateDirs = [
      ctx.baseDir,
      (ctx.root as any)?.baseDir,
      (ctx.root?.config as any)?.baseDir,
      process.cwd(),
    ].filter((d): d is string => typeof d === 'string' && d.length > 0)

    for (const dir of candidateDirs) {
      const nmDist = resolve(dir, 'node_modules', 'koishi-plugin-hds-interlude', 'client-dist')
      if (existsSync(resolve(nmDist, 'index.js'))) {
        dist = nmDist
        break
      }
    }
    if (!dist) {
      try { dist = dirname(require.resolve('../client-dist/index.js')) } catch { /* not bundled */ }
    }
    if (!dist) {
      try { dist = dirname(require.resolve('../../client-dist/index.js')) } catch { /* not source either */ }
    }
    if (!dist) throw new Error('client-dist not found from either bundled or source path')
    ctx.console.addEntry(dist)
  } catch (error) {
    host.operationLogger.warn('HDSI Console 客户端资源未能加载（已注册的数据与 RPC 不受此步影响） 错误=%s', error)
  }
}
