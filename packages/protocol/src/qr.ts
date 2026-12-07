export interface QrSvgOptions {
  /** Minimum quiet zone in modules. */
  border?: number
}

// ECC L, versions 1–10. Short blocks come first in the interleaving order.
const layouts = [
  [26, 7, 1], [44, 10, 1], [70, 15, 1], [100, 20, 1], [134, 26, 1],
  [172, 18, 2], [196, 20, 2], [242, 24, 2], [292, 30, 2], [346, 18, 4],
]
const alignment = [[], [6, 18], [6, 22], [6, 26], [6, 30], [6, 34],
  [6, 22, 38], [6, 24, 42], [6, 26, 46], [6, 28, 50]]

function appendBits(bits: number[], value: number, count: number) {
  for (let i = count - 1; i >= 0; i--) bits.push((value >>> i) & 1)
}

function multiply(a: number, b: number) {
  let product = 0
  while (b) {
    if (b & 1) product ^= a
    a = (a << 1) ^ ((a & 0x80) ? 0x11d : 0)
    b >>>= 1
  }
  return product
}

function interleave(data: number[], total: number, ecc: number, count: number) {
  let divisor = [1]
  for (let i = 0, root = 1; i < ecc; i++, root = multiply(root, 2)) {
    divisor = [...divisor, 0].map((coefficient, j) => coefficient ^ multiply(divisor[j - 1] ?? 0, root))
  }
  const blocks: number[][] = []
  const parity: number[][] = []
  for (let i = 0, offset = 0; i < count; i++) {
    const length = Math.floor(data.length / count) + Number(i >= count - (total % count))
    const block = data.slice(offset, offset + length)
    const remainder = [...block, ...Array<number>(ecc).fill(0)]
    for (let j = 0; j < length; j++) {
      const factor = remainder[j]
      for (let k = 1; k <= ecc; k++) remainder[j + k] ^= multiply(divisor[k], factor)
    }
    blocks.push(block)
    parity.push(remainder.slice(length))
    offset += length
  }
  const codewords: number[] = []
  for (const group of [blocks, parity]) {
    for (let i = 0; i < group[group.length - 1].length; i++) {
      for (const block of group) if (i < block.length) codewords.push(block[i])
    }
  }
  return codewords
}

function bch(value: number, count: number, polynomial: number) {
  let remainder = value
  const leading = 1 << (count - 1)
  for (let i = 0; i < count; i++) {
    remainder = (remainder << 1) ^ ((remainder & leading) ? polynomial : 0)
  }
  return (value << count) | remainder
}

const masks = [
  (x: number, y: number) => (x + y) % 2 === 0,
  (_x: number, y: number) => y % 2 === 0,
  (x: number) => x % 3 === 0,
  (x: number, y: number) => (x + y) % 3 === 0,
  (x: number, y: number) => (Math.floor(y / 2) + Math.floor(x / 3)) % 2 === 0,
  (x: number, y: number) => (x * y) % 2 + (x * y) % 3 === 0,
  (x: number, y: number) => ((x * y) % 2 + (x * y) % 3) % 2 === 0,
  (x: number, y: number) => ((x + y) % 2 + (x * y) % 3) % 2 === 0,
]

function penalty(matrix: number[][]) {
  const size = matrix.length
  let score = 0
  let dark = 0
  for (let i = 0; i < size; i++) {
    for (const line of [matrix[i], matrix.map(row => row[i])]) {
      let run = 0
      let last = -1
      for (const cell of line) {
        run = cell === last ? run + 1 : 1
        if (run === 5) score += 3
        if (run > 5) score++
        last = cell
      }
      const padded = '0000' + line.join('') + '0000'
      for (let j = 0; j + 11 <= padded.length; j++) {
        const pattern = padded.slice(j, j + 11)
        if (pattern === '00001011101' || pattern === '10111010000') score += 40
      }
    }
    for (let j = 0; j < size; j++) {
      const cell = matrix[i][j]
      dark += cell
      if (i && j && cell === matrix[i - 1][j] && cell === matrix[i][j - 1] && cell === matrix[i - 1][j - 1]) score += 3
    }
  }
  return score + 10 * Math.floor(Math.abs(20 * dark / (size * size) - 10))
}

