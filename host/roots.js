/**
 * host/roots.js —— 一个「项目」下的多根解析
 *
 * 三种根：
 *   primary    项目根本身是 Git 工作树，否则合成浏览根（isGit:false, repoRoot:null）
 *   discovered 仅检查项目根的直接子目录，即使项目根本身也是仓库
 *   extra      用户手工添加并持久化的外部仓库
 *
 * 忽略路径只用于自动发现，包含项目根时用浏览根兜底，不影响手工仓库。
 *
 * 隐藏：用户可以把某个根从「储存库」里藏起来（持久化在 config.js 的 hidden 段）。
 * 被隐藏的根仍然解析、仍然带完整字段，只是多一个 `hidden: true` —— 由界面决定
 * 默认不显示，切到「显示全部」时可以恢复，包括项目自身的 Git 仓库。
 *
 * 设计要点：
 *  - 只做「便宜」的探测：resolveRepo（1 次 git）+ readHead（最多 4 次 git），
 *    **不跑 status**（dirty 由客户端真正打开某个根时再查）。
 *  - 所有返回路径统一正斜杠。
 *  - 按 repoRoot 去重（primary 与发现的仓库同一个仓库时不能出现两次）；浏览根没有 repoRoot，
 *    按 id/path 去重且永远排第一，不会被同路径的 discovered 根顶掉。
 *  - 索引顺序固定：浏览/primary → discovered（自然序）→ extra（自然序）。
 *  - 失效的外部根不丢弃：仍在结果里，带 isGit:false 与 error，让 UI 能提示并移除。
 */
import { realpath, stat } from 'node:fs/promises'
import path from 'node:path'

import {
  GitError,
  discoverRepos,
  hasOwnGitDir,
  naturalCompare,
  normalizeSlashes,
  readHead,
  resolveRepo
} from './git.js'
import { addExtra, addHidden, listExtras, listHidden, listIgnores, removeExtra, removeHidden, setIgnores } from './config.js'

const IS_WINDOWS = process.platform === 'win32'

/* ---------------------------------------------------------------- 小工具 */

/** 比较用的仓库/路径键：绝对 + 正斜杠 + Windows 小写。 */
function keyOf(target) {
  const normalized = normalizeSlashes(path.resolve(target))
  return IS_WINDOWS ? normalized.toLowerCase() : normalized
}

/** 绝对 + 正斜杠（展示用）。 */
function toPosix(target) {
  return normalizeSlashes(path.resolve(target))
}

/** 路径的规范形式：realpath 成功就用它，失败（目录已删除）就用 path.resolve 的结果。 */
async function canonicalDir(target) {
  try {
    return toPosix(await realpath(target))
  } catch {
    return toPosix(path.resolve(target))
  }
}

async function statOrNull(target) {
  try {
    return await stat(target)
  } catch {
    return null
  }
}

/** 目录名；盘符根之类取不到时退回完整路径。 */
function baseName(target) {
  const base = path.basename(toPosix(target))
  return base === '' ? toPosix(target) : base
}

function describe(error) {
  if (error instanceof Error) return error.message || error.name
  return String(error)
}

/** 空根的统一形状（保证字段齐全，客户端不用猜）。 */
function makeRoot(fields) {
  return {
    id: fields.id,
    path: fields.path,
    repoRoot: fields.repoRoot ?? null,
    name: '',
    kind: fields.kind,
    isGit: fields.isGit === true,
    branch: fields.branch ?? null,
    head: fields.head ?? null,
    upstream: fields.upstream ?? null,
    ahead: fields.ahead ?? 0,
    behind: fields.behind ?? 0,
    hidden: fields.hidden === true,
    error: fields.error
  }
}

/**
 * 同名根用父目录名消歧：`a/src` 与 `b/src` → 名字分别带父目录。
 * 只影响展示，不改 id/path。
 */
function assignNames(roots) {
  const counts = new Map()
  for (const root of roots) {
    const base = baseName(root.path)
    counts.set(base, (counts.get(base) ?? 0) + 1)
  }
  for (const root of roots) {
    const base = baseName(root.path)
    if ((counts.get(base) ?? 0) > 1) {
      const parent = baseName(path.dirname(toPosix(root.path)))
      root.name = parent !== '' && parent !== base ? `${parent}/${base}` : base
    } else {
      root.name = base
    }
  }
  return roots
}

