import { constants, readdirSync } from 'node:fs'
import { lstat, open, readFile, realpath } from 'node:fs/promises'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { GitError, runGit } from './git.js'

export const MAX_PREVIEW_BYTES = 4 * 1024 * 1024
const MAX_METADATA_BYTES = 64 * 1024
const READ_CHUNK_BYTES = 64 * 1024
const WINDOWS = process.platform === 'win32'
const OBJECT_ID = /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/
const SCOPES = new Set(['working', 'staged', 'unstaged', 'untracked'])
const ABSENT = Symbol('absent')

function checkAbort(signal) {
  if (signal?.aborted) throw new GitError('aborted', '操作已取消')
}

function badPath() {
  return new GitError('forbidden-path', '预览路径必须指向根目录内的普通文件')
}

function relativePreviewPath(root, raw, field) {
  if (typeof raw !== 'string' || raw === '' || raw.includes('\0')) {
    throw new GitError('bad-request', `缺少参数或无效路径 ${field}`)
  }
  if (!WINDOWS && raw.includes('\\')) throw badPath()

  // Inspect components before path.resolve can remove traversal or normalize an alias.
  const toSlash = (value) => WINDOWS ? value.replaceAll('\\', '/') : value
  const parsedRoot = path.parse(raw).root
  const pieces = toSlash(raw.slice(parsedRoot.length)).split('/')
  if (pieces.some((part) => part === '' || part === '.' || part === '..')) throw badPath()
  if (WINDOWS && parsedRoot && !path.isAbsolute(raw)) throw badPath()
  if (WINDOWS && /^(?:\\\\|\/\/)[?.](?:\\|\/)/.test(raw)) throw badPath()

  const absolute = path.resolve(root, raw)
  const rel = path.relative(root, absolute)
  if (!rel || rel === '..' || rel.startsWith(`..${path.sep}`) || path.isAbsolute(rel)) throw badPath()
  const relative = toSlash(rel)
  for (const part of relative.split('/')) {
    if (part.toLowerCase() === '.git') throw badPath()
    // Reject Windows stream names, Win32-normalized aliases, and DOS device names.
    if (WINDOWS && (/[<>:"|?*\x00-\x1f]|[. ]$/.test(part)
      || /^(?:con|prn|aux|nul|com[1-9¹²³]|lpt[1-9¹²³]) *(?:\.|$)/i.test(part))) throw badPath()
  }
  if (Buffer.from(relative).toString('utf8') !== relative) throw badPath()
  return relative
}

function verifiedSize(size) {
  if (!Number.isSafeInteger(size) || size < 0) throw new Error('invalid preview size')
  return size
}

const starts = (bytes, value, offset = 0) => bytes.subarray(offset, offset + value.length).equals(value)
const PNG_HEADER = Buffer.from('89504e470d0a1a0a0000000d49484452', 'hex')
const PNG_END = Buffer.from('0000000049454e44ae426082', 'hex')
const JPEG_HEADER = Buffer.from('ffd8ff', 'hex')
const JPEG_END = Buffer.from('ffd9', 'hex')
const GIF87 = Buffer.from('GIF87a')
const GIF89 = Buffer.from('GIF89a')
const RIFF = Buffer.from('RIFF')
const WEBP = Buffer.from('WEBP')
const BMP = Buffer.from('BM')
const FTYP = Buffer.from('ftyp')
const AVIF = Buffer.from('avif')
const AVIS = Buffer.from('avis')
const PDF_HEADER = /^%PDF-(?:1\.[0-7]|2\.0)[\r\n]/
const PDF_END = /%%EOF[\x00\t\n\f\r ]*$/

/** Match known binary headers/container fields. The browser still decodes the media. */
function previewMime(bytes) {
  const size = bytes.length
  if (size >= 45 && starts(bytes, PNG_HEADER) && starts(bytes, PNG_END, size - PNG_END.length)
    && bytes.readUInt32BE(16) !== 0 && bytes.readUInt32BE(20) !== 0) return 'image/png'
  if (size >= 6 && starts(bytes, JPEG_HEADER) && starts(bytes, JPEG_END, size - JPEG_END.length)) return 'image/jpeg'
  if (size >= 14 && (starts(bytes, GIF87) || starts(bytes, GIF89)) && bytes[size - 1] === 0x3b
    && bytes.readUInt16LE(6) !== 0 && bytes.readUInt16LE(8) !== 0) return 'image/gif'
  if (size >= 20 && starts(bytes, RIFF) && starts(bytes, WEBP, 8) && bytes.readUInt32LE(4) + 8 === size
    && ['VP8 ', 'VP8L', 'VP8X'].includes(bytes.toString('latin1', 12, 16))
    && bytes.readUInt32LE(16) <= size - 20) return 'image/webp'
  if (size >= 26 && starts(bytes, BMP) && bytes.readUInt32LE(2) === size) {
    const dibLength = bytes.readUInt32LE(14)
    const pixelOffset = bytes.readUInt32LE(10)
    if ([12, 16, 40, 52, 56, 64, 108, 124].includes(dibLength) && pixelOffset >= 14 + dibLength
      && pixelOffset < size) return 'image/bmp'
  }
  if (size >= 22 && bytes.readUInt32LE(0) === 0x00010000) {
    const count = bytes.readUInt16LE(4)
    const directoryEnd = 6 + count * 16
    if (count > 0 && directoryEnd < size) {
      let valid = true
      for (let entry = 6; entry < directoryEnd; entry += 16) {
        const length = bytes.readUInt32LE(entry + 8)
        const offset = bytes.readUInt32LE(entry + 12)
        if (length === 0 || offset < directoryEnd || offset + length > size) { valid = false; break }
      }
      if (valid) return 'image/x-icon'
    }
  }
  if (size >= 16 && starts(bytes, FTYP, 4)) {
    const length = bytes.readUInt32BE(0)
    if (length >= 16 && length <= size && length % 4 === 0) {
      if (starts(bytes, AVIF, 8) || starts(bytes, AVIS, 8)) return 'image/avif'
      for (let offset = 16; offset < length; offset += 4) {
        if (starts(bytes, AVIF, offset) || starts(bytes, AVIS, offset)) return 'image/avif'
      }
    }
  }
  if (PDF_HEADER.test(bytes.toString('latin1', 0, 9)) && PDF_END.test(bytes.toString('latin1', Math.max(0, size - 1024)))) {
    return 'application/pdf'
  }
  return null
}

function recordFor(bytes, signal) {
  checkAbort(signal)
  const mime = previewMime(bytes)
  const size = bytes.length
  if (!mime) return { kind: 'unsupported', size }
  return { kind: mime === 'application/pdf' ? 'pdf' : 'image', mime, base64: bytes.toString('base64'), size }
}

function oversized(size) {
  return { kind: 'oversized', size }
}

async function statIfPresent(target) {
  try {
    return await lstat(target)
  } catch (error) {
    if (error?.code === 'ENOENT' || error?.code === 'ENOTDIR') return ABSENT
    throw error
  }
}

const sameFile = (left, right) => left.dev === right.dev && left.ino === right.ino
const comparePath = (value) => WINDOWS ? value.toLowerCase() : value

async function readWorktree(rootPath, relative, signal) {
  const root = await realpath(rootPath)
  const parts = relative.split('/')
  let target = root
  let info
  for (let i = 0; i < parts.length; i += 1) {
    checkAbort(signal)
    target = path.join(target, parts[i])
    info = await statIfPresent(target)
    if (info === ABSENT) return null
    if (info.isSymbolicLink()) throw badPath()
    if (i < parts.length - 1 && !info.isDirectory()) return null
  }
  if (!info.isFile() || comparePath(await realpath(target)) !== comparePath(target)) throw badPath()
  const size = verifiedSize(info.size)
  if (size > MAX_PREVIEW_BYTES) return oversized(size)
  checkAbort(signal)

  // Open after the path checks, refuse a final symlink where supported, and verify
  // the opened file identity before reading. NONBLOCK keeps FIFO swaps from blocking.
  const file = await open(target, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0))
  try {
    const opened = await file.stat()
    if (!opened.isFile() || !sameFile(info, opened) || comparePath(await realpath(target)) !== comparePath(target)) throw badPath()
    if (process.platform === 'linux') {
      // Where procfs is mounted, also verify the opened descriptor's actual location.
      const openedPath = await realpath(`/proc/self/fd/${file.fd}`).catch((error) => {
        if (error?.code === 'ENOENT') return null
        throw error
      })
      if (openedPath !== null && openedPath !== target) throw badPath()
    }
    const openedSize = verifiedSize(opened.size)
    if (openedSize > MAX_PREVIEW_BYTES) return oversized(openedSize)
    const buffer = Buffer.allocUnsafe(openedSize + 1)
    let offset = 0
    while (offset < buffer.length) {
      checkAbort(signal)
      const { bytesRead } = await file.read(buffer, offset, Math.min(buffer.length - offset, READ_CHUNK_BYTES), offset)
      if (!bytesRead) break
      offset += bytesRead
    }
    checkAbort(signal)
    const end = await file.stat()
    if (end.size > MAX_PREVIEW_BYTES) return oversized(verifiedSize(end.size))
    if (offset !== openedSize || end.size !== openedSize || end.mtimeMs !== opened.mtimeMs) throw new Error('preview file changed')
    return recordFor(buffer.subarray(0, offset), signal)
  } finally {
    await file.close()
  }
}

