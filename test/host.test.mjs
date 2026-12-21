/**
 * host 半体离线测试：假 ctx + 真实 git 沙盒仓库（_sandbox/repo，由 test/make-fixture.mjs 生成）。
 * 用法：node test/host.test.mjs
 *
 * 覆盖：apply() 注册通道、project/resolve（cwd / 活会话 / 冷会话 / 普通目录多仓库）、
 * status（含缓存）、roots/stats（多仓库改动规模）、diff（暂存/未暂存/未跟踪/二进制/重命名/删除）、file/read、tree/list、
 * roots/add·remove + 持久化、路径逃逸与错误映射、损坏配置恢复。
 */
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  realpathSync,
  chmodSync,
  rmSync,
  symlinkSync,
  writeFileSync
} from 'node:fs'
import os from 'node:os'
import path from 'node:path'

/* ---------------------------------------------------------------- 准备环境 */

const FIXTURE = path.resolve(import.meta.dirname, '../_sandbox/repo')
if (!existsSync(path.join(FIXTURE, '.git'))) {
  console.error('缺少沙盒仓库，请先运行：')
  console.error(`  node "${path.resolve(import.meta.dirname, 'make-fixture.mjs')}" "${FIXTURE}"`)
  process.exit(1)
}

const PREVIOUS_DSH_HOME = process.env.DSH_HOME
const TEMP_HOME = mkdtempSync(path.join(os.tmpdir(), 'dgp-host-home-'))
// 必须在 import config.js / index.js 之前钉住 DSH_HOME（config.js 在调用时解析，顺序仍然重要）
process.env.DSH_HOME = TEMP_HOME

const cleanupDirs = [TEMP_HOME]

const plugin = await import('../index.js')
const config = await import('../host/config.js')

/* ---------------------------------------------------------------- 假 ctx */

const storedSessions = {
  'session-cold': { header: { cwd: FIXTURE } }
}
const logs = []
/** path → 已注册的精确 Fetch 路由（模拟连接服务的 fetchRoutes 表）。 */
const routes = new Map()
let captured = null
const 桌面调用 = []
let 桌面可用 = true
let 桌面失败 = false

const fakeCtx = {
  connection: {
    fetch: {
      register(route) {
        // 模拟真实连接服务：同一路径第二次注册必须抛错
        if (routes.has(route.path)) throw new Error(`connection: exact Fetch route ${JSON.stringify(route.path)} is already registered`)
        routes.set(route.path, route)
        captured = route
        return () => routes.delete(route.path)
      }
    }
  },
  sessions: {
    get(id) {
      if (id === 'session-fixture') return { header: { cwd: FIXTURE } }
      return undefined
    }
  },
  effect(fn) {
    return fn()
  },
  /** 与真实 loader 一致：只有声明的服务都存在时才回调。 */
  inject(deps, callback) {
    const provided = { connection: fakeCtx.connection, llm: fakeCtx.llm }
    if (!deps.every((dep) => provided[dep] !== undefined)) return
    callback(fakeCtx)
  },
  get(serviceName) {
    if (serviceName === 'sessionController') return {
      canOpenWorkspacePath: () => 桌面可用,
      async openWorkspacePath(request, signal) {
        桌面调用.push({ request, signal })
        if (桌面失败) throw new Error('资源管理器启动失败')
        return { opened: true }
      }
    }
    if (serviceName === 'sessionPersistence') {
      return {
        async stat(id) {
          return storedSessions[id]
        }
      }
    }
    return undefined
  },
  logger: {
    info: (message) => logs.push(['info', message]),
    warn: (message) => logs.push(['warn', message]),
    error: (message) => logs.push(['error', message]),
    debug: (message) => logs.push(['debug', message])
  }
}

plugin.apply(fakeCtx)
if (captured === null) {
  console.error('apply() 没有注册任何 Fetch 路由')
  process.exit(1)
}

/**
 * 用真实的「路由 → fetch(handler)」链路发一次请求。
 * @param {string} endpoint
 * @param {object} payload
 * @returns {Promise<object>} 解开的回包 result（{ok,...}）
 */
async function callRoute(endpoint, payload, signal) {
  const path = plugin.routePathOf(endpoint)
  const route = routes.get(path)
  if (route === undefined) throw new Error('没有注册路由: ' + path)
  const rpcId = 'rpc-' + (++callRoute.seq)
  const request = {
    signal,
    json: async () => ({ type: 'client-request', rpcId, method: 'dsh-git/' + endpoint, payload })
  }
  const response = await route.fetch(request)
  const body = await response.json()
  assert.equal(body.type, 'server-response')
  assert.equal(body.rpcId, rpcId, 'rpcId 必须原样回传')
  return body.result
}
callRoute.seq = 0

/** 老的调用形态：直接按 endpoint 发一次请求（等价于客户端一次 rpc.call）。 */
const handler = (endpoint, payload, signal) => callRoute(endpoint, payload, signal)

/* -------------------------------------------------------------- 工具函数 */

const toPosix = (value) => String(value).replace(/\\/g, '/')

/**
 * 把路径规范成可比较的键。
 *
 * 必须做 realpath：CI 的 %TEMP% 常常是 8.3 短名（例如 C:\Users\RUNNER~1\AppData\Local\Temp），
 * 而宿主会把路径规范化成真实长路径再回传/落盘 —— 这是**正确**行为（路径身份要稳定）。
 * 若测试只做 path.resolve，短名与长名永远对不上，会误报 6 条失败。
 */
function canonicalPath(value) {
  const resolved = path.resolve(value)
  let real
  try {
    real = realpathSync.native(resolved)
  } catch {
    real = resolved
  }
  const posix = toPosix(real)
  return process.platform === 'win32' ? posix.toLowerCase() : posix
}

const eqPath = (actual, expected) => canonicalPath(actual) === canonicalPath(expected)

/** 产品返回/落盘的仓库路径来自 git（8.3 短名会被解析成长路径），比较时也要 realpath。 */
const repoPath = (value) => {
  try {
    return toPosix(realpathSync.native(path.resolve(value)))
  } catch {
    return toPosix(path.resolve(value))
  }
}

function tempDir(prefix) {
  const dir = mkdtempSync(path.join(os.tmpdir(), prefix))
  cleanupDirs.push(dir)
  return dir
}

/** 建一个有一个提交的 git 仓库。 */
function makeRepo(dir) {
  mkdirSync(dir, { recursive: true })
  const git = (...args) => execFileSync('git', args, { cwd: dir, stdio: 'pipe' })
  git('init', '-q', '-b', 'main')
  git('config', 'user.email', 'test@example.com')
  git('config', 'user.name', 'Test User')
  git('config', 'core.autocrlf', 'false')
  writeFileSync(path.join(dir, 'hello.txt'), 'hello\n')
  git('add', '-A')
  git('commit', '-q', '-m', 'init')
  return dir
}

/** 直接调用 handler；成功返回 value，失败抛带 code 的 Error。 */
async function callOk(endpoint, payload, signal) {
  const result = await handler(endpoint, payload, signal)
  assert.equal(typeof result, 'object', `${endpoint} 必须返回信封对象`)
  assert.equal(result.ok, true, `${endpoint} 期望成功，实际：${JSON.stringify(result)}`)
  return result.value
}

/** 直接调用 handler；断言失败并返回 error 对象。 */
async function callFail(endpoint, payload) {
  const result = await handler(endpoint, payload)
  assert.equal(typeof result, 'object', `${endpoint} 必须返回信封对象`)
  assert.equal(result.ok, false, `${endpoint} 期望失败，实际成功`)
  assert.equal(typeof result.error, 'object')
  assert.equal(typeof result.error.code, 'string')
  assert.equal(typeof result.error.message, 'string')
  assert.equal(typeof result.error.details, 'object')
  return result.error
}

/* ------------------------------------------------------------------ 用例 */

const tests = []
function test(name, fn) {
  tests.push({ name, fn })
}

test('file/reveal：完整 RPC、原生 reveal/目录打开及路径安全', async () => {
  桌面调用.length = 0
  const 控制器 = new AbortController()
  const 文件 = realpathSync(path.join(FIXTURE, 'src/app.js'))
  assert.deepEqual(await callOk('file/reveal', { rootPath: FIXTURE, path: 'src/app.js' }, 控制器.signal), { opened: true })
  assert.deepEqual(桌面调用.at(-1).request, { path: 文件, action: 'reveal' })
  assert.equal(桌面调用.at(-1).signal, 控制器.signal)
  await callOk('file/reveal', { rootPath: FIXTURE, path: 'src' })
  assert.deepEqual(桌面调用.at(-1).request, { path: realpathSync(path.join(FIXTURE, 'src')) })
  const 次数 = 桌面调用.length
  for (const [载荷, 码] of [
    [{ path: 'src/app.js' }, 'bad-request'],
    [{ rootPath: FIXTURE, path: '../escape' }, 'outside-root'],
    [{ rootPath: FIXTURE, path: '.git/config' }, 'forbidden-path'],
    [{ rootPath: FIXTURE, path: 'not-existing-file.txt' }, 'not-found'],
    [{ rootPath: FIXTURE, path: 'bad\0path' }, 'bad-request']
  ]) assert.equal((await callFail('file/reveal', 载荷)).code, 码)
  const 链接根 = tempDir('dgp-reveal-link-')
  symlinkSync(FIXTURE, path.join(链接根, 'outside'), 'junction')
  assert.equal((await callFail('file/reveal', { rootPath: 链接根, path: 'outside/src/app.js' })).code, 'outside-root')
  assert.equal(桌面调用.length, 次数, '无效路径不能调用桌面')
  桌面可用 = false
  assert.equal((await callFail('file/reveal', { rootPath: FIXTURE, path: 'src/app.js' })).code, 'desktop-unavailable')
  桌面可用 = true
  桌面失败 = true
  assert.match((await callFail('file/reveal', { rootPath: FIXTURE, path: 'src/app.js' })).message, /资源管理器启动失败/)
  桌面失败 = false
})

test('会话级深度审阅：建到当前会话所属的工作区，不建成未分组的裸会话', async () => {
  const { findWorkspaceForSession, startSessionReview } = await import('../host/session-review.js')

  // 假 workspaceController：baseline 帧里带两个工作区，其中一个包含当前会话
  let returned = false
  const frames = [
    {
      type: 'baseline',
      value: {
        items: [
          { workspaceId: 'ws-other', path: 'C:/other', title: 'other', sessionIds: ['session-x'] },
          { workspaceId: 'ws-current', path: 'H:/demo-app', title: 'demo', sessionIds: ['session-1', 'session-2'] }
        ]
      }
    }
  ]
  const workspaceController = {
    follow() {
      return {
        async *[Symbol.asyncIterator]() {
          for (const frame of frames) yield frame
        },
        async return() {
          returned = true
        }
      }
    }
  }

  const workspace = await findWorkspaceForSession(workspaceController, 'session-1', new AbortController().signal)
  assert.equal(workspace?.workspaceId, 'ws-current', '应找到包含当前会话的工作区')
  assert.equal(workspace?.path, 'H:/demo-app')
  assert.equal(returned, true, '拿到 baseline 后必须释放 follow 流')

  // 找不到会话时返回 null
  assert.equal(await findWorkspaceForSession(workspaceController, 'session-none', new AbortController().signal), null)

  // 有 workspaceId 时 create 用 workspaceId，不再传 cwd
  const calls = []
  const started = await startSessionReview({
    sessionController: {
      async create(params, signal) { calls.push({ kind: 'create', params, signal }); return { sessionId: 'session-new' } },
      async prompt(params, signal) { calls.push({ kind: 'prompt', params, signal }) }
    },
    localRoot: 'H:/demo-app',
    workspaceId: 'ws-current',
    branch: 'feat',
    fullName: 'alice/demo-app',
    pull: { title: 'T', headBranch: 'feat', baseBranch: 'master' },
    files: [],
    signal: new AbortController().signal
  })
  assert.equal(started.sessionId, 'session-new')
  assert.equal(calls[0].params.workspaceId, 'ws-current', '应加入工作区')
  assert.equal(calls[0].params.cwd, undefined, '有工作区时不要再传 cwd')
  assert.ok(calls[1].params.content[0].text.includes('H:/demo-app'), '提示词要带代码目录')
})

test('会话级深度审阅：create/prompt 都必须带 AbortSignal（否则 DSH 内部 throwIfAborted 炸）', async () => {
  const { startSessionReview } = await import('../host/session-review.js')
  const calls = []
  const controller = {
    async create(params, signal) {
      calls.push({ kind: 'create', params, signal })
      return { sessionId: 'session-1', agentPreset: 'review' }
    },
    async prompt(params, signal) {
      calls.push({ kind: 'prompt', params, signal })
    }
  }
  const signal = new AbortController().signal
  const started = await startSessionReview({
    sessionController: controller,
    localRoot: '/repo',
    branch: 'feat',
    fullName: 'alice/app',
    pull: { title: 'T', author: 'alice', headBranch: 'feat', baseBranch: 'main', body: 'B' },
    files: [{ filename: 'src/a.js', additions: 1, deletions: 0 }],
    filesTruncated: false,
    signal
  })
  assert.equal(started.sessionId, 'session-1')
  assert.equal(calls.length, 2, '应调用 create 与 prompt')
  for (const call of calls) {
    assert.ok(call.signal instanceof AbortSignal, call.kind + ' 必须收到 AbortSignal')
    assert.equal(call.signal, signal, call.kind + ' 应使用调用方的 signal')
  }
  const promptText = calls[1].params.content[0].text
  assert.ok(promptText.includes('alice/app'), '提示词要带仓库名')
  assert.ok(promptText.includes('src/a.js'), '提示词要带改动文件')
  assert.equal(calls[0].params.cwd, '/repo', '会话 cwd 应是准备好的目录')

  // 没传 signal：这是契约违背（DSH 内部要 throwIfAborted），直接报错而不是伪造一个永不 abort 的 signal
  await assert.rejects(
    () => startSessionReview({
      sessionController: {
        async create() { return { sessionId: 'session-2' } },
        async prompt() {}
      },
      localRoot: '/repo',
      fullName: 'alice/app',
      pull: { title: 'T' },
      files: []
    }),
    (error) => error.code === 'bad-request' && /AbortSignal/.test(error.message)
  )
})

test('pr/prepare 路由：origin 是 GitHub 时要走到分支检查（助手必须真的被导入）', async () => {
  const repo = makeRepo(path.join(tempDir('dgp-pr-route-'), 'repo'))
  execFileSync('git', ['remote', 'add', 'origin', 'https://github.com/alice/app.git'], { cwd: repo, stdio: 'pipe' })
  const result = await callRoute('pr/prepare', { rootPath: repo })
  assert.equal(result.ok, false, '没有账号时应当失败')
  assert.equal(typeof result.error?.code, 'string', '要有明确错误码：' + JSON.stringify(result))
  assert.notEqual(result.error.code, 'internal', '不能是内部异常：' + result.error.message)
  assert.ok(!String(result.error.message).includes('is not defined'),
    '不能是「变量未定义」这类实现错误：' + result.error.message)
})

test('评论转会话的提示词：带评论原文、先判断、不自动提交/推送', async () => {
  const { buildCommentSessionPrompt } = await import('../host/session-review.js')
  const prompt = buildCommentSessionPrompt({
    fullName: 'alice/app',
    localRoot: 'H:/code/app',
    branch: 'feat/x',
    pull: { number: 7, title: 'T', headBranch: 'feat/x', baseBranch: 'dev' },
    comment: { author: 'bob', createdAt: '2026-11-01T10:00:00Z', body: '这里没有判空，会 NPE，改一下' }
  })
  assert.ok(prompt.includes('alice/app'))
  assert.ok(prompt.includes('#7'))
  assert.ok(prompt.includes('这里没有判空，会 NPE，改一下'), '必须带评论原文')
  assert.ok(prompt.includes('先判断这条意见是否成立'), '必须先判断')
  assert.ok(prompt.includes('不要 commit、不要 push'), '必须明确不提交不推送')
  assert.ok(prompt.includes('需要向评论人确认'), '说不清时要停下来问')
})

test('创建 PR 的本地信息：远端地址识别、远端分支、是否已同步、base..HEAD 提交', async () => {
  const { remoteInfoFor, listRemoteBranches, remoteSyncState, branchCommits } = await import('../host/git.js')
  const platform = path.join(tempDir('dgp-pr-platform-'), 'repo.git')
  execFileSync('git', ['init', '--bare', '-q', platform], { stdio: 'pipe' })
  const work = makeRepo(path.join(tempDir('dgp-pr-work-'), 'repo'))
  const g = (...args) => execFileSync('git', args, { cwd: work, stdio: 'pipe' })
  g('remote', 'add', 'origin', platform)
  g('push', '-q', 'origin', 'HEAD:refs/heads/master')
  g('push', '-q', 'origin', 'HEAD:refs/heads/dev')
  g('switch', '-q', '-c', 'feat/x')
  writeFileSync(path.join(work, 'b.js'), 'export const b = 2\n')
  g('add', '-A')
  g('commit', '-qm', 'feat: add b')
  g('push', '-q', 'origin', 'feat/x:refs/heads/feat/x')

  // origin 是本地路径：不是 GitHub/Gitee，识别为 null
  assert.equal(await remoteInfoFor(work), null)
  // 改成 github 地址后能识别出 owner/repo（不需要网络）
  g('remote', 'set-url', 'origin', 'git@github.com:alice/app.git')
  const info = await remoteInfoFor(work)
  assert.deepEqual(info, { provider: 'github', fullName: 'alice/app', url: 'git@github.com:alice/app.git' })

  // 远端分支列表来自本地 refs/remotes（先把本地路径的跟踪分支抓下来）
  g('remote', 'set-url', 'origin', platform)
  await execFileSync('git', ['fetch', '-q', 'origin'], { cwd: work, stdio: 'pipe' })
  const branches = await listRemoteBranches(work)
  assert.ok(branches.includes('dev'), '应列出远端 dev：' + branches.join(','))
  assert.ok(branches.includes('master'))

  const sync = await remoteSyncState(work, 'feat/x')
  assert.equal(sync.state, 'synced', '刚推过：本地与远端一致')
  assert.equal(sync.ahead, 0)
  assert.equal(sync.behind, 0)

  const commits = await branchCommits(work, 'origin/master')
  assert.equal(commits.length, 1, 'base..HEAD 应有 1 个提交')
  assert.equal(commits[0].subject, 'feat: add b')
})

test('生成 PR 文案：严格 JSON，非法输出直接报错，且错误里指向「末尾」而不是开头', async () => {
  const { parsePullText } = await import('../host/pr-text.js')
  const valid = JSON.stringify({ title: 'feat: X', body: '## 变更摘要\n- a' })
  assert.deepEqual(parsePullText(valid), { title: 'feat: X', body: '## 变更摘要\n- a' })
  for (const bad of ['', '不是 JSON', '{"body":"x"}', '{"title":"x"}', '{"title":"","body":""}', '["x"]']) {
    await assert.rejects(() => Promise.resolve().then(() => parsePullText(bad)),
      (error) => error.code === 'bad-model-output', '应拒绝：' + bad)
  }
  // 被截断的 JSON：开头完全合法，问题一定在末尾 —— 报错必须指到那里
  const truncated = '{"title":"feat: X","body":"## 变更摘要\\n\\n' + '很长的一段正文，'.repeat(30)
  const error = await Promise.resolve()
    .then(() => parsePullText(truncated))
    .then(() => null, (caught) => caught)
  assert.equal(error.code, 'bad-model-output')
  assert.match(error.message, /共 \d+ 字符/, '要说清输出有多长：' + error.message)
  assert.match(error.message, /末尾/, '要打印末尾（断点在哪），不是打印开头：' + error.message)
})

test('生成 PR 文案：上限 4096 且压低推理档位（长正文不会被 1024 砍断）', async () => {
  const prText = await import('../host/pr-text.js')
  const { service, seen } = fakeLlm({
    modelInfo: { reasoning: { efforts: [{ id: 'low', name: 'Low' }, { id: 'high', name: 'High' }] } },
    chunks: [
      { type: 'text-delta', text: '{"title":"feat: X","body":"## 变更摘要\\n- a"}' },
      { type: 'finish', reason: { kind: 'stop' } }
    ]
  })
  const result = await prText.generatePullText({
    llm: service,
    pair: { provider: 'p1', model: 'm1' },
    input: { base: 'dev', head: 'feat/x', commits: [{ subject: 'a' }], diffText: '+x', stat: ' 1 file' }
  })
  assert.equal(result.title, 'feat: X')
  assert.ok(seen.calls[0].maxTokens >= 4096, 'PR 正文要比提交说明留更多预算，实际：' + seen.calls[0].maxTokens)
  assert.equal(seen.options.reasoningEffort, 'low', '推理档位取最低一档，把预算留给正文')
})

test('生成 PR 文案：被 max-tokens 截断时报 model-truncated，而不是「不是合法 JSON」', async () => {
  const prText = await import('../host/pr-text.js')
  const { service } = fakeLlm({
    chunks: [
      {
        type: 'text-delta',
        text: '{"title":"feat: 重构","body":"## 变更摘要\\n\\n- **AI 运维模块**：把'
          + '原先以「服务器检查」为中心的运维模块改造成终端会话架构，后端新增终端会话、会话存储'
          + '、命令片段（snippets）、凭据管理等能力，SSH 连接层与 AI 对话（chat）随之改为'
          + '基于会话的执行路径，前端运维页也重做了入口与状态展示，并补充了 Vue 技能文档'
      },
      { type: 'finish', reason: { kind: 'max-tokens' } }
    ]
  })
  const error = await prText.generatePullText({
    llm: service,
    pair: { provider: 'p1', model: 'm1' },
    input: { base: 'dev', head: 'feat/x', commits: [], diffText: '', stat: '' }
  }).then(() => null, (caught) => caught)
  assert.equal(error.code, 'model-truncated', '真实原因是预算不够，不是模型输出格式不对')
  assert.match(error.message, /4096/, '要说清是哪个上限：' + error.message)
  assert.match(error.message, /截断/)
  assert.match(error.message, /末尾/, '要带上断点片段，方便判定是正文太长还是提示词问题：' + error.message)
})

test('深度审阅的准备：已在 PR 提交上时只切分支，不再 fetch', async () => {
  const { prepareReviewBranch, headShaOf, reviewBranchName } = await import('../host/git.js')
  const dir = makeRepo(path.join(tempDir('dgp-already-'), 'repo'))
  const sha = await headShaOf(dir)
  assert.equal(sha.length, 40, 'headShaOf 应返回完整提交号')

  // 人为切到一个临时分支，验证 alreadyAtHead 只做 switch
  const run = (...args) => execFileSync('git', args, { cwd: dir, stdio: 'pipe' })
  run('branch', 'other')
  run('switch', '-q', 'other')

  const prepared = await prepareReviewBranch(dir, {
    sameRepo: true,
    alreadyAtHead: true,
    headBranch: 'other',
    number: 3
  })
  assert.equal(prepared.branch, 'other', '应切到 PR 的分支')
  assert.equal(prepared.fetched, false, '已在该提交上，不应触发 fetch')
  assert.equal(reviewBranchName(3), 'dsh-review/pr-3')
})