/* ------------------------------------------------------------ 根解析入口 */

/**
 * 按 id 去重，保留先出现的条目。
 * 浏览根（repoRoot === null）不参与 repoRoot 去重，这里保证它的 id/path 唯一，
 * 也保证它不会被后面同路径的根顶掉（它总是先入列）。
 */
function dedupeById(roots) {
  const seen = new Set()
  const unique = []
  for (const root of roots) {
    const key = keyOf(root.id)
    if (seen.has(key)) continue
    seen.add(key)
    unique.push(root)
  }
  return unique
}

/**
 * 解析一个项目下的所有根。
 *
 * @param {string} projectRoot 绝对路径
 * @param {{logger?: object, signal?: AbortSignal}} [options]
 * @returns {Promise<{projectRoot: string, roots: object[], warnings: string[], ignoredPaths: string[]}>}
 */
export async function resolveRoots(projectRoot, options = {}) {
  const projectDir = requireAbsolute(projectRoot, 'projectRoot')
  const normalizedProjectRoot = normalizeSlashes(projectDir)
  const warnings = []
  const drafts = []
  const seenRepos = new Set()

  const projectInfo = await statOrNull(projectDir)
  if (!projectInfo) {
    warnings.push(`项目目录不存在：${normalizedProjectRoot}`)
  } else if (!projectInfo.isDirectory()) {
    throw new GitError('not-a-directory', `项目根不是目录：${normalizedProjectRoot}`)
  }
  const projectIsDir = projectInfo?.isDirectory() === true

  let ignoredPaths = []
  try {
    ignoredPaths = await listIgnores(projectDir, { logger: options.logger })
  } catch (error) {
    warnings.push(`读取扫描忽略路径失败：${describe(error)}`)
  }

  /* 1) 只枚举项目根及其直接子项，应用扫描忽略路径后才探测 .git。 */
  let scan = { repos: [], truncated: false, scanned: 0 }
  if (projectIsDir) {
    try {
      scan = await discoverRepos(projectDir, { ignoredPaths })
    } catch (error) {
      warnings.push(`扫描仓库失败：${describe(error)}`)
    }
  }
  if (scan.truncated) {
    warnings.push(
      `子仓库扫描在达到上限时停止（已扫描 ${scan.scanned} 个目录、${scan.repos.length} 个仓库），可能还有仓库没有列出`
    )
  }

  const rootHasGitMarker = scan.repos.some((item) => item.depth === 0)
  const projectRepo = rootHasGitMarker ? await resolveRepo(projectDir, { exact: true }) : null
  if (projectRepo?.repoRoot) {
    const repoRoot = toPosix(projectRepo.repoRoot)
    seenRepos.add(keyOf(repoRoot))
    drafts.push(
      makeRoot({
        id: repoRoot,
        path: normalizedProjectRoot,
        repoRoot,
        kind: 'primary',
        isGit: true
      })
    )
  } else {
    if (rootHasGitMarker) {
      warnings.push(`跳过无法读取的项目仓库：${normalizedProjectRoot}`)
    }
    // 浏览根：项目根不是 git 工作树时，客户端仍要能逐层浏览文件（isGit:false → 不查 status）。
    // repoRoot 为 null 表示「不是仓库」；id 用项目根自身，永远排第一，不参与 repoRoot 去重。
    drafts.push(
      makeRoot({
        id: normalizedProjectRoot,
        path: normalizedProjectRoot,
        repoRoot: null,
        kind: 'primary',
        isGit: false,
        error: null
      })
    )
  }

  /* 2) 直接子目录里的 Git 工作树。 */
  const probes = await Promise.all(
    scan.repos.filter((item) => item.depth === 1).map(async (item) => ({
      dir: toPosix(item.path),
      repo: await resolveRepo(item.path, { exact: true })
    }))
  )
  probes.sort((a, b) => naturalCompare(a.dir, b.dir))

  for (const probe of probes) {
    if (!probe.repo?.repoRoot) {
      // 无法读取或不是自己的工作树：只告警，不返回一个点开就报错的假仓库。
      warnings.push(`跳过无法读取的仓库：${probe.dir}（无法解析自身 Git 工作树）`)
      continue
    }
    const repoRoot = toPosix(probe.repo.repoRoot)
    const repoKey = keyOf(repoRoot)
    if (seenRepos.has(repoKey)) continue
    seenRepos.add(repoKey)
    drafts.push(
      makeRoot({
        id: repoRoot,
        path: probe.dir,
        repoRoot,
        kind: 'discovered',
        isGit: true
      })
    )
  }

  /* 2.5) 用户隐藏的根：读一次，最后统一打标记（不影响解析与字段填充） */
  let hiddenKeys = new Set()
  try {
    const hidden = await listHidden(projectDir, { logger: options.logger })
    hiddenKeys = new Set(hidden.map((item) => keyOf(item)))
  } catch (error) {
    warnings.push(`读取隐藏仓库配置失败：${describe(error)}`)
  }

  /* 3) 持久化的外部根（失效的也保留，交给 UI 提示/移除） */
  let extras = []
  try {
    extras = await listExtras(projectDir, { logger: options.logger })
  } catch (error) {
    warnings.push(`读取外部仓库配置失败：${describe(error)}`)
  }

  const extraDrafts = []
  for (const listed of extras) {
    const dir = toPosix(listed)
    const info = await statOrNull(listed)
    if (!info || !info.isDirectory()) {
      extraDrafts.push(
        makeRoot({
          id: dir,
          path: dir,
          repoRoot: null,
          kind: 'extra',
          isGit: false,
          error: '目录不存在'
        })
      )
      warnings.push(`外部仓库目录不存在：${dir}`)
      continue
    }

    // 外部根就是用户加的那一个目录：它自己必须有 .git，不向上找祖先、不向下扫子仓库
    if (!hasOwnGitDir(listed)) {
      extraDrafts.push(
        makeRoot({
          id: dir,
          path: dir,
          repoRoot: null,
          kind: 'extra',
          isGit: false,
          error: '这个路径不是 Git 仓库（缺少 .git）'
        })
      )
      warnings.push(`外部目录不是 Git 仓库：${dir}`)
      continue
    }

    const repoKey = keyOf(dir)
    if (seenRepos.has(repoKey)) {
      warnings.push(`外部目录与项目内仓库重复，已忽略：${dir}`)
      continue
    }
    seenRepos.add(repoKey)
    extraDrafts.push(
      makeRoot({
        id: dir,
        path: dir,
        repoRoot: dir,
        kind: 'extra',
        isGit: true
      })
    )
  }
  extraDrafts.sort((a, b) => naturalCompare(a.path, b.path))
  drafts.push(...extraDrafts)

  /* 4) 兜底按 id 去重（浏览根 repoRoot 为 null，不参与 repoRoot 去重，也不能被顶掉），
        然后并行补 head / branch / upstream / ahead-behind（每个根只跑 readHead） */
  const browseRoot = drafts[0]
  if (!browseRoot.isGit && extraDrafts.some((draft) => keyOf(draft.id) === keyOf(browseRoot.id))) {
    // 用户可以显式添加已被忽略的项目仓库；保留浏览根与手工仓库两个入口。
    browseRoot.id = `browse:${normalizedProjectRoot}`
  }
  const uniqueDrafts = dedupeById(drafts)
  await Promise.all(
    uniqueDrafts
      .filter((draft) => draft.isGit && draft.repoRoot)
      .map(async (draft) => {
        try {
          const head = await readHead(draft.repoRoot)
          draft.branch = head.branch ?? null
          draft.head = head.head ?? null
          draft.upstream = head.upstream ?? null
          draft.ahead = head.ahead ?? 0
          draft.behind = head.behind ?? 0
        } catch (error) {
          draft.error = describe(error)
          warnings.push(`读取仓库信息失败（${draft.path}）：${describe(error)}`)
        }
      })
  )

  assignNames(uniqueDrafts)
  for (const draft of uniqueDrafts) {
    // 非 Git 的主目录是文件浏览入口，不是「储存库」中的行。
    if (draft.kind === 'primary' && !draft.isGit) continue
    draft.hidden = hiddenKeys.has(keyOf(draft.repoRoot ?? draft.path))
  }
  return { projectRoot: normalizedProjectRoot, roots: uniqueDrafts, warnings, ignoredPaths }
}

