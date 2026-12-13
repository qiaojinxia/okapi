import { useMemo } from 'react'

/// ISO/IEC 18004 二维码 Level M（15% 纠错）V1–V10 规格表：
/// `[总码字, 每块纠错码字, 组1块数, 组1数据码字, 组2块数, 组2数据码字]`。
/// V1–V10 最高支持 213 字节 UTF-8，覆盖微信 Native (`weixin://wxpay/...`) 与支付宝当面付 (`https://qr.alipay.com/...`) 全量链接。
const VERSION_M: readonly (readonly [number, number, number, number, number, number])[] = [
  [0, 0, 0, 0, 0, 0],
  [26, 10, 1, 16, 0, 0],
  [44, 16, 1, 28, 0, 0],
  [70, 26, 1, 44, 0, 0],
  [100, 18, 2, 32, 0, 0],
  [134, 24, 2, 43, 0, 0],
  [172, 16, 4, 27, 0, 0],
  [196, 18, 4, 31, 0, 0],
  [242, 22, 2, 38, 2, 39],
  [292, 22, 3, 36, 2, 37],
  [346, 26, 4, 43, 1, 44],
]

const ALIGN_COORDS: readonly (readonly number[])[] = [
  [],
  [],
  [6, 18],
  [6, 22],
  [6, 26],
  [6, 30],
  [6, 34],
  [6, 22, 38],
  [6, 24, 42],
  [6, 26, 46],
  [6, 28, 50],
]

const GF_EXP = new Uint8Array(512)
const GF_LOG = new Uint8Array(256)
{
  let x = 1
  for (let i = 0; i < 255; i++) {
    GF_EXP[i] = x
    GF_LOG[x] = i
    x <<= 1
    if (x >= 256) x ^= 0x11d
  }
  for (let i = 255; i < 512; i++) GF_EXP[i] = GF_EXP[i - 255]
}

function gfMul(a: number, b: number): number {
  return a === 0 || b === 0 ? 0 : GF_EXP[GF_LOG[a] + GF_LOG[b]]
}

function rsRemainder(data: Uint8Array, ecLen: number): Uint8Array {
  let gen = new Uint8Array([1])
  for (let i = 0; i < ecLen; i++) {
    const next = new Uint8Array(gen.length + 1)
    const factor = GF_EXP[i]
    for (let j = 0; j < gen.length; j++) {
      next[j] ^= gen[j]
      next[j + 1] ^= gfMul(gen[j], factor)
    }
    gen = next
  }
  const rem = new Uint8Array(ecLen)
  for (const byte of data) {
    const factor = byte ^ rem[0]
    rem.copyWithin(0, 1)
    rem[ecLen - 1] = 0
    if (factor !== 0) {
      for (let j = 0; j < ecLen; j++) rem[j] ^= gfMul(gen[j + 1], factor)
    }
  }
  return rem
}

function bchRemainder(value: number, poly: number, polyBits: number): number {
  let rem = value << (polyBits - 1)
  while (rem >= 1 << (polyBits - 1)) {
    const shift = Math.floor(Math.log2(rem)) - (polyBits - 1)
    rem ^= poly << shift
  }
  return rem
}

function formatBits(mask: number): number {
  // ECC Level M = 00
  const data = mask & 7
  return ((data << 10) | bchRemainder(data, 0x537, 11)) ^ 0x5412
}

function versionBits(version: number): number {
  return (version << 12) | bchRemainder(version, 0x1f25, 13)
}

function pickVersion(byteLen: number): number {
  for (let v = 1; v < VERSION_M.length; v++) {
    const [, , g1b, g1d, g2b, g2d] = VERSION_M[v]
    const dataCw = g1b * g1d + g2b * g2d
    const countBits = v <= 9 ? 8 : 16
    const maxBytes = Math.floor((dataCw * 8 - 4 - countBits) / 8)
    if (byteLen <= maxBytes) return v
  }
  return -1
}

function buildCodewords(bytes: Uint8Array, version: number): Uint8Array {
  const [totalCw, ecPerBlock, g1b, g1d, g2b, g2d] = VERSION_M[version]
  const dataCw = g1b * g1d + g2b * g2d
  const bits: number[] = []
  const pushBits = (val: number, len: number) => {
    for (let i = len - 1; i >= 0; i--) bits.push((val >>> i) & 1)
  }
  // Byte mode (0100)
  pushBits(0b0100, 4)
  pushBits(bytes.length, version <= 9 ? 8 : 16)
  for (const b of bytes) pushBits(b, 8)
  const capBits = dataCw * 8
  pushBits(0, Math.min(4, capBits - bits.length))
  while (bits.length % 8 !== 0) bits.push(0)
  const data = new Uint8Array(dataCw)
  for (let i = 0; i < bits.length / 8; i++) {
    let b = 0
    for (let j = 0; j < 8; j++) b = (b << 1) | bits[i * 8 + j]
    data[i] = b
  }
  let padIdx = bits.length / 8
  for (let p = 0; padIdx < dataCw; padIdx++, p++) data[padIdx] = p % 2 === 0 ? 0xec : 0x11

  const dataBlocks: Uint8Array[] = []
  const ecBlocks: Uint8Array[] = []
  let offset = 0
  for (let i = 0; i < g1b; i++) {
    const blk = data.subarray(offset, offset + g1d)
    offset += g1d
    dataBlocks.push(blk)
    ecBlocks.push(rsRemainder(blk, ecPerBlock))
  }
  for (let i = 0; i < g2b; i++) {
    const blk = data.subarray(offset, offset + g2d)
    offset += g2d
    dataBlocks.push(blk)
    ecBlocks.push(rsRemainder(blk, ecPerBlock))
  }

  const out = new Uint8Array(totalCw)
  let pos = 0
  const maxData = Math.max(g1d, g2d)
  for (let col = 0; col < maxData; col++) {
    for (const blk of dataBlocks) {
      if (col < blk.length) out[pos++] = blk[col]
    }
  }
  for (let col = 0; col < ecPerBlock; col++) {
    for (const blk of ecBlocks) out[pos++] = blk[col]
  }
  return out
}

