/** 独立真实 Git 同步测试；仅操作系统临时目录中的工作树与本地 bare origin。 */
import assert from 'node:assert/strict'
import { mkdtemp, mkdir, writeFile, readFile, rm } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { test } from 'node:test'
import { GitError, commitIndex, readStatus, runGit, 同步分支 } from '../host/git.js'

const git = async (目录, ...参数) => (await runGit(目录, 参数)).stdout.toString('utf8').trim()
async function 提交(目录, 文件, 内容) {
  await writeFile(path.join(目录, 文件), 内容)
  await git(目录, 'add', '--', 文件)
  await git(目录, 'commit', '-m', 文件)
  return git(目录, 'rev-parse', 'HEAD')
}
async function 场景(t) {
  const 根 = await mkdtemp(path.join(os.tmpdir(), 'dgp-sync-'))
  t.after(() => rm(根, { recursive: true, force: true }))
  const 远端 = path.join(根, 'origin.git')
  const 本地 = path.join(根, 'local')
  const 对端 = path.join(根, 'peer')
  await mkdir(远端)
  await mkdir(本地)
  await git(远端, 'init', '--bare', '-b', 'main')
  await git(本地, 'init', '-b', 'main')
  const 配置 = async (目录) => {
    await git(目录, 'config', 'user.name', 'Sync Test')
    await git(目录, 'config', 'user.email', 'sync@example.invalid')
    await git(目录, 'config', 'commit.gpgsign', 'false')
    await git(目录, 'config', 'core.autocrlf', 'false')
    await git(目录, 'config', 'core.hooksPath', path.join(根, 'no-hooks'))
  }
  await 配置(本地)
  const 基线 = await 提交(本地, 'base.txt', 'base\n')
  await git(本地, 'remote', 'add', 'origin', 远端)
  await git(本地, 'push', '-u', 'origin', 'main')
  await git(根, 'clone', 远端, 对端)
  await 配置(对端)
  return { 根, 远端, 本地, 对端, 基线 }
}
async function 错误断言(目录, code, stage) {
  let 结果
  await assert.rejects(() => 同步分支(目录), (错误) => {
    assert.ok(错误 instanceof GitError)
    assert.equal(错误.code, code)
    assert.equal(错误.details.stage, stage)
    assert.equal(错误.details.pushed, false)
    结果 = 错误
    return true
  })
  return 结果
}
async function 远端不存在(远端, 分支) {
  const 结果 = await runGit(远端, ['show-ref', '--verify', '--quiet', 'refs/heads/' + 分支], { allowFailure: true })
  assert.equal(结果.code, 1)
}

for (const 关系 of ['ahead', 'behind', 'diverged']) {
  test('同步 ' + 关系 + '：保留双方提交并推送同名分支', async (t) => {
    const { 本地, 对端, 远端, 基线 } = await 场景(t)
    const 本地提交 = 关系 !== 'behind' ? await 提交(本地, 'local.txt', 'local\n') : 基线
    const 远端提交 = 关系 !== 'ahead' ? await 提交(对端, 'peer.txt', 'peer\n') : 基线
    if (关系 !== 'ahead') await git(对端, 'push', 'origin', 'main')
    // 用户的 ff-only 配置不能把既定同步策略改成拒绝正常 merge。
    await git(本地, 'config', 'merge.ff', 'only')
    const 结果 = await 同步分支(本地)
    assert.equal(结果.branch, 'main')
    assert.equal(结果.upstream, 'origin/main')
    assert.equal(结果.previousHead, 本地提交)
    assert.equal(结果.merged, true)
    assert.equal(结果.pushed, true)
    assert.equal(typeof 结果.output, 'string')
    const 终点 = await git(本地, 'rev-parse', 'HEAD')
    assert.equal(await git(远端, 'rev-parse', 'refs/heads/main'), 终点)
    await git(本地, 'merge-base', '--is-ancestor', 本地提交, 'HEAD')
    await git(本地, 'merge-base', '--is-ancestor', 远端提交, 'HEAD')
    assert.equal(await git(本地, 'status', '--porcelain'), '')
    if (关系 === 'behind') assert.equal(终点, 远端提交, 'behind 应快进')
    if (关系 === 'ahead') assert.equal(终点, 本地提交, 'ahead 不制造提交')
    if (关系 === 'diverged') {
      assert.deepEqual((await git(本地, 'show', '-s', '--format=%P', 'HEAD')).split(' '), [本地提交, 远端提交])
    }
  })
}