/* -------------------------------------------------------- 根配置修改 */

function requireAbsolute(target, field) {
  if (typeof target !== 'string' || target.trim() === '' || target.includes('\0')) {
    throw new GitError('bad-request', `参数 ${field} 必须是非空路径字符串`)
  }
  const value = target.trim()
  if (!path.isAbsolute(value)) {
    throw new GitError('bad-request', `参数 ${field} 必须是绝对路径：${value}`)
  }
  return path.resolve(value)
}

/** 保存某个项目的自动扫描忽略路径，并立即重新解析根。 */
export async function setRootIgnores(projectRoot, paths, options = {}) {
  const projectDir = requireAbsolute(projectRoot, 'projectRoot')
  const info = await statOrNull(projectDir)
  if (info && !info.isDirectory()) {
    throw new GitError('not-a-directory', `项目根不是目录：${normalizeSlashes(projectDir)}`)
  }
  await setIgnores(projectDir, paths, { logger: options.logger })
  return resolveRoots(projectDir, options)
}

/**
 * 添加外部仓库根：校验存在且是仓库 → 持久化 → 返回最新的根列表。
 * 错误码：'bad-request' | 'not-found' | 'not-a-repository'
 */
export async function addExtraRoot(projectRoot, dir, options = {}) {
  const projectDir = requireAbsolute(projectRoot, 'projectRoot')
  const target = requireAbsolute(dir, 'path')

  const info = await statOrNull(target)
  if (!info) throw new GitError('not-found', `目录不存在：${normalizeSlashes(target)}`)
  if (!info.isDirectory()) throw new GitError('not-a-repository', `不是目录：${normalizeSlashes(target)}`)

  // 先规范化（8.3 短名 / 目录联接 / 符号链接 → 同一个身份），再校验。
  // 只认这个目录本身：含 .git 才算仓库。不向上找祖先仓库（否则加子目录会被悄悄换成上层仓库），
  // 也不向下扫描子仓库。
  const canonical = await canonicalDir(target)
  if (!hasOwnGitDir(canonical)) {
    throw new GitError('not-a-repository', `这个路径不是 Git 仓库（缺少 .git）：${canonical}`)
  }

  await addExtra(projectDir, canonical, { logger: options.logger })
  return resolveRoots(projectDir, options)
}

