import { cpSync, existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { deflateSync } from 'node:zlib'
import * as esbuild from 'esbuild'

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const distDir = path.join(root, 'dist')
const assetsDir = path.join(root, 'assets')

function crc32(buf) {
  let crc = 0xffffffff
  for (let i = 0; i < buf.length; i++) {
    crc ^= buf[i]
    for (let j = 0; j < 8; j++) {
      crc = (crc >>> 1) ^ (crc & 1 ? 0xedb88320 : 0)
    }
  }
  return (crc ^ 0xffffffff) >>> 0
}

function pngChunk(type, data) {
  const len = Buffer.alloc(4)
  len.writeUInt32BE(data.length, 0)
  const tag = Buffer.from(type, 'ascii')
  const body = Buffer.concat([tag, data])
  const crc = Buffer.alloc(4)
  crc.writeUInt32BE(crc32(body), 0)
  return Buffer.concat([len, body, crc])
}

/**
 * Generates a minimal 256x256 Feishu-teal rounded-square PNG icon if `assets/icon.png` is missing,
 * satisfying Kettu's square PNG icon rule (256-1024px, <= 512 KB, no SVG).
 */
function ensureDefaultIcon(filePath) {
  if (existsSync(filePath)) return
  mkdirSync(path.dirname(filePath), { recursive: true })
  const size = 256
  const stride = 1 + size * 4
  const raw = Buffer.alloc(stride * size)
  for (let y = 0; y < size; y++) {
    const rowStart = y * stride
    raw[rowStart] = 0
    for (let x = 0; x < size; x++) {
      const idx = rowStart + 1 + x * 4
      // Subtle diagonal blue-to-teal gradient background with a crisp white chevron mark.
      const t = (x + y) / (size * 2)
      let r = Math.round(16 + t * 14)
      let g = Math.round(128 + t * 72)
      let b = Math.round(240 - t * 30)
      const nx = x / size
      const ny = y / size
      const inWingA = nx > 0.24 && nx < 0.72 && Math.abs(ny - (0.34 + (nx - 0.24) * 0.45)) < 0.085
      const inWingB = nx > 0.34 && nx < 0.78 && Math.abs(ny - (0.68 - (nx - 0.34) * 0.48)) < 0.085
      if (inWingA || inWingB) {
        r = 255
        g = 255
        b = 255
      }
      raw[idx] = r
      raw[idx + 1] = g
      raw[idx + 2] = b
      raw[idx + 3] = 255
    }
  }
  const ihdr = Buffer.alloc(13)
  ihdr.writeUInt32BE(size, 0)
  ihdr.writeUInt32BE(size, 4)
  ihdr[8] = 8
  ihdr[9] = 6
  const png = Buffer.concat([
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    pngChunk('IHDR', ihdr),
    pngChunk('IDAT', deflateSync(raw)),
    pngChunk('IEND', Buffer.alloc(0)),
  ])
  writeFileSync(filePath, png)
}

async function main() {
  ensureDefaultIcon(path.join(assetsDir, 'icon.png'))

  const rootScriptDir = path.join(root, 'sh.kettu')
  mkdirSync(rootScriptDir, { recursive: true })

  rmSync(distDir, { recursive: true, force: true })
  mkdirSync(path.join(distDir, 'sh.kettu'), { recursive: true })

  const rootOutfile = path.join(rootScriptDir, 'main.js')
  await esbuild.build({
    entryPoints: [path.join(root, 'src/main.ts')],
    outfile: rootOutfile,
    bundle: true,
    platform: 'neutral',
    format: 'cjs',
    target: 'es2022',
    minify: false,
    sourcemap: false,
    legalComments: 'none',
  })

  cpSync(rootOutfile, path.join(distDir, 'sh.kettu/main.js'))

  const manifest = readFileSync(path.join(root, 'plugin.json'), 'utf8')
  JSON.parse(manifest)
  writeFileSync(path.join(distDir, 'plugin.json'), manifest)

  const iconSrc = path.join(assetsDir, 'icon.png')
  if (existsSync(iconSrc)) {
    cpSync(iconSrc, path.join(distDir, 'assets/icon.png'))
  }

  console.log(`Built Kettu plugin script (${rootOutfile}) and package (${distDir})`)
}

main().catch((error) => {
  console.error(error)
  process.exitCode = 1
})
