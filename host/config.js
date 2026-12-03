/**
 * host/config.js —— 每个项目的外部仓库、隐藏根和扫描忽略路径
 *
 * 落盘位置：<DSH_HOME>/dsh-git-panel/roots.json
 *   DSH_HOME = process.env.DSH_HOME || ~/.dsh   ← **每次调用时解析**，不在模块加载期固化，
 *   这样测试可以先设置 DSH_HOME 再调用；生产环境改用 $DSH_HOME 也能立即生效。
 *
 * 文件形状：
 *   {
 *     "version": 1,
 *     "projects": {
 *       "<规范化的小写项目根>": ["<绝对路径，正斜杠，无尾斜杠>", ...]
 *     },
 *     "hidden": {
 *       "<规范化的小写项目根>": ["<该项目的仓库根，正斜杠>", ...]
 *     },
 *     "ignored": {
 *       "<规范化的小写项目根>": ["<项目相对路径或绝对路径>", ...]
 *     }
 *   }
 *
 * `projects` 是手工添加的仓库，`hidden` 是用户主动隐藏的根（两者存绝对路径）。
 * `ignored` 只用于自动扫描，保留相对或绝对写法，方便用户编辑。
 *
 * 约束：
 *  - 原子写：先写 <file>.tmp-<random>，再 rename 覆盖；rename 在 Windows 上同样覆盖已存在文件。
 *  - 并发写：进程内单条 Promise 链串行化，避免 read-modify-write 互相覆盖。
 *  - 读取健壮：文件不存在 → 空配置；JSON 损坏 → 备份为 roots.json.broken-<ts> 后从空配置开始，
 *    只告警、绝不抛异常。
 */
import { randomBytes } from 'node:crypto'
import { mkdir, readFile, rename, unlink, writeFile } from 'node:fs/promises'
import { homedir } from 'node:os'
import path from 'node:path'

import { GitError, normalizeSlashes } from './git.js'

const CONFIG_VERSION = 1

const IS_WINDOWS = process.platform === 'win32'
const CONFIG_DIR_NAME = 'dsh-git-panel'
const CONFIG_FILE_NAME = 'roots.json'

/* ------------------------------------------------------------------ 路径 */

/** 解析 DSH 主目录（调用时解析，$DSH_HOME 空白视作未设置）。 */
function dshHome() {
  const configured = process.env.DSH_HOME
  if (typeof configured === 'string' && configured.trim() !== '') {
    return path.resolve(configured.trim())
  }
  return path.join(homedir(), '.dsh')
}

/** 配置文件的绝对路径（每次调用时重新计算）。 */
export function configPath() {
  return path.join(dshHome(), CONFIG_DIR_NAME, CONFIG_FILE_NAME)
}

/**
 * 项目根的配置键：绝对路径 → 正斜杠 → Windows 上再小写。
 * 只用于对象键的比较，不用于展示。
 */
export function projectKey(projectRoot) {
  if (typeof projectRoot !== 'string' || projectRoot.trim() === '') {
    throw new TypeError('projectKey: 项目根必须是非空字符串')
  }
  const normalized = normalizeSlashes(path.resolve(projectRoot.trim()))
  return IS_WINDOWS ? normalized.toLowerCase() : normalized
}

/** 入库前规范化一个目录：绝对路径 + 正斜杠 + 去尾斜杠（保留用户原本的大小写）。 */
function normalizeDirPath(dir) {
  if (typeof dir !== 'string' || dir.trim() === '') {
    throw new TypeError('外部仓库路径必须是非空字符串')
  }
  return normalizeSlashes(path.resolve(dir.trim()))
}

/** 归一化忽略路径的展示形式，保留相对/绝对写法以及大小写。 */
function normalizeIgnorePath(value) {
  if (typeof value !== 'string' || value.trim() === '' || /[\0\r\n]/.test(value)) {
    throw new GitError('bad-request', '忽略路径必须是非空的单行字符串')
  }
  const input = value.trim()
  // Windows 的盘符相对路径取决于进程的每盘当前目录，不是项目相对路径。
  // 单个前导斜杠路径也缺少盘符；完整的 UNC 路径仍可使用。
  if (IS_WINDOWS && (/^[a-z]:(?![\\/])/i.test(input) || /^[\\/](?![\\/])/.test(input))) {
    throw new GitError('bad-request', `忽略路径需要完整的绝对路径或项目相对路径：${input}`)
  }
  const normalized = path.normalize(input)
  const root = path.parse(normalized).root
  const display = root === normalized ? normalized : normalized.replace(IS_WINDOWS ? /[\\/]+$/ : /\/+$/, '')
  return IS_WINDOWS ? normalizeSlashes(display) : display
}