test('深度审阅的准备：同仓库 PR 直接用本机 origin 切分支（不需要插件令牌）', async () => {
  const { prepareReviewBranch } = await import('../host/git.js')
  const { execFileSync } = await import('node:child_process')

  const platform = path.join(tempDir('dgp-same-platform-'), 'alice', 'app.git')
  execFileSync('git', ['init', '--bare', '-q', platform], { stdio: 'pipe' })
  const work = path.join(tempDir('dgp-same-work-'), 'work')
  execFileSync('git', ['init', '-q', work], { stdio: 'pipe' })
  const g = (...args) => execFileSync('git', args, { cwd: work, stdio: 'pipe' })
  g('config', 'user.email', 'a@b.c')
  g('config', 'user.name', 'a')
  writeFileSync(path.join(work, 'a.js'), 'export const a = 1\n')
  g('add', '-A')
  g('commit', '-qm', 'one')
  g('push', '-q', platform, 'HEAD:refs/heads/main')
  // PR 的分支：推到 origin 的普通分支上
  g('branch', 'feat/pr-branch')
  g('push', '-q', platform, 'feat/pr-branch:refs/heads/feat/pr-branch')

  const local = path.join(tempDir('dgp-same-local-'), 'clone')
  execFileSync('git', ['clone', '-q', platform, local], { stdio: 'pipe' })

  const prepared = await prepareReviewBranch(local, {
    sameRepo: true, headBranch: 'feat/pr-branch', number: 9
  })
  assert.equal(prepared.branch, 'feat/pr-branch', '应切到 PR 的分支')
  assert.ok(existsSync(path.join(local, 'a.js')))
})

test('深度审阅的准备：找本地仓库 → 切分支；没有则克隆到指定目录', async () => {
  const { prepareReviewBranch, cloneForReview, findLocalRepoFor, reviewBranchName } = await import('../host/git.js')
  const { execFileSync } = await import('node:child_process')

  // 「平台」裸仓库：带 refs/pull/1/head
  const platform = path.join(tempDir('dgp-dr-platform-'), 'alice', 'app.git')
  execFileSync('git', ['init', '--bare', '-q', platform], { stdio: 'pipe' })
  const work = path.join(tempDir('dgp-dr-work-'), 'work')
  execFileSync('git', ['init', '-q', work], { stdio: 'pipe' })
  writeFileSync(path.join(work, 'a.js'), 'export const a = 1\n')
  const g = (...args) => execFileSync('git', args, { cwd: work, stdio: 'pipe' })
  g('config', 'user.email', 'a@b.c')
  g('config', 'user.name', 'a')
  g('add', '-A')
  g('commit', '-qm', 'one')
  g('push', '-q', platform, 'HEAD:refs/pull/1/head')
  g('push', '-q', platform, 'HEAD:refs/heads/pr-branch')

  // 本地克隆：origin 指向「平台」→ findLocalRepoFor 应命中
  const local = path.join(tempDir('dgp-dr-local-'), 'clone')
  execFileSync('git', ['clone', '-q', platform, local], { stdio: 'pipe' })
  const found = await findLocalRepoFor([local], 'alice/app')
  assert.ok(found !== null, '应找到对应本地仓库')
  assert.ok(eqPath(found.rootPath, realpathSync.native(local)), '命中的应是这个克隆')

  const notFound = await findLocalRepoFor([local], 'other/repo')
  assert.equal(notFound, null, '不匹配时返回 null')

  // 切到 PR 分支：独立分支名，fetch + switch
  await prepareReviewBranch(local, {
    url: platform, remoteRef: 'refs/pull/1/head', number: 1, user: 'x', token: ''
  })
  const branch = execFileSync('git', ['rev-parse', '--abbrev-ref', 'HEAD'], { cwd: local, stdio: 'pipe' }).toString('utf8').trim()
  assert.equal(branch, reviewBranchName(1), '应切到审阅分支')
  assert.ok(existsSync(path.join(local, 'a.js')), '工作区应有文件')

  // 克隆到指定目录：目标非空要拒绝
  const target = path.join(tempDir('dgp-dr-target-'), 'target')
  mkdirSync(target, { recursive: true })
  writeFileSync(path.join(target, 'occupied.txt'), 'x')
  await assert.rejects(
    () => cloneForReview(target, { url: platform, remoteRef: 'refs/pull/1/head', number: 1, branch: 'main', user: 'x', token: '' }),
    (error) => error.code === 'target-exists'
  )

  // 空目录 → 克隆并切到 PR 分支
  const empty = path.join(tempDir('dgp-dr-empty-'), 'target')
  const cloned = await cloneForReview(empty, {
    url: platform, remoteRef: 'refs/pull/1/head', number: 1, branch: 'pr-branch', user: 'x', token: ''
  })
  assert.equal(cloned.branch, 'pr-branch', '应切到 PR 分支')
  assert.ok(existsSync(path.join(empty, 'a.js')))
})

test('拉取当前分支：只允许快进；分叉、没有上游、工作区冲突都明确拒绝', async () => {
  const { pullBranch, readHead } = await import('../host/git.js')
  const platform = path.join(tempDir('dgp-pull-platform-'), 'repo.git')
  execFileSync('git', ['init', '--bare', '-q', platform], { stdio: 'pipe' })
  // 裸仓库的 HEAD 默认指向 master；我们先推 main，所以要把 HEAD 指到 main，clone 才有主线
  execFileSync('git', ['--git-dir', platform, 'symbolic-ref', 'HEAD', 'refs/heads/main'], { stdio: 'pipe' })

  const work = makeRepo(path.join(tempDir('dgp-pull-work-'), 'repo'))
  const g = (...args) => execFileSync('git', args, { cwd: work, stdio: 'pipe' })
  g('remote', 'add', 'origin', platform)
  g('push', '-q', 'origin', 'HEAD:refs/heads/main')
  g('fetch', '-q', 'origin')
  g('branch', '--set-upstream-to=origin/main')

  const other = path.join(tempDir('dgp-pull-other-'), 'other')
  execFileSync('git', ['clone', '-q', platform, other], { stdio: 'pipe' })
  const o = (...args) => execFileSync('git', args, { cwd: other, stdio: 'pipe' })
  o('checkout', '-q', '-B', 'main', 'origin/main')
  o('config', 'user.email', 'o@b.c')
  o('config', 'user.name', 'o')
  writeFileSync(path.join(other, 'new.txt'), 'from upstream\n')
  o('add', '-A')
  o('commit', '-qm', 'upstream commit')
  o('push', '-q', 'origin', 'HEAD:refs/heads/main')

  const before = await readHead(work)
  const pulled = await pullBranch(work)
  assert.notEqual(pulled.head, before.head, '应真的前进到远端最新提交')
  assert.equal(pulled.branch, before.branch)
  assert.ok(existsSync(path.join(work, 'new.txt')), '拉取后工作区必须拿到远端文件')
  assert.equal((await readHead(work)).behind, 0, '拉取后不应再落后')

  // 分叉：本地有远端没有的提交 → 拒绝快进
  writeFileSync(path.join(work, 'local.txt'), 'local only\n')
  g('add', '-A')
  g('commit', '-qm', 'local commit')
  writeFileSync(path.join(other, 'another.txt'), 'upstream again\n')
  o('add', '-A')
  o('commit', '-qm', 'upstream again')
  o('push', '-q', 'origin', 'HEAD:refs/heads/main')
  await assert.rejects(
    () => pullBranch(work),
    (error) => error.code === 'not-fast-forward' && error.message.includes('分叉')
  )

  // 没有上游：直接说清楚，不猜
  const lonely = makeRepo(path.join(tempDir('dgp-pull-lonely-'), 'repo'))
  await assert.rejects(
    () => pullBranch(lonely),
    (error) => error.code === 'no-upstream'
  )
})

test('拉取自其他分支：本地与远端来源合并到当前分支，冲突保留现场并拒绝脏工作区', async () => {
  const { 拉取自分支, readHead } = await import('../host/git.js')
  const platform = path.join(tempDir('dgp-pullfrom-platform-'), 'repo.git')
  execFileSync('git', ['init', '--bare', '-q', platform], { stdio: 'pipe' })
  execFileSync('git', ['--git-dir', platform, 'symbolic-ref', 'HEAD', 'refs/heads/main'], { stdio: 'pipe' })

  const work = makeRepo(path.join(tempDir('dgp-pullfrom-work-'), 'repo'))
  const g = (...args) => execFileSync('git', args, { cwd: work, stdio: 'pipe' })
  g('remote', 'add', 'origin', platform)
  g('push', '-q', '-u', 'origin', 'main')

  g('checkout', '-q', '-b', 'feature')
  writeFileSync(path.join(work, 'feature.txt'), 'from feature\n')
  g('add', '-A')
  g('commit', '-qm', 'feature commit')
  g('checkout', '-q', 'main')
  writeFileSync(path.join(work, 'main.txt'), 'from main\n')
  g('add', '-A')
  g('commit', '-qm', 'main commit')

  const before = await readHead(work)
  const merged = await 拉取自分支(work, { source: 'feature', remote: null })
  assert.equal(merged.branch, 'main')
  assert.equal(merged.source, 'feature')
  assert.equal(merged.updated, true)
  assert.notEqual(merged.head, before.head, '非快进合并应产生新的合并提交')
  assert.ok(existsSync(path.join(work, 'feature.txt')), '当前分支应拿到来源分支的文件')
  assert.equal(merged.branch, before.branch)

  // 工作区不干净：不自动 stash，也不开始合并
  writeFileSync(path.join(work, 'main.txt'), 'dirty\n')
  await assert.rejects(
    () => 拉取自分支(work, { source: 'feature', remote: null }),
    (error) => error.code === 'working-tree-dirty'
  )
  g('restore', '--', 'main.txt')

  // 来源就是当前分支：直接拒绝
  await assert.rejects(
    () => 拉取自分支(work, { source: 'main', remote: null }),
    (error) => error.code === 'bad-request'
  )

  // 远端来源：本地还没有 origin/remote-only 的跟踪引用，拉取时必须先 fetch
  g('push', '-q', 'origin', 'feature')
  const other = path.join(tempDir('dgp-pullfrom-other-'), 'other')
  execFileSync('git', ['clone', '-q', platform, other], { stdio: 'pipe' })
  const o = (...args) => execFileSync('git', args, { cwd: other, stdio: 'pipe' })
  o('config', 'user.email', 'o@b.c')
  o('config', 'user.name', 'o')
  o('checkout', '-q', '-b', 'remote-only')
  writeFileSync(path.join(other, 'remote.txt'), 'from remote\n')
  o('add', '-A')
  o('commit', '-qm', 'remote commit')
  o('push', '-q', 'origin', 'remote-only')

  const remoteMerged = await 拉取自分支(work, { source: 'remote-only', remote: 'origin' })
  assert.equal(remoteMerged.source, 'origin/remote-only')
  assert.ok(existsSync(path.join(work, 'remote.txt')), '远端来源应先 fetch 再合并')

  const rpcUpToDate = await callOk('branch/pull-from', { rootPath: work, source: 'feature', remote: null })
  assert.equal(rpcUpToDate.updated, false, '已经包含的来源分支不应产生新提交')
  const missingRemote = await callFail('branch/pull-from', { rootPath: work, source: 'feature' })
  assert.equal(missingRemote.code, 'bad-request', 'remote 必须显式给出 null 或远端名')

  await assert.rejects(
    () => 拉取自分支(work, { source: 'does-not-exist', remote: null }),
    (error) => error.code === 'source-not-found'
  )

  // 冲突：合并停下，索引保留未合并条目；不能在上一个操作未完成时再次拉取
  const conflicted = makeRepo(path.join(tempDir('dgp-pullfrom-conflict-'), 'repo'))
  const c = (...args) => execFileSync('git', args, { cwd: conflicted, stdio: 'pipe' })
  c('checkout', '-q', '-b', 'conflict')
  writeFileSync(path.join(conflicted, 'hello.txt'), 'from conflict\n')
  c('add', '-A')
  c('commit', '-qm', 'conflict side')
  c('checkout', '-q', 'main')
  writeFileSync(path.join(conflicted, 'hello.txt'), 'from main side\n')
  c('add', '-A')
  c('commit', '-qm', 'main side')
  await assert.rejects(
    () => 拉取自分支(conflicted, { source: 'conflict', remote: null }),
    (error) => error.code === 'merge-conflict'
  )
  assert.ok(existsSync(path.join(conflicted, '.git', 'MERGE_HEAD')), '冲突必须保留 merge 现场')
  await assert.rejects(
    () => 拉取自分支(conflicted, { source: 'conflict', remote: null }),
    (error) => error.code === 'operation-in-progress'
  )
})

test('插件版本与更新检查：本地版本取 package.json，最新版本严格比较，失败明确报错', async () => {
  const { pluginInfo, compareVersions, checkPluginUpdate } = await import('../host/plugin-meta.js')
  const pkgText = readFileSync(new URL('../package.json', import.meta.url), 'utf8')
  const pkg = JSON.parse(pkgText)

  const info = pluginInfo()
  assert.equal(info.version, pkg.version, '版本必须来自 package.json')
  assert.equal(info.fullName, 'lcx19970714/dsh-git-panel', '仓库全名从 repository 解析')

  assert.equal(compareVersions('0.36.0', '0.35.1'), 1)
  assert.equal(compareVersions('0.35.1', '0.36.0'), -1)
  assert.equal(compareVersions('0.35.1', '0.35.1'), 0)
  assert.equal(compareVersions('0.35.10', '0.35.9'), 1, '数字段按数值比较，不是字符串')
  assert.equal(compareVersions('1.0.0', '0.99.0'), 1)

  const okFetch = async () => ({
    ok: true,
    status: 200,
    async json() {
      return { tag_name: 'v999.0.0', html_url: 'https://example.com/release', published_at: '2026-11-01T00:00:00Z' }
    }
  })
  const newer = await checkPluginUpdate({ fetchImpl: okFetch })
  assert.equal(newer.currentVersion, pkg.version)
  assert.equal(newer.latestVersion, '999.0.0', 'tag 前缀 v 要去掉')
  assert.equal(newer.newer, true)
  assert.equal(newer.url, 'https://example.com/release')

  const sameFetch = async () => ({
    ok: true,
    status: 200,
    async json() {
      return { tag_name: 'v' + pkg.version, html_url: 'x', published_at: '2026-11-01T00:00:00Z' }
    }
  })
  assert.equal((await checkPluginUpdate({ fetchImpl: sameFetch })).newer, false, '同版本不算新版本')

  // 失败必须抛错，不能当成「已是最新」
  await assert.rejects(
    () => checkPluginUpdate({ fetchImpl: async () => ({ ok: false, status: 403, async json() { return {} } }) }),
    (error) => error.code === 'update-check-failed' && error.message.includes('403')
  )
  await assert.rejects(
    () => checkPluginUpdate({ fetchImpl: async () => { throw new Error('network down') } }),
    (error) => error.code === 'update-check-failed' && error.message.includes('network down')
  )
  await assert.rejects(
    () => checkPluginUpdate({ fetchImpl: async () => ({ ok: true, status: 200, async json() { return { tag_name: '' } } }) }),
    (error) => error.code === 'update-check-failed'
  )

  // 路由：plugin/info 必须返回真实安装版本
  const routeInfo = await callRoute('plugin/info', {})
  assert.equal(routeInfo.ok, true)
  assert.equal(routeInfo.value.version, pkg.version)
})

test('index.js 用到的 host/git.js 助手必须都已导入（防 readHead is not defined 复发）', async () => {
  const fs = await import('node:fs')
  const indexText = fs.readFileSync(new URL('../index.js', import.meta.url), 'utf8')
  const match = indexText.match(/import \{([\s\S]*?)\} from '\.\/host\/git\.js'/)
  assert.ok(match !== null, '找不到 git.js 导入块')
  const imported = new Set(match[1].split(',').map((item) => item.trim()).filter(Boolean))
  const gitText = fs.readFileSync(new URL('../host/git.js', import.meta.url), 'utf8')
  const exports = [...gitText.matchAll(/export (?:async )?function (\w+)/g)].map((item) => item[1])
  const body = indexText.slice(indexText.indexOf(match[0]) + match[0].length)
  const missingImports = exports.filter((name) => new RegExp('\\b' + name + '\\s*\\(').test(body) && !imported.has(name))
  assert.deepEqual(missingImports, [], '这些助手被使用了但没导入：' + missingImports.join(', '))
})

test('文档与端点清单必须一致：数量一致，且每个端点都在文档端点表里', async () => {
  const doc = readFileSync(new URL('../docs/ARCHITECTURE.md', import.meta.url), 'utf8')
  const claimed = /通过 (\d+) 个 RPC 端点通信/.exec(doc)
  assert.ok(claimed !== null, '文档里找不到端点数量声明')
  assert.equal(Number(claimed[1]), plugin.ENDPOINTS.length, '文档写的端点数量与实际不一致')
  const absent = plugin.ENDPOINTS.filter((endpoint) => !doc.includes('`' + endpoint + '`'))
  assert.deepEqual(absent, [], '这些端点没有写进文档端点表：' + absent.join(', '))
})

test('apply() 为每个 endpoint 注册一条 /api/dsh-git/* 的精确 Fetch 路由', async () => {
  assert.equal(plugin.name, 'dsh-git-panel')
  for (const endpoint of ['project/resolve', 'roots/add', 'roots/remove', 'status', 'diff', 'preview/read', 'file/read', 'tree/list']) {
    assert.ok(plugin.ENDPOINTS.includes(endpoint), 'ENDPOINTS 缺少 ' + endpoint)
    const path = plugin.routePathOf(endpoint)
    assert.equal(path, '/api/dsh-git/' + endpoint, '路由路径')
    const route = routes.get(path)
    assert.ok(route !== undefined, '没有注册路由 ' + path)
    assert.deepEqual(route.methods, ['POST'], '路由只接受 POST')
    assert.equal(route.requestBody, 'buffered')
    assert.equal(typeof route.fetch, 'function')
  }
  const postRoutes = [...routes.values()].filter((route) => route.methods.includes('POST'))
  assert.equal(postRoutes.length, plugin.ENDPOINTS.length, 'RPC 路由数量')
})

const PREVIEW_PNG = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+a/aYAAAAASUVORK5CYII=', 'base64')
const PREVIEW_PDF = Buffer.from('%PDF-1.7\n1 0 obj\n<< /Type /Catalog >>\nendobj\n%%EOF\n')

const previewRecord = (kind, mime, bytes) => ({ kind, mime, size: bytes.length, base64: bytes.toString('base64') })
const imagePreview = previewRecord('image', 'image/png', PREVIEW_PNG)
const pdfPreview = previewRecord('pdf', 'application/pdf', PREVIEW_PDF)

function previewFixture() {
  const rootPath = tempDir('dgp-preview-')
  const git = (...args) => execFileSync('git', args, { cwd: rootPath, stdio: 'pipe' })
  git('init', '-q', '-b', 'main')
  git('config', 'user.email', 'test@example.com')
  git('config', 'user.name', 'Test User')
  git('config', 'core.autocrlf', 'false')
  const put = (name, bytes) => writeFileSync(path.join(rootPath, name), bytes)
  const get = (scope, name, oldPath) => callOk('preview/read', { rootPath, scope, path: name, oldPath })
  return { rootPath, git, put, get }
}

test('preview/read resolves unborn HEAD, staged, unstaged, working, untracked and deleted sides', async () => {
  const { rootPath, git, put, get } = previewFixture()
  put('image.dat', PREVIEW_PNG)
  assert.deepEqual(await get('untracked', 'image.dat'), { before: null, after: imagePreview })
  git('add', 'image.dat')
  assert.deepEqual(await get('staged', 'image.dat'), { before: null, after: imagePreview })
  git('commit', '-q', '-m', 'initial')

  put('.gitattributes', 'image.dat filter=preview-test diff=preview-test\n')
  git('config', 'filter.preview-test.clean', 'cat')
  git('config', 'filter.preview-test.smudge', 'exit 1')
  git('config', 'filter.preview-test.required', 'true')
  git('config', 'diff.preview-test.textconv', 'exit 1')
  put('image.dat', PREVIEW_PDF)
  git('add', 'image.dat')
  const working = Buffer.from('<html>')
  put('image.dat', working)
  const unsupported = { kind: 'unsupported', size: working.length }
  assert.deepEqual(await get('staged', 'image.dat'), { before: imagePreview, after: pdfPreview })
  assert.deepEqual(await get('unstaged', 'image.dat'), { before: pdfPreview, after: unsupported })
  assert.deepEqual(await get('working', path.join(rootPath, 'image.dat')), { before: null, after: unsupported })
  rmSync(path.join(rootPath, 'image.dat'))
  assert.deepEqual(await get('unstaged', 'image.dat'), { before: pdfPreview, after: null })
  git('add', '-u', '--', 'image.dat')
  assert.deepEqual(await get('staged', 'image.dat'), { before: imagePreview, after: null })
})

test('preview/read accepts only explicitly supported binary MIME signatures', async () => {
  const { put, get } = previewFixture()
  const gif = Buffer.from('474946383961010001000000003b', 'hex')
  const jpeg = Buffer.from('ffd8ffe00002ffd9', 'hex')
  const webp = Buffer.alloc(22)
  webp.write('RIFF'); webp.writeUInt32LE(14, 4); webp.write('WEBPVP8L', 8); webp.writeUInt32LE(2, 16)
  const bmp = Buffer.alloc(58)
  bmp.write('BM'); bmp.writeUInt32LE(58, 2); bmp.writeUInt32LE(54, 10); bmp.writeUInt32LE(40, 14)
  const ico = Buffer.alloc(24)
  ico.writeUInt32LE(0x00010000); ico.writeUInt16LE(1, 4); ico.writeUInt32LE(2, 14); ico.writeUInt32LE(22, 18)
  const avif = Buffer.alloc(20)
  avif.writeUInt32BE(20); avif.write('ftypavif', 4)
  for (const [mime, bytes] of [['image/gif', gif], ['image/jpeg', jpeg], ['image/webp', webp],
    ['image/bmp', bmp], ['image/x-icon', ico], ['image/avif', avif]]) {
    put('no-extension', bytes)
    assert.equal((await get('working', 'no-extension')).after.mime, mime)
  }
  put('document.pdf', Buffer.from('<!DOCTYPE html><script>alert(1)</script>'))
  assert.equal((await get('working', 'document.pdf')).after.kind, 'unsupported')
})

test('preview/read sends rename oldPath only to the requested before side and uses literal Git paths', async () => {
  const { git, put, get } = previewFixture()
  put('[first].png', PREVIEW_PNG)
  put('f.png', PREVIEW_PDF)
  git('--literal-pathspecs', 'add', '--', '[first].png', 'f.png')
  git('commit', '-q', '-m', 'initial')
  git('mv', '[first].png', 'renamed.png')
  assert.deepEqual(await get('staged', 'renamed.png', '[first].png'), { before: imagePreview, after: imagePreview })
  put('renamed.png', PREVIEW_PDF)
  assert.deepEqual(await get('unstaged', 'renamed.png'), { before: imagePreview, after: pdfPreview })
  put('again.png', PREVIEW_PDF)
  assert.deepEqual(await get('unstaged', 'again.png', 'renamed.png'), { before: imagePreview, after: pdfPreview })
})

