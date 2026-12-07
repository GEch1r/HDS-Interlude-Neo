import { networkInterfaces } from 'node:os'
import { encodeNativePairingCode, renderQrSvg } from '@hdsi/protocol'
import type { Client } from '@koishijs/console'
import type { Context } from 'koishi'
import { normalizeGatewayPath, type NativeGatewayConfig } from '../gateway/native-gateway'
import { normalizeAccountId } from '../platform/identity'
import type { InterludeService } from '../service'

export interface GatewayPairingRequest {
  serverUrl?: string
  userId?: string
}

export interface GatewayPairingInfo {
  enabled: boolean
  host: string
  lanListening: boolean
  loopbackOnly: boolean
  candidates: { url: string; reachable: boolean }[]
  users: { userId: string; userName?: string }[]
  userId?: string
  serverUrl?: string
  pairingCode?: string
  qrSvg?: string
  error?: string
}

declare module '@koishijs/console' {
  interface Events {
    'hdsi/gateway/pairing-info'(request?: GatewayPairingRequest): GatewayPairingInfo
  }
}

interface ServerBinding {
  host?: string
  port?: number
  config?: { host?: string; port?: number }
  _http?: { address(): { address: string; port: number } | string | null }
}

export function gatewayPairingInfo(gateway: NativeGatewayConfig | undefined, server: ServerBinding | undefined,
  request: GatewayPairingRequest = {}, interfaces = networkInterfaces()): GatewayPairingInfo {
  const address = server?._http?.address()
  const binding = typeof address === 'object' ? address : undefined
  const host = binding?.address || server?.host || server?.config?.host || '127.0.0.1'
  const port = binding?.port || server?.port || server?.config?.port
  const ipv4 = [...new Set(Object.values(interfaces).flatMap(entries => entries ?? [])
    .filter(entry => entry.family === 'IPv4' && !entry.internal).map(entry => entry.address))].sort()
  const wildcard = host === '0.0.0.0' || host === '::'
  const loopbackOnly = host === 'localhost' || host === '::1' || host.startsWith('127.')
  const lanListening = Boolean(port && (wildcard || ipv4.includes(host)))
  const candidates = port ? [...ipv4, '127.0.0.1'].map(ip => ({
    url: `http://${ip}:${port}`,
    reachable: wildcard || host === ip || (host === 'localhost' && ip === '127.0.0.1'),
  })) : []
  const rules = (gateway?.users ?? []).filter(rule => rule.enabled !== false && normalizeAccountId(rule.userId))
  const users = [...new Map(rules.map(rule => {
    const userId = normalizeAccountId(rule.userId)
    return [userId, { userId, userName: rule.label?.trim() || undefined }] as const
  }).reverse()).values()].reverse()
  if (!users.length) users.push({ userId: 'owner', userName: undefined })
  const info: GatewayPairingInfo = {
    enabled: Boolean(gateway?.enabled), host, lanListening, loopbackOnly, candidates, users,
  }
  if (!gateway?.enabled) return info
  const userId = normalizeAccountId(request?.userId) || users[0].userId
  const user = users.find(item => item.userId === userId)
  if (!user && !gateway.allowAnonymous) return { ...info, error: '请选择已授权的用户' }
  const selected = request?.serverUrl || (candidates.find(item => item.reachable) ?? candidates[0])?.url
  if (!selected) return { ...info, userId }
  let serverUrl: string
  try {
    const url = new URL(selected)
    if (!candidates.some(item => item.url === url.origin) && url.protocol !== 'https:') throw new Error()
    if (url.username || url.password || url.search || url.hash) throw new Error()
    serverUrl = url.href.replace(/\/+$/, '')
  } catch {
    return { ...info, userId, error: '请选择检测到的地址，或输入有效的 HTTPS 地址' }
  }
  const rule = rules.find(item => normalizeAccountId(item.userId) === userId)
  const token = rule?.token?.trim() || gateway.authToken?.trim()
  const pairingCode = encodeNativePairingCode({
    v: 1, serverUrl, gatewayPath: normalizeGatewayPath(gateway.path), userId,
    ...(user?.userName ? { userName: user.userName } : {}),
    ...(token ? { token } : {}),
  })
  try {
    return { ...info, userId, serverUrl, pairingCode, qrSvg: renderQrSvg(pairingCode) }
  } catch (error) {
    if (!(error instanceof RangeError)) throw error
    return { ...info, userId, serverUrl, pairingCode, error: '配对内容超过二维码容量，请复制配对码' }
  }
}

export function installGatewayPairingRpc(ctx: Context, host: InterludeService) {
  ctx.console.addListener('hdsi/gateway/pairing-info', function (this: Client, request) {
    const auth = (this as Client & { auth?: { authority?: number } })?.auth
    if (!(Number(auth?.authority) >= 3)) throw new Error('需要 Koishi 管理员权限')
    return gatewayPairingInfo(host.config.nativeGateway, (ctx as Context & { server?: ServerBinding }).server, request)
  }, { authority: 3 })
}
