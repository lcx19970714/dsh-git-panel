/**
 * dsh-git-panel —— Host 半体（纯 ESM，只用 node 内置模块 + host/git.js）
 *
 * 注册方式（平台约束见 docs/ARCHITECTURE.md §3.1）：
 *   ctx.inject(['connection'], (c) => c.effect(() => c.connection.rpc.handle('/dsh-git', handler), label))
 * 通道用单段路径 `/dsh-git`（`/api` 保留，注册会抛错）。
 *
 * handler 契约（host-api.md §2.1）：返回 {ok:true,value} | {ok:false,error:{code,message,details}}；
 * **绝不向外抛** —— 抛出会变成 HTTP 500 纯文本，丢掉错误码。
 *
 * 端点（architecture.md §3，路径一律由 Host 规范化并校验不逃逸出根）：
 *   project/resolve { cwd?, sessionId? }        -> { projectRoot, roots, warnings }
 *   roots/add       { projectRoot, path }       -> { projectRoot, roots, warnings }
 *   roots/remove    { projectRoot, path }       -> { projectRoot, roots, warnings }
 *   roots/hide      { projectRoot, path }       -> { projectRoot, roots, warnings }（持久化隐藏，项目本身不可隐藏）
 *   roots/unhide    { projectRoot, path }       -> { projectRoot, roots, warnings }
 *   roots/stats     { paths: string[] }         -> { summaries: [{path, counts, adds, dels, binary, truncated} | {path, error}] }
 *   status          { rootPath }                -> StatusResult + dirty
 *   diff            { rootPath, path, … }       -> DiffResult
 *   remote/fetch    { rootPath }               -> {url, branch, head, upstream, ahead, behind, fetchedAt}（git fetch，只读）
 *   file/read       { rootPath, path }          -> FileResult（含 hash/bom/eol，保存时要用）
 *   file/write      { rootPath, path, text, expectedHash|force, eol, bom } -> WriteResult
 *   index/stage     { rootPath, path, action }  -> { path, action }（stage = git add，unstage = git restore --staged）
 *   index/discard   { rootPath, path }          -> { path, action, kind }（已跟踪 = 工作区回到索引；未跟踪 = 删除文件）
 *   index/stage-group { rootPath, scope }       -> { scope }（stage-unstaged / stage-untracked / unstage）
 *   commit          { rootPath, message }       -> { head, subject }（只提交已暂存内容）
 *   commit/message  { rootPath }                -> { message, model, source }（按设置里的模型生成）
 *   models/list     {}                          -> { models: [{ref, providerName, modelName}] }
 *   settings/get    {}                          -> { commitModel }
 *   settings/set    { commitModel }             -> { commitModel }
 *   tree/list       { rootPath, path }          -> TreeResult
 *
 * v1 没有 Config（不需要 schemastery），也没有 AI-facing tool。
 */
import { realpath, stat } from 'node:fs/promises'
import path from 'node:path'

import {
  GitError,
  fetchRemote,
  listDirectory,
  normalizeSlashes,
  readDiff,
  readStatus,
  readStatusSummary,
  summarizeFiles,
  readHead,
  readTextFile,
  runGit,
  naturalCompare,
  resolveInside,
  resolveRepo,
  stageFile,
  stageGroup,
  discardFile,
  commitIndex,
  commitDiffText,
  listBranches,
  switchBranch,
  trackRemoteBranch,
  createBranch,
  pushBranch,
  同步分支,
  readBranchState,
  writeTextFile,
  prepareReviewBranch,
  cloneForReview,
  findLocalRepoFor,
  originMatches,
  headShaOf,
  remoteInfoFor,
  listRemoteBranches,
  remoteSyncState,
  cleanupDeletedBranch,
  branchCommits,
  branchDiffText,
  pullBranch,
  拉取自分支,
  remoteTrackingRefs,
  deleteBranch
} from './host/git.js'
import { 读取冲突, 标记冲突解决 } from './host/conflicts.js'
import { 创建Python后端 } from './host/python.js'
import { mergeBranches } from './host/branches.js'
import { ignoreFile, probeIgnoreFile } from './host/ignore.js'
import { generatePullText } from './host/pr-text.js'
import { checkPluginUpdate, pluginInfo } from './host/plugin-meta.js'
import { pdfAssetRoutes, readPreview } from './host/preview.js'
import { createReviewLog } from './host/review-log.js'
import { createRemotes } from './host/remotes/index.js'
import {
  listModels,
  parseRef,
  readSettings,
  requireModel,
  writeSettings,
  generateCommitMessage
} from './host/models.js'
import { generateReview } from './host/review.js'
import { buildCommentSessionPrompt, findWorkspaceForSession, startSessionReview } from './host/session-review.js'
import { resolveRoots, addExtraRoot, removeExtraRoot, hideRoot, unhideRoot, setRootIgnores } from './host/roots.js'

export const name = 'dsh-git-panel'

/**
 * 传输层用 `connection.fetch.register` 注册**精确 Fetch 路由**，不用 `connection.rpc.handle`。
 *
 * 原因（已实测，有堆栈）：
 *  · `rpc.handle('dsh-git', fn)` 内部要执行 `owner.effect(() => owner.webServer.register(route))`，
 *    而 `owner`（服务读出的 ctx）解析不到 `webServer` —— 该服务由 dsh-host-webserver 这个 entry
 *    自己的 fiber 提供，不是根级服务，于是抛
 *    `Error: cannot get property "webServer" without inject`，路由永远挂不上 → 客户端 405。
 *  · `connection.fetch.register({ path, methods, fetch })` 的 effect 体只操作连接服务自己的
 *    `fetchRoutes` 表，完全不碰 `webServer`，路由由连接插件的 `/api` carrier 分发。
 *    这也是同环境里正常工作的 dsh-runner 的做法（`/api/dsh-runner/<endpoint>`）。
 *
 * 依赖用命令式 `ctx.inject(['connection'], cb)`：本 App 的宿主 Loader 不把模块导出的
 * `inject` 传进 fiber，只有命令式 inject 才会把服务放进当前 fiber 的 store。
 */

/** 所有路由都挂在框架已授权并鉴权的 `/api` 之下（不能自己注册 `/api` 通道）。 */
export const RPC_CHANNEL = '/api'

/** 本插件的路由命名空间：`/api/dsh-git/<endpoint>`。 */
export const RPC_NAMESPACE = 'dsh-git'

/** 客户端可调用的端点清单（也用于日志）。 */
export const ENDPOINTS = Object.freeze([
  'project/resolve',
  'roots/add',
  'roots/remove',
  'roots/hide',
  'roots/unhide',
  'roots/ignore/set',
  'roots/stats',
  'status',
  'remote/fetch',
  'diff',
  'conflict/read',
  'conflict/resolve',
  'preview/read',
  'file/read',
  'file/reveal',
  'file/write',
  'python/environments',
  'python/start',
  'python/poll',
  'python/input',
  'python/stop',
  'index/stage',
  'index/discard',
  'ignore/probe',
  'ignore/add',
  'index/stage-group',
  'branches/list',
  'branch/switch',
  'branch/track',
  'branch/pull',
  'branch/pull-from',
  'branch/create',
  'branch/push',
  'branch/sync',
  'branch/cleanup',
  'branch/delete',
  'remote/branches',
  'remote/branch/delete',
  'accounts/list',
  'accounts/add',
  'accounts/update',
  'accounts/token',
  'accounts/remove',
  'remote/repos',
  'remote/detail',
  'remote/merged-pulls',
  'remote/pr-counts',
  'remote/pull',
  'remote/pull/file',
  'remote/pull/review',
  'remote/pull/ai-review',
  'remote/pull/prepare-review',
  'remote/pull/session-review',
  'remote/pull/clone-for-review',
  'remote/pull/comment',
  'remote/pull/state',
  'remote/pull/test',
  'remote/pull/pass',
  'remote/pull/merge',
  'remote/clone',
  'commit',
  'commit/message',
  'pr/prepare',
  'pr/linked',
  'pr/generate',
  'pr/create',
  'plugin/info',
  'plugin/update',
  'models/list',
  'settings/get',
  'settings/set',
  'tree/list'
])

/* --------------------------------------------------------------- 状态缓存 */

const STATUS_CACHE_TTL_MS = 1200
const STATUS_CACHE_MAX = 64
/** 一次「储存库」汇总最多查多少个仓库：再多就该用户自己收敛根列表了。 */
const STATS_MAX_ROOTS = 32
/** 汇总时同时跑的 git 数量：够快，又不会在几十个仓库的项目里起一屏进程。 */
const STATS_CONCURRENCY = 4

/** 进程内小缓存：只缓存 status 与仓库汇总；file/read 永不缓存（文件可能被编辑）。 */
function createTtlCache() {
  const entries = new Map()
  return {
    read(key) {
      const entry = entries.get(key)
      if (entry === undefined) return undefined
      if (Date.now() - entry.at > STATUS_CACHE_TTL_MS) {
        entries.delete(key)
        return undefined
      }
      return entry.value
    },
    write(key, value) {
      if (entries.has(key)) entries.delete(key)
      if (entries.size >= STATUS_CACHE_MAX) {
        const oldest = entries.keys().next()
        if (oldest.done !== true) entries.delete(oldest.value)
      }
      entries.set(key, { at: Date.now(), value })
    },
    clear() {
      entries.clear()
    }
  }
}

const statusCache = createTtlCache()
const summaryCache = createTtlCache()

function cacheKeyOf(rootPath) {
  const normalized = normalizeSlashes(path.resolve(rootPath))
  return process.platform === 'win32' ? normalized.toLowerCase() : normalized
}

/** 根集合变化 / 任何写操作后：清空所有读缓存。 */
export function clearStatusCache() {
  statusCache.clear()
  summaryCache.clear()
}

/** 已算过的 status 直接摊平成汇总，避免对同一个仓库再跑一遍 git。 */
function summarizeStatus(value) {
  return { counts: value.counts, ...summarizeFiles(value.files), truncated: value.truncated }
}

/** 小并发池：保持结果顺序，逐个 await 太慢，全并发又可能起几十个 git 进程。 */
async function mapWithLimit(items, limit, task) {
  const results = new Array(items.length)
  let next = 0
  await Promise.all(Array.from({ length: Math.min(limit, items.length) }, async () => {
    while (next < items.length) {
      const index = next
      next += 1
      results[index] = await task(items[index], index)
    }
  }))
  return results
}

/* ----------------------------------------------------------------- 信封 */

const ok = (value) => ({ ok: true, value })
const fail = (code, message, details = {}) => ({ ok: false, error: { code, message, details } })