function gitForPreview(root, args, signal, options = {}) {
  return runGit(root, ['--no-replace-objects', '--literal-pathspecs', ...args], {
    maxOutput: MAX_METADATA_BYTES, signal, ...options
  })
}

async function gitEntry(root, relative, side, signal) {
  let args
  if (side === 'head') {
    const head = await gitForPreview(root, ['rev-parse', '--verify', '--quiet', 'HEAD'], signal, { allowFailure: true })
    if (head.code === 1 && !head.stderr) return null // unborn HEAD
    const oid = head.stdout.toString('ascii').trim()
    if (head.code !== 0 || head.truncated || !OBJECT_ID.test(oid)) throw new Error('invalid HEAD')
    args = ['ls-tree', '-z', '--full-tree', oid, '--', relative]
  } else {
    args = ['ls-files', '--stage', '-z', '--', relative]
  }
  const result = await gitForPreview(root, args, signal)
  if (result.truncated) throw new Error('preview metadata too large')
  const pathname = Buffer.from(relative)
  for (let offset = 0; offset < result.stdout.length;) {
    const end = result.stdout.indexOf(0, offset)
    if (end < 0) throw new Error('invalid preview metadata')
    const tab = result.stdout.indexOf(9, offset)
    if (tab < 0 || tab >= end) throw new Error('invalid preview metadata')
    if (pathname.equals(result.stdout.subarray(tab + 1, end))) {
      const header = result.stdout.toString('ascii', offset, tab)
      const [mode, typeOrOid, oidOrStage] = header.split(' ')
      if (side === 'index' && oidOrStage !== '0') throw new Error('unmerged preview index entry')
      if (mode !== '100644' && mode !== '100755') throw badPath()
      const oid = side === 'head' ? oidOrStage : typeOrOid
      if ((side === 'head' && typeOrOid !== 'blob') || !OBJECT_ID.test(oid)) throw new Error('invalid preview object')
      return oid
    }
    offset = end + 1
  }
  // ls-files can list descendants for a directory pathspec; that is not an absent file.
  if (result.stdout.length > 0) throw badPath()
  return null
}