function normalizeIgnoreList(projectRoot, paths, strict) {
  if (!Array.isArray(paths)) {
    if (!strict) return []
    throw new GitError('bad-request', 'paths 必须是忽略路径数组')
  }
  const seen = new Set()
  const normalized = []
  for (const item of paths) {
    let display
    try {
      display = normalizeIgnorePath(item)
    } catch (error) {
      if (strict) throw error
      continue
    }
    const absolute = path.resolve(projectRoot, display)
    const key = IS_WINDOWS ? absolute.toLowerCase() : absolute
    if (seen.has(key)) continue
    seen.add(key)
    normalized.push(display)
  }
  return normalized
}

/* ------------------------------------------------------------------ 日志 */

/** 允许调用方注入 ctx.logger；没有就用 console.warn（绝不因为日志失败而抛）。 */
function warn(options, message) {
  const text = `dsh-git-panel: ${message}`
  const logger = options?.logger
  try {
    if (logger && typeof logger.warn === 'function') {
      logger.warn(text)
      return
    }
  } catch {
    /* ignore */
  }
  try {
    console.warn(text)
  } catch {
    /* ignore */
  }
}

function describe(error) {
  if (error instanceof Error) return error.message || error.name
  return String(error)
}

/* ------------------------------------------------------------------ 读写 */

function emptyConfig() {
  return { version: CONFIG_VERSION, projects: {}, hidden: {}, ignored: {} }
}

/** 一组「项目键 → 路径列表」的归一化（projects 与 hidden 共用同一套规则）。 */
function normalizeProjectLists(raw, config, target) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return
  for (const [rawKey, rawList] of Object.entries(raw)) {
    if (!Array.isArray(rawList)) continue
    let key
    try {
      key = projectKey(rawKey)
    } catch {
      continue
    }
    const seen = new Set()
    const values = []
    for (const item of rawList) {
      if (typeof item !== 'string' || item.trim() === '') continue
      let normalized
      let itemKey
      try {
        normalized = normalizeDirPath(item)
        itemKey = projectKey(normalized)
      } catch {
        continue
      }
      if (seen.has(itemKey)) continue
      seen.add(itemKey)
      values.push(normalized)
    }
    config[target][key] = values
  }
}

/** 把任意解析结果收敛成合法形状；不认识的东西直接丢弃。 */
function normalizeConfig(parsed) {
  const config = emptyConfig()
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return config
  normalizeProjectLists(parsed.projects, config, 'projects')
  normalizeProjectLists(parsed.hidden, config, 'hidden')
  if (parsed.ignored && typeof parsed.ignored === 'object' && !Array.isArray(parsed.ignored)) {
    for (const [rawKey, rawList] of Object.entries(parsed.ignored)) {
      if (!path.isAbsolute(rawKey)) continue
      const normalized = normalizeIgnoreList(rawKey, rawList, false)
      if (normalized.length > 0) config.ignored[projectKey(rawKey)] = normalized
    }
  }
  return config
}

/** 时间戳用于备份文件名：2026-10-29T05-27-04-123Z */
function timestamp() {
  return new Date().toISOString().replace(/[:.]/g, '-')
}

/** 损坏文件挪走存档，绝不删除。 */
async function quarantine(file, options, cause) {
  const backup = `${file}.broken-${timestamp()}`
  try {
    await rename(file, backup)
    warn(options, `配置文件已损坏，已备份到 ${backup}（${describe(cause)}）`)
  } catch (error) {
    warn(options, `配置文件已损坏且备份失败（${describe(cause)}；备份错误：${describe(error)}）`)
  }
}

/**
 * 读取配置。
 * @param {{logger?: object}} [options]
 * @returns {Promise<{version: number, projects: Record<string, string[]>, hidden: Record<string, string[]>, ignored: Record<string, string[]>}>}
 */
async function readConfig(options = {}) {
  const file = configPath()

  let text
  try {
    text = await readFile(file, 'utf8')
  } catch (error) {
    if (error?.code !== 'ENOENT') warn(options, `读取配置文件失败（${file}）：${describe(error)}`)
    return emptyConfig()
  }

  try {
    const parsed = JSON.parse(text)
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
      throw new Error('配置根节点必须是 JSON 对象')
    }
    return normalizeConfig(parsed)
  } catch (error) {
    await quarantine(file, options, error)
    return emptyConfig()
  }
}

/** 原子写：临时文件 + rename。失败时清理临时文件并把错误抛给调用方。 */
async function writeConfig(config, options = {}) {
  const file = configPath()
  await mkdir(path.dirname(file), { recursive: true })
  const temp = `${file}.tmp-${randomBytes(6).toString('hex')}`
  const payload = `${JSON.stringify(config, null, 2)}\n`
  try {
    await writeFile(temp, payload, 'utf8')
    await rename(temp, file)
  } catch (error) {
    try {
      await unlink(temp)
    } catch {
      /* ignore */
    }
    throw error
  }
  return file
}

