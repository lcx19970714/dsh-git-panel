/** Python 交互进程：真实 PTY + pdb 命令行调试器，不是 DAP。 */
import { createHash, randomUUID } from 'node:crypto'
import { readdir, readFile, realpath, stat } from 'node:fs/promises'
import path from 'node:path'
import { GitError, resolveInside } from './git.js'

const 探测代码 = 'import json,sys;print(json.dumps({"version":sys.version.split()[0],"prefix":sys.prefix,"base_prefix":sys.base_prefix,"executable":sys.executable}))'
const 输出上限 = 1024 * 1024 // UTF-16 code units；poll 的 offset 与 String.slice 完全一致。
const 任务上限 = 32
const 探测超时 = 10000

function 必填文本(值, 名称) {
  if (typeof 值 !== 'string' || 值.trim() === '' || 值.includes('\0')) throw new GitError('bad-request', `${名称} 必须是非空字符串`)
  return 值
}

export async function Python真实根(根路径) {
  必填文本(根路径, 'rootPath')
  if (!path.isAbsolute(根路径)) throw new GitError('bad-request', 'rootPath 必须是绝对路径')
  const 根 = await realpath(根路径)
  if (!(await stat(根)).isDirectory()) throw new GitError('not-a-directory', 'rootPath 不是目录')
  return 根
}

async function 脚本路径(请求) {
  const 根 = await Python真实根(请求.rootPath)
  const 路径 = resolveInside(根, 必填文本(请求.path, 'path'))
  const 真实脚本 = await realpath(路径)
  resolveInside(根, 真实脚本)
  if (path.extname(路径).toLowerCase() !== '.py' || path.extname(真实脚本).toLowerCase() !== '.py') throw new GitError('bad-request', '仅支持 .py 脚本')
  if (!(await stat(真实脚本)).isFile()) throw new GitError('not-a-file', 'Python 脚本不是文件')
  return { 根, 脚本: 真实脚本 }
}

async function 存在文件(路径) {
  try { return (await stat(路径)).isFile() } catch (错误) {
    if (错误.code === 'ENOENT' || 错误.code === 'ENOTDIR') return false
    throw 错误
  }
}