async function readGitSide(root, relative, side, signal) {
  const oid = await gitEntry(root, relative, side, signal)
  if (oid === null) return null
  const info = await gitForPreview(root, ['cat-file', '-s', oid], signal)
  const raw = info.stdout.toString('ascii').trim()
  if (info.truncated || !/^\d+$/.test(raw)) throw new Error('invalid preview size')
  const size = verifiedSize(Number(raw))
  if (size > MAX_PREVIEW_BYTES) return oversized(size)
  // cat-file blob returns the raw blob. --filters / --textconv would execute repo filters.
  const contents = await gitForPreview(root, ['cat-file', 'blob', oid], signal, { maxOutput: size + 1 })
  if (contents.truncated || contents.stdout.length !== size) throw new Error('invalid preview blob size')
  return recordFor(contents.stdout, signal)
}

async function previewSide(read, signal) {
  try {
    const value = await read()
    checkAbort(signal)
    return value
  } catch (error) {
    checkAbort(signal)
    if (error?.code === 'aborted') throw error
    return { kind: 'error' }
  }
}

/** File-browser paths are relative to rootPath. Change-list paths are relative to the Git root. */
export async function readPreview({ rootPath, path: rawPath, scope, oldPath }, { signal } = {}) {
  checkAbort(signal)
  if (!SCOPES.has(scope)) throw new GitError('bad-request', '无效的预览 scope')
  const withBefore = scope === 'staged' || scope === 'unstaged'
  if (oldPath !== undefined && !withBefore) throw new GitError('bad-request', '此预览 scope 不接受 oldPath')

  let root = rootPath
  if (scope !== 'working') {
    const result = await gitForPreview(rootPath, ['rev-parse', '--show-toplevel'], signal, { allowFailure: true })
    const topLevel = result.stdout.toString('utf8').replace(/\r?\n$/, '')
    if (result.code !== 0 || result.truncated || !path.isAbsolute(topLevel)) {
      throw new GitError('not-a-repository', '预览需要 Git 工作区')
    }
    root = topLevel
  }
  const relative = relativePreviewPath(root, rawPath, 'path')
  const previous = oldPath === undefined ? relative : relativePreviewPath(root, oldPath, 'oldPath')
  if (oldPath !== undefined && previous === relative) throw new GitError('bad-request', 'oldPath 必须与 path 不同')

  const before = !withBefore ? null : previewSide(
    () => readGitSide(root, previous, scope === 'staged' ? 'head' : 'index', signal), signal)
  const after = previewSide(scope === 'staged'
    ? () => readGitSide(root, relative, 'index', signal)
    : () => readWorktree(root, relative, signal), signal)
  const [beforeRecord, afterRecord] = await Promise.all([before, after])
  return { before: beforeRecord, after: afterRecord }
}

