export interface NativePairingPayload {
  v: 1
  serverUrl: string
  gatewayPath: string
  userId: string
  userName?: string
  token?: string
}

export function encodeNativePairingCode(payload: NativePairingPayload): string {
  const bytes = new TextEncoder().encode(JSON.stringify(payload))
  const base64 = btoa(Array.from(bytes, byte => String.fromCharCode(byte)).join(''))
  return 'hdsi://pair?d=' + base64.replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '')
}

export function decodeNativePairingCode(input: string): NativePairingPayload | null {
  try {
    let raw = input.trim()
    if (/^hdsi:\/\//i.test(raw)) {
      const url = new URL(raw)
      if (url.host !== 'pair' || (url.pathname && url.pathname !== '/') || url.username || url.password) return null
      raw = url.searchParams.get('d') || ''
    }
    if (!raw.startsWith('{')) {
      if (!/^[A-Za-z0-9_-]+={0,2}$/.test(raw)) return null
      const binary = atob(raw.replace(/-/g, '+').replace(/_/g, '/'))
      raw = new TextDecoder('utf-8', { fatal: true }).decode(Uint8Array.from(binary, char => char.charCodeAt(0)))
    }
    const value = JSON.parse(raw) as Partial<NativePairingPayload> | null
    if (value?.v !== 1 || typeof value.serverUrl !== 'string'
      || typeof value.gatewayPath !== 'string' || typeof value.userId !== 'string'
      || (value.userName !== undefined && typeof value.userName !== 'string')
      || (value.token !== undefined && typeof value.token !== 'string')) return null

    const serverUrl = value.serverUrl.trim().replace(/\/+$/, '')
    if (!/^https?:\/\//i.test(serverUrl)) return null
    const server = new URL(serverUrl)
    if (!server.hostname || server.username || server.password || /[?#\\]/.test(serverUrl)) return null
    const path = value.gatewayPath.trim()
    const gatewayPath = '/' + path.replace(/^\/+|\/+$/g, '')
    const userId = value.userId.trim()
    if (!path || /[\s?#\\]/.test(path) || !userId) return null
    return {
      v: 1,
      serverUrl,
      gatewayPath,
      userId,
      ...(value.userName !== undefined ? { userName: value.userName } : {}),
      ...(value.token !== undefined ? { token: value.token } : {}),
    }
  } catch {
    return null
  }
}