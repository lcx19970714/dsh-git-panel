import assert from 'node:assert/strict'
import { mkdtemp, writeFile, readFile, rm, unlink } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { test } from 'node:test'
import { runGit, stageGroup, writeTextFile, readStatus } from '../host/git.js'
import { 读取冲突, 标记冲突解决 } from '../host/conflicts.js'
import { parseConflicts, acceptConflictBlock } from '../src/util/conflicts.js'

async function 场景(t, 删除 = false, 文件 = '中文 [1].txt') {
  const 根 = await mkdtemp(path.join(os.tmpdir(), 'dgp-conflict-'))
  t.after(() => rm(根, { recursive: true, force: true }))
  const git = async (...参数) => runGit(根, 参数)
  await git('init', '-b', 'main')
  await git('config', 'user.name', 'Conflict Test')
  await git('config', 'user.email', 'conflict@example.invalid')
  await git('config', 'commit.gpgsign', 'false')
  await git('config', 'core.autocrlf', 'false')
  await git('config', 'merge.conflictStyle', 'diff3')
  await writeFile(path.join(根, 文件), 'base\n')
  await git('add', '.')
  await git('commit', '-m', 'base')
  await git('branch', 'incoming')
  await writeFile(path.join(根, 文件), 'ours\n')
  await git('add', '.')
  await git('commit', '-m', 'ours')
  await git('switch', 'incoming')
  if (删除) await unlink(path.join(根, 文件))
  else await writeFile(path.join(根, 文件), 'theirs\n')
  await git('add', '-A')
  await git('commit', '-m', 'incoming')
  await git('switch', 'main')
  const 合并 = await runGit(根, ['merge', '--no-edit', 'incoming'], { allowFailure: true })
  assert.equal(合并.code, 1)
  return { 根, 文件, git }
}

test('diff3、自定义标记宽度及无结尾换行的逐块选择保留块外原文', () => {
  const text = 'prefix\n<<<<<<<< current\na\n|||||||| base\nb\n========\nc\n>>>>>>>> incoming\nsuffix'
  const 结果 = parseConflicts(text)
  assert.equal(结果.malformed, false)
  assert.equal(结果.blocks.length, 1)
  assert.equal(acceptConflictBlock(text, 结果.blocks[0], 'ours'), 'prefix\na\nsuffix')
  assert.equal(acceptConflictBlock(text, 结果.blocks[0], 'theirs'), 'prefix\nc\nsuffix')
  assert.equal(parseConflicts('<<<<<<< HEAD\nx\n=======\ny').malformed, true)
})

test('真实冲突：读三侧、拒绝标记与批量暂存、保存后显式解决、不自动完成 merge', async (t) => {
  const { 根, 文件, git } = await 场景(t)
  const 读取 = await 读取冲突(根, 文件)
  assert.equal(读取.sides.base.text, 'base\n')
  assert.equal(读取.sides.ours.text, 'ours\n')
  assert.equal(读取.sides.theirs.text, 'theirs\n')
  assert.equal(parseConflicts(读取.working.text).blocks.length, 1)
  await assert.rejects(标记冲突解决(根, { path: 文件, token: 读取.token, expectedHash: 读取.working.hash }), { code: 'conflict-markers' })
  for (const scope of ['stage-all', 'stage-unstaged', 'stage-untracked', 'unstage']) await assert.rejects(stageGroup(根, scope), { code: 'unmerged' })
  const 已保存 = await writeTextFile(path.join(根, 文件), 'result\n', { expectedHash: 读取.working.hash })
  await assert.rejects(标记冲突解决(根, { path: 文件, token: 读取.token, expectedHash: 读取.working.hash }), { code: 'conflict' })
  await 标记冲突解决(根, { path: 文件, token: 读取.token, expectedHash: 已保存.hash })
  assert.equal((await git('ls-files', '--unmerged')).stdout.length, 0)
  assert.equal((await git('show', ':' + 文件)).stdout.toString(), 'result\n')
  assert.equal((await readStatus(根)).inProgress, 'merge')
  await assert.rejects(读取冲突(根, 文件), { code: 'not-conflicted' })
})

test('索引过期拒绝写入，缺失工作文件显式暂存删除', async (t) => {
  const { 根, 文件, git } = await 场景(t, true)
  const 读取 = await 读取冲突(根, 文件)
  assert.equal(读取.sides.theirs, null)
  await assert.rejects(标记冲突解决(根, { path: 文件, token: 'old', expectedHash: 读取.working.hash }), { code: 'conflict' })
  await unlink(path.join(根, 文件))
  const 已删 = await 读取冲突(根, 文件)
  assert.equal(已删.working.kind, 'missing')
  await 标记冲突解决(根, { path: 文件, token: 已删.token, expectedHash: null })
  assert.equal((await git('ls-files', '--unmerged')).stdout.length, 0)
})

test('路径必须精确，不解释通配符；拒绝根外与 Git 元数据', async (t) => {
  const { 根 } = await 场景(t)
  await assert.rejects(读取冲突(根, '*'), { code: 'not-conflicted' })
  await assert.rejects(读取冲突(根, '../outside'), { code: 'outside-root' })
  await assert.rejects(读取冲突(根, '.git/config'), { code: 'forbidden-path' })
})
