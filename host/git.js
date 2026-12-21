/**
 * host/git.js —— Git 引擎
 *
 * 设计原则：
 *  1. 只用 node 内置模块，不依赖任何 DSH 包，因此可以脱离 DSH 单独跑测试。
 *  2. 写操作只有两处，且都是显式的：保存文件内容、暂存/取消暂存单个路径。
 *     不做 commit / checkout / reset / push / stash。
 *  3. 所有子进程都有超时、输出上限、可取消；错误一律抛 GitError（带 code）。
 *  4. 路径解析统一走 resolveInside()，拒绝逃逸出仓库根。
 */
import { spawn } from 'node:child_process'
import { existsSync } from 'node:fs'
import { createHash, randomUUID } from 'node:crypto'
import { mkdir, readdir, readFile, realpath, rename, stat, unlink, writeFile } from 'node:fs/promises'
import path from 'node:path'

export const DEFAULT_TIMEOUT_MS = 15_000
const DIFF_TIMEOUT_MS = 30_000
const MAX_GIT_OUTPUT = 16 * 1024 * 1024
const MAX_TEXT_FILE_BYTES = 1024 * 1024

/** 错误详情里保留的 git 输出上限：够看清原因，又不会把信封撑爆。 */
const DETAIL_LIMIT = 4000
const MAX_TREE_ENTRIES = 2000

/** 与 git 交互时的统一错误类型。 */
export class GitError extends Error {
  constructor(code, message, details = {}) {
    super(message)
    this.name = 'GitError'
    this.code = code
    this.details = details
  }
}

// ---------------------------------------------------------------------------
// 子进程执行
// ---------------------------------------------------------------------------

const GIT_ENV_OVERRIDES = {
  GIT_OPTIONAL_LOCKS: '0',
  GIT_TERMINAL_PROMPT: '0',
  GIT_PAGER: 'cat',
  GIT_ASKPASS: '',
  GIT_EDITOR: '',
  LC_ALL: 'C',
  LANG: 'C'
}

/** 命令前缀：关闭引号转义、颜色、分页，保证输出可解析。 */
const BASE_ARGS = [
  '-c', 'core.quotepath=false',
  '-c', 'color.ui=false',
  '-c', 'core.pager=cat',
  '-c', 'advice.detachedHead=false',
  '-c', 'diff.noprefix=false',
  '--no-pager'
]

/**
 * 运行 git 子进程。
 * @returns {Promise<{stdout: Buffer, stderr: string, code: number, truncated: boolean}>}
 */
export function runGit(cwd, args, options = {}) {
  const {
    timeoutMs = DEFAULT_TIMEOUT_MS,
    maxOutput = MAX_GIT_OUTPUT,
    signal,
    allowFailure = false,
    input,
    discoveryCeiling
  } = options

  if (signal?.aborted) {
    return Promise.reject(new GitError('aborted', '操作已取消'))
  }

  const env = { ...process.env, ...GIT_ENV_OVERRIDES }
  if (typeof discoveryCeiling === 'string' || discoveryCeiling === null) {
    // 严格探测不能被调用进程的其他工作树覆盖。
    for (const key of Object.keys(env)) {
      const name = process.platform === 'win32' ? key.toUpperCase() : key
      if (['GIT_DIR', 'GIT_WORK_TREE', 'GIT_COMMON_DIR', 'GIT_CEILING_DIRECTORIES'].includes(name)) delete env[key]
    }
    if (discoveryCeiling !== null) env.GIT_CEILING_DIRECTORIES = discoveryCeiling
  }

  return new Promise((resolve, reject) => {
    let child
    try {
      child = spawn('git', [...BASE_ARGS, ...args], {
        cwd,
        env,
        windowsHide: true,
        stdio: [input === undefined ? 'ignore' : 'pipe', 'pipe', 'pipe']
      })
    } catch (error) {
      reject(new GitError('git-missing', '无法启动 git 进程：' + error.message))
      return
    }

    const outChunks = []
    const errChunks = []
    let outBytes = 0
    let errBytes = 0
    let truncated = false
    let settled = false

    const finish = (fn, value) => {
      if (settled) return
      settled = true
      cleanup()
      fn(value)
    }

    const timer = setTimeout(() => {
      try { child.kill('SIGKILL') } catch { /* ignore */ }
      finish(reject, new GitError('timeout', `git ${args[0]} 超时（${timeoutMs}ms）`, { args }))
    }, timeoutMs)
    timer.unref?.()

    const onAbort = () => {
      try { child.kill('SIGKILL') } catch { /* ignore */ }
      finish(reject, new GitError('aborted', '操作已取消', { args }))
    }
    signal?.addEventListener('abort', onAbort, { once: true })

    function cleanup() {
      clearTimeout(timer)
      signal?.removeEventListener('abort', onAbort)
    }

    child.stdout.on('data', (chunk) => {
      if (outBytes >= maxOutput) { truncated = true; return }
      outBytes += chunk.length
      if (outBytes > maxOutput) {
        truncated = true
        outChunks.push(chunk.subarray(0, Math.max(0, chunk.length - (outBytes - maxOutput))))
        return
      }
      outChunks.push(chunk)
    })
    child.stderr.on('data', (chunk) => {
      if (errBytes >= 256 * 1024) return
      errBytes += chunk.length
      errChunks.push(chunk)
    })

    child.on('error', (error) => {
      if (error && error.code === 'ENOENT') {
        finish(reject, new GitError('git-missing', '系统里找不到 git 可执行文件'))
        return
      }
      finish(reject, new GitError('spawn-failed', error.message, { args: redactArgs(args) }))
    })

    child.on('close', (code) => {
      const stdout = Buffer.concat(outChunks)
      const stderr = Buffer.concat(errChunks).toString('utf8').trim()
      if (code === 0 || allowFailure) {
        finish(resolve, { stdout, stderr, code: code ?? -1, truncated })
        return
      }
      // git 把诊断写在哪个流并不固定（commit 的 "nothing to commit"、hook 的 echo 都在 stdout，
      // fatal 类在 stderr）。失败报告就是「两段输出」，不挑其中一个代替另一个。
      const stdoutText = stdout.toString('utf8').trim()
      const reason = [stderr, stdoutText].filter((part) => part !== '').join('\n').slice(0, DETAIL_LIMIT)
      // 这里不做任何错误码再分类：仓库语义由调用方（resolveRepo / notARepositoryError）判定，
      // 进程封装层只负责把 git 说过的话原样带上去。
      finish(reject, new GitError(
        'git-failed',
        reason === '' ? `git ${args[0]} 以退出码 ${code} 结束` : reason,
        { args: redactArgs(args), code, stderr, stdout: stdoutText.slice(0, DETAIL_LIMIT) }
      ))
    })

    if (input !== undefined) {
      try {
        child.stdin.end(input)
      } catch { /* ignore */ }
    }
  })
}

/**
 * git 的 stdout 对路径是原始字节；这里做宽松 utf8 解码。
 * 不走 TextDecoder('utf-8', {fatal:true})，避免个别非 utf8 文件名整段失败。
 */
function decodeGitOutput(buffer) {
  return buffer.toString('utf8')
}

/**
 * 报错里不能出现凭据。
 *
 * 深度审阅 / 克隆用 `-c http.extraHeader=Authorization: Basic <token>` 传凭据，
 * 而 GitError.details.args 会原样回给客户端（还会写进日志）—— 一条失败命令就把令牌抄进 DevTools。
 * 这里只对凭据那一个参数打码，其余参数照留（排错仍然需要看命令行）。
 */
function redactArgs(args) {
  const list = Array.isArray(args) ? args : []
  return list.map((arg) => (typeof arg === 'string' && arg.toLowerCase().startsWith('http.extraheader=')
    ? 'http.extraHeader=***'
    : arg))
}

// ---------------------------------------------------------------------------
// 仓库探测
// ---------------------------------------------------------------------------

/** 目录本身（或祖先）是否是 git 工作树；是则返回仓库根。 */
export async function resolveRepo(dir, { exact = false } = {}) {
  if (!dir || !existsSync(dir)) return null
  try {
    const cwd = exact ? await realpathOrNull(dir) : dir
    if (cwd === null) return null
    const parent = exact ? path.dirname(cwd) : undefined
    // Git 的 ceiling 变量不能表示含列表分隔符的目录；此时仍校验真实工作树是否匹配。
    const discoveryCeiling = parent?.includes(path.delimiter) ? null : parent
    const { stdout } = await runGit(cwd, ['rev-parse', '--show-toplevel', '--absolute-git-dir', '--is-inside-work-tree'], { discoveryCeiling })
    const lines = stdout.toString('utf8').split('\n').map((l) => l.trim()).filter(Boolean)
    const insideWorkTree = lines[2] === 'true'
    if (!insideWorkTree) {
      return exact ? null : { repoRoot: lines[0] || null, gitDir: lines[1] || null, bare: true }
    }
    if (exact && path.relative(cwd, lines[0]) !== '') {
      // core.worktree 等配置仍可能指向其他目录；只接受当前探测项。
      const reported = await realpathOrNull(lines[0])
      if (reported === null || path.relative(cwd, reported) !== '') return null
    }
    return { repoRoot: normalizeSlashes(lines[0]), gitDir: normalizeSlashes(lines[1]), bare: false }
  } catch {
    return null
  }
}

/** 目录内部是否有 .git（目录或 gitfile），不向上找祖先。 */
export function hasOwnGitDir(dir) {
  try {
    return existsSync(path.join(dir, '.git'))
  } catch {
    return false
  }
}

/** 读取当前 HEAD / 分支 / upstream / ahead-behind。 */
export async function readHead(repoRoot) {
  let branch = null
  let detached = false
  let head = null
  try {
    const symbolic = await runGit(repoRoot, ['symbolic-ref', '--short', '-q', 'HEAD'], { allowFailure: true })
    if (symbolic.code === 0) branch = symbolic.stdout.toString('utf8').trim()
    else detached = true
  } catch { /* ignore */ }

  try {
    const rev = await runGit(repoRoot, ['rev-parse', '--short', 'HEAD'], { allowFailure: true })
    if (rev.code === 0) head = rev.stdout.toString('utf8').trim()
  } catch { /* ignore */ }

  let upstream = null
  let ahead = 0
  let behind = 0
  if (branch) {
    try {
      const up = await runGit(repoRoot, ['rev-parse', '--abbrev-ref', '--symbolic-full-name', '@{upstream}'], { allowFailure: true })
      if (up.code === 0) {
        upstream = up.stdout.toString('utf8').trim()
        const counts = await runGit(repoRoot, ['rev-list', '--count', '--left-right', '@{upstream}...HEAD'], { allowFailure: true })
        if (counts.code === 0) {
          const [left, right] = counts.stdout.toString('utf8').trim().split(/\s+/)
          behind = Number.parseInt(left, 10) || 0
          ahead = Number.parseInt(right, 10) || 0
        }
      }
    } catch { /* ignore */ }
  }

  return { branch, detached, head, upstream, ahead, behind }
}

// ---------------------------------------------------------------------------
// status
// ---------------------------------------------------------------------------

const SKIP_ALWAYS_DISPLAY = new Set(['.git'])

/**
 * 工作区条目：`git status --porcelain=v2 -z` 解析后过滤掉「永远不显示」的路径。
 *
 * 单独抽出来是因为有两个消费者：`status` 端点要完整条目（含行数统计），
 * `branches/list` 的 state 只要计数。两边共用同一份解析，避免出现第二套 porcelain 解释。
 *
 * @returns {Promise<{files: FileEntry[], truncated: boolean}>}
 */
async function readWorkingEntries(repoRoot, signal) {
  const result = await runGit(repoRoot, [
    'status',
    '--porcelain=v2',
    '-z',
    '--untracked-files=all',
    '--find-renames',
    '--ignored=no'
  ], { signal })

  const files = []
  for (const entry of parsePorcelainV2(result.stdout.toString('utf8'))) {
    if (!entry.path || SKIP_ALWAYS_DISPLAY.has(entry.path)) continue
    if (entry.ignored) continue
    files.push(entry)
  }
  files.sort((a, b) => naturalCompare(a.path, b.path))
  return { files, truncated: result.truncated }
}

/** 按条目算计数（`status` 与分支菜单的 state 同形）。 */
function countStatus(files) {
  const counts = { total: files.length, staged: 0, unstaged: 0, untracked: 0, conflicted: 0 }
  for (const file of files) {
    if (file.conflicted) counts.conflicted += 1
    if (file.untracked) counts.untracked += 1
    if (file.staged) counts.staged += 1
    if (file.unstaged) counts.unstaged += 1
  }
  return counts
}

/**
 * 读取工作区状态。
 *
 * `sync` 回答「本地这条分支与远端同名分支现在是什么关系」。它是**一个状态**，不是布尔：
 *   unknown       无从判断（没有 origin / 游离 HEAD / 空仓库）
 *   never-pushed  本地没有对应的远端引用，也没记录过上游 —— 从没推过
 *   remote-deleted 本地还留着上游配置，但远端引用没了 —— 推过，后来被删了（PR 合并后删分支是常态）
 *   synced        HEAD 与远端引用一致
 *   ahead         本地有远端没有的提交（要推）
 *   behind        远端有本地没有的提交（要拉，不是要推）
 *   diverged      两边都有对方没有的提交（先拉取/合并，不能直接推）
 *
 * 为什么必须区分：`ahead` 和 `never-pushed` 该提示「去推送」，而 `remote-deleted` 不能 ——
 * 对已合并删除的分支再推一次会把远端分支重新建出来；`behind` 更不该提示推送。
 * 判据是远端跟踪引用的差集，而不是「有没有 upstream」：`git push origin x`（不带 -u）
 * 推成功了也没有 upstream，那时不该提示去推。
 *
 * @returns {{ repoRoot, head: object, sync: object, files: FileEntry[], counts: object, truncated: boolean }}
 */
export async function readStatus(repoRoot, options = {}) {
  const { withLineCounts = true, signal } = options
  const [head, remoteUrl, entries, gitDir] = await Promise.all([
    readHead(repoRoot),
    readRemoteUrl(repoRoot, { signal }),
    readWorkingEntries(repoRoot, signal),
    readGitDir(repoRoot, signal)
  ])
  const { files, truncated } = entries

  // 已跟踪文件用两次批量 numstat；仓库较大时也保留逐文件统计。
  if (withLineCounts && files.length > 0) {
    await attachLineCounts(repoRoot, files, signal)
  }

  const sync = remoteUrl === null || head.branch === null || head.head === null
    ? { state: 'unknown', ahead: 0, behind: 0 }
    : await remoteSyncState(repoRoot, head.branch, 'origin', { signal })

  return {
    repoRoot,
    ...head,
    remoteUrl,
    sync,
    inProgress: readInProgress(gitDir),
    files,
    counts: countStatus(files),
    truncated
  }
}

