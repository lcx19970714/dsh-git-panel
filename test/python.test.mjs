import assert from 'node:assert/strict'
import { test } from 'node:test'
import { mkdtemp, mkdir, writeFile, rm, realpath, symlink, access } from 'node:fs/promises'
import { createHash } from 'node:crypto'
import os from 'node:os'
import path from 'node:path'
import { PassThrough } from 'node:stream'
import { spawn, spawnSync } from 'node:child_process'
import { 创建Python后端 } from '../host/python.js'
const 哈希 = 内容 => createHash('sha1').update(内容).digest('hex')
const 未发现 = () => Object.assign(new Error('not found'), { code: 'SUBPROCESS_EXECUTABLE_NOT_FOUND' })
async function 沙盒(t) {
  const 根 = await realpath(await mkdtemp(path.join(os.tmpdir(), 'dgp-python-')))
  t.after(() => rm(根, { recursive: true, force: true }))
  const 内容 = 'print("你好")\n', 脚本 = path.join(根, 'main.py')
  await writeFile(脚本, 内容)
  const 系统根 = path.join(根, 'system'); await mkdir(系统根)
  const windows = process.platform === 'win32', 系统 = path.join(系统根, windows ? 'python.exe' : 'python3')
  const 信息表 = new Map([[系统, { version: '3.12.7', prefix: 系统根, base_prefix: 系统根, executable: 系统 }]])
  const 终端表 = [], 分配 = [], 探测 = []
  const 服务 = {
    系统存在: true, 系统错误: null,
    async terminalEnvironment() { return { platform: windows ? 'windows' : 'posix' } },
    async resolveExecutable(命令) {
      if (命令 === 'python.exe' || 命令 === 'python3') { if (this.系统错误) throw this.系统错误; if (!this.系统存在) throw 未发现(); return 系统 }
      if (!信息表.has(命令)) throw 未发现()
      return 命令
    },
    spawn(规格) {
      探测.push(规格); const 信息 = 信息表.get(规格.argv[0])
      return { done: 信息 instanceof Error ? Promise.reject(信息) : Promise.resolve({ exitCode: 0 }), terminate() {}, async waitForExit() { return true },
        collected: { stdout: { readFrom: () => ({ text: JSON.stringify(信息), lossy: false }) }, stderr: { readFrom: () => ({ text: '', lossy: false }) } } }
    },
    async spawnTerminal(规格) {
      分配.push(规格); const output = new PassThrough(); let 完成, 失败
      const done = new Promise((resolve, reject) => { 完成 = resolve; 失败 = reject })
      const 终端 = { output, done, 输入: [], 停止完成: false, async write(数据) { this.输入.push(数据) },
        finish(code = 0) { output.end(); 完成({ exitCode: code }) }, fail() { output.end(); 失败(new Error('PTY broken')) },
        async terminate() { await Promise.resolve(); this.finish(null); this.停止完成 = true } }
      终端表.push(终端); return 终端
    }
  }
  async function 虚拟环境(相对目录) {
    const 目录 = path.join(根, 相对目录); await mkdir(目录, { recursive: true }); await writeFile(path.join(目录, 'pyvenv.cfg'), '')
    const 解释器 = path.join(目录, ...(windows ? ['Scripts', 'python.exe'] : ['bin', 'python']))
    信息表.set(解释器, { version: '3.13.1', prefix: 目录, base_prefix: 系统根, executable: 解释器 }); return 解释器
  }
  const 后端 = 创建Python后端(服务, { 输出容量: 12 }); t.after(() => 后端.dispose())
  const 请求 = { rootPath: 根, path: 'main.py' }
  async function 启动(mode = 'run') { const 环境 = await 后端.environments(请求); return 后端.start({ ...请求, interpreterId: 环境.selectedId, expectedHash: 哈希(内容), mode }) }
  return { 根, 内容, 脚本, 系统, 信息表, 服务, 终端表, 分配, 探测, 虚拟环境, 后端, 请求, 启动 }
}
test('虚拟环境最近层优先、同层.venv/venv/名称；探测使用-I-c', async t => {
  const s = await 沙盒(t); await mkdir(path.join(s.根, 'src')); await writeFile(path.join(s.根, 'src/app.py'), '')
  const 外层 = await s.虚拟环境('.venv'), 其他 = await s.虚拟环境('src/z-env'), 普通 = await s.虚拟环境('src/venv'), 优先 = await s.虚拟环境('src/.venv')
  const 环境 = await s.后端.environments({ ...s.请求, path: 'src/app.py' })
  assert.deepEqual(环境.environments.map(项 => 项.path), [优先, 普通, 其他, 外层, s.系统]); assert.equal(环境.selectedId, 环境.environments[0].id)
  assert.ok(s.探测.every(规格 => 规格.argv[1] === '-I' && 规格.argv[2] === '-c'))
})
test('未发现与执行失败区分；无系统有venv可继续；坏venv绝不自动回退', async t => {
  const s = await 沙盒(t); s.服务.系统存在 = false
  assert.deepEqual(await s.后端.environments(s.请求), { environments: [], selectedId: null })
  const 解释器 = await s.虚拟环境('.venv'); assert.equal((await s.后端.environments(s.请求)).environments.length, 1)
  s.服务.系统存在 = true; s.信息表.delete(解释器)
  await assert.rejects(s.后端.environments(s.请求), { code: 'python-probe-failed' })
  s.信息表.set(解释器, new Error('cannot start')); await assert.rejects(s.后端.environments(s.请求), /cannot start/)
  s.信息表.set(解释器, s.信息表.get(s.系统)); await assert.rejects(s.后端.environments(s.请求), /没有使用该虚拟环境/)
})
test('PATH已激活环境识别为venv；权限错误不能当成未发现', async t => {
  const s = await 沙盒(t); const 激活 = path.join(s.根, 'active'); await mkdir(激活); s.信息表.get(s.系统).prefix = 激活
  assert.equal((await s.后端.environments(s.请求)).environments[0].kind, 'venv')
  s.服务.系统错误 = Object.assign(new Error('denied'), { code: 'EACCES' })
  await assert.rejects(s.后端.environments(s.请求), { code: 'python-probe-failed' })
})
test('PTY运行/pdb、stdin、UTF16偏移、有界截断、stop等待退出', async t => {
  const s = await 沙盒(t); const 结果 = await s.启动('debug'); const 请求 = { rootPath: s.根, id: 结果.id }
  assert.deepEqual(s.分配[0].argv, [s.系统, '-u', '-m', 'pdb', s.脚本]); assert.equal(s.分配[0].rows, 24); assert.equal(s.分配[0].cols, 100)
  await s.后端.input({ ...请求, data: 'next\r' }); assert.deepEqual(s.终端表[0].输入, ['next\r'])
  s.终端表[0].output.write(Buffer.from('你好😀abc')); const 初次 = await s.后端.poll({ ...请求, offset: 0 })
  assert.equal(初次.output, '你好😀abc'); assert.equal(初次.nextOffset, 7); assert.equal(初次.truncated, false)
  s.终端表[0].output.write('0123456789'); const 后续 = await s.后端.poll({ ...请求, offset: 7 }); assert.equal(后续.output, '0123456789')
  const 全部 = await s.后端.poll({ ...请求, offset: 0 }); assert.equal(全部.truncated, true); assert.equal(全部.startOffset, 5); assert.equal(全部.output.length, 12); assert.equal(全部.nextOffset, 17)
  for (const offset of [-1, 18, 0.5]) await assert.rejects(s.后端.poll({ ...请求, offset }), { code: 'bad-request' })
  await s.后端.stop(请求); assert.equal(s.终端表[0].停止完成, true); assert.equal((await s.后端.poll({ ...请求, offset: 17 })).state, 'exited')
  await assert.rejects(s.后端.input({ ...请求, data: '' }), { code: 'python-task-exited' })
  await s.启动(); assert.deepEqual(s.分配[1].argv, [s.系统, '-u', s.脚本])
})
test('hash/模式/解释器id/扩展名/真实路径边界检查', async t => {
  const s = await 沙盒(t), 环境 = await s.后端.environments(s.请求)
  const 参数 = { ...s.请求, interpreterId: 环境.selectedId, expectedHash: 'stale', mode: 'run' }
  await assert.rejects(s.后端.start(参数), { code: 'conflict' }); await assert.rejects(s.后端.start({ ...参数, mode: 'dap' }), { code: 'bad-request' })
  await assert.rejects(s.后端.start({ ...参数, interpreterId: '/arbitrary.exe' }), { code: 'python-interpreter-missing' })
  await assert.rejects(s.后端.environments({ ...s.请求, path: '../escape.py' }), { code: 'outside-root' })
  await writeFile(path.join(s.根, 'a.txt'), ''); await assert.rejects(s.后端.environments({ ...s.请求, path: 'a.txt' }), { code: 'bad-request' })
  const 外部 = await mkdtemp(path.join(os.tmpdir(), 'dgp-python-out-')); t.after(() => rm(外部, { recursive: true, force: true })); await writeFile(path.join(外部, 'evil.py'), '')
  await symlink(外部, path.join(s.根, 'link'), process.platform === 'win32' ? 'junction' : 'dir')
  await assert.rejects(s.后端.environments({ ...s.请求, path: 'link/evil.py' }), { code: 'outside-root' }); assert.equal(s.分配.length, 0)
})
test('任务绑定真实根、失败可见、dispose释放全部进程', async t => {
  const s = await 沙盒(t), 运行 = await s.启动(), 请求 = { rootPath: s.根, id: 运行.id }; await mkdir(path.join(s.根, 'another'))
  for (const 方法 of ['poll', 'input', 'stop']) await assert.rejects(s.后端[方法]({ ...请求, rootPath: path.join(s.根, 'another'), offset: 0, data: 'x' }), { code: 'python-task-not-found' })
  s.终端表[0].fail(); await new Promise(resolve => setImmediate(resolve)); const 失败 = await s.后端.poll({ ...请求, offset: 0 }); assert.equal(失败.state, 'failed'); assert.equal(失败.error, 'PTY broken')
  await s.启动(); await s.后端.dispose(); assert.ok(s.终端表.every(项 => 项.停止完成)); await assert.rejects(s.启动(), { code: 'python-unavailable' })
})
test('dispose等待分配中PTY，晚到的终端必须停止', async t => {
  const s = await 沙盒(t); const 原分配 = s.服务.spawnTerminal.bind(s.服务); let 放行, 已进入
  const 进入 = new Promise(resolve => { 已进入 = resolve }), 闸门 = new Promise(resolve => { 放行 = resolve })
  s.服务.spawnTerminal = async 规格 => { 已进入(); await 闸门; return 原分配(规格) }
  const 启动 = s.启动(), 断言 = assert.rejects(启动, { code: 'python-unavailable' }); await 进入
  let 已释放 = false; const 释放 = s.后端.dispose().then(() => { 已释放 = true }); await new Promise(resolve => setImmediate(resolve)); assert.equal(已释放, false)
  放行(); await 释放; await 断言; assert.equal(s.终端表[0].停止完成, true)
})
test('Fetch路由集成、标准信封、effect释放', async t => {
  const s = await 沙盒(t), { apply, routePathOf, ENDPOINTS } = await import('../index.js'), 路由 = new Map(), 清理 = []
  const ctx = { subprocess: s.服务, connection: { fetch: { register(项) { 路由.set(项.path, 项); return () => 路由.delete(项.path) } } },
    inject(依赖, 回调) { if (依赖.every(名称 => this[名称])) 回调(this) }, effect(创建) { const 释放 = 创建(); if (释放) 清理.push(释放) } }
  apply(ctx); t.after(async () => { for (const 释放 of 清理.reverse()) await 释放() })
  for (const 名称 of ['environments', 'start', 'poll', 'input', 'stop']) assert.ok(ENDPOINTS.includes('python/' + 名称))
  async function 调用(端点, payload) { const response = await 路由.get(routePathOf(端点)).fetch({ json: async () => ({ type: 'client-request', rpcId: 'test', method: 'dsh-git/' + 端点, payload }) }); return (await response.json()).result }
  const 环境 = await 调用('python/environments', s.请求); assert.equal(环境.ok, true)
  const 启动 = await 调用('python/start', { ...s.请求, interpreterId: 环境.value.selectedId, expectedHash: 哈希(s.内容), mode: 'run' }); assert.equal(启动.ok, true)
  assert.equal((await 调用('python/poll', { rootPath: s.根, id: 启动.value.id, offset: 0 })).value.state, 'running')
  assert.equal((await 调用('python/poll', { rootPath: s.根, id: 'foreign', offset: 0 })).error.code, 'python-task-not-found')
})