test('合并冲突明确报错，保留冲突和 MERGE_HEAD，远端未被推送', async (t) => {
  const { 本地, 对端, 远端 } = await 场景(t)
  const 本地提交 = await 提交(本地, 'base.txt', 'local\n')
  const 远端提交 = await 提交(对端, 'base.txt', 'peer\n')
  await git(对端, 'push', 'origin', 'main')
  await 错误断言(本地, 'sync-conflict', 'merge')
  assert.notEqual(await git(本地, 'ls-files', '--unmerged'), '')
  assert.equal(await git(本地, 'rev-parse', 'MERGE_HEAD'), 远端提交)
  assert.equal(await git(本地, 'rev-parse', 'HEAD'), 本地提交)
  assert.equal(await git(远端, 'rev-parse', 'main'), 远端提交)
  assert.match(await readFile(path.join(本地, 'base.txt'), 'utf8'), /<<<<<<< HEAD/)
  // 用户已消掉冲突甚至选择与 HEAD 相同内容，也不得擅自完成 merge commit。
  await writeFile(path.join(本地, 'base.txt'), 'local\n')
  await git(本地, 'add', 'base.txt')
  assert.equal(await git(本地, 'status', '--porcelain'), '')
  const 错误 = await 错误断言(本地, 'operation-in-progress', 'preflight')
  assert.equal(错误.details.inProgress, 'merge')
  assert.equal(await git(本地, 'rev-parse', 'HEAD'), 本地提交)
  assert.equal(await git(本地, 'rev-parse', 'MERGE_HEAD'), 远端提交)
  assert.equal((await readStatus(本地)).inProgress, 'merge')
  const 完成 = await commitIndex(本地, 'resolve using local contents')
  assert.equal((await readStatus(本地)).inProgress, null)
  assert.equal(完成.includedUnstaged, false)
  assert.deepEqual((await git(本地, 'show', '-s', '--format=%P', 'HEAD')).split(' '), [本地提交, 远端提交])
  const 同步 = await 同步分支(本地)
  assert.equal(同步.pushed, true)
  assert.equal(await git(远端, 'rev-parse', 'main'), await git(本地, 'rev-parse', 'HEAD'))
})

for (const 类型 of ['unstaged', 'staged', 'untracked']) {
  test('dirty ' + 类型 + ' 在 fetch 前拒绝且不修改任何内容', async (t) => {
    const { 本地, 对端, 远端, 基线 } = await 场景(t)
    const 新远端 = await 提交(对端, 'peer.txt', 'peer\n')
    await git(对端, 'push', 'origin', 'main')
    const 文件 = 类型 === 'untracked' ? 'new.txt' : 'base.txt'
    await writeFile(path.join(本地, 文件), 'dirty\n')
    if (类型 === 'staged') await git(本地, 'add', 文件)
    const 状态 = await git(本地, 'status', '--porcelain=v2')
    const 索引 = await git(本地, 'ls-files', '--stage')
    await 错误断言(本地, 'dirty-worktree', 'preflight')
    assert.equal(await git(本地, 'status', '--porcelain=v2'), 状态)
    assert.equal(await git(本地, 'ls-files', '--stage'), 索引)
    assert.equal(await readFile(path.join(本地, 文件), 'utf8'), 'dirty\n')
    assert.equal(await git(本地, 'rev-parse', 'HEAD'), 基线)
    assert.equal(await git(本地, 'rev-parse', 'refs/remotes/origin/main'), 基线)
    assert.equal(await git(远端, 'rev-parse', 'main'), 新远端)
  })
}

