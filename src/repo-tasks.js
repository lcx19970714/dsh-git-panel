/**
 * src/repo-tasks.js —— 按仓库隔离的提交 / 生成 / 同步任务
 *
 * 任务归属仓库，不归属当前选中的项目或面板实例：
 *   · 每个仓库有自己的草稿、生成状态、提交状态和同步状态；
 *   · 不同仓库可以同时生成、提交或同步；
 *   · 同一仓库的写操作互斥，避免重复提交或与同步互相踩索引；
 *   · 分支菜单的拉取、合并、切换、创建也共用同一把仓库锁；
 *   · 面板卸载后任务继续执行，结果留在仓库状态里，切回来仍能看到。
 */
import * as api from './api.js'

const 提示时长 = 8000

/** key -> 状态对象；每次修改都换新对象，订阅者据此重渲染。 */
const 仓库表 = new Map()
/** 任意仓库状态变化时通知（面板只读当前仓库，不需要每仓库订阅）。 */
const 状态监听 = new Set()
/** 任务阶段事件：用于完成后刷新对应仓库的 status / 汇总。 */
const 事件监听 = new Set()
/** `${key}:${字段}` -> 过期清理定时器 */
const 定时器 = new Map()
let 同步序号 = 0

/** 仓库身份统一为正斜杠、无尾斜杠的绝对路径。 */
export function repoKey(rootOrKey) {
  const value = typeof rootOrKey === 'string'
    ? rootOrKey
    : (rootOrKey?.repoRoot ?? rootOrKey?.path ?? '')
  return String(value).replace(/\\/g, '/').replace(/\/+$/, '')
}

function 初始状态(key) {
  return {
    key,
    draft: '',
    notice: null,
    generating: false,
    generateStartedAt: 0,
    committing: false,
    syncing: false,
    branchBusy: false,
    syncError: null,
    syncDone: null
  }
}

function 确保(key) {
  let state = 仓库表.get(key)
  if (state === undefined) {
    state = 初始状态(key)
    仓库表.set(key, state)
  }
  return state
}

/** 读取某个仓库的任务状态（没有时返回初始空状态，不创建表项）。 */
export function readRepoTask(rootOrKey) {
  const key = repoKey(rootOrKey)
  return 仓库表.get(key) ?? 初始状态(key)
}

function 通知(key, event) {
  const state = 仓库表.get(key)
  for (const listener of [...状态监听]) listener(key, state)
  if (event !== undefined) {
    for (const listener of [...事件监听]) listener(event)
  }
}

function 更新(key, patch, event) {
  const previous = 确保(key)
  const next = { ...previous, ...patch }
  仓库表.set(key, next)
  通知(key, event)
  return next
}

function 清除定时器(id) {
  const timer = 定时器.get(id)
  if (timer !== undefined) {
    clearTimeout(timer)
    定时器.delete(id)
  }
}

function 设置临时结果(key, field, value, ttl) {
  const id = key + ':' + field
  清除定时器(id)
  更新(key, { [field]: value })
  if (value !== null && ttl > 0) {
    const timer = setTimeout(() => {
      定时器.delete(id)
      const current = 仓库表.get(key)
      if (current?.[field] === value) 更新(key, { [field]: null })
    }, ttl)
    timer?.unref?.()
    定时器.set(id, timer)
  }
}

function 设置提示(key, notice) {
  设置临时结果(key, 'notice', notice, notice?.tone === 'info' ? 提示时长 : 0)
}

function 设置同步完成(key, done) {
  设置临时结果(key, 'syncDone', done, done === null ? 0 : 提示时长)
}

/** 订阅任意仓库状态变化；返回取消函数。 */
export function subscribeRepoChanges(listener) {
  状态监听.add(listener)
  return () => { 状态监听.delete(listener) }
}

/** 订阅任务阶段事件；返回取消函数。 */
export function subscribeTaskEvents(listener) {
  事件监听.add(listener)
  return () => { 事件监听.delete(listener) }
}

