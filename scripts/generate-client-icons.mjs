import { mkdirSync, writeFileSync } from 'node:fs'
import { deflateSync, crc32 } from 'node:zlib'

const icons = new URL('../apps/client/src-tauri/icons/', import.meta.url)
const androidRes = new URL('../apps/client/src-tauri/gen/android/app/src/main/res/', import.meta.url)
const clamp = x => Math.min(1, Math.max(0, x))

function roundBox(x, y, cx, cy, halfWidth, halfHeight, radius) {
  const dx = Math.abs(x - cx) - halfWidth + radius
  const dy = Math.abs(y - cy) - halfHeight + radius
  return Math.hypot(Math.max(0, dx), Math.max(0, dy)) + Math.min(0, Math.max(dx, dy)) - radius
}

function segment(x, y, ax, ay, bx, by) {
  const dx = bx - ax
  const dy = by - ay
  const t = clamp(((x - ax) * dx + (y - ay) * dy) / (dx * dx + dy * dy))
  return Math.hypot(x - ax - t * dx, y - ay - t * dy)
}

function pixel(x, y, aa, round) {
  const tile = round ? Math.hypot(x - 0.5, y - 0.5) - 0.47 : roundBox(x, y, 0.5, 0.5, 0.47, 0.47, 0.215)
  const alpha = clamp(0.5 - tile / aa)
  if (!alpha) return [0, 0, 0, 0]

  const bubble = Math.abs(roundBox(x, y, 0.47, 0.49, 0.29, 0.22, 0.135))
  // Leave a gap where the lower outline meets the speech tail.
  const outline = y > 0.67 && x > 0.275 && x < 0.378 ? 1 : bubble
  const tail = Math.min(segment(x, y, 0.275, 0.695, 0.24, 0.778), segment(x, y, 0.24, 0.778, 0.378, 0.705))
  const chat = Math.min(outline, tail)

  // Two arcs form the eye. The tapered tips stay legible at tray size.
  const eyeX = Math.abs(x - 0.466)
  const eyeCurve = 0.084 * Math.max(0, 1 - (eyeX / 0.175) ** 2)
  const eye = eyeX <= 0.175 ? Math.abs(Math.abs(y - 0.49) - eyeCurve) : Math.hypot(eyeX - 0.175, y - 0.49)
  const pupil = Math.hypot(x - 0.466, y - 0.49)
  const starX = Math.abs(x - 0.748)
  const starY = Math.abs(y - 0.258)
  const star = Math.sqrt(starX / 0.105) + Math.sqrt(starY / 0.105)

  const line = clamp(0.5 + (0.014 - chat) / aa)
  const eyeLine = clamp(0.5 + (0.012 - eye) / aa)
  const iris = clamp(0.5 + (0.036 - pupil) / aa)
  const flare = clamp((1.04 - star) * 0.1 / aa + 0.5)
  const accent = Math.max(line, eyeLine, iris, flare)
  const ambient = Math.exp(-10 * ((x - 0.49) ** 2 + (y - 0.53) ** 2))
  const glow = Math.exp(-36 * chat) * 0.55 + Math.exp(-6 * star) * 0.7 + Math.exp(-37 * eye) * 0.28
  const border = 0.45 * clamp(1 + tile / (0.006 + aa))
  const background = [8 + 8 * ambient, 12 + 25 * ambient + 49 * glow + 32 * border, 24 + 43 * ambient + 92 * glow + 69 * border]
  const light = [82 + 125 * flare + 63 * iris, 193 + 52 * Math.max(flare, iris), 255]
  return [...background.map((channel, i) => Math.round(channel + (Math.min(255, light[i]) - channel) * accent)), Math.round(255 * alpha)]
}

function chunk(name, data) {
  const body = Buffer.concat([Buffer.from(name), data])
  const length = Buffer.alloc(4)
  const checksum = Buffer.alloc(4)
  length.writeUInt32BE(data.length)
  checksum.writeUInt32BE(crc32(body))
  return Buffer.concat([length, body, checksum])
}

function png(size, { round = false, inset = 0 } = {}) {
  const header = Buffer.alloc(13)
  header.writeUInt32BE(size, 0)
  header.writeUInt32BE(size, 4)
  header[8] = 8
  header[9] = 6
  const stride = size * 4 + 1
  const pixels = Buffer.alloc(size * stride)
  const scale = 1 - 2 * inset
  for (let y = 0; y < size; y++) {
    for (let x = 0; x < size; x++) {
      const px = ((x + 0.5) / size - inset) / scale
      const py = ((y + 0.5) / size - inset) / scale
      pixels.set(pixel(px, py, 1 / (size * scale), round), y * stride + 1 + x * 4)
    }
  }
  return Buffer.concat([
    Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]),
    chunk('IHDR', header), chunk('IDAT', deflateSync(pixels, { level: 9 })), chunk('IEND', Buffer.alloc(0)),
  ])
}

function ico(sizes) {
  const directory = Buffer.alloc(6 + 16 * sizes.length)
  directory.writeUInt16LE(1, 2)
  directory.writeUInt16LE(sizes.length, 4)
  let offset = directory.length
  const images = sizes.map((size, i) => {
    const image = png(size)
    const entry = 6 + 16 * i
    directory[entry] = directory[entry + 1] = size === 256 ? 0 : size
    directory.writeUInt16LE(1, entry + 4)
    directory.writeUInt16LE(32, entry + 6)
    directory.writeUInt32LE(image.length, entry + 8)
    directory.writeUInt32LE(offset, entry + 12)
    offset += image.length
    return image
  })
  return Buffer.concat([directory, ...images])
}

mkdirSync(icons, { recursive: true })
for (const [filename, size] of Object.entries({ '32x32.png': 32, '128x128.png': 128, '128x128@2x.png': 256, 'icon.png': 512 })) {
  writeFileSync(new URL(filename, icons), png(size))
}
writeFileSync(new URL('icon.ico', icons), ico([16, 24, 32, 48, 64, 128, 256]))

for (const [density, size, foreground] of [
  ['mdpi', 48, 108], ['hdpi', 72, 162], ['xhdpi', 96, 216], ['xxhdpi', 144, 324], ['xxxhdpi', 192, 432],
]) {
  const dir = new URL(`mipmap-${density}/`, androidRes)
  mkdirSync(dir, { recursive: true })
  writeFileSync(new URL('ic_launcher.png', dir), png(size))
  writeFileSync(new URL('ic_launcher_round.png', dir), png(size, { round: true }))
  writeFileSync(new URL('ic_launcher_foreground.png', dir), png(foreground, { inset: 0.20 }))
}
