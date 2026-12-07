/** 媒体加载（HDSI 原生去 QQ 化版）：
 * 原生音频、原生图片（本地网关存储回源 / DataURI / 受控 HTTP 获取 / 降采样 / 动图帧）、
 * 视觉侧端描述与事件文本投影（describeUserEvent）。
 */
import { type Session } from 'koishi'
import {
  extractSessionAudioSources,
  extractSessionFileFacts,
  extractSessionImageSources,
  guessAudioFormat,
  guessImageMime,
  isAnimatedImageMime,
  withTimeout,
} from './session-platform'
import { isContextDisposedError } from './narrator'
import { describeQuotedMessage } from './chat-artifacts'
import { shouldDownscaleImage, clip } from './narrative-normalizers'
import { describeHttpError } from './http-proxy'
import type { InterludeStory, NarrativeImage, NarrativeAudio } from './types'

export function isTrustedImageHost(hostname: string) {
  const host = hostname.toLowerCase().replace(/\.$/, '')
  return host === 'localhost' || host === '127.0.0.1'
}

export function describeImageSource(source: string) {
  const value = String(source ?? '').trim()
  if (value.startsWith('hdsi-media:')) return 'hdsi-media'
  if (/^data:image\//i.test(value)) return 'inline-data'
  try {
    const url = new URL(value)
    if (url.protocol === 'http:' || url.protocol === 'https:') return `${url.protocol.slice(0, -1)}:${url.hostname}`
  } catch {}
  return 'invalid'
}

export function isExpiredImageUrlError(error: unknown) {
  if (!(error instanceof Error)) return false
  const response = (error as { response?: unknown }).response
  const status = response && typeof response === 'object' && typeof (response as { status?: unknown }).status === 'number'
    ? (response as { status: number }).status
    : undefined
  return status === 404 || status === 410
}

export function describeUserEvent(svc: any, story: InterludeStory, session: Session) {
  const visual = svc.describeVisionEvent(session)
  const sources = visual.sources
  const audioSources = extractSessionAudioSources(session)
  const files = extractSessionFileFacts(session)
  const audioFiles = files.filter(file => file.audio)
  const plainFiles = files.filter(file => !file.audio)
  let content = visual.content
  if (!content) {
    content = visual.sources.length ? '[用户发送了图片；图片内容以本轮视觉输入为准，未提供视觉内容时保持未知。]'
      : audioSources.length ? audioFiles.length
        ? `[用户发送了音频文件：${audioFiles.map(file => file.name || '音频文件').join('、')}；音频内容以本轮原生音频输入为准，未提供音频内容时保持未知。]`
        : '[用户发送了一条语音；语音内容以本轮原生音频输入为准，未提供音频内容时保持未知。]'
        : plainFiles.length ? `[用户发送了文件：${plainFiles.map(file => file.name || '未命名文件').join('、')}；文件内容未知。]`
          : ''
  } else if (plainFiles.length) {
    content = `${content}\n[用户同时发送了文件：${plainFiles.map(file => file.name || '未命名文件').join('、')}；文件内容未知。]`
  }
  return {
    content,
    sources,
    audioSources,
    quote: describeQuotedMessage(session, story.setting.character.name),
  }
}

export async function loadNativeAudio(svc: any, story: InterludeStory, sources: string[], session?: Session, maxCount?: number) {
  if (maxCount === undefined) maxCount = svc.audioConfig.maxPerMessage
  const config = svc.audioConfig
  if (!config.enabled || !sources.length) return []
  const audio: NarrativeAudio[] = []
  for (const [index, source] of sources.slice(0, Math.min(config.maxPerMessage, Math.max(0, maxCount))).entries()) {
    try {
      const item = await svc.fetchNativeAudio(source, session)
      if (item) audio.push({ id: `turn-audio-${index + 1}`, ...item })
    } catch (error) {
      svc.report('warn', story, 'user-message', '语音读取失败，已保留语音事实 错误=%s', error)
    }
  }
  return audio
}

export async function fetchNativeAudio(svc: any, source: string, _session?: Session) {
  const config = svc.audioConfig
  const value = String(source ?? '').trim()
  if (value.startsWith('hdsi-media:')) {
    const mediaId = value.slice('hdsi-media:'.length)
    const resolved = await svc.nativeGateway?.resolveMediaBytes(mediaId)
    if (!resolved || !resolved.bytes.length) return undefined
    if (resolved.bytes.length > config.maxFileSizeMB * 1024 * 1024) return undefined
    const format = resolved.mime === 'audio/webm' ? 'webm' : guessAudioFormat(resolved.bytes, resolved.name) || config.outFormat || 'mp3'
    return { format, base64: resolved.bytes.toString('base64') }
  }
  if (value.startsWith('file-url:')) {
    const payload = value.slice('file-url:'.length)
    const split = payload.lastIndexOf('#')
    const url = (split > 0 ? payload.slice(0, split) : payload).trim()
    const fragment = split > 0 ? payload.slice(split + 1) : ''
    const name = fragment ? decodeURIComponent(fragment.replace(/:\d+$/, '')) : ''
    const declaredSize = Number(/:(\d+)$/.exec(fragment)?.[1] ?? 0)
    if (!/^https?:\/\//i.test(url)) return undefined
    try {
      if (!isTrustedImageHost(new URL(url).hostname)) return undefined
    } catch { return undefined }
    if (declaredSize > config.maxFileSizeMB * 1024 * 1024) return undefined
    const bytes = Buffer.from(await withTimeout(
      Promise.resolve(svc.ctx.http.get(url, { responseType: 'arraybuffer' })), 30_000,
    ))
    if (!bytes.length || bytes.length > config.maxFileSizeMB * 1024 * 1024) return undefined
    const format = guessAudioFormat(bytes, name)
    if (!format) return undefined
    return { format, base64: bytes.toString('base64') }
  }
  if (/^data:audio\//i.test(value)) {
    const match = /^data:audio\/([a-z0-9]+);base64,([a-z0-9+/=\s]+)$/i.exec(value)
    const inlineFormat = (match?.[1] || '').toLowerCase()
    if (!match || !['mp3', 'wav', 'ogg', 'm4a', 'flac', 'amr'].includes(inlineFormat)) return undefined
    const base64 = match[2].replace(/\s+/g, '')
    if (!base64 || Buffer.byteLength(base64, 'base64') > config.maxFileSizeMB * 1024 * 1024) return undefined
    return { format: inlineFormat, base64 }
  }
  return undefined
}

export function describeVisionEvent(svc: any, session: Session) {
  void svc
  const raw = String(session.content ?? '')
  const sources = extractSessionImageSources(session)
  const text = raw
    .replace(/<\/?(?:img|image|audio|record|file|quote)\b[^>]*>/gi, '')
    .trim()
  return { content: text, sources }
}

export async function loadNativeImages(svc: any, story: InterludeStory, sources: string[], session?: Session) {
  if (!svc.config?.model?.vision?.enabled || !sources.length) return []
  const images: NarrativeImage[] = []
  for (const [index, source] of sources.slice(0, 3).entries()) {
    const deadReason = svc.deadImageSourceReason(source)
    if (deadReason !== undefined) {
      svc.reportOperation('diagnostic', 'debug', story, 'user-message', '当前图片跳过：来源已判死(原因=%s) 序号=%d 来源=%s', deadReason, index + 1, describeImageSource(source))
      continue
    }
    try {
      const image = await svc.fetchNativeImage(source, (session as any)?.bot)
      if (image) images.push({ id: `turn-image-${index + 1}`, ...image })
      else svc.report('warn', story, 'user-message', '当前图片回源失败 阶段=current-image-fetch 序号=%d 来源=%s 原因=%s', index + 1, describeImageSource(source), svc.deadImageSourceReason(source) ?? 'empty-or-unsupported')
    } catch (error) {
      if (isContextDisposedError(error)) break
      svc.report('warn', story, 'user-message', '当前图片回源失败 阶段=current-image-fetch 序号=%d 来源=%s 错误=%s', index + 1, describeImageSource(source), describeHttpError(error))
    }
  }
  return images
}

export async function describeCurrentImages(svc: any, story: InterludeStory, images: NarrativeImage[], userMessage: string | undefined) {
  if (!images.length) return undefined
  if (!svc.visionDescriber.available()) {
    svc.reportOperation('diagnostic', 'warn', story, 'user-message', '侧端识图跳过：没有配置 useForVision 的视觉模型')
    return undefined
  }
  try {
    const observations = await svc.visionDescriber.describeImages(images, userMessage, svc.config.model.vision?.detail ?? 'auto')
    if (observations?.length) {
      svc.reportOperation('diagnostic', 'debug', story, 'user-message', '侧端识图完成 图片=%d 观察=%d', images.length, observations.length)
    } else {
      svc.reportOperation('diagnostic', 'warn', story, 'user-message', '侧端视觉未返回内容 阶段=sidecar-vision 图片=%d，已继续处理文字消息', images.length)
    }
    return observations
  } catch (error) {
    if (isContextDisposedError(error)) {
      svc.reportOperation('diagnostic', 'debug', story, 'user-message', '插件重载中，侧端识图放弃 图片=%d', images.length)
      return undefined
    }
    svc.reportOperation('diagnostic', 'warn', story, 'user-message', '侧端视觉请求失败 阶段=sidecar-vision 图片=%d 错误=%s，已继续处理文字消息', images.length, describeHttpError(error))
    return undefined
  }
}

export function isExpiredImageSource(svc: any, source: string) {
  return svc.deadImageSources.has(String(source ?? '').trim())
}

export function deadImageSourceReason(svc: any, source: string) {
  return svc.deadImageSources.get(String(source ?? '').trim())
}

export function rememberDeadImageSource(svc: any, source: string, reason: string) {
  const key = String(source ?? '').trim()
  if (!key) return
  if (svc.deadImageSources.size >= 1000) {
    const oldest = svc.deadImageSources.keys().next().value
    if (oldest !== undefined) svc.deadImageSources.delete(oldest)
  }
  svc.deadImageSources.set(key, reason)
}

export async function fetchNativeImage(svc: any, source: string, bot?: any, adapterProvided = false) {
  const key = String(source ?? '').trim()
  if (svc.isExpiredImageSource(key)) return undefined
  try {
    return await svc.fetchNativeImageUncached(key, bot, adapterProvided)
  } catch (error) {
    if (isExpiredImageUrlError(error)) {
      svc.rememberDeadImageSource(key, 'url-expired')
      return undefined
    }
    throw error
  }
}

export async function fetchImageThroughRedirects(svc: any, url: URL, adapterProvided: boolean) {
  let target = url
  for (let hop = 0; hop < 3; hop++) {
    const response = await svc.ctx.http('GET', target.href, { responseType: 'arraybuffer', timeout: 10_000, redirect: 'manual' })
    const status = Number((response as { status?: unknown }).status ?? 200)
    if (status >= 300 && status < 400) {
      const location = response.headers?.get('location')
      if (!location) throw new Error(`image redirect without Location (HTTP ${status})`)
      let next: URL
      try { next = new URL(location, target) } catch { throw new Error(`image redirect Location invalid: ${clip(location, 120)}`) }
      if (next.protocol !== 'http:' && next.protocol !== 'https:') throw new Error(`image redirect to unsupported protocol ${next.protocol}`)
      if (!adapterProvided && !isTrustedImageHost(next.hostname)) {
        svc.rememberDeadImageSource(target.href, 'untrusted-redirect')
        throw new Error(`image redirect to untrusted host ${next.hostname}`)
      }
      target = next
      continue
    }
    return response as { data: ArrayBuffer, headers: { get(name: string): string | null } }
  }
  throw new Error('image redirect chain too long (>3 hops)')
}

export async function fetchNativeImageUncached(svc: any, source: string, _bot?: any, adapterProvided = false) {
  const value = String(source ?? '').trim()
  if (value.startsWith('hdsi-media:')) {
    const mediaId = value.slice('hdsi-media:'.length)
    const resolved = await svc.nativeGateway?.resolveMediaBytes(mediaId)
    if (!resolved || !resolved.bytes.length) return undefined
    if (resolved.bytes.length > 4 * 1024 * 1024) {
      svc.rememberDeadImageSource(value, 'oversized-media')
      return undefined
    }
    const mimeType = guessImageMime(resolved.bytes, resolved.mime)
    if (!mimeType.startsWith('image/')) return undefined
    return svc.imageBytesToNative(resolved.bytes, mimeType)
  }
  if (/^data:image\//i.test(value)) {
    const match = /^data:(image\/[a-z0-9.+-]+);base64,([a-z0-9+/=\s]+)$/i.exec(value)
    if (!match) { svc.rememberDeadImageSource(value, 'malformed-data-uri'); return undefined }
    const bytes = Buffer.from(match[2].replace(/\s+/g, ''), 'base64')
    if (bytes.length > 4 * 1024 * 1024) { svc.rememberDeadImageSource(value, 'oversized-data-uri'); return undefined }
    if (!bytes.length) return undefined
    const mimeType = match[1].toLowerCase()
    return svc.imageBytesToNative(bytes, mimeType)
  }
  let url: URL
  try { url = new URL(value) } catch { svc.rememberDeadImageSource(value, 'invalid-source'); return undefined }
  if (url.protocol !== 'http:' && url.protocol !== 'https:') { svc.rememberDeadImageSource(value, 'invalid-source'); return undefined }
  if (!adapterProvided && !isTrustedImageHost(url.hostname)) { svc.rememberDeadImageSource(value, 'untrusted-host'); return undefined }
  const response = await svc.fetchImageThroughRedirects(url, adapterProvided)
  const bytes = Buffer.from(response.data)
  if (bytes.length > 4 * 1024 * 1024) { svc.rememberDeadImageSource(value, 'oversized-download'); return undefined }
  if (!bytes.length) return undefined
  const mimeType = response.headers.get('content-type')?.split(';')[0].trim().toLowerCase() || guessImageMime(bytes)
  if (!mimeType.startsWith('image/')) { svc.rememberDeadImageSource(value, 'non-image-content'); return undefined }
  return svc.imageBytesToNative(bytes, mimeType)
}

export async function imageBytesToNative(svc: any, bytes: Buffer, mimeType: string) {
  const normalized = String(mimeType || guessImageMime(bytes) || '').toLowerCase()
  if (!normalized.startsWith('image/')) return undefined
  const dataUri = `data:${normalized};base64,${bytes.toString('base64')}`
  if (isAnimatedImageMime(normalized)) {
    const frame = await svc.renderAnimatedImageFrame(dataUri)
    if (frame) return frame
    if (!svc.puppeteerHintLogged) {
      svc.puppeteerHintLogged = true
      svc.reportStandalone('warn', '动态图片未能抽帧，已使用原始图片输入；请启用 Puppeteer 以提高识别兼容性。')
    }
  }
  const scaled = await svc.downscaleImageForVision({ mimeType: normalized, dataUri })
  return scaled ?? { mimeType: normalized, dataUri }
}

export async function downscaleImageForVision(svc: any, image: { mimeType: string, dataUri: string }) {
  const maxDimension = svc.config.model.vision?.maxImageDimension ?? 0
  if (!maxDimension || !shouldDownscaleImage(image.mimeType, image.dataUri)) return undefined
  const puppeteer = (svc.ctx as any).puppeteer
  if (!puppeteer?.page) return undefined
  try {
    return await svc.withBrowserPage(15_000, async (page: any, step: <T>(operation: () => Promise<T>) => Promise<T>) => {
      await step(() => page.setViewport({ width: maxDimension, height: maxDimension, deviceScaleFactor: 1 }))
      await step(() => page.setContent(`<img id="hdsi-vision" src="${image.dataUri}" style="display:block;max-width:${maxDimension}px;max-height:${maxDimension}px">`, { waitUntil: 'load', timeout: 10_000 }))
      await step(() => page.evaluate(() => new Promise<void>(resolve => {
        const imageElement = document.querySelector('#hdsi-vision') as HTMLImageElement | null
        if (!imageElement || imageElement.complete) return resolve()
        imageElement.addEventListener('load', () => resolve(), { once: true })
        imageElement.addEventListener('error', () => resolve(), { once: true })
      })))
      const element = await step<any>(() => page.$('#hdsi-vision'))
      if (!element) return undefined
      const buffer = Buffer.from(await step<Uint8Array>(() => element.screenshot({ type: 'jpeg', quality: 85 })))
      if (!buffer.length) return undefined
      const originalBytes = Buffer.from(image.dataUri.split(',')[1] ?? '', 'base64').length
      if (buffer.length >= originalBytes) return undefined
      svc.reportStandaloneOperation('diagnostic', 'debug', '视觉图片已降采样 原始=%dB 降采样后=%dB 上限=%dpx', originalBytes, buffer.length, maxDimension)
      return { mimeType: 'image/jpeg', dataUri: `data:image/jpeg;base64,${buffer.toString('base64')}` }
    })
  } catch (error) {
    svc.reportStandalone('debug', '视觉图片降采样失败，已透传原图：%s', error)
    return undefined
  }
}

export async function renderAnimatedImageFrame(svc: any, dataUri: string) {
  const puppeteer = (svc.ctx as any).puppeteer
  if (!puppeteer?.page) return undefined
  try {
    return await svc.withBrowserPage(15_000, async (page: any, step: <T>(operation: () => Promise<T>) => Promise<T>) => {
      await step(() => page.setContent(`<img id="hdsi-image" src="${dataUri}" style="display:block;max-width:4096px;max-height:4096px">`, { waitUntil: 'load', timeout: 10_000 }))
      await step(() => page.evaluate(() => new Promise<void>(resolve => {
        const image = document.querySelector('#hdsi-image') as HTMLImageElement | null
        if (!image || image.complete) return resolve()
        image.addEventListener('load', () => resolve(), { once: true })
        image.addEventListener('error', () => resolve(), { once: true })
      })))
      const element = await step<any>(() => page.$('#hdsi-image'))
      if (!element) return undefined
      const buffer = Buffer.from(await step<Uint8Array>(() => element.screenshot({ type: 'png' })))
      if (!buffer.length || buffer.length > 4 * 1024 * 1024) return undefined
      return { mimeType: 'image/png', dataUri: `data:image/png;base64,${buffer.toString('base64')}` }
    })
  } catch (error) {
    svc.reportStandalone('debug', '动态图片抽帧失败：%s', error)
    return undefined
  }
}