/**
 * 一批工作区条目的「代码量」：增删行数与二进制文件数。
 *
 * 只统计已知行数的文件（`adds/dels === -1` 表示平台没给数字，不编 0 去糊弄读者）。
 */
export function summarizeFiles(files) {
  let adds = 0
  let dels = 0
  let binary = 0
  for (const file of files) {
    if (file.binary === true) {
      binary += 1
      continue
    }
    if (file.untracked) {
      if (file.adds > 0) adds += file.adds
      if (file.dels > 0) dels += file.dels
      continue
    }
    if (file.unstagedStats?.adds > 0) adds += file.unstagedStats.adds
    if (file.unstagedStats?.dels > 0) dels += file.unstagedStats.dels
  }
  return { adds, dels, binary }
}

/**
 * 给「储存库」列表用的轻量汇总：只要文件数与增删行数。
 *
 * 与 `readStatus` 共用同一套 porcelain 解析与行数统计，但**不读 HEAD / 远端 / sync** ——
 * 列表会在每次刷新时对每个仓库各查一次，多出来的 git 调用纯属浪费。
 */
export async function readStatusSummary(repoRoot, options = {}) {
  const { signal } = options
  const { files, truncated } = await readWorkingEntries(repoRoot, signal)
  await attachLineCounts(repoRoot, files, signal)
  return { counts: countStatus(files), ...summarizeFiles(files), truncated }
}

/** 仓库的 git 目录（工作树里的 .git，或裸仓库本身）。 */
async function readGitDir(repoRoot, signal) {
  const result = await runGit(repoRoot, ['rev-parse', '--absolute-git-dir'], { signal })
  return result.stdout.toString('utf8').trim()
}

/**
 * 有没有「多步操作」正在进行中。
 *
 * 只读标记文件，不调 git：`switch` 在 merge / rebase / cherry-pick / revert / am 进行中
 * 一律 `fatal: cannot switch branch while ...`（实测），而 `branch` 不受限。
 * 所以这个结果决定「创建时能不能切换」，必须在动手前就知道，而不是靠解析错误文本。
 *
 * @returns {null | 'merge' | 'rebase' | 'cherry-pick' | 'revert'}
 */
function readInProgress(gitDir) {
  if (typeof gitDir !== 'string' || gitDir === '') {
    throw new GitError('bad-request', '缺少 gitDir')
  }
  const has = (name) => existsSync(path.join(gitDir, name))
  if (has('MERGE_HEAD')) return 'merge'
  if (has('rebase-merge') || has('rebase-apply')) return 'rebase'
  if (has('CHERRY_PICK_HEAD') || has('sequencer')) return 'cherry-pick'
  if (has('REVERT_HEAD')) return 'revert'
  return null
}

/**
 * 分支菜单需要的仓库现状：HEAD 是哪、有没有多步操作、工作区脏到什么程度。
 *
 * 与 `status` 的区别只有一个：不做行数统计（菜单不要 diff 规模，只要计数）。
 */
export async function readBranchState(repoRoot, options = {}) {
  const { signal } = options
  const [head, gitDir, entries] = await Promise.all([
    readHead(repoRoot),
    readGitDir(repoRoot, signal),
    readWorkingEntries(repoRoot, signal)
  ])
  return {
    head: head.head,
    detached: head.detached === true,
    unborn: head.head === null,
    inProgress: readInProgress(gitDir),
    dirty: countStatus(entries.files)
  }
}

/**
 * 解析 `git status --porcelain=v2 -z`。
 * 行格式（\0 分隔的 token 流）：
 *   1 <XY> <sub> <mH> <mI> <mW> <hH> <hI> <path>
 *   2 <XY> <sub> <mH> <mI> <mW> <hH> <hI> <X><score> <path>\0<origPath>
 *   u <XY> <sub> <m1> <m2> <m3> <mW> <h1> <h2> <h3> <path>
 *   ? <path>
 *   ! <path>
 */
export function parsePorcelainV2(text) {
  const tokens = text.split('\u0000')
  const out = []
  for (let i = 0; i < tokens.length; i += 1) {
    const token = tokens[i]
    if (!token) continue
    const kind = token[0]
    if (kind === '\n' || kind === '\r') continue

    if (kind === '?') {
      const p = token.slice(2)
      if (!p) continue
      out.push(makeEntry(p, { untracked: true, status: '?', index: '.', worktree: '?' }))
      continue
    }
    if (kind === '!') {
      const p = token.slice(2)
      if (!p) continue
      out.push(makeEntry(p, { ignored: true, status: '!', index: '!', worktree: '!' }))
      continue
    }
    if (kind === '1') {
      const parts = token.split(' ')
      if (parts.length < 9) continue
      const xy = parts[1] || '..'
      const p = parts.slice(8).join(' ')
      out.push(makeEntry(p, { index: xy[0], worktree: xy[1] }))
      continue
    }
    if (kind === '2') {
      const parts = token.split(' ')
      if (parts.length < 10) continue
      const xy = parts[1] || '..'
      const p = parts.slice(9).join(' ')
      const oldPath = tokens[i + 1] || null
      i += 1
      const entry = makeEntry(p, { index: xy[0], worktree: xy[1] })
      if (oldPath) entry.oldPath = oldPath
      out.push(entry)
      continue
    }
    if (kind === 'u') {
      const parts = token.split(' ')
      if (parts.length < 11) continue
      const xy = parts[1] || 'UU'
      const p = parts.slice(10).join(' ')
      out.push(makeEntry(p, { index: xy[0], worktree: xy[1], conflicted: true }))
      continue
    }
    // 未知行：忽略
  }
  return out
}

const STATUS_RANK = { M: 5, A: 4, D: 3, R: 2, C: 2, T: 1, U: 6, '?': 0 }

function normalizeStatusCode(char) {
  if (!char || char === '.' || char === ' ') return '.'
  return char
}

function makeEntry(p, raw) {
  const index = normalizeStatusCode(raw.index)
  const worktree = normalizeStatusCode(raw.worktree)
  const staged = index !== '.'
  const unstaged = worktree !== '.' && worktree !== '?'
  const untracked = raw.untracked === true

  let status = '.'
  if (raw.conflicted) status = 'U'
  else if (untracked) status = '?'
  else {
    const candidates = [index, worktree].filter((c) => c !== '.')
    candidates.sort((a, b) => (STATUS_RANK[b] ?? 0) - (STATUS_RANK[a] ?? 0))
    status = candidates[0] ?? '.'
  }

  return {
    path: p,
    status,
    index,
    worktree,
    staged,
    unstaged,
    untracked,
    conflicted: raw.conflicted === true,
    ignored: raw.ignored === true,
    adds: -1,
    dels: -1,
    binary: false
  }
}

/** 用 numstat 补上增删行数；失败静默（面板不显示 counts 而已）。 */
async function attachLineCounts(repoRoot, files, signal) {
  const byPath = new Map()
  for (const file of files) byPath.set(file.path, file)

  try {
    const [unstaged, staged] = await Promise.all([
      numstat(repoRoot, ['diff', '--numstat', '-z', '--no-color', '--no-ext-diff'], signal),
      numstat(repoRoot, ['diff', '--cached', '--numstat', '-z', '--no-color', '--no-ext-diff'], signal)
    ])
    applyNumstat(byPath, unstaged, false)
    applyNumstat(byPath, staged, true)
  } catch { /* ignore */ }

  // 未跟踪文件：限制并发而非文件总数，避免第 41 个文件开始丢失统计。
  const untracked = files.filter((file) => file.untracked)
  let next = 0
  await Promise.all(Array.from({ length: Math.min(8, untracked.length) }, async () => {
    while (next < untracked.length) {
      if (signal?.aborted) return
      const file = untracked[next++]
      try {
        const abs = path.join(repoRoot, file.path)
        const info = await stat(abs)
        if (!info.isFile() || info.size > 512 * 1024) continue
        const buffer = await readFile(abs)
        if (buffer.includes(0)) { file.binary = true; continue }
        const text = buffer.toString('utf8')
        file.adds = text.length === 0 ? 0 : text.split('\n').length - (text.endsWith('\n') ? 1 : 0)
        file.dels = 0
      } catch { /* ignore */ }
    }
  }))
}

function applyNumstat(byPath, entries, stagedOnly) {
  for (const item of entries) {
    const file = byPath.get(item.path)
    if (!file) continue
    if (stagedOnly ? !file.staged : !file.unstaged) continue
    file[stagedOnly ? 'stagedStats' : 'unstagedStats'] = {
      adds: item.binary ? -1 : item.adds,
      dels: item.binary ? -1 : item.dels,
      binary: item.binary
    }
    file.binary = file.binary || item.binary
    if (item.binary) continue
    file.adds = Math.max(file.adds, 0) + item.adds
    file.dels = Math.max(file.dels, 0) + item.dels
  }
}

/** 解析 `git diff --numstat -z`；重命名条目把两条路径放在额外 token 里。 */
function parseNumstat(text) {
  const tokens = text.split('\u0000')
  const out = []
  for (let i = 0; i < tokens.length; i += 1) {
    const token = tokens[i]
    if (!token) continue
    const parts = token.split('\t')
    if (parts.length < 2) continue
    const addsRaw = parts[0]
    const delsRaw = parts[1]
    let filePath = parts.slice(2).join('\t')
    if (filePath === '') {
      // 重命名/复制：路径在后续两个 token 中
      const oldPath = tokens[i + 1] ?? ''
      const newPath = tokens[i + 2] ?? ''
      i += 2
      filePath = newPath
      out.push({
        path: filePath,
        oldPath,
        adds: addsRaw === '-' ? 0 : Number.parseInt(addsRaw, 10) || 0,
        dels: delsRaw === '-' ? 0 : Number.parseInt(delsRaw, 10) || 0,
        binary: addsRaw === '-' || delsRaw === '-'
      })
      continue
    }
    out.push({
      path: filePath,
      adds: addsRaw === '-' ? 0 : Number.parseInt(addsRaw, 10) || 0,
      dels: delsRaw === '-' ? 0 : Number.parseInt(delsRaw, 10) || 0,
      binary: addsRaw === '-' || delsRaw === '-'
    })
  }
  return out
}

async function numstat(repoRoot, args, signal) {
  const result = await runGit(repoRoot, args, { signal, allowFailure: true })
  if (result.code !== 0) return []
  return parseNumstat(result.stdout.toString('utf8'))
}

// ---------------------------------------------------------------------------
// diff
// ---------------------------------------------------------------------------

/**
 * 单文件 diff。
 * @param {string} repoRoot
 * @param {string} relPath 相对仓库根、正斜杠
 * @param {{staged?:boolean, contextLines?:number, ignoreWhitespace?:boolean, untracked?:boolean, signal?:AbortSignal}} options
 */
export async function readDiff(repoRoot, relPath, options = {}) {
  const {
    staged = false,
    contextLines = 3,
    ignoreWhitespace = false,
    untracked = false,
    signal
  } = options

  const abs = resolveInside(repoRoot, relPath)

  if (untracked) {
    return synthesizeNewFileDiff(abs, relPath, signal)
  }

  const args = ['diff', '--no-color', '--no-ext-diff', '--no-textconv', `-U${clampInt(contextLines, 0, 200, 3)}`]
  if (staged) args.push('--cached')
  if (ignoreWhitespace) args.push('-w')
  args.push('--', relPath)

  let result
  try {
    result = await runGit(repoRoot, args, { signal, timeoutMs: DIFF_TIMEOUT_MS })
  } catch (error) {
    if (error instanceof GitError && error.code === 'aborted') throw error
    return { kind: 'error', hunks: [], stats: { adds: 0, dels: 0 }, message: error.message }
  }

  const text = result.stdout.toString('utf8')
  if (result.truncated) {
    return { kind: 'oversized', hunks: [], stats: { adds: 0, dels: 0 }, message: '差异内容过大，已截断' }
  }
  if (/^GIT binary patch$/m.test(text) || /^Binary files /m.test(text)) {
    return { kind: 'binary', hunks: [], stats: { adds: 0, dels: 0 }, message: '二进制文件，无法显示文本差异' }
  }

  const parsed = parseUnifiedDiff(text)
  if (parsed.hunks.length === 0) {
    const head = await readHead(repoRoot)
    return {
      kind: parsed.isSubmodule ? 'submodule' : 'empty',
      hunks: [],
      stats: { adds: 0, dels: 0 },
      newFile: parsed.newFile,
      message: parsed.isSubmodule ? '子模块指向变更（内部改动需进入子仓库查看）' : undefined,
      head
    }
  }

  return {
    kind: 'text',
    hunks: parsed.hunks,
    stats: parsed.stats,
    language: languageForPath(relPath),
    newFile: parsed.newFile,
    oldPath: parsed.oldPath,
    newPath: parsed.newPath,
    modeOnly: parsed.modeOnly,
    renameOnly: parsed.renameOnly
  }
}

/** 未跟踪/新增文件 → 整篇都是新增行的伪 diff。 */
async function synthesizeNewFileDiff(abs, relPath, signal) {
  if (signal?.aborted) throw new GitError('aborted', '操作已取消')
  let info
  try {
    info = await stat(abs)
  } catch {
    return { kind: 'empty', hunks: [], stats: { adds: 0, dels: 0 }, message: '文件不存在' }
  }
  if (info.isDirectory()) {
    return { kind: 'directory', hunks: [], stats: { adds: 0, dels: 0 }, message: '这是一个目录' }
  }
  if (info.size > MAX_TEXT_FILE_BYTES) {
    return { kind: 'oversized', hunks: [], stats: { adds: 0, dels: 0 }, message: '文件过大，未生成差异' }
  }
  const buffer = await readFile(abs)
  if (looksBinary(buffer)) {
    return { kind: 'binary', hunks: [], stats: { adds: 0, dels: 0 }, message: '二进制文件，无法显示文本差异' }
  }
  const text = stripBom(buffer.toString('utf8'))
  const rawLines = text === '' ? [] : text.split('\n')
  if (text.endsWith('\n')) rawLines.pop()
  const lines = rawLines.map((line, index) => ({
    kind: 'add',
    oldLine: undefined,
    newLine: index + 1,
    text: stripTrailingCr(line)
  }))
  return {
    kind: 'text',
    hunks: lines.length === 0 ? [] : [{
      header: `@@ -0,0 +1,${lines.length} @@`,
      section: '',
      oldStart: 0,
      oldLines: 0,
      newStart: 1,
      newLines: lines.length,
      lines
    }],
    stats: { adds: lines.length, dels: 0 },
    language: languageForPath(relPath),
    newFile: true
  }
}

const HUNK_RE = /^@@ -(\d+)(?:,(\d+))? \+(\d+)(?:,(\d+))? @@ ?(.*)$/