/** 修改某个仓库的提交说明草稿；仓库有操作在途时不允许覆盖。 */
export function setRepoDraft(rootOrKey, text) {
  const key = repoKey(rootOrKey)
  const state = 确保(key)
  if (写操作忙(state)) return
  清除定时器(key + ':notice')
  更新(key, { draft: String(text), notice: null })
}

function 写操作忙(state) {
  return state.committing || state.syncing || state.generating || state.branchBusy
}

/** 分支菜单里的合并、切换、创建、拉取等仓库写操作共用同一把仓库锁。 */
export async function runRepoOperation(root, action) {
  const key = repoKey(root)
  const state = 确保(key)
  if (写操作忙(state)) throw new Error('该仓库正在执行其他操作，请等待完成后再试')
  更新(key, { branchBusy: true })
  try {
    return await action()
  } finally {
    更新(key, { branchBusy: false })
  }
}

/**
 * 生成提交说明。结果只写回发起请求的仓库。
 * 同一仓库正在生成/提交/同步时不重复发起；其他仓库不受影响。
 */
export async function generateRepoMessage(root) {
  const key = repoKey(root)
  const state = 确保(key)
  if (写操作忙(state)) return null
  更新(key, { generating: true, generateStartedAt: Date.now() })
  设置提示(key, null)
  try {
    const result = await api.commitMessage({ rootPath: root.path })
    if (typeof result?.message !== 'string') throw new Error('生成结果缺少提交说明')
    更新(key, { draft: result.message })
    return result
  } catch (error) {
    设置提示(key, { tone: 'error', kind: 'error', error })
    return null
  } finally {
    更新(key, { generating: false, generateStartedAt: 0 }, { key, kind: 'generate', phase: 'end' })
  }
}

/**
 * 提交仓库。提交成功只清空该仓库的草稿；需要时只同步该仓库。
 * 提交期间保留 committing 锁直到自动同步结束，与旧流程一致。
 */
export async function commitRepo(root, message, options = {}) {
  const key = repoKey(root)
  const state = 确保(key)
  const text = String(message ?? '').trim()
  if (text === '' || 写操作忙(state)) return null
  更新(key, { committing: true })
  设置提示(key, null)
  let 成功 = false
  try {
    const result = await api.commitChanges({ rootPath: root.path, message: text })
    成功 = true
    更新(key, { draft: '' })
    设置提示(key, { tone: 'info', kind: 'commit', result })
    if (options.postCommitPush === true && options.hasRemote === true) {
      await 执行同步(key, root, false, true, false)
    }
    return result
  } catch (error) {
    设置提示(key, { tone: 'error', kind: 'error', error })
    return null
  } finally {
    更新(key, { committing: false }, { key, kind: 'commit', phase: 'end', refreshDiff: 成功 })
  }
}

/**
 * 同步 / 收尾当前仓库。内部自动同步允许在 commit 持有锁时执行；
 * 用户手动同步与提交/生成互斥。
 */
async function 执行同步(key, root, 收尾, 内部 = false, 通知完成 = true) {
  const state = 确保(key)
  if (state.syncing || (!内部 && 写操作忙(state))) return null
  设置同步完成(key, null)
  更新(key, { syncing: true, syncError: null })
  try {
    const value = await (收尾 ? api.cleanupBranch : api.syncBranch)({ rootPath: root.path })
    同步序号 += 1
    设置同步完成(key, {
      seq: 同步序号,
      kind: 收尾 ? 'cleanup' : 'sync',
      value,
      at: Date.now()
    })
    return value
  } catch (error) {
    更新(key, { syncError: error })
    return null
  } finally {
    更新(key, { syncing: false }, 通知完成
      ? { key, kind: 'sync', phase: 'end', cleanup: 收尾, refreshDiff: true }
      : undefined)
  }
}

/** 手动同步当前分支。 */
export function syncRepo(root) {
  return 执行同步(repoKey(root), root, false, false)
}

/** 手动收尾已删除的远端分支。 */
export function cleanupRepo(root) {
  return 执行同步(repoKey(root), root, true, false)
}