/** Node 系统错误 → 稳定的错误码（git 自己的 GitError.code 不经过这张表）。 */
const ERRNO_TO_CODE = Object.freeze({
  ENOENT: 'not-found',
  ENOTDIR: 'not-a-directory',
  EISDIR: 'not-a-file',
  EACCES: 'forbidden-path',
  EPERM: 'forbidden-path',
  ENAMETOOLONG: 'bad-path',
  ELOOP: 'bad-path',
  ENOSPC: 'internal',
  EMFILE: 'internal'
})

function plainDetails(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value) ? value : {}
}

/** 把任意异常收敛成 rpcErrorSchema 认得的 {code,message,details}。 */
function mapError(error) {
  if (error instanceof GitError) {
    return {
      code: typeof error.code === 'string' && error.code !== '' ? error.code : 'internal',
      message: typeof error.message === 'string' && error.message !== '' ? error.message : 'git 操作失败',
      details: plainDetails(error.details)
    }
  }
  const code = typeof error?.code === 'string' ? ERRNO_TO_CODE[error.code] : undefined
  const message = error instanceof Error ? error.message || error.name : String(error ?? '未知错误')
  return {
    code: code ?? 'internal',
    message: message === '' ? '未知错误' : message,
    details: code === undefined ? {} : { errno: error.code }
  }
}

/* ----------------------------------------------------------------- 工具 */

async function statOrNull(target) {
  try {
    return await stat(target)
  } catch {
    return null
  }
}

function requireString(value, field) {
  if (typeof value !== 'string' || value.trim() === '') {
    throw new GitError('bad-request', `缺少参数 ${field}`)
  }
  // 不 trim：Windows 允许文件名以空格开头，路径必须原样使用
  return value
}

function requireAbsolute(value, field) {
  const raw = requireString(value, field)
  if (!path.isAbsolute(raw)) {
    throw new GitError('bad-request', `参数 ${field} 必须是绝对路径：${raw}`)
  }
  return path.resolve(raw)
}

function requireBoolean(value, field) {
  if (typeof value !== 'boolean') {
    throw new GitError('bad-request', `参数 ${field} 必须是布尔值`)
  }
  return value
}

function asObject(payload) {
  return payload !== null && typeof payload === 'object' && !Array.isArray(payload) ? payload : {}
}

/** 区分「目录不存在」与「存在但不是仓库」，给客户端更准的提示。 */
async function notARepositoryError(target) {
  const info = await statOrNull(target)
  if (!info) return new GitError('not-found', `目录不存在：${normalizeSlashes(target)}`)
  if (!info.isDirectory()) return new GitError('not-a-directory', `不是目录：${normalizeSlashes(target)}`)
  return new GitError('not-a-repository', `不是 git 仓库：${normalizeSlashes(target)}`)
}

/* ------------------------------------------------------- sessionId -> cwd */

/**
 * 解析项目目录：
 *   1. 显式 cwd（客户端从会话/工作区状态解析后传入）
 *   2. ctx.sessions.get(sessionId)?.header?.cwd（活会话）
 *   3. await ctx.get('sessionPersistence')?.stat(sessionId) → .header.cwd（冷会话）
 *   4. 都没有 → no-session
 * sessionId 是**不透明字符串**（session-<n> 或 UUID），不解析、不校验形状。
 */
async function resolveProjectCwd(ctx, request) {
  const explicit = request.cwd
  if (typeof explicit === 'string' && explicit.trim() !== '') {
    const cwd = requireAbsolute(explicit, 'cwd')
    await assertDirectory(cwd)
    return cwd
  }

  const sessionId = request.sessionId
  if (typeof sessionId !== 'string' || sessionId.trim() === '') {
    throw new GitError('no-session', '无法确定项目目录：请求既没有 cwd，也没有 sessionId')
  }
  const id = sessionId.trim()

  let cwd
  try {
    const sessions = ctx.sessions ?? ctx.get?.('sessions')
    const header = sessions?.get?.(id)?.header
    if (typeof header?.cwd === 'string' && header.cwd !== '') cwd = header.cwd
  } catch (error) {
    ctx.logger?.warn?.(`dsh-git-panel: 读取会话失败（${id}）：${describe(error)}`)
  }

  if (cwd === undefined) {
    const persistence = ctx.get?.('sessionPersistence')
    if (persistence && typeof persistence.stat === 'function') {
      try {
        const stored = await persistence.stat(id)
        const storedCwd = stored?.header?.cwd
        if (typeof storedCwd === 'string' && storedCwd !== '') cwd = storedCwd
      } catch (error) {
        ctx.logger?.warn?.(`dsh-git-panel: 读取会话持久化记录失败（${id}）：${describe(error)}`)
      }
    }
  }

  if (typeof cwd !== 'string' || cwd === '') {
    throw new GitError('no-session', `无法确定项目目录：会话 ${id} 没有工作区路径`)
  }
  const resolved = requireAbsolute(cwd, 'session cwd')
  await assertDirectory(resolved)
  return resolved
}

async function assertDirectory(target) {
  const info = await statOrNull(target)
  if (!info) throw new GitError('not-found', `项目目录不存在：${normalizeSlashes(target)}`)
  if (!info.isDirectory()) throw new GitError('not-a-directory', `项目目录不是文件夹：${normalizeSlashes(target)}`)
}

function describe(error) {
  if (error instanceof Error) return error.message || error.name
  return String(error)
}

/**
 * 「本地与远端不一致」时给创建 PR 的那句话。
 *
 * 每种状态有自己的下一步：能推的去推、该拉的去拉、被删的先收尾 —— 不合并成一句
 * 「还没推送」（那样用户永远不知道该点哪里）。
 */
function notSyncedMessage(branch, sync) {
  switch (sync.state) {
    case 'never-pushed':
      return '分支 ' + branch + ' 还没有推到 origin：先在变更页签点「推送到远端」，再创建 PR'
    case 'remote-deleted':
      return '远端分支 origin/' + branch + ' 已经被删除（多半是合并后删的）：先在变更页签点「收尾」，'
        + '切回默认分支并删掉本地分支，再从最新代码开新分支'
    case 'ahead':
      return '本地还有 ' + sync.ahead + ' 个提交没推到 origin：先推送，再创建 PR'
    case 'behind':
      return 'origin/' + branch + ' 上有 ' + sync.behind + ' 个你本地没有的提交：先「拉取当前分支最新代码」，再创建 PR'
    case 'diverged':
      return '本地与 origin/' + branch + ' 已经分叉（本地多 ' + sync.ahead + ' 个、远端多 ' + sync.behind + ' 个）：'
        + '先拉取并处理分叉，再创建 PR'
    case 'unknown':
      return '无法判断分支 ' + branch + ' 与远端的关系：先点「获取远程更新」再试'
    default:
      throw new Error('notSyncedMessage: 未处理的状态 ' + String(sync.state))
  }
}

/* ------------------------------------------------------------- 端点实现 */