/** 解析 unified diff 文本为结构化 hunk。 */
export function parseUnifiedDiff(text) {
  const hunks = []
  const stats = { adds: 0, dels: 0 }
  let current = null
  let oldNo = 0
  let newNo = 0
  let isSubmodule = false
  let oldPath = null
  let newPath = null
  let modeOnly = false
  let renameOnly = false
  let newFile = false

  const lines = text.split('\n')
  for (const rawLine of lines) {
    const line = stripTrailingCr(rawLine)

    const hunk = HUNK_RE.exec(line)
    if (hunk) {
      if (current) hunks.push(finalizeHunk(current))
      oldNo = Number.parseInt(hunk[1], 10)
      newNo = Number.parseInt(hunk[3], 10)
      current = {
        header: line,
        section: hunk[5] || '',
        oldStart: oldNo,
        oldLines: hunk[2] === undefined ? 1 : Number.parseInt(hunk[2], 10),
        newStart: newNo,
        newLines: hunk[4] === undefined ? 1 : Number.parseInt(hunk[4], 10),
        lines: []
      }
      continue
    }

    if (line.startsWith('diff --git ')) {
      if (current) { hunks.push(finalizeHunk(current)); current = null }
      const match = /^diff --git a\/(.*) b\/(.*)$/.exec(line)
      if (match) { oldPath = match[1]; newPath = match[2] }
      continue
    }
    if (line.startsWith('Submodule ') || /^\+Subproject commit /m.test(line)) {
      isSubmodule = true
      continue
    }
    if (line.startsWith('old mode ') || line.startsWith('new mode ')) { modeOnly = true; continue }
    if (line.startsWith('similarity index ') || line.startsWith('rename from ') || line.startsWith('rename to ')) {
      renameOnly = true
      continue
    }
    if (line.startsWith('new file mode ')) { newFile = true; continue }
    if (line.startsWith('index ') || (!current && (line.startsWith('--- ') || line.startsWith('+++ ')))
      || line.startsWith('deleted file mode ')
      || line.startsWith('Binary files ') || line.startsWith('Submodule ')
      || line.startsWith('literal ') || line.startsWith('delta ')) {
      continue
    }

    if (!current) continue
    if (line === '') continue

    const marker = line[0]
    if (marker === '\\') {
      const previous = current.lines[current.lines.length - 1]
      if (previous) previous.kind = previous.kind === 'add' || previous.kind === 'del' ? previous.kind : 'ctx'
      if (previous) previous.noNewline = true
      continue
    }
    if (marker === ' ') {
      current.lines.push({ kind: 'ctx', oldLine: oldNo, newLine: newNo, text: line.slice(1) })
      oldNo += 1
      newNo += 1
      continue
    }
    if (marker === '+') {
      current.lines.push({ kind: 'add', oldLine: undefined, newLine: newNo, text: line.slice(1) })
      newNo += 1
      stats.adds += 1
      continue
    }
    if (marker === '-') {
      current.lines.push({ kind: 'del', oldLine: oldNo, newLine: undefined, text: line.slice(1) })
      oldNo += 1
      stats.dels += 1
      continue
    }
    // 已知 marker 之外的文本：当作上下文，避免整段解析崩掉
    current.lines.push({ kind: 'ctx', oldLine: oldNo, newLine: newNo, text: line })
    oldNo += 1
    newNo += 1
  }
  if (current) hunks.push(finalizeHunk(current))

  return { hunks, stats, isSubmodule, oldPath, newPath, modeOnly, newFile, renameOnly: renameOnly && hunks.length === 0 }
}

/** 按实际行数校准 hunk 头（git 偶尔省略计数）。 */
function finalizeHunk(hunk) {
  let oldCount = 0
  let newCount = 0
  for (const line of hunk.lines) {
    if (line.kind === 'ctx') { oldCount += 1; newCount += 1 }
    else if (line.kind === 'add') newCount += 1
    else if (line.kind === 'del') oldCount += 1
  }
  if (hunk.oldLines === 0 && oldCount > 0) hunk.oldLines = oldCount
  if (hunk.newLines === 0 && newCount > 0) hunk.newLines = newCount
  return hunk
}

// ---------------------------------------------------------------------------
// 文件读取 / 目录列举
// ---------------------------------------------------------------------------

/** 读取文本文件（浏览模式 / 老版本内容）。 */
export async function readTextFile(absPath, options = {}) {
  const { maxBytes = MAX_TEXT_FILE_BYTES, signal } = options
  if (signal?.aborted) throw new GitError('aborted', '操作已取消')

  let info
  try {
    info = await stat(absPath)
  } catch (error) {
    return { kind: 'missing', size: 0, message: error.code === 'EACCES' ? '没有权限读取该文件' : '文件不存在' }
  }
  if (info.isDirectory()) return { kind: 'directory', size: 0, message: '这是一个目录' }
  if (!info.isFile()) return { kind: 'other', size: 0, message: '不支持预览该类型' }
  if (info.size > maxBytes) {
    return { kind: 'oversized', size: info.size, message: `文件大于 ${Math.round(maxBytes / 1024)} KB，未加载内容` }
  }

  let buffer
  try {
    buffer = await readFile(absPath)
  } catch (error) {
    return { kind: 'error', size: info.size, message: error.code === 'EACCES' ? '没有权限读取该文件' : error.message }
  }
  if (buffer.includes(0)) {
    return { kind: 'binary', size: info.size, message: '二进制文件，无法预览' }
  }

  const rawText = buffer.toString('utf8')
  // 编辑器契约：文本一律 LF 归一（浏览器输入框只承认 \n），换行形式记在 eol 里，保存时还原。
  const text = stripBom(rawText).replace(/\r\n/g, '\n')
  return {
    kind: 'text',
    text,
    size: info.size,
    hash: hashBytes(buffer),
    bom: hasBom(buffer),
    language: languageForPath(absPath),
    eol: detectEol(rawText),
    lines: text.length === 0 ? 0 : text.split('\n').length - (text.endsWith('\n') ? 1 : 0)
  }
}

/** 原始字节的 sha1（保存时的乐观并发校验用）。 */
function hashBytes(buffer) {
  return createHash('sha1').update(buffer).digest('hex')
}

/**
 * 判断文件的换行形式。
 *
 * 只有"全部换行都是 CRLF"才认为该文件是 CRLF；混合换行按 LF 处理（保存后统一成 LF）。
 * 这是一个确定的取舍：逐行保留混合换行需要额外的元数据与还原逻辑，而混合换行文件极罕见。
 */
function detectEol(rawText) {
  let crlf = 0
  let lf = 0
  for (let index = 0; index < rawText.length; index += 1) {
    if (rawText[index] !== '\n') continue
    if (index > 0 && rawText[index - 1] === '\r') crlf += 1
    else lf += 1
  }
  return crlf > 0 && lf === 0 ? 'crlf' : 'lf'
}

/** UTF-8 BOM 判定。 */
function hasBom(buffer) {
  return buffer.length >= 3 && buffer[0] === 0xef && buffer[1] === 0xbb && buffer[2] === 0xbf
}

/**
 * 原子写回文本文件（编辑器保存）。
 *
 * 三条不变量：
 *  1. **不丢别人的改动** —— 保存必须带上"我读到的那份内容"的 sha1，与磁盘当前内容比对；
 *     不一致就抛 `conflict`，由用户显式选择「重新加载」或「覆盖保存」。只有 `force === true`
 *     才跳过校验（那是用户点过覆盖之后的事）。
 *  2. **不产生残文件** —— 同目录临时文件写完再 rename：要么旧内容、要么新内容，不会写一半。
 *  3. **不制造伪 diff** —— 换行（CRLF/LF）与 BOM 按读取时的形式原样还原。
 *
 * @param {string} absPath 绝对路径（已由 resolveInside 校验过在根内）
 * @param {string} text 编辑器内容（统一 `\n`，不含 BOM）
 * @param {{expectedHash?: string|null, force?: boolean, eol?: 'lf'|'crlf', bom?: boolean, signal?: AbortSignal}} options
 * @returns {Promise<{size: number, mtimeMs: number, hash: string}>}
 */
export async function writeTextFile(absPath, text, options = {}) {
  const { expectedHash = null, force = false, eol = 'lf', bom = false, signal } = options
  if (signal?.aborted) throw new GitError('aborted', '操作已取消')

  let info
  try {
    info = await stat(absPath)
  } catch (error) {
    if (error.code === 'ENOENT') throw new GitError('not-found', '文件不存在（可能已被删除或移动）')
    throw new GitError('bad-request', '无法写入该文件：' + error.message)
  }
  if (info.isDirectory()) throw new GitError('not-a-file', '目标是目录，不能作为文件保存')
  if (!info.isFile()) throw new GitError('not-a-file', '不支持写入该类型')

  const current = await readFile(absPath)
  const currentHash = hashBytes(current)
  if (force !== true && currentHash !== expectedHash) {
    throw new GitError('conflict', '文件在磁盘上已被修改，保存会覆盖别人的改动', {
      currentHash,
      expectedHash,
      mtimeMs: info.mtimeMs
    })
  }

  const body = (bom === true ? '\uFEFF' : '') + (eol === 'crlf' ? text.replace(/\n/g, '\r\n') : text)
  const buffer = Buffer.from(body, 'utf8')
  if (buffer.length > MAX_TEXT_FILE_BYTES) {
    throw new GitError('bad-request', `内容大于 ${Math.round(MAX_TEXT_FILE_BYTES / 1024)} KB，拒绝写入`)
  }
  if (signal?.aborted) throw new GitError('aborted', '操作已取消')

  const temp = `${absPath}.dgp-${process.pid}-${randomUUID()}.tmp`
  try {
    await writeFile(temp, buffer, { mode: info.mode & 0o777 })
    await rename(temp, absPath)
  } catch (error) {
    await unlink(temp).catch(() => {})
    throw new GitError('write-failed', '写入失败：' + error.message)
  }

  const after = await stat(absPath)
  return { size: buffer.length, mtimeMs: after.mtimeMs, hash: hashBytes(buffer) }
}

/** 列举目录的直接子项。 */
export async function listDirectory(absPath, options = {}) {
  const { limit = MAX_TREE_ENTRIES, signal, showHidden = true } = options
  if (signal?.aborted) throw new GitError('aborted', '操作已取消')
  let dirents
  try {
    dirents = await readdir(absPath, { withFileTypes: true })
  } catch (error) {
    const code = error.code === 'ENOENT' ? 'not-found' : error.code === 'EACCES' ? 'no-permission' : 'list-failed'
    throw new GitError(code, error.code === 'EACCES' ? '没有权限读取该目录' : '无法读取目录：' + error.message)
  }

  const entries = []
  let truncated = false
  for (const dirent of dirents) {
    if (!showHidden && dirent.name.startsWith('.')) continue
    if (entries.length >= limit) { truncated = true; break }
    const type = dirent.isDirectory() ? 'dir' : dirent.isFile() ? 'file' : 'other'
    entries.push({ name: dirent.name, type })
  }
  entries.sort((a, b) => {
    if (a.type !== b.type) return a.type === 'dir' ? -1 : 1
    return naturalCompare(a.name, b.name)
  })
  return { entries, truncated }
}

// ---------------------------------------------------------------------------
// 仓库发现（形态②：项目内多个仓库）
// ---------------------------------------------------------------------------

/**
 * 不参与自动扫描的目录名：依赖与构建/缓存产物。
 *
 * 只放「里面不可能有工作树」的目录。`vendor` / `third_party` 故意不在里面 ——
 * 依赖以仓库形态检出的情况正需要被找到。
 */
const SKIP_DIRS = new Set([
  '.git', 'node_modules', '.pnpm', '.venv', 'venv', '__pycache__', 'site-packages',
  'dist', 'build', 'out', 'target', 'obj', 'bin', 'coverage',
  '.next', '.nuxt', '.svelte-kit', '.cache', '.turbo', '.gradle', '.idea', '.vs',
  '.terraform', '.tox'
])

async function statOrNull(target) {
  try {
    return await stat(target)
  } catch {
    return null
  }
}

async function realpathOrNull(target) {
  try {
    return await realpath(target)
  } catch {
    return null
  }
}

/**
 * 路径本身或其后代（不把 `foo` 误当作 `foobar` 的父目录）。
 * Windows 的 path.relative 自动忽略大小写和分隔符差异。
 */
function sameOrBelow(parent, candidate) {
  const relative = path.relative(parent, candidate)
  return relative !== '..' && !relative.startsWith(`..${path.sep}`) && !path.isAbsolute(relative)
}

/**
 * 只探测项目目录与直接子目录里是否有自己的 `.git`（目录或 gitfile）。
 * 根本身有 `.git` 也会列举它的直接子目录；不会列举任何子目录的内容。
 * 联接 / 符号链接可以是直接子项，仍跳过指回项目或其上级的链接。
 *
 * @param {string} projectRoot
 * @param {{maxRepos?:number, maxDirs?:number, includeRoot?:boolean, ignoredPaths?:string[]}} options
 * @returns {Promise<{repos: Array<{path:string, depth:number}>, truncated: boolean, scanned: number}>}
 */
export async function discoverRepos(projectRoot, options = {}) {
  const { maxRepos = 24, maxDirs = 8000, includeRoot = true, ignoredPaths = [] } = options
  const repos = []
  const root = path.resolve(projectRoot)
  const rules = ignoredPaths.filter((value) => typeof value === 'string' && value.trim() !== '')
    .map((value) => path.resolve(root, value))
  const matches = (candidate, paths) => paths.some((rule) => sameOrBelow(rule, candidate))
  if (matches(root, rules)) return { repos, truncated: false, scanned: 0 }

  // 保留规则的字面路径；解析成功时也匹配真实路径，以便规则可指向别名或目标。
  const realRules = []
  for (const rule of rules) {
    const real = await realpathOrNull(rule)
    if (real !== null) realRules.push(real)
  }
  const allRules = [...rules, ...realRules]
  const rootReal = await realpathOrNull(root)
  if (matches(root, realRules) || (rootReal !== null && matches(rootReal, allRules))) {
    return { repos, truncated: false, scanned: 0 }
  }

  if (maxRepos <= 0 || maxDirs <= 0) return { repos, truncated: true, scanned: 0 }
  let scanned = 0
  if (includeRoot) {
    scanned += 1
    if (hasOwnGitDir(root)) repos.push({ path: normalizeSlashes(root), depth: 0 })
  }

  let dirents
  try {
    dirents = await readdir(root, { withFileTypes: true })
  } catch {
    return { repos, truncated: false, scanned }
  }
  const seenLinks = new Set()
  for (const dirent of dirents) {
    const name = dirent.name
    if (name.startsWith('.') || SKIP_DIRS.has(process.platform === 'win32' ? name.toLowerCase() : name)) continue
    if (!dirent.isDirectory() && !dirent.isSymbolicLink()) continue
    const child = path.join(root, name)
    if (matches(child, allRules)) continue
    if (dirent.isSymbolicLink()) {
      const real = await realpathOrNull(child)
      if (real === null || matches(real, allRules) || sameOrBelow(real, rootReal ?? root)) continue
      const realKey = process.platform === 'win32' ? real.toLowerCase() : real
      if (seenLinks.has(realKey)) continue
      const info = await statOrNull(real)
      if (!info?.isDirectory()) continue
      seenLinks.add(realKey)
    } else if (allRules.length > 0 && rootReal !== null && matches(path.join(rootReal, name), allRules)) {
      // 项目本身也可能是联接 / 符号链接；匹配真实根下的普通直接子目录。
      continue
    }

    if (repos.length >= maxRepos || scanned >= maxDirs) return { repos, truncated: true, scanned }
    scanned += 1
    if (hasOwnGitDir(child)) repos.push({ path: normalizeSlashes(child), depth: 1 })
  }
  return { repos, truncated: false, scanned }
}