/** 服务引用由 inject 生命周期提供；未挂 subprocess 时不影响原有端点。 */
export function 创建Python后端(子进程, { 输出容量 = 输出上限 } = {}) {
  const 任务表 = new Map()
  let 已释放 = false
  let 启动中 = 0
  const 分配中 = new Set()

  async function 验证解释器(解释器, 根, 虚拟根, signal) {
    const 控制 = new AbortController()
    const 取消 = () => 控制.abort()
    signal?.addEventListener('abort', 取消, { once: true })
    if (signal?.aborted) 控制.abort()
    let 句柄
    const 计时器 = setTimeout(() => 控制.abort(), 探测超时)
    try {
      句柄 = 子进程.spawn({ argv: [解释器, '-I', '-c', 探测代码], cwd: 根, graceMs: 1000,
        signal: 控制.signal, stdio: { stdin: 'ignore', stdout: { maxBytes: 16384 }, stderr: { maxBytes: 16384 } } })
      const 结果 = await 句柄.done
      const 输出 = 句柄.collected.stdout.readFrom(0)
      const 错误输出 = 句柄.collected.stderr.readFrom(0)
      if (结果.exitCode !== 0 || 输出.lossy || 错误输出.lossy) throw new Error(错误输出.text || `退出码 ${结果.exitCode}`)
      const 信息 = JSON.parse(输出.text)
      if (!/^3\./.test(信息.version) || typeof 信息.prefix !== 'string' || typeof 信息.base_prefix !== 'string' || !path.isAbsolute(信息.executable)) throw new Error('解释器未返回有效 Python 3 信息')
      const 前缀 = await realpath(信息.prefix)
      const 基础前缀 = await realpath(信息.base_prefix)
      if (虚拟根 && (path.relative(虚拟根, 前缀) !== '' || 前缀 === 基础前缀)) throw new Error('解释器没有使用该虚拟环境')
      return { id: createHash('sha256').update(解释器).digest('hex'), path: 解释器, kind: 前缀 !== 基础前缀 ? 'venv' : 'system', version: 信息.version }
    } catch (错误) {
      if (句柄) { 句柄.terminate(); await 句柄.waitForExit() }
      throw new GitError('python-probe-failed', `Python 解释器验证失败：${解释器}：${错误.message}`)
    } finally {
      clearTimeout(计时器)
      signal?.removeEventListener('abort', 取消)
    }
  }

  async function 发现环境(根, 脚本, signal) {
    const { platform: 平台 } = await 子进程.terminalEnvironment(signal)
    const 环境 = []
    const 已扫描 = new Set()
    for (let 层 = path.dirname(脚本); ; 层 = path.dirname(层)) {
      const 子目录 = (await readdir(层, { withFileTypes: true })).filter(项 => 项.isDirectory() || 项.isSymbolicLink()).map(项 => 项.name)
      const 优先级 = 名称 => 名称 === '.venv' ? 0 : 名称 === 'venv' ? 1 : 2
      子目录.sort((甲, 乙) => 优先级(甲) - 优先级(乙) || (甲 < 乙 ? -1 : 甲 > 乙 ? 1 : 0))
      for (const 候选 of [层, ...子目录.map(名称 => path.join(层, 名称))]) {
        if (!await 存在文件(path.join(候选, 'pyvenv.cfg'))) continue
        const 虚拟根 = await realpath(候选)
        resolveInside(根, 虚拟根)
        if (已扫描.has(虚拟根)) continue
        已扫描.add(虚拟根)
        const 解释器 = path.join(虚拟根, ...(平台 === 'windows' ? ['Scripts', 'python.exe'] : ['bin', 'python']))
        // 保留 venv 的启动路径（POSIX 的 python 常是指向系统解释器的符号链接）。
        try { await 子进程.resolveExecutable(解释器, undefined, signal) } catch (错误) {
          throw new GitError('python-probe-failed', `虚拟环境缺少可启动解释器：${解释器}：${错误.message}`)
        }
        环境.push(await 验证解释器(解释器, 根, 虚拟根, signal))
      }
      if (path.relative(层, 根) === '') break
    }
    let 系统解释器
    try { 系统解释器 = await 子进程.resolveExecutable(平台 === 'windows' ? 'python.exe' : 'python3', undefined, signal) } catch (错误) {
      if (错误.code !== 'SUBPROCESS_EXECUTABLE_NOT_FOUND') throw new GitError('python-probe-failed', `系统 Python 发现失败：${错误.message}`)
    }
    if (系统解释器 && !环境.some(项 => path.relative(项.path, 系统解释器) === '')) 环境.push(await 验证解释器(系统解释器, 根, null, signal))
    return { environments: 环境, selectedId: 环境[0]?.id ?? null }
  }

  async function 获取任务(请求) {
    const 根 = await Python真实根(请求.rootPath)
    const 任务 = 任务表.get(必填文本(请求.id, 'id'))
    if (!任务 || 任务.根 !== 根) throw new GitError('python-task-not-found', '当前根目录没有此 Python 任务')
    return 任务
  }

  return {
    async environments(请求, signal) {
      const { 根, 脚本 } = await 脚本路径(请求)
      return 发现环境(根, 脚本, signal)
    },
    async start(请求, signal) {
      if (已释放) throw new GitError('python-unavailable', 'Python 后端已释放')
      if (请求.mode !== 'run' && 请求.mode !== 'debug') throw new GitError('bad-request', 'mode 必须是 run 或 debug')
      必填文本(请求.interpreterId, 'interpreterId')
      必填文本(请求.expectedHash, 'expectedHash')
      const { 根, 脚本 } = await 脚本路径(请求)
      const { environments: 环境 } = await 发现环境(根, 脚本, signal)
      const 解释器 = 环境.find(项 => 项.id === 请求.interpreterId)
      if (!解释器) throw new GitError('python-interpreter-missing', '所选 Python 解释器已不可用，请重新检测环境')
      const 当前哈希 = createHash('sha1').update(await readFile(脚本)).digest('hex')
      if (当前哈希 !== 请求.expectedHash) throw new GitError('conflict', '脚本内容已变化，请保存或重新加载后再运行', { currentHash: 当前哈希 })
      if (已释放) throw new GitError('python-unavailable', 'Python 后端已释放')
      if (任务表.size + 启动中 >= 任务上限) {
        const 已结束 = [...任务表].find(([, 项]) => 项.state !== 'running')
        if (!已结束) throw new GitError('python-task-limit', 'Python 运行任务过多，请先停止任务')
        任务表.delete(已结束[0])
      }
      // 请求取消只控制分配阶段；成功返回后由 stop / ctx effect 管理会话寿命。
      启动中++
      let 完成分配
      const 分配结束 = new Promise(完成 => { 完成分配 = 完成 })
      分配中.add(分配结束)
      let 终端
      try {
        终端 = await 子进程.spawnTerminal({ argv: [解释器.path, '-u', ...(请求.mode === 'debug' ? ['-m', 'pdb'] : []), 脚本],
          cwd: 根, rows: 24, cols: 100, terminalType: 'xterm-256color', graceMs: 1000,
          env: { PYTHONIOENCODING: 'utf-8', PYTHONUTF8: '1' }, signal })
        if (已释放) await 终端.terminate()
      } finally {
        启动中--
        分配中.delete(分配结束)
        完成分配()
      }
      if (已释放) throw new GitError('python-unavailable', 'Python 后端已释放')
      const id = randomUUID()
      const 任务 = { 根, 终端, output: '', startOffset: 0, nextOffset: 0, state: 'running', exitCode: null }
      任务表.set(id, 任务)
      终端.output.setEncoding('utf8')
      终端.output.on('data', 文本 => {
        任务.output += 文本
        任务.nextOffset += 文本.length
        if (任务.output.length > 输出容量) {
          let 丢弃 = 任务.output.length - 输出容量
          // 不在 UTF-16 代理对中间截断。
          if (任务.output.charCodeAt(丢弃) >= 0xdc00 && 任务.output.charCodeAt(丢弃) <= 0xdfff) 丢弃++
          任务.output = 任务.output.slice(丢弃)
          任务.startOffset += 丢弃
        }
      })
      const 输出结束 = new Promise((完成, 拒绝) => {
        if (终端.output.readableEnded) 完成()
        else { 终端.output.once('end', 完成); 终端.output.once('error', 拒绝) }
      })
      输出结束.catch(() => {})
      任务.完成 = (async () => {
        try {
          const 结果 = await 终端.done
          // provider 的 output 会在排空终端输出后结束；避免 exited 时最后一段日志尚未收到。
          await 输出结束
          任务.exitCode = 结果.exitCode
          任务.state = 'exited'
        } catch (错误) { 任务.state = 'failed'; 任务.error = 错误.message }
      })()
      return { id, interpreter: 解释器, mode: 请求.mode }
    },
    async poll(请求) {
      const 任务 = await 获取任务(请求)
      if (!Number.isSafeInteger(请求.offset) || 请求.offset < 0 || 请求.offset > 任务.nextOffset) throw new GitError('bad-request', 'offset 必须是有效的 UTF-16 字符偏移')
      const 起点 = Math.max(请求.offset, 任务.startOffset)
      return { output: 任务.output.slice(起点 - 任务.startOffset), nextOffset: 任务.nextOffset, startOffset: 起点,
        truncated: 请求.offset < 任务.startOffset, state: 任务.state, exitCode: 任务.exitCode, ...(任务.error ? { error: 任务.error } : {}) }
    },
    async input(请求) {
      const 任务 = await 获取任务(请求)
      if (typeof 请求.data !== 'string' || 请求.data.length > 65536) throw new GitError('bad-request', 'data 必须是不超过 65536 字符的字符串')
      if (任务.state !== 'running') throw new GitError('python-task-exited', 'Python 任务已经结束')
      await 任务.终端.write(请求.data)
      return { accepted: true }
    },
    async stop(请求) {
      const 任务 = await 获取任务(请求)
      await 任务.终端.terminate()
      await 任务.完成
      return { stopped: true }
    },
    async dispose() {
      已释放 = true
      await Promise.all([...分配中])
      await Promise.all([...任务表.values()].map(async 任务 => { await 任务.终端.terminate(); await 任务.完成 }))
      任务表.clear()
    }
  }
}