function createDispatcher(ctx) {
  function Python调用(方法, 请求, signal) {
    if (!Python后端) throw new GitError('python-unavailable', '当前主机未提供 subprocess 服务，无法运行 Python')
    return Python后端[方法](请求, signal)
  }
  /* project/resolve --------------------------------------------------- */
  async function projectResolve(request) {
    const cwd = await resolveProjectCwd(ctx, request)
    const result = await resolveRoots(cwd, { logger: ctx.logger })
    ctx.logger?.info?.(
      `dsh-git-panel: project/resolve ${result.projectRoot} → ${result.roots.length} 个根` +
        (result.warnings.length > 0 ? `（${result.warnings.length} 条提示）` : '')
    )
    for (const warning of result.warnings) ctx.logger?.warn?.(`dsh-git-panel: ${warning}`)
    return result
  }

  /* roots/add & roots/remove ------------------------------------------ */
  async function rootsAdd(request) {
    const projectRoot = requireAbsolute(request.projectRoot, 'projectRoot')
    const target = requireAbsolute(request.path, 'path')
    const result = await addExtraRoot(projectRoot, target, { logger: ctx.logger })
    clearStatusCache()
    ctx.logger?.info?.(`dsh-git-panel: 已添加外部仓库 ${normalizeSlashes(target)}`)
    for (const warning of result.warnings) ctx.logger?.warn?.(`dsh-git-panel: ${warning}`)
    return result
  }

  async function rootsRemove(request) {
    const projectRoot = requireAbsolute(request.projectRoot, 'projectRoot')
    const target = requireAbsolute(request.path, 'path')
    const result = await removeExtraRoot(projectRoot, target, { logger: ctx.logger })
    clearStatusCache()
    ctx.logger?.info?.(`dsh-git-panel: 已移除外部仓库 ${normalizeSlashes(target)}`)
    return result
  }

  /* roots/hide & roots/unhide ----------------------------------------- */
  /** 隐藏 / 取消隐藏某个根：只持久化「不想在储存库里看到它」，不动仓库本身。 */
  async function rootsHide(request) {
    const projectRoot = requireAbsolute(request.projectRoot, 'projectRoot')
    const target = requireAbsolute(request.path, 'path')
    const result = await hideRoot(projectRoot, target, { logger: ctx.logger })
    clearStatusCache()
    ctx.logger?.info?.(`dsh-git-panel: 已隐藏仓库 ${normalizeSlashes(target)}`)
    return result
  }

  async function rootsUnhide(request) {
    const projectRoot = requireAbsolute(request.projectRoot, 'projectRoot')
    const target = requireAbsolute(request.path, 'path')
    const result = await unhideRoot(projectRoot, target, { logger: ctx.logger })
    clearStatusCache()
    ctx.logger?.info?.(`dsh-git-panel: 已取消隐藏 ${normalizeSlashes(target)}`)
    return result
  }

  /* roots/stats ------------------------------------------------------- */
  /**
   * 「储存库」列表行上的改动规模：每个仓库的改动文件数 + 增删行数。
   *
   * 一个请求查完所有仓库（客户端只有一次往返），单个仓库失败只影响它自己那一行 ——
   * 一个坏仓库不该让整张列表失去数字。能命中 status / summary 缓存时不重复跑 git。
   */
  async function rootsStats(request, signal) {
    const paths = request.paths
    if (!Array.isArray(paths) || paths.length === 0) {
      throw new GitError('bad-request', '缺少参数 paths')
    }
    if (paths.length > STATS_MAX_ROOTS) {
      throw new GitError('bad-request', `一次最多查询 ${STATS_MAX_ROOTS} 个仓库`)
    }

    const targets = []
    const seen = new Set()
    for (const raw of paths) {
      const target = requireAbsolute(raw, 'paths[]')
      const key = cacheKeyOf(target)
      if (seen.has(key)) continue
      seen.add(key)
      targets.push(target)
    }

    const summaries = await mapWithLimit(targets, STATS_CONCURRENCY, async (target) => {
      const displayPath = normalizeSlashes(target)
      try {
        const cachedStatus = statusCache.read(cacheKeyOf(target))
        if (cachedStatus !== undefined) {
          return { path: displayPath, ...summarizeStatus(cachedStatus) }
        }
        const repo = await resolveRepo(target)
        if (!repo?.repoRoot) throw new GitError('not-a-repository', `不是 Git 仓库：${displayPath}`)
        if (repo.bare) throw new GitError('not-a-repository', `裸仓库没有工作区：${displayPath}`)

        const repoRoot = normalizeSlashes(repo.repoRoot)
        const cached = summaryCache.read(repoRoot)
        if (cached !== undefined) return { path: displayPath, ...cached }

        const summary = await readStatusSummary(repoRoot, { signal })
        summaryCache.write(repoRoot, summary)
        return { path: displayPath, ...summary }
      } catch (error) {
        const mapped = mapError(error)
        return { path: displayPath, error: mapped.message }
      }
    })

    return { summaries }
  }

  /* status ------------------------------------------------------------ */
  async function status(request, signal) {
    const rootPath = requireAbsolute(request.rootPath, 'rootPath')
    const key = cacheKeyOf(rootPath)
    const cached = statusCache.read(key)
    if (cached !== undefined) return cached

    const repo = await resolveRepo(rootPath)
    if (!repo?.repoRoot) throw await notARepositoryError(rootPath)
    if (repo.bare) throw new GitError('not-a-repository', `裸仓库没有工作区：${normalizeSlashes(rootPath)}`)

    const repoRoot = normalizeSlashes(repo.repoRoot)
    const result = await readStatus(repoRoot, { withLineCounts: true, signal })
    const value = {
      ...result,
      rootPath: normalizeSlashes(rootPath),
      dirty: result.counts?.total ?? result.files.length
    }
    statusCache.write(key, value)
    return value
  }

  /* remote/fetch ------------------------------------------------------ */
  /**
   * 检测更新：`git fetch` 之后给最新的 ahead/behind。
   * 只更新远端跟踪引用，不改工作区与本地分支 —— 所以它仍是只读操作。
   */
  async function remoteFetch(request, signal) {
    const rootPath = requireAbsolute(request.rootPath, 'rootPath')
    const repo = await resolveRepo(rootPath)
    if (!repo?.repoRoot) throw await notARepositoryError(rootPath)
    const result = await fetchRemote(normalizeSlashes(repo.repoRoot), { signal })
    // fetch 会更新远端跟踪引用：ahead/behind 变了，缓存里的 status 立刻过期
    clearStatusCache()
    return result
  }

  /* diff -------------------------------------------------------------- */
  async function diff(request, signal) {
    const rootPath = requireAbsolute(request.rootPath, 'rootPath')
    const rawPath = requireString(request.path, 'path')

    const repo = await resolveRepo(rootPath)
    if (!repo?.repoRoot) throw await notARepositoryError(rootPath)
    const repoRoot = normalizeSlashes(repo.repoRoot)

    // resolveInside 负责拒绝 ../ 逃逸与 .git 内部路径；它也接受根内的绝对路径。
    const absolute = resolveInside(repoRoot, rawPath)
    const relPath = normalizeSlashes(path.relative(repoRoot, absolute))
    if (relPath === '' || relPath === '.') {
      throw new GitError('bad-request', 'diff 需要指定具体文件路径，而不是仓库根')
    }

    return readDiff(repoRoot, relPath, {
      staged: request.staged === true,
      contextLines: request.contextLines,
      ignoreWhitespace: request.ignoreWhitespace === true,
      untracked: request.untracked === true,
      signal
    })
  }

  async function 冲突操作(请求, signal, 解决) {
    const rootPath = requireAbsolute(请求.rootPath, 'rootPath')
    const 文件 = requireString(请求.path, 'path')
    const repo = await resolveRepo(rootPath)
    if (!repo?.repoRoot || repo.bare) throw await notARepositoryError(rootPath)
    if (!解决) return 读取冲突(repo.repoRoot, 文件, { signal })
    requireString(请求.token, 'token')
    if (请求.expectedHash !== null) requireString(请求.expectedHash, 'expectedHash')
    const 结果 = await 标记冲突解决(repo.repoRoot, 请求, { signal })
    clearStatusCache()
    return 结果
  }

  /* index/stage ------------------------------------------------------- */
  /**
   * 暂存 / 取消暂存单个文件。
   * action 由客户端按所在分组显式给出（未暂存/未跟踪 = stage，已暂存 = unstage），
   * 宿主不根据当前状态自行推断 —— 避免点的是哪一行和实际执行的命令对不上。
   */
  async function indexStage(request, signal) {
    const rootPath = requireAbsolute(request.rootPath, 'rootPath')
    const rawPath = requireString(request.path, 'path')
    if (request.action !== 'stage' && request.action !== 'unstage') {
      throw new GitError('bad-request', 'action 必须是 stage 或 unstage')
    }
    const repo = await resolveRepo(rootPath)
    if (!repo?.repoRoot) throw await notARepositoryError(rootPath)
    if (repo.bare) throw new GitError('not-a-repository', `裸仓库没有工作区：${normalizeSlashes(rootPath)}`)
    const result = await stageFile(normalizeSlashes(repo.repoRoot), rawPath, request.action, { signal })
    clearStatusCache()
    return result
  }

  /* index/discard ----------------------------------------------------- */
  /**
   * 退回单个文件的改动（未跟踪文件是删除）。
   *
   * 客户端只说「退回哪个文件」：它那一行是快照，可能已经过期，所以「退回到索引还是删掉
   * 这个文件」由宿主按索引状态判定（见 `discardFile`），不采信客户端的分组。
   */
  async function indexDiscard(request, signal) {
    const rootPath = requireAbsolute(request.rootPath, 'rootPath')
    const rawPath = requireString(request.path, 'path')
    const repo = await resolveRepo(rootPath)
    if (!repo?.repoRoot) throw await notARepositoryError(rootPath)
    if (repo.bare) throw new GitError('not-a-repository', `裸仓库没有工作区：${normalizeSlashes(rootPath)}`)
    const result = await discardFile(normalizeSlashes(repo.repoRoot), rawPath, { signal })
    clearStatusCache()
    return result
  }

  async function fileIgnore(request, signal, probe) {
    const rootPath = requireAbsolute(request.rootPath, 'rootPath')
    const rawPath = requireString(request.path, 'path')
    const repo = await resolveRepo(rootPath)
    if (!repo?.repoRoot || repo.bare) throw await notARepositoryError(rootPath)
    const repoRoot = normalizeSlashes(repo.repoRoot)
    if (probe) return probeIgnoreFile(repoRoot, rawPath, { signal })
    try {
      return await ignoreFile(repoRoot, rawPath, { signal, stopTracking: request.stopTracking === true })
    } finally {
      clearStatusCache()
    }
  }

  /* index/stage-group ------------------------------------------------- */
  /** 分组头的批量操作。scope 由客户端按分组显式给出。 */  async function indexStageGroup(request, signal) {
    const rootPath = requireAbsolute(request.rootPath, 'rootPath')
    const repo = await resolveRepo(rootPath)
    if (!repo?.repoRoot) throw await notARepositoryError(rootPath)
    if (repo.bare) throw new GitError('not-a-repository', `裸仓库没有工作区：${normalizeSlashes(rootPath)}`)
    const result = await stageGroup(normalizeSlashes(repo.repoRoot), request.scope, { signal })
    clearStatusCache()
    return result
  }

  /* accounts/* · remote/* ----------------------------------------------- */
  /** 每次调用都现建门面：凭据服务是延迟注入的，不能在模块加载时固定住。 */
  function remotesOf() {
    return createRemotes({ credentials: credentialsService })
  }

  async function accountsList() {
    return remotesOf().listAccounts()
  }

  async function accountsAdd(request, signal) {
    return remotesOf().addAccount({
      provider: requireString(request.provider, 'provider'),
      label: typeof request.label === 'string' ? request.label : '',
      token: requireString(request.token, 'token')
    }, { signal })
  }

  async function accountsUpdate(request, signal) {
    return remotesOf().updateAccount({
      id: requireString(request.id, 'id'),
      label: typeof request.label === 'string' ? request.label : undefined,
      token: typeof request.token === 'string' ? request.token : undefined
    }, { signal })
  }

  async function accountsToken(request) {
    return remotesOf().readToken({ id: requireString(request.id, 'id') })
  }

  async function accountsRemove(request) {
    return remotesOf().removeAccount({ id: requireString(request.id, 'id') })
  }

  async function remoteRepos(request, signal) {
    return remotesOf().listRepos({
      accountId: requireString(request.accountId, 'accountId'),
      page: Number.isInteger(request.page) ? request.page : 1
    }, { signal })
  }

  async function remoteDetail(request, signal) {
    return remotesOf().repoDetail({
      accountId: requireString(request.accountId, 'accountId'),
      fullName: requireString(request.fullName, 'fullName'),
      pageSize: Number.isInteger(request.pageSize) ? request.pageSize : 10
    }, { signal })
  }

  async function remoteMergedPulls(request, signal) {
    return remotesOf().mergedPulls({
      accountId: requireString(request.accountId, 'accountId'),
      fullName: requireString(request.fullName, 'fullName'),
      pageSize: Number.isInteger(request.pageSize) ? request.pageSize : 10
    }, { signal })
  }

  async function remotePullCounts(request, signal) {
    const fullNames = Array.isArray(request.fullNames) ? request.fullNames : []
    return remotesOf().pullCounts({
      accountId: requireString(request.accountId, 'accountId'),
      fullNames
    }, { signal })
  }

  async function remotePull(request, signal) {
    // 详情里带上变动文件清单（不含 patch）：界面一打开就能看到改了哪些文件。
    return remotesOf().pullDetail({
      accountId: requireString(request.accountId, 'accountId'),
      fullName: requireString(request.fullName, 'fullName'),
      number: request.number
    }, { signal, withFiles: true })
  }

  /** PR 里单个文件的 diff：界面点开文件行时按需读，不在详情里预取全部 patch。 */
  async function remotePullFile(request, signal) {
    return remotesOf().pullFile({
      accountId: requireString(request.accountId, 'accountId'),
      fullName: requireString(request.fullName, 'fullName'),
      number: request.number,
      filename: requireString(request.filename, 'filename')
    }, { signal })
  }

  /** AI 审阅：读 PR diff → 调 reviewModel → 严格结构化的结论。 */
  async function remotePullAiReview(request, signal) {
    const settings = await readSettings()
    if (settings.reviewModel === null) {
      throw new GitError('no-review-model', '还没有配置 AI 审阅模型（设置页里选「审阅模型」）')
    }
    const accountId = requireString(request.accountId, 'accountId')
    const fullName = requireString(request.fullName, 'fullName')
    const number = request.number
    const detail = await remotesOf().pullDetail({ accountId, fullName, number }, { signal })
    const diff = await remotesOf().pullDiff({ accountId, fullName, number }, { signal })
    return generateReview(llmService, settings.reviewModel, { pull: detail.pull, files: diff.files }, {
      signal,
      filesTruncated: diff.truncated
    })
  }

  /**
   * 深度审阅：把 PR 的 head 拉到临时裸仓库/worktree，读完整文件后再交给模型。
   * 全程不碰用户工作区；临时目录在 finally 里删除。
   */
  /**
   * 准备一个能审阅的真实目录：本地已有就切分支，没有就告诉界面需要克隆。
   * 每一步都写日志（review.log）并回传给界面。
   */
  async function prepareReviewDir(input, signal, log) {
    const { accountId, fullName, number, rootPaths, rootPath, branch } = input
    log.info('读取 PR 详情', fullName + ' #' + number)
    const source = await log.time('读取 PR 详情', fullName + ' #' + number,
      () => remotesOf().reviewSource({ accountId, fullName, number }, { signal }))
    log.info('PR 信息', '标题「' + (source.pull.title || '') + '」，head=' + (source.pull.headBranch || '?')
      + '（' + (source.pull.headRepo || fullName) + '），提交 ' + (source.pull.headSha || '未知').slice(0, 8))

    // 1) 界面已经指定了目录（刚克隆完或复用上次的目录）
    if (typeof rootPath === 'string' && rootPath !== '') {
      const repo = await resolveRepo(requireAbsolute(rootPath, 'rootPath'))
      if (!repo?.repoRoot) throw await notARepositoryError(rootPath)
      const localRoot = normalizeSlashes(repo.repoRoot)
      log.info('使用指定目录', localRoot)
      return { source, localRoot, branch: typeof branch === 'string' ? branch : null, prepared: null }
    }

    // 2) 变更里已有的仓库
    const paths = Array.isArray(rootPaths) ? rootPaths.map((item) => String(item)) : []
    log.info('查找本地仓库', '候选 ' + paths.length + ' 个仓库根')
    const headRepo = typeof source.pull.headRepo === 'string' && source.pull.headRepo !== ''
      ? source.pull.headRepo
      : fullName
    const local = await findLocalRepoFor(paths, fullName)
      ?? await findLocalRepoFor(paths, source.repoUsed ?? fullName)
    if (local === null) {
      log.warn('没有本地仓库', '需要用户确认克隆位置（repo=' + (source.repoUsed ?? fullName) + '）')
      return { source, localRoot: null, branch: null, prepared: null }
    }
    log.info('命中本地仓库', local.rootPath)

    // 3) 当前是不是已经在 PR 的提交上？是的话只切分支，不重复 fetch
    const matched = await originMatches(local.rootPath, [fullName, source.repoUsed ?? fullName])
    const sameRepo = headRepo === fullName || matched.includes(headRepo)
    const current = await log.time('检查当前分支', local.rootPath,
      () => headShaOf(local.rootPath, { signal }))
    const prHead = typeof source.pull.headSha === 'string' ? source.pull.headSha : ''
    const alreadyAtHead = prHead !== '' && current === prHead
    log.info('分支判断', '本地 HEAD ' + current.slice(0, 8) + '，PR head ' + (prHead === '' ? '未知' : prHead.slice(0, 8))
      + '，' + (alreadyAtHead ? '已在 PR 提交上：跳过拉取' : '需要拉取'))
    if (!sameRepo) {
      log.info('fork PR', 'PR 代码在 ' + (source.repoUsed ?? fullName) + '，预检该仓库读权限')
      await log.time('预检 fork 仓库权限', source.repoUsed ?? fullName,
        () => remotesOf().assertRepoAccess({ accountId, fullName: source.repoUsed ?? fullName }, { signal }))
    }
    const prepared = await log.time(alreadyAtHead ? '切换到 PR 分支' : '拉取并切换到 PR 分支',
      sameRepo ? 'origin/' + (source.pull.headBranch || '?') : (source.repoUsed ?? fullName),
      () => prepareReviewBranch(local.rootPath, {
        sameRepo,
        alreadyAtHead,
        headBranch: source.pull.headBranch,
        url: source.url,
        remoteRef: source.remoteRef,
        number,
        user: source.user,
        token: source.token,
        authHint: source.authHint
      }, { signal }))
    log.info('分支已就绪', '当前分支 ' + prepared.branch + '，提交 ' + String(prepared.head).slice(0, 8)
      + (prepared.fetched === false ? '（未重新拉取）' : ''))
    return { source, localRoot: local.rootPath, branch: prepared.branch, prepared }
  }

  /** 阶段一：准备本地目录（查找 / 判断是否已在 PR 提交 / 切分支）。 */
  async function remotePullPrepareReview(request, signal) {
    const accountId = requireString(request.accountId, 'accountId')
    const fullName = requireString(request.fullName, 'fullName')
    const number = request.number
    const log = createReviewLog({ logger: ctx.logger }, fullName + '#' + number)
    log.info('阶段一：准备本地目录', '本地仓库候选 ' + (Array.isArray(request.rootPaths) ? request.rootPaths.length : 0) + ' 个')
    try {
      const prepared = await prepareReviewDir({
        accountId, fullName, number,
        rootPaths: request.rootPaths,
        rootPath: request.rootPath,
        branch: request.branch
      }, signal, log)
      if (prepared.localRoot === null) {
        log.warn('等待确认克隆位置', 'repo=' + (prepared.source.repoUsed ?? fullName))
        return {
          needsClone: true,
          repoUsed: prepared.source.repoUsed ?? fullName,
          headBranch: prepared.source.pull.headBranch,
          suggestedName: String(prepared.source.repoUsed ?? fullName).split('/').pop(),
          url: prepared.source.url,
          steps: log.steps,
          logPath: log.logPath
        }
      }
      log.info('阶段一完成', '目录 ' + prepared.localRoot + '，分支 ' + (prepared.branch ?? '?'))
      return {
        mode: 'local',
        rootPath: prepared.localRoot,
        branch: prepared.branch,
        pull: prepared.source.pull,
        steps: log.steps,
        logPath: log.logPath
      }
    } catch (error) {
      log.error('准备本地目录失败', error instanceof Error ? error.message : String(error))
      if (error instanceof GitError) {
        error.details = { ...(error.details ?? {}), steps: log.steps, logPath: log.logPath }
      }
      throw error
    }
  }

  /** 克隆到用户确认的目录，并切到 PR 分支。 */
  /** 会话级深度审阅：准备真实目录（切分支/克隆）→ 新建会话 → 发送审阅指令。 */
  async function remotePullSessionReview(request, signal) {
    const accountId = requireString(request.accountId, 'accountId')
    const fullName = requireString(request.fullName, 'fullName')
    const number = request.number
    if (!Number.isInteger(number) || number <= 0) throw new GitError('bad-request', 'PR 编号不合法')
    const log = createReviewLog({ logger: ctx.logger }, fullName + '#' + number)
    log.info('会话深度审阅：准备本地目录', '候选 ' + (Array.isArray(request.rootPaths) ? request.rootPaths.length : 0) + ' 个仓库根')
    const prepared = await prepareReviewDir({
      accountId,
      fullName,
      number,
      rootPaths: request.rootPaths,
      rootPath: request.rootPath,
      branch: request.branch
    }, signal, log)
    if (prepared.localRoot === null) {
      log.warn('等待确认克隆位置', 'repo=' + (prepared.source.repoUsed ?? fullName))
      return {
        needsClone: true,
        repoUsed: prepared.source.repoUsed ?? fullName,
        headBranch: prepared.source.pull.headBranch,
        suggestedName: String(prepared.source.repoUsed ?? fullName).split('/').pop(),
        steps: log.steps,
        logPath: log.logPath
      }
    }
    const diff = await log.time('读取 PR 文件清单', fullName + ' #' + number,
      () => remotesOf().pullDiff({ accountId, fullName, number }, { signal }))
    // 当前 DSH 会话属于哪个工作区：有就建到该工作区里（界面分组显示），没有才退回 cwd
    const workspace = await log.time('查找当前工作区',
      typeof request.sessionId === 'string' ? '会话 ' + request.sessionId : '未提供 sessionId',
      () => findWorkspaceForSession(workspaceControllerService, request.sessionId, signal))
    if (workspace === null) log.warn('没有找到当前工作区', '将用目录方式建会话（界面里会是未分组）')
    else log.info('工作区', workspace.title + '（' + workspace.path + '）→ ' + workspace.workspaceId)
    const comment = request.comment !== null && typeof request.comment === 'object' ? request.comment : null
    if (comment !== null) {
      log.info('处理评论', '评论人 ' + (comment.author ?? '?') + '，内容 ' + String(comment.body ?? '').slice(0, 60))
    }
    const promptText = comment === null
      ? undefined
      : buildCommentSessionPrompt({
        fullName,
        pull: prepared.source.pull,
        branch: prepared.branch,
        localRoot: prepared.localRoot,
        comment
      })
    const started = await log.time(comment === null ? '新建审阅会话并发指令' : '新建会话并发送评论处理指令',
      workspace === null ? '目录 ' + prepared.localRoot : '工作区 ' + workspace.title,
      () => startSessionReview({
        sessionController: sessionControllerService,
        localRoot: prepared.localRoot,
        branch: prepared.branch,
        fullName,
        pull: prepared.source.pull,
        files: diff.files,
        filesTruncated: diff.truncated,
        promptText,
        workspaceId: workspace === null ? null : workspace.workspaceId,
        // DSH 的 sessionController 需要 AbortSignal：把本次请求的 signal 传进去
        signal
      }))
    log.info('已新建审阅会话', started.sessionId + '，目录 ' + prepared.localRoot)
    return {
      sessionId: started.sessionId,
      rootPath: prepared.localRoot,
      branch: prepared.branch,
      steps: log.steps,
      logPath: log.logPath
    }
  }

  async function remotePullCloneForReview(request, signal) {
    const accountId = requireString(request.accountId, 'accountId')
    const fullName = requireString(request.fullName, 'fullName')
    const number = request.number
    const targetDir = requireAbsolute(request.targetDir, 'targetDir')
    const log = createReviewLog({ logger: ctx.logger }, fullName + '#' + number)
    log.info('开始克隆（深度审阅准备）', '目标目录 ' + targetDir)
    try {
      const source = await log.time('读取 PR 详情', fullName + ' #' + number,
        () => remotesOf().reviewSource({ accountId, fullName, number }, { signal }))
      // 克隆用的是插件令牌：fork PR 要先确认账号读得到那个仓库
      if (source.repoUsed !== fullName) {
        log.info('fork PR', '预检 ' + source.repoUsed + ' 的读权限')
        await remotesOf().assertRepoAccess({ accountId, fullName: source.repoUsed }, { signal })
      }
      const cloned = await log.time('克隆并切换分支', 'origin/' + (source.pull.headBranch || '?') + ' → ' + targetDir,
        () => cloneForReview(targetDir, {
          url: source.url,
          remoteRef: source.remoteRef,
          number,
          branch: source.pull.headBranch,
          user: source.user,
          token: source.token
        }, { signal }))
      log.info('克隆完成', cloned.path + '（分支 ' + cloned.branch + '）')
      return {
        rootPath: normalizeSlashes(cloned.path),
        branch: cloned.branch,
        head: cloned.head,
        steps: log.steps,
        logPath: log.logPath
      }
    } catch (error) {
      log.error('克隆失败', error instanceof Error ? error.message : String(error))
      if (error instanceof GitError) {
        error.details = { ...(error.details ?? {}), steps: log.steps, logPath: log.logPath }
      }
      throw error
    }
  }

  /** 关闭 / 重新打开 PR（状态机只有 open / closed）。 */
  async function remotePullState(request, signal) {
    return remotesOf().setPullState({
      accountId: requireString(request.accountId, 'accountId'),
      fullName: requireString(request.fullName, 'fullName'),
      number: request.number,
      state: request.state
    }, { signal })
  }

  /** 提交评论：内容由用户在面板里确认/编辑，这里只负责发出去。 */
  async function remotePullComment(request, signal) {
    return remotesOf().commentPull({
      accountId: requireString(request.accountId, 'accountId'),
      fullName: requireString(request.fullName, 'fullName'),
      number: request.number,
      comment: requireString(request.comment, 'comment')
    }, { signal })
  }

  async function remotePullReview(request, signal) {
    return remotesOf().reviewPull({
      accountId: requireString(request.accountId, 'accountId'),
      fullName: requireString(request.fullName, 'fullName'),
      number: request.number,
      verdict: requireString(request.verdict, 'verdict'),
      body: typeof request.body === 'string' ? request.body : ''
    }, { signal })
  }

  async function remotePullPass(request, signal) {
    return remotesOf().passPull({
      accountId: requireString(request.accountId, 'accountId'),
      fullName: requireString(request.fullName, 'fullName'),
      number: request.number,
      body: typeof request.body === 'string' ? request.body : ''
    }, { signal })
  }

  async function remotePullTest(request, signal) {
    return remotesOf().testPull({
      accountId: requireString(request.accountId, 'accountId'),
      fullName: requireString(request.fullName, 'fullName'),
      number: request.number
    }, { signal })
  }

  async function remotePullMerge(request, signal) {
    return remotesOf().mergePull({
      accountId: requireString(request.accountId, 'accountId'),
      fullName: requireString(request.fullName, 'fullName'),
      number: request.number,
      method: typeof request.method === 'string' ? request.method : 'merge',
      deleteBranch: request.deleteBranch === true
    }, { signal })
  }

  async function remoteClone(request, signal) {
    return remotesOf().cloneRepo({
      accountId: requireString(request.accountId, 'accountId'),
      fullName: requireString(request.fullName, 'fullName'),
      cloneUrl: requireString(request.cloneUrl, 'cloneUrl'),
      projectRoot: requireAbsolute(request.projectRoot, 'projectRoot'),
      targetName: typeof request.targetName === 'string' ? request.targetName : ''
    }, { signal })
  }

  /* branches/list · branch/switch -------------------------------------- */
  /**
   * 分支列表 + 菜单需要的仓库现状（`state`）。
   *
   * 合成一次请求下发：菜单打开时既要分支名单，也要「当前在哪、工作区脏不脏、
   * 有没有合并/变基进行中」才能决定创建区怎么呈现。分成两个端点只会多一次往返。
   */
  async function branchesList(request, signal) {
    const rootPath = requireAbsolute(request.rootPath, 'rootPath')
    const repo = await resolveRepo(rootPath)
    if (!repo?.repoRoot) throw await notARepositoryError(rootPath)
    if (repo.bare) throw new GitError('not-a-repository', `裸仓库没有工作区：${normalizeSlashes(rootPath)}`)
    const repoRoot = normalizeSlashes(repo.repoRoot)
    const [listed, state] = await Promise.all([
      listBranches(repoRoot, { signal }),
      readBranchState(repoRoot, { signal })
    ])
    return { ...listed, state }
  }

  async function branchTrack(request, signal) {
    const rootPath = requireAbsolute(request.rootPath, 'rootPath')
    const remote = requireString(request.remote, 'remote')
    const name = requireString(request.name, 'name')
    const repo = await resolveRepo(rootPath)
    if (!repo?.repoRoot) throw await notARepositoryError(rootPath)
    const result = await trackRemoteBranch(normalizeSlashes(repo.repoRoot), remote, name, { signal })
    clearStatusCache()
    return result
  }

  async function branchSwitch(request, signal) {
    const rootPath = requireAbsolute(request.rootPath, 'rootPath')
    const branch = requireString(request.name, 'name')
    const repo = await resolveRepo(rootPath)
    if (!repo?.repoRoot) throw await notARepositoryError(rootPath)
    if (repo.bare) throw new GitError('not-a-repository', `裸仓库没有工作区：${normalizeSlashes(rootPath)}`)
    const result = await switchBranch(normalizeSlashes(repo.repoRoot), branch, { signal })
    clearStatusCache()
    return result
  }

  /**
   * 创建分支（可以携带未提交改动）。
   *
   * 入参全部显式：`base` 决定从哪建、`checkout` 决定建完是否切过去。没有默认值填坑 ——
   * 这个操作可能动工作区，不接受隐式行为，客户端必须把两个选择明确表达出来。
   */
  async function branchCreate(request, signal) {
    const rootPath = requireAbsolute(request.rootPath, 'rootPath')
    const name = requireString(request.name, 'name')
    const base = requireString(request.base, 'base')
    const checkout = requireBoolean(request.checkout, 'checkout')
    const repo = await resolveRepo(rootPath)
    if (!repo?.repoRoot) throw await notARepositoryError(rootPath)
    if (repo.bare) throw new GitError('not-a-repository', `裸仓库没有工作区：${normalizeSlashes(rootPath)}`)
    const result = await createBranch(normalizeSlashes(repo.repoRoot), { name, base, checkout }, { signal })
    clearStatusCache()
    return result
  }

  /**
   * 推送当前分支到 origin。
   *
   * 这是插件唯一的「远端写」git 操作（其余远端写都在平台 API 那边）。
   * 只推当前分支、只推 origin：不给别的分支/远端开参数，避免变成半套 git 客户端。
   */
  async function branchPush(request, signal) {
    const rootPath = requireAbsolute(request.rootPath, 'rootPath')
    const repo = await resolveRepo(rootPath)
    if (!repo?.repoRoot) throw await notARepositoryError(rootPath)
    if (repo.bare) throw new GitError('not-a-repository', `裸仓库没有工作区：${normalizeSlashes(rootPath)}`)
    const result = await pushBranch(normalizeSlashes(repo.repoRoot), { signal })
    clearStatusCache()
    return result
  }

  /** 同步当前分支；即使冲突或推送失败，本地状态也必须重新读取。 */
  async function 分支同步(request, signal) {
    const 根路径 = requireAbsolute(request.rootPath, 'rootPath')
    const 仓库 = await resolveRepo(根路径)
    if (!仓库?.repoRoot) throw await notARepositoryError(根路径)
    if (仓库.bare) throw new GitError('not-a-repository', `裸仓库没有工作区：${normalizeSlashes(根路径)}`)
    try {
      return await 同步分支(normalizeSlashes(仓库.repoRoot), { signal })
    } finally {
      clearStatusCache()
    }
  }

  /**
   * 收尾「远端分支已被删除」的本地分支：取远程更新 → 切回默认分支 → 快进 → 删本地分支。
   * 合并后该做的事就这一件，所以做成一个动作，而不是让用户自己按顺序点四步。
   */
  async function branchCleanup(request, signal) {
    const rootPath = requireAbsolute(request.rootPath, 'rootPath')
    const repo = await resolveRepo(rootPath)
    if (!repo?.repoRoot) throw await notARepositoryError(rootPath)
    if (repo.bare) throw new GitError('not-a-repository', `裸仓库没有工作区：${normalizeSlashes(rootPath)}`)
    const result = await cleanupDeletedBranch(normalizeSlashes(repo.repoRoot), { signal })
    clearStatusCache()
    return result
  }

  /* remote/branches · branch/delete · remote/branch/delete ------------- */
  /**
   * 远端页签的「分支」区：本地状态 + 远端名单合成一张表。
   *
   * 两侧取数各自兜底：本地读取失败、远端 API 失败都只记进 failures，另一段照常返回 ——
   * 没网 / 令牌过期时本地分支操作仍可用，本地没克隆时远端分支也照常可看。
   * 端点本身只有在入参不合法时才失败。
   */
  async function remoteBranches(request, signal) {
    const accountId = requireString(request.accountId, 'accountId')
    const fullName = requireString(request.fullName, 'fullName')
    const rootPaths = Array.isArray(request.rootPaths)
      ? request.rootPaths.filter((item) => typeof item === 'string' && item !== '')
      : []
    const failures = []

    // 1) 本地：项目里命中对应仓库才读（listBranches + readHead + 远端跟踪引用）
    let local = null
    let localInfo = null
    let tracking = []
    try {
      const found = await findLocalRepoFor(rootPaths, fullName)
      if (found !== null && typeof found.rootPath === 'string') {
        const repoRoot = normalizeSlashes(found.rootPath)
        const [listed, head, refs] = await Promise.all([
          listBranches(repoRoot, { signal }),
          readHead(repoRoot),
          remoteTrackingRefs(repoRoot, 'origin', { signal })
        ])
        local = { branches: listed.branches, current: head.branch, detached: head.detached === true }
        tracking = refs
        localInfo = { rootPath: repoRoot, current: head.branch, detached: head.detached === true }
      }
    } catch (error) {
      failures.push({ section: 'local', message: describe(error) })
      local = null
      localInfo = null
      tracking = []
    }

    // 2) 远端：平台 API 的分支名单；失败不抛，只把 remoteKnown 置 false
    let remote = null
    try {
      remote = await remotesOf().remoteBranches({ accountId, fullName }, { signal })
    } catch (error) {
      failures.push({ section: 'remote', message: describe(error) })
      remote = null
    }

    const defaultBranch = typeof remote?.defaultBranch === 'string' ? remote.defaultBranch : ''
    const merged = mergeBranches({ remote, tracking, local, defaultBranch })
    return {
      accountId,
      fullName,
      // 远端没读到时按 accountId 的前缀（github:login → github）给出平台
      provider: typeof remote?.provider === 'string' && remote.provider !== ''
        ? remote.provider
        : accountId.split(':')[0],
      htmlUrl: typeof remote?.htmlUrl === 'string' ? remote.htmlUrl : '',
      defaultBranch,
      remoteKnown: merged.remoteKnown,
      localKnown: merged.localKnown,
      truncated: merged.truncated,
      counts: merged.counts,
      branches: merged.branches,
      local: localInfo,
      failures
    }
  }

  /** 删除本地分支（默认只删已合并的；前端二次确认后传 force 用 -D）。 */
  async function branchDelete(request, signal) {
    const rootPath = requireAbsolute(request.rootPath, 'rootPath')
    const name = requireString(request.name, 'name')
    const repo = await resolveRepo(rootPath)
    if (!repo?.repoRoot) throw await notARepositoryError(rootPath)
    if (repo.bare) throw new GitError('not-a-repository', `裸仓库没有工作区：${normalizeSlashes(rootPath)}`)
    const result = await deleteBranch(normalizeSlashes(repo.repoRoot), name, {
      force: request.force === true,
      signal
    })
    clearStatusCache()
    return result
  }

  /** 删除远端分支：平台 API，返回 {name, deleted}；错误码由 remotes 层给。 */
  async function remoteBranchDelete(request, signal) {
    return remotesOf().deleteRemoteBranch({
      accountId: requireString(request.accountId, 'accountId'),
      fullName: requireString(request.fullName, 'fullName'),
      name: requireString(request.name, 'name')
    }, { signal })
  }

  /* commit ------------------------------------------------------------ */
  /** 提交：有暂存只提交暂存；没有暂存则先把全部改动暂存再提交（smart commit）。 */
  async function commit(request, signal) {
    const rootPath = requireAbsolute(request.rootPath, 'rootPath')
    if (typeof request.message !== 'string') throw new GitError('bad-request', 'message 必须是字符串')
    const repo = await resolveRepo(rootPath)
    if (!repo?.repoRoot) throw await notARepositoryError(rootPath)
    if (repo.bare) throw new GitError('not-a-repository', `裸仓库没有工作区：${normalizeSlashes(rootPath)}`)
    const result = await commitIndex(normalizeSlashes(repo.repoRoot), request.message, { signal })
    clearStatusCache()
    return result
  }

  /* commit/message ---------------------------------------------------- */
  /**
   * 生成提交说明。差异来源按 VS Code 的习惯：有暂存看暂存，没有才看未暂存。
   * 用哪一个模型只认设置里保存的 commitModel。
   */
  async function commitMessage(request, signal) {
    const rootPath = requireAbsolute(request.rootPath, 'rootPath')
    const repo = await resolveRepo(rootPath)
    if (!repo?.repoRoot) throw await notARepositoryError(rootPath)
    const diff = await commitDiffText(normalizeSlashes(repo.repoRoot), { signal })
    if (diff === null) throw new GitError('nothing-to-commit', '没有可生成提交说明的改动')
    const settings = await readSettings()
    if (settings.commitModel === null) {
      throw new GitError('no-commit-model', '还没有配置生成提交说明的模型')
    }
    const generated = await generateCommitMessage(llmService, settings.commitModel, diff.text, {
      signal, commitThinking: settings.commitThinking, commitReasoningEffort: settings.commitReasoningEffort
    })
    return { ...generated, source: diff.source }
  }

  /** 拉取当前分支的最新代码（fetch + 只允许快进）。 */
  async function branchPull(request, signal) {
    const rootPath = requireAbsolute(request.rootPath, 'rootPath')
    const repo = await resolveRepo(rootPath)
    if (!repo?.repoRoot) throw await notARepositoryError(rootPath)
    const result = await pullBranch(normalizeSlashes(repo.repoRoot), { signal })
    // 快进之后 HEAD 与 ahead/behind 都变了
    clearStatusCache()
    return result
  }

  /** 从本地或远端分支拉取代码并合并到当前分支。 */
  async function branchPullFrom(request, signal) {
    const rootPath = requireAbsolute(request.rootPath, 'rootPath')
    const source = requireString(request.source, 'source')
    const remote = request.remote === null ? null : requireString(request.remote, 'remote')
    const repo = await resolveRepo(rootPath)
    if (!repo?.repoRoot) throw await notARepositoryError(rootPath)
    if (repo.bare) throw new GitError('not-a-repository', `裸仓库没有工作区：${normalizeSlashes(rootPath)}`)
    try {
      return await 拉取自分支(normalizeSlashes(repo.repoRoot), { source, remote }, { signal })
    } finally {
      clearStatusCache()
    }
  }

  /* 创建 PR ---------------------------------------------------------- */

  /** 目标分支排序：dev / main / master 优先，其余按自然序。 */
  function sortBaseCandidates(branches, head) {
    const preferred = ['dev', 'develop', 'main', 'master']
    return branches
      .filter((branch) => branch !== head)
      .map((branch) => ({ branch, rank: preferred.includes(branch) ? preferred.indexOf(branch) : preferred.length }))
      .sort((left, right) => (left.rank - right.rank) || naturalCompare(left.branch, right.branch))
      .map((item) => item.branch)
  }

  /**
   * 准备创建 PR：仓库 / 账号 / 源分支 / 目标分支候选。
   *
   * 不返回「是否已推送」：那是仓库当前状态，唯一来源是 `status.sync`。
   * 在这里再算一遍只会让前端多一份可能过期的快照，同一屏出现两块同样的提示。
   * 真正的推送校验在 `prCreate`（绕过界面直接调接口也拦得住），那才是它该待的地方。
   */
  async function prPrepare(request, signal) {
    const rootPath = requireAbsolute(request.rootPath, 'rootPath')
    const repo = await resolveRepo(rootPath)
    if (!repo?.repoRoot) throw await notARepositoryError(rootPath)
    const repoRoot = normalizeSlashes(repo.repoRoot)
    const info = await remoteInfoFor(repoRoot, { signal })
    if (info === null) {
      throw new GitError('no-remote-repo', '当前仓库的 origin 不是 GitHub/Gitee 地址，无法创建 PR')
    }
    const head = await readHead(repoRoot)
    if (head.branch === null || head.detached === true) {
      throw new GitError('detached-head', '当前不在任何分支上（detached HEAD）：先切到一个分支再创建 PR')
    }
    const accounts = (await remotesOf().listAccounts()).accounts.filter((account) => account.provider === info.provider)
    if (accounts.length === 0) {
      throw new GitError('no-account', '还没有配置 ' + info.provider + ' 账号：先在设置里添加令牌')
    }
    const remoteBranches = await listRemoteBranches(repoRoot, 'origin', { signal })
    const bases = sortBaseCandidates(remoteBranches, head.branch)
    if (bases.length === 0) {
      // 面板里确实有这个动作，就指到按钮上；不要甩一句 git 命令让人自己去猜在哪执行
      throw new GitError('no-base-branch', '远端还没有任何分支能作为合并目标：先在分支菜单里点「获取远程更新」再试')
    }
    return {
      repo: { provider: info.provider, fullName: info.fullName },
      head: head.branch,
      bases,
      accounts
    }
  }

  /**
   * 当前分支关联的 PR 摘要（状态 / 门禁 / 评论）。
   *
   * 没有关联 PR、没有对应账号都不是错误：这是「状态查询」，用 linked:false + reason 表达。
   */
  async function prLinked(request, signal) {
    const rootPath = requireAbsolute(request.rootPath, 'rootPath')
    const repo = await resolveRepo(rootPath)
    if (!repo?.repoRoot) throw await notARepositoryError(rootPath)
    const repoRoot = normalizeSlashes(repo.repoRoot)
    const info = await remoteInfoFor(repoRoot, { signal })
    if (info === null) return { linked: false, reason: 'no-remote-repo' }
    const head = await readHead(repoRoot)
    if (head.branch === null || head.detached === true) return { linked: false, reason: 'detached-head' }
    const accounts = (await remotesOf().listAccounts()).accounts.filter((account) => account.provider === info.provider)
    if (accounts.length === 0) {
      return { linked: false, reason: 'no-account', provider: info.provider, fullName: info.fullName, branch: head.branch }
    }
    const accountId = typeof request.accountId === 'string' && request.accountId !== ''
      ? request.accountId
      : accounts[0].id
    const found = await remotesOf().findPullForBranch({
      accountId,
      fullName: info.fullName,
      branch: head.branch
    }, { signal })
    if (found === null) {
      return { linked: false, reason: 'no-pull', provider: info.provider, fullName: info.fullName, branch: head.branch }
    }
    const detail = await remotesOf().pullDetail({ accountId, fullName: info.fullName, number: found.number }, { signal })
    return {
      linked: true,
      provider: info.provider,
      fullName: info.fullName,
      branch: head.branch,
      accountId,
      number: found.number,
      pull: detail.pull,
      gate: detail.gate,
      comments: detail.comments,
      commentsUnavailable: detail.commentsUnavailable
    }
  }

  /** 生成 PR 标题与描述（用提交说明的模型）。 */
  async function prGenerate(request, signal) {
    const rootPath = requireAbsolute(request.rootPath, 'rootPath')
    const base = requireString(request.base, 'base')
    const repo = await resolveRepo(rootPath)
    if (!repo?.repoRoot) throw await notARepositoryError(rootPath)
    const repoRoot = normalizeSlashes(repo.repoRoot)
    const head = await readHead(repoRoot)
    if (head.branch === null || head.detached === true) throw new GitError('detached-head', '当前不在任何分支上')
    if (base === head.branch) throw new GitError('bad-request', '源分支与目标分支不能相同')
    const remoteBranches = await listRemoteBranches(repoRoot, 'origin', { signal })
    if (!remoteBranches.includes(base)) {
      throw new GitError('base-not-found', '远端没有分支 ' + base + '：先刷新（git fetch）再试')
    }
    const settings = await readSettings()
    if (settings.commitModel === null) {
      throw new GitError('no-commit-model', '还没有配置生成用的模型（设置里选「提交说明模型」）')
    }
    const commits = await branchCommits(repoRoot, 'origin/' + base, { signal, limit: 50 })
    if (commits.length === 0) {
      throw new GitError('nothing-to-compare', '当前分支相对 origin/' + base + ' 没有任何提交：先提交并推送再创建 PR')
    }
    const diffText = await branchDiffText(repoRoot, 'origin/' + base, { signal, maxOutput: 2 * 1024 * 1024 })
    const stat = await runGit(repoRoot, ['diff', '--stat', 'origin/' + base + '...HEAD'], { signal })
    const text = await generatePullText({
      llm: llmService,
      pair: settings.commitModel,
      input: {
        base,
        head: head.branch,
        commits: commits.slice().reverse(),
        diffText,
        stat: stat.stdout.toString('utf8').trim()
      },
      signal
    })
    return { ...text, commits: commits.length }
  }

  /** 真正创建 PR：先校验已推送，再调平台。 */
  async function prCreate(request, signal) {
    const rootPath = requireAbsolute(request.rootPath, 'rootPath')
    const accountId = requireString(request.accountId, 'accountId')
    const fullName = requireString(request.fullName, 'fullName')
    const base = requireString(request.base, 'base')
    const title = requireString(request.title, 'title')
    const body = typeof request.body === 'string' ? request.body : ''
    const repo = await resolveRepo(rootPath)
    if (!repo?.repoRoot) throw await notARepositoryError(rootPath)
    const repoRoot = normalizeSlashes(repo.repoRoot)
    const info = await remoteInfoFor(repoRoot, { signal })
    if (info === null || info.fullName !== fullName) {
      throw new GitError('repo-mismatch', '当前仓库的 origin 不是 ' + fullName + '：无法在这里创建它的 PR')
    }
    const head = await readHead(repoRoot)
    if (head.branch === null || head.detached === true) throw new GitError('detached-head', '当前不在任何分支上')
    const sync = await remoteSyncState(repoRoot, head.branch, 'origin', { signal })
    if (sync.state !== 'synced') {
      // 只有「本地与远端完全一致」才允许建 PR：否则平台上看到的代码不是你本地的代码。
      // 每种不一致都有自己的下一步，不合并成一句「还没推送」。
      throw new GitError('not-pushed', notSyncedMessage(head.branch, sync))
    }
    const created = await remotesOf().createPull({
      accountId,
      fullName,
      head: head.branch,
      base,
      title,
      body
    }, { signal })
    return { ...created, head: head.branch, base }
  }

  /* 插件自身版本 ------------------------------------------------------ */

  /** 当前安装的插件版本（本地读 package.json，不联网）。 */
  async function pluginVersion() {
    return pluginInfo()
  }

  /** 检查插件是否有新版本（GitHub 最新 release）。 */
  async function pluginUpdateCheck(request, signal) {
    return checkPluginUpdate({ signal })
  }

  /* models / settings ------------------------------------------------- */
  /** 列出 DSH 当前可用的模型（来自 llm 服务，不读任何配置文件）。 */
  async function modelsList() {
    return listModels(llmService)
  }

  async function settingsGet() {
    return readSettings()
  }

  /** 保存「生成提交说明用的模型」。null 表示清空；非空时必须在当前目录里。 */
  async function settingsSet(request) {
    const patch = {}
    for (const field of ['commitModel', 'reviewModel']) {
      if (!(field in request)) continue
      const raw = request[field]
      if (raw === null) {
        patch[field] = null
        continue
      }
      if (typeof raw !== 'string') {
        throw new GitError('bad-request', field + ' 必须是 "provider/model" 或 null')
      }
      const pair = parseRef(raw)
      if (pair === null) throw new GitError('bad-request', field + ' 必须是 "provider/model"：' + raw)
      await requireModel(llmService, pair)
      patch[field] = pair
    }
    if ('commitThinking' in request) {
      if (typeof request.commitThinking !== 'boolean') throw new GitError('bad-request', 'commitThinking 必须是布尔值')
      patch.commitThinking = request.commitThinking
    }
    if ('commitReasoningEffort' in request) {
      if (request.commitReasoningEffort !== null && (typeof request.commitReasoningEffort !== 'string' || request.commitReasoningEffort === '')) {
        throw new GitError('bad-request', 'commitReasoningEffort 必须是非空字符串或 null')
      }
      patch.commitReasoningEffort = request.commitReasoningEffort
    }
    if (Object.keys(patch).length === 0) {
      throw new GitError('bad-request', '没有要修改的模型设置')
    }
    if ('commitModel' in patch || 'commitThinking' in patch || 'commitReasoningEffort' in patch) {
      let current
      try { current = await readSettings() } catch (error) {
        if (!(error instanceof GitError) || error.code !== 'bad-config') throw error
        current = { commitModel: null, commitThinking: false, commitReasoningEffort: null }
      }
      const pair = patch.commitModel === undefined ? current.commitModel : patch.commitModel
      const thinking = patch.commitThinking ?? current.commitThinking
      const effort = patch.commitReasoningEffort === undefined ? current.commitReasoningEffort : patch.commitReasoningEffort
      const target = pair === null ? null : await requireModel(llmService, pair)
      if (thinking && !target?.reasoning.supported) throw new GitError('bad-request', '所选模型没有可用的思考档位')
      if (effort !== null && (effort === 'off' || !target?.reasoning.efforts.some((item) => item.id === effort))) {
        throw new GitError('bad-request', '所选模型不支持思考档位 ' + effort)
      }
    }
    return writeSettings(patch)
  }

  /* file/read --------------------------------------------------------- */
  async function fileRead(request, signal) {
    const rootPath = requireAbsolute(request.rootPath, 'rootPath')
    const rawPath = requireString(request.path, 'path')

    // 契约：file/read 的 path 相对 rootPath（文件浏览模式）；diff 的 path 相对 repoRoot。
    return readTextFile(resolveInside(rootPath, rawPath), { signal })
  }

  /* file/reveal：只交给 DSH 原生文件管理器动作，不执行文件。 */
  async function 显示文件(request, signal) {
    const 根路径 = requireAbsolute(request.rootPath, 'rootPath')
    const 相对路径 = requireString(request.path, 'path')
    if (相对路径.includes('\0')) throw new GitError('bad-request', '路径包含无效字符')
    const 目标路径 = resolveInside(根路径, 相对路径)
    // 同时验证真实路径：符号链接 / junction 不能把动作带到根外。
    const 真实根 = await realpath(根路径)
    const 真实目标 = await realpath(目标路径)
    resolveInside(真实根, 真实目标)
    const 状态 = await stat(真实目标)
    if (!状态.isFile() && !状态.isDirectory()) throw new GitError('bad-path', '仅支持文件或目录')
    const 桌面 = ctx.get?.('sessionController')
    if (!桌面?.canOpenWorkspacePath()) throw new GitError('desktop-unavailable', '当前 DSH 主机无法打开资源管理器')
    return 桌面.openWorkspacePath({ path: 真实目标, ...(状态.isFile() ? { action: 'reveal' } : {}) }, signal)
  }

  /* file/write -------------------------------------------------------- */
  /**
   * 保存编辑器内容。
   *
   * `expectedHash` 是必填的乐观并发凭据（客户端从 file/read 拿到）；只有用户确认过
   * 「覆盖保存」才会带 `force: true`。这样"静默覆盖别人的改动"在不变量层面就不可能发生。
   */
  async function fileWrite(request, signal) {
    const rootPath = requireAbsolute(request.rootPath, 'rootPath')
    const rawPath = requireString(request.path, 'path')
    if (typeof request.text !== 'string') throw new GitError('bad-request', 'text 必须是字符串')
    if (request.eol !== 'lf' && request.eol !== 'crlf') throw new GitError('bad-request', 'eol 必须是 lf 或 crlf')
    if (typeof request.bom !== 'boolean') throw new GitError('bad-request', 'bom 必须是布尔值')
    const force = request.force === true
    if (force !== true && typeof request.expectedHash !== 'string') {
      throw new GitError('bad-request', '缺少 expectedHash（覆盖保存请显式传 force: true）')
    }
    const saved = await writeTextFile(resolveInside(rootPath, rawPath), request.text, {
      expectedHash: force ? null : request.expectedHash,
      force,
      eol: request.eol,
      bom: request.bom,
      signal
    })
    // 保存后文件状态（M/A）会变：不清缓存的话，紧接着的 status 会返回保存前的快照
    clearStatusCache()
    return saved
  }

  /* tree/list --------------------------------------------------------- */
  async function treeList(request, signal) {
    const rootPath = requireAbsolute(request.rootPath, 'rootPath')
    const rawPath = typeof request.path === 'string' ? request.path : ''
    const absolute = resolveInside(rootPath, rawPath)
    return listDirectory(absolute, { signal })
  }

  /* 路由 -------------------------------------------------------------- */

  /**
   * 端点 → 处理函数。与 ENDPOINTS 一一对应：构造时逐个校验，缺一个就立即抛错
   * （注册路由阶段失败，而不是等用户点到那个按钮才暴露）。
   */
  const HANDLERS = {
    'project/resolve': (request, signal) => projectResolve(request),
    'roots/add': (request, signal) => rootsAdd(request),
    'roots/remove': (request, signal) => rootsRemove(request),
    'roots/hide': (request, signal) => rootsHide(request),
    'roots/unhide': (request, signal) => rootsUnhide(request),
    'roots/ignore/set': (request) => setRootIgnores(
      requireAbsolute(request.projectRoot, 'projectRoot'), request.paths, { logger: ctx.logger }
    ),
    'roots/stats': (request, signal) => rootsStats(request, signal),
    'status': (request, signal) => status(request, signal),
    'remote/fetch': (request, signal) => remoteFetch(request, signal),
    'diff': (request, signal) => diff(request, signal),
    'conflict/read': (请求, signal) => 冲突操作(请求, signal, false),
    'conflict/resolve': (请求, signal) => 冲突操作(请求, signal, true),
    'preview/read': (request, signal) => readPreview({
      rootPath: requireAbsolute(request.rootPath, 'rootPath'),
      path: requireString(request.path, 'path'),
      scope: request.scope,
      oldPath: request.oldPath
    }, { signal }),
    'file/read': (request, signal) => fileRead(request, signal),
    'file/reveal': (request, signal) => 显示文件(request, signal),
    'file/write': (request, signal) => fileWrite(request, signal),
    'python/environments': (请求, signal) => Python调用('environments', 请求, signal),
    'python/start': (请求, signal) => Python调用('start', 请求, signal),
    'python/poll': (请求) => Python调用('poll', 请求),
    'python/input': (请求) => Python调用('input', 请求),
    'python/stop': (请求) => Python调用('stop', 请求),
    'index/stage': (request, signal) => indexStage(request, signal),
    'index/discard': (request, signal) => indexDiscard(request, signal),
    'ignore/probe': (request, signal) => fileIgnore(request, signal, true),
    'ignore/add': (request, signal) => fileIgnore(request, signal, false),
    'index/stage-group': (request, signal) => indexStageGroup(request, signal),
    'accounts/list': () => accountsList(),
    'accounts/add': (request, signal) => accountsAdd(request, signal),
    'accounts/update': (request, signal) => accountsUpdate(request, signal),
    'accounts/token': (request, signal) => accountsToken(request),
    'accounts/remove': (request, signal) => accountsRemove(request),
    'remote/repos': (request, signal) => remoteRepos(request, signal),
    'remote/detail': (request, signal) => remoteDetail(request, signal),
    'remote/merged-pulls': (request, signal) => remoteMergedPulls(request, signal),
    'remote/pr-counts': (request, signal) => remotePullCounts(request, signal),
    'remote/pull': (request, signal) => remotePull(request, signal),
    'remote/pull/file': (request, signal) => remotePullFile(request, signal),
    'remote/pull/ai-review': (request, signal) => remotePullAiReview(request, signal),
    'remote/pull/prepare-review': (request, signal) => remotePullPrepareReview(request, signal),
    'remote/pull/session-review': (request, signal) => remotePullSessionReview(request, signal),
    'remote/pull/clone-for-review': (request, signal) => remotePullCloneForReview(request, signal),
    'remote/pull/comment': (request, signal) => remotePullComment(request, signal),
    'remote/pull/state': (request, signal) => remotePullState(request, signal),
    'remote/pull/review': (request, signal) => remotePullReview(request, signal),
    'remote/pull/pass': (request, signal) => remotePullPass(request, signal),
    'remote/pull/test': (request, signal) => remotePullTest(request, signal),
    'remote/pull/merge': (request, signal) => remotePullMerge(request, signal),
    'remote/clone': (request, signal) => remoteClone(request, signal),
    'branches/list': (request, signal) => branchesList(request, signal),
    'branch/switch': (request, signal) => branchSwitch(request, signal),
    'branch/track': (request, signal) => branchTrack(request, signal),
    'branch/pull': (request, signal) => branchPull(request, signal),
    'branch/pull-from': (request, signal) => branchPullFrom(request, signal),
    'branch/create': (request, signal) => branchCreate(request, signal),
    'branch/push': (request, signal) => branchPush(request, signal),
    'branch/sync': (request, signal) => 分支同步(request, signal),
    'branch/cleanup': (request, signal) => branchCleanup(request, signal),
    'branch/delete': (request, signal) => branchDelete(request, signal),
    'remote/branches': (request, signal) => remoteBranches(request, signal),
    'remote/branch/delete': (request, signal) => remoteBranchDelete(request, signal),
    'commit': (request, signal) => commit(request, signal),
    'commit/message': (request, signal) => commitMessage(request, signal),
    'pr/prepare': (request, signal) => prPrepare(request, signal),
    'pr/linked': (request, signal) => prLinked(request, signal),
    'pr/generate': (request, signal) => prGenerate(request, signal),
    'pr/create': (request, signal) => prCreate(request, signal),
    'plugin/info': () => pluginVersion(),
    'plugin/update': (request, signal) => pluginUpdateCheck(request, signal),
    'models/list': () => modelsList(),
    'settings/get': () => settingsGet(),
    'settings/set': (request, signal) => settingsSet(request),
    'tree/list': (request, signal) => treeList(request, signal),
  }

  for (const endpoint of ENDPOINTS) {
    if (typeof HANDLERS[endpoint] !== 'function') {
      throw new Error('缺少端点的处理函数：' + endpoint)
    }
  }

  return async function dispatch(endpoint, payload, signal) {
    const handler = HANDLERS[endpoint]
    if (handler === undefined) {
      throw new GitError('unknown-endpoint', `未知的 RPC 端点：${String(endpoint)}`)
    }
    return handler(asObject(payload), signal)
  }
}