// ---------------------------------------------------------------------------
// 工具
// ---------------------------------------------------------------------------

/**
 * 校验一条仓库内相对路径，作为 git pathspec 使用。
 *
 * 只接受「正斜杠、无前导斜杠、不逃出仓库」的相对路径。绝对路径、`..`、
 * 以 `-` 开头（会被 git 当成选项）以及 `.git` 内部一律拒绝 ——
 * 暂存/取消暂存把这条路径原样放进参数数组，校验必须在拼命令之前完成。
 */
function assertRepoPath(relPath) {
  if (typeof relPath !== 'string' || relPath.trim() === '') {
    throw new GitError('bad-request', '缺少文件路径')
  }
  const normalized = relPath.replace(/\\/g, '/')
  if (normalized !== relPath) {
    throw new GitError('bad-path', '路径必须使用正斜杠：' + relPath)
  }
  if (path.isAbsolute(normalized) || /^[A-Za-z]:/.test(normalized)) {
    throw new GitError('bad-path', '路径必须是仓库内相对路径：' + relPath)
  }
  if (normalized.startsWith('/') || normalized.startsWith('-')) {
    throw new GitError('bad-path', '非法的文件路径：' + relPath)
  }
  const parts = normalized.split('/')
  if (parts.some((part) => part === '' || part === '.' || part === '..')) {
    throw new GitError('outside-root', '路径不在仓库根目录内：' + relPath)
  }
  if (parts.includes('.git')) {
    throw new GitError('forbidden-path', '不允许操作 .git 内部路径')
  }
  return normalized
}

/**
 * 暂存或取消暂存单个文件（VS Code 变更列表行尾的 + / −）。
 *
 * action 决定 git 子命令，调用方必须显式给出，不从当前状态猜测：
 *   stage    未暂存 / 未跟踪 → `git add -- <path>`
 *   unstage  已暂存         → `git restore --staged -- <path>`（只动索引，不动工作区）
 */
export async function stageFile(repoRoot, relPath, action, options = {}) {
  const pathspec = assertRepoPath(relPath)
  const { signal } = options
  const 冲突 = await runGit(repoRoot, ['--literal-pathspecs', 'ls-files', '--unmerged', '-z', '--', pathspec], { signal })
  if (冲突.stdout.length > 0) throw new GitError('unmerged', '冲突文件必须通过标记为已解决更新索引')
  if (action === 'stage') {
    await runGit(repoRoot, ['add', '--', pathspec], { signal })
  } else if (action === 'unstage') {
    await runGit(repoRoot, ['restore', '--staged', '--source=HEAD', '--', pathspec], { signal })
  } else {
    throw new GitError('bad-request', 'action 必须是 stage 或 unstage')
  }
  return { path: pathspec, action }
}

/**
 * 整组暂存 / 取消暂存（分组头右侧的 + / −）。
 *
 * scope 由客户端按所点的分组显式给出，宿主不看当前 status 自行决定。
 * 每个 scope 的作用范围必须和那一组里到底有什么严格对应：
 *   stage-unstaged  只有已跟踪的未暂存改动 → `git add -u`
 *   stage-untracked 只有未跟踪文件         → 取 `ls-files --others` 的路径逐个 add
 *   stage-all       两者都有（未跟踪并进未暂存）→ `git add -A`
 *   unstage         全部已暂存             → `git restore --staged --source=HEAD`（只动索引）
 */
export async function stageGroup(repoRoot, scope, options = {}) {
  const { signal } = options
  const 冲突 = await runGit(repoRoot, ['ls-files', '--unmerged', '-z'], { signal })
  if (冲突.stdout.length > 0) throw new GitError('unmerged', '请先逐个解决并标记冲突，再进行整组暂存操作')
  if (scope === 'stage-unstaged') {
    await runGit(repoRoot, ['add', '-u', '--', '.'], { signal })
  } else if (scope === 'stage-untracked') {
    const listed = await runGit(repoRoot, ['ls-files', '--others', '--exclude-standard', '-z'], { signal })
    const paths = listed.stdout.toString('utf8').split('\0').filter((item) => item !== '')
    // 分批 add：未跟踪文件可能很多，命令行长度有上限
    for (let at = 0; at < paths.length; at += 100) {
      await runGit(repoRoot, ['add', '--', ...paths.slice(at, at + 100)], { signal })
    }
  } else if (scope === 'stage-all') {
    await runGit(repoRoot, ['add', '-A', '--', '.'], { signal })
  } else if (scope === 'unstage') {
    await runGit(repoRoot, ['restore', '--staged', '--source=HEAD', '--', '.'], { signal })
  } else {
    throw new GitError('bad-request', 'scope 必须是 stage-unstaged、stage-untracked、stage-all 或 unstage')
  }
  return { scope }
}

/**
 * 退回单个文件的改动（VS Code 变更列表行尾的 ↶）。
 *
 * 「退回」对两种文件是两件不同的事，判据是**这个路径在不在索引里**，不是客户端说的分组
 * （客户端的行是快照，可能已经过期）：
 *   在索引里（已跟踪）  → `git restore --worktree -- <path>`：工作区回到索引。
 *                        文件既有已暂存又有未暂存改动时，只退未暂存的那一半 —— 与 VS Code 一致。
 *   不在索引里（未跟踪）→ 删除这个文件：它没有 HEAD 版本可回，退回就是让它不存在。
 *
 * 索引查询用 `ls-files --error-unmatch`：退出码 1 = 不在索引里，其它非零才是失败。
 */
export async function discardFile(repoRoot, relPath, options = {}) {
  const pathspec = assertRepoPath(relPath)
  const { signal } = options
  const tracked = await runGit(repoRoot, ['ls-files', '--error-unmatch', '--', pathspec], {
    signal,
    allowFailure: true
  })
  if (tracked.code === 0) {
    await runGit(repoRoot, ['restore', '--worktree', '--', pathspec], { signal })
    return { path: pathspec, action: 'discard', kind: 'reverted' }
  }
  if (tracked.code !== 1) {
    throw new GitError('git-failed', tracked.stderr || '无法读取索引状态', { code: tracked.code })
  }
  await unlink(resolveInside(repoRoot, pathspec))
  return { path: pathspec, action: 'discard', kind: 'deleted' }
}

/** 提交说明的长度上限：超过就不是一条提交说明了。 */
const COMMIT_MESSAGE_MAX = 5000
/** 索引里有没有已暂存的改动（`git diff --cached --quiet`：有差异时退出码 1）。 */
async function indexHasChanges(repoRoot, signal) {
  const result = await runGit(repoRoot, ['diff', '--cached', '--quiet'], { signal, allowFailure: true })
  if (result.code === 0) return false
  if (result.code === 1) return true
  throw new GitError('git-failed', result.stderr || '无法读取暂存区状态', { code: result.code })
}

/**
 * 提交。
 *
 * 规则（与 VS Code 的 smart commit 一致）：
 *  - 索引里有内容 → 只提交已暂存的部分，未暂存的改动留在工作区；
 *  - 索引是空的、但工作区有改动 → 先把全部改动（含未跟踪文件）暂存，再提交。
 * 两边都没有改动时报 `nothing-to-commit`；唯一例外是已解决冲突的 MERGE_HEAD，
 * 即使索引与 HEAD 相同，也允许用户显式提交完成合并。
 */
export async function commitIndex(repoRoot, message, options = {}) {
  if (typeof message !== 'string' || message.trim() === '') {
    throw new GitError('bad-request', '提交说明不能为空')
  }
  if (message.length > COMMIT_MESSAGE_MAX) {
    throw new GitError('bad-request', '提交说明超过 ' + COMMIT_MESSAGE_MAX + ' 个字符')
  }
  const { signal } = options

  // 有未解决的冲突时：一是 git 只会以退出码 1 收场，二是下面那句 `git add -A` 会把
  // 冲突路径「解决」成暂存态。所以必须先确认没有未合并条目，且查不出来就报错，不猜。
  const unmerged = await runGit(repoRoot, ['ls-files', '--unmerged', '-z'], { signal })
  if (unmerged.stdout.length > 0) {
    throw new GitError('unmerged', '有未解决的冲突，先把冲突解决掉再提交')
  }

  let includedUnstaged = false
  // 解决冲突选择 HEAD 内容时索引可与 HEAD 完全相同，仍需显式提交以完成双亲合并。
  const 进行中 = readInProgress(await readGitDir(repoRoot, signal))
  if (进行中 !== null && 进行中 !== 'merge') throw new GitError('operation-in-progress', '请在终端继续当前 Git 操作')
  const resolvedMerge = 进行中 === 'merge'
  if (!(await indexHasChanges(repoRoot, signal)) && !resolvedMerge) {
    // 没有暂存：把工作区改动全部加入索引（-A 覆盖修改、删除与未跟踪文件）
    await runGit(repoRoot, ['add', '-A', '--', '.'], { signal })
    if (!(await indexHasChanges(repoRoot, signal))) {
      throw new GitError('nothing-to-commit', '没有可提交的改动')
    }
    includedUnstaged = true
  }

  // 失败就带着 git 的原话抛出去（hook 失败、签名失败都在这里），不按输出文本再改写错误码
  const result = await runGit(repoRoot, ['commit', '--file=-'], { signal, input: message })
  const head = await readHead(repoRoot)
  return {
    head: head.head,
    subject: message.split('\n')[0],
    includedUnstaged,
    output: result.stderr
  }
}

/**
 * 列出本地分支（按最近提交时间排序）。
 * 只列 `refs/heads`：切换分支就是切到本地分支，远端跟踪引用不在其列。
 */
export async function listBranches(repoRoot, options = {}) {
  const { signal } = options
  const result = await runGit(repoRoot, [
    'for-each-ref',
    '--sort=-committerdate',
    '--format=%(refname)%09%(HEAD)%09%(upstream:short)%09%(upstream:track)%09%(symref)',
    'refs/heads',
    'refs/remotes'
  ], { signal })

  const local = []
  const remoteByName = new Map()
  for (const line of result.stdout.toString('utf8').split('\n')) {
    if (line.trim() === '') continue
    const [refname, head, upstream, track, symref] = line.split('\t')
    if (typeof refname !== 'string' || refname === '') continue
    // origin/HEAD 这类符号引用不是分支，跳过
    if (typeof symref === 'string' && symref !== '') continue
    if (refname.startsWith('refs/heads/')) {
      const name = refname.slice('refs/heads/'.length)
      local.push({
        name,
        current: head === '*',
        upstream: typeof upstream === 'string' && upstream !== '' ? upstream : null,
        ...parseTrack(track)
      })
      continue
    }
    if (refname.startsWith('refs/remotes/')) {
      const rest = refname.slice('refs/remotes/'.length)
      const slash = rest.indexOf('/')
      if (slash <= 0) continue
      const remote = rest.slice(0, slash)
      const name = rest.slice(slash + 1)
      // 只记录「哪个远程有它」，不重复成两行（同名只留第一个远程）
      if (!remoteByName.has(name)) remoteByName.set(name, remote)
    }
  }

  const localNames = new Set(local.map((branch) => branch.name))
  const branches = local.map((branch) => ({
    name: branch.name,
    local: true,
    current: branch.current,
    // 远程是否有同名分支：有就带远程名，没有就是 null
    remote: remoteByName.get(branch.name) ?? null,
    upstream: branch.upstream,
    ahead: branch.ahead,
    behind: branch.behind,
    upstreamGone: branch.upstreamGone
  }))
  // 当前分支排最前，其余按 git 的时间序
  branches.sort((left, right) => Number(right.current) - Number(left.current))

  // 只有远程的分支：只补一条记录，标志位 local=false
  const remoteOnly = []
  for (const [name, remote] of remoteByName) {
    if (localNames.has(name)) continue
    remoteOnly.push({
      name,
      local: false,
      current: false,
      remote,
      upstream: null,
      ahead: 0,
      behind: 0,
      upstreamGone: false
    })
  }
  remoteOnly.sort((left, right) => naturalCompare(left.name, right.name))
  branches.push(...remoteOnly)

  return { branches, current: branches.find((branch) => branch.current)?.name ?? null }
}

/**
 * 解析 `%(upstream:track)`：`[ahead 1]` / `[behind 2]` / `[ahead 1, behind 2]` / `[gone]`。
 * 在 LC_ALL=C 下这几种写法是稳定的；无法识别时按 0 处理（不是兜底，是这条输出的语法本身很窄）。
 */
function parseTrack(track) {
  const text = typeof track === 'string' ? track : ''
  if (text.includes('gone')) return { ahead: 0, behind: 0, upstreamGone: true }
  const ahead = /ahead (\d+)/.exec(text)
  const behind = /behind (\d+)/.exec(text)
  return {
    ahead: ahead === null ? 0 : Number.parseInt(ahead[1], 10),
    behind: behind === null ? 0 : Number.parseInt(behind[1], 10),
    upstreamGone: false
  }
}

/* ------------------------------------------------ 分支名与本地引用的判定 */

/**
 * 分支名合法性**由 git 判定**（`check-ref-format --branch`），不自己发明一套规则。
 * 六个入口（切/建/跟踪/删）共用这一个，避免同一件事出现两种说法。
 */
async function assertBranchName(repoRoot, name, signal) {
  const check = await runGit(repoRoot, ['check-ref-format', '--branch', name], { signal, allowFailure: true })
  if (check.code !== 0) throw new GitError('bad-branch', '不是合法的分支名：' + name)
}

/** 本地是否已有同名分支（`refs/heads/<name>`，不联网）。 */
async function localBranchExists(repoRoot, name, signal) {
  const existing = await runGit(repoRoot, ['show-ref', '--verify', '--quiet', 'refs/heads/' + name], {
    signal,
    allowFailure: true
  })
  return existing.code === 0
}

/**
 * 把「仅远程」的分支变成能被 checkout 的本地分支。
 *
 * `git switch -c <name> --track <remote>/<name>`：本地同名分支已存在时先拦住并
 * 报 branch-exists —— 不 force，也不悄悄改用别的名字。
 */