test('preview/read rejects unsafe paths and bounds both worktree and Git blob bytes', async () => {
  const { rootPath, git, put, get } = previewFixture()
  put('fake.png', Buffer.from('<svg onload="bad()"/>'))
  assert.equal((await get('working', 'fake.png')).after.kind, 'unsupported')
  put('partial.png', PREVIEW_PNG.subarray(0, 24))
  assert.equal((await get('working', 'partial.png')).after.kind, 'unsupported')
  const big = { kind: 'oversized', size: 4 * 1024 * 1024 + 1 }
  put('big.png', Buffer.alloc(big.size))
  git('add', '--', 'big.png')
  assert.deepEqual(await get('staged', 'big.png'), { before: null, after: big })
  assert.deepEqual(await get('working', 'big.png'), { before: null, after: big })

  const outside = tempDir('dgp-preview-outside-')
  writeFileSync(path.join(outside, 'secret.png'), PREVIEW_PNG)
  symlinkSync(outside, path.join(rootPath, 'linked'), process.platform === 'win32' ? 'junction' : 'dir')
  assert.deepEqual(await get('working', 'linked/secret.png'), { before: null, after: { kind: 'error' } })
  assert.deepEqual(await get('working', 'linked/missing.png'), { before: null, after: { kind: 'error' } })
  if (process.platform === 'linux') {
    execFileSync('mkfifo', [path.join(rootPath, 'pipe.png')])
    assert.deepEqual(await get('working', 'pipe.png'), { before: null, after: { kind: 'error' } })
  }
  const payload = { rootPath, path: 'fake.png', scope: 'staged' }
  for (const unsafePath of ['../secret.png', 'dir/../fake.png', '.GiT/HEAD', path.join(outside, 'secret.png')]) {
    assert.equal((await callFail('preview/read', { ...payload, path: unsafePath })).code, 'forbidden-path')
    assert.equal((await callFail('preview/read', { ...payload, oldPath: unsafePath })).code, 'forbidden-path')
  }
  assert.equal((await callFail('preview/read', { ...payload, scope: 'working', oldPath: 'old.png' })).code, 'bad-request')
  assert.equal((await callFail('preview/read', { ...payload, scope: 'unknown' })).code, 'bad-request')
  const result = await callRoute('preview/read', payload, AbortSignal.abort())
  assert.equal(result.error.code, 'aborted')
})

test('PDF.js routes serve package-owned scripts and resources through exact GET paths', async () => {
  const expected = {
    'pdf.mjs': 'text/javascript; charset=utf-8',
    'pdf.worker.mjs': 'text/javascript; charset=utf-8',
    'standard_fonts/LiberationSans-Regular.ttf': 'font/ttf',
    'cmaps/Adobe-Japan1-UCS2.bcmap': 'application/octet-stream',
    'wasm/openjpeg.wasm': 'application/wasm',
    'iccs/CGATS001Compat-v2-micro.icc': 'application/vnd.iccprofile'
  }
  for (const [asset, mime] of Object.entries(expected)) {
    const route = routes.get(plugin.routePathOf(`preview/${asset}`))
    assert.ok(route, `missing asset route: ${asset}`)
    assert.deepEqual(route.methods, ['GET'])
    const response = await route.fetch(new Request(`http://localhost${route.path}`))
    assert.equal(response.status, 200)
    assert.equal(response.headers.get('content-type'), mime)
    assert.equal(response.headers.get('x-content-type-options'), 'nosniff')
    assert.ok((await response.arrayBuffer()).byteLength > 0)
  }
  assert.equal(routes.has(plugin.routePathOf('preview/../package.json')), false)
  assert.equal(routes.has(plugin.routePathOf('preview/wasm/LICENSE_PDFJS_OPENJPEG')), false)
})

test('路由 fetch：信封校验 + method 匹配 + rpcId 原样回传', async () => {
  const route = routes.get('/api/dsh-git/status')
  // 非 JSON body
  const badBody = await route.fetch({ json: async () => { throw new Error('nope') } })
  assert.equal(badBody.status, 400)
  // 信封不合格
  const badEnvelope = await route.fetch({ json: async () => ({ hello: 'world' }) })
  assert.equal(badEnvelope.status, 400)
  // method 不匹配
  const mismatch = await route.fetch({
    json: async () => ({ type: 'client-request', rpcId: 'r9', method: 'dsh-git/diff', payload: {} })
  }).then((response) => response.json())
  assert.equal(mismatch.rpcId, 'r9', 'rpcId 必须原样回传')
  assert.equal(mismatch.result.ok, false)
  assert.equal(mismatch.result.error.code, 'bad-request')
})

test('路由 fetch：能拿到真实 status（走完整信封链路）', async () => {
  const result = await callRoute('status', { rootPath: FIXTURE })
  assert.equal(result.ok, true, 'status 调用失败: ' + JSON.stringify(result))
  assert.equal(typeof result.value.repoRoot, 'string')
  assert.ok(Array.isArray(result.value.files), 'files 应是数组')
})

test('roots/stats：一次返回所有仓库的改动规模，坏仓库只影响自己那一行', async () => {
  const repoA = makeRepo(tempDir('dgp-stats-a-'))
  const repoB = makeRepo(tempDir('dgp-stats-b-'))
  // A：已跟踪文件暂存 +1 行、未暂存 +1 行，新文件 +2 行；只计未暂存与新文件
  writeFileSync(path.join(repoA, 'hello.txt'), 'hello\nworld\n')
  execFileSync('git', ['add', 'hello.txt'], { cwd: repoA, stdio: 'pipe' })
  writeFileSync(path.join(repoA, 'hello.txt'), 'hello\nworld\nagain\n')
  writeFileSync(path.join(repoA, 'new.txt'), 'a\nb\n')
  const missing = path.join(tempDir('dgp-stats-none-'), 'missing')

  const result = await callOk('roots/stats', { paths: [repoA, repoB, missing, repoA] })
  assert.equal(result.summaries.length, 3, '重复路径只查一次')

  const a = result.summaries.find((item) => item.path === repoA.replace(/\\/g, '/'))
  assert.equal(a.counts.total, 2, '两个改动文件')
  assert.equal(a.counts.untracked, 1, '其中一个未跟踪')
  assert.equal(a.adds, 3, '新增行数 = 未暂存 1 + 新文件 2，不含已暂存行')
  assert.equal(a.dels, 0, '没有删除行')

  const b = result.summaries.find((item) => item.path === repoB.replace(/\\/g, '/'))
  assert.equal(b.counts.total, 0, '干净仓库没有改动')
  assert.equal(b.adds, 0)
  assert.equal(b.dels, 0)

  const bad = result.summaries.find((item) => item.path === missing.replace(/\\/g, '/'))
  assert.equal(typeof bad.error, 'string', '不存在/不是仓库的路径只在这一行报错')
  assert.ok(Array.isArray(result.summaries), '一行坏掉不影响整个请求（仍是成功信封）')
})

test('roots/stats：参数不合法时回 bad-request，不猜默认值', async () => {
  await callFail('roots/stats', {})
  await callFail('roots/stats', { paths: [] })
  await callFail('roots/stats', { paths: ['relative/path'] })
  await callFail('roots/stats', { paths: Array.from({ length: 33 }, (_item, index) => 'C:/x/' + String(index)) })
})

test('路由注册是进程内单例：重复 apply 只注册一次，最后一个 disposer 才注销', async () => {
  // 全新模块实例，避免与该文件顶部的 apply 共享模块级计数
  const fresh = await import('../index.js?singleton-probe')
  const registered = []
  const collected = []
  const released = []

  const fakeCtx2 = {
    connection: {
      fetch: {
        register(route) {
          // 模拟真实连接服务：同一路径第二次注册必须抛错
          if (registered.includes(route.path)) throw new Error('connection: exact Fetch route "' + route.path + '" is already registered')
          registered.push(route.path)
          return () => released.push(route.path)
        }
      }
    },
    effect(fn) {
      const dispose = fn()
      collected.push(dispose)
      return dispose
    },
    /** 与真实 loader 一致：只有声明的服务都存在时才回调（这个 ctx 没有 llm）。 */
    inject(deps, callback) {
      const provided = { connection: fakeCtx2.connection }
      if (!deps.every((dep) => provided[dep] !== undefined)) return
      callback(fakeCtx2)
    },
    sessions: { get: () => undefined },
    get: () => undefined,
    logger: { info() {}, warn() {}, error() {}, debug() {} }
  }

  const expected = [...routes.keys()]

  // 两次 apply（HMR 重载会走到这里）不应该抛，也不应该注册两遍路由
  fresh.apply(fakeCtx2)
  fresh.apply(fakeCtx2)
  assert.deepEqual(registered, expected, '每个 endpoint 只应注册一条路由')
  assert.equal(collected.length, 2, '两次 apply 应各产生一个 disposer')

  // 先释放一个：路由仍应存活
  collected[0]()
  assert.deepEqual(released, [], '还有一个持有者时不应注销')

  // 释放最后一个：整组路由注销
  collected[1]()
  assert.deepEqual(released, expected, '最后一个持有者释放后应注销全部路由')
  // 再次释放同一个 disposer 不重复扣减
  collected[1]()
  assert.deepEqual(released, expected, '重复释放不应多注销一次')
})


test('config.projectKey 规范化为正斜杠（Windows 下额外小写）', async () => {
  const key = config.projectKey(FIXTURE)
  // projectKey 只在 win32 上小写（大小写不敏感的文件系统），其他平台保留原样
  const expected = process.platform === 'win32'
    ? toPosix(path.resolve(FIXTURE)).toLowerCase()
    : toPosix(path.resolve(FIXTURE))
  assert.equal(key, expected)
  assert.ok(!key.includes('\\'))
  // 尾斜杠不影响键
  assert.equal(config.projectKey(FIXTURE + path.sep), key)
  // 相对路径会被解析成绝对路径
  assert.ok(path.isAbsolute(config.projectKey('.')))
})

test('config.addExtra 规范化、去重、并发写串行化', async () => {
  const projectRoot = path.join(tempDir('dgp-config-proj-'), 'proj')
  mkdirSync(projectRoot, { recursive: true })

  const a = path.join(tempDir('dgp-config-a-'), 'repo-a')
  const b = path.join(tempDir('dgp-config-b-'), 'repo-b')
  const c = path.join(tempDir('dgp-config-c-'), 'repo-c')

  // 并发写：串行化后三条都应落盘，不互相覆盖
  // 用 path.sep 造「带尾分隔符」的写法，别写死反斜杠 —— 在 Linux 上 '\' 是合法文件名字符，不是分隔符
  await Promise.all([
    config.addExtra(projectRoot, a),
    config.addExtra(projectRoot, b + path.sep),
    config.addExtra(projectRoot, c)
  ])
  const listed = await config.listExtras(projectRoot)
  assert.equal(listed.length, 3, '并发添加不应丢条目：' + JSON.stringify(listed))
  assert.ok(listed.every((item) => !item.includes('\\') && !item.endsWith('/')), '应全是正斜杠无尾斜杠')
  assert.ok(listed.some((item) => eqPath(item, a)))
  assert.ok(listed.some((item) => eqPath(item, b)))

  // 重复添加不产生第二条
  await config.addExtra(projectRoot, a)
  assert.equal((await config.listExtras(projectRoot)).length, 3, '同一路径重复添加不应产生第二条')
  // Windows 文件系统大小写不敏感，另一种大小写也必须被当成同一条；Linux 上是两个不同路径，不做此断言
  if (process.platform === 'win32') {
    await config.addExtra(projectRoot, a.toUpperCase())
    assert.equal((await config.listExtras(projectRoot)).length, 3, 'Windows 下大小写不同的写法算同一条')
  }

  // 移除幂等
  await config.removeExtra(projectRoot, a)
  await config.removeExtra(projectRoot, a)
  assert.equal((await config.listExtras(projectRoot)).length, 2)

  // 目录下手写坏 JSON 之外的正常文件仍可读
  assert.ok(existsSync(config.configPath()))
})

test('project/resolve：cwd 解析出 primary，跳过二级仓库', async () => {
  const value = await callOk('project/resolve', { cwd: FIXTURE })
  assert.equal(value.projectRoot, toPosix(path.resolve(FIXTURE)))
  assert.ok(Array.isArray(value.roots))
  assert.ok(Array.isArray(value.warnings))
  assert.doesNotThrow(() => JSON.stringify(value))

  const primary = value.roots[0]
  assert.equal(primary.kind, 'primary', 'primary 必须排在第一位：' + JSON.stringify(value.roots.map((r) => r.kind)))
  assert.equal(primary.isGit, true)
  assert.equal(primary.path, toPosix(path.resolve(FIXTURE)))
  assert.ok(eqPath(primary.repoRoot, FIXTURE))
  assert.equal(primary.id, primary.repoRoot)
  assert.equal(primary.branch, 'main')
  assert.match(primary.head, /^[0-9a-f]{7,}$/)
  assert.equal(primary.ahead, 0)
  assert.equal(primary.behind, 0)
  assert.equal(primary.dirty, undefined, 'resolveRoots 不应跑 status，dirty 必须留空')
  assert.equal(primary.name, 'repo')

  assert.deepEqual(value.roots.filter((root) => root.kind === 'discovered'), [])

  // 按 repoRoot 去重
  const ids = value.roots.map((root) => root.id.toLowerCase())
  assert.equal(new Set(ids).size, ids.length, 'id 不应重复：' + JSON.stringify(value.roots.map((r) => r.id)))
})

test('project/resolve：活会话 / 冷会话（sessionPersistence）都能解析', async () => {
  const live = await callOk('project/resolve', { sessionId: 'session-fixture' })
  assert.equal(live.projectRoot, toPosix(path.resolve(FIXTURE)))

  const cold = await callOk('project/resolve', { sessionId: 'session-cold' })
  assert.equal(cold.projectRoot, toPosix(path.resolve(FIXTURE)))

  const unknown = await callFail('project/resolve', { sessionId: 'session-nope' })
  assert.equal(unknown.code, 'no-session')

  const emptyPayload = await callFail('project/resolve', {})
  assert.equal(emptyPayload.code, 'no-session')

  const missingDir = await callFail('project/resolve', { cwd: path.join(TEMP_HOME, 'nope') })
  assert.equal(missingDir.code, 'not-found')
})

test('project/resolve：普通目录 → 浏览根 + 嵌套 discovered', async () => {
  const plain = tempDir('dgp-plain-')
  const nestedRepo = makeRepo(path.join(plain, 'repo'))
  mkdirSync(path.join(plain, 'docs'), { recursive: true })

  const value = await callOk('project/resolve', { cwd: plain })
  assert.equal(value.roots.length, 2, '应是浏览根 + 1 个 discovered：' + JSON.stringify(value.roots))

  // 浏览根永远第一：项目根不是仓库时合成 isGit:false 的 primary，保证文件浏览可用
  const browse = value.roots[0]
  assert.equal(browse.kind, 'primary')
  assert.equal(browse.isGit, false)
  assert.equal(browse.repoRoot, null)
  assert.ok(eqPath(browse.path, plain))
  assert.equal(browse.id, toPosix(path.resolve(plain)))
  assert.equal(browse.branch, null)
  assert.equal(browse.head, null)
  assert.equal(browse.name, path.basename(plain))
  assert.equal(browse.dirty, undefined)

  const root = value.roots[1]
  assert.equal(root.kind, 'discovered')
  assert.equal(root.isGit, true)
  assert.ok(eqPath(root.path, nestedRepo))
  assert.ok(eqPath(root.repoRoot, nestedRepo))
  assert.equal(root.branch, 'main')
  assert.equal(value.warnings.length, 0, '不应有告警：' + JSON.stringify(value.warnings))
})

test('project/resolve：普通目录（完全无 git）→ 单一浏览根，tree/list 与 file/read 可用', async () => {
  const plain = tempDir('dgp-browse-')
  mkdirSync(path.join(plain, 'sub'), { recursive: true })
  writeFileSync(path.join(plain, 'hello.txt'), 'hello browse\n')
  writeFileSync(path.join(plain, 'sub', 'nested.md'), '# nested\n')

  const value = await callOk('project/resolve', { cwd: plain })
  assert.equal(value.roots.length, 1, '非仓库项目必须仍有一个浏览根：' + JSON.stringify(value.roots))
  const browse = value.roots[0]
  assert.equal(browse.kind, 'primary')
  assert.equal(browse.isGit, false)
  assert.equal(browse.repoRoot, null)
  assert.ok(eqPath(browse.path, plain))
  assert.equal(browse.id, toPosix(path.resolve(plain)))
  assert.equal(browse.branch, null)
  assert.equal(browse.head, null)
  assert.equal(browse.upstream, null)
  assert.equal(browse.ahead, 0)
  assert.equal(browse.behind, 0)
  assert.equal(browse.error, null)
  assert.equal(browse.dirty, undefined)
  assert.equal(browse.name, path.basename(plain))
  assert.equal(value.warnings.length, 0, '不应有告警：' + JSON.stringify(value.warnings))
  assert.doesNotThrow(() => JSON.stringify(value))

  // 浏览根不是仓库：客户端不查 status，但 tree/list 与 file/read 必须直接可用（关键路径）
  const listing = await callOk('tree/list', { rootPath: browse.path, path: '' })
  assert.equal(listing.truncated, false)
  assert.ok(listing.entries.some((entry) => entry.name === 'hello.txt' && entry.type === 'file'))
  assert.ok(listing.entries.some((entry) => entry.name === 'sub' && entry.type === 'dir'))

  const subListing = await callOk('tree/list', { rootPath: browse.path, path: 'sub' })
  assert.ok(subListing.entries.some((entry) => entry.name === 'nested.md' && entry.type === 'file'))

  const file = await callOk('file/read', { rootPath: browse.path, path: 'hello.txt' })
  assert.equal(file.kind, 'text')
  assert.ok(file.text.includes('hello browse'))

  const nested = await callOk('file/read', { rootPath: browse.path, path: 'sub/nested.md' })
  assert.equal(nested.kind, 'text')
  assert.ok(nested.text.includes('# nested'))

  // 绝对路径也接受
  const absolute = await callOk('file/read', {
    rootPath: browse.path,
    path: path.join(plain, 'hello.txt')
  })
  assert.equal(absolute.kind, 'text')

  // 该根不是仓库：status 明确返回 not-a-repository（客户端不会调用，但契约要稳）
  const statusError = await callFail('status', { rootPath: browse.path })
  assert.equal(statusError.code, 'not-a-repository')

  // 浏览根一样不允许逃逸
  const escape = await callFail('file/read', { rootPath: browse.path, path: '../escape.txt' })
  assert.equal(escape.code, 'outside-root')
})

test('project/resolve：同名根用父目录名消歧', async () => {
  const plain = tempDir('dgp-twins-')
  makeRepo(path.join(plain, 'twin'))
  const external = makeRepo(path.join(tempDir('dgp-twins-extra-'), 'two', 'twin'))
  const value = await callOk('roots/add', { projectRoot: plain, path: external })
  assert.equal(value.roots.length, 3, '浏览根 + discovered + extra：' + JSON.stringify(value.roots))
  assert.equal(value.roots[0].kind, 'primary')
  assert.equal(value.roots[0].isGit, false)
  const names = value.roots.filter((root) => root.isGit).map((root) => root.name)
  assert.deepEqual(names, [`${path.basename(plain)}/twin`, 'two/twin'])
  const ids = new Set(value.roots.map((root) => root.id.toLowerCase()))
  assert.equal(ids.size, 3, 'id 不应重复')
})

test('status：全状态覆盖 + dirty + 行数统计', async () => {
  const value = await callOk('status', { rootPath: FIXTURE })
  assert.doesNotThrow(() => JSON.stringify(value))
  assert.ok(eqPath(value.repoRoot, FIXTURE))
  assert.equal(value.branch, 'main')
  assert.match(value.head, /^[0-9a-f]{7,}$/)
  assert.equal(value.detached, false)
  assert.ok(Array.isArray(value.files))
  assert.equal(value.dirty, value.counts.total)
  assert.ok(value.counts.total >= 9, '夹具应有至少 9 个变更：' + JSON.stringify(value.counts))
  assert.equal(value.counts.conflicted, 0)
  assert.ok(value.counts.staged >= 2, 'staged 计数：' + JSON.stringify(value.counts))
  assert.ok(value.counts.unstaged >= 3, 'unstaged 计数：' + JSON.stringify(value.counts))
  assert.equal(value.counts.untracked, 6, 'untracked 计数：' + JSON.stringify(value.counts))
  assert.equal(value.truncated, false)

  const byPath = new Map(value.files.map((file) => [file.path, file]))
  const app = byPath.get('src/app.js')
  assert.ok(app, '应有 src/app.js')
  assert.equal(app.status, 'M')
  assert.equal(app.staged, false)
  assert.equal(app.unstaged, true)
  assert.equal(app.adds, 3)
  assert.equal(app.dels, 1)

  const util = byPath.get('src/util.ts')
  assert.ok(util, '应有 src/util.ts')
  assert.equal(util.staged, true)
  assert.equal(util.unstaged, false)
  assert.equal(util.adds, 1)

  const renamed = byPath.get('src/renamed/renamed.txt')
  assert.ok(renamed, '重命名新路径应在列表里：' + [...byPath.keys()].join(', '))
  assert.equal(renamed.status, 'R')
  assert.equal(renamed.oldPath, 'src/will-rename.txt')
  assert.equal(renamed.staged, true)

  const deleted = byPath.get('src/will-delete.txt')
  assert.equal(deleted.status, 'D')
  assert.equal(deleted.unstaged, true)

  const todo = byPath.get('notes/todo.md')
  assert.equal(todo.untracked, true)
  assert.equal(todo.status, '?')

  const logo = byPath.get('assets/logo.bin')
  assert.equal(logo.binary, true, '二进制应被 numstat 标记')

  assert.ok(byPath.get('中文目录/说明.md'), '应支持中文路径')
})

test('status：1.2s 内重复请求命中缓存（内容一致）', async () => {
  // 走真实路由时返回的是 JSON 序列化后的副本，所以断言内容一致而非对象同一性
  const first = await callOk('status', { rootPath: FIXTURE })
  const second = await callOk('status', { rootPath: FIXTURE })
  assert.deepEqual(second, first, 'TTL 内应返回同样的内容')

  plugin.clearStatusCache()
  const third = await callOk('status', { rootPath: FIXTURE })
  assert.deepEqual(third, first, '清缓存后重新查询结果应一致')
  assert.equal(third.counts.total, first.counts.total)
})