test('无上游首次 push 创建同名分支，之后可重复同步', async (t) => {
  const { 本地, 远端 } = await 场景(t)
  await git(本地, 'switch', '-c', 'feature/first')
  const 新提交 = await 提交(本地, 'first.txt', 'first\n')
  await 远端不存在(远端, 'feature/first')
  const 结果 = await 同步分支(本地)
  assert.equal(结果.merged, false)
  assert.equal(结果.upstream, 'origin/feature/first')
  assert.equal(await git(远端, 'rev-parse', 'refs/heads/feature/first'), 新提交)
  assert.equal((await 同步分支(本地)).pushed, true)
})

for (const 已有上游 of [true, false]) {
  test('远端删除不重建（上游配置 ' + 已有上游 + '）', async (t) => {
    const { 本地, 对端, 远端 } = await 场景(t)
    await git(本地, 'switch', '-c', 'feature/deleted')
    await 提交(本地, 'deleted.txt', 'kept locally\n')
    await git(本地, 'push', ...(已有上游 ? ['-u'] : []), 'origin', 'feature/deleted')
    await git(对端, 'push', 'origin', '--delete', 'feature/deleted')
    if (已有上游) await git(本地, 'fetch', 'origin', '--prune') // 引用已 prune 仍可识别。
    const 原提交 = await git(本地, 'rev-parse', 'HEAD')
    await 错误断言(本地, 'remote-deleted', 'fetch')
    await 远端不存在(远端, 'feature/deleted')
    assert.equal(await git(本地, 'rev-parse', 'HEAD'), 原提交)
    assert.equal(await git(本地, 'status', '--porcelain'), '')
  })
}

test('push 拒绝时明确本地已合并，保留原始失败与合并结果且不重试', async (t) => {
  const { 本地, 对端, 远端 } = await 场景(t)
  const 本地提交 = await 提交(本地, 'local.txt', 'local\n')
  const 远端提交 = await 提交(对端, 'peer.txt', 'peer\n')
  await git(对端, 'push', 'origin', 'main')
  // 真实 bare 接收策略拒绝，不依赖 mock 或本地 hooks。
  await git(远端, 'config', 'receive.denyCurrentBranch', 'refuse')
  await git(远端, 'config', 'core.bare', 'false')
  const 错误 = await 错误断言(本地, 'git-failed', 'push')
  assert.equal(错误.details.merged, true)
  assert.match(错误.message, /本地提交及合并结果已保留.*远端核验未指向本次提交/)
  assert.match(错误.message, /branch is currently checked out/)
  assert.deepEqual(错误.details.args, ['push', '-u', 'origin', (await git(本地, 'rev-parse', 'HEAD')) + ':refs/heads/main'])
  assert.equal(错误.details.code, 1)
  await git(本地, 'merge-base', '--is-ancestor', 本地提交, 'HEAD')
  await git(本地, 'merge-base', '--is-ancestor', 远端提交, 'HEAD')
  assert.equal(await git(远端, 'rev-parse', 'main'), 远端提交)
})

test('沿用真实 pre-push hook，失败只调用一次且不重试', async (t) => {
  const { 本地, 远端, 根, 基线 } = await 场景(t)
  await 提交(本地, 'local.txt', 'local\n')
  const hooks = path.join(根, 'hooks')
  await mkdir(hooks)
  await writeFile(path.join(hooks, 'pre-push'), '#!/bin/sh\necho called >> .git/sync-hook-calls\necho sync-hook-rejected >&2\nexit 1\n', { mode: 0o755 })
  await git(本地, 'config', 'core.hooksPath', hooks)
  const 错误 = await 错误断言(本地, 'git-failed', 'push')
  assert.match(错误.message, /sync-hook-rejected/)
  assert.equal(错误.details.pushOutcome, 'not-synced')
  assert.equal((await readFile(path.join(本地, '.git', 'sync-hook-calls'), 'utf8')).trim(), 'called')
  assert.equal(await git(远端, 'rev-parse', 'main'), 基线)
})