export async function trackRemoteBranch(repoRoot, remote, name, options = {}) {
  if (typeof remote !== 'string' || remote === '') throw new GitError('bad-request', '缺少远程名')
  if (typeof name !== 'string' || name === '') throw new GitError('bad-request', '缺少分支名')
  const { signal } = options

  await assertBranchName(repoRoot, name, signal)
  if (await localBranchExists(repoRoot, name, signal)) {
    throw new GitError('branch-exists', '本地已经有同名分支：' + name)
  }

  await runGit(repoRoot, ['switch', '-c', name, '--track', remote + '/' + name], { signal })
  const head = await readHead(repoRoot)
  return { branch: head.branch, head: head.head, upstream: head.upstream ?? null }
}

/**
 * 列远端跟踪引用（`refs/remotes/<remoteName>/*`）。
 *
 * 只读本地引用，不联网。返回的 `name` 已去掉 `<remote>/` 前缀（`origin/feature/x` → `feature/x`），
 * `origin/HEAD` 这类符号引用跳过：它不是分支，只是远端默认分支的别名。
 *
 * @param {string} repoRoot
 * @param {string} remoteName
 * @param {{signal?: AbortSignal}} options
 * @returns {Promise<Array<{name: string, sha: string}>>}
 */
export async function remoteTrackingRefs(repoRoot, remoteName = 'origin', options = {}) {
  const remote = typeof remoteName === 'string' && remoteName !== '' ? remoteName : 'origin'
  const result = await runGit(repoRoot, [
    'for-each-ref',
    '--format=%(refname:short)%09%(objectname)',
    'refs/remotes/' + remote
  ], { signal: options.signal })

  const prefix = remote + '/'
  const refs = []
  for (const line of result.stdout.toString('utf8').split('\n')) {
    if (line.trim() === '') continue
    const tab = line.indexOf('\t')
    const refname = (tab === -1 ? line : line.slice(0, tab)).trim()
    const sha = tab === -1 ? '' : line.slice(tab + 1).trim()
    if (!refname.startsWith(prefix)) continue
    const name = refname.slice(prefix.length)
    // `<remote>/HEAD` 是符号引用，不是分支
    if (name === '' || name === 'HEAD') continue
    refs.push({ name, sha })
  }
  return refs
}

/**
 * 删除本地分支。
 *
 * 默认用 `git branch -d`：git 自己判断「有没有未合并的提交」，有就拒绝；
 * 只有调用方显式传 `force: true`（界面上是二次确认过的「强制删除」）才用 `-D`。
 * 当前分支与不存在的分支在拼命令前就拦下来，给出稳定错误码，而不是让 git 的原文
 * 变成界面里没法分流的字符串。
 *
 * @param {string} repoRoot
 * @param {string} name
 * @param {{force?: boolean, signal?: AbortSignal}} options
 * @returns {Promise<{name: string, deleted: true, forced: boolean}>}
 */
export async function deleteBranch(repoRoot, name, options = {}) {
  if (typeof name !== 'string' || name === '') throw new GitError('bad-request', '缺少分支名')
  const { signal, force = false } = options

  // 引用名合法性由 git 判定（与其他分支操作共用同一个判定，不自己发明规则）
  await assertBranchName(repoRoot, name, signal)

  // 当前分支不能删：符号引用 HEAD 读不出来（游离 HEAD）时不挡，那种状态下没有「当前分支」。
  const current = await runGit(repoRoot, ['symbolic-ref', '--short', '-q', 'HEAD'], { signal, allowFailure: true })
  const currentBranch = current.code === 0 ? current.stdout.toString('utf8').trim() : ''
  if (currentBranch !== '' && currentBranch === name) {
    throw new GitError('current-branch', '当前分支不能删除：' + name)
  }

  if (!(await localBranchExists(repoRoot, name, signal))) {
    throw new GitError('branch-not-found', '本地没有这个分支：' + name)
  }

  const result = await runGit(repoRoot, ['branch', force === true ? '-D' : '-d', name], { signal, allowFailure: true })
  if (result.code !== 0) {
    const output = result.stderr !== '' ? result.stderr : result.stdout.toString('utf8').trim()
    if (/not fully merged/i.test(output)) {
      throw new GitError('branch-unmerged',
        '本地分支 ' + name + ' 有未合并的提交：确认无误请用「强制删除」。原始输出：' + output)
    }
    throw new GitError('git-failed', '删除分支失败：' + (output === '' ? 'git 退出码 ' + result.code : output))
  }

  return { name, deleted: true, forced: force === true }
}

/* ----------------------------------------------------------- 推送当前分支 */

/** 推送是网络写操作，比 fetch 慢：给足上限，但不能无限等。 */
const PUSH_TIMEOUT_MS = 5 * 60 * 1000

/**
 * 把当前分支推到 origin。
 *
 * 凭据口径与 `branch/pull` 的 fetch 完全一致：**用本机 git 凭据**（SSH key / 凭据管理器），
 * 插件不掺和令牌 —— 用户自己克隆下来的仓库本来就能推拉，掺进来只会多一套要维护的路径。
 *
 * 只发一条命令：`git push --set-upstream origin <当前分支>`。它同时覆盖两种状态
 * （从没推过 / 已经推过），不需要先判断有没有上游；上游已存在时只是重新确认，可安全重复执行。
 *
 * 失败不猜也不吞：认证失败与「远端有你没有的提交」翻译成可操作的原因，其余原样上抛。
 */
export async function pushBranch(repoRoot, options = {}) {
  const { signal } = options
  const head = await readHead(repoRoot)
  if (head.branch === null || head.detached === true) {
    throw new GitError('detached-head', '当前不在任何分支上：先切到一个分支再推送')
  }
  if (head.head === null) throw new GitError('unborn', '还没有任何提交：先提交一次再推送')
  if ((await readRemoteUrl(repoRoot, { signal })) === null) {
    throw new GitError('no-remote', '这个仓库没有配置远端（origin）：先把仓库接到 GitHub/Gitee 再推送')
  }

  const result = await runGit(repoRoot, ['push', '--set-upstream', 'origin', head.branch], {
    signal,
    timeoutMs: PUSH_TIMEOUT_MS,
    allowFailure: true
  })
  if (result.code !== 0) {
    const output = [result.stderr, result.stdout.toString('utf8').trim()].filter((part) => part !== '').join('\n')
    if (/Authentication failed|Unauthorized|could not read Username|Permission denied|publickey|terminal prompts disabled/i.test(output)) {
      throw new GitError('git-auth-failed',
        '远端拒绝了这次推送：这台机器上没有可用的 git 凭据。'
        + '配好 SSH key（或 Windows 的 Git Credential Manager）后再点推送。原始输出：' + output)
    }
    if (/non-fast-forward|fetch first|\[rejected\]|Updates were rejected/i.test(output)) {
      throw new GitError('not-fast-forward',
        '远端有你本地没有的提交，所以推送被拒绝：先在分支菜单点「拉取当前分支最新代码」，再推送。原始输出：' + output)
    }
    throw new GitError('git-failed', '推送失败：' + (output === '' ? 'git 退出码 ' + result.code : output))
  }

  const after = await readHead(repoRoot)
  return { branch: after.branch, head: after.head, upstream: after.upstream, output: result.stderr }
}

/**
 * 日常同步：只同步 origin 的同名分支，不变基、不 stash、不强推、不自动重试。
 * hooks 与既有 commit/push 流程一致，照常执行；--no-edit 禁止合并时弹编辑器。
 * 成功返回 HEAD 信息及各阶段输出；失败保留原 GitError，details.stage 标明失败阶段，
 * details.merged 表示本地已成功完成合并（不代表已经推送）。冲突保留现场，交给用户解决并提交。
 * @param {string} repoRoot
 * @param {{signal?: AbortSignal, timeoutMs?: number}} options 网络阶段超时默认 5 分钟
 */
export async function 同步分支(repoRoot, options = {}) {
  const { signal, timeoutMs = PUSH_TIMEOUT_MS } = options
  let 阶段 = 'preflight'
  let 分支 = null
  let 原提交 = null
  let 已合并 = false
  let 已推送 = false
  const 阶段输出 = {}
  const 输出文本 = (结果) => [结果.stdout.toString('utf8').trim(), 结果.stderr].filter(Boolean).join('\n')
  const 复验 = async (预期提交) => {
    const 当前分支 = await runGit(repoRoot, ['symbolic-ref', '--short', '-q', 'HEAD'], { signal, allowFailure: true })
    const 当前提交 = await runGit(repoRoot, ['rev-parse', '--verify', 'HEAD'], { signal })
    if (当前分支.code !== 0 || 当前分支.stdout.toString('utf8').trim() !== 分支
      || 当前提交.stdout.toString('utf8').trim() !== 预期提交) {
      throw new GitError('sync-state-changed', '同步期间分支或 HEAD 已改变，已停止；请检查当前仓库后重新同步')
    }
    const 进行中 = readInProgress(await readGitDir(repoRoot, signal))
    if (进行中 !== null) throw new GitError('operation-in-progress', '同步期间出现未完成的 ' + 进行中 + ' 操作，已停止', { inProgress: 进行中 })
    const 工作区 = await readWorkingEntries(repoRoot, signal)
    if (工作区.files.length > 0 || 工作区.truncated) throw new GitError('dirty-worktree', '同步期间出现未提交的改动，已停止；不会自动暂存或丢弃改动')
  }
  try {
    const 当前 = await runGit(repoRoot, ['symbolic-ref', '--short', '-q', 'HEAD'], { signal, allowFailure: true })
    if (当前.code === 1) throw new GitError('detached-head', '当前不在任何分支上：先切到一个分支再同步')
    if (当前.code !== 0) throw new GitError('git-failed', 当前.stderr || '无法读取当前分支', { code: 当前.code })
    分支 = 当前.stdout.toString('utf8').trim()
    const 提交 = await runGit(repoRoot, ['rev-parse', '--verify', '--quiet', 'HEAD'], { signal, allowFailure: true })
    if (提交.code === 1) throw new GitError('unborn', '还没有任何提交：先提交一次再同步')
    if (提交.code !== 0) throw new GitError('git-failed', 提交.stderr || '无法读取 HEAD', { code: 提交.code })
    原提交 = 提交.stdout.toString('utf8').trim()
    if ((await readRemoteUrl(repoRoot, { signal })) === null) {
      throw new GitError('no-remote', '这个仓库没有配置远端（origin）')
    }
    const 进行中 = readInProgress(await readGitDir(repoRoot, signal))
    if (进行中 !== null) {
      throw new GitError('operation-in-progress', '有 ' + 进行中 + ' 操作尚未完成：请先解决并提交，或自行中止后再同步', { inProgress: 进行中 })
    }
    const 工作区 = await readWorkingEntries(repoRoot, signal)
    if (工作区.files.length > 0 || 工作区.truncated) {
      throw new GitError('dirty-worktree', '工作区或暂存区有未提交的改动：请先提交后再同步')
    }
    // fetch 前保留引用/上游证据：即使没用 -u 推送过，也不能在 prune 后误当首次推送。
    const 原状态 = await remoteSyncState(repoRoot, 分支, 'origin', { signal })
    阶段 = 'fetch'
    阶段输出.fetch = 输出文本(await runGit(repoRoot, ['fetch', 'origin', '--prune'], { signal, timeoutMs }))
    const 新状态 = await remoteSyncState(repoRoot, 分支, 'origin', { signal })
    if (新状态.state === 'remote-deleted' || (新状态.state === 'never-pushed' && 原状态.state !== 'never-pushed')) {
      throw new GitError('remote-deleted', 'origin/' + 分支 + ' 已被删除：不会重新创建远端分支，请使用已有的分支收尾操作')
    }
    阶段 = 'merge'
    await 复验(原提交)
    let 合并提交 = 原提交
    if (新状态.state !== 'never-pushed') {
      try {
        阶段输出.merge = 输出文本(await runGit(repoRoot,
          ['-c', 'merge.ff=true', 'merge', '--no-edit', '--no-autostash', 'refs/remotes/origin/' + 分支], { signal, timeoutMs }))
      } catch (错误) {
        if (错误 instanceof GitError && ['aborted', 'timeout'].includes(错误.code)) throw 错误
        // 只把真实未合并索引识别成冲突，签名/hook/其它失败仍保留 git 原话与错误码。
        const 未合并 = await runGit(repoRoot, ['ls-files', '--unmerged', '-z'])
        if (未合并.stdout.length > 0) {
          throw new GitError('sync-conflict', '同步合并发生冲突，尚未推送：请解决冲突后通过提交完成合并，再同步。原始错误：' + 错误.message, 错误.details)
        }
        throw 错误
      }
      已合并 = true
      合并提交 = (await runGit(repoRoot, ['rev-parse', '--verify', 'HEAD'], { signal })).stdout.toString('utf8').trim()
    }
    阶段 = 'push'
    await 复验(合并提交)
    const 推送地址 = async () => (await runGit(repoRoot, ['remote', 'get-url', '--push', '--all', 'origin'], { signal }))
      .stdout.toString('utf8').trim().split('\n').map(项 => 项.trim())
    const 目标地址 = await 推送地址()
    const 跟踪引用 = 'refs/remotes/origin/' + 分支
    const 原跟踪 = await runGit(repoRoot, ['rev-parse', '--verify', '--quiet', 跟踪引用], { signal, allowFailure: true })
    if (![0, 1].includes(原跟踪.code)) throw new GitError('git-failed', '无法读取远端跟踪引用')
    const 原跟踪提交 = 原跟踪.stdout.toString('utf8').trim() || '0'.repeat(合并提交.length)
    let 推送已核验 = false
    // 固定本次已确认的提交，避免 pre-push hook 或外部切分支令动态 HEAD 推送错误内容。
    try {
      阶段输出.push = 输出文本(await runGit(repoRoot, ['push', '-u', 'origin', 合并提交 + ':refs/heads/' + 分支], { signal, timeoutMs }))
    } catch (推送错误) {
      if (!(推送错误 instanceof GitError)) throw 推送错误
      const 核验 = []
      推送错误.details = { ...推送错误.details, expectedOid: 合并提交, pushOutcome: 'unknown', verification: 核验 }
      // 取消意味着停止操作，不脱离调用方的 signal 在后台联网。
      if (signal?.aborted || 推送错误.code === 'aborted') throw 推送错误
      try {
        if (JSON.stringify(await 推送地址()) !== JSON.stringify(目标地址)) throw new GitError('sync-state-changed', '推送地址已改变，无法核验原推送结果')
        for (const 地址 of 目标地址) {
          // 必须读取实际 push URL，而非可能指向另一仓库的 fetch URL。
          const 结果 = await runGit(repoRoot, ['ls-remote', '--refs', '--', 地址, 'refs/heads/' + 分支], {
            signal, timeoutMs: Math.min(timeoutMs, 15_000)
          })
          const 行 = 结果.stdout.toString('utf8').trim().split('\n').filter(Boolean)
          if (结果.truncated || 行.length > 1 || (行.length === 1 && !new RegExp('^[0-9a-f]{' + 合并提交.length + '}\\t').test(行[0]))) {
            throw new GitError('git-failed', '远端引用核验输出无效')
          }
          const [提交, 引用] = 行.length === 0 ? [null, null] : 行[0].split('\t')
          if (行.length > 0 && 引用 !== 'refs/heads/' + 分支) throw new GitError('git-failed', '远端引用核验目标不匹配')
          核验.push({ oid: 提交, matches: 提交 === 合并提交 })
        }
        推送错误.details.pushOutcome = 核验.length > 0 && 核验.every(项 => 项.matches) ? 'confirmed' : 'not-synced'
      } catch (核验错误) {
        推送错误.details.verificationError = 核验错误.message
      }
      if (推送错误.details.pushOutcome !== 'confirmed') throw 推送错误
      推送已核验 = true
      已推送 = true
      阶段输出.push = 推送错误.message
      阶段输出.verify = '已核验全部推送目标：远端分支指向本次提交。'
      // 与正常 push 一样刷新 tracking，但不覆盖并发 fetch，也不把独立 push 仓库伪装成 fetch 仓库。
      阶段 = 'upstream'
      const 获取地址 = (await runGit(repoRoot, ['remote', 'get-url', 'origin'], { signal })).stdout.toString('utf8').trim()
      if (目标地址.length !== 1 || 目标地址[0] !== 获取地址) {
        throw new GitError('sync-tracking-unconfirmed', '远端已核验同步，但推送与获取地址不同，未改写本地远端跟踪状态')
      }
      const 当前跟踪 = await runGit(repoRoot, ['rev-parse', '--verify', '--quiet', 跟踪引用], { signal, allowFailure: true })
      if (当前跟踪.stdout.toString('utf8').trim() !== 合并提交) {
        await runGit(repoRoot, ['update-ref', 跟踪引用, 合并提交, 原跟踪提交], { signal })
      }
    }
    已推送 = true
    阶段 = 'upstream'
    // SHA refspec 的 -u 不会设置本地分支上游，成功后显式设置原分支（不依赖当前 HEAD）。
    await runGit(repoRoot, ['branch', '--set-upstream-to=origin/' + 分支, 分支], { signal })
    return {
      branch: 分支, head: 合并提交.slice(0, 7), upstream: 'origin/' + 分支,
      previousHead: 原提交, merged: 已合并, pushed: true,
      pushVerified: 推送已核验,
      output: Object.values(阶段输出).filter(Boolean).join('\n'), outputs: 阶段输出
    }
  } catch (错误) {
    if (错误 instanceof GitError) {
      错误.details = { ...错误.details, stage: 阶段, branch: 分支, previousHead: 原提交, merged: 已合并,
        pushed: 阶段 === 'push' && 错误.details?.pushOutcome === 'unknown' ? null : 已推送, outputs: 阶段输出 }
      if (已推送) 错误.message = '远端已同步，但更新本地跟踪状态或设置本地上游失败。原始错误：' + 错误.message
      if (阶段 === 'push') {
        const 原因 = 错误.details.pushOutcome === 'not-synced'
          ? '远端核验未指向本次提交，请再次同步。'
          : '推送结果尚未确认，请检查网络后再次同步。'
        错误.message = '本地提交' + (已合并 ? '及合并结果' : '') + '已保留，无需重复提交。' + 原因
          + '原始错误：' + 错误.message
          + (错误.details.verificationError ? '\n远端核验失败：' + 错误.details.verificationError : '')
      }
    }
    throw 错误
  }
}