function maskCond(mask: number, r: number, c: number): boolean {
  switch (mask) {
    case 0: return (r + c) % 2 === 0
    case 1: return r % 2 === 0
    case 2: return c % 3 === 0
    case 3: return (r + c) % 3 === 0
    case 4: return (Math.floor(r / 2) + Math.floor(c / 3)) % 2 === 0
    case 5: return ((r * c) % 2) + ((r * c) % 3) === 0
    case 6: return (((r * c) % 2) + ((r * c) % 3)) % 2 === 0
    default: return (((r + c) % 2) + ((r * c) % 3)) % 2 === 0
  }
}

function penalty(modules: Uint8Array, size: number): number {
  let score = 0
  const at = (r: number, c: number) => modules[r * size + c]
  // Rule 1: runs of 5+ same color
  for (let r = 0; r < size; r++) {
    let runH = 1
    let runV = 1
    for (let c = 1; c < size; c++) {
      if (at(r, c) === at(r, c - 1)) runH++
      else {
        if (runH >= 5) score += 3 + (runH - 5)
        runH = 1
      }
      if (at(c, r) === at(c - 1, r)) runV++
      else {
        if (runV >= 5) score += 3 + (runV - 5)
        runV = 1
      }
    }
    if (runH >= 5) score += 3 + (runH - 5)
    if (runV >= 5) score += 3 + (runV - 5)
  }
  // Rule 2: 2x2 blocks
  for (let r = 0; r < size - 1; r++) {
    for (let c = 0; c < size - 1; c++) {
      const v = at(r, c)
      if (v === at(r, c + 1) && v === at(r + 1, c) && v === at(r + 1, c + 1)) score += 3
    }
  }
  // Rule 3: finder-like 1:1:3:1:1 patterns
  const matchPat = (seq: Uint8Array) =>
    (seq[0] === 1 && seq[1] === 0 && seq[2] === 1 && seq[3] === 1 && seq[4] === 1 && seq[5] === 0 && seq[6] === 1 &&
      seq[7] === 0 && seq[8] === 0 && seq[9] === 0 && seq[10] === 0) ||
    (seq[0] === 0 && seq[1] === 0 && seq[2] === 0 && seq[3] === 0 && seq[4] === 1 && seq[5] === 0 && seq[6] === 1 &&
      seq[7] === 1 && seq[8] === 1 && seq[9] === 0 && seq[10] === 1)
  const buf = new Uint8Array(11)
  for (let r = 0; r < size; r++) {
    for (let c = 0; c <= size - 11; c++) {
      for (let k = 0; k < 11; k++) buf[k] = at(r, c + k)
      if (matchPat(buf)) score += 40
      for (let k = 0; k < 11; k++) buf[k] = at(c + k, r)
      if (matchPat(buf)) score += 40
    }
  }
  // Rule 4: dark ratio balance
  let dark = 0
  for (const m of modules) dark += m
  const k = Math.floor(Math.abs((dark * 100) / (size * size) - 50) / 5)
  score += k * 10
  return score
}

export interface QrMatrix {
  size: number
  modules: Uint8Array
}