test('status.sync：unknown / never-pushed / synced / ahead / behind / diverged / remote-deleted 七种状态', async () => {
  // unknown：没有远端时无从判断，不能误报「要推送」
  const plain = makeRepo(path.join(tempDir('dgp-sync-none-'), 'repo'))
  plugin.clearStatusCache()
  const noRemote = await callOk('status', { rootPath: plain })
  assert.deepEqual(noRemote.sync, { state: 'unknown', ahead: 0, behind: 0 }, '没有 origin 时是 unknown')

  const remoteDir = path.join(tempDir('dgp-sync-remote-'), 'origin.git')
  mkdirSync(remoteDir, { recursive: true })
  execFileSync('git', ['init', '-q', '--bare', '-b', 'main'], { cwd: remoteDir, stdio: 'pipe' })
  const work = makeRepo(path.join(tempDir('dgp-sync-work-'), 'repo'))
  const git = (...args) => execFileSync('git', args, { cwd: work, stdio: 'pipe' })
  git('remote', 'add', 'origin', remoteDir)

  // never-pushed：本地有这条分支，远端没有，也没有上游配置
  git('switch', '-q', '-c', 'feature/local')
  plugin.clearStatusCache()
  const never = await callOk('status', { rootPath: work })
  assert.equal(never.sync.state, 'never-pushed', '从没推过的本地分支')

  // synced：推上去之后一致
  git('push', '-q', '--set-upstream', 'origin', 'feature/local')
  plugin.clearStatusCache()
  const synced = await callOk('status', { rootPath: work })
  assert.equal(synced.sync.state, 'synced')

  // ahead：本地又多一个提交
  writeFileSync(path.join(work, 'ahead.txt'), 'x\n')
  git('add', '-A')
  git('commit', '-qm', 'ahead commit')
  plugin.clearStatusCache()
  const ahead = await callOk('status', { rootPath: work })
  assert.equal(ahead.sync.state, 'ahead')
  assert.equal(ahead.sync.ahead, 1)
  assert.equal(ahead.sync.behind, 0)

  // behind：把本地提交推上去，再从另一个克隆推一个提交，本地 fetch 后就是 behind
  git('push', '-q', 'origin', 'feature/local')
  const other = path.join(tempDir('dgp-sync-other-'), 'clone')
  execFileSync('git', ['clone', '-q', remoteDir, other], { stdio: 'pipe' })
  const og = (...args) => execFileSync('git', args, { cwd: other, stdio: 'pipe' })
  og('config', 'user.email', 'other@example.com')
  og('config', 'user.name', 'Other')
  og('switch', '-q', 'feature/local')
  writeFileSync(path.join(other, 'behind.txt'), 'y\n')
  og('add', '-A')
  og('commit', '-qm', 'behind commit')
  og('push', '-q', 'origin', 'feature/local')
  git('fetch', '-q', 'origin')
  plugin.clearStatusCache()
  const behind = await callOk('status', { rootPath: work })
  assert.equal(behind.sync.state, 'behind')
  assert.equal(behind.sync.ahead, 0)
  assert.equal(behind.sync.behind, 1)

  // diverged：本地也提交一笔 → 两边互有对方没有的提交
  writeFileSync(path.join(work, 'diverge.txt'), 'z\n')
  git('add', '-A')
  git('commit', '-qm', 'diverge commit')
  plugin.clearStatusCache()
  const diverged = await callOk('status', { rootPath: work })
  assert.equal(diverged.sync.state, 'diverged')
  assert.equal(diverged.sync.ahead, 1)
  assert.equal(diverged.sync.behind, 1)

  // remote-deleted：另起一条分支，推上去后删掉远端（合并后删分支的典型状态）
  git('switch', '-q', 'main')
  git('switch', '-q', '-c', 'feature/gone')
  writeFileSync(path.join(work, 'gone.txt'), 'g\n')
  git('add', '-A')
  git('commit', '-qm', 'gone work')
  git('push', '-q', '--set-upstream', 'origin', 'feature/gone')
  git('push', '-q', 'origin', '--delete', 'feature/gone')
  plugin.clearStatusCache()
  const deleted = await callOk('status', { rootPath: work })
  assert.equal(deleted.sync.state, 'remote-deleted', '推过又被删：必须和「从没推过」区分开')
})

test('branch/cleanup：切回默认分支 + 快进 + 删本地分支；未合并则拒绝且不丢代码', async () => {
  const remoteDir = path.join(tempDir('dgp-clean-remote-'), 'origin.git')
  mkdirSync(remoteDir, { recursive: true })
  execFileSync('git', ['init', '-q', '--bare', '-b', 'main'], { cwd: remoteDir, stdio: 'pipe' })
  const work = makeRepo(path.join(tempDir('dgp-clean-work-'), 'repo'))
  const git = (...args) => execFileSync('git', args, { cwd: work, stdio: 'pipe' })
  git('remote', 'add', 'origin', remoteDir)
  git('push', '-q', 'origin', 'main')
  // 远端 HEAD 是收尾动作判断「默认分支」的唯一依据：显式设好（不靠猜 main/master）
  git('remote', 'set-head', 'origin', 'main')

  // 1) 已合并的分支：收尾应当「切到 main → 快进 → 删除」，并留下步骤
  git('switch', '-q', '-c', 'feature/merged')
  writeFileSync(path.join(work, 'merged.txt'), 'm\n')
  git('add', '-A')
  git('commit', '-qm', 'merged work')
  git('push', '-q', '--set-upstream', 'origin', 'feature/merged')
  git('switch', '-q', 'main')
  git('merge', '-q', '--no-ff', 'feature/merged', '-m', 'merge feature')
  git('push', '-q', 'origin', 'main')
  git('push', '-q', 'origin', '--delete', 'feature/merged')
  git('switch', '-q', 'feature/merged')

  plugin.clearStatusCache()
  const cleaned = await callOk('branch/cleanup', { rootPath: work })
  assert.equal(cleaned.deleted, true)
  assert.equal(cleaned.branch, 'feature/merged')
  assert.equal(cleaned.base, 'main')
  assert.equal(cleaned.current, 'main', '收尾后停在默认分支上')
  assert.ok(cleaned.steps.length >= 4, '步骤要能说清做了什么：' + cleaned.steps.join(' / '))
  const branchesAfter = execFileSync('git', ['branch', '--format=%(refname:short)'], { cwd: work, stdio: 'pipe' })
    .toString('utf8').trim().split('\n')
  assert.equal(branchesAfter.includes('feature/merged'), false, '本地分支应已删除')

  // 2) 没合并的分支：切到 main 后删除被 git 拒绝，必须如实报错、保住分支
  git('switch', '-q', '-c', 'feature/unmerged')
  writeFileSync(path.join(work, 'unmerged.txt'), 'u\n')
  git('add', '-A')
  git('commit', '-qm', 'unmerged work')
  const refused = await callRoute('branch/cleanup', { rootPath: work })
  assert.equal(refused.ok, false)
  assert.equal(refused.error.code, 'branch-unmerged')
  // 收尾已经切回 main（明确状态），未合并的提交必须还在那条分支上
  const unmergedContent = execFileSync('git', ['show', 'feature/unmerged:unmerged.txt'], { cwd: work, stdio: 'pipe' })
    .toString('utf8')
  assert.equal(unmergedContent, 'u\n', '代码不能被悄悄丢掉')
  const stillThere = execFileSync('git', ['branch', '--format=%(refname:short)'], { cwd: work, stdio: 'pipe' })
    .toString('utf8').trim().split('\n')
  assert.ok(stillThere.includes('feature/unmerged'), '未合并的分支必须保留')
  const currentAfterRefuse = execFileSync('git', ['branch', '--show-current'], { cwd: work, stdio: 'pipe' })
    .toString('utf8').trim()
  assert.equal(currentAfterRefuse, 'main', '已经切回默认分支，状态是明确的')

  // 3) 在默认分支上收尾：明确拒绝
  const onDefault = await callRoute('branch/cleanup', { rootPath: work })
  assert.equal(onDefault.error.code, 'on-default-branch')

  // 4) origin/HEAD 未知时不猜默认分支
  git('remote', 'set-head', 'origin', '--delete')
  git('switch', '-q', 'feature/unmerged')
  const noDefault = await callRoute('branch/cleanup', { rootPath: work })
  assert.equal(noDefault.error.code, 'no-default-branch')
})

test('branch/push：推到 origin 并设好上游；重复推没事；非快进 / 没远端给可操作错误', async () => {
  const remoteDir = path.join(tempDir('dgp-push-remote-'), 'origin.git')
  mkdirSync(remoteDir, { recursive: true })
  execFileSync('git', ['init', '-q', '--bare', '-b', 'main'], { cwd: remoteDir, stdio: 'pipe' })
  const work = makeRepo(path.join(tempDir('dgp-push-work-'), 'repo'))
  const git = (...args) => execFileSync('git', args, { cwd: work, stdio: 'pipe' })
  git('remote', 'add', 'origin', remoteDir)

  const pushed = await callOk('branch/push', { rootPath: work })
  assert.equal(pushed.branch, 'main')
  assert.equal(pushed.upstream, 'origin/main', '推送要顺手把上游设好，以后不用再带参数')
  const remoteSha = execFileSync('git', ['rev-parse', '--verify', 'main'], { cwd: remoteDir, stdio: 'pipe' })
    .toString('utf8').trim()
  assert.equal(remoteSha.length, 40, '远端真的拿到提交了')

  // 没有新提交时再推一次：git 会说 everything up-to-date，这不是错误
  const again = await callOk('branch/push', { rootPath: work })
  assert.equal(again.upstream, 'origin/main')

  // 别人先推了 → 本地这次推送是非快进，必须给出可操作的原因
  const other = path.join(tempDir('dgp-push-other-'), 'clone')
  execFileSync('git', ['clone', '-q', remoteDir, other], { stdio: 'pipe' })
  const otherGit = (...args) => execFileSync('git', args, { cwd: other, stdio: 'pipe' })
  otherGit('config', 'user.email', 'other@example.com')
  otherGit('config', 'user.name', 'Other')
  writeFileSync(path.join(other, 'hello.txt'), 'other\n')
  otherGit('commit', '-qam', 'other commit')
  otherGit('push', '-q', 'origin', 'main')

  writeFileSync(path.join(work, 'hello.txt'), 'mine\n')
  git('commit', '-qam', 'my commit')
  const rejected = await callRoute('branch/push', { rootPath: work })
  assert.equal(rejected.ok, false)
  assert.equal(rejected.error.code, 'not-fast-forward')
  assert.match(rejected.error.message, /拉取当前分支最新代码/, '要告诉用户下一步点哪')

  // 没有远端时不能假装推成功
  const plain = makeRepo(path.join(tempDir('dgp-push-noremote-'), 'repo'))
  const noRemote = await callRoute('branch/push', { rootPath: plain })
  assert.equal(noRemote.error.code, 'no-remote')
})

test('branch/sync：真实 RPC 同步成功且失败后清除工作区缓存', async () => {
  const 远端 = tempDir('dgp-sync-rpc-remote-')
  execFileSync('git', ['init', '--bare', '-q', '-b', 'main'], { cwd: 远端, stdio: 'pipe' })
  const 本地 = makeRepo(tempDir('dgp-sync-rpc-local-'))
  execFileSync('git', ['remote', 'add', 'origin', 远端], { cwd: 本地, stdio: 'pipe' })
  const 结果 = await callOk('branch/sync', { rootPath: 本地 })
  assert.equal(结果.pushed, true)
  assert.equal(结果.upstream, 'origin/main')
  const 原提交 = 结果.head
  const 文件 = path.join(本地, 'hello.txt')
  writeFileSync(文件, 'not committed\n')
  const 失败 = await callRoute('branch/sync', { rootPath: 本地 })
  assert.equal(失败.ok, false)
  assert.equal(失败.error.code, 'dirty-worktree')
  assert.equal(失败.error.details.stage, 'preflight')
  const 状态 = await callOk('status', { rootPath: 本地 })
  assert.equal(状态.files.some((条目) => 条目.path === 'hello.txt'), true)
  assert.equal(execFileSync('git', ['rev-parse', '--short=7', 'main'], { cwd: 远端, stdio: 'pipe' }).toString('utf8').trim(), 原提交)
})

test('缺参错误的文案要带端点名：一眼看出是哪次调用缺字段', async () => {
  const result = await callRoute('pr/generate', { rootPath: FIXTURE })
  assert.equal(result.ok, false)
  assert.equal(result.error.code, 'bad-request')
  assert.match(result.error.message, /^\[pr\/generate\] 缺少参数 base/, '实际：' + result.error.message)

  const createPull = await callRoute('pr/create', { rootPath: FIXTURE, base: '' })
  assert.equal(createPull.ok, false)
  assert.match(createPull.error.message, /^\[pr\/create\]/, '实际：' + createPull.error.message)
})

test('status：非仓库 / 不存在 → 结构化错误', async () => {
  const plain = tempDir('dgp-status-plain-')
  const notRepo = await callFail('status', { rootPath: plain })
  assert.equal(notRepo.code, 'not-a-repository')

  const missing = await callFail('status', { rootPath: path.join(TEMP_HOME, 'nope') })
  assert.equal(missing.code, 'not-found')

  const relative = await callFail('status', { rootPath: 'relative/dir' })
  assert.equal(relative.code, 'bad-request')

  const noRoot = await callFail('status', {})
  assert.equal(noRoot.code, 'bad-request')
})

test('diff：未暂存 / 已暂存 / 未跟踪 / 二进制 / 重命名', async () => {
  const unstaged = await callOk('diff', { rootPath: FIXTURE, path: 'src/app.js' })
  assert.equal(unstaged.kind, 'text')
  assert.equal(unstaged.stats.adds, 3)
  assert.equal(unstaged.stats.dels, 1)
  assert.equal(unstaged.language, 'javascript')
  assert.equal(unstaged.hunks.length, 1)
  const removed = unstaged.hunks[0].lines.find((line) => line.kind === 'del')
  assert.equal(removed.text, '  return 1')
  assert.doesNotThrow(() => JSON.stringify(unstaged))

  const staged = await callOk('diff', { rootPath: FIXTURE, path: 'src/util.ts', staged: true })
  assert.equal(staged.kind, 'text')
  assert.equal(staged.stats.adds, 1)
  assert.equal(staged.stats.dels, 0)

  const untracked = await callOk('diff', {
    rootPath: FIXTURE,
    path: 'notes/todo.md',
    untracked: true
  })
  assert.equal(untracked.kind, 'text')
  assert.equal(untracked.newFile, true)
  assert.equal(untracked.stats.adds, 2)
  assert.equal(untracked.hunks[0].lines[0].text, '- buy milk')

  const binary = await callOk('diff', { rootPath: FIXTURE, path: 'assets/logo.bin' })
  assert.equal(binary.kind, 'binary')

  // 夹具里的重命名没有内容改动；按新路径做 --cached diff 时 git 视为新增
  const renamed = await callOk('diff', {
    rootPath: FIXTURE,
    path: 'src/renamed/renamed.txt',
    staged: true
  })
  assert.equal(renamed.kind, 'text')
  assert.ok(renamed.stats.adds >= 2)
})

test('diff：contextLines / ignoreWhitespace / 绝对路径 / 删除文件', async () => {
  const narrow = await callOk('diff', { rootPath: FIXTURE, path: 'src/app.js', contextLines: 0 })
  assert.equal(narrow.kind, 'text')
  const wide = await callOk('diff', { rootPath: FIXTURE, path: 'src/app.js', contextLines: 50 })
  assert.ok(narrow.hunks[0].lines.length <= wide.hunks[0].lines.length)

  const noWhitespace = await callOk('diff', {
    rootPath: FIXTURE,
    path: 'src/app.js',
    ignoreWhitespace: true
  })
  assert.equal(noWhitespace.kind, 'text')

  // 客户端可以传相对路径，也可以传 absPath
  const absolute = await callOk('diff', { rootPath: FIXTURE, path: path.join(FIXTURE, 'src/app.js') })
  assert.equal(absolute.kind, 'text')
  assert.equal(absolute.stats.adds, 3)

  const deleted = await callOk('diff', { rootPath: FIXTURE, path: 'src/will-delete.txt' })
  assert.equal(deleted.kind, 'text')
  assert.ok(deleted.stats.dels >= 1)
  assert.ok(deleted.hunks[0].lines.every((line) => line.kind === 'del'))
})

test('diff：路径逃逸 / .git / 非仓库 → outside-root / forbidden-path / not-a-repository', async () => {
  const escape = await callFail('diff', { rootPath: FIXTURE, path: '../escape.txt' })
  assert.equal(escape.code, 'outside-root')

  const gitDir = await callFail('diff', { rootPath: FIXTURE, path: '.git/config' })
  assert.equal(gitDir.code, 'forbidden-path')

  const plain = tempDir('dgp-diff-plain-')
  const notRepo = await callFail('diff', { rootPath: plain, path: 'a.txt' })
  assert.equal(notRepo.code, 'not-a-repository')

  const noPath = await callFail('diff', { rootPath: FIXTURE })
  assert.equal(noPath.code, 'bad-request')

  const rootItself = await callFail('diff', { rootPath: FIXTURE, path: '' })
  assert.equal(rootItself.code, 'bad-request')
})

test('file/read：文本 / 二进制 / 缺失 / 目录 / 语言与换行', async () => {
  const text = await callOk('file/read', { rootPath: FIXTURE, path: 'src/app.js' })
  assert.equal(text.kind, 'text')
  assert.ok(text.text.includes('return 42'))
  assert.equal(text.language, 'javascript')
  assert.equal(text.eol, 'lf')
  assert.ok(text.size > 0)
  assert.ok(text.lines > 0)
  assert.doesNotThrow(() => JSON.stringify(text))

  const binary = await callOk('file/read', { rootPath: FIXTURE, path: 'assets/logo.bin' })
  assert.equal(binary.kind, 'binary')

  const missing = await callOk('file/read', { rootPath: FIXTURE, path: 'src/does-not-exist.txt' })
  assert.equal(missing.kind, 'missing')

  const directory = await callOk('file/read', { rootPath: FIXTURE, path: 'src' })
  assert.equal(directory.kind, 'directory')

  const chinese = await callOk('file/read', { rootPath: FIXTURE, path: '中文目录/说明.md' })
  assert.equal(chinese.kind, 'text')
  assert.ok(chinese.text.includes('中文内容'))

  // 子目录作为根也能读
  const fromSub = await callOk('file/read', { rootPath: path.join(FIXTURE, 'src'), path: 'app.js' })
  assert.equal(fromSub.kind, 'text')
})

test('file/read：路径校验', async () => {
  const escape = await callFail('file/read', { rootPath: FIXTURE, path: '../escape.txt' })
  assert.equal(escape.code, 'outside-root')

  const gitDir = await callFail('file/read', { rootPath: FIXTURE, path: '.git/HEAD' })
  assert.equal(gitDir.code, 'forbidden-path')

  const noPath = await callFail('file/read', { rootPath: FIXTURE })
  assert.equal(noPath.code, 'bad-request')
})

test('tree/list：目录优先 + 自然序 + truncated', async () => {
  const rootListing = await callOk('tree/list', { rootPath: FIXTURE, path: '' })
  assert.ok(Array.isArray(rootListing.entries))
  assert.equal(rootListing.truncated, false)
  const rootNames = rootListing.entries.map((entry) => entry.name)
  assert.ok(rootNames.includes('src'))
  assert.ok(rootNames.includes('README.md'))
  const firstFile = rootListing.entries.findIndex((entry) => entry.type === 'file')
  const lastDir = rootListing.entries.map((entry) => entry.type).lastIndexOf('dir')
  assert.ok(lastDir < firstFile, '目录应排在文件前：' + JSON.stringify(rootListing.entries))

  const srcListing = await callOk('tree/list', { rootPath: FIXTURE, path: 'src' })
  const srcNames = srcListing.entries.map((entry) => entry.name)
  assert.ok(srcNames.includes('app.js'))
  assert.ok(srcNames.includes('renamed'))
  const appEntry = srcListing.entries.find((entry) => entry.name === 'app.js')
  assert.equal(appEntry.type, 'file')
  assert.equal(appEntry.path, undefined, '不再返回与 name 重复的 path 字段')

  // 省略 path 等价于根目录
  const implicit = await callOk('tree/list', { rootPath: FIXTURE })
  assert.deepEqual(
    implicit.entries.map((entry) => entry.name),
    rootListing.entries.map((entry) => entry.name)
  )
})

test('tree/list：路径校验与错误码', async () => {
  const escape = await callFail('tree/list', { rootPath: FIXTURE, path: '../../' })
  assert.equal(escape.code, 'outside-root')

  const gitDir = await callFail('tree/list', { rootPath: FIXTURE, path: '.git' })
  assert.equal(gitDir.code, 'forbidden-path')

  const missing = await callFail('tree/list', { rootPath: path.join(TEMP_HOME, 'nope') })
  assert.equal(missing.code, 'not-found')

  const notDir = await callFail('tree/list', { rootPath: FIXTURE, path: 'README.md' })
  assert.equal(notDir.code, 'list-failed')
})

test('roots/add：添加外部仓库 → 立即出现在结果 + 落盘 + 去重', async () => {
  const secondRepo = makeRepo(path.join(tempDir('dgp-extra-'), 'second-repo'))

  const added = await callOk('roots/add', { projectRoot: FIXTURE, path: secondRepo })
  assert.equal(added.projectRoot, toPosix(path.resolve(FIXTURE)))
  assert.doesNotThrow(() => JSON.stringify(added))

  const extra = added.roots.find((root) => root.kind === 'extra')
  assert.ok(extra, '应出现 extra 根：' + JSON.stringify(added.roots.map((r) => r.kind)))
  assert.equal(extra.isGit, true)
  assert.ok(eqPath(extra.path, secondRepo))
  assert.ok(eqPath(extra.repoRoot, secondRepo))
  assert.equal(extra.branch, 'main')
  assert.match(extra.head, /^[0-9a-f]{7,}$/)
  assert.equal(extra.name, 'second-repo')
  assert.equal(extra.dirty, undefined)
  assert.equal(extra.id, extra.repoRoot)

  // 配置落盘
  const configFile = config.configPath()
  assert.ok(existsSync(configFile), '配置文件应存在：' + configFile)
  assert.ok(toPosix(configFile).toLowerCase().startsWith(toPosix(TEMP_HOME).toLowerCase()))
  const onDisk = JSON.parse(readFileSync(configFile, 'utf8'))
  assert.equal(onDisk.version, 1)
  const key = config.projectKey(FIXTURE)
  assert.deepEqual(onDisk.projects[key], [repoPath(secondRepo)])
  // 原子写不留临时文件
  const leftovers = readdirSync(path.dirname(configFile)).filter((name) => name.includes('.tmp-'))
  assert.deepEqual(leftovers, [])

  // 重复添加不会重复出现
  const again = await callOk('roots/add', { projectRoot: FIXTURE, path: secondRepo })
  const extras = again.roots.filter((root) => root.kind === 'extra')
  assert.equal(extras.length, 1)
  assert.deepEqual(await config.listExtras(FIXTURE), [repoPath(secondRepo)])

  // 新进程/新模块实例仍能读回（DSH_HOME 在调用时解析）
  const reloaded = await import('../host/config.js?fresh=' + Date.now())
  assert.deepEqual(await reloaded.listExtras(FIXTURE), [repoPath(secondRepo)])

  // 收尾：不给后续用例留状态
  await callOk('roots/remove', { projectRoot: FIXTURE, path: secondRepo })
  assert.deepEqual(await config.listExtras(FIXTURE), [])
})

test('roots/add：不存在 / 非仓库 / 相对路径 / 缺参 → 结构化错误', async () => {
  const missing = await callFail('roots/add', {
    projectRoot: FIXTURE,
    path: path.join(TEMP_HOME, 'no-such-dir')
  })
  assert.equal(missing.code, 'not-found')

  const plain = tempDir('dgp-add-plain-')
  const notRepo = await callFail('roots/add', { projectRoot: FIXTURE, path: plain })
  assert.equal(notRepo.code, 'not-a-repository')

  const relative = await callFail('roots/add', { projectRoot: FIXTURE, path: 'some/relative/dir' })
  assert.equal(relative.code, 'bad-request')

  const noProject = await callFail('roots/add', { path: plain })
  assert.equal(noProject.code, 'bad-request')

  // 失败不应污染配置
  assert.deepEqual(await config.listExtras(FIXTURE), [])
})