/* ---------------------------------------------------------------- 入口 */

/** 构造 handler；apply() 与测试共用。 */
function createHandler(ctx) {
  const dispatch = createDispatcher(ctx)
  return async function handler(endpoint, payload, signal) {
    try {
      return ok(await dispatch(endpoint, payload, signal))
    } catch (error) {
      // 任何失败都必须变成信封；这里再兜一层，避免 mapError 本身出意外把请求打成 500。
      let mapped
      try {
        mapped = mapError(error)
      } catch {
        mapped = { code: 'internal', message: '处理请求时发生未知错误', details: {} }
      }
      try {
        ctx.logger?.warn?.(`dsh-git-panel: ${String(endpoint)} 失败 [${mapped.code}] ${mapped.message}`)
      } catch {
        /* ignore */
      }
      // 缺参这类契约问题最容易被误读成「功能坏了」：把端点名带上，一眼能定位是哪次调用。
      // （真实踩过：界面与宿主版本不一致时，旧界面发出的请求少了新宿主要求的字段，
      //  界面上只有一句「缺少参数 base」，完全看不出是谁在调什么。）
      const message = mapped.code === 'bad-request' ? '[' + String(endpoint) + '] ' + mapped.message : mapped.message
      return fail(mapped.code, message, mapped.details)
    }
  }
}