/** 远端的默认分支（`refs/remotes/origin/HEAD` 指向的那个）。没配置就是 null，不去猜 main/master。 */
async function remoteDefaultBranch(repoRoot, remoteName, signal) {
  const result = await runGit(repoRoot, ['symbolic-ref', '--quiet', '--short', 'refs/remotes/' + remoteName + '/HEAD'], {
    signal,
    allowFailure: true
  })
  if (result.code !== 0) return null
  const name = result.stdout.toString('utf8').trim()
  const prefix = remoteName + '/'
  return name.startsWith(prefix) && name.length > prefix.length ? name.slice(prefix.length) : null
}

/**
 * 收尾一条「远端分支已被删除」的本地分支。
 *
 * 合并后的标准动作是一条链：**取远程更新（带 prune）→ 切到默认分支 → 快进 → 删掉这条本地分支**。
 * 中间任何一步都不做强行动作：
 *  - 默认分支未知（origin/HEAD 缺失）就报错让人先「获取远程更新」，不去猜 main；
 *  - 本地默认分支与远端分叉就停下（不产生合并提交），并说清卡在哪一步；
 *  - 删除用 `git branch -d`：没合并进默认分支会被 git 拒绝，此时把「已切到默认分支、未删分支」的
 *    真实状态告诉用户，要不要强制删除由他自己决定 —— 收尾不能把没合并的代码悄悄丢掉。
 *
 * @returns {Promise<{branch: string, base: string, deleted: true, current: string|null, steps: string[]}>}
 */
export async function cleanupDeletedBranch(repoRoot, options = {}) {
  const { signal } = options
  const head = await readHead(repoRoot)
  if (head.branch === null || head.detached === true) {
    throw new GitError('detached-head', '当前不在任何分支上：先切到要收尾的那个分支')
  }
  if ((await readRemoteUrl(repoRoot, { signal })) === null) {
    throw new GitError('no-remote', '这个仓库没有配置远端（origin）：没有远端分支，也就没有可收尾的分支')
  }
  const branch = head.branch
  const base = await remoteDefaultBranch(repoRoot, 'origin', signal)
  if (base === null) {
    throw new GitError('no-default-branch', '不知道远端的默认分支（origin/HEAD 不存在）：先在分支菜单点「获取远程更新」再试')
  }
  if (base === branch) {
    throw new GitError('on-default-branch', '当前就在默认分支 ' + branch + ' 上：这里没有可收尾的分支')
  }

  const steps = []
  await runGit(repoRoot, ['fetch', '--prune', '--no-tags', 'origin'], { signal, timeoutMs: 5 * 60 * 1000 })
  steps.push('获取远程更新（--prune）')

  if (await localBranchExists(repoRoot, base, signal)) {
    await runGit(repoRoot, ['switch', base], { signal })
    steps.push('切换到 ' + base)
  } else {
    await runGit(repoRoot, ['switch', '-c', base, '--track', 'origin/' + base], { signal })
    steps.push('创建并切换到 ' + base + '（跟踪 origin/' + base + '）')
  }

  try {
    await runGit(repoRoot, ['merge', '--ff-only', 'origin/' + base], { signal })
    steps.push('快进到 origin/' + base)
  } catch {
    throw new GitError('not-fast-forward',
      '已切到 ' + base + '，但本地 ' + base + ' 与 origin/' + base + ' 已经分叉，无法快进：'
      + '先自己把 ' + base + ' 处理好，再回来删除 ' + branch + '。', { steps })
  }

  const removed = await runGit(repoRoot, ['branch', '-d', branch], { signal, allowFailure: true })
  if (removed.code !== 0) {
    const output = removed.stderr !== '' ? removed.stderr : removed.stdout.toString('utf8').trim()
    if (/not fully merged/i.test(output)) {
      throw new GitError('branch-unmerged',
        '已切到 ' + base + '，但 ' + branch + ' 还有没合并进 ' + base + ' 的提交，所以没有删它。'
        + '确认不要了，到分支菜单里用「强制删除」。', { branch, base, steps })
    }
    throw new GitError('git-failed', '删除本地分支失败：' + (output === '' ? 'git 退出码 ' + removed.code : output), { steps })
  }
  steps.push('删除本地分支 ' + branch)

  const after = await readHead(repoRoot)
  return { branch, base, deleted: true, current: after.branch, steps }
}

/* --------------------------------------------------------- 拉取当前分支 */

/**
 * 拉取当前分支的最新代码：git fetch + git merge --ff-only @{u}。
 *
 * 拒绝的情况都明确报错，不自动 stash、不自动 merge 提交：
 *  - 游离 HEAD：不知道要更新哪个分支
 *  - 没有上游：fetch 之后也不知道该合并谁
 *  - 分叉：本地有上游没有的提交，快进不可能
 *  - 工作区脏：git 会拒绝覆盖，原样上抛
 */
export async function pullBranch(repoRoot, options = {}) {
  const { signal } = options
  const before = await readHead(repoRoot)
  if (before.branch === null || before.detached === true) {
    throw new GitError('detached-head', '当前不在任何分支上：先切到一个分支再拉取')
  }
  if (before.upstream === null || before.upstream === '') {
    throw new GitError('no-upstream', '分支 ' + before.branch + ' 没有跟踪上游：先设置上游（git branch -u）再拉取')
  }

  await runGit(repoRoot, ['fetch', '--no-tags', 'origin'], { signal, timeoutMs: 5 * 60 * 1000 })

  try {
    await runGit(repoRoot, ['merge', '--ff-only', '@{u}'], { signal, timeoutMs: 5 * 60 * 1000 })
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error)
    if (/Not possible to fast-forward|diverged|would be overwritten/i.test(message)) {
      throw new GitError('not-fast-forward',
        '本地分支 ' + before.branch + ' 与上游 ' + before.upstream + ' 已经分叉（或工作区有改动会冲突），'
        + '无法快进。请自己决定合并还是变基，插件不会自动产生合并提交。原始错误：' + message)
    }
    throw error
  }

  const after = await readHead(repoRoot)
  return {
    branch: after.branch,
    upstream: before.upstream,
    head: after.head,
    previousHead: before.head,
    ahead: after.ahead,
    behind: after.behind
  }
}

/* --------------------------------------------------------- 拉取自其他分支 */

/**
 * 把另一条分支的代码拉进当前分支：`git merge`，冲突时保留现场。
 *
 * 来源可以是本地分支，也可以是远端跟踪分支；远端来源先 fetch 对应 remote，
 * 保证合并的是远端当前提交而不是旧引用。不自动 stash、rebase、提交或重试。
 * 工作区不干净、存在未完成 Git 操作、来源就是当前分支时明确拒绝。
 *
 * @param {string} repoRoot
 * @param {{source: string, remote: string|null}} request
 * @param {{signal?: AbortSignal, timeoutMs?: number}} options
 */
export async function 拉取自分支(repoRoot, request, options = {}) {
  const { signal, timeoutMs = PUSH_TIMEOUT_MS } = options
  const 来源 = request?.source
  const 远端 = request?.remote
  if (typeof 来源 !== 'string' || 来源 === '') throw new GitError('bad-request', '缺少来源分支')
  if (远端 !== null && (typeof 远端 !== 'string' || 远端 === '')) {
    throw new GitError('bad-request', '远端名必须是非空字符串或 null')
  }

  const 当前 = await readHead(repoRoot)
  if (当前.detached === true || 当前.branch === null) {
    throw new GitError('detached-head', '当前不在任何分支上：先切到一个分支再拉取')
  }
  if (当前.head === null) throw new GitError('unborn', '还没有任何提交：先提交一次再拉取')
  if (远端 === null && 来源 === 当前.branch) {
    throw new GitError('bad-request', '不能从当前分支自身拉取')
  }

  const 完整引用 = 远端 === null
    ? 'refs/heads/' + 来源
    : 'refs/remotes/' + 远端 + '/' + 来源
  const 引用校验 = await runGit(repoRoot, ['check-ref-format', 完整引用], { signal, allowFailure: true })
  if (引用校验.code !== 0) throw new GitError('bad-request', '来源分支名不合法：' + 来源)

  if (远端 !== null) {
    const 远端列表 = await runGit(repoRoot, ['remote'], { signal })
    if (!远端列表.stdout.toString('utf8').split('\n').map((项) => 项.trim()).includes(远端)) {
      throw new GitError('bad-request', '没有配置这个远端：' + 远端)
    }
  }

  const 进行中 = readInProgress(await readGitDir(repoRoot, signal))
  if (进行中 !== null) {
    throw new GitError('operation-in-progress', '有 ' + 进行中 + ' 操作尚未完成：请先解决并提交，或自行中止后再拉取')
  }
  const 工作区 = await readWorkingEntries(repoRoot, signal)
  if (工作区.files.length > 0 || 工作区.truncated) {
    throw new GitError('working-tree-dirty', '工作区或暂存区有未提交的改动：请先提交后再拉取')
  }

  if (远端 !== null) {
    await runGit(repoRoot, ['fetch', '--no-tags', 远端], { signal, timeoutMs })
  }
  const 存在 = await runGit(repoRoot, ['rev-parse', '--verify', '--quiet', 完整引用 + '^{commit}'], {
    signal,
    allowFailure: true
  })
  if (存在.code !== 0) throw new GitError('source-not-found', '找不到来源分支：' + (远端 === null ? 来源 : 远端 + '/' + 来源))

  try {
    await runGit(repoRoot, ['-c', 'merge.ff=true', 'merge', '--no-edit', '--no-autostash', 完整引用], {
      signal,
      timeoutMs
    })
  } catch (错误) {
    if (错误 instanceof GitError && ['aborted', 'timeout'].includes(错误.code)) throw 错误
    const 未合并 = await runGit(repoRoot, ['ls-files', '--unmerged', '-z'])
    if (未合并.stdout.length > 0) {
      throw new GitError(
        'merge-conflict',
        '从 ' + (远端 === null ? 来源 : 远端 + '/' + 来源) + ' 拉取时发生冲突：请解决冲突并提交完成合并',
        错误.details
      )
    }
    throw 错误
  }

  const 之后 = await readHead(repoRoot)
  return {
    branch: 之后.branch,
    source: 远端 === null ? 来源 : 远端 + '/' + 来源,
    head: 之后.head,
    previousHead: 当前.head,
    updated: 之后.head !== 当前.head,
    upstream: 之后.upstream,
    ahead: 之后.ahead,
    behind: 之后.behind
  }
}

/* ------------------------------------------------------- 创建 PR 的本地信息 */

const REMOTE_URL_PATTERNS = [
  { provider: 'github', pattern: /github\.com[:/]+([\w.-]+)\/([\w.-]+?)(?:\.git)?$/i },
  { provider: 'gitee', pattern: /gitee\.com[:/]+([\w.-]+)\/([\w.-]+?)(?:\.git)?$/i }
]

/** origin 指向哪个平台仓库；不是 GitHub/Gitee 时返回 null。 */
export async function remoteInfoFor(repoRoot, options = {}) {
  const result = await runGit(repoRoot, ['config', '--get', 'remote.origin.url'], {
    allowFailure: true,
    signal: options.signal
  })
  if (result.code !== 0) return null
  const url = result.stdout.toString('utf8').trim()
  for (const { provider, pattern } of REMOTE_URL_PATTERNS) {
    const match = pattern.exec(url)
    if (match === null) continue
    return { provider, fullName: match[1] + '/' + match[2], url }
  }
  return null
}

/** 远端跟踪分支（去掉 remote 前缀与 HEAD）。 */
export async function listRemoteBranches(repoRoot, remoteName = 'origin', options = {}) {
  const result = await runGit(repoRoot, [
    'for-each-ref',
    '--format=%(refname:short)',
    'refs/remotes/' + remoteName
  ], { signal: options.signal })
  return result.stdout.toString('utf8').split('\n')
    .map((line) => line.trim())
    .filter((line) => line !== '' && line !== remoteName + '/HEAD')
    .map((line) => line.slice(remoteName.length + 1))
}

