/** Exact single-file ignore rules; no add, commit, push, or forced index removal. */
import { constants } from 'node:fs'
import { lstat, open, realpath, stat } from 'node:fs/promises'
import path from 'node:path'
import { GitError, resolveInside, resolveRepo, runGit } from './git.js'

function cancelled(signal) {
  if (signal?.aborted) throw new GitError('aborted', '操作已取消')
}

async function inspect(repoRoot, relPath, signal) {
  cancelled(signal)
  if (typeof repoRoot !== 'string' || !path.isAbsolute(repoRoot)) throw new GitError('bad-request', '仓库根目录必须是绝对路径')
  if (typeof relPath !== 'string' || relPath === '' || /[\r\n\0]/.test(relPath) || path.isAbsolute(relPath)) {
    throw new GitError('bad-request', '必须提供不含换行或 NUL 的仓库相对文件路径')
  }
  const root = await realpath(repoRoot)
  const repo = await resolveRepo(root)
  cancelled(signal)
  if (repo === null || repo.bare || await realpath(repo.repoRoot) !== root) throw new GitError('not-repository-root', '请选择 Git 工作树的仓库根目录')
  const absolute = resolveInside(root, relPath)
  const relative = path.relative(root, absolute)
  const segments = relative.split(path.sep)
  if (relative === '' || segments.some((part) => part.toLowerCase() === '.git')) throw new GitError('forbidden-path', '不允许忽略 .git 路径')
  if (segments.length === 1 && relative.toLowerCase() === '.gitignore') throw new GitError('forbidden-path', '不能忽略仓库根 .gitignore 自身')
  const resolved = await realpath(absolute).catch((error) => {
    if (error.code === 'ENOENT') return null
    throw error
  })
  if (resolved !== null) {
    resolveInside(root, path.relative(root, resolved))
    if (!(await stat(absolute)).isFile()) throw new GitError('not-a-file', '只能忽略单个文件，不能忽略目录：' + relPath)
  } else {
    // Missing tracked files are legitimate (including staged deletions), but an
    // existing symlink parent must not smuggle a missing path outside the root.
    let parent = path.dirname(absolute)
    while (parent !== root) {
      try { resolveInside(root, path.relative(root, await realpath(parent))); break } catch (error) {
        if (error.code !== 'ENOENT') throw error
        parent = path.dirname(parent)
      }
    }
  }
  const file = segments.join('/')
  const indexed = await runGit(root, ['--literal-pathspecs', 'ls-files', '--cached', '-z', '--', file], { signal })
  const inIndex = indexed.stdout.toString('utf8').split('\0').includes(file)
  let inHead = false
  if (!inIndex) {
    const head = await runGit(root, ['rev-parse', '--verify', '--quiet', 'HEAD'], { signal, allowFailure: true })
    if (head.code === 0) {
      const listing = await runGit(root, ['--literal-pathspecs', 'ls-tree', '-r', '--name-only', '-z', 'HEAD', '--', file], { signal })
      inHead = listing.stdout.toString('utf8').split('\0').includes(file)
    } else if (head.code !== 1) throw new GitError('git-failed', head.stderr || '无法读取 HEAD', { code: head.code })
  }
  if (resolved === null && !inIndex && !inHead) throw new GitError('not-found', '本地文件不存在且没有跟踪记录：' + relPath)
  return { root, path: file, tracked: inIndex || inHead, inIndex }
}

/** Probe includes HEAD-only paths with a staged deletion and a retained local file. */
export async function probeIgnoreFile(repoRoot, relPath, { signal } = {}) {
  const result = await inspect(repoRoot, relPath, signal)
  return { path: result.path, tracked: result.tracked }
}