/**
 * 插件入口。
 *
 * 依赖通过命令式 `ctx.inject(['connection'], cb)` 注入（原因见文件顶部注释），
 * 然后在回调里为每个 endpoint 注册一条精确 Fetch 路由。
 */
export function apply(ctx) {
  ctx.inject(['subprocess'], (scope) => {
    scope.effect(() => {
      const 后端 = 创建Python后端(scope.subprocess)
      Python后端 = 后端
      return async () => {
        if (Python后端 === 后端) Python后端 = null
        await 后端.dispose()
      }
    }, `${name}: Python terminal sessions`)
  })
  // LLM 服务只用于「生成提交说明」：单独注入并留住引用，
  // 这样 profile 没挂 llm 时面板其余功能照常可用，缺失只会在生成时报明确错误。
  ctx.inject(['llm'], (scope) => {
    scope.effect(() => {
      llmService = scope.llm
      return () => {
        llmService = null
      }
    }, `${name}: llm service`)
  })

  // 凭据服务只用于「代码托管账号的令牌」：单独注入并留住引用。
  // 这个组合没有凭据服务时，面板其余功能照常，账号相关端点会明确报 no-credentials。
  ctx.inject(['credentials'], (scope) => {
    scope.effect(() => {
      credentialsService = scope.credentials
      return () => {
        credentialsService = null
      }
    }, `${name}: credentials service`)
  })

  ctx.inject(['workspaceController'], (scope) => {
    scope.effect(() => {
      workspaceControllerService = scope.workspaceController
      return () => {
        workspaceControllerService = null
      }
    }, `${name}: workspace controller service`)
  })

  ctx.inject(['sessionController'], (scope) => {
    scope.effect(() => {
      sessionControllerService = scope.sessionController
      return () => {
        sessionControllerService = null
      }
    }, `${name}: sessionController service`)
  })

  ctx.inject(['connection'], (scope) => {
    scope.effect(() => acquireRoutes(scope), `${name}: fetch routes`)
    scope.logger?.info?.(`dsh-git-panel: 已注册 ${ENDPOINTS.length} 条 Fetch 路由（${RPC_CHANNEL}/${RPC_NAMESPACE}/*）`)
  })
}