/**
 * 本地分支与远端同名分支的关系（见 readStatus 的注释）。
 *
 * @returns {Promise<{state: 'synced'|'ahead'|'behind'|'diverged'|'never-pushed'|'remote-deleted', ahead: number, behind: number}>}
 */
export async function remoteSyncState(repoRoot, branch, remoteName = 'origin', options = {}) {
  const { signal } = options
  const ref = 'refs/remotes/' + remoteName + '/' + branch
  const remote = await runGit(repoRoot, ['rev-parse', '--verify', '--quiet', ref], { signal, allowFailure: true })

  if (remote.code !== 0) {
    // 远端没有这个引用。区分「从没推过」与「推过但被删了」的唯一本地依据是上游配置：
    // `git push -u` / `branch --set-upstream` 会写 branch.<name>.merge，删远端分支不会清它。
    const configured = await runGit(repoRoot, ['config', '--get', 'branch.' + branch + '.merge'], {
      signal,
      allowFailure: true
    })
    const hasUpstream = configured.code === 0 && configured.stdout.toString('utf8').trim() !== ''
    return { state: hasUpstream ? 'remote-deleted' : 'never-pushed', ahead: 0, behind: 0 }
  }

  // 一条命令同时拿到双向差集：left = 远端独有（behind），right = 本地独有（ahead）
  const counts = await runGit(repoRoot, ['rev-list', '--count', '--left-right', ref + '...HEAD'], { signal })
  const [left, right] = counts.stdout.toString('utf8').trim().split(/\s+/)
  const behind = Number.parseInt(left, 10)
  const ahead = Number.parseInt(right, 10)
  if (!Number.isInteger(behind) || !Number.isInteger(ahead)) {
    throw new GitError('git-failed', '无法解析与远端的差距：' + JSON.stringify({ left, right }))
  }
  if (ahead === 0 && behind === 0) return { state: 'synced', ahead, behind }
  if (behind === 0) return { state: 'ahead', ahead, behind }
  if (ahead === 0) return { state: 'behind', ahead, behind }
  return { state: 'diverged', ahead, behind }
}

/** base...HEAD 的 patch 文本（给生成 PR 描述用；超长由调用方截断）。 */
export async function branchDiffText(repoRoot, baseRef, options = {}) {
  const result = await runGit(repoRoot, ['diff', '--no-color', '--no-ext-diff', baseRef + '...HEAD'], {
    signal: options.signal,
    maxOutput: options.maxOutput
  })
  return result.stdout.toString('utf8')
}

/** base..HEAD 的提交（最多 limit 条，只要首行标题）。 */
export async function branchCommits(repoRoot, baseRef, options = {}) {
  const limit = Number.isFinite(options.limit) ? options.limit : 50
  const result = await runGit(repoRoot, [
    'log',
    '--max-count=' + limit,
    '--format=%H%x09%s',
    baseRef + '..HEAD'
  ], { signal: options.signal })
  return result.stdout.toString('utf8').split('\n')
    .map((line) => line.trim())
    .filter((line) => line !== '')
    .map((line) => {
      const at = line.indexOf('\t')
      return at === -1
        ? { sha: line, subject: '' }
        : { sha: line.slice(0, at), subject: line.slice(at + 1) }
    })
}

/* --------------------------------------------------- 为审阅准备本地目录 */

function reviewAuthArgs(user, token) {
  // credential.helper 留空：禁用本机凭据管理器，避免它用缓存的旧凭据覆盖我们的请求头
  const args = ['-c', 'credential.helper=']
  if (typeof token !== 'string' || token === '') return args
  const basic = Buffer.from(String(user) + ':' + token, 'utf8').toString('base64')
  return [...args, '-c', 'http.extraHeader=Authorization: Basic ' + basic]
}

/** 把 git 的认证失败翻译成可操作的原因（其余错误原样上抛）。 */
function mapGitAuthError(error, context) {
  const text = error instanceof GitError ? error.message : String(error && error.message ? error.message : error)
  if (!/Authentication failed|Unauthorized|\b401\b|could not read Username/i.test(text)) return error
  const who = context.user === undefined || context.user === '' ? '当前账号' : '账号 ' + context.user
  return new GitError('git-auth-failed',
    context.hint
      ? context.hint + '（' + who + '，仓库 ' + context.url + '）原始错误：' + text
      : 'Gitee / GitHub 拒绝了这个令牌：请确认' + who + ' 对 ' + context.url + ' 有读权限，'
        + '且令牌包含仓库（projects / repo）权限。原始错误：' + text)
}

/** 审阅用的分支名：每次都是独立的，不覆盖用户已有分支。 */
export function reviewBranchName(number) {
  return 'dsh-review/pr-' + String(number)
}

/** 当前 HEAD 的完整提交号（判断"本地已经在 PR 提交上"）。 */
export async function headShaOf(repoRoot, options = {}) {
  const result = await runGit(repoRoot, ['rev-parse', 'HEAD'], { signal: options.signal })
  return result.stdout.toString('utf8').trim()
}

/**
 * 把某个本地仓库切到 PR 对应的分支。
 *
 * 两种路径：
 *  - sameRepo（本地克隆就是 PR 所在仓库）：`git fetch origin <headBranch>` + `git switch <headBranch>`。
 *    用用户本机的 git 凭据（SSH / 凭据管理器）——它们本来就能用，插件不掺和 token。
 *  - fork PR 且本地是 base 克隆：用带令牌的 URL 把分支拉成独立分支 dsh-review/pr-<n>。
 *
 * 不覆盖同名分支、不动未提交改动：工作区脏时 git 自己拒绝，错误原样上抛。
 */
export async function prepareReviewBranch(repoRoot, input, options = {}) {
  const { signal } = options
  const number = input.number
  if (!Number.isInteger(number) || number <= 0) throw new GitError('bad-request', 'PR 编号不合法')

  if (input.sameRepo === true) {
    const headBranch = typeof input.headBranch === 'string' ? input.headBranch : ''
    if (headBranch === '') throw new GitError('bad-request', 'PR 没有 head 分支名，无法切换')
    // 已经在 PR 提交上：只切分支（甚至已经在目标分支就什么都不做），不重复 fetch
    if (input.alreadyAtHead === true) {
      const current = await readHead(repoRoot)
      if (current.branch !== headBranch) await runGit(repoRoot, ['switch', headBranch], { signal })
      const head = await readHead(repoRoot)
      return { branch: head.branch, head: head.head, fetched: false }
    }
    // 用本机 origin：该仓库用户本来就能推拉，不需要插件带令牌
    await runGit(repoRoot, ['fetch', '--no-tags', 'origin', headBranch], { signal, timeoutMs: 5 * 60 * 1000 })
    await runGit(repoRoot, ['switch', headBranch], { signal })
    const head = await readHead(repoRoot)
    return { branch: head.branch, head: head.head, fetched: true }
  }

  const branch = reviewBranchName(number)
  try {
    await runGit(repoRoot, [
      ...reviewAuthArgs(input.user, input.token),
      'fetch', '--no-tags', input.url, '+' + input.remoteRef + ':refs/heads/' + branch
    ], { signal, timeoutMs: 5 * 60 * 1000 })
  } catch (error) {
    throw mapGitAuthError(error, { user: input.user, url: input.url, hint: input.authHint })
  }
  await runGit(repoRoot, ['switch', branch], { signal })
  const head = await readHead(repoRoot)
  return { branch: head.branch, head: head.head }
}

/**
 * 把 PR 的代码克隆到一个指定目录，并切到 PR 的分支。
 *
 * targetDir 必须是绝对路径且不存在（或为空目录）：不覆盖已有目录里的任何东西。
 */
export async function cloneForReview(targetDir, input, options = {}) {
  const { signal } = options
  const target = path.resolve(targetDir)
  if (!path.isAbsolute(targetDir)) throw new GitError('bad-request', '目标目录必须是绝对路径')
  if (existsSync(target)) {
    const entries = await readdir(target)
    if (entries.length > 0) throw new GitError('target-exists', '目标目录已存在且不为空：' + target)
  } else {
    await mkdir(target, { recursive: true })
  }
  const branch = typeof input.branch === 'string' && input.branch !== ''
    ? input.branch
    : reviewBranchName(input.number)
  try {
    await runGit(target, [
      ...reviewAuthArgs(input.user, input.token),
      'clone', '--progress', input.url, '.'
    ], { signal, timeoutMs: 15 * 60 * 1000 })
    // 克隆下来的仓库 origin 就是 PR 所在仓库：直接用 origin 的分支，不必再拼 refs/pull
    await runGit(target, ['fetch', '--no-tags', 'origin', '--prune'], { signal, timeoutMs: 5 * 60 * 1000 })
    await runGit(target, ['switch', branch], { signal })
  } catch (error) {
    throw mapGitAuthError(error, { user: input.user, url: input.url, hint: input.authHint })
  }
  const head = await readHead(target)
  return { path: target, branch: head.branch, head: head.head }
}

/** 项目里找与某个远端仓库对应的本地仓库根（按 origin URL 匹配）。 */
export async function findLocalRepoFor(rootPaths, repoFullName) {
  const wanted = String(repoFullName).toLowerCase()
  for (const candidate of Array.isArray(rootPaths) ? rootPaths : []) {
    if (typeof candidate !== 'string' || candidate === '') continue
    const repo = await resolveRepo(candidate)
    if (!repo?.repoRoot) continue
    const remote = await runGit(repo.repoRoot, ['config', '--get', 'remote.origin.url'], { allowFailure: true })
    if (remote.code !== 0) continue
    const url = remote.stdout.toString('utf8').trim().toLowerCase().replace(/\\/g, '/').replace(/\.git$/, '')
    if (url.includes('/' + wanted)) return { rootPath: normalizeSlashes(repo.repoRoot) }
  }
  return null
}

/** origin 匹配的是哪个远端仓库（base / head / 都不是）。 */
export async function originMatches(repoRoot, fullNames) {
  const remote = await runGit(repoRoot, ['config', '--get', 'remote.origin.url'], { allowFailure: true })
  if (remote.code !== 0) return []
  const url = remote.stdout.toString('utf8').trim().toLowerCase().replace(/\\/g, '/').replace(/\.git$/, '')
  return (Array.isArray(fullNames) ? fullNames : [])
    .filter((name) => typeof name === 'string' && name !== '' && url.includes('/' + name.toLowerCase()))
}

/**
 * 切换分支。
 *
 * 用 `git switch`，工作区与索引怎么处理**完全交给 git**（与 VS Code 的默认行为一致）：
 * 改动能带过去就带过去；会被覆盖时 git 自己拒绝，错误原文原样上抛，
 * 由界面提示用户先提交或暂存 —— 这里不自动 stash、不 force。
 */
export async function switchBranch(repoRoot, branchName, options = {}) {
  if (typeof branchName !== 'string' || branchName === '') {
    throw new GitError('bad-request', '缺少分支名')
  }
  const { signal } = options
  await assertBranchName(repoRoot, branchName, signal)

  await runGit(repoRoot, ['switch', branchName], { signal })
  const head = await readHead(repoRoot)
  return { branch: head.branch, head: head.head }
}

/* ===========================================================================
 * 创建分支（可以携带未提交改动）
 *
 * 先讲清 git 的语义，因为它决定了这里**不需要**什么：
 *
 *  - 从当前 HEAD 建分支 = 只写 `refs/heads/<name>` 与 `HEAD` 两个文件，索引与工作区
 *    一个字节都不动。所以「有未提交改动」根本不影响创建，改动天然跟着走，连 stash 都不需要
 *    （实测：暂存/未暂存切分、已暂存新文件、删除、未跟踪文件全部原样保留）。
 *  - 从**别的** ref 建分支才会动工作区：git 会在两棵树之间做一次两路合并，
 *    脏文件与 `HEAD..base` 的差异重叠时拒绝（"would be overwritten by checkout"），
 *    未跟踪文件在 base 里存在时也拒绝（"untracked working tree files would be
 *    overwritten"）。预判用的就是这两条，见 predictCollision()。
 *  - 合并 / 变基 / 拣选 / 回退进行中时 git 的 `switch` 是硬拒绝（128），`branch` 不受限。
 *
 * 因此只有两个正交选择，组合就是全部行为：
 *    base      ：'HEAD'（默认，零风险）或任意可解析的 ref
 *    checkout  ：建完是否立刻切过去
 *
 * 为什么**没有**「先 stash 再搬过去」这一档：base=HEAD 时不需要；跨 base 无重叠时 git
 * 自己就会带过去、也不需要；跨 base 有重叠时 `stash apply --index` 必然在**同样的那几个
 * 文件**上产生冲突（merge 语义决定的，实测），等于明知会冲突还要硬搬。所以撞车时给的是
 * 两个零风险出口：改为从当前分支创建，或只建分支（不切换）。不做 stash、不做 force。
 * =========================================================================== */

/** 进行中操作的中文名（只用于拼给人看的文案）。 */
const PROGRESS_LABELS = Object.freeze({
  merge: '合并',
  rebase: '变基',
  'cherry-pick': '拣选',
  revert: '回退'
})

/**
 * 解析创建基准。
 *
 * `kind` 用 `--symbolic-full-name` 判定（本地分支 / 远端跟踪引用 / 其它），不用文本猜测；
 * `tracking` 只在「远端引用的分支段与新分支同名」时非空（base=origin/topic、name=topic），
 * 因为那正是用户想要的跟踪关系。其余情况一律 `--no-track`：跨基准创建时把 `origin/dev`
 * 设成特性分支的上游，`push.default=simple` 下第一次 push 就会卡住。
 */
async function resolveCreateBase(repoRoot, ref, name, signal) {
  if (ref === 'HEAD') {
    const head = await runGit(repoRoot, ['rev-parse', '--verify', '--quiet', 'HEAD'], { signal, allowFailure: true })
    return {
      ref,
      kind: 'head',
      sha: head.code === 0 ? head.stdout.toString('utf8').trim() : null,
      tracking: null
    }
  }

  const commit = await runGit(repoRoot, ['rev-parse', '--verify', '--quiet', ref + '^{commit}'], {
    signal,
    allowFailure: true
  })
  if (commit.code !== 0) {
    throw new GitError('base-not-found', '找不到创建基准 ' + ref + '：它可能还没有 fetch 到本地')
  }
  const sha = commit.stdout.toString('utf8').trim()

  const symbolic = await runGit(repoRoot, ['rev-parse', '--symbolic-full-name', ref], { signal, allowFailure: true })
  const full = symbolic.code === 0 ? symbolic.stdout.toString('utf8').trim() : ''
  if (full.startsWith('refs/heads/')) return { ref, kind: 'local', sha, tracking: null }
  if (full.startsWith('refs/remotes/')) {
    const short = full.slice('refs/remotes/'.length)
    const tracking = short.length > name.length + 1 && short.endsWith('/' + name) ? short : null
    return { ref, kind: 'remote', sha, tracking }
  }
  // tag / sha / 表达式：能解析成提交就能当基准，但没有「跟踪」这回事
  return { ref, kind: 'commit', sha, tracking: null }
}