function exactRule(file) {
  return '/' + file.replace(/[\\*?\[\]!# ]/g, (character) => '\\' + character)
}

async function ignoreHandle(root) {
  const target = resolveInside(root, '.gitignore')
  let before
  try { before = await lstat(target) } catch (error) { if (error.code !== 'ENOENT') throw error }
  if (before?.isSymbolicLink()) throw new GitError('unsafe-ignore-file', '.gitignore 是符号链接，拒绝跟随链接写入')
  if (before && !before.isFile()) throw new GitError('unsafe-ignore-file', '.gitignore 不是普通文件')
  const flags = before ? constants.O_RDWR | (constants.O_NOFOLLOW ?? 0) : constants.O_RDWR | constants.O_CREAT | constants.O_EXCL
  const handle = await open(target, flags, 0o666)
  try {
    const current = await lstat(target)
    const opened = await handle.stat()
    if (current.isSymbolicLink() || !opened.isFile() || current.ino !== opened.ino || current.dev !== opened.dev || (before && (before.ino !== opened.ino || before.dev !== opened.dev))) {
      throw new GitError('unsafe-ignore-file', '.gitignore 在操作期间发生变化，请重试')
    }
    return handle
  } catch (error) { await handle.close(); throw error }
}

const queues = new Map()

export async function ignoreFile(repoRoot, relPath, options = {}) {
  const key = await realpath(repoRoot)
  const previous = queues.get(key) ?? Promise.resolve()
  const operation = previous.catch(() => {}).then(() => applyIgnore(key, relPath, options))
  const settled = operation.catch(() => {})
  queues.set(key, settled)
  try { return await operation } finally { if (queues.get(key) === settled) queues.delete(key) }
}

async function applyIgnore(repoRoot, relPath, { stopTracking = false, signal } = {}) {
  if (typeof stopTracking !== 'boolean') throw new GitError('bad-request', 'stopTracking 必须是布尔值')
  const item = await inspect(repoRoot, relPath, signal)
  const rule = exactRule(item.path)
  // Let Git's own index safety check reject a unique staged snapshot; never pass -f.
  const removeArgs = ['--literal-pathspecs', 'rm', '--cached', '--', item.path]
  if (stopTracking && item.inIndex) {
    const check = await runGit(item.root, ['--literal-pathspecs', 'rm', '--cached', '--dry-run', '--', item.path], { signal, allowFailure: true })
    if (check.code !== 0) throw new GitError('stop-tracking-conflict', '无法停止跟踪：暂存内容与 HEAD 和本地文件不一致，或索引不可修改；请先处理暂存内容后重试。', { code: check.code, stderr: check.stderr })
  }
  cancelled(signal)
  const handle = await ignoreHandle(item.root)
  try {
    const original = await handle.readFile()
    const text = original.toString('utf8')
    if (original.includes(0)) throw new GitError('unsafe-ignore-file', '.gitignore 含 NUL，拒绝修改')
    const lines = text.replace(/^\uFEFF/, '').split(/\r?\n/)
    // A later negation may cancel an earlier identical rule. Only reuse it when
    // Git confirms the current rule set actually ignores this exact path.
    let exists = lines.includes(rule)
    if (exists) {
      const effective = await runGit(item.root, ['check-ignore', '--no-index', '--quiet', '--', item.path], { signal, allowFailure: true })
      if (effective.code !== 0 && effective.code !== 1) throw new GitError('git-failed', effective.stderr || '无法检查忽略规则', { code: effective.code })
      exists = effective.code === 0
    }
    const eol = text.includes('\r\n') ? '\r\n' : '\n'
    const suffix = exists ? '' : ((original.length > 0 && !text.endsWith('\n') ? eol : '') + rule + eol)
    cancelled(signal)
    if (suffix !== '') {
      // Compare at an explicit offset: readFile above consumed the handle position.
      const current = Buffer.alloc((await handle.stat()).size)
      await handle.read(current, 0, current.length, 0)
      if (!current.equals(original)) throw new GitError('ignore-conflict', '.gitignore 已被其它程序修改，请重试；尚未停止跟踪')
      try {
        const bytes = Buffer.from(suffix)
        let offset = 0
        while (offset < bytes.length) {
          const written = await handle.write(bytes, offset, bytes.length - offset, original.length + offset)
          if (written.bytesWritten === 0) throw new Error('写入 .gitignore 未取得进展')
          offset += written.bytesWritten
        }
      } catch (error) {
        throw new GitError('ignore-write-failed', '写入 .gitignore 失败，尚未停止跟踪，请检查文件后重试：' + rule, {
          path: item.path, stoppedTracking: false, rule, ignoreFile: '.gitignore', cause: error.message
        })
      }
    }
    const effective = await runGit(item.root, ['check-ignore', '--no-index', '--quiet', '--', item.path], { signal, allowFailure: true })
    if (effective.code !== 0 && effective.code !== 1) throw new GitError('git-failed', '规则已写入，但无法验证忽略效果，尚未停止跟踪：' + effective.stderr, { code: effective.code })
    if (effective.code === 1) throw new GitError('ignore-rule-ineffective', '规则已写入根 .gitignore，但被其它忽略规则覆盖，尚未停止跟踪。请检查子目录的 .gitignore：' + item.path, { path: item.path, rule, stoppedTracking: false })
    if (stopTracking && item.inIndex) {
      try { await runGit(item.root, removeArgs, { signal }) } catch (error) {
        if (error.code === 'aborted') throw error
        throw new GitError('stop-tracking-conflict', '忽略规则已写入，但无法安全停止跟踪，暂存内容已保留：' + error.message, error.details)
      }
    }
    return { path: item.path, tracked: item.tracked, stoppedTracking: stopTracking && item.tracked, rule, ignoreFile: '.gitignore' }
  } finally { await handle.close() }
}
