/** 冲突身份来自索引的 stage 1/2/3；工作区文本只是待提交的解决结果。 */
import { createHash } from 'node:crypto'
import { lstat, readFile, realpath } from 'node:fs/promises'
import path from 'node:path'
import { GitError, runGit, resolveInside } from './git.js'
import { parseConflicts } from '../src/util/conflicts.js'

const 文本上限 = 1024 * 1024
const 哈希 = (字节) => createHash('sha1').update(字节).digest('hex')

async function 索引冲突(root, 文件, signal) {
  resolveInside(root, 文件)
  const 结果 = await runGit(root, ['--literal-pathspecs', 'ls-files', '--unmerged', '-z', '--', 文件], { signal })
  if (结果.truncated) throw new GitError('too-large', '冲突索引过大，无法完整读取')
  const 条目 = 结果.stdout.toString('utf8').split('\0').filter(Boolean).map((行) => {
    const 匹配 = /^(\d+) ([a-f0-9]+) ([123])\t([\s\S]+)$/.exec(行)
    if (匹配 === null || 匹配[4] !== 文件) throw new GitError('bad-request', '冲突路径必须是精确的仓库相对路径')
    return { mode: 匹配[1], oid: 匹配[2], stage: Number(匹配[3]) }
  })
  if (条目.length === 0) throw new GitError('not-conflicted', '这个文件已不在冲突索引中，请刷新仓库')
  return { entries: 条目, token: 哈希(结果.stdout) }
}

async function 工作区结果(root, 文件, signal) {
  const 绝对路径 = resolveInside(root, 文件)
  let 信息
  try { 信息 = await lstat(绝对路径) } catch (错误) {
    if (错误.code === 'ENOENT') return { kind: 'missing', hash: null }
    throw 错误
  }
  if (!信息.isFile()) throw new GitError('unsupported-conflict', '请在外部 Git 工具中处理目录、符号链接或子模块冲突')
  const 真实根 = await realpath(root)
  resolveInside(真实根, path.relative(真实根, await realpath(绝对路径)))
  if (信息.size > 文本上限) throw new GitError('too-large', '冲突文件超过 1 MiB，请在外部 Git 工具中处理')
  const 字节 = await readFile(绝对路径)
  const hash = 哈希(字节)
  if (字节.includes(0)) return { kind: 'binary', hash }
  let 原文
  try { 原文 = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(字节) } catch {
    throw new GitError('unsupported-encoding', '冲突编辑器只支持 UTF-8，请在外部 Git 工具中处理')
  }
  return { kind: 'text', text: 原文.replace(/^\uFEFF/, '').replace(/\r\n/g, '\n'), hash, bom: 原文.startsWith('\uFEFF'), eol: 原文.includes('\r\n') && !/(?<!\r)\n/.test(原文) ? 'crlf' : 'lf' }
}

export async function 读取冲突(root, 文件, { signal } = {}) {
  const 索引 = await 索引冲突(root, 文件, signal)
  if (索引.entries.some((条目) => !['100644', '100755'].includes(条目.mode))) {
    throw new GitError('unsupported-conflict', '请在外部 Git 工具中处理符号链接或子模块冲突')
  }
  const sides = {}
  for (const [名称, stage] of [['base', 1], ['ours', 2], ['theirs', 3]]) {
    const 条目 = 索引.entries.find((项) => 项.stage === stage)
    if (条目 === undefined) { sides[名称] = null; continue }
    const 结果 = await runGit(root, ['cat-file', 'blob', 条目.oid], { signal, maxOutput: 文本上限 })
    if (结果.truncated) throw new GitError('too-large', '冲突版本超过 1 MiB，请在外部 Git 工具中处理')
    if (结果.stdout.includes(0)) { sides[名称] = { kind: 'binary' }; continue }
    let text
    try { text = new TextDecoder('utf-8', { fatal: true }).decode(结果.stdout) } catch {
      throw new GitError('unsupported-encoding', '冲突编辑器只支持 UTF-8，请在外部 Git 工具中处理')
    }
    sides[名称] = { kind: 'text', text: text.replace(/\r\n/g, '\n') }
  }
  return { path: 文件, token: 索引.token, sides, working: await 工作区结果(root, 文件, signal) }
}

export async function 标记冲突解决(root, 请求, { signal } = {}) {
  const 索引 = await 索引冲突(root, 请求.path, signal)
  if (索引.token !== 请求.token) throw new GitError('conflict', '冲突索引已变化，请重新读取后检查结果')
  if (索引.entries.some((条目) => !['100644', '100755'].includes(条目.mode))) throw new GitError('unsupported-conflict', '请在外部 Git 工具中处理该冲突')
  const 当前 = await 工作区结果(root, 请求.path, signal)
  if (当前.hash !== 请求.expectedHash) throw new GitError('conflict', '磁盘内容已变化，请重新读取后检查结果')
  if (当前.kind === 'text') {
    const 解析 = parseConflicts(当前.text)
    if (解析.blocks.length > 0 || 解析.malformed) throw new GitError('conflict-markers', '文件仍有冲突标记，请处理完成并保存')
  }
  await runGit(root, ['--literal-pathspecs', 'add', '-A', '--', 请求.path], { signal })
  return { path: 请求.path, resolved: true }
}