function makeMatrix(version: number, codewords: number[]) {
  const size = version * 4 + 17
  const reserved = Array.from({ length: size }, () => Array<number>(size).fill(-1))
  const set = (x: number, y: number, dark: boolean | number) => { reserved[y][x] = Number(dark) }
  const bit = (value: number, index: number) => (value >>> index) & 1
  for (let i = 0; i < size; i++) {
    set(6, i, !(i % 2))
    set(i, 6, !(i % 2))
  }
  const pattern = (cx: number, cy: number, radius: number, lightRings: number[]) => {
    for (let dy = -radius; dy <= radius; dy++) {
      for (let dx = -radius; dx <= radius; dx++) {
        const x = cx + dx, y = cy + dy
        if (x >= 0 && y >= 0 && x < size && y < size) set(x, y, !lightRings.includes(Math.max(Math.abs(dx), Math.abs(dy))))
      }
    }
  }
  for (const [x, y] of [[3, 3], [size - 4, 3], [3, size - 4]]) pattern(x, y, 4, [2, 4])
  for (const y of alignment[version - 1]) {
    for (const x of alignment[version - 1]) {
      if ((x === 6 && (y === 6 || y === size - 7)) || (y === 6 && x === size - 7)) continue
      pattern(x, y, 2, [1])
    }
  }
  if (version >= 7) {
    const value = bch(version, 12, 0x1f25)
    for (let i = 0; i < 18; i++) {
      const x = size - 11 + i % 3, y = Math.floor(i / 3)
      set(x, y, bit(value, i))
      set(y, x, bit(value, i))
    }
  }
  function format(matrix: number[][], mask: number) {
    const value = bch(8 | mask, 10, 0x537) ^ 0x5412
    for (let i = 0; i < 15; i++) {
      if (i < 6) matrix[i][8] = bit(value, i)
      else if (i < 8) matrix[i + 1][8] = bit(value, i)
      else matrix[8][i === 8 ? 7 : 14 - i] = bit(value, i)
      if (i < 8) matrix[8][size - 1 - i] = bit(value, i)
      else matrix[size - 15 + i][8] = bit(value, i)
    }
    matrix[size - 8][8] = 1
  }
  format(reserved, 0)
  const data = reserved.map(row => [...row])
  let index = 0, upward = true
  for (let right = size - 1; right > 0; right -= 2, upward = !upward) {
    if (right === 6) right--
    for (let i = 0; i < size; i++) {
      const y = upward ? size - 1 - i : i
      for (const x of [right, right - 1]) {
        if (reserved[y][x] !== -1) continue
        data[y][x] = bit(codewords[index >>> 3] ?? 0, 7 - (index & 7))
        index++
      }
    }
  }
  let best = data, bestScore = Infinity
  for (const [mask, invert] of masks.entries()) {
    const candidate = data.map((row, y) => row.map((cell, x) => cell ^ Number(reserved[y][x] === -1 && invert(x, y))))
    format(candidate, mask)
    const score = penalty(candidate)
    if (score < bestScore) {
      best = candidate
      bestScore = score
    }
  }
  return best
}

export function renderQrSvg(text: string, options: QrSvgOptions = {}): string {
  const bytes = new TextEncoder().encode(text)
  const utf8 = bytes.some(byte => byte >= 128)
  const layout = layouts.findIndex(([total, ecc, blocks], i) =>
    bytes.length * 8 + (i < 9 ? 12 : 20) + (utf8 ? 12 : 0) <= (total - ecc * blocks) * 8)
  if (layout < 0) throw new RangeError('Text exceeds QR version 10-L byte capacity')
  const [total, ecc, blocks] = layouts[layout]
  const capacity = total - ecc * blocks
  const bits: number[] = []
  if (utf8) appendBits(bits, 0x71a, 12) // ECI 26: UTF-8
  appendBits(bits, 4, 4) // Byte mode
  appendBits(bits, bytes.length, layout < 9 ? 8 : 16)
  for (const byte of bytes) appendBits(bits, byte, 8)
  appendBits(bits, 0, Math.min(4, capacity * 8 - bits.length))
  while (bits.length % 8) bits.push(0)
  const data: number[] = []
  for (let i = 0; i < bits.length; i += 8) data.push(bits.slice(i, i + 8).reduce((byte, bit) => (byte << 1) | bit, 0))
  for (let pad = 0; data.length < capacity; pad++) data.push(pad % 2 ? 0x11 : 0xec)
  const matrix = makeMatrix(layout + 1, interleave(data, total, ecc, blocks))
  const border = Number.isSafeInteger(options.border) ? Math.max(4, options.border!) : 4
  const size = matrix.length + border * 2
  const path = matrix.flatMap((row, y) => row.map((cell, x) => cell ? `M${x + border} ${y + border}h1v1h-1z` : '')).join('')
  return `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 ${size} ${size}" shape-rendering="crispEdges"><rect width="${size}" height="${size}" fill="#fff"/><path d="${path}" fill="#000"/></svg>`
}