/// 将文本编码为标准 ISO/IEC 18004 二维码矩阵（Byte 模式，Level M）；超长返回 null。
export function encodeQrMatrix(text: string): QrMatrix | null {
  const bytes = new TextEncoder().encode(text)
  const version = pickVersion(bytes.length)
  if (version < 0) return null
  const size = version * 4 + 17
  const base = new Uint8Array(size * size)
  const isFunc = new Uint8Array(size * size)
  const setFn = (r: number, c: number, dark: boolean) => {
    if (r < 0 || c < 0 || r >= size || c >= size) return
    base[r * size + c] = dark ? 1 : 0
    isFunc[r * size + c] = 1
  }

  // Finder patterns + separators
  const drawFinder = (tr: number, tc: number) => {
    for (let dr = -1; dr <= 7; dr++) {
      for (let dc = -1; dc <= 7; dc++) {
        const dist = Math.max(Math.abs(dr - 3), Math.abs(dc - 3))
        setFn(tr + dr, tc + dc, dist !== 2 && dist !== 4)
      }
    }
  }
  drawFinder(0, 0)
  drawFinder(0, size - 7)
  drawFinder(size - 7, 0)

  // Timing patterns
  for (let i = 8; i < size - 8; i++) {
    setFn(6, i, i % 2 === 0)
    setFn(i, 6, i % 2 === 0)
  }

  // Alignment patterns (skip only the 3 finder corners; timing-row centers like (6, 22) must still be drawn!)
  const coords = ALIGN_COORDS[version]
  for (const r of coords) {
    for (const c of coords) {
      if ((r <= 8 && c <= 8) || (r <= 8 && c >= size - 8) || (r >= size - 8 && c <= 8)) continue
      for (let dr = -2; dr <= 2; dr++) {
        for (let dc = -2; dc <= 2; dc++) {
          setFn(r + dr, c + dc, Math.max(Math.abs(dr), Math.abs(dc)) !== 1)
        }
      }
    }
  }

  // Reserve format & version info + dark module
  for (let i = 0; i <= 8; i++) {
    if (i !== 6) {
      setFn(8, i, false)
      setFn(i, 8, false)
    }
  }
  for (let i = 0; i < 8; i++) setFn(8, size - 1 - i, false)
  for (let i = 0; i < 7; i++) setFn(size - 1 - i, 8, false)
  setFn(size - 8, 8, true)

  if (version >= 7) {
    const vBits = versionBits(version)
    for (let i = 0; i < 18; i++) {
      const bit = ((vBits >>> i) & 1) === 1
      const a = size - 11 + (i % 3)
      const b = Math.floor(i / 3)
      setFn(a, b, bit)
      setFn(b, a, bit)
    }
  }

  // Place data codewords in standard zigzag order
  const codewords = buildCodewords(bytes, version)
  let bitIdx = 0
  const totalBits = codewords.length * 8
  for (let right = size - 1; right >= 1; right -= 2) {
    if (right === 6) right = 5
    const upward = ((right + 1) & 2) === 0
    for (let step = 0; step < size; step++) {
      const r = upward ? size - 1 - step : step
      for (let j = 0; j < 2; j++) {
        const c = right - j
        if (isFunc[r * size + c]) continue
        let dark = false
        if (bitIdx < totalBits) {
          dark = ((codewords[bitIdx >>> 3] >>> (7 - (bitIdx & 7))) & 1) === 1
          bitIdx++
        }
        base[r * size + c] = dark ? 1 : 0
      }
    }
  }

  const writeFormat = (grid: Uint8Array, mask: number) => {
    const fBits = formatBits(mask)
    for (let i = 0; i <= 5; i++) grid[i * size + 8] = (fBits >>> i) & 1
    grid[7 * size + 8] = (fBits >>> 6) & 1
    grid[8 * size + 8] = (fBits >>> 7) & 1
    grid[8 * size + 7] = (fBits >>> 8) & 1
    for (let i = 9; i < 15; i++) grid[8 * size + (14 - i)] = (fBits >>> i) & 1
    for (let i = 0; i < 8; i++) grid[8 * size + (size - 1 - i)] = (fBits >>> i) & 1
    for (let i = 8; i < 15; i++) grid[(size - 15 + i) * size + 8] = (fBits >>> i) & 1
  }

  let bestScore = Number.POSITIVE_INFINITY
  let best = base
  for (let mask = 0; mask < 8; mask++) {
    const trial = new Uint8Array(base)
    for (let r = 0; r < size; r++) {
      for (let c = 0; c < size; c++) {
        if (!isFunc[r * size + c] && maskCond(mask, r, c)) {
          trial[r * size + c] ^= 1
        }
      }
    }
    writeFormat(trial, mask)
    const s = penalty(trial, size)
    if (s < bestScore) {
      bestScore = s
      best = trial
    }
  }
  return { size, modules: best }
}

/// 零依赖纯矢量二维码组件：始终白底深码（含 4 格静区），深色主题下手机扫码同样高对比可用。
export function QrCode({ value, label, size = 200, className }: {
  value: string
  label: string
  size?: number
  className?: string
}) {
  const path = useMemo(() => {
    const qr = encodeQrMatrix(value)
    if (qr === null) return null
    const quiet = 4
    const parts: string[] = []
    for (let r = 0; r < qr.size; r++) {
      for (let c = 0; c < qr.size; c++) {
        if (qr.modules[r * qr.size + c]) {
          parts.push(`M${c + quiet},${r + quiet}h1v1h-1z`)
        }
      }
    }
    return { viewBox: qr.size + quiet * 2, d: parts.join('') }
  }, [value])

  if (path === null) return null
  return (
    <svg
      role="img"
      aria-label={label}
      width={size}
      height={size}
      viewBox={`0 0 ${path.viewBox} ${path.viewBox}`}
      shapeRendering="crispEdges"
      className={className}
    >
      <rect width={path.viewBox} height={path.viewBox} fill="#ffffff" />
      <path d={path.d} fill="#111111" />
    </svg>
  )
}
