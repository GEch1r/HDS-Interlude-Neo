import { lookup } from 'node:dns/promises'
import { get as httpGet } from 'node:http'
import { get as httpsGet } from 'node:https'
import { BlockList, isIPv4 } from 'node:net'

const nonPublic = new BlockList()
const blockedSubnets = [
  ['0.0.0.0', 8], ['10.0.0.0', 8], ['100.64.0.0', 10], ['127.0.0.0', 8],
  ['169.254.0.0', 16], ['172.16.0.0', 12], ['192.0.0.0', 24], ['192.0.2.0', 24],
  ['192.168.0.0', 16], ['198.18.0.0', 15], ['198.51.100.0', 24], ['203.0.113.0', 24],
  ['224.0.0.0', 3],
] as const
for (const [address, prefix] of blockedSubnets) nonPublic.addSubnet(address, prefix)

export async function fetchStickerSource(source: string, maxBytes: number): Promise<Buffer | undefined> {
  if (!/^https?:\/\//i.test(source)) return
  const url = new URL(source)
  if (url.username || url.password || url.port) return
  const signal = AbortSignal.timeout(8_000)
  const addresses = await lookup(url.hostname, { family: 4, all: true })
  if (!addresses.length || addresses.some(({ address }) => !isIPv4(address) || nonPublic.check(address))) return
  const [{ address }] = addresses
  const get = url.protocol === 'https:' ? httpsGet : httpGet
  return new Promise((resolve, reject) => {
    // Pin the checked DNS result for this socket and keep TLS bound to the URL host.
    const request = get(url, {
      signal, family: 4, agent: false,
      lookup: (_host, _options, callback) => callback(null, address, 4),
    }, async response => {
      if (response.statusCode !== 200 || Number(response.headers['content-length']) > maxBytes) {
        response.destroy()
        resolve(undefined)
        return
      }
      try {
        const chunks: Buffer[] = []
        let length = 0
        for await (const chunk of response) {
          length += chunk.length
          if (length > maxBytes) {
            resolve(undefined)
            return
          }
          chunks.push(chunk)
        }
        resolve(Buffer.concat(chunks, length))
      } catch (error) {
        reject(error)
      }
    })
    request.on('error', reject)
  })
}