test('roots/remove：移除后消失 + 配置落盘 + 幂等', async () => {
  const removeMe = makeRepo(path.join(tempDir('dgp-remove-'), 'remove-me'))
  const added = await callOk('roots/add', { projectRoot: FIXTURE, path: removeMe })
  assert.ok(added.roots.some((root) => root.kind === 'extra' && eqPath(root.path, removeMe)))

  const removed = await callOk('roots/remove', { projectRoot: FIXTURE, path: removeMe })
  assert.equal(removed.roots.some((root) => root.kind === 'extra'), false, '移除后不应再有 extra 根')
  assert.ok(eqPath(removed.projectRoot, FIXTURE))

  const onDisk = JSON.parse(readFileSync(config.configPath(), 'utf8'))
  assert.deepEqual(onDisk.projects[config.projectKey(FIXTURE)] ?? [], [])

  // 幂等：再移除一次仍然是成功
  const twice = await callOk('roots/remove', { projectRoot: FIXTURE, path: removeMe })
  assert.ok(Array.isArray(twice.roots))

  // 缺参
  const noPath = await callFail('roots/remove', { projectRoot: FIXTURE })
  assert.equal(noPath.code, 'bad-request')
})

test('失效的外部根：仍在结果里（isGit:false + error）且可移除', async () => {
  const doomed = makeRepo(path.join(tempDir('dgp-doomed-'), 'doomed-repo'))
  // realpath 必须在删除前取（删掉之后就解析不出长路径了），否则短/长名比较会误报
  const doomedReal = realpathSync.native(doomed)
  await callOk('roots/add', { projectRoot: FIXTURE, path: doomed })
  rmSync(doomed, { recursive: true, force: true })

  const resolved = await callOk('project/resolve', { cwd: FIXTURE })
  const stale = resolved.roots.find((root) => root.kind === 'extra')
  assert.ok(stale, '失效的外部根不应被丢弃')
  assert.equal(stale.isGit, false)
  assert.equal(stale.repoRoot, null)
  assert.equal(stale.error, '目录不存在')
  assert.ok(eqPath(stale.path, doomedReal))
  assert.ok(
    resolved.warnings.some((warning) => warning.includes('外部仓库目录不存在')),
    '应有中文告警：' + JSON.stringify(resolved.warnings)
  )

  // UI 移除时传的是解析结果里的 root.path（规范路径），不是用户当初输入的写法
  const removed = await callOk('roots/remove', { projectRoot: FIXTURE, path: stale.path })
  assert.equal(removed.roots.some((root) => root.kind === 'extra'), false)
  assert.deepEqual(await config.listExtras(FIXTURE), [])
})

test('配置文件损坏 → 备份为 roots.json.broken-* 并从空配置继续', async () => {
  const configFile = config.configPath()
  mkdirSync(path.dirname(configFile), { recursive: true })
  writeFileSync(configFile, '{ 这不是合法 JSON', 'utf8')

  const extras = await config.listExtras(FIXTURE)
  assert.deepEqual(extras, [])

  const backups = readdirSync(path.dirname(configFile)).filter((name) =>
    name.startsWith('roots.json.broken-')
  )
  assert.equal(backups.length, 1, '应备份且只备份一次：' + JSON.stringify(backups))
  assert.ok(readFileSync(path.join(path.dirname(configFile), backups[0]), 'utf8').includes('这不是合法 JSON'))

  // 之后仍可正常写入
  const revived = makeRepo(path.join(tempDir('dgp-revived-'), 'revived-repo'))
  await callOk('roots/add', { projectRoot: FIXTURE, path: revived })
  assert.deepEqual(await config.listExtras(FIXTURE), [repoPath(revived)])
  await config.removeExtra(FIXTURE, repoPath(revived))
})

/* ------------------------------------------------------------------ */
/* file/write：编辑保存（乐观并发 + 原子写 + EOL 保真）                  */
/* ------------------------------------------------------------------ */

test('file/write：读到的 hash 能保存成功，返回新 hash', async () => {
  const dir = tempDir('dgp-write-ok-')
  const file = path.join(dir, 'a.txt')
  writeFileSync(file, 'one\ntwo\n', 'utf8')

  const read = await callRoute('file/read', { rootPath: dir, path: 'a.txt' })
  assert.equal(read.ok, true, 'file/read 失败: ' + JSON.stringify(read))
  assert.equal(typeof read.value.hash, 'string', 'read 必须返回 hash')
  assert.equal(read.value.bom, false, 'read 必须返回 bom')

  const wrote = await callRoute('file/write', {
    rootPath: dir,
    path: 'a.txt',
    text: 'one\ntwo\nthree\n',
    expectedHash: read.value.hash,
    eol: read.value.eol,
    bom: read.value.bom
  })
  assert.equal(wrote.ok, true, 'file/write 失败: ' + JSON.stringify(wrote))
  assert.equal(readFileSync(file, 'utf8'), 'one\ntwo\nthree\n', '磁盘内容')
  const again = await callRoute('file/read', { rootPath: dir, path: 'a.txt' })
  assert.equal(again.value.hash, wrote.value.hash, '写入返回的 hash 应与重新读一致')
})

test('file/write 之后的 status 不能命中保存前的缓存', async () => {
  const dir = makeRepo(path.join(tempDir('dgp-cache-write-'), 'repo'))
  const before = await callRoute('status', { rootPath: dir })
  assert.equal(before.ok, true, 'status 失败: ' + JSON.stringify(before))
  assert.equal(before.value.files.length, 0, '刚提交的仓库应是干净的')

  // 1.2s 的 status 缓存里现在有一份「干净」快照：保存后必须失效
  const wrote = await callRoute('file/write', {
    rootPath: dir, path: 'hello.txt', text: 'hello world\n', force: true, eol: 'lf', bom: false
  })
  assert.equal(wrote.ok, true, 'file/write 失败: ' + JSON.stringify(wrote))

  const after = await callRoute('status', { rootPath: dir })
  assert.equal(after.value.files.length, 1, '保存后紧接着的 status 必须看到改动，而不是旧缓存')
  assert.equal(after.value.files[0].path, 'hello.txt')
  assert.equal(after.value.files[0].status, 'M')
})

test('file/write：hash 过期 → conflict（不覆盖别人的改动）', async () => {
  const dir = tempDir('dgp-write-stale-')
  const file = path.join(dir, 'b.txt')
  writeFileSync(file, 'original\n', 'utf8')
  const read = await callRoute('file/read', { rootPath: dir, path: 'b.txt' })

  // 别人先改了磁盘
  writeFileSync(file, 'someone-else\n', 'utf8')

  const stale = await callRoute('file/write', {
    rootPath: dir, path: 'b.txt', text: 'mine\n',
    expectedHash: read.value.hash, eol: 'lf', bom: false
  })
  assert.equal(stale.ok, false, '过期 hash 必须失败')
  assert.equal(stale.error.code, 'conflict', '错误码')
  assert.equal(typeof stale.error.details.currentHash, 'string', '应回传当前 hash 供排查')
  assert.equal(readFileSync(file, 'utf8'), 'someone-else\n', '别人的改动不能被覆盖')

  // 显式覆盖才生效
  const forced = await callRoute('file/write', {
    rootPath: dir, path: 'b.txt', text: 'mine\n', force: true, eol: 'lf', bom: false
  })
  assert.equal(forced.ok, true, 'force 覆盖应成功: ' + JSON.stringify(forced))
  assert.equal(readFileSync(file, 'utf8'), 'mine\n')
})

test('file/write：缺 expectedHash 且非 force → bad-request', async () => {
  const dir = tempDir('dgp-write-nohash-')
  writeFileSync(path.join(dir, 'c.txt'), 'x\n', 'utf8')
  const result = await callRoute('file/write', { rootPath: dir, path: 'c.txt', text: 'y\n', eol: 'lf', bom: false })
  assert.equal(result.ok, false)
  assert.equal(result.error.code, 'bad-request')
  assert.equal(readFileSync(path.join(dir, 'c.txt'), 'utf8'), 'x\n', '不应写入')
})

test('file/write：参数不合法直接拒绝（eol / bom / text）', async () => {
  const dir = tempDir('dgp-write-bad-')
  writeFileSync(path.join(dir, 'd.txt'), 'x\n', 'utf8')
  const base = { rootPath: dir, path: 'd.txt', text: 'y\n', expectedHash: 'deadbeef' }
  assert.equal((await callRoute('file/write', { ...base, eol: 'CRLF', bom: false })).error.code, 'bad-request')
  assert.equal((await callRoute('file/write', { ...base, eol: 'lf', bom: 'yes' })).error.code, 'bad-request')
  assert.equal((await callRoute('file/write', { ...base, text: 42, eol: 'lf', bom: false })).error.code, 'bad-request')
})

test('file/write：CRLF 文件保存后仍是 CRLF（不制造伪 diff）', async () => {
  const dir = tempDir('dgp-write-crlf-')
  const file = path.join(dir, 'e.txt')
  writeFileSync(file, 'a\r\nb\r\n', 'utf8')
  const read = await callRoute('file/read', { rootPath: dir, path: 'e.txt' })
  assert.equal(read.value.eol, 'crlf', '应识别 CRLF')
  assert.equal(read.value.text, 'a\nb\n', '读出的文本是 LF 归一后的')

  const wrote = await callRoute('file/write', {
    rootPath: dir, path: 'e.txt', text: 'a\nb\nc\n',
    expectedHash: read.value.hash, eol: read.value.eol, bom: read.value.bom
  })
  assert.equal(wrote.ok, true)
  assert.equal(readFileSync(file, 'utf8'), 'a\r\nb\r\nc\r\n', '写回必须还原 CRLF')
})

test('file/write：越界路径拒绝；不存在的文件 → not-found', async () => {
  const dir = tempDir('dgp-write-guard-')
  const escape = await callRoute('file/write', {
    rootPath: dir, path: '../../evil.txt', text: 'x', force: true, eol: 'lf', bom: false
  })
  assert.equal(escape.ok, false)
  assert.equal(escape.error.code, 'outside-root')

  const gitInternal = await callRoute('file/write', {
    rootPath: dir, path: '.git/config', text: 'x', force: true, eol: 'lf', bom: false
  })
  assert.equal(gitInternal.ok, false, '.git 内部路径必须拒绝')

  const missing = await callRoute('file/write', {
    rootPath: dir, path: 'nope.txt', text: 'x', force: true, eol: 'lf', bom: false
  })
  assert.equal(missing.ok, false)
  assert.equal(missing.error.code, 'not-found')
})

/* ------------------------------------------------------------------ */
/* remote/fetch：检测更新（本地 bare 仓库当 origin，全程离线）           */
/* ------------------------------------------------------------------ */

/** 搭一个 origin(bare) + work(clone) 的最小环境。 */
function makeRemoteFixture(name) {
  const root = tempDir(name)
  const origin = path.join(root, 'origin.git')
  const seed = path.join(root, 'seed')
  const work = path.join(root, 'work')
  const git = (cwd, ...args) => execFileSync('git', args, { cwd, encoding: 'utf8', stdio: 'pipe' })

  git(root, 'init', '--bare', '-q', origin)
  git(root, 'init', '-q', '-b', 'main', seed)
  git(seed, 'config', 'user.email', 't@example.com')
  git(seed, 'config', 'user.name', 'test')
  writeFileSync(path.join(seed, 'a.txt'), 'one\n')
  git(seed, 'add', '.')
  git(seed, 'commit', '-qm', 'first')
  git(seed, 'remote', 'add', 'origin', origin)
  git(seed, 'push', '-q', 'origin', 'HEAD:main')
  git(root, 'clone', '-q', '-b', 'main', origin, work)
  return { root, origin, seed, work, git }
}

test('status 带上 remoteUrl（供「打开仓库」用）', async () => {
  const fixture = makeRemoteFixture('dgp-remote-status-')
  const result = await callRoute('status', { rootPath: fixture.work })
  assert.equal(result.ok, true, JSON.stringify(result))
  assert.equal(toPosix(result.value.remoteUrl), toPosix(fixture.origin), 'remoteUrl')
  assert.equal(result.value.branch, 'main', 'branch')
  assert.equal(typeof result.value.head, 'string', 'head 应是短 SHA')
  assert.ok(result.value.head.length <= 12, 'head 应是短形式，实际 ' + result.value.head)
})

test('remote/fetch：远端有新提交 → behind 增加，并返回 fetch 时间', async () => {
  const fixture = makeRemoteFixture('dgp-remote-fetch-')
  const first = await callRoute('remote/fetch', { rootPath: fixture.work })
  assert.equal(first.ok, true, JSON.stringify(first))
  assert.equal(first.value.behind, 0, '刚 clone 时应为 0')
  assert.equal(typeof first.value.fetchedAt, 'number', 'fetchedAt')
  assert.equal(toPosix(first.value.url), toPosix(fixture.origin), 'url')

  // 远端（seed）再推一个提交
  writeFileSync(path.join(fixture.seed, 'b.txt'), 'two\n')
  fixture.git(fixture.seed, 'add', '.')
  fixture.git(fixture.seed, 'commit', '-qm', 'second')
  fixture.git(fixture.seed, 'push', '-q', 'origin', 'HEAD:main')

  const second = await callRoute('remote/fetch', { rootPath: fixture.work })
  assert.equal(second.ok, true, JSON.stringify(second))
  assert.equal(second.value.behind, 1, 'fetch 之后应落后 1 个提交')
})

test('remote/fetch：没有远端 → no-remote（不假装"已是最新"）', async () => {
  const dir = tempDir('dgp-remote-none-')
  execFileSync('git', ['init', '-q'], { cwd: dir })
  const result = await callRoute('remote/fetch', { rootPath: dir })
  assert.equal(result.ok, false)
  assert.equal(result.error.code, 'no-remote')
})

test('remote/fetch：非仓库目录 → not-a-repository', async () => {
  const dir = tempDir('dgp-remote-plain-')
  const result = await callRoute('remote/fetch', { rootPath: dir })
  assert.equal(result.ok, false)
  assert.equal(result.error.code, 'not-a-repository')
})


test('project/resolve：只发现项目自身和一级仓库，跳过深层、依赖和损坏的仓库', async () => {
  const project = tempDir('dgp-scan-')
  const depth1 = makeRepo(path.join(project, 'repo-d1'))
  const vendor = makeRepo(path.join(project, 'vendor'))
  makeRepo(path.join(project, 'group', 'repo-d2'))
  makeRepo(path.join(project, 'a', 'b', 'repo-d3'))
  makeRepo(path.join(project, 'node_modules'))
  const external = makeRepo(path.join(tempDir('dgp-scan-ext-'), 'external-repo'))
  symlinkSync(external, path.join(project, 'linked'), process.platform === 'win32' ? 'junction' : 'dir')
  mkdirSync(path.join(project, 'broken', '.git'), { recursive: true })

  const value = await callOk('project/resolve', { cwd: project })
  const repos = value.roots.filter((root) => root.isGit).map((root) => root.repoRoot)
  assert.equal(repos.length, 3)
  for (const expected of [depth1, vendor, external]) {
    assert.ok(repos.some((root) => eqPath(root, expected)), '缺少仓库：' + expected)
  }
  assert.ok(value.warnings.some((warning) => warning.includes('broken')))
  mkdirSync(path.join(depth1, 'src'))
  const subdirectory = await callOk('project/resolve', { cwd: path.join(depth1, 'src') })
  assert.equal(subdirectory.roots[0].isGit, false, '不向上识别父仓库')
})

test('roots/ignore/set：项目隔离、忽略 gitfile 工作树、立即生效并可恢复', async () => {
  const project = makeRepo(path.join(tempDir('dgp-ignore-'), 'project'))
  const worktree = path.join(project, 'worktree-ai')
  execFileSync('git', ['worktree', 'add', '-q', '--detach', worktree], { cwd: project })
  const similar = makeRepo(path.join(project, 'worktree-ai-keep'))
  const ignoredBroken = path.join(project, 'broken')
  mkdirSync(path.join(ignoredBroken, '.git'), { recursive: true })

  const before = await callOk('project/resolve', { cwd: project })
  assert.ok(before.roots.some((root) => eqPath(root.path, worktree)))
  const saved = await callOk('roots/ignore/set', { projectRoot: project, paths: ['./worktree-ai/', ignoredBroken] })
  assert.equal(saved.ignoredPaths.length, 2)
  assert.ok(!saved.roots.some((root) => eqPath(root.path, worktree)))
  assert.ok(saved.roots.some((root) => eqPath(root.path, similar)), '同名前缀不能误伤')
  assert.ok(!saved.warnings.some((warning) => warning.includes('broken')), '忽略目录不探测 Git')
  const reread = await callOk('project/resolve', { cwd: project })
  assert.deepEqual(reread.ignoredPaths, saved.ignoredPaths)
  const invalid = await callFail('roots/ignore/set', { projectRoot: project, paths: [' '] })
  assert.equal(invalid.code, 'bad-request')
  assert.deepEqual((await callOk('project/resolve', { cwd: project })).ignoredPaths, saved.ignoredPaths)
  assert.deepEqual((await callOk('project/resolve', { cwd: worktree })).ignoredPaths, [])
  const restored = await callOk('roots/ignore/set', { projectRoot: project, paths: [] })
  assert.deepEqual(restored.ignoredPaths, [])
  assert.ok(restored.roots.some((root) => eqPath(root.path, worktree)))

  await callOk('roots/add', { projectRoot: project, path: worktree })
  const ignoredWithExtra = await callOk('roots/ignore/set', { projectRoot: project, paths: ['worktree-ai'] })
  assert.ok(ignoredWithExtra.roots.some((root) => root.kind === 'extra' && eqPath(root.path, worktree)))
})

test('外部根：存规范化路径，联接写法添加/移除都命中同一条记录', async () => {
  // 不变量：add 与 remove 都先把路径规范化（realpath），因此联接写法、8.3 短名、
  // 真实路径指向同一个目录时，永远是同一条记录 —— 不会留下删不掉的僵尸根。
  const realRepo = makeRepo(path.join(tempDir('dgp-link-'), 'real-repo'))
  const linkPath = path.join(tempDir('dgp-link-home-'), 'linked-repo')
  symlinkSync(realRepo, linkPath, process.platform === 'win32' ? 'junction' : 'dir')

  await callOk('roots/add', { projectRoot: FIXTURE, path: linkPath })

  const stored = (await config.listExtras(FIXTURE)).filter((item) => eqPath(item, linkPath))
  assert.equal(stored.length, 1, '应只有一条外部根记录')
  assert.equal(stored[0], toPosix(realpathSync.native(realRepo)), '入库键应是规范化后的真实路径，实际 ' + stored[0])

  const listed = await callOk('project/resolve', { cwd: FIXTURE })
  const extra = listed.roots.find((root) => root.kind === 'extra')
  assert.ok(extra, '应出现 extra 根')
  assert.equal(extra.isGit, true, '联接指向真实仓库，应识别为仓库')
  assert.equal(extra.path, toPosix(realpathSync.native(realRepo)), '展示路径也是规范化后的真实路径')

  // 同一路径重复添加不产生第二条
  await callOk('roots/add', { projectRoot: FIXTURE, path: linkPath })
  assert.equal((await config.listExtras(FIXTURE)).length, 1)

  // 用同一路径移除：必须命中并清空
  const after = await callOk('roots/remove', { projectRoot: FIXTURE, path: linkPath })
  assert.deepEqual(after.roots.filter((root) => root.kind === 'extra'), [], '移除后不应再有外部根')
  assert.deepEqual(await config.listExtras(FIXTURE), [], '配置里也必须清干净')
})

test('外部根：只认这个目录自身 —— 不向上找祖先仓库、不向下扫子仓库', async () => {
  const repo = makeRepo(path.join(tempDir('dgp-extra-scope-'), 'outer'))

  // 1) 加仓库里的子目录：不能悄悄换成上层仓库，直接拒绝
  const subDir = path.join(repo, 'src')
  mkdirSync(subDir, { recursive: true })
  const failed = await callFail('roots/add', { projectRoot: FIXTURE, path: subDir })
  assert.equal(failed.code, 'not-a-repository', '子目录不是仓库根，必须拒绝')
  assert.match(failed.message, /缺少 \.git/, '错误要说明原因：' + failed.message)

  // 2) 外部根内部还有嵌套仓库：只列外部根这一条，不扫描它的子仓库
  const nested = makeRepo(path.join(repo, 'packages', 'inner'))
  assert.ok(nested)
  const added = await callOk('roots/add', { projectRoot: FIXTURE, path: repo })
  const extras = added.roots.filter((root) => root.kind === 'extra' && eqPath(root.path, repo))
  assert.equal(extras.length, 1, '只应有外部根自身那一条')
  assert.equal(extras[0].path, repoPath(repo))
  assert.equal(
    added.roots.filter((root) => root.kind === 'discovered' && eqPath(root.path, nested)).length,
    0,
    '外部根内部不应被扫描出子仓库'
  )

  await callOk('roots/remove', { projectRoot: FIXTURE, path: repo })
})

test('branches/list：区分本地 / 仅远程 / 两边都有，并给出 ahead-behind', async () => {
  const dir = makeRepo(path.join(tempDir('dgp-branches-'), 'repo'))
  const git = (...args) => execFileSync('git', args, { cwd: dir, stdio: 'pipe' })
  const bare = path.join(tempDir('dgp-branches-origin-'), 'origin.git')
  execFileSync('git', ['init', '--bare', '-q', bare], { stdio: 'pipe' })
  git('remote', 'add', 'origin', bare)
  git('push', '-q', '-u', 'origin', 'main')

  // 只在本地存在的分支
  git('branch', 'local-only')
  // 只在远程存在的分支：推到 origin 后删掉本地
  git('branch', 'remote-only')
  git('push', '-q', 'origin', 'remote-only')
  git('branch', '-D', 'remote-only')
  // main 领先 origin/main 1 个提交
  writeFileSync(path.join(dir, 'ahead.txt'), 'a\n')
  git('add', '-A')
  git('commit', '-qm', 'ahead one')

  const listed = await callOk('branches/list', { rootPath: dir })
  const main = listed.branches.find((branch) => branch.name === 'main')
  assert.equal(main.local, true)
  assert.equal(main.current, true, '当前分支')
  assert.equal(main.remote, 'origin', 'origin 有同名分支')
  assert.equal(main.upstream, 'origin/main')
  assert.equal(main.ahead, 1, '领先 1 个提交')
  assert.equal(main.behind, 0)

  const localOnly = listed.branches.find((branch) => branch.name === 'local-only')
  assert.equal(localOnly.local, true)
  assert.equal(localOnly.remote, null, '远端没有同名分支 → 远程标志是暗的')

  const remoteOnly = listed.branches.filter((branch) => branch.local === false)
  assert.deepEqual(remoteOnly.map((branch) => branch.name), ['remote-only'], '只有远程的分支')
  assert.equal(remoteOnly[0].remote, 'origin')
  assert.equal(listed.current, 'main')
})