/**
 * 把一个根从「储存库」里隐藏（持久化）。存的是仓库根：与 resolveRoots 里
 * 用来匹配 `hidden` 的键一致，目录被移动/删除后记录也仍然有意义。
 *
 * 错误码：'bad-request' | 'cannot-hide'
 */
export async function hideRoot(projectRoot, dir, options = {}) {
  const projectDir = requireAbsolute(projectRoot, 'projectRoot')
  const target = requireAbsolute(dir, 'path')

  const repo = await resolveRepo(target)
  const repoRoot = repo?.repoRoot ? toPosix(repo.repoRoot) : toPosix(target)
  if (!repo?.repoRoot && keyOf(target) === keyOf(projectDir)) {
    throw new GitError('cannot-hide', `项目目录不是 Git 工作树：${normalizeSlashes(target)}`)
  }

  await addHidden(projectDir, repoRoot, { logger: options.logger })
  return resolveRoots(projectDir, options)
}

/** 取消隐藏（幂等）。 */
export async function unhideRoot(projectRoot, dir, options = {}) {
  const projectDir = requireAbsolute(projectRoot, 'projectRoot')
  const target = requireAbsolute(dir, 'path')

  const repo = await resolveRepo(target)
  const repoRoot = repo?.repoRoot ? toPosix(repo.repoRoot) : toPosix(target)
  await removeHidden(projectDir, repoRoot, { logger: options.logger })
  return resolveRoots(projectDir, options)
}

/**
 * 移除外部根：先规范化成与 add 相同的身份再删一次。
 * 目录已被删除时 realpath 会失败，此时用 path.resolve 的字符串 —— UI 传回来的
 * 正是当初存下的规范路径，因此仍然命中。
 */
export async function removeExtraRoot(projectRoot, dir, options = {}) {
  const projectDir = requireAbsolute(projectRoot, 'projectRoot')
  const target = requireAbsolute(dir, 'path')
  await removeExtra(projectDir, await canonicalDir(target), { logger: options.logger })
  return resolveRoots(projectDir, options)
}