// 只在临时仓库中制造“远端已更新，但外层 push 非零”的结果。
// 内层真实 push 禁用本测试 hook，外层仅调用 hook 一次；输出故意混合失败和成功措辞，
// 核验必须依据远端 OID，而不是匹配 Everything up-to-date 或 disconnect。
const shellQuote = (值) => "'" + 值.replace(/\\/g, '/').replace(/'/g, "'\\''") + "'"
async function 安装回执失败Hook(本地, 根, 后续 = '') {
  const hooks = path.join(根, 'receipt-hooks')
  const 空hooks = path.join(根, 'empty-hooks')
  await mkdir(hooks)
  await mkdir(空hooks)
  await writeFile(path.join(hooks, 'pre-push'), '#!/bin/sh\n'
    + 'echo called >> .git/sync-hook-calls\n'
    + 'sha=$(git rev-parse HEAD) || exit 1\n'
    + 'git -c core.hooksPath=' + shellQuote(空hooks) + ' push origin "$sha:refs/heads/main" || exit 1\n'
    + 后续
    + 'echo "send-pack: unexpected disconnect while reading sideband packet" >&2\n'
    + 'echo "Everything up-to-date" >&2\nexit 1\n', { mode: 0o755 })
  await git(本地, 'config', 'core.hooksPath', hooks)
}

test('push 报错但远端 OID 已匹配：只读核验成功，不重推并修正跟踪状态', async (t) => {
  const { 本地, 远端, 根 } = await 场景(t)
  const 新提交 = await 提交(本地, 'receipt.txt', 'receipt\n')
  await 安装回执失败Hook(本地, 根)
  const 结果 = await 同步分支(本地)
  assert.equal(结果.pushed, true)
  assert.equal(结果.pushVerified, true)
  assert.equal(await git(远端, 'rev-parse', 'refs/heads/main'), 新提交)
  assert.equal(await git(本地, 'rev-parse', 'refs/remotes/origin/main'), 新提交)
  assert.equal(await git(本地, 'rev-parse', '--abbrev-ref', '@{upstream}'), 'origin/main')
  assert.equal((await readStatus(本地)).sync.state, 'synced')
  assert.equal((await readFile(path.join(本地, '.git', 'sync-hook-calls'), 'utf8')).trim(), 'called')
})

test('push 后目标地址改变：停止核验，保留原始报错并明确结果未知，不重推', async (t) => {
  const { 本地, 远端, 根 } = await 场景(t)
  const 新提交 = await 提交(本地, 'unknown.txt', 'unknown\n')
  await 安装回执失败Hook(本地, 根,
    'git remote set-url --push origin ' + shellQuote(path.join(根, 'unavailable.git')) + ' || exit 1\n')
  await assert.rejects(() => 同步分支(本地), (错误) => {
    assert.ok(错误 instanceof GitError)
    assert.equal(错误.code, 'git-failed')
    assert.equal(错误.details.stage, 'push')
    assert.equal(错误.details.pushOutcome, 'unknown')
    assert.equal(错误.details.pushed, null)
    assert.match(错误.message, /unexpected disconnect/)
    assert.match(错误.message, /Everything up-to-date/)
    return true
  })
  assert.equal(await git(远端, 'rev-parse', 'refs/heads/main'), 新提交)
  assert.equal((await readFile(path.join(本地, '.git', 'sync-hook-calls'), 'utf8')).trim(), 'called')
})

test('独立 pushurl：核验实际推送仓库而不是 fetch URL', async (t) => {
  const { 本地, 远端, 根, 基线 } = await 场景(t)
  const 推送远端 = path.join(根, 'push-origin.git')
  await git(根, 'clone', '--bare', 远端, 推送远端)
  await git(本地, 'remote', 'set-url', '--push', 'origin', 推送远端)
  const 新提交 = await 提交(本地, 'pushurl.txt', 'pushurl\n')
  // 内层 Git push 自身会更新 tracking；还原它以验证核验逻辑不写入 fetch 仓库的引用。
  await 安装回执失败Hook(本地, 根,
    'git update-ref refs/remotes/origin/main ' + 基线 + ' || exit 1\n')
  await assert.rejects(() => 同步分支(本地), (错误) => {
    assert.equal(错误.code, 'sync-tracking-unconfirmed')
    assert.equal(错误.details.stage, 'upstream')
    assert.equal(错误.details.pushed, true)
    return true
  })
  assert.equal(await git(推送远端, 'rev-parse', 'refs/heads/main'), 新提交)
  assert.equal(await git(远端, 'rev-parse', 'refs/heads/main'), 基线)
  assert.equal(await git(本地, 'rev-parse', 'refs/remotes/origin/main'), 基线)
  assert.equal((await readFile(path.join(本地, '.git', 'sync-hook-calls'), 'utf8')).trim(), 'called')
})

test('多个 pushurl 部分更新：不能只核验第一个目标便误报成功', async (t) => {
  const { 本地, 远端, 根, 基线 } = await 场景(t)
  const 第二远端 = path.join(根, 'second-push-origin.git')
  await git(根, 'clone', '--bare', 远端, 第二远端)
  await git(本地, 'remote', 'set-url', '--push', 'origin', 远端)
  await git(本地, 'remote', 'set-url', '--add', '--push', 'origin', 第二远端)
  const 新提交 = await 提交(本地, 'partial.txt', 'partial\n')
  const hooks = path.join(根, 'partial-hooks')
  const 空hooks = path.join(根, 'partial-empty-hooks')
  await mkdir(hooks)
  await mkdir(空hooks)
  // 只落地第一个目标，同时禁止后续目标的外层 push。每个目标可能各运行一次 hook，
  // 因而用第一目标专属计数证明没有自动重试，而不假定 Git 对整个命令只调用一次。
  await writeFile(path.join(hooks, 'pre-push'), '#!/bin/sh\n'
    + 'if [ ! -f .git/sync-first-target-calls ]; then\n'
    + 'echo called >> .git/sync-first-target-calls\n'
    + 'sha=$(git rev-parse HEAD) || exit 1\n'
    + 'git -c core.hooksPath=' + shellQuote(空hooks) + ' push ' + shellQuote(远端)
    + ' "$sha:refs/heads/main" || exit 1\nfi\n'
    + 'echo partial-push-disconnect >&2\nexit 1\n', { mode: 0o755 })
  await git(本地, 'config', 'core.hooksPath', hooks)
  const 错误 = await 错误断言(本地, 'git-failed', 'push')
  assert.equal(错误.details.pushOutcome, 'not-synced')
  assert.match(错误.message, /partial-push-disconnect/)
  assert.equal(await git(远端, 'rev-parse', 'refs/heads/main'), 新提交)
  assert.equal(await git(第二远端, 'rev-parse', 'refs/heads/main'), 基线)
  assert.equal((await readFile(path.join(本地, '.git', 'sync-first-target-calls'), 'utf8')).trim(), 'called')
})

test('push 成功后上游设置失败，明确远端已同步而不是误报未推送', async (t) => {
  const { 本地, 远端, 根 } = await 场景(t)
  const 新提交 = await 提交(本地, 'local.txt', 'local\n')
  const hooks = path.join(根, 'upstream-hooks')
  await mkdir(hooks)
  await writeFile(path.join(hooks, 'pre-push'), '#!/bin/sh\n: > .git/config.lock\n', { mode: 0o755 })
  await git(本地, 'config', 'core.hooksPath', hooks)
  await assert.rejects(() => 同步分支(本地), (错误) => {
    assert.equal(错误.code, 'git-failed')
    assert.equal(错误.details.stage, 'upstream')
    assert.equal(错误.details.pushed, true)
    assert.match(错误.message, /远端已同步.*设置本地上游失败/)
    return true
  })
  assert.equal(await git(远端, 'rev-parse', 'main'), 新提交)
})

for (const 动作 of ['switch', 'edit']) {
  test('fetch 期间' + 动作 + '会停止且不合并或推送（autostash=true）', async (t) => {
    const { 本地, 对端, 远端, 根, 基线 } = await 场景(t)
    const 新远端 = await 提交(对端, 'peer.txt', 'peer\n')
    await git(对端, 'push', 'origin', 'main')
    await git(本地, 'branch', 'other')
    await git(本地, 'config', 'merge.autostash', 'true')
    const hooks = path.join(根, 'fetch-hooks')
    await mkdir(hooks)
    const 命令 = 动作 === 'switch' ? 'git switch other' : "printf 'during fetch\\n' > base.txt"
    await writeFile(path.join(hooks, 'reference-transaction'),
      '#!/bin/sh\n[ "$1" = committed ] || exit 0\nwhile read old new ref; do\ncase "$ref" in refs/remotes/origin/main) ' + 命令 + ' ;; esac\ndone\n', { mode: 0o755 })
    await git(本地, 'config', 'core.hooksPath', hooks)
    await 错误断言(本地, 动作 === 'switch' ? 'sync-state-changed' : 'dirty-worktree', 'merge')
    assert.equal(await git(本地, 'rev-parse', 'HEAD'), 基线)
    assert.equal(await git(远端, 'rev-parse', 'main'), 新远端)
    assert.equal(await git(本地, 'stash', 'list'), '')
    if (动作 === 'edit') assert.equal(await readFile(path.join(本地, 'base.txt'), 'utf8'), 'during fetch\n')
    else assert.equal(await git(本地, 'branch', '--show-current'), 'other')
  })
}

test('已取消的 signal 明确报 aborted，完全不修改仓库', async (t) => {
  const { 本地, 远端, 基线 } = await 场景(t)
  await assert.rejects(() => 同步分支(本地, { signal: AbortSignal.abort() }), (错误) => {
    assert.equal(错误.code, 'aborted')
    assert.equal(错误.details.stage, 'preflight')
    return true
  })
  assert.equal(await git(本地, 'rev-parse', 'HEAD'), 基线)
  assert.equal(await git(远端, 'rev-parse', 'main'), 基线)
})

test('fetch 失败保留原话且本地不合并', async (t) => {
  const { 本地, 根, 基线 } = await 场景(t)
  await git(本地, 'remote', 'set-url', 'origin', path.join(根, 'missing.git'))
  const 错误 = await 错误断言(本地, 'git-failed', 'fetch')
  assert.equal(错误.details.merged, false)
  assert.match(错误.message, /does not appear to be a git repository/)
  assert.equal(await git(本地, 'rev-parse', 'HEAD'), 基线)
})

test('detached、unborn、无 origin 均在 preflight 拒绝', async (t) => {
  const { 本地, 根, 基线 } = await 场景(t)
  await git(本地, 'switch', '--detach')
  await 错误断言(本地, 'detached-head', 'preflight')
  await git(本地, 'switch', 'main')
  await git(本地, 'remote', 'remove', 'origin')
  await 错误断言(本地, 'no-remote', 'preflight')
  assert.equal(await git(本地, 'rev-parse', 'HEAD'), 基线)
  const 空仓库 = path.join(根, 'unborn')
  await mkdir(空仓库)
  await git(空仓库, 'init', '-b', 'main')
  await 错误断言(空仓库, 'unborn', 'preflight')
})

for (const [标记, 操作] of [['rebase-merge', 'rebase'], ['CHERRY_PICK_HEAD', 'cherry-pick']]) {
  test('已有 ' + 操作 + ' 拒绝同步', async (t) => {
    const { 本地, 基线 } = await 场景(t)
    const 位置 = path.join(本地, '.git', 标记)
    if (标记 === 'rebase-merge') await mkdir(位置)
    else await writeFile(位置, 基线 + '\n')
    const 错误 = await 错误断言(本地, 'operation-in-progress', 'preflight')
    assert.equal(错误.details.inProgress, 操作)
    assert.equal(await git(本地, 'rev-parse', 'HEAD'), 基线)
  })
}