test('branches/track：把仅远程的分支建成本地跟踪分支；同名已存在则拒绝', async () => {
  const dir = makeRepo(path.join(tempDir('dgp-track-'), 'repo'))
  const git = (...args) => execFileSync('git', args, { cwd: dir, stdio: 'pipe' })
  const bare = path.join(tempDir('dgp-track-origin-'), 'origin.git')
  execFileSync('git', ['init', '--bare', '-q', bare], { stdio: 'pipe' })
  git('remote', 'add', 'origin', bare)
  git('push', '-q', '-u', 'origin', 'main')
  git('branch', 'feature/x')
  git('push', '-q', 'origin', 'feature/x')
  git('branch', '-D', 'feature/x')

  const tracked = await callOk('branch/track', { rootPath: dir, remote: 'origin', name: 'feature/x' })
  assert.equal(tracked.branch, 'feature/x', '应切到新建的本地分支')
  assert.equal(tracked.upstream, 'origin/feature/x', '并建立跟踪关系')

  const listed = await callOk('branches/list', { rootPath: dir })
  const local = listed.branches.find((branch) => branch.name === 'feature/x' && branch.local === true)
  assert.ok(local, '本地分支应出现')
  assert.equal(local.current, true)
  assert.equal(local.remote, 'origin', '本地有了，远程标志也应是亮的')
  assert.equal(listed.branches.some((branch) => branch.local === false), false, '都建成本地了，就不该再有「只有远程」的行')

  const again = await callRoute('branch/track', { rootPath: dir, remote: 'origin', name: 'feature/x' })
  assert.equal(again.ok, false)
  assert.equal(again.error.code, 'branch-exists')
})

test('index/stage：未暂存点加号进入已暂存，已暂存点减号回到未暂存', async () => {
  const dir = makeRepo(path.join(tempDir('dgp-stage-'), 'repo'))
  // hello.txt 已在初始提交里：改它的内容才是「未暂存」；fresh.txt 是全新文件，走未跟踪
  writeFileSync(path.join(dir, 'hello.txt'), 'changed\n')
  writeFileSync(path.join(dir, 'fresh.txt'), 'new\n')

  const before = await callOk('status', { rootPath: dir })
  const note = before.files.find((file) => file.path === 'hello.txt')
  const fresh = before.files.find((file) => file.path === 'fresh.txt')
  assert.equal(note.unstaged, true, '改动应在未暂存')
  assert.equal(note.staged, false)
  assert.equal(fresh.untracked, true, '新文件应是未跟踪')

  const staged = await callOk('index/stage', { rootPath: dir, path: 'hello.txt', action: 'stage' })
  assert.deepEqual(staged, { path: 'hello.txt', action: 'stage' })
  await callOk('index/stage', { rootPath: dir, path: 'fresh.txt', action: 'stage' })

  const middle = await callOk('status', { rootPath: dir })
  const noteStaged = middle.files.find((file) => file.path === 'hello.txt')
  const freshStaged = middle.files.find((file) => file.path === 'fresh.txt')
  assert.equal(noteStaged.staged, true, '加号之后应进入已暂存')
  assert.equal(noteStaged.unstaged, false, '整文件暂存后不应再留在未暂存')
  assert.equal(freshStaged.staged, true, '未跟踪文件暂存后应进入已暂存')
  assert.equal(freshStaged.untracked, false)

  const unstaged = await callOk('index/stage', { rootPath: dir, path: 'hello.txt', action: 'unstage' })
  assert.equal(unstaged.action, 'unstage')
  const after = await callOk('status', { rootPath: dir })
  const noteBack = after.files.find((file) => file.path === 'hello.txt')
  assert.equal(noteBack.staged, false, '减号之后应离开已暂存')
  assert.equal(noteBack.unstaged, true, '取消暂存应回到未暂存，工作区内容保留')
})

test('ignore 路由：探测跟踪后仅移除索引，保留本地并刷新缓存', async () => {
  const dir = makeRepo(path.join(tempDir('dgp-ignore-route-'), 'repo'))
  writeFileSync(path.join(dir, 'hello.txt'), 'local changed\n')
  await callOk('status', { rootPath: dir })
  const probe = await callOk('ignore/probe', { rootPath: dir, path: 'hello.txt' })
  assert.equal(probe.tracked, true)
  const result = await callOk('ignore/add', { rootPath: dir, path: 'hello.txt', stopTracking: true })
  assert.equal(result.stoppedTracking, true)
  assert.equal(readFileSync(path.join(dir, 'hello.txt'), 'utf8'), 'local changed\n')
  assert.ok(readFileSync(path.join(dir, '.gitignore'), 'utf8').includes('/hello.txt'))
  const status = await callOk('status', { rootPath: dir })
  assert.ok(status.files.some((file) => file.path === '.gitignore'), '写规则后status缓存必须失效')
  assert.ok(status.files.some((file) => file.path === 'hello.txt' && file.staged), '停止跟踪应显示待提交删除')
})

test('index/discard：已跟踪文件的未暂存改动退回索引，工作区回到提交里的内容', async () => {
  const dir = makeRepo(path.join(tempDir('dgp-discard-'), 'repo'))
  writeFileSync(path.join(dir, 'hello.txt'), 'changed\n')

  const reverted = await callOk('index/discard', { rootPath: dir, path: 'hello.txt' })
  assert.deepEqual(reverted, { path: 'hello.txt', action: 'discard', kind: 'reverted' })
  assert.equal(readFileSync(path.join(dir, 'hello.txt'), 'utf8'), 'hello\n', '工作区应回到索引里的内容')
  const status = await callOk('status', { rootPath: dir })
  assert.equal(status.files.length, 0, '退回后不应再有任何改动')
})

test('index/discard：既有已暂存又有未暂存时只退工作区那一半，索引不动', async () => {
  const dir = makeRepo(path.join(tempDir('dgp-discard-half-'), 'repo'))
  writeFileSync(path.join(dir, 'hello.txt'), 'staged\n')
  await callOk('index/stage', { rootPath: dir, path: 'hello.txt', action: 'stage' })
  writeFileSync(path.join(dir, 'hello.txt'), 'worktree\n')

  const before = await callOk('status', { rootPath: dir })
  const mixed = before.files.find((file) => file.path === 'hello.txt')
  assert.equal(mixed.staged, true, '前提：已暂存')
  assert.equal(mixed.unstaged, true, '前提：工作区也有改动')

  await callOk('index/discard', { rootPath: dir, path: 'hello.txt' })
  assert.equal(readFileSync(path.join(dir, 'hello.txt'), 'utf8'), 'staged\n', '工作区回到索引（已暂存的内容）')
  const after = await callOk('status', { rootPath: dir })
  const kept = after.files.find((file) => file.path === 'hello.txt')
  assert.equal(kept.staged, true, '已暂存的那一半必须保留')
  assert.equal(kept.unstaged, false, '未暂存的那一半应被退回')
})

test('index/discard：未跟踪文件被删除 —— 它没有 HEAD 版本可回，退回就是让它不存在', async () => {
  const dir = makeRepo(path.join(tempDir('dgp-discard-untracked-'), 'repo'))
  writeFileSync(path.join(dir, 'fresh.txt'), 'new\n')

  const result = await callOk('index/discard', { rootPath: dir, path: 'fresh.txt' })
  assert.deepEqual(result, { path: 'fresh.txt', action: 'discard', kind: 'deleted' })
  assert.equal(existsSync(path.join(dir, 'fresh.txt')), false, '未跟踪文件应从磁盘上消失')
  const status = await callOk('status', { rootPath: dir })
  assert.equal(status.files.length, 0, '删掉之后不应再有改动')
})

test('index/discard：非法路径与 .git 内部路径直接拒绝，不动工作区', async () => {
  const dir = makeRepo(path.join(tempDir('dgp-discard-guard-'), 'repo'))
  writeFileSync(path.join(dir, 'hello.txt'), 'changed\n')
  for (const bad of ['../outside.txt', '.git/config', '/abs.txt', '-evil', 'a//b', '']) {
    const result = await callRoute('index/discard', { rootPath: dir, path: bad })
    assert.equal(result.ok, false, '应拒绝：' + JSON.stringify(bad) + ' → ' + JSON.stringify(result))
  }
  assert.equal(readFileSync(path.join(dir, 'hello.txt'), 'utf8'), 'changed\n', '被拒绝的请求不能动工作区')
})

test('index/stage：非法路径与非法动作直接拒绝，不改索引', async () => {  const dir = makeRepo(path.join(tempDir('dgp-stage-guard-'), 'repo'))
  for (const bad of ['../outside.txt', '.git/config', '/abs.txt', '-evil', 'a//b', '']) {
    const result = await callRoute('index/stage', { rootPath: dir, path: bad, action: 'stage' })
    assert.equal(result.ok, false, '应拒绝：' + JSON.stringify(bad) + ' → ' + JSON.stringify(result))
  }
  const wrong = await callRoute('index/stage', { rootPath: dir, path: 'hello.txt', action: 'commit' })
  assert.equal(wrong.ok, false)
  assert.equal(wrong.error.code, 'bad-request')

  const status = await callOk('status', { rootPath: dir })
  assert.equal(status.files.length, 0, '拒绝的请求不能改动索引')
})

test('index/stage-group：未暂存整组暂存、已暂存整组取消', async () => {
  const dir = makeRepo(path.join(tempDir('dgp-stage-group-'), 'repo'))
  writeFileSync(path.join(dir, 'hello.txt'), 'changed\n')
  writeFileSync(path.join(dir, 'fresh.txt'), 'new\n')

  await callOk('index/stage-group', { rootPath: dir, scope: 'stage-unstaged' })
  const afterTracked = await callOk('status', { rootPath: dir })
  const hello = afterTracked.files.find((file) => file.path === 'hello.txt')
  const fresh = afterTracked.files.find((file) => file.path === 'fresh.txt')
  assert.equal(hello.staged, true, '已跟踪改动应整组进入已暂存')
  assert.equal(fresh.untracked, true, '暂存未暂存组不应连带未跟踪文件')

  await callOk('index/stage-group', { rootPath: dir, scope: 'stage-untracked' })
  const afterAll = await callOk('status', { rootPath: dir })
  assert.equal(afterAll.files.every((file) => file.staged === true), true, '未跟踪文件应整组进入已暂存')

  await callOk('index/stage-group', { rootPath: dir, scope: 'unstage' })
  const cleared = await callOk('status', { rootPath: dir })
  assert.equal(cleared.files.every((file) => file.staged !== true), true, '取消暂存后不应再有已暂存文件')
  assert.equal(cleared.files.find((file) => file.path === 'hello.txt').unstaged, true, '工作区改动还在')
})

test('index/stage-group：stage-untracked 只加未跟踪文件，stage-all 两者都加', async () => {
  // 不变量：每个 scope 的作用范围必须和那一组里到底有什么一致。
  // 分开模式里「未跟踪」组只该加新文件；合并模式里「未暂存」组两者都有，才用 stage-all。
  const dir = makeRepo(path.join(tempDir('dgp-stage-scope-'), 'repo'))
  writeFileSync(path.join(dir, 'hello.txt'), 'changed\n')   // 已跟踪改动
  writeFileSync(path.join(dir, 'fresh.txt'), 'new\n')       // 未跟踪

  await callOk('index/stage-group', { rootPath: dir, scope: 'stage-untracked' })
  const afterUntracked = await callOk('status', { rootPath: dir })
  const fresh = afterUntracked.files.find((file) => file.path === 'fresh.txt')
  const hello = afterUntracked.files.find((file) => file.path === 'hello.txt')
  assert.equal(fresh.staged, true, '未跟踪文件应进入已暂存')
  assert.equal(hello.staged, false, 'stage-untracked 不该连带已跟踪改动')
  assert.equal(hello.unstaged, true, '已跟踪改动仍留在未暂存')

  await callOk('index/stage-group', { rootPath: dir, scope: 'stage-all' })
  const afterAll = await callOk('status', { rootPath: dir })
  assert.equal(afterAll.files.every((file) => file.staged === true), true, 'stage-all 之后不该还有未暂存内容')
})

test('commit：pre-commit hook 失败时把 hook 的输出报出来，不是只说退出码', async () => {
  // 曾经的表现：git 把原因写在 stdout，而错误只取了 stderr，用户只看到「以退出码 1 结束」。
  const dir = makeRepo(path.join(tempDir('dgp-commit-hook-'), 'repo'))
  writeFileSync(path.join(dir, 'hello.txt'), 'changed\n')
  const hook = path.join(dir, '.git', 'hooks', 'pre-commit')
  mkdirSync(path.dirname(hook), { recursive: true })
  writeFileSync(hook, '#!/bin/sh\necho "pre-commit: lint failed"\nexit 1\n', 'utf8')
  try {
    chmodSync(hook, 0o755)
  } catch {
    /* Windows 上一般不需要可执行位 */
  }

  const failed = await callRoute('commit', { rootPath: dir, message: 'feat: x' })
  assert.equal(failed.ok, false, 'hook 失败时提交必须失败')
  assert.match(failed.error.message, /lint failed/, '错误里要带 hook 的输出：' + JSON.stringify(failed.error))
  assert.doesNotMatch(failed.error.message, /以退出码/, '不该只剩一句退出码')
})

test('commit：有未解决冲突时明确报 unmerged，而不是让 git 用退出码 1 失败', async () => {
  const dir = makeRepo(path.join(tempDir('dgp-commit-unmerged-'), 'repo'))
  const git = (...args) => execFileSync('git', args, { cwd: dir, stdio: 'pipe' })
  git('checkout', '-q', '-b', 'other')
  writeFileSync(path.join(dir, 'hello.txt'), 'other\n')
  git('commit', '-qam', 'other')
  git('checkout', '-q', 'main')
  writeFileSync(path.join(dir, 'hello.txt'), 'main\n')
  git('commit', '-qam', 'main')
  assert.throws(() => git('merge', 'other'), '合并应产生冲突')

  const failed = await callRoute('commit', { rootPath: dir, message: 'feat: merge' })
  assert.equal(failed.ok, false)
  assert.equal(failed.error.code, 'unmerged')
})

test('branches/list 与 branch/switch：列出本地分支、切换后当前分支跟着变', async () => {
  const dir = makeRepo(path.join(tempDir('dgp-branch-'), 'repo'))
  const git = (...args) => execFileSync('git', args, { cwd: dir, stdio: 'pipe' })
  git('branch', 'feature')

  const listed = await callOk('branches/list', { rootPath: dir })
  const names = listed.branches.map((branch) => branch.name)
  assert.ok(names.includes('main') && names.includes('feature'), '应列出全部本地分支：' + names.join(','))
  assert.equal(listed.branches.find((branch) => branch.name === 'main').current, true, '当前分支要标出来')
  assert.equal(listed.branches[0].name, 'main', '当前分支排最前')

  const switched = await callOk('branch/switch', { rootPath: dir, name: 'feature' })
  assert.equal(switched.branch, 'feature')

  const after = await callOk('branches/list', { rootPath: dir })
  assert.equal(after.branches.find((branch) => branch.name === 'feature').current, true)
  assert.equal(after.branches.find((branch) => branch.name === 'main').current, false)

  const bad = await callRoute('branch/switch', { rootPath: dir, name: 'has space' })
  assert.equal(bad.ok, false, '非法分支名必须拒绝')
  assert.equal(bad.error.code, 'bad-branch')
})

/* ---------------------------------------------- 创建分支（携带未提交改动） */

/** 在 dir 里执行 git，返回去空白后的 stdout。 */
function gitOf(dir) {
  const run = (...args) => execFileSync('git', args, { cwd: dir, stdio: 'pipe' }).toString('utf8')
  return run
}

/** 建一个「main 与 dev 在 hello.txt 上分叉」的仓库：返 {dir, git, devSha}。 */
function divergedRepo(prefix) {
  const dir = makeRepo(path.join(tempDir(prefix), 'repo'))
  const git = gitOf(dir)
  git('checkout', '-q', '-b', 'dev')
  writeFileSync(path.join(dir, 'hello.txt'), 'dev\n')
  writeFileSync(path.join(dir, 'dev-only.txt'), 'dev only\n')
  git('add', '-A')
  git('commit', '-q', '-m', 'dev change')
  git('checkout', '-q', 'main')
  return { dir, git, devSha: git('rev-parse', 'dev').trim() }
}

test('branch/create：从当前 HEAD 建并切换，未提交改动原样跟随（不 stash、不提交）', async () => {
  const dir = makeRepo(path.join(tempDir('dgp-create-follow-'), 'repo'))
  const git = gitOf(dir)
  // 能脏的都脏上：未暂存修改 / 已暂存修改 / 未暂存删除 / 已暂存新文件 / 未跟踪文件
  writeFileSync(path.join(dir, 'again.txt'), 'base\n')
  writeFileSync(path.join(dir, 'bye.txt'), 'bye\n')
  git('add', '-A')
  git('commit', '-q', '-m', 'add again and bye')
  writeFileSync(path.join(dir, 'hello.txt'), 'local edit\n')
  writeFileSync(path.join(dir, 'again.txt'), 'staged edit\n')
  git('add', 'again.txt')
  writeFileSync(path.join(dir, 'staged-new.txt'), 'new\n')
  git('add', 'staged-new.txt')
  writeFileSync(path.join(dir, 'untracked.txt'), 'untracked\n')
  rmSync(path.join(dir, 'bye.txt'))

  const beforeHead = git('rev-parse', 'HEAD').trim()
  const beforeStatus = git('status', '--porcelain=v1')
  const beforeCached = git('diff', '--cached', '--stat')
  const beforeWork = git('diff', '--stat')

  const created = await callOk('branch/create', {
    rootPath: dir, name: 'feature/x', base: 'HEAD', checkout: true
  })

  assert.equal(created.branch, 'feature/x', '创建后应停在新分支上')
  assert.equal(created.switched, true)
  assert.equal(created.previousBranch, 'main')
  assert.equal(created.base.kind, 'head')
  assert.deepEqual(created.carried, { total: 5, staged: 2, unstaged: 2, untracked: 1, conflicted: 0 })
  assert.equal(git('branch', '--show-current').trim(), 'feature/x')
  assert.equal(git('rev-parse', 'HEAD').trim(), beforeHead, '新分支指向原 HEAD，不产生新提交')
  assert.equal(git('status', '--porcelain=v1'), beforeStatus, 'status 必须逐字节一致')
  assert.equal(git('diff', '--cached', '--stat'), beforeCached, '暂存区必须一致')
  assert.equal(git('diff', '--stat'), beforeWork, '工作区必须一致')
  assert.equal(git('stash', 'list'), '', '不应产生 stash（从 HEAD 建根本不需要）')
})

test('branch/create：checkout=false 只建分支，HEAD 与工作区都不动', async () => {
  const dir = makeRepo(path.join(tempDir('dgp-create-only-'), 'repo'))
  const git = gitOf(dir)
  writeFileSync(path.join(dir, 'hello.txt'), 'dirty\n')

  const created = await callOk('branch/create', {
    rootPath: dir, name: 'only/ref', base: 'HEAD', checkout: false
  })

  assert.equal(created.switched, false)
  assert.equal(created.branch, 'main', '不切换，仍停在 main')
  assert.equal(git('branch', '--show-current').trim(), 'main')
  assert.equal(git('status', '--porcelain=v1'), ' M hello.txt\n', '工作区不动')
  assert.equal(git('rev-parse', 'only/ref').trim(), git('rev-parse', 'main').trim(), '分支指向 HEAD')
})

test('branch/create：跨基准无重叠时由 git 把改动带过去，且不设上游', async () => {
  const { dir, git, devSha } = divergedRepo('dgp-create-move-')
  writeFileSync(path.join(dir, 'local-only.txt'), 'mine\n')   // 与 dev 的差异无交集

  const created = await callOk('branch/create', {
    rootPath: dir, name: 'feature/from-dev', base: 'dev', checkout: true
  })

  assert.equal(created.base.kind, 'local')
  assert.equal(git('rev-parse', 'HEAD').trim(), devSha, 'HEAD 应落在 base 上')
  assert.equal(git('status', '--porcelain=v1'), '?? local-only.txt\n', '改动跟着过去了')
  // --no-track：跨基准创建不把 dev 设成上游（否则 push.default=simple 会卡住）
  let upstream = null
  try {
    upstream = execFileSync('git', ['rev-parse', '--abbrev-ref', 'feature/from-dev@{upstream}'], {
      cwd: dir, stdio: 'pipe'
    }).toString('utf8').trim()
  } catch {
    upstream = null
  }
  assert.equal(upstream, null, '跨基准创建不应设置上游')
})

test('branch/create：跨基准撞车时拒绝、列出文件、什么都不改', async () => {
  const { dir, git } = divergedRepo('dgp-create-block-')
  writeFileSync(path.join(dir, 'hello.txt'), 'local edit\n')
  writeFileSync(path.join(dir, 'dev-only.txt'), 'untracked collision\n')
  const beforeStatus = git('status', '--porcelain=v1')

  const blocked = await callRoute('branch/create', {
    rootPath: dir, name: 'feature/from-dev', base: 'dev', checkout: true
  })

  assert.equal(blocked.ok, false)
  assert.equal(blocked.error.code, 'would-overwrite')
  assert.deepEqual(blocked.error.details.tracked, ['hello.txt'], '已跟踪的撞车文件')
  assert.deepEqual(blocked.error.details.untracked, ['dev-only.txt'], '未跟踪的撞车文件')
  assert.equal(blocked.error.details.base, 'dev')
  assert.match(blocked.error.message, /改为从当前分支创建/, '要给出零风险出口')
  assert.equal(git('status', '--porcelain=v1'), beforeStatus, '拒绝时仓库状态必须原样')
  assert.equal(git('branch', '--show-current').trim(), 'main')
  assert.equal(git('stash', 'list'), '', '不应产生 stash')
})

test('branch/create：撞车后的两个出口都能成功（从当前分支 / 只建分支）', async () => {
  const { dir, git, devSha } = divergedRepo('dgp-create-exits-')
  writeFileSync(path.join(dir, 'hello.txt'), 'local edit\n')

  // 出口一：改为从当前分支创建 —— 改动零风险跟随
  const fromHead = await callOk('branch/create', {
    rootPath: dir, name: 'feature/here', base: 'HEAD', checkout: true
  })
  assert.equal(fromHead.branch, 'feature/here')
  assert.equal(git('status', '--porcelain=v1'), ' M hello.txt\n', '改动跟到新分支且未提交')
  git('checkout', '-q', 'main')

  // 出口二：只建分支（不切换）—— 分支落在 dev 上，工作区不动
  const only = await callOk('branch/create', {
    rootPath: dir, name: 'feature/there', base: 'dev', checkout: false
  })
  assert.equal(only.switched, false)
  assert.equal(git('branch', '--show-current').trim(), 'main')
  assert.equal(git('rev-parse', 'feature/there').trim(), devSha, '分支指向 base')
  assert.equal(git('status', '--porcelain=v1'), ' M hello.txt\n', '工作区不动')
})