/* ------------------------------------------------- 路由注册（进程内单例） */

let Python后端 = null
let routeRefs = 0
let routeDisposers = []
/** 宿主注入的 LLM 服务；未挂载时为 null（生成时报 no-llm）。 */
let llmService = null
/** 宿主注入的凭据服务；未挂载时为 null（账号相关端点报 no-credentials）。 */
let credentialsService = null
/** 宿主注入的会话控制器：会话级深度审阅用它建会话、发首条提示词。 */
let sessionControllerService = null
/** 宿主注入的工作区控制器：用来把审阅会话建到当前工作区里（而不是未分组）。 */
let workspaceControllerService = null

/** endpoint → 精确路由路径。 */
export function routePathOf(endpoint) {
  return `${RPC_CHANNEL}/${RPC_NAMESPACE}/${endpoint}`
}

/** 客户端 `rpc.call` 里要传的 method（连接服务要求与 endpoint 一致）。 */
function methodOf(endpoint) {
  return `${RPC_NAMESPACE}/${endpoint}`
}

/**
 * 一条 endpoint 路由的 fetch 处理器：校验信封 → 复用 createHandler 的分发/错误映射 → 原样回 rpcId。
 */
function createRouteFetch(endpoint, handle) {
  const method = methodOf(endpoint)
  return async function fetch(request) {
    let body
    try {
      body = await request.json()
    } catch {
      return new Response('body is not JSON', { status: 400 })
    }
    if (body === null || typeof body !== 'object' || body.type !== 'client-request'
      || typeof body.rpcId !== 'string' || typeof body.method !== 'string') {
      return new Response('invalid client-request envelope', { status: 400 })
    }
    if (body.method !== method) {
      return respondEnvelope(body.rpcId, fail('bad-request', `method mismatch: ${body.method}`))
    }
    // 把请求的取消信号接到 handler：客户端超时 / 切页签会 abort 这条请求，
    // 宿主这边的 git / 网络操作要能跟着停（否则客户端已超时，clone / push 还在后台跑）。
    // createHandler 内部已 try/catch 并把任何异常映射成错误信封。
    return respondEnvelope(body.rpcId, await handle(endpoint, body.payload, request.signal))
  }
}