// 真实 Python 集成使用 pipe adapter 验证解释器/venv/pdb 语义；不是 DSH PTY 验证。
test('真实本机 Python：创建venv、交互运行、pdb命令（pipe adapter，非DSH PTY）', { timeout: 30000 }, async t => {
  const 命令 = process.platform === 'win32' ? 'python.exe' : 'python3'
  const 检查 = spawnSync(命令, ['-I', '-c', 'import sys;print(sys.executable)'], { encoding: 'utf8' })
  if (检查.error?.code === 'ENOENT') { t.skip('PATH未发现Python'); return }
  assert.equal(检查.status, 0, 检查.stderr); const 系统 = 检查.stdout.trim()
  const 根 = await realpath(await mkdtemp(path.join(os.tmpdir(), 'dgp-python-real-'))); t.after(() => rm(根, { recursive: true, force: true }))
  const 创建 = spawnSync(系统, ['-m', 'venv', '--without-pip', path.join(根, '.venv')], { encoding: 'utf8' }); assert.equal(创建.status, 0, 创建.stderr)
  const 内容 = 'name=input("名字:")\nprint("你好,"+name,flush=True)\n'; await writeFile(path.join(根, 'main.py'), 内容)
  const 服务 = {
    async terminalEnvironment() { return { platform: process.platform === 'win32' ? 'windows' : 'posix' } },
    async resolveExecutable(命令) { if (!path.isAbsolute(命令)) return 系统; await access(命令); return 命令 },
    spawn(规格) {
      const 子进程 = spawn(规格.argv[0], 规格.argv.slice(1), { cwd: 规格.cwd, signal: 规格.signal, stdio: ['ignore', 'pipe', 'pipe'] }); let stdout = '', stderr = ''
      子进程.stdout.setEncoding('utf8').on('data', 文本 => { stdout += 文本 }); 子进程.stderr.setEncoding('utf8').on('data', 文本 => { stderr += 文本 })
      const done = new Promise((resolve, reject) => { 子进程.once('error', reject); 子进程.once('close', exitCode => resolve({ exitCode })) })
      return { done, terminate() { 子进程.kill() }, async waitForExit() { await done.catch(() => {}); return true }, collected: { stdout: { readFrom: () => ({ text: stdout, lossy: false }) }, stderr: { readFrom: () => ({ text: stderr, lossy: false }) } } }
    },
    async spawnTerminal(规格) {
      const 子进程 = spawn(规格.argv[0], 规格.argv.slice(1), { cwd: 规格.cwd, env: { ...process.env, ...规格.env }, stdio: ['pipe', 'pipe', 'pipe'] })
      const output = new PassThrough(); 子进程.stdout.pipe(output, { end: false }); 子进程.stderr.pipe(output, { end: false })
      const done = new Promise((resolve, reject) => { 子进程.once('error', reject); 子进程.once('close', exitCode => { output.end(); resolve({ exitCode }) }) })
      return { output, done, async write(数据) { 子进程.stdin.write(数据) }, async terminate() { 子进程.kill(); await done } }
    }
  }
  const 后端 = 创建Python后端(服务); t.after(() => 后端.dispose()); const 请求 = { rootPath: 根, path: 'main.py' }, 环境 = await 后端.environments(请求)
  assert.equal(环境.environments[0].kind, 'venv'); assert.ok(环境.environments.some(项 => 项.kind === 'system'))
  for (const mode of ['run', 'debug']) {
    const 任务 = await 后端.start({ ...请求, interpreterId: 环境.selectedId, expectedHash: 哈希(内容), mode }), 参数 = { rootPath: 根, id: 任务.id }
    const 输出 = []; let offset = 0
    // 只在流有新内容时推进；有界deadline避免测试挂住。
    async function 等待(文本) {
      const 截止 = Date.now() + 5000
      while (Date.now() < 截止) {
        const 结果 = await 后端.poll({ ...参数, offset }); offset = 结果.nextOffset; 输出.push(结果.output)
        if (输出.join('').includes(文本)) return
        await new Promise(resolve => setTimeout(resolve, 10))
      }
      assert.fail('未收到 ' + 文本 + ': ' + 输出.join(''))
    }
    if (mode === 'debug') { await 等待('(Pdb)'); await 后端.input({ ...参数, data: 'c\n' }) }
    await 等待('名字:'); await 后端.input({ ...参数, data: '世界\n' }); await 等待('你好,世界')
    await 后端.stop(参数)
  }
})