test('branch/create：合并进行中 checkout 被拒（in-progress），只建分支可用', async () => {
  const dir = makeRepo(path.join(tempDir('dgp-create-merge-'), 'repo'))
  const git = gitOf(dir)
  git('checkout', '-q', '-b', 'side')
  writeFileSync(path.join(dir, 'hello.txt'), 'side\n')
  git('commit', '-qam', 'side')
  git('checkout', '-q', 'main')
  writeFileSync(path.join(dir, 'hello.txt'), 'main\n')
  git('commit', '-qam', 'main')
  assert.throws(() => git('merge', 'side'), '需要制造冲突')

  const failed = await callRoute('branch/create', {
    rootPath: dir, name: 'during-merge', base: 'HEAD', checkout: true
  })
  assert.equal(failed.ok, false)
  assert.equal(failed.error.code, 'in-progress')
  assert.match(failed.error.message, /合并/)

  const only = await callOk('branch/create', {
    rootPath: dir, name: 'during-merge', base: 'HEAD', checkout: false
  })
  assert.equal(only.switched, false, '只建分支不受合并限制')
  assert.equal(existsSync(path.join(dir, '.git', 'MERGE_HEAD')), true, '不应打断合并')
})

test('branch/create：空仓库只能创建并切换（unborn）', async () => {
  const dir = path.join(tempDir('dgp-create-unborn-'), 'repo')
  mkdirSync(dir, { recursive: true })
  const git = gitOf(dir)
  git('init', '-q', '-b', 'main')
  git('config', 'user.email', 'test@example.com')
  git('config', 'user.name', 'Test User')

  const failed = await callRoute('branch/create', {
    rootPath: dir, name: 'first', base: 'HEAD', checkout: false
  })
  assert.equal(failed.ok, false, '空仓库里 git branch 没有可指向的对象')
  assert.equal(failed.error.code, 'unborn')

  const created = await callOk('branch/create', { rootPath: dir, name: 'first', base: 'HEAD', checkout: true })
  assert.equal(created.branch, 'first')
  assert.equal(created.head, null, '还没有提交，head 为 null')
})

test('branch/create：入参缺失 / 重名 / 非法名 / base 不存在 分别报错', async () => {
  const dir = makeRepo(path.join(tempDir('dgp-create-errors-'), 'repo'))
  const git = gitOf(dir)

  for (const field of ['name', 'base', 'checkout']) {
    const payload = { rootPath: dir, name: 'x', base: 'HEAD', checkout: true }
    delete payload[field]
    const missing = await callRoute('branch/create', payload)
    assert.equal(missing.ok, false, `缺 ${field} 必须拒绝`)
    assert.equal(missing.error.code, 'bad-request')
  }
  const badCheckout = await callRoute('branch/create', { rootPath: dir, name: 'x', base: 'HEAD', checkout: 'yes' })
  assert.equal(badCheckout.error.code, 'bad-request', 'checkout 必须是布尔值')

  const duplicate = await callRoute('branch/create', { rootPath: dir, name: 'main', base: 'HEAD', checkout: true })
  assert.equal(duplicate.error.code, 'branch-exists', '已有分支不能被新建覆盖')
  assert.equal(git('branch', '--show-current').trim(), 'main', '失败后仍停在原分支')

  const badName = await callRoute('branch/create', { rootPath: dir, name: 'has space', base: 'HEAD', checkout: true })
  assert.equal(badName.error.code, 'bad-branch')

  const badBase = await callRoute('branch/create', { rootPath: dir, name: 'x', base: 'origin/nope', checkout: true })
  assert.equal(badBase.error.code, 'base-not-found')
  assert.match(badBase.error.message, /origin\/nope/)
})

test('branches/list：一并返回 state（HEAD / 进行中操作 / 脏计数）', async () => {
  const dir = makeRepo(path.join(tempDir('dgp-branches-state-'), 'repo'))
  const git = gitOf(dir)
  writeFileSync(path.join(dir, 'hello.txt'), 'dirty\n')
  writeFileSync(path.join(dir, 'untracked.txt'), 'u\n')

  const clean = await callOk('branches/list', { rootPath: dir })
  assert.equal(clean.state.unborn, false)
  assert.equal(clean.state.detached, false)
  assert.equal(clean.state.inProgress, null)
  assert.equal(typeof clean.state.head, 'string')
  assert.deepEqual(clean.state.dirty, { total: 2, staged: 0, unstaged: 1, untracked: 1, conflicted: 0 })
  assert.equal(clean.current, 'main')

  // 游离 HEAD：current 为 null、detached 为 true
  git('checkout', '-q', '--detach', 'HEAD')
  const detached = await callOk('branches/list', { rootPath: dir })
  assert.equal(detached.state.detached, true)
  assert.equal(detached.current, null)
})


test('branch/switch：改动会被覆盖时由 git 拒绝，错误原样上抛且不丢改动', async () => {
  const dir = makeRepo(path.join(tempDir('dgp-branch-dirty-'), 'repo'))
  const git = (...args) => execFileSync('git', args, { cwd: dir, stdio: 'pipe' })
  git('checkout', '-q', '-b', 'other')
  writeFileSync(path.join(dir, 'hello.txt'), 'other\n')
  git('commit', '-qam', 'other changes hello')
  git('checkout', '-q', 'main')
  writeFileSync(path.join(dir, 'hello.txt'), 'dirty\n') // 未提交、且与 other 冲突

  const failed = await callRoute('branch/switch', { rootPath: dir, name: 'other' })
  assert.equal(failed.ok, false, '会被覆盖时必须失败')
  assert.match(failed.error.message, /overwritten|local changes/i, '要带 git 的原话：' + failed.error.message)
  // 与 VS Code 的默认行为一致：不自动 stash、不 force，改动还在原处
  assert.equal(readFileSync(path.join(dir, 'hello.txt'), 'utf8'), 'dirty\n', '未提交的改动不能被悄悄丢掉')
})

test('branch/delete：删除非当前分支成功；当前分支 / 不存在 / 未合并（及 force）分别给明确错误码', async () => {
  const dir = makeRepo(path.join(tempDir('dgp-branch-delete-'), 'repo'))
  const git = (...args) => execFileSync('git', args, { cwd: dir, stdio: 'pipe' })
  git('branch', 'topic')

  // 成功：删掉一个已合并、非当前的分支
  const deleted = await callOk('branch/delete', { rootPath: dir, name: 'topic' })
  assert.deepEqual(deleted, { name: 'topic', deleted: true, forced: false })
  assert.equal(git('branch', '--list', 'topic').toString('utf8').trim(), '', '分支应真的没了')

  // 当前分支不能删
  const current = await callFail('branch/delete', { rootPath: dir, name: 'main' })
  assert.equal(current.code, 'current-branch')
  assert.match(current.message, /当前分支不能删除/)

  // 不存在的分支有独立错误码（而不是一段 git 原文）
  const missing = await callFail('branch/delete', { rootPath: dir, name: 'no-such-branch' })
  assert.equal(missing.code, 'branch-not-found')

  // 非法名字由 git check-ref-format 判定
  const bad = await callFail('branch/delete', { rootPath: dir, name: 'has space' })
  assert.equal(bad.code, 'bad-branch')

  // 未合并分支：默认 -d 拒绝，并提示可用强制删除
  git('switch', '-q', '-c', 'unmerged')
  writeFileSync(path.join(dir, 'unmerged.txt'), 'x\n')
  git('add', '-A')
  git('commit', '-qm', 'unmerged work')
  git('switch', '-q', 'main')

  const unmerged = await callFail('branch/delete', { rootPath: dir, name: 'unmerged' })
  assert.equal(unmerged.code, 'branch-unmerged')
  assert.match(unmerged.message, /强制删除/, '要提示可以用强制删除：' + unmerged.message)
  assert.equal(git('branch', '--list', 'unmerged').toString('utf8').trim(), 'unmerged', '默认删除失败后分支必须还在')

  // force=true 才用 -D
  const forced = await callOk('branch/delete', { rootPath: dir, name: 'unmerged', force: true })
  assert.deepEqual(forced, { name: 'unmerged', deleted: true, forced: true })
  assert.equal(git('branch', '--list', 'unmerged').toString('utf8').trim(), '', 'force 时应真的删掉')
})

test('mergeBranches：本地+远端合成，当前/默认/排序/领先落后/远端更新/上游丢失都算对', async () => {
  const { mergeBranches } = await import('../host/branches.js')
  const merged = mergeBranches({
    remote: {
      branches: [
        { name: 'main', sha: 'sha-main', protected: false },
        { name: 'dev', sha: 'sha-dev-new', protected: true },
        { name: 'feature/x', sha: 'sha-fx', protected: false },
        { name: 'docs', sha: 'sha-docs', protected: false }
      ],
      truncated: false
    },
    tracking: [
      { name: 'main', sha: 'sha-main' },
      { name: 'dev', sha: 'sha-dev-old' },
      { name: 'feature/x', sha: 'sha-fx' }
    ],
    local: {
      branches: [
        { name: 'dev', current: true, upstream: 'origin/dev', ahead: 2, behind: 1, upstreamGone: false },
        { name: 'main', current: false, upstream: 'origin/main', ahead: 0, behind: 0, upstreamGone: false },
        { name: 'feature/x', current: false, upstream: 'origin/feature/x', ahead: 0, behind: 0, upstreamGone: false },
        { name: 'local-only', current: false, upstream: null, ahead: 0, behind: 0, upstreamGone: false },
        { name: 'stale', current: false, upstream: 'origin/stale-remote', ahead: 0, behind: 0, upstreamGone: true }
      ],
      current: 'dev',
      detached: false
    },
    defaultBranch: 'main'
  })

  assert.equal(merged.remoteKnown, true)
  assert.equal(merged.localKnown, true)
  assert.equal(merged.truncated, false)
  assert.deepEqual(
    merged.branches.map((branch) => branch.name),
    ['dev', 'main', 'feature/x', 'local-only', 'stale', 'docs'],
    '排序：当前 → 默认 → 本地+远端 → 仅本地 → 仅远端'
  )

  const byName = new Map(merged.branches.map((branch) => [branch.name, branch]))
  const dev = byName.get('dev')
  assert.equal(dev.current, true, '当前分支以 HEAD（local.current）为准')
  assert.equal(dev.default, false)
  assert.equal(dev.local, true)
  assert.equal(dev.remote, true)
  assert.equal(dev.protected, true, 'protected 只认远端给的标记')
  assert.equal(dev.remoteSha, 'sha-dev-new')
  assert.equal(dev.upstream, 'origin/dev')
  assert.equal(dev.ahead, 2)
  assert.equal(dev.behind, 1)
  assert.equal(dev.upstreamMissing, false, '上游还在远端名单里')
  assert.equal(dev.remoteUpdated, true, '远端 sha 与本地 origin/dev 跟踪引用不同 = 还没 fetch')

  const main = byName.get('main')
  assert.equal(main.default, true)
  assert.equal(main.current, false)
  assert.equal(main.remoteUpdated, false, '跟踪引用与远端 sha 一致')

  const feature = byName.get('feature/x')
  assert.equal(feature.local, true)
  assert.equal(feature.remote, true)
  assert.equal(feature.protected, false)
  assert.equal(feature.remoteUpdated, false)

  const localOnly = byName.get('local-only')
  assert.equal(localOnly.local, true)
  assert.equal(localOnly.remote, false, '远端已知但没有这个名字 → 确定没有')
  assert.equal(localOnly.remoteSha, null)
  assert.equal(localOnly.upstream, null)
  assert.equal(localOnly.upstreamMissing, false)

  const stale = byName.get('stale')
  assert.equal(stale.remote, false)
  assert.equal(stale.upstreamGone, true, '本地 upstream:track 的 gone 原样沿用')
  assert.equal(stale.upstreamMissing, true, '上游分支名不在远端名单里 = 远端已删')

  const docs = byName.get('docs')
  assert.equal(docs.local, false)
  assert.equal(docs.remote, true)
  assert.equal(docs.ahead, 0)
  assert.equal(docs.upstream, null)
  assert.equal(docs.remoteUpdated, false)

  assert.deepEqual(merged.counts, { total: 6, local: 5, remoteOnly: 1, localOnly: 2 })
})

test('mergeBranches：远端没读到时只有本地行，remote 是 null（未知）而不是 false', async () => {
  const { mergeBranches } = await import('../host/branches.js')
  const merged = mergeBranches({
    remote: null,
    tracking: [],
    local: {
      branches: [
        { name: 'main', current: true, upstream: 'origin/main', ahead: 3, behind: 0, upstreamGone: false },
        { name: 'topic', current: false, upstream: null, ahead: 0, behind: 0, upstreamGone: false }
      ],
      current: 'main',
      detached: false
    },
    defaultBranch: ''
  })

  assert.equal(merged.remoteKnown, false)
  assert.equal(merged.localKnown, true)
  assert.equal(merged.truncated, false)
  assert.deepEqual(merged.branches.map((branch) => branch.name), ['main', 'topic'])
  for (const branch of merged.branches) {
    assert.equal(branch.remote, null, '远端未知时为 null，而不是 false')
    assert.equal(branch.remoteSha, null)
    assert.equal(branch.upstreamMissing, false, '远端未知时无法判断上游是否丢失')
    assert.equal(branch.remoteUpdated, false)
    assert.equal(branch.protected, false)
  }
  assert.deepEqual(merged.counts, { total: 2, local: 2, remoteOnly: 0, localOnly: 0 },
    '远端未知时不算「仅远程」，也不把 remote=null 算成「仅本地」')
})

test('mergeBranches：本地没克隆时只有远端行，truncated 透传，本地状态全空', async () => {
  const { mergeBranches } = await import('../host/branches.js')
  const merged = mergeBranches({
    remote: {
      branches: [
        { name: 'dev', sha: 'sha-dev', protected: false },
        { name: 'main', sha: 'sha-main', protected: true }
      ],
      truncated: true
    },
    tracking: [],
    local: null,
    defaultBranch: 'main'
  })

  assert.equal(merged.localKnown, false)
  assert.equal(merged.remoteKnown, true)
  assert.equal(merged.truncated, true, '远端分页到上限时 truncated 照实返回')
  assert.deepEqual(merged.branches.map((branch) => [branch.name, branch.default]),
    [['main', true], ['dev', false]], '默认分支排最前')
  for (const branch of merged.branches) {
    assert.equal(branch.local, false)
    assert.equal(branch.current, false, '没有本地仓库就不可能选中当前分支')
    assert.equal(branch.remote, true)
    assert.equal(branch.upstream, null)
    assert.equal(branch.ahead, 0)
    assert.equal(branch.behind, 0)
  }
  assert.equal(merged.branches.find((branch) => branch.name === 'main').protected, true)
  assert.deepEqual(merged.counts, { total: 2, local: 0, remoteOnly: 2, localOnly: 0 })
})

test('mergeBranches：游离 HEAD 时没有任何行是当前分支（即使旧快照里 current 还是 true）', async () => {
  const { mergeBranches } = await import('../host/branches.js')
  const merged = mergeBranches({
    remote: { branches: [{ name: 'main', sha: 's1', protected: false }], truncated: false },
    tracking: [],
    local: {
      branches: [{ name: 'main', current: true, upstream: null, ahead: 0, behind: 0, upstreamGone: false }],
      current: 'main',
      detached: true
    },
    defaultBranch: 'main'
  })
  assert.equal(merged.branches.length, 1)
  assert.equal(merged.branches[0].current, false, '游离 HEAD 不属于任何分支')
  assert.equal(merged.branches[0].default, true)
  assert.equal(merged.branches[0].local, true)
})

test('mergeBranches：listBranches 里「仅远端」的合成条目不能被算成本地分支', async () => {
  const { mergeBranches } = await import('../host/branches.js')
  const merged = mergeBranches({
    remote: {
      branches: [{ name: 'main', sha: 's1', protected: false }, { name: 'feat', sha: 's2', protected: false }],
      truncated: false
    },
    tracking: [{ name: 'feat', sha: 's2' }],
    // listBranches 会把「只有远端」的分支也合成一条（local:false），这里模拟那个返回形状
    local: {
      branches: [
        { name: 'main', local: true, current: true, remote: 'origin', upstream: 'origin/main', ahead: 0, behind: 0, upstreamGone: false },
        { name: 'feat', local: false, current: false, remote: 'origin', upstream: null, ahead: 0, behind: 0, upstreamGone: false }
      ],
      current: 'main',
      detached: false
    },
    defaultBranch: 'main'
  })
  const feat = merged.branches.find((branch) => branch.name === 'feat')
  assert.equal(feat.local, false, '仅远端的条目不能被算成本地分支')
  assert.equal(feat.remote, true)
  assert.equal(feat.current, false)
  assert.equal(merged.counts.local, 1, '本地分支数只算真正的本地分支')
  assert.equal(merged.counts.remoteOnly, 1)
  assert.equal(merged.counts.localOnly, 0)
})

test('remote/branches：远端读不到时只记 failures，本地分支照常合成（端点仍是成功信封）', async () => {
  const dir = makeRepo(path.join(tempDir('dgp-remote-branches-'), 'repo'))
  const git = (...args) => execFileSync('git', args, { cwd: dir, stdio: 'pipe' })
  git('remote', 'add', 'origin', 'https://github.com/alice/app.git')
  git('branch', 'topic')

  // 没有账号 / 没有网络：远端那段必然失败，但端点必须成功返回本地视图
  const value = await callOk('remote/branches', {
    accountId: 'github:nobody',
    fullName: 'alice/app',
    rootPaths: [dir]
  })
  assert.equal(value.accountId, 'github:nobody')
  assert.equal(value.fullName, 'alice/app')
  assert.equal(value.remoteKnown, false, '远端读不到 → remoteKnown=false')
  assert.equal(value.localKnown, true, '本地仓库命中 → localKnown=true')
  assert.equal(value.provider, 'github', '远端失败时 provider 用 accountId 前缀')
  assert.equal(value.htmlUrl, '')
  assert.equal(value.defaultBranch, '')
  assert.ok(eqPath(value.local.rootPath, dir), '要带上命中的本地仓库根：' + value.local.rootPath)
  assert.equal(value.local.current, 'main')
  assert.equal(value.local.detached, false)
  assert.ok(
    value.failures.some((item) => item.section === 'remote'),
    '远端失败要记进 failures：' + JSON.stringify(value.failures)
  )
  assert.ok(value.failures.every((item) => typeof item.message === 'string' && item.message !== ''))

  const main = value.branches.find((branch) => branch.name === 'main')
  assert.equal(main.current, true)
  assert.equal(main.remote, null, '远端未知时 remote 是 null')
  assert.equal(value.branches.find((branch) => branch.name === 'topic').local, true)
  assert.equal(value.branches.length, 2)
  assert.deepEqual(value.counts, { total: 2, local: 2, remoteOnly: 0, localOnly: 0 })

  // 入参缺失仍然是 bad-request（只有取数失败才被兜住）
  const missing = await callFail('remote/branches', { fullName: 'alice/app' })
  assert.equal(missing.code, 'bad-request')
})

test('roots/hide 与 roots/unhide：可隐藏包含主仓库在内的任意仓库，不修改 Git', async () => {
  const dir = makeRepo(path.join(tempDir('dgp-hide-'), 'repo'))
  const nested = path.join(dir, 'nested')
  mkdirSync(nested, { recursive: true })
  const nestedGit = (...args) => execFileSync('git', args, { cwd: nested, stdio: 'pipe' })
  nestedGit('init', '-q', '-b', 'main')
  nestedGit('config', 'user.email', 'nested@example.com')
  nestedGit('config', 'user.name', 'Nested')
  writeFileSync(path.join(nested, 'a.txt'), 'a\n')
  nestedGit('add', '-A')
  nestedGit('commit', '-q', '-m', 'nested init')

  const before = await callOk('project/resolve', { cwd: dir })
  const nestedRoot = before.roots.find((root) => root.kind === 'discovered')
  assert.ok(nestedRoot !== undefined, '应先发现子仓库：' + JSON.stringify(before.roots.map((root) => root.kind)))
  assert.equal(nestedRoot.hidden, false, '默认不隐藏')
  assert.equal(before.roots.find((root) => root.kind === 'primary').hidden, false, 'primary 默认不隐藏')

  const hidden = await callOk('roots/hide', { projectRoot: dir, path: nestedRoot.path })
  assert.equal(hidden.roots.find((root) => root.kind === 'discovered').hidden, true, '隐藏后带 hidden 标记')
  assert.equal(existsSync(path.join(nested, '.git')), true, '隐藏不能动仓库本身')

  const again = await callOk('project/resolve', { cwd: dir })
  assert.equal(again.roots.find((root) => root.kind === 'discovered').hidden, true, '隐藏状态要持久化')

  const restored = await callOk('roots/unhide', { projectRoot: dir, path: nestedRoot.path })
  assert.equal(restored.roots.find((root) => root.kind === 'discovered').hidden, false, '取消隐藏后回到列表')

  const primaryHidden = await callOk('roots/hide', { projectRoot: dir, path: dir })
  assert.equal(primaryHidden.roots.find((root) => root.kind === 'primary').hidden, true)
  assert.equal(existsSync(path.join(dir, '.git')), true)
  const primaryAgain = await callOk('project/resolve', { cwd: dir })
  assert.equal(primaryAgain.roots.find((root) => root.kind === 'primary').hidden, true)
  const primaryRestored = await callOk('roots/unhide', { projectRoot: dir, path: dir })
  assert.equal(primaryRestored.roots.find((root) => root.kind === 'primary').hidden, false)
})

test('commitDiffText：有暂存看暂存；没有则看工作区并带上未跟踪文件清单', async () => {
  const gitHost = await import('../host/git.js')
  const dir = makeRepo(path.join(tempDir('dgp-commit-diff-'), 'repo'))

  assert.equal(await gitHost.commitDiffText(dir), null, '干净仓库没有可生成的差异')

  // 只有未跟踪文件也要有内容：git diff 不显示它们，必须显式列出来
  writeFileSync(path.join(dir, 'brand-new.txt'), 'hello\n')
  const onlyUntracked = await gitHost.commitDiffText(dir)
  assert.equal(onlyUntracked.source, 'unstaged')
  assert.match(onlyUntracked.text, /brand-new\.txt/, '未跟踪文件应出现在文本里：' + onlyUntracked.text)

  // 有已跟踪改动时也一并带上
  writeFileSync(path.join(dir, 'hello.txt'), 'changed\n')
  const mixed = await gitHost.commitDiffText(dir)
  assert.match(mixed.text, /hello\.txt/, '已跟踪改动应在文本里')
  assert.match(mixed.text, /brand-new\.txt/, '未跟踪文件也应在文本里')

  // 一旦有暂存内容，就只看暂存（优先用暂存的）
  await callOk('index/stage', { rootPath: dir, path: 'hello.txt', action: 'stage' })
  const staged = await gitHost.commitDiffText(dir)
  assert.equal(staged.source, 'staged')
  assert.match(staged.text, /hello\.txt/)
  assert.doesNotMatch(staged.text, /brand-new\.txt/, '有暂存时不应混入未跟踪文件')
})