const JAVASCRIPT_MIME = 'text/javascript; charset=utf-8'
const PDF_SUPPORT_ASSETS = {
  standard_fonts: { '.pfb': 'application/octet-stream', '.ttf': 'font/ttf' },
  cmaps: { '.bcmap': 'application/octet-stream' },
  wasm: { '.wasm': 'application/wasm', '.js': JAVASCRIPT_MIME },
  iccs: { '.icc': 'application/vnd.iccprofile' }
}

/** Enumerate package-owned files at registration time. No URL pathname is used for disk lookup. */
export function pdfAssetRoutes(routePathOf) {
  let packageRoot
  try {
    packageRoot = path.dirname(fileURLToPath(import.meta.resolve('pdfjs-dist/package.json')))
  } catch (error) {
    if (error?.code === 'ERR_MODULE_NOT_FOUND') return []
    throw error
  }
  const assets = ['pdf.mjs', 'pdf.worker.mjs'].map((name) => ({ name, file: `build/${name}`, mime: JAVASCRIPT_MIME }))
  for (const [directory, types] of Object.entries(PDF_SUPPORT_ASSETS)) {
    let entries
    try {
      entries = readdirSync(path.join(packageRoot, directory), { withFileTypes: true })
    } catch (error) {
      if (error?.code === 'ENOENT') continue
      throw error
    }
    for (const entry of entries) {
      const mime = types[path.extname(entry.name)]
      if (!mime || !entry.isFile() || !/^[A-Za-z0-9_-]+\.[a-z]+$/.test(entry.name)) continue
      const name = `${directory}/${entry.name}`
      assets.push({ name, file: name, mime })
    }
  }
  return assets.map(({ name, file, mime }) => ({
    path: routePathOf(`preview/${name}`),
    methods: ['GET'],
    requestBody: 'buffered',
    async fetch(request) {
      try {
        const bytes = await readFile(path.join(packageRoot, file), { signal: request.signal })
        return new Response(bytes, {
          headers: {
            'content-type': mime,
            'x-content-type-options': 'nosniff',
            'cache-control': 'private, no-cache'
          }
        })
      } catch (error) {
        return new Response('PDF asset unavailable', { status: error?.code === 'ENOENT' ? 404 : 500 })
      }
    }
  }))
}