/* ------------------------------------------------------------ 写入串行化 */

let writeChain = Promise.resolve()

/**
 * 把 read-modify-write 放进同一条 Promise 链：并发请求按调用顺序执行，
 * 前一个失败不会丢掉后一个。
 */
function serialize(task) {
  const result = writeChain.then(task, task)
  writeChain = result.then(
    () => undefined,
    () => undefined
  )
  return result
}

/* -------------------------------------------------------------- 对外 API */

/** 返回某个项目的自动扫描忽略路径（副本）。 */
export async function listIgnores(projectRoot, options = {}) {
  const key = projectKey(projectRoot)
  const config = await readConfig(options)
  return config.ignored[key]?.slice() ?? []
}

/** 全量替换忽略路径；先校验整个列表，再修改磁盘。 */
export async function setIgnores(projectRoot, paths, options = {}) {
  const key = projectKey(projectRoot)
  const next = normalizeIgnoreList(projectRoot, paths, true)
  return serialize(async () => {
    const config = await readConfig(options)
    const current = config.ignored[key] ?? []
    if (next.length === current.length && next.every((value, index) => value === current[index])) return
    if (next.length === 0) delete config.ignored[key]
    else config.ignored[key] = next
    await writeConfig(config, options)
  })
}

/** 某个项目已持久化的外部仓库根（副本）。 */
export async function listExtras(projectRoot, options = {}) {
  const key = projectKey(projectRoot)
  const config = await readConfig(options)
  const list = config.projects[key]
  return Array.isArray(list) ? list.slice() : []
}

/**
 * 追加一个外部仓库根；已存在（按规范化路径比较，Windows 忽略大小写）则不重复写。
 * @returns {Promise<string[]>} 该项目的完整外部根列表
 */
export async function addExtra(projectRoot, dir, options = {}) {
  const key = projectKey(projectRoot)
  const normalized = normalizeDirPath(dir)
  const itemKey = projectKey(normalized)

  return serialize(async () => {
    const config = await readConfig(options)
    const list = Array.isArray(config.projects[key]) ? config.projects[key] : (config.projects[key] = [])
    const exists = list.some((entry) => {
      try {
        return projectKey(entry) === itemKey
      } catch {
        return false
      }
    })
    if (!exists) {
      list.push(normalized)
      await writeConfig(config, options)
    }
    return config.projects[key].slice()
  })
}

/** 某个项目已隐藏的根（副本）。 */
export async function listHidden(projectRoot, options = {}) {
  const key = projectKey(projectRoot)
  const config = await readConfig(options)
  const list = config.hidden[key]
  return Array.isArray(list) ? list.slice() : []
}

/**
 * 隐藏一个根；已存在则不重复写（幂等）。
 * @returns {Promise<string[]>} 该项目完整的隐藏列表
 */
export async function addHidden(projectRoot, dir, options = {}) {
  const key = projectKey(projectRoot)
  const normalized = normalizeDirPath(dir)
  const itemKey = projectKey(normalized)

  return serialize(async () => {
    const config = await readConfig(options)
    const list = Array.isArray(config.hidden[key]) ? config.hidden[key] : (config.hidden[key] = [])
    const exists = list.some((entry) => {
      try {
        return projectKey(entry) === itemKey
      } catch {
        return false
      }
    })
    if (!exists) {
      list.push(normalized)
      await writeConfig(config, options)
    }
    return config.hidden[key].slice()
  })
}

/**
 * 取消隐藏；不存在时保持原样（幂等，不写盘）。
 * @returns {Promise<string[]>} 该项目完整的隐藏列表
 */
export async function removeHidden(projectRoot, dir, options = {}) {
  const key = projectKey(projectRoot)
  const itemKey = projectKey(dir)

  return serialize(async () => {
    const config = await readConfig(options)
    const list = Array.isArray(config.hidden[key]) ? config.hidden[key] : []
    const next = list.filter((entry) => {
      try {
        return projectKey(entry) !== itemKey
      } catch {
        return true
      }
    })
    if (next.length !== list.length) {
      config.hidden[key] = next
      await writeConfig(config, options)
    }
    return next.slice()
  })
}

/**
 * 移除一个外部仓库根；不存在时保持原样（幂等，不写盘）。
 * @returns {Promise<string[]>} 该项目的完整外部根列表
 */
export async function removeExtra(projectRoot, dir, options = {}) {
  const key = projectKey(projectRoot)
  const itemKey = projectKey(dir)

  return serialize(async () => {
    const config = await readConfig(options)
    const list = Array.isArray(config.projects[key]) ? config.projects[key] : []
    const next = list.filter((entry) => {
      try {
        return projectKey(entry) !== itemKey
      } catch {
        return true
      }
    })
    if (next.length !== list.length) {
      config.projects[key] = next
      await writeConfig(config, options)
    }
    return next.slice()
  })
}