test('commit：有暂存只提交暂存；没有暂存就把全部改动暂存后提交', async () => {
  const dir = makeRepo(path.join(tempDir('dgp-commit-'), 'repo'))

  // 完全没有改动：明确告诉调用方没有可提交的东西
  const clean = await callRoute('commit', { rootPath: dir, message: 'nothing to see' })
  assert.equal(clean.ok, false, '工作区干净时提交必须失败')
  assert.equal(clean.error.code, 'nothing-to-commit')

  const blank = await callRoute('commit', { rootPath: dir, message: '   ' })
  assert.equal(blank.ok, false)
  assert.equal(blank.error.code, 'bad-request')

  // 只有未暂存改动：自动全部暂存（含未跟踪）再提交
  writeFileSync(path.join(dir, 'hello.txt'), 'changed\n')
  writeFileSync(path.join(dir, 'fresh.txt'), 'new\n')
  const smart = await callOk('commit', { rootPath: dir, message: 'update hello\n\nwhy: test' })
  assert.equal(typeof smart.head, 'string', '应返回新提交的短 SHA')
  assert.equal(smart.includedUnstaged, true, '这次提交是自己把未暂存改动加进来的')
  assert.equal(smart.subject, 'update hello', '返回首行主题')

  const afterSmart = await callOk('status', { rootPath: dir })
  assert.equal(afterSmart.files.length, 0, '全部改动都应被提交走：' + JSON.stringify(afterSmart.files))
})

test('commit：还没有第一个提交时也能创建初始提交', async () => {
  const dir = tempDir('dgp-commit-initial-')
  const git = (...args) => execFileSync('git', args, { cwd: dir, stdio: 'pipe' })
  git('init', '-q', '-b', 'main')
  git('config', 'user.email', 'test@example.com')
  git('config', 'user.name', 'Test User')
  writeFileSync(path.join(dir, 'first.txt'), 'hello\n')

  const result = await callOk('commit', { rootPath: dir, message: 'init' })
  assert.equal(result.includedUnstaged, true, '初始提交同样是先暂存再提交')
  const after = await callOk('status', { rootPath: dir })
  assert.equal(after.files.length, 0, '提交后工作区应干净')
  assert.equal(typeof after.head, 'string', '应能读出新的 HEAD')
})

test('commit：已有暂存内容时只提交暂存，未暂存的改动留在工作区', async () => {
  const dir = makeRepo(path.join(tempDir('dgp-commit-staged-'), 'repo'))
  writeFileSync(path.join(dir, 'hello.txt'), 'changed\n')
  writeFileSync(path.join(dir, 'fresh.txt'), 'new\n')

  await callOk('index/stage', { rootPath: dir, path: 'hello.txt', action: 'stage' })
  const committed = await callOk('commit', { rootPath: dir, message: 'update hello' })
  assert.equal(committed.includedUnstaged, false, '这次提交用的是已暂存内容')

  const after = await callOk('status', { rootPath: dir })
  assert.equal(after.files.find((file) => file.path === 'hello.txt'), undefined, '已提交的文件应离开变更列表')
  assert.equal(after.files.find((file) => file.path === 'fresh.txt').untracked, true, '未暂存的文件不应被提交带走')
})

/* --------------------------------------------------- 提交说明生成（llm 服务） */

/** 一个最小的 llm 服务替身：只实现本插件用到的那四个方法。 */
function fakeLlm(overrides = {}) {
  const seen = { calls: [], options: null }
  const service = {
    // 契约：provider 路由是 { id, name }（dsh-llm 的 providerInfo）
    listProviders: () => overrides.providers ?? [{ id: 'p1', name: 'P1' }, { id: 'p2', name: 'P2' }],
    listModels: async (provider) => {
      if (overrides.listModels !== undefined) return overrides.listModels(provider)
      // 契约：模型记录一定有非空的 provider/id/name（llm 运行时校验并重建过）
      return provider === 'p1'
        ? [{ provider: 'p1', id: 'm1', name: 'Model One' }, { provider: 'p1', id: 'm2', name: 'Model Two' }]
        : [{ provider: 'p2', id: 'm3', name: 'Model Three' }]
    },
    resolveModelInfo: async (provider, model) => ({ provider, id: model,
      ...(overrides.modelInfo ?? { reasoning: { efforts: [{ id: 'off', name: 'Off' }, { id: 'low', name: 'Low' }, { id: 'high', name: 'High' }], defaultEffort: 'high' } }) }),
    prepareCall: async (config, signal, configure) => {
      seen.calls.push(config)
      const info = await service.resolveModelInfo(config.provider, config.model)
      return {
        config: { ...configure(config, info), provider: config.provider, model: config.model },
        stream: (options) => {
          seen.options = options
          if (overrides.stream !== undefined) return overrides.stream(options)
          return (async function* generate() {
            if (overrides.chunks !== undefined) {
              for (const chunk of overrides.chunks) yield chunk
              return
            }
            yield { type: 'text-delta', text: '  feat: 生成说明  ' }
            yield { type: 'text-delta', text: '\n\n- 原因' }
            yield { type: 'finish', reason: { kind: 'stop' } }
          })()
        }
      }
    }
  }
  return { service, seen }
}

const models = await import('../host/models.js')
const modelErrors = await import('../host/model-errors.js')

test('模型错误翻译：余额不足给「去充值 / 换模型」，并保留原始错误与 request_id', () => {
  const raw = 'Insufficient Balance (request_id: b5166035-314c-464a-9eb9-9e3cfd39e354)'
  const text = modelErrors.describeModelFailure(raw, 'deepseek-account/deepseek-flash')
  assert.match(text, /余额不足/, '要说清是余额问题：' + text)
  assert.match(text, /充值/, '要给出下一步：' + text)
  assert.match(text, /换一个可用模型/, '还要给「换模型」这条出口：' + text)
  assert.match(text, /deepseek-account\/deepseek-flash/, '带上出问题的模型：' + text)
  assert.match(text, /Insufficient Balance/, '原始错误要保留，方便排查：' + text)
  assert.match(text, /request_id/, '上游给的 request_id 不能被抹掉：' + text)
})

test('模型错误翻译：密钥 / 限流 / 模型不存在 / 上下文超限 / 断网各有对应说法', () => {
  const target = 'p1/m1'
  const cases = [
    ['401 Unauthorized: invalid api key', /密钥无效或已过期/],
    ['429 Too Many Requests: rate limit exceeded', /限流/],
    ['404 model not found: gpt-nope', /模型不存在/],
    ['This model\'s maximum context length is 128000 tokens', /上下文上限/],
    ['connect ECONNREFUSED 127.0.0.1:11434', /连不上模型服务/]
  ]
  for (const [raw, pattern] of cases) {
    const text = modelErrors.describeModelFailure(raw, target)
    assert.match(text, pattern, '「' + raw + '」应翻成可读原因，实际：' + text)
    assert.match(text, /p1\/m1/, '每个提示都带模型：' + text)
    assert.ok(text.includes(raw), '保留原始错误：' + text)
  }
})

test('模型错误翻译：认不出的错误也要说清是哪个模型、原文是什么', () => {
  const text = modelErrors.describeModelFailure('weird upstream failure 42', 'p2/m3')
  assert.match(text, /模型服务返回了错误/, text)
  assert.match(text, /p2\/m3/, text)
  assert.match(text, /weird upstream failure 42/, text)
})

test('generateCommitMessage：余额不足时抛出的是人话，不是上游原文', async () => {
  const { service } = fakeLlm({
    chunks: [
      { type: 'text-delta', text: '' },
      { type: 'finish', reason: { kind: 'error', failure: { message: 'Insufficient Balance (request_id: abc123)' } } }
    ]
  })
  await assert.rejects(
    () => models.generateCommitMessage(service, { provider: 'p1', model: 'm1' }, 'diff'),
    (error) => {
      assert.equal(error.code, 'model-failed')
      assert.match(error.message, /余额不足/)
      assert.match(error.message, /充值/)
      assert.match(error.message, /Insufficient Balance/, '原文要留着')
      assert.ok(!/^模型返回了错误/.test(error.message), '不要再把「模型返回了错误（provider/model）」当开头')
      return true
    }
  )
})

test('models.listModels：目录来自 llm 服务，provider/模型名都取到', async () => {
  const { service } = fakeLlm()
  const catalog = await models.listModels(service)
  assert.deepEqual(catalog.failed, [])
  assert.deepEqual(catalog.models.map((item) => item.ref), ['p1/m1', 'p1/m2', 'p2/m3'])
  assert.equal(catalog.models[0].providerLabel, 'P1', 'provider 名来自路由的 name')
  assert.equal(catalog.models[0].modelLabel, 'Model One', '模型名来自记录本身')
  assert.equal(catalog.models[1].modelLabel, 'Model Two')
  assert.equal(catalog.models[0].reasoning.supported, true)
  assert.equal(catalog.models[0].reasoning.toggleable, true)
  assert.deepEqual(catalog.models[0].reasoning.efforts.map((effort) => effort.id), ['off', 'low', 'high'])
  assert.equal(catalog.models[0].reasoning.defaultEffort, 'high')
})

test('models.listModels：provider 路由缺 id/name 是契约违背，直接报错而不是跳过', async () => {
  const { service } = fakeLlm({ providers: [{ id: 'p1', name: 'P1' }, { provider: 'p2' }] })
  await assert.rejects(
    () => models.listModels(service),
    (error) => error.code === 'bad-provider' && /p2/.test(error.message)
  )
})

test('models.listModels：单个 provider 失败要报出来，不能吞掉也不能拖垮其它 provider', async () => {
  const { service } = fakeLlm({
    listModels: (provider) => {
      if (provider === 'p1') throw new Error('api key 没配')
      return [{ id: 'm3' }]
    }
  })
  const catalog = await models.listModels(service)
  assert.deepEqual(catalog.models.map((item) => item.ref), ['p2/m3'], '其它 provider 照常列出')
  assert.equal(catalog.failed.length, 1)
  assert.equal(catalog.failed[0].provider, 'p1')
  assert.match(catalog.failed[0].message, /api key/)
})

test('models.listModels：没有 llm 服务时给 no-llm', async () => {
  await assert.rejects(() => models.listModels(null), (error) => error.code === 'no-llm')
})

test('models.parseRef：按第一个斜杠切开，非法输入返回 null', () => {
  assert.deepEqual(models.parseRef('p1/m1'), { provider: 'p1', model: 'm1' })
  assert.deepEqual(models.parseRef('p1/a/b'), { provider: 'p1', model: 'a/b' })
  assert.equal(models.parseRef('m1'), null)
  assert.equal(models.parseRef('/m1'), null)
  assert.equal(models.parseRef('p1/'), null)
  assert.equal(models.parseRef(null), null)
})

test('models.generateCommitMessage：拼 text-delta 得到说明，并把 diff 与 system 传下去', async () => {
  const { service, seen } = fakeLlm()
  const result = await models.generateCommitMessage(service, { provider: 'p1', model: 'm1' }, 'diff --git a/x b/x')
  assert.equal(result.message, 'feat: 生成说明  \n\n- 原因', '文本按块拼接并去掉首尾空白')
  assert.equal(result.model, 'p1/m1')
  assert.equal(seen.options.messages[0].role, 'user')
  assert.equal(seen.options.messages[0].content[0].text, 'diff --git a/x b/x')
  assert.match(seen.options.system, /提交说明/)
  assert.equal(seen.calls[0].maxTokens > 0, true, '要带输出上限')
})

test('提交生成：默认 OFF 使用 off；开启后传实际 effort，默认不会回落 off', async () => {
  const { service, seen } = fakeLlm({ modelInfo: { reasoning: { efforts: [
    { id: 'off', name: 'Off' }, { id: 'low', name: 'Low' }, { id: 'max', name: 'Max' }
  ], defaultEffort: 'off' } } })
  const pair = { provider: 'p1', model: 'm1' }
  await models.generateCommitMessage(service, pair, 'diff')
  assert.equal(seen.options.reasoningEffort, 'off')
  assert.equal(seen.options.maxTokens, 1024)
  await models.generateCommitMessage(service, pair, 'diff', { commitThinking: true, commitReasoningEffort: 'max' })
  assert.equal(seen.options.reasoningEffort, 'max')
  assert.equal(seen.options.maxTokens, 16384)
  await models.generateCommitMessage(service, pair, 'diff', { commitThinking: true })
  assert.equal(seen.options.reasoningEffort, 'low')
  await assert.rejects(() => models.generateCommitMessage(service, pair, 'diff', { commitThinking: true, commitReasoningEffort: 'high' }), (e) => e.code === 'bad-request')
  const required = fakeLlm({ modelInfo: { reasoning: { efforts: [{ id: 'low', name: 'Low' }] } } })
  await assert.rejects(() => models.generateCommitMessage(required.service, pair, 'diff'), (e) => e.code === 'bad-request' && /无法关闭思考/.test(e.message))
  const absent = fakeLlm({ modelInfo: {} })
  await models.generateCommitMessage(absent.service, pair, 'diff')
  assert.equal(absent.seen.options.reasoningEffort, undefined)
})

test('models.generateCommitMessage：finish 是错误时抛 model-failed，不返回半截文本', async () => {
  const { service } = fakeLlm({
    chunks: [
      { type: 'text-delta', text: '半截' },
      { type: 'finish', reason: { kind: 'error', failure: { message: '额度不足' } } }
    ]
  })
  await assert.rejects(
    () => models.generateCommitMessage(service, { provider: 'p1', model: 'm1' }, 'diff'),
    (error) => error.code === 'model-failed' && /额度不足/.test(error.message)
  )
})

test('models.generateCommitMessage：模型没吐文本时抛 model-failed', async () => {
  const { service } = fakeLlm({ chunks: [{ type: 'finish', reason: { kind: 'stop' } }] })
  await assert.rejects(
    () => models.generateCommitMessage(service, { provider: 'p1', model: 'm1' }, 'diff'),
    (error) => error.code === 'model-failed'
  )
})

test('models.generateCommitMessage：被 max-tokens 截断时报 model-truncated，而不是「没有文本」', async () => {
  const { service } = fakeLlm({
    chunks: [
      { type: 'text-delta', text: 'feat: 半截' },
      { type: 'finish', reason: { kind: 'max-tokens' } }
    ]
  })
  await assert.rejects(
    () => models.generateCommitMessage(service, { provider: 'p1', model: 'm1' }, 'diff'),
    (error) => error.code === 'model-truncated' && /1024/.test(error.message)
  )
})

test('models.generateCommitMessage：输出上限留够，不被推理吃掉', async () => {
  const { service, seen } = fakeLlm()
  await models.generateCommitMessage(service, { provider: 'p1', model: 'm1' }, 'diff')
  assert.equal(seen.calls[0].maxTokens >= 1024, true, 'maxTokens 太小会让推理型模型返回空文本：' + seen.calls[0].maxTokens)
})

test('models.generateCommitMessage：模型没有推理档位时不动 controls', async () => {
  const { service } = fakeLlm({ modelInfo: {} })
  const result = await models.generateCommitMessage(service, { provider: 'p1', model: 'm1' }, 'diff')
  assert.equal(result.message.includes('feat'), true)
})

test('models.generateCommitMessage：provider 一直不回时按 timeout 结束，不无限挂', async () => {
  const { service } = fakeLlm({
    stream: (options) => (async function* hang() {
      await new Promise((resolve, reject) => {
        if (options.signal !== undefined && options.signal.aborted === true) {
          reject(new Error('aborted'))
          return
        }
        options.signal?.addEventListener('abort', () => reject(new Error('aborted')), { once: true })
      })
    })()
  })
  await assert.rejects(
    () => models.generateCommitMessage(service, { provider: 'p1', model: 'm1' }, 'diff', { timeoutMs: 30 }),
    (error) => error.code === 'timeout' && /秒内没有返回/.test(error.message)
  )
})

test('models.generateCommitMessage：provider 抛异常时把原因和模型都写进 message', async () => {
  const { service } = fakeLlm({
    stream: () => (async function* boom() {
      throw new Error('connect ECONNREFUSED')
    })()
  })
  await assert.rejects(
    () => models.generateCommitMessage(service, { provider: 'p1', model: 'm1' }, 'diff'),
    (error) => error.code === 'model-failed' && /ECONNREFUSED/.test(error.message) && /p1\/m1/.test(error.message)
  )
})

test('models.generateCommitMessage：模型不在目录里时抛 unknown-model', async () => {
  const { service } = fakeLlm()
  await assert.rejects(
    () => models.generateCommitMessage(service, { provider: 'p1', model: 'nope' }, 'diff'),
    (error) => error.code === 'unknown-model'
  )
})

test('models 设置：结构不对就是坏配置，不静默当成「未设置」', async () => {
  const file = models.settingsPath()
  mkdirSync(path.dirname(file), { recursive: true })

  writeFileSync(file, JSON.stringify({ version: 1, commitModel: { provider: 'p1' } }), 'utf8')
  await assert.rejects(() => models.readSettings(), (error) => error.code === 'bad-config')

  writeFileSync(file, JSON.stringify({ commitThinking: 'false' }), 'utf8')
  await assert.rejects(() => models.readSettings(), (error) => error.code === 'bad-config')
  writeFileSync(file, JSON.stringify({ commitReasoningEffort: [] }), 'utf8')
  await assert.rejects(() => models.readSettings(), (error) => error.code === 'bad-config')

  writeFileSync(file, '[]', 'utf8')
  await assert.rejects(() => models.readSettings(), (error) => error.code === 'bad-config')

  writeFileSync(file, '{oops', 'utf8')
  await assert.rejects(() => models.readSettings(), (error) => error.code === 'bad-config')

  await models.writeSettings({ commitModel: null }) // 还原成合法状态，避免影响后续用例
})

test('models 设置：存的是 provider/model 对，读回来一致，null 表示清空', async () => {
  assert.equal((await models.readSettings()).commitModel, null, '没有设置文件时是 null')
  assert.equal((await models.readSettings()).reviewModel, null, '审阅模型同样默认为 null')
  assert.equal((await models.readSettings()).commitThinking, false)
  assert.equal((await models.readSettings()).commitReasoningEffort, null)
  await Promise.all([models.writeSettings({ commitThinking: true }), models.writeSettings({ commitReasoningEffort: 'high' })])
  assert.equal((await models.readSettings()).commitThinking, true)
  assert.equal((await models.readSettings()).commitReasoningEffort, 'high')
  await models.writeSettings({ commitThinking: false, commitReasoningEffort: null })

  await models.writeSettings({ commitModel: { provider: 'p1', model: 'm1' } })
  assert.deepEqual((await models.readSettings()).commitModel, { provider: 'p1', model: 'm1' })

  // 只改审阅模型：提交说明模型不能被抹掉
  await models.writeSettings({ reviewModel: { provider: 'p2', model: 'm2' } })
  const both = await models.readSettings()
  assert.deepEqual(both.commitModel, { provider: 'p1', model: 'm1' }, '另一个模型必须保留')
  assert.deepEqual(both.reviewModel, { provider: 'p2', model: 'm2' })

  await models.writeSettings({ commitModel: null })
  assert.equal((await models.readSettings()).commitModel, null)
  await models.writeSettings({ reviewModel: null })
  assert.equal((await models.readSettings()).reviewModel, null)
})

test('apply 注入 llm 后：models/list 走真实 llm，settings/set 校验模型存在', async () => {
  // 全新模块实例：llmService 是模块级引用，不能与该文件顶部的 apply 混用
  const fresh = await import('../index.js?llm-probe')
  const freshRoutes = new Map()
  const llm = fakeLlm().service
  const ctx = {
    connection: {
      fetch: {
        register(route) {
          freshRoutes.set(route.path, route)
          return () => freshRoutes.delete(route.path)
        }
      }
    },
    llm,
    effect(fn) {
      return fn()
    },
    inject(deps, callback) {
      const provided = { connection: ctx.connection, llm: ctx.llm }
      if (!deps.every((dep) => provided[dep] !== undefined)) return
      callback(ctx)
    },
    get() {
      return undefined
    },
    sessions: { get: () => undefined },
    logger: { info() {}, warn() {}, error() {}, debug() {} }
  }
  fresh.apply(ctx)

  const call = async (endpoint, payload) => {
    const route = freshRoutes.get(fresh.routePathOf(endpoint))
    assert.ok(route !== undefined, '没有注册路由: ' + endpoint)
    const request = {
      json: async () => ({ type: 'client-request', rpcId: 'r1', method: 'dsh-git/' + endpoint, payload })
    }
    const body = await (await route.fetch(request)).json()
    return body.result
  }

  const listed = await call('models/list', {})
  assert.equal(listed.ok, true, JSON.stringify(listed))
  assert.deepEqual(listed.value.models.map((model) => model.ref), ['p1/m1', 'p1/m2', 'p2/m3'])

  const bad = await call('settings/set', { commitModel: 'p1/nope' })
  assert.equal(bad.ok, false, '目录里没有的模型必须拒绝')
  assert.equal(bad.error.code, 'unknown-model')

  const good = await call('settings/set', { commitModel: 'p1/m1' })
  assert.equal(good.ok, true, JSON.stringify(good))
  assert.deepEqual(good.value.commitModel, { provider: 'p1', model: 'm1' })
  assert.deepEqual((await call('settings/get', {})).value.commitModel, { provider: 'p1', model: 'm1' })
  assert.equal(good.value.commitThinking, false)
  assert.equal(good.value.commitReasoningEffort, null)
  for (const payload of [{ commitThinking: 'true' }, { commitReasoningEffort: 1 }, { commitReasoningEffort: 'max' }, { commitReasoningEffort: 'off' }]) {
    assert.equal((await call('settings/set', payload)).ok, false, JSON.stringify(payload))
  }
  const thinking = await call('settings/set', { commitThinking: true, commitReasoningEffort: 'high' })
  assert.equal(thinking.ok, true, JSON.stringify(thinking))
  assert.equal((await call('settings/get', {})).value.commitThinking, true)
  assert.equal((await call('settings/get', {})).value.commitReasoningEffort, 'high')
  await call('settings/set', { commitThinking: false, commitReasoningEffort: null })
})

test('未知端点没有路由；畸形 payload 返回错误信封，绝不抛出', async () => {
  // 路由是精确注册的：不存在的 endpoint 压根没有路由（由连接服务回 404）
  assert.equal(routes.get(plugin.routePathOf('nope/nope')), undefined, '未知端点不应有路由')

  const payloads = [undefined, null, 0, '', 'txt', [], { rootPath: {} }, { rootPath: 42, path: [] }]
  for (const payload of payloads) {
    const result = await handler('status', payload)
    assert.equal(typeof result, 'object')
    assert.equal(result.ok, false, '畸形 payload 必须是失败信封：' + JSON.stringify(payload))
  }

  // 路由 fetch 本身不抛
  await assert.doesNotReject(() => handler('diff', { rootPath: FIXTURE, path: null }))
  const bad = await routes.get('/api/dsh-git/diff').fetch({ json: async () => null })
  assert.equal(bad.status, 400, 'null 信封应被拒绝')
})

/* ---------------------------------------------------------------- 执行 */

let passed = 0
let failed = 0
try {
  for (const { name, fn } of tests) {
    try {
      await fn()
      passed += 1
      console.log('  \u2713 ' + name)
    } catch (error) {
      failed += 1
      console.log('  \u2717 ' + name)
      console.log('    ' + String(error?.message ?? error).split('\n').join('\n    '))
    }
  }
} finally {
  for (const dir of cleanupDirs.reverse()) {
    try {
      rmSync(dir, { recursive: true, force: true })
    } catch {
      /* ignore */
    }
  }
  if (PREVIOUS_DSH_HOME === undefined) delete process.env.DSH_HOME
  else process.env.DSH_HOME = PREVIOUS_DSH_HOME
}

console.log(`\n${passed} passed, ${failed} failed`)
process.exit(failed === 0 ? 0 : 1)
