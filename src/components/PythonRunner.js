import { h, useEffect, useRef, useState } from '../platform.js'
import * as api from '../api.js'
import { Icon } from '../ui/Icon.js'
import { createTerminalTextFilter } from '../util/terminal-text.js'

// 用户的显式选择按工作区保留；自动选择由宿主的发现顺序决定。
const 解释器选择 = new Map()
const 输出上限 = 262144

export function PythonRunner({ rootPath, path, hash, dirty, busy, t }) {
  const [环境, 设置环境] = useState(null)
  const [解释器, 设置解释器] = useState('')
  const [错误, 设置错误] = useState(null)
  const [发现次数, 设置发现次数] = useState(0)
  const [启动中, 设置启动中] = useState(false)
  const [任务, 设置任务] = useState(null)
  const [输出, 设置输出] = useState('')
  const [已截断, 设置已截断] = useState(false)
  const [输入, 设置输入] = useState('')
  const [发送中, 设置发送中] = useState(false)
  const [停止中, 设置停止中] = useState(false)
  const 存活 = useRef(true)
  const 当前任务 = useRef(null)
  const 操作锁 = useRef(false)
  const 输出节点 = useRef(null)
  const 输出偏移 = useRef(0)
  const 输出过滤 = useRef(createTerminalTextFilter())
  const 文案 = useRef(t)
  文案.current = t

  useEffect(() => {
    存活.current = true
    return () => {
      存活.current = false
      // 关闭文件/离开页面即结束它的进程；不留下失去控制入口的后台脚本。
      if (当前任务.current !== null) {
        api.stopPython({ rootPath, id: 当前任务.current }).catch((error) => {
          console.error('[dsh-git-panel] Python stop failed', error)
        })
      }
    }
  }, [rootPath, path])

  useEffect(() => {
    const 控制器 = new AbortController()
    设置环境(null)
    设置错误(null)
    api.pythonEnvironments({ rootPath, path }, { signal: 控制器.signal }).then((结果) => {
      if (控制器.signal.aborted) return
      设置环境(结果.environments)
      const 已选 = 解释器选择.get(rootPath)
      设置解释器(已选 ?? 结果.selectedId ?? '')
      if (已选 !== undefined && !结果.environments.some((项) => 项.id === 已选)) {
        设置错误(文案.current('python.selectionMissing'))
      }
    }).catch((error) => {
      if (!控制器.signal.aborted) 设置错误(api.describeError(error, 文案.current))
    })
    return () => 控制器.abort()
  }, [rootPath, path, 发现次数])

  useEffect(() => {
    if (任务 === null || 任务.state !== 'running') return
    const 控制器 = new AbortController()
    let 定时器
    let 偏移 = 输出偏移.current
    async function 读取() {
      try {
        const 结果 = await api.pollPython({ rootPath, id: 任务.id, offset: 偏移 }, { signal: 控制器.signal })
        if (控制器.signal.aborted) return
        偏移 = 结果.nextOffset
        输出偏移.current = 偏移
        const 新文本 = 输出过滤.current(结果.output)
        设置输出((原文) => {
          const 合并 = 原文 + 新文本
          if (合并.length > 输出上限) 设置已截断(true)
          return 合并.slice(-输出上限)
        })
        if (结果.truncated) 设置已截断(true)
        if (结果.state !== 'running') {
          当前任务.current = null
          设置任务((原值) => ({ ...原值, ...结果 }))
          if (结果.error) 设置错误(结果.error)
        } else {
          定时器 = setTimeout(读取, 250)
        }
      } catch (error) {
        if (!控制器.signal.aborted) 设置错误(api.describeError(error, 文案.current))
      }
    }
    读取()
    return () => { 控制器.abort(); clearTimeout(定时器) }
  }, [任务?.id, 任务?.state, rootPath, 发现次数])

  useEffect(() => {
    if (输出节点.current !== null) 输出节点.current.scrollTop = 输出节点.current.scrollHeight
  }, [输出])

  async function 启动(mode) {
    if (操作锁.current || 当前任务.current !== null || dirty || busy) return
    操作锁.current = true
    设置启动中(true)
    设置错误(null)
    try {
      const 结果 = await api.startPython({ rootPath, path, interpreterId: 解释器, mode, expectedHash: hash })
      if (!存活.current) {
        await api.stopPython({ rootPath, id: 结果.id })
        return
      }
      当前任务.current = 结果.id
      输出偏移.current = 0
      输出过滤.current = createTerminalTextFilter()
      设置输出('')
      设置已截断(false)
      设置任务({ ...结果, state: 'running' })
    } catch (error) {
      if (存活.current) 设置错误(api.describeError(error, 文案.current))
    } finally {
      操作锁.current = false
      if (存活.current) 设置启动中(false)
    }
  }

  async function 发送(data, 清空输入 = false) {
    if (发送中 || 当前任务.current === null) return
    设置发送中(true)
    try {
      await api.inputPython({ rootPath, id: 当前任务.current, data })
      if (存活.current && 清空输入) 设置输入('')
    } catch (error) {
      if (存活.current) 设置错误(api.describeError(error, 文案.current))
    } finally {
      if (存活.current) 设置发送中(false)
    }
  }

  async function 停止() {
    设置停止中(true)
    try {
      await api.stopPython({ rootPath, id: 当前任务.current })
      // 仍由 poll 读取末尾输出和真实退出码。
    } catch (error) {
      if (存活.current) 设置错误(api.describeError(error, 文案.current))
    } finally {
      if (存活.current) 设置停止中(false)
    }
  }

  const 运行中 = 任务?.state === 'running'
  const 可启动 = !启动中 && !运行中 && !dirty && !busy && hash && 环境?.some((项) => 项.id === 解释器)
  const 按钮 = (动作, 图标, 文案, 回调, 禁用) => h('button', {
    type: 'button', className: 'dgp-btn', 'data-size': 'sm', 'data-action': 动作,
    title: 文案, 'aria-label': 文案, onClick: 回调, disabled: 禁用
  }, h(Icon, { name: 图标, size: 14 }))

  return h('div', { className: 'dgp-python', 'data-role': 'python-runner' },
    h('div', { className: 'dgp-python-toolbar' },
      h('span', { className: 'dgp-python-label' }, 'Python'),
      h('select', {
        className: 'dgp-select dgp-python-environment', 'aria-label': t('python.interpreter'),
        value: 解释器, disabled: 环境 === null || 运行中 || 启动中,
        title: 环境?.find((项) => 项.id === 解释器)?.path,
        onChange: (event) => {
          const id = event.target.value
          设置解释器(id)
          解释器选择.set(rootPath, id)
          设置错误(null)
        }
      },
      h('option', { value: '', disabled: true }, t(环境 === null ? 'python.discovering' : 'python.choose')),
      环境?.map((项) => h('option', { key: 项.id, value: 项.id },
        t(项.kind === 'venv' ? 'python.venv' : 'python.system') + ' · Python ' + 项.version + ' · ' + 项.path))),
      按钮('python-refresh', 'refresh', t('python.refresh'), () => 设置发现次数((次数) => 次数 + 1), 启动中 || 运行中),
      按钮('python-run', 'play', t('python.run'), () => 启动('run'), !可启动),
      按钮('python-debug', 'debug', t('python.debug'), () => 启动('debug'), !可启动),
      运行中 ? 按钮('python-stop', 'stop', t('python.stop'), 停止, 停止中) : null),
    启动中 || 停止中 ? h('div', { className: 'dgp-python-note', role: 'status' }, t(启动中 ? 'python.starting' : 'python.stopping')) : null,
    dirty ? h('div', { className: 'dgp-python-note' }, t('python.saveFirst')) : null,
    环境?.length === 0 ? h('div', { className: 'dgp-python-note' }, t('python.missing')) : null,
    错误 === null ? null : h('div', { className: 'dgp-python-error', role: 'alert' }, 错误,
      运行中 ? h('button', { type: 'button', className: 'dgp-btn', onClick: () => 设置发现次数((次数) => 次数 + 1) }, t('action.retry')) : null),
    任务 === null ? null : h('div', { className: 'dgp-python-console' },
      h('div', { className: 'dgp-python-note', role: 'status' },
        t(运行中 ? 'python.running' : 'python.exited', { code: 任务.exitCode ?? '—' }),
        ' · ', 任务.interpreter?.path ?? 解释器,
        ' · ', t('python.closeStops')),
      任务.mode === 'debug' ? h('div', { className: 'dgp-python-debug' },
        h('span', { className: 'dgp-python-note' }, t('python.pdb')),
        [['continue', 'c'], ['next', 'n'], ['step', 's'], ['return', 'r']].map(([键, 命令]) =>
          h('button', { key: 键, type: 'button', className: 'dgp-btn', 'data-size': 'sm',
            disabled: !运行中 || 发送中, onClick: () => 发送(命令 + '\r') }, t('python.' + 键)))) : null,
      已截断 ? h('div', { className: 'dgp-python-note' }, t('python.truncated')) : null,
      h('pre', { className: 'dgp-python-output', ref: 输出节点, tabIndex: 0, 'aria-label': t('python.output') }, 输出),
      h('form', { className: 'dgp-python-input', onSubmit: (event) => { event.preventDefault(); 发送(输入 + '\r', true) } },
        h('input', { className: 'dgp-input', 'aria-label': t('python.input'), value: 输入,
          disabled: !运行中 || 发送中, onChange: (event) => 设置输入(event.target.value) }),
        h('button', { className: 'dgp-btn', type: 'submit', disabled: !运行中 || 发送中 }, t('python.send')))))
}