/**
 * 预判「跨基准创建会不会被 git 拒绝」。
 *
 * 判定与 git 自己的拒绝规则一一对应（实测，见 docs/BRANCH-CREATE.md §1.2）：
 *  - 脏路径（已暂存 / 未暂存 / 删除 / 已暂存的新文件 / 未跟踪）∩ `HEAD..base` 的差异路径 → 拒绝
 *  - 未跟踪文件在 base 里存在 → 拒绝（哪怕内容完全一致也拒绝，实测）
 *
 * `--no-renames` 让「base 里被重命名」表现为 `D 旧路径 + A 新路径`，两条路径都落进差异集合里，
 * 不需要单独处理 R 条目。返回的是**预测**：最终裁决权在 git，预检若与之不符以 git 原文为准。
 */
async function predictCollision(repoRoot, baseSha, files, signal) {
  const dirtyPaths = new Set()
  const untrackedPaths = new Set()
  for (const file of files) {
    if (file.untracked) {
      untrackedPaths.add(file.path)
      dirtyPaths.add(file.path)
      continue
    }
    if (file.staged || file.unstaged || file.conflicted) dirtyPaths.add(file.path)
  }
  if (baseSha === null || dirtyPaths.size === 0) return { tracked: [], untracked: [] }

  const result = await runGit(repoRoot, ['diff', '--no-renames', '--name-status', '-z', 'HEAD', baseSha], { signal })
  const tokens = result.stdout.toString('utf8').split('\u0000')
  const tracked = []
  const untracked = []
  for (let index = 0; index + 1 < tokens.length; index += 2) {
    const filePath = tokens[index + 1]
    if (tokens[index] === '' || !filePath || !dirtyPaths.has(filePath)) continue
    // 未跟踪 ⇒ 不在 HEAD 里 ⇒ 它在 base 里出现一定表现为 A；其余都算已跟踪文件的重叠
    if (untrackedPaths.has(filePath)) untracked.push(filePath)
    else tracked.push(filePath)
  }
  tracked.sort(naturalCompare)
  untracked.sort(naturalCompare)
  return { tracked, untracked }
}

/** 撞车时的错误文案：把文件列出来（最多 8 个），并给出两个零风险出口。 */
function overwriteMessage(ref, collision) {
  const all = collision.tracked.concat(collision.untracked)
  const shown = all.slice(0, 8)
  const rest = all.length - shown.length
  return '有 ' + all.length + ' 个文件的改动与 ' + ref + ' 的差异重叠，git 会拒绝这次切换：\n'
    + shown.map((item) => '  ' + item).join('\n')
    + (rest > 0 ? '\n  …另有 ' + rest + ' 个' : '')
    + '\n可以：改为从当前分支创建（改动零风险跟随），或者只建分支不切换。'
}

/**
 * 创建前的检查阶段：只读地判断「能不能建、从哪建」，能建才把基准算出来。
 *
 * 拒绝一律抛 GitError（与其余分支操作同一套错误语义），并且都发生在**任何写操作之前**，
 * 所以失败时仓库状态一定是原样的。
 *
 * @returns {Promise<{base: object, head: object}>}
 */
async function planCreateBranch(repoRoot, request, options) {
  const { signal } = options
  const { name, base, checkout } = request

  const head = await readHead(repoRoot)
  const unborn = head.head === null

  await assertBranchName(repoRoot, name, signal)
  if (await localBranchExists(repoRoot, name, signal)) {
    throw new GitError('branch-exists', '本地已经有这个分支：' + name)
  }

  const resolved = await resolveCreateBase(repoRoot, base, name, signal)

  if (!checkout) {
    // `git branch <name> <base>` 在没有任何提交的仓库里会失败（HEAD 不是合法对象名），
    // 这种状态下「只建分支」不是一个可达状态，直接说清楚，而不是让 git 用一句话失败。
    if (unborn) throw new GitError('unborn', '仓库还没有任何提交：只能创建并切换分支')
    return { base: resolved, head }
  }

  const inProgress = readInProgress(await readGitDir(repoRoot, signal))
  if (inProgress !== null) {
    throw new GitError('in-progress',
      '正在' + PROGRESS_LABELS[inProgress] + '，git 不允许切换分支：'
      + '先结束或中止它，或者只建分支（不切换）')
  }

  // 从当前 HEAD 建：不写工作区、不会撞车，改动自动跟随 —— 到此为止，
  // 连工作区状态都不用读（这是默认路径，不能为大仓库多付一次 porcelain 的钱）
  if (resolved.kind === 'head') return { base: resolved, head }

  const entries = await readWorkingEntries(repoRoot, signal)
  const collision = await predictCollision(repoRoot, resolved.sha, entries.files, signal)
  if (collision.tracked.length + collision.untracked.length > 0) {
    throw new GitError('would-overwrite', overwriteMessage(base, collision), {
      base,
      tracked: collision.tracked,
      untracked: collision.untracked
    })
  }
  // 脏但与 base 无重叠：git 自己会把改动带过去（实测保留暂存/未暂存切分）
  return { base: resolved, head }
}

/** `switch -c` 的参数：从 HEAD 建不带起始点；跨基准用解析出的 sha，保证预检与执行看同一棵树。 */
function switchCreateArgs(name, base) {
  const args = ['switch', '-c', name]
  if (base.kind === 'head') return args
  if (base.tracking !== null) return [...args, '--track', base.tracking]
  return [...args, '--no-track', base.sha]
}

/**
 * 创建分支（可携带未提交改动）。
 *
 * 先跑 `planCreateBranch` 做完全部判定，再执行唯一一条 git 命令 —— 判定与执行之间
 * 没有第二套规则，失败时也一定什么都没做。
 *
 * @param {string} repoRoot
 * @param {{name: string, base: string, checkout: boolean}} request
 * @param {{signal?: AbortSignal}} options
 */
export async function createBranch(repoRoot, request, options = {}) {
  const { signal } = options
  const { name, base, checkout } = request
  const plan = await planCreateBranch(repoRoot, request, options)

  if (checkout) {
    // head：从当前 HEAD 建（不带起始点，实测不碰索引与工作区）；
    // 跨基准：带起始点走 git 自己的两路合并，改动无重叠时它会一起带过去
    await runGit(repoRoot, switchCreateArgs(name, plan.base), { signal })
  } else {
    // 只建 ref：HEAD 与工作区一个字节都不动，改动仍属于原分支
    await runGit(repoRoot, ['branch', name, plan.base.sha], { signal })
  }

  const after = await readHead(repoRoot)
  const entries = await readWorkingEntries(repoRoot, signal)
  return {
    branch: after.branch,
    head: after.head,
    previousBranch: plan.head.branch,
    previousHead: plan.head.head,
    base: { ref: base, kind: plan.base.kind, sha: plan.base.sha },
    switched: checkout,
    carried: countStatus(entries.files)
  }
}

/**
 * 生成提交说明用的差异文本。
 *
 * 与提交规则对齐：有已暂存的改动就只看索引（`git diff --cached`）；
 * 索引干净时才看工作区 —— `git diff HEAD` 覆盖已跟踪的改动，
 * 未跟踪文件另列一份路径清单（git diff 不会显示它们，
 * 只新建文件时若不带这份清单，模型会收到「没有改动」）。
 * 两边都没有差异时返回 null。
 */
export async function commitDiffText(repoRoot, options = {}) {
  const { signal } = options
  const staged = await runGit(repoRoot, ['diff', '--cached', '--stat', '--patch'], { signal })
  const stagedText = staged.stdout.toString('utf8')
  if (stagedText.trim() !== '') return { source: 'staged', text: stagedText }

  // 还没有第一个提交时没有 HEAD 可比；那是「全是新文件」的合法状态，不是失败，
  // 所以先显式问一次 HEAD 在不在，而不是让 `git diff HEAD` 报错再当没看见。
  const headCheck = await runGit(repoRoot, ['rev-parse', '--verify', '--quiet', 'HEAD'], { signal, allowFailure: true })
  const workingText = headCheck.code === 0
    ? (await runGit(repoRoot, ['diff', 'HEAD', '--stat', '--patch'], { signal })).stdout.toString('utf8').trimEnd()
    : ''
  const listed = await runGit(repoRoot, ['ls-files', '--others', '--exclude-standard', '-z'], { signal })
  const untracked = listed.stdout.toString('utf8').split('\0').filter((item) => item !== '')

  if (workingText === '' && untracked.length === 0) return null
  const parts = []
  if (workingText !== '') parts.push(workingText)
  if (untracked.length > 0) {
    parts.push(['新文件（未跟踪）：', ...untracked.map((item) => '  ' + item)].join('\n'))
  }
  return { source: 'unstaged', text: parts.join('\n\n') }
}

/** 把相对路径解析进 root，并拒绝逃逸。 */
export function resolveInside(root, relPath) {
  const normalizedRoot = path.resolve(root)
  const abs = path.resolve(normalizedRoot, relPath ?? '')
  const rel = path.relative(normalizedRoot, abs)
  if (rel.startsWith('..') || path.isAbsolute(rel)) {
    throw new GitError('outside-root', '路径不在仓库根目录内：' + relPath)
  }
  if (rel.split(path.sep).includes('.git')) {
    throw new GitError('forbidden-path', '不允许访问 .git 内部路径')
  }
  return abs
}

/** 归一化成绝对路径 + 正斜杠。 */
export function normalizeSlashes(p) {
  if (typeof p !== 'string') return ''
  return p.replace(/\\/g, '/')
}

/** 自然序、忽略大小写的比较（目录/文件名用）。 */
export function naturalCompare(a, b) {
  return String(a).localeCompare(String(b), undefined, { numeric: true, sensitivity: 'base' })
}

function stripTrailingCr(line) {
  return line.endsWith('\r') ? line.slice(0, -1) : line
}

function stripBom(text) {
  return text.charCodeAt(0) === 0xfeff ? text.slice(1) : text
}

function looksBinary(buffer) {
  const probe = buffer.subarray(0, 8000)
  return probe.includes(0)
}

function clampInt(value, min, max, fallback) {
  const n = Number.parseInt(value, 10)
  if (!Number.isFinite(n)) return fallback
  return Math.min(max, Math.max(min, n))
}

const LANGUAGE_BY_EXT = {
  js: 'javascript', mjs: 'javascript', cjs: 'javascript', jsx: 'javascript',
  ts: 'typescript', mts: 'typescript', cts: 'typescript', tsx: 'typescript',
  json: 'json', jsonc: 'json', json5: 'json',
  css: 'css', scss: 'scss', less: 'less', sass: 'sass',
  html: 'html', htm: 'html', vue: 'html', svelte: 'html',
  md: 'markdown', markdown: 'markdown', mdx: 'markdown',
  py: 'python', pyi: 'python', ipynb: 'json',
  go: 'go', rs: 'rust', java: 'java', kt: 'kotlin', kts: 'kotlin',
  c: 'c', h: 'c', cc: 'cpp', cpp: 'cpp', cxx: 'cpp', hpp: 'cpp', hh: 'cpp',
  cs: 'csharp', fs: 'fsharp', vb: 'vb',
  rb: 'ruby', php: 'php', swift: 'swift', m: 'objectivec', mm: 'objectivec',
  sh: 'shell', bash: 'shell', zsh: 'shell', fish: 'shell', ps1: 'powershell', psm1: 'powershell',
  bat: 'bat', cmd: 'bat',
  yml: 'yaml', yaml: 'yaml', toml: 'ini', ini: 'ini', cfg: 'ini', conf: 'ini', env: 'ini',
  xml: 'xml', svg: 'xml', xsl: 'xml', csproj: 'xml', props: 'xml',
  sql: 'sql', graphql: 'graphql', gql: 'graphql',
  lua: 'lua', r: 'r', dart: 'dart', scala: 'scala', clj: 'clojure', ex: 'elixir', exs: 'elixir',
  dockerfile: 'dockerfile', makefile: 'makefile', cmake: 'makefile',
  txt: 'text', log: 'text', csv: 'text', tsv: 'text'
}

const LANGUAGE_BY_NAME = {
  dockerfile: 'dockerfile', makefile: 'makefile', 'cmakelists.txt': 'makefile',
  '.gitignore': 'ini', '.gitattributes': 'ini', '.npmrc': 'ini', '.editorconfig': 'ini',
  '.env': 'ini', 'license': 'text', 'readme': 'markdown'
}

/** 从路径推断语言（供客户端着色与图标）。 */
export function languageForPath(p) {
  const base = path.basename(String(p || '')).toLowerCase()
  if (LANGUAGE_BY_NAME[base]) return LANGUAGE_BY_NAME[base]
  const ext = path.extname(base).slice(1).toLowerCase()
  return LANGUAGE_BY_EXT[ext] || 'text'
}

// ---------------------------------------------------------------------------
// 远端：读地址 / 检测更新（fetch）
// ---------------------------------------------------------------------------

/** fetch 的默认超时：网络操作比本地 git 慢，给足但必须有上限。 */
const FETCH_TIMEOUT_MS = 30_000

/**
 * 读 origin 的地址（没有配置返回 null）。
 * 只读本地配置，不联网。
 */
async function readRemoteUrl(repoRoot, options = {}) {
  const { signal } = options
  const result = await runGit(repoRoot, ['config', '--get', 'remote.origin.url'], { signal, allowFailure: true })
  if (result.code !== 0) return null
  const url = result.stdout.toString('utf8').trim()
  return url === '' ? null : url
}

/**
 * 检测更新：`git fetch --prune` 之后重新计算 ahead/behind。
 *
 * 这是**只读**操作：只更新远端跟踪引用（`refs/remotes/*`），不动工作区、不动本地分支、
 * 不做 merge/rebase —— 所以它不属于"版本控制写操作"。认证失败会立刻返回错误
 * （`GIT_TERMINAL_PROMPT=0` + 空 `GIT_ASKPASS`，不会挂住等输入）。
 *
 * @returns {Promise<{url: string, branch: string|null, head: string|null, upstream: string|null, ahead: number, behind: number, fetchedAt: number}>}
 */
export async function fetchRemote(repoRoot, options = {}) {
  const { signal, timeoutMs = FETCH_TIMEOUT_MS } = options
  const url = await readRemoteUrl(repoRoot, { signal })
  if (url === null) throw new GitError('no-remote', '这个仓库没有配置远端（origin）')

  await runGit(repoRoot, ['fetch', '--prune', '--quiet'], { signal, timeoutMs })
  const head = await readHead(repoRoot)
  return { url, ...head, fetchedAt: Date.now() }
}