/** 回包形状与连接服务一致：{ type, rpcId, result }。 */
function respondEnvelope(rpcId, result) {
  return new Response(JSON.stringify({ type: 'server-response', rpcId, result }), {
    status: 200,
    headers: { 'content-type': 'application/json' }
  })
}

/**
 * Fetch 路由是「进程内唯一」资源：同一路径重复注册会被连接服务拒绝
 * （`connection: exact Fetch route "…" is already registered`），而 apply 可能被
 * 调用多次（HMR 重载）。这里按引用计数持有整组路由：第一次真正的 apply 注册，
 * 最后一个 disposer 执行时才注销。
 */
function acquireRoutes(ctx) {
  if (routeRefs === 0) {
    const handle = createHandler(ctx)
    const routes = ENDPOINTS.map((endpoint) => ({
      path: routePathOf(endpoint),
      methods: ['POST'],
      requestBody: 'buffered',
      fetch: createRouteFetch(endpoint, handle)
    }))
    routes.push(...pdfAssetRoutes(routePathOf))
    const disposers = []
    try {
      for (const route of routes) disposers.push(ctx.connection.fetch.register(route))
    } catch (error) {
      for (const dispose of disposers.reverse()) if (typeof dispose === 'function') dispose()
      throw error
    }
    routeDisposers = disposers
  }
  routeRefs += 1

  let released = false
  return () => {
    if (released) return
    released = true
    routeRefs -= 1
    if (routeRefs > 0) return
    const disposers = routeDisposers
    routeDisposers = []
    for (const dispose of disposers) if (typeof dispose === 'function') dispose()
  }
}



