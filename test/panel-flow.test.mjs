/**
 * test/panel-flow.test.mjs —— Panel 交互流程测试（自建 reconciler + 脚本化 RPC）
 *
 * 与 client.test.mjs 的区别：
 *   client.test.mjs 是「单遍渲染」冒烟：拿假 react 渲一次，不跑 effect；
 *   这里实现的是一个**真的会重渲染**的迷你 reconciler（hook 状态按位置路径持久化、
 *   setState 排队下一遍、useLayoutEffect/useEffect 按 Object.is 依赖跑/清理、
 *   最多 10 遍后抛「render did not settle」），再把脚本化 RPC 路由接到
 *   `ctx.connection.rpc.call('/api', 'dsh-git/<endpoint>', payload, signal)` 上，端到端驱动 Panel：
 *   挂载 → 解析根 → status → 分组行 → 点选 → diff 载荷 → 切模式 → 刷新 → 切根 → 错误态。
 *
 * 运行：node test/panel-flow.test.mjs   （需要先 node build/build-client.mjs，仓库里已提交产物）
 *
 * 本文件同时钉住几类容易回归的交互不变量：
 *   · 轮询（每 8 秒）只在 status 内容真的变化时触发重渲染；内容没变时不重取 diff；
 *   · 「变更」与「文件」两个页签的选中项彼此独立（多仓库项目里相对路径的基准不同）；
 *   · 暂存/取消暂存后，当前选中项的 diff 要按仍然存在的那一侧取；
 *   · 储存库行的改动规模（文件数 / +N −N）来自 roots/stats，没改动的仓库不占位；
 *   · 文件页签的手动刷新会清空目录缓存并重读。
 * DOM 断言取「真正提交过的那一帧」（等价于浏览器里用 MutationObserver 抓到的画面）。
 * RPC 响应一律走宏任务（setImmediate）投递，避免纯微任务风暴把 flush() 饿死；
 * 每个用例结束 unmount() + router.stop()，让后台循环停下。
 * 定时器是假的（createFakeTimers）：轮询用例显式 tick 一轮，不真等 8 秒。
 */
import { readFile } from 'node:fs/promises'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const HERE = path.dirname(fileURLToPath(import.meta.url))
const PLUGIN_DIR = path.resolve(HERE, '..')
const BUNDLE_PATH = path.join(PLUGIN_DIR, 'client.js')
const CHANNEL = '/api'
const MAX_FLUSH_TURNS = 10
const MAX_RPC_CALLS = 400
/** 提交帧历史长度：Panel 的缺陷会让它在「有内容」/「骨架屏」之间反复提交，结构断言要看「真正提交过的帧」。 */
const FRAME_HISTORY = 160

/* ================================================================== */
/* 断言 + 收集器                                                       */
/* ================================================================== */

function assert(condition, message) {
  if (!condition) throw new Error(message ?? 'assertion failed')
}

/** 键序无关的稳定序列化（载荷比对要求「字段集合完全一致」，但不关心顺序）。 */
function stable(value) {
  if (value === null || typeof value !== 'object') {
    if (typeof value === 'function') return '[function]'
    if (typeof value === 'undefined') return '[undefined]'
    return JSON.stringify(value)
  }
  if (Array.isArray(value)) return '[' + value.map(stable).join(',') + ']'
  const keys = Object.keys(value).sort()
  return '{' + keys.map((key) => JSON.stringify(key) + ':' + stable(value[key])).join(',') + '}'
}

function eq(actual, expected, message) {
  const a = stable(actual)
  const b = stable(expected)
  if (a !== b) throw new Error((message ?? 'eq') + '\n        期望: ' + b + '\n        实际: ' + a)
}

const cases = []
function test(name, fn) { cases.push({ name, fn, expect: 'pass' }) }
/** 预期失败：仍要「跑」，但允许抛；如果它意外通过，说明缺陷已修，按失败处理。 */
function xfail(name, fn, note) { cases.push({ name, fn, expect: 'fail', note }) }

/* ================================================================== */
/* 迷你 reconciler                                                     */
/* ================================================================== */

/**
 * 实例标识：**位置路径 + 组件类型**。
 *   · 位置路径（'r/0/1!...'）保证「同一个组件在树里出现多次」时各有独立 hook 状态；
 *   · 再拼上组件类型，等价于 React 的 (type, position) 语义：切换模式时同一位置
 *     换成 FileTree（原来是 ChangesList）会重挂载（跑旧实例的 cleanup、状态归零），
 *     不会把 Set 当成 Map 用。
 */
function createReconciler() {
  const instances = new Map()
  const typeIds = new WeakMap()
  let typeSeq = 0

  let rootElement = null
  let lastTree = null
  let rootContainerProps = {}

  let disposed = false
  let dirty = false
  let pumping = false
  let scheduled = false
  let renderError = null
  let passTotal = 0

  let activeInst = null
  let cursor = 0
  let effectQueue = []
  let refQueue = []
  let committedRefs = []
  let frameSeq = 0
  const frames = []

  /* ---------------------------- 元素 ---------------------------- */

  /**
   * 类组件基类（真 react 的 Component 最小替身）：props 由渲染器写回，state 由实例自己持有。
   *
   * 这个迷你 reconciler 只支持「类组件渲染 + props 更新」，不实现 error boundary 语义：
   * 插件里唯一的类组件是面板入口的渲染错误边界，正常路径下它就是把 children 原样渲染；
   * 崩溃后的显示行为由 components.test.mjs 直接实例化验证。
   */
  class Component {
    constructor(props) {
      this.props = props
      this.state = {}
    }
  }
  Component.prototype.isReactComponent = true

  function pushChild(out, value) {
    if (value === null || value === undefined || value === false || value === true) return
    if (Array.isArray(value)) {
      for (const item of value) pushChild(out, item)
      return
    }
    out.push(value)
  }

  function createElement(type, props, ...children) {
    const flat = []
    for (const child of children) pushChild(flat, child)
    const source = props ?? {}
    const next = {}
    for (const name of Object.keys(source)) {
      if (name === 'key') continue // key 是 reconciler 的元数据，绝不进 DOM props
      next[name] = source[name]
    }
    return { $$el: true, type, key: source.key, props: next, children: flat }
  }

  /** Fragment：直接把 children 摊平（States.js 用它包 actions）。 */
  function Fragment(props) { return props === undefined ? null : props.children }

  function childrenOf(element) {
    if (element.children.length > 0) return element.children
    const fromProps = element.props.children
    if (fromProps === undefined) return []
    const out = []
    pushChild(out, fromProps)
    return out
  }

  /* ---------------------------- 宿主节点 ---------------------------- */

  function attachDomHelpers(host) {
    // ChangesList/FileTree/DiffView/FileView 会对 ref 指向的节点做这些调用（都带 typeof 保护，
    // 但 PopupMenu 的 useLayoutEffect 会直接调 getBoundingClientRect，所以必须给）。
    host.getBoundingClientRect = () => ({ left: 0, top: 0, right: 320, bottom: 24, width: 320, height: 24 })
    host.focus = () => {}
    host.blur = () => {}
    host.scrollIntoView = () => {}
    host.scrollTo = () => {}
    host.contains = () => false
    host.getAttribute = (name) => (
      Object.prototype.hasOwnProperty.call(host.props, name) && host.props[name] !== undefined
        ? String(host.props[name])
        : null
    )
    host.hasAttribute = (name) => (
      Object.prototype.hasOwnProperty.call(host.props, name) && host.props[name] !== undefined
    )
    host.style = host.props.style !== null && typeof host.props.style === 'object' ? host.props.style : {}
    return host
  }

  /* ---------------------------- hooks ---------------------------- */

  function hookSlot(create) {
    if (activeInst === null) throw new Error('hook 在组件外被调用')
    const inst = activeInst
    const index = cursor
    cursor += 1
    if (inst.slots.length <= index) inst.slots[index] = create()
    return inst.slots[index]
  }

  function useState(initial) {
    const slot = hookSlot(() => {
      const value = typeof initial === 'function' ? initial() : initial
      const state = { kind: 'state', value, setter: null }
      state.setter = (next) => {
        if (disposed) return
        const resolved = typeof next === 'function' ? next(state.value) : next
        if (Object.is(resolved, state.value)) return // React 的 bailout：同值不再渲染
        state.value = resolved
        dirty = true
        schedule()
      }
      return state
    })
    if (slot.kind !== 'state') throw new Error('hook 顺序变了：期望 state')
    return [slot.value, slot.setter]
  }

  function useRef(initial) {
    const slot = hookSlot(() => ({ kind: 'ref', value: { current: initial } }))
    if (slot.kind !== 'ref') throw new Error('hook 顺序变了：期望 ref')
    return slot.value
  }

  function depsChanged(previous, next) {
    if (next === undefined || next === null) return true
    if (!Array.isArray(previous) || previous.length !== next.length) return true
    for (let i = 0; i < next.length; i += 1) {
      if (!Object.is(previous[i], next[i])) return true
    }
    return false
  }

  function useMemo(factory, deps) {
    const slot = hookSlot(() => ({ kind: 'memo', value: undefined, deps: undefined, first: true }))
    if (slot.kind !== 'memo') throw new Error('hook 顺序变了：期望 memo')
    if (slot.first || depsChanged(slot.deps, deps)) {
      slot.value = factory()
      slot.deps = Array.isArray(deps) ? deps.slice() : undefined
      slot.first = false
    }
    return slot.value
  }

  function useCallback(fn, deps) {
    const slot = hookSlot(() => ({ kind: 'callback', value: undefined, deps: undefined, first: true }))
    if (slot.kind !== 'callback') throw new Error('hook 顺序变了：期望 callback')
    if (slot.first || depsChanged(slot.deps, deps)) {
      slot.value = fn
      slot.deps = Array.isArray(deps) ? deps.slice() : undefined
      slot.first = false
    }
    return slot.value
  }

  function useEffectImpl(effect, deps, layout) {
    const inst = activeInst
    if (inst === null) throw new Error('effect 在组件外被调用')
    const index = cursor
    cursor += 1
    let slot = inst.slots[index]
    if (slot === undefined) {
      slot = { kind: 'effect', deps: undefined, first: true, cleanup: undefined, pending: null, layout }
      inst.slots[index] = slot
      inst.effects.push(slot)
    }
    if (slot.kind !== 'effect') throw new Error('hook 顺序变了：期望 effect')
    slot.layout = layout
    const changed = slot.first || depsChanged(slot.deps, deps)
    slot.deps = Array.isArray(deps) ? deps.slice() : undefined
    slot.first = false
    if (changed) {
      slot.pending = effect
      effectQueue.push({ inst, slot })
    }
  }

  function useEffect(effect, deps) { useEffectImpl(effect, deps, false) }
  function useLayoutEffect(effect, deps) { useEffectImpl(effect, deps, true) }

  /* ---------------------------- 渲染 ---------------------------- */

  function typeId(type) {
    if (typeof type !== 'function') return 'h:' + String(type)
    let id = typeIds.get(type)
    if (id === undefined) {
      typeSeq += 1
      id = 'c' + typeSeq
      typeIds.set(type, id)
    }
    return id
  }

  function flattenInto(out, value) {
    if (value === null) return
    if (Array.isArray(value)) {
      for (const item of value) flattenInto(out, item)
      return
    }
    out.push(value)
  }

  function renderNode(node, position) {
    if (node === null || node === undefined || node === false || node === true) return null
    if (typeof node === 'string') return node
    if (typeof node === 'number') return String(node)
    if (Array.isArray(node)) {
      const out = []
      for (let i = 0; i < node.length; i += 1) flattenInto(out, renderNode(node[i], position + '/' + i))
      return out
    }
    if (typeof node !== 'object' || node.$$el !== true) {
      throw new Error('无法渲染的节点: ' + String(node) + ' @' + position + ' keys=' + Object.keys(node).join(','))
    }
    if (node.type === Fragment) {
      const out = []
      const children = childrenOf(node)
      for (let i = 0; i < children.length; i += 1) flattenInto(out, renderNode(children[i], position + '/' + i))
      return out
    }
    if (typeof node.type === 'function') return renderComponent(node, position)
    return renderHost(node, position)
  }

  function renderHost(node, position) {
    const props = {}
    for (const name of Object.keys(node.props)) {
      if (name === 'ref' || name === 'children') continue
      props[name] = node.props[name]
    }
    const host = attachDomHelpers({ $$host: true, type: node.type, props, children: [] })
    const ref = node.props.ref
    if (typeof ref === 'function' || (ref !== null && typeof ref === 'object')) refQueue.push({ ref, node: host })
    const children = childrenOf(node)
    for (let i = 0; i < children.length; i += 1) {
      flattenInto(host.children, renderNode(children[i], position + '/' + i))
    }
    return host
  }

  function renderComponent(node, position) {
    const key = position + '#' + typeId(node.type)
    let inst = instances.get(key)
    if (inst === undefined) {
      inst = { key, type: node.type, slots: [], effects: [] }
      instances.set(key, inst)
    }
    inst.touched = true

    const props = { ...node.props }
    const children = childrenOf(node)
    if (children.length === 1) props.children = children[0]
    else if (children.length > 1) props.children = children.slice()

    if (node.type.prototype !== undefined && node.type.prototype.isReactComponent === true) {
      // 类组件：实例按位置复用、props 每次更新（与 react 一致）
      if (inst.instance === undefined) inst.instance = new node.type(props)
      else inst.instance.props = props
      return renderNode(inst.instance.render(), position + '!')
    }

    const savedInst = activeInst
    const savedCursor = cursor
    activeInst = inst
    cursor = 0
    let output
    try {
      output = node.type(props)
    } finally {
      activeInst = savedInst
      cursor = savedCursor
    }
    return renderNode(output, position + '!')
  }

  /* ---------------------------- 提交 ---------------------------- */

  function runRefs() {
    const queue = refQueue
    refQueue = []
    // React 在 mutation 阶段先解除旧 ref，再在 layout 阶段挂载新 ref。
    // 不解除会让已卸载的行留下假节点，掩盖 null.scrollIntoView。
    for (const entry of committedRefs) {
      if (typeof entry.ref === 'function') entry.ref(null)
      else entry.ref.current = null
    }
    committedRefs = queue
    for (const entry of queue) {
      try {
        if (typeof entry.ref === 'function') entry.ref(entry.node)
        else entry.ref.current = entry.node
      } catch (error) {
        throw new Error('ref 回调抛错: ' + (error && error.message ? error.message : error))
      }
    }
  }

  function cleanupInstance(inst) {
    for (const slot of inst.effects) {
      if (typeof slot.cleanup === 'function') {
        const cleanup = slot.cleanup
        slot.cleanup = undefined
        try {
          cleanup()
        } catch {
          /* 卸载期的 cleanup 错误不掩盖测试结果 */
        }
      }
      slot.pending = null
    }
  }

  function cleanupStale() {
    for (const inst of [...instances.values()]) {
      if (inst.touched === true) continue
      cleanupInstance(inst)
      instances.delete(inst.key)
    }
  }

  function runEffects(layout) {
    const queue = effectQueue
    for (const entry of queue) {
      const slot = entry.slot
      if (slot.layout !== layout) continue
      const effect = slot.pending
      if (typeof effect !== 'function') continue
      slot.pending = null
      if (typeof slot.cleanup === 'function') {
        const cleanup = slot.cleanup
        slot.cleanup = undefined
        cleanup()
      }
      const result = effect()
      slot.cleanup = typeof result === 'function' ? result : undefined
    }
  }

  function commitPass() {
    for (const inst of instances.values()) inst.touched = false
    effectQueue = []
    refQueue = []
    const tree = renderNode(rootElement, 'r')
    lastTree = tree
    cleanupStale()
    runRefs()
    runEffects(true)
    runEffects(false)
    frameSeq += 1
    frames.push({ seq: frameSeq, tree: lastTree })
    if (frames.length > FRAME_HISTORY) frames.shift()
  }

  function pump() {
    if (disposed) return
    pumping = true
    try {
      let passes = 0
      while (dirty && !disposed) {
        dirty = false
        passes += 1
        passTotal += 1
        if (passes > 10) throw new Error('render did not settle（10 遍后仍有 state 变化）')
        commitPass()
      }
    } finally {
      pumping = false
    }
  }

  function schedule() {
    if (disposed || pumping || scheduled) return
    scheduled = true
    queueMicrotask(() => {
      scheduled = false
      if (disposed) return
      try {
        pump()
      } catch (error) {
        renderError = renderError ?? error
      }
    })
  }

  function render(tree, containerProps) {
    rootElement = tree
    rootContainerProps = containerProps ?? {}
    disposed = false
    dirty = true
    renderError = null
    try {
      pump()
    } catch (error) {
      renderError = error
      throw error
    }
    return lastTree
  }

  /** flush() 里调用：把微任务里攒下的 dirty 立刻跑掉，并把渲染错误抛给测试。 */
  function flushSync() {
    pump()
    if (renderError !== null) {
      const error = renderError
      renderError = null
      throw error
    }
  }

  function unmount() {
    disposed = true
    dirty = false
    for (const inst of instances.values()) cleanupInstance(inst)
    instances.clear()
    effectQueue = []
    refQueue = []
    lastTree = null
  }

  return {
    createElement,
    Fragment,
    Component,
    useState,
    useRef,
    useId: () => useRef('dgp-test-id').current,
    useMemo,
    useCallback,
    useEffect,
    useLayoutEffect,
    render,
    unmount,
    flushSync,
    get tree() { return lastTree },
    get frames() { return frames },
    get frameSeq() { return frameSeq },
    get containerProps() { return rootContainerProps },
    get passes() { return passTotal },
    get instanceCount() { return instances.size }
  }
}

/* ================================================================== */
/* 脚本化 RPC 路由                                                     */
/* ================================================================== */

function abortError() {
  const error = new Error('The operation was aborted')
  error.name = 'AbortError'
  return error
}

/**
 * `on(endpoint, handler)` 注册脚本；handler(payload, record) 返回
 *   · 封套对象（{ok:true,value} / {ok:false,error}）→ 下个宏任务投递（不用微任务，避免把
 *     事件循环饿死：Panel 在 effect 里发请求，microtask 投递会形成纯微任务风暴）；
 *   · Promise → 等它（可用来制造「真正在途」的请求）。
 * hold() 之后所有请求只记录不投递（返回永不 settle 的 Promise），release() 再补投。
 */
function createRouter() {
  const routes = new Map()
  const calls = []
  const held = []
  let seq = 0
  let holding = false
  let stopped = false
  const state = { overflow: false, calls }

  function on(endpoint, handler) {
    routes.set(endpoint, handler)
    return state
  }

  function deliver(endpoint, payload, record, settle) {
    const handler = routes.get(endpoint)
    let produced
    try {
      if (typeof handler !== 'function') {
        throw new Error('测试没有为端点 ' + endpoint + ' 注册脚本（载荷 ' + stable(payload) + '）')
      }
      produced = handler(payload, record)
    } catch (error) {
      settle.fail(error)
      return
    }
    if (produced !== null && typeof produced === 'object' && typeof produced.then === 'function') {
      produced.then((envelope) => settle.finish(envelope), settle.fail)
      return
    }
    setImmediate(() => settle.finish(produced))
  }

  function call(channel, endpoint, payload, signal) {
    if (stopped) return new Promise(() => {})
    seq += 1
    // 客户端走的是 /api + 'dsh-git/<endpoint>'；脚本表按裸 endpoint 编写
    const bare = String(endpoint).replace(/^dsh-git\//, '')
    const record = {
      channel,
      endpoint: bare,
      payload,
      signal,
      seq,
      aborted: false,
      settled: false,
      held: false
    }
    calls.push(record)
    if (calls.length > MAX_RPC_CALLS) {
      state.overflow = true
      return new Promise(() => {}) // 安全阀：绝不让测试进程被请求风暴拖死
    }
    return new Promise((resolve, reject) => {
      let onAbort = null
      const detach = () => {
        if (onAbort !== null && signal && typeof signal.removeEventListener === 'function') {
          signal.removeEventListener('abort', onAbort)
        }
      }
      const settle = {
        finish(envelope) {
          if (record.settled === true || record.aborted === true) return
          record.settled = true
          detach()
          resolve(envelope)
        },
        fail(error) {
          if (record.settled === true || record.aborted === true) return
          record.settled = true
          detach()
          reject(error)
        }
      }
      if (signal && signal.aborted === true) {
        record.aborted = true
        reject(abortError())
        return
      }
      if (signal && typeof signal.addEventListener === 'function') {
        onAbort = () => {
          record.aborted = true
          detach()
          reject(abortError())
        }
        signal.addEventListener('abort', onAbort, { once: true })
      }
      if (holding) {
        record.held = true
        held.push({ endpoint: record.endpoint, payload, record, settle })
        return
      }
      deliver(record.endpoint, payload, record, settle)
    })
  }

  function hold() {
    holding = true
    return state
  }

  function release() {
    holding = false
    const batch = held.splice(0, held.length)
    for (const entry of batch) {
      entry.record.held = false
      deliver(entry.endpoint, entry.payload, entry.record, entry.settle)
    }
    return state
  }

  function stop() {
    stopped = true
    holding = true
    held.length = 0
  }

  function mark() { return seq }

  function all(endpoint, since) {
    return calls.filter((record) => record.endpoint === endpoint && record.seq > (since ?? 0))
  }

  function count(endpoint, since) { return all(endpoint, since).length }

  function payloads(endpoint, since) { return all(endpoint, since).map((record) => record.payload) }

  state.call = call
  state.on = on
  state.hold = hold
  state.release = release
  state.stop = stop
  state.mark = mark
  state.all = all
  state.count = count
  state.payloads = payloads

  return state
}

/* ================================================================== */
/* 假 DOM / 假 ctx / 装载产物                                          */
/* ================================================================== */

function createFakeDocument() {
  const headChildren = []
  return {
    head: {
      appendChild(node) {
        headChildren.push(node)
        node.parentNode = this
        return node
      },
      removeChild(node) {
        const index = headChildren.indexOf(node)
        if (index !== -1) headChildren.splice(index, 1)
        return node
      },
      get children() { return headChildren }
    },
    visibilityState: 'visible',
    hasFocus: () => true,
    getElementById(id) { return headChildren.find((node) => node.id === id) ?? null },
    createElement(tag) {
      return { tagName: String(tag).toUpperCase(), id: '', textContent: '', parentNode: null }
    },
    addEventListener() {},
    removeEventListener() {},
    body: { style: {}, setAttribute() {}, removeAttribute() {}, hasAttribute: () => false }
  }
}

function createFakeCtx(registrations, router) {
  const ctx = {
    _effectLabels: [],
    locale: {
      register(namespace, dictionaries) {
        registrations.dictionaries.push({ namespace, dictionaries })
        return () => {}
      },
      bind(namespace) {
        registrations.bound.push(namespace)
        return (key) => 'T:' + key
      }
    },
    sidebarRightTabs: {
      register(definition) {
        registrations.tabTypes.push(definition)
        return () => {}
      }
    },
    sidebarRight: {
      commandTarget() { return { sessionId: 'session-1' } },
      openTabFromTarget(kind, target) { registrations.openedTabs.push({ kind, target }) }
    },
    shortcuts: {
      register(definition) {
        registrations.shortcuts.push(definition)
        return () => {}
      }
    },
    slots: {
      inject(name, factory) {
        registrations.slotInjects.push(name)
        return factory()
      },
      register(registration, component) {
        registrations.slots.push({ registration, component })
        return () => {}
      }
    },
    connection: {
      rpc: {
        call(channel, endpoint, payload, signal) {
          registrations.rpcCalls.push({ channel, endpoint, payload })
          return router.call(channel, endpoint, payload, signal)
        },
        handle() { return () => {} }
      }
    },
    effect(fn, label) {
      ctx._effectLabels.push(label ?? '(anonymous)')
      const disposer = fn()
      return typeof disposer === 'function' ? disposer : () => {}
    },
    inject(deps, callback) {
      registrations.injects.push({ deps, ran: true })
      return callback(ctx)
    },
    get(name) { return ctx[name] ?? undefined },
    logger: { info() {}, warn() {}, error() {}, debug() {} }
  }
  return ctx
}

/** 一个永不触发的计时器：api.js 只用 setTimeout 做超时，不需要它真的到点。 */
/**
 * 假定时器：只实现「登记 / 撤销 / 手动 tick」。
 *
 * 轮询是面板行为的一部分（每 8 秒一次 refreshRepository），但真等 8 秒会让套件变慢；
 * 假定时器让用例明确地「走一轮轮询」，从而断言轮询不会重取 diff。
 */
function createFakeTimers() {
  const intervals = new Map()
  let next = 1
  return {
    setTimeout() { return 0 },
    clearTimeout() {},
    setInterval(callback) {
      const id = next
      next += 1
      intervals.set(id, callback)
      return id
    },
    clearInterval(id) { intervals.delete(id) },
    tick() {
      for (const callback of [...intervals.values()]) callback()
    },
    size() { return intervals.size }
  }
}

/**
 * 内存版 localStorage。
 *
 * 同一份 storage 可以喂给多次 loadBundle()（= 多次「重新打开面板」），
 * 这样能验证「关掉再开」和「换工作区再回来」时状态真的从存储里恢复。
 * 不传 storage 时保持原来的行为：localStorage 是 undefined，usePref 全用默认值。
 */
function createFakeStorage(initial) {
  const data = new Map(Object.entries(initial ?? {}))
  return {
    getItem(key) { return data.has(key) ? data.get(key) : null },
    setItem(key, value) { data.set(key, String(value)) },
    removeItem(key) { data.delete(key) },
    clear() { data.clear() },
    /** 直接读原始内容（断言落盘形状用）。 */
    raw(key) { return data.has(key) ? data.get(key) : null }
  }
}

let BUNDLE = null
try {
  BUNDLE = await readFile(BUNDLE_PATH, 'utf8')
} catch {
  console.error('client.js 不存在，请先运行： node build/build-client.mjs')
  process.exit(1)
}

function loadBundle(storage) {
  let factory = null
  const timers = createFakeTimers()
  const 事件监听 = new Map()
  const fakeWindow = {
    __ModuleLoader__: {
      load(definition) {
        if (factory !== null) throw new Error('__ModuleLoader__.load 被调用了两次')
        factory = definition.factory
      }
    },
    addEventListener(类型, 回调) {
      if (!事件监听.has(类型)) 事件监听.set(类型, new Set())
      事件监听.get(类型).add(回调)
    },
    removeEventListener(类型, 回调) { 事件监听.get(类型)?.delete(回调) },
    dispatchEvent(事件) { for (const 回调 of [...(事件监听.get(事件.type) ?? [])]) 回调(事件) },
    /** 「打开 Git 仓库」按钮走 window.open；测试里只记录，不真的开窗 */
    opened: [],
    openReturns: {}, // 置 null 可模拟「弹窗被拦截」
    open(url, target, features) {
      fakeWindow.opened.push({ url, target, features })
      return fakeWindow.openReturns
    },
    innerWidth: 1280,
    innerHeight: 800,
    setTimeout: timers.setTimeout,
    clearTimeout: timers.clearTimeout,
    setInterval: timers.setInterval,
    clearInterval: timers.clearInterval
  }
  const fakeDocument = createFakeDocument()
  let fakeReact = null
  const fakeRequire = (id) => {
    if (id === 'react') return fakeReact
    throw new Error('missed the module table: ' + id)
  }
  // 与 client.test.mjs 相同的装载方式：把产物当经典脚本执行，注入假全局。
  const script = new Function(
    'window', 'document', 'setTimeout', 'clearTimeout', 'setInterval', 'clearInterval', 'require', 'localStorage',
    'return (function(){ ' + BUNDLE + ' })()'
  )
  script(
    fakeWindow,
    fakeDocument,
    timers.setTimeout,
    timers.clearTimeout,
    timers.setInterval,
    timers.clearInterval,
    fakeRequire,
    storage // 不传 → undefined：usePref 用内置默认值，按工作区记忆也读不到东西
  )
  if (typeof factory !== 'function') throw new Error('产物没有注册模块工厂')
  return {
    /// 每次调用 factory() 都会得到一套全新的模块表（bundle 里的 __cache 在 factory 作用域内），
    /// 因此每个用例都拿到干净的 platform bridge / store 状态。
    create(fakeReactImpl) {
      fakeReact = fakeReactImpl
      return factory(fakeRequire)
    },
    fakeDocument,
    fakeWindow,
    timers
  }
}

/* ================================================================== */
/* 树查询 / 交互助手                                                   */
/* ================================================================== */

const isHost = (node) => node !== null && typeof node === 'object' && node.$$host === true

function findAll(node, predicate, out = []) {
  if (node === null || node === undefined) return out
  if (Array.isArray(node)) {
    for (const child of node) findAll(child, predicate, out)
    return out
  }
  if (!isHost(node)) return out
  if (predicate(node) === true) out.push(node)
  for (const child of node.children) findAll(child, predicate, out)
  return out
}

function findOne(node, predicate) {
  const found = findAll(node, predicate)
  return found.length > 0 ? found[0] : null
}

function textOf(node) {
  if (node === null || node === undefined || node === false || node === true) return ''
  if (typeof node === 'string') return node
  if (typeof node === 'number') return String(node)
  if (Array.isArray(node)) return node.map(textOf).join('')
  if (isHost(node)) return node.children.map(textOf).join('')
  return ''
}

const attr = (node, name) => (isHost(node) ? node.props[name] : undefined)
const classOf = (node) => (typeof attr(node, 'className') === 'string' ? attr(node, 'className') : '')
const hasClass = (node, name) => classOf(node).split(/\s+/).includes(name)
const byClass = (tree, name) => findAll(tree, (node) => hasClass(node, name))
const oneByClass = (tree, name) => findOne(tree, (node) => hasClass(node, name))
const byAttr = (tree, name, value) => findAll(tree, (node) => (
  value === undefined ? attr(node, name) !== undefined : attr(node, name) === value
))
const byText = (tree, text) => findAll(tree, (node) => textOf(node) === text)

function click(node, extra) {
  assert(isHost(node), 'click 目标不是宿主节点: ' + String(node))
  const handler = node.props.onClick
  assert(typeof handler === 'function', '节点没有 onClick（' + node.type + ' .' + classOf(node) + '）')
  handler({
    preventDefault() {},
    stopPropagation() {},
    button: 0,
    target: node,
    currentTarget: node,
    ...(extra ?? {})
  })
}

function keydown(node, key, extra) {
  const handler = node.props.onKeyDown
  assert(typeof handler === 'function', '节点没有 onKeyDown')
  handler({
    key,
    preventDefault() {},
    stopPropagation() {},
    target: node,
    currentTarget: node,
    ...(extra ?? {})
  })
}

/* ================================================================== */
/* 一套 harness                                                       */
/* ================================================================== */

async function setup(config) {
  const reconciler = createReconciler()
  const loaded = loadBundle(config.storage)
  const timers = loaded.timers
  const api = loaded.create(reconciler)
  const router = createRouter()
  const registrations = {
    dictionaries: [],
    bound: [],
    tabTypes: [],
    shortcuts: [],
    slots: [],
    slotInjects: [],
    openedTabs: [],
    rpcCalls: [],
    injects: []
  }
  const ctx = createFakeCtx(registrations, router)
  api.apply(ctx)

  const slot = registrations.slots.find((entry) => entry.registration.name === (config.dock ? 'main' : 'sidebar.right.pane.tab'))
  assert(slot !== undefined, 'apply() 没有注册 sidebar.right.pane.tab')
  assert(typeof api.__modules === 'function', '产物缺少 __modules 测试钩子')
  const loadModule = (id) => api.__modules(id)
  // 首屏快照是模块级的：每个用例从「没有快照」开始，断言才不会互相污染
  loadModule('./util/resource-cache.js').clearSnapshots()
  loadModule('./util/draft-cache.js').clearDrafts()
  // 用插件自己的 zh 字典渲染文案（插件不再导出 makeT：t 由宿主 locale 服务注入）
const ZH = loadModule('./i18n.js').zh
const t = (key, params) => {
  const template = Object.prototype.hasOwnProperty.call(ZH, key) ? ZH[key] : key
  if (params === undefined || params === null) return template
  return String(template).replace(/\{(\w+)\}/g, (whole, name) => (
    Object.prototype.hasOwnProperty.call(params, name) ? String(params[name]) : whole
  ))
}

  // 路由必须在 render 之前装好：Panel 的解析 effect 在首帧就会发 project/resolve。
  for (const [endpoint, handler] of Object.entries(config.routes ?? {})) router.on(endpoint, handler)
  // 储存库汇总：用例不关心数字时给空结果，避免每个老用例都要补一条路由
  if (config.routes === undefined || config.routes['roots/stats'] === undefined) {
    router.on('roots/stats', () => sayOk({ summaries: [] }))
  }

  const cwd = config.cwd ?? 'C:/work/project'
  const props = {
    sessionId: 'session-1',
    t,
    useSessions: (selector) => selector(config.sessions ?? { byId: { 'session-1': { cwd } } }),
    useWorkspaces: (selector) => selector(config.workspaces ?? { items: [], phase: 'ready', state: 'idle', error: null }),
    useTabInfo: () => ({ tab: { id: 't', kind: 'git', signal: { aborted: false }, actions: {} } }),
    renderSlot: () => null
  }

  reconciler.render(reconciler.createElement(slot.component, props), {})
  const plugin = {
    api,
    loadModule,
    t,
    router,
    reconciler,
    timers,
    registrations,
    ctx,
    document: loaded.fakeDocument,
    window: loaded.fakeWindow,
    get tree() { return reconciler.tree },
    get frameSeq() { return reconciler.frameSeq },
    flush(turns) { return flush(reconciler, turns) },
    unmount() {
      router.stop()
      reconciler.unmount()
    },
    /** 落到具体节点上的查询糖（当前帧）。 */
    all(predicate) { return findAll(reconciler.tree, predicate) },
    one(predicate) { return findOne(reconciler.tree, predicate) },
    class(name) { return byClass(reconciler.tree, name) },
    text() { return textOf(reconciler.tree) },
    /** 选中行（data-dgp-path + data-dgp-row=file）。 */
    fileRow(relPath, tree) {
      return findOne(tree ?? reconciler.tree, (node) => (
        isHost(node)
        && node.props['data-dgp-path'] === relPath
        && node.props['data-dgp-row'] === 'file'
      ))
    },
    /* ---- 帧历史：缺陷 #1 让 Panel 在「有内容」/「骨架屏」之间来回提交， ---- */
    /*      结构断言取「真正提交过的那一帧」（等价于浏览器里 MutationObserver 抓画面）。 */
    framesSince(seq) {
      return reconciler.frames.filter((frame) => frame.seq > (seq ?? 0))
    },
    /** 最近一帧满足 predicate(tree) 的树；没有就返回 null。 */
    findFrame(predicate, since) {
      const list = reconciler.frames
      for (let i = list.length - 1; i >= 0; i -= 1) {
        const frame = list[i]
        if (frame.seq <= (since ?? 0)) break
        if (predicate(frame.tree) === true) return frame.tree
      }
      return null
    },
    /** 最近一帧里同时含 changes 行 / diff 行 / 文件行的树。 */
    changesFrame(since) {
      return plugin.findFrame((tree) => byAttr(tree, 'data-dgp-row', 'file').length > 0, since)
    },
    diffFrame(since) {
      return plugin.findFrame((tree) => findAll(tree, (node) => (
        isHost(node) && hasClass(node, 'dgp-diff-row') && attr(node, 'data-kind') !== undefined
      )).length > 0, since)
    },
    /** 编辑器出现（文件模式）的那一帧。 */
    fileFrame(since) {
      return plugin.findFrame((tree) => byClass(tree, 'dgp-editor-input').length > 0, since)
    }
  }
  return plugin
}

async function withPanel(config, body) {
  const panel = await setup(config)
  try {
    await body(panel)
  } finally {
    if (panel.router.overflow === true) {
      console.log('        (提示：本用例触到了 RPC 调用上限 ' + MAX_RPC_CALLS + '，后台请求风暴被截断)')
    }
    panel.unmount()
  }
}

async function flush(reconciler, turns) {
  const total = typeof turns === 'number' ? turns : MAX_FLUSH_TURNS
  for (let turn = 0; turn < total; turn += 1) {
    await new Promise((resolve) => setImmediate(resolve))
    reconciler.flushSync()
  }
}

/* ================================================================== */
/* 夹具                                                                */
/* ================================================================== */

const PROJECT = 'C:/work/project'

const ROOT = {
  id: 'root-1', path: PROJECT, repoRoot: PROJECT, name: 'project',
  kind: 'primary', isGit: true, branch: 'main'
}
const ROOT_OTHER = {
  id: 'root-2', path: 'C:/work/other', repoRoot: 'C:/work/other', name: 'other',
  kind: 'extra', isGit: true, branch: 'dev'
}
const ROOT_PLAIN = {
  id: 'root-3', path: 'C:/work/plain', repoRoot: null, name: 'plain',
  kind: 'primary', isGit: false, branch: null
}

function file(overrides) {
  return {
    status: 'M', staged: false, unstaged: false, untracked: false,
    conflicted: false, adds: 0, dels: 0, binary: false,
    ...overrides
  }
}

/** 3 个文件：仅暂存 / 仅未暂存 / 未跟踪（各占一组，组内只有 1 项 → 直接是文件行）。 */
function statusThree() {
  return {
    repoRoot: PROJECT,
    branch: 'main',
    head: 'abc1234',
    detached: false,
    remoteUrl: 'git@github.com:alice/app.git',
    upstream: 'origin/main',
    ahead: 1,
    behind: 0,
    // 默认已和远端一致：只有专门测「同步状态」的用例才覆盖它
    sync: { state: 'synced', ahead: 0, behind: 0 },
    files: [
      file({ path: 'util.ts', status: 'M', staged: true, adds: 2, dels: 0 }),
      file({ path: 'app.js', status: 'M', unstaged: true, adds: 3, dels: 1 }),
      file({ path: 'notes.txt', status: '?', untracked: true })
    ],
    counts: { total: 3, staged: 1, unstaged: 1, untracked: 1, conflicted: 0 },
    truncated: false
  }
}

/** 多一个 MM 文件（both.js 同时暂存 + 未暂存），用来验证 onSelect(entry, groupKey)。 */
function statusWithBoth() {
  const status = statusThree()
  status.files.splice(1, 0, file({ path: 'both.js', status: 'M', staged: true, unstaged: true, adds: 1, dels: 1 }))
  status.counts = { total: 4, staged: 2, unstaged: 2, untracked: 1, conflicted: 0 }
  return status
}

function diffText() {
  return {
    kind: 'text',
    language: 'javascript',
    stats: { adds: 2, dels: 1 },
    hunks: [{
      header: '@@ -1,3 +1,4 @@',
      section: 'function demo()',
      oldStart: 1,
      oldLines: 3,
      newStart: 1,
      newLines: 4,
      lines: [
        { kind: 'ctx', oldLine: 1, newLine: 1, text: 'const a = 1' },
        { kind: 'del', oldLine: 2, text: 'const b = 2' },
        { kind: 'add', newLine: 2, text: 'const b = 3' },
        { kind: 'add', newLine: 3, text: 'const c = 4' },
        { kind: 'ctx', oldLine: 3, newLine: 4, text: 'return a' }
      ]
    }]
  }
}

function fileText() {
  return {
    kind: 'text',
    text: 'const a = 1\n// note\n\nfunction demo() {\n  return a\n}\n',
    size: 52,
    language: 'javascript',
    eol: 'lf',
    lines: 6
  }
}

function resolveOk(roots, projectRoot) {
  return { ok: true, value: { projectRoot: projectRoot ?? (roots[0] ? roots[0].path : null), roots, warnings: [] } }
}

function sayOk(value) { return { ok: true, value } }
function sayFail(code, message, details) {
  return { ok: false, error: { code, message, details: details ?? {} } }
}

/**
 * branches/list 的标准回包。
 *
 * 契约要求：`{branches, current, state}`。分支菜单的创建区完全依赖 `state`
 * （脏计数 / 进行中操作 / 是否 unborn），所以每个用例都必须给出来 —— 缺了就是违约，
 * 而不是「让界面自己兜底」。
 */
function branchesOk(branches, overrides) {
  const currentBranch = branches.find((branch) => branch.current === true)
  const patch = overrides ?? {}
  return {
    branches,
    current: patch.current !== undefined ? patch.current : (currentBranch === undefined ? null : currentBranch.name),
    state: {
      head: 'aaa1111',
      detached: false,
      unborn: false,
      inProgress: null,
      dirty: { total: 0, staged: 0, unstaged: 0, untracked: 0, conflicted: 0 },
      ...(patch.state ?? {})
    }
  }
}

/** 工具条上的「远端」页签按钮（变更 / 文件 / 远端 的第三个）。 */
function remoteTab(panel) {
  return panel.all((node) => isHost(node) && hasClass(node, 'dgp-seg-btn'))[2]
}

/** 远端页签顶部的账号 chip（顺序 = 账号列表顺序）。 */
function accountChips(panel) {
  return panel.all((node) => isHost(node) && attr(node, 'data-dgp-account') !== undefined)
}

/** 当前处于选中态的账号 id（正常情况只有一个）。 */
function activeAccounts(panel) {
  return accountChips(panel)
    .filter((node) => attr(node, 'data-active') === 'true')
    .map((node) => attr(node, 'data-dgp-account'))
}

/** 两个平台各一个账号：用来验证「记住的是哪一个」。 */
function twoAccounts() {
  return sayOk({
    accounts: [
      { id: 'github:alice', provider: 'github', login: 'alice', label: '工作号', providerLabel: 'GitHub' },
      { id: 'gitee:bob', provider: 'gitee', login: 'bob', label: '私人号', providerLabel: 'Gitee' }
    ],
    providers: [{ id: 'github', label: 'GitHub' }, { id: 'gitee', label: 'Gitee' }]
  })
}

/** 工作区记忆的存储 key（store.js 里的 REMOTE_ACCOUNTS_KEY）。 */
const REMOTE_ACCOUNTS = 'dsh-git-panel:remote-accounts:v1'

/**
 * 手动刷新现在的入口是「⋯」菜单里的「立即刷新」（工具条上的刷新按钮已去掉，
 * 版本号 chip 换成「检测更新」）。这里封装成一次点击序列。
 */
async function refreshViaMenu(panel) {
  const more = findOne(panel.tree, (node) => (
    isHost(node) && node.type === 'button' && attr(node, 'title') === panel.t('toolbar.more')
  ))
  assert(more !== null, '找不到「更多」按钮')
  click(more)
  await panel.flush()
  const item = findOne(panel.tree, (node) => (
    isHost(node) && node.type === 'button' && textOf(node).includes(panel.t('toolbar.refreshNow'))
  ))
  assert(item !== null, '菜单里找不到「立即刷新」')
  click(item)
  await panel.flush()
}

/* ================================================================== */
/* harness 自检（不碰插件，证明 reconciler 的语义是对的）               */
/* ================================================================== */

test('harness 自检：实例状态 / 依赖与清理 / effect 内 setState / key 不外泄 / 不收敛保护', async () => {
  const r = createReconciler()
  const log = []
  const miniFlush = async () => {
    await new Promise((resolve) => setImmediate(resolve))
    r.flushSync()
  }

  function Counter(props) {
    const [n, setN] = r.useState(0)
    r.useEffect(() => {
      log.push('effect:' + props.name + ':' + n)
      return () => log.push('cleanup:' + props.name + ':' + n)
    }, [n])
    r.useEffect(() => { log.push('once:' + props.name) }, [])
    return r.createElement('button', {
      key: 'k-' + props.name,
      'data-name': props.name,
      onClick: () => setN((value) => value + 1)
    }, String(n))
  }

  function Lazy() {
    const [ready, setReady] = r.useState('no')
    r.useEffect(() => { setReady('yes') }, [])
    return r.createElement('span', { 'data-lazy': '' }, ready)
  }

  r.render(r.createElement('div', null,
    r.createElement(Counter, { name: 'a' }),
    r.createElement(Counter, { name: 'b' }),
    r.createElement(Lazy, null),
    r.createElement('i', null, 'tail')), {})
  await miniFlush()

  const buttons = findAll(r.tree, (node) => isHost(node) && node.type === 'button')
  eq(buttons.length, 2, '两个 Counter 实例')
  eq(buttons.map(textOf), ['0', '0'], '同一组件在不同位置各持一份 state')
  eq(Object.prototype.hasOwnProperty.call(buttons[0].props, 'key'), false, 'key 不应泄漏到宿主 props')
  eq(attr(buttons[1], 'data-name'), 'b', '普通 props 正常透传')
  eq(textOf(findOne(r.tree, (node) => isHost(node) && node.props['data-lazy'] !== undefined)), 'yes', 'effect 里的 setState 也能生效')
  eq(textOf(findOne(r.tree, (node) => node.type === 'i')), 'tail', '普通子节点渲染')

  click(buttons[0])
  await miniFlush()
  eq(findAll(r.tree, (node) => isHost(node) && node.type === 'button').map(textOf), ['1', '0'], '点第一个只改它自己的 state')
  assert(log.includes('effect:a:1'), '依赖 [n] 变化后应重跑 effect: ' + log.join(','))
  assert(log.includes('cleanup:a:0'), '依赖变化前应先跑上一次的 cleanup: ' + log.join(','))
  eq(log.filter((item) => item === 'once:a').length, 1, '[] 依赖只跑一次')

  r.unmount()
  assert(log.includes('cleanup:a:1') && log.includes('cleanup:b:0'), 'unmount 应跑掉所有 cleanup: ' + log.join(','))

  // 不收敛保护：每遍都 setState 的组件必须被 10 遍上限拦住
  const runaway = createReconciler()
  function Bad() {
    const [value, setValue] = runaway.useState(0)
    runaway.useEffect(() => { setValue(value + 1) })
    return runaway.createElement('div', null, String(value))
  }
  let thrown = null
  try {
    runaway.render(runaway.createElement(Bad, null), {})
  } catch (error) {
    thrown = error
  }
  assert(thrown !== null && /did not settle/.test(thrown.message), '不收敛时应抛 render did not settle，实际: ' + thrown)
})

/* ================================================================== */
/* 用例 1：挂载 → 解析根 → status → 分组行                              */
/* ================================================================== */

test('用例 1：挂载 → 解析根 → status → 分组与行', async () => {
  const status = statusThree()
  await withPanel({
    routes: {
      'project/resolve': () => resolveOk([ROOT], PROJECT),
      status: () => sayOk(status)
    }
  }, async (panel) => {
    await panel.flush()

    // project/resolve 用 sessionId 发起（Panel 有 sessionId 就不发 cwd）
    const resolveCalls = panel.router.all('project/resolve')
    eq(resolveCalls.length, 1, 'project/resolve 应只调用一次')
    eq(resolveCalls[0].payload, { sessionId: 'session-1' }, 'project/resolve 载荷')
    eq(resolveCalls[0].channel, CHANNEL, 'RPC channel')

    // status 只带 rootPath
    const statusCalls = panel.router.all('status')
    assert(statusCalls.length >= 1, '没有发 status')
    eq(statusCalls[0].payload, { rootPath: PROJECT }, 'status 载荷')

    // 变更模式的仓库切换在「储存库」列表里，顶栏不再有下拉（胶囊只属于文件模式）
    eq(panel.class('dgp-pill').length, 0, '变更模式不应有顶栏胶囊')
    const repoList = panel.class('dgp-repolist')[0]
    assert(repoList !== undefined, '缺少「储存库」区域')
    eq(textOf(repoList).includes('储存库'), true, '储存库标题')
    const repoRows = byAttr(repoList, 'data-dgp-repo')
    eq(repoRows.length, 1, '只有一个仓库时应有一行')
    eq(attr(repoRows[0], 'data-active'), 'true', '当前仓库应高亮')
    assert(textOf(repoRows[0]).includes('project'), '行里应有仓库名，实际 ' + textOf(repoRows[0]))
    const branchMark = byAttr(repoList, 'data-dgp-branch')[0]
    assert(branchMark !== undefined, '仓库行最右侧应有分支按钮')
    eq(branchMark.type, 'button', '当前分支是独立按钮')
    assert(textOf(branchMark).includes('main'), '分支按钮显示当前分支，实际 ' + textOf(branchMark))
    eq(textOf(repoRows[0]).includes('main'), false, '点仓库名的那一截不含分支名')

    // 顶层结构
    eq(panel.class('dgp-root').length, 1, '.dgp-root 数量')
    eq(panel.class('dgp-toolbar').length, 1, '.dgp-toolbar 数量')
    eq(panel.class('dgp-filter').length, 1, '.dgp-filter 数量')

    // 变更列表结构：取「真正提交过」的那一帧（缺陷 #1 让面板在内容/骨架屏之间摆动，见 xfail 诊断 1）
    const frame = panel.changesFrame()
    assert(frame !== null, '没有任何一帧渲染出变更行（见 xfail 诊断 1）')

    // 默认合并模式：未跟踪并进「未暂存」，所以只有两组，顺序固定
    const groups = byAttr(frame, 'data-dgp-group')
    eq(groups.map((node) => attr(node, 'data-dgp-group')), ['staged', 'unstaged'], '分组顺序（合并模式）')
    const unstagedGroup = groups.find((node) => attr(node, 'data-dgp-group') === 'unstaged')
    assert(byAttr(unstagedGroup, 'data-dgp-path').some((node) => attr(node, 'data-dgp-path') === 'notes.txt'),
      '未跟踪的 notes.txt 应该并进未暂存组')

    // 每个组 1 个文件 → 直接就是文件行，共 3 行
    const rows = byAttr(frame, 'data-dgp-row', 'file')
    eq(rows.length, 3, '文件行数量')
    eq(rows.map((node) => attr(node, 'data-dgp-path')).sort(), ['app.js', 'notes.txt', 'util.ts'], '文件行路径')

    // +N / −N（app.js 是 +3 / −1）
    const appRow = panel.fileRow('app.js', frame)
    assert(appRow !== null, '缺少 app.js 行')
    const appText = textOf(appRow)
    assert(appText.includes('+3'), 'app.js 行应显示 +3，实际 ' + appText)
    assert(appText.includes('\u22121'), 'app.js 行应显示 −1（U+2212），实际 ' + appText)

    // 单选：面板一次只渲染一条变更树
    eq(byAttr(frame, 'data-dgp-list', 'changes').length, 1, '变更树数量')
  })
})

/* ================================================================== */
/* 用例 1s：行尾 + / − 暂存与取消暂存                                   */
/* ================================================================== */

test('用例 1s：未暂存行点加号暂存，已暂存行点减号取消暂存', async () => {
  const stagedCalls = []
  await withPanel({
    routes: {
      'project/resolve': () => resolveOk([ROOT], PROJECT),
      status: () => sayOk(statusThree()),
      'index/stage': (payload) => {
        stagedCalls.push(payload)
        return sayOk({ path: payload.path, action: payload.action })
      }
    }
  }, async (panel) => {
    await panel.flush()

    // 操作按钮和文件行包在同一个 dgp-row-wrap 里，按这个容器配对，不靠全局顺序。
    const buttonFor = (groupKey, relPath, action) => {
      const group = byAttr(panel.tree, 'data-dgp-group', groupKey)[0]
      assert(group !== undefined, '缺少分组 ' + groupKey)
      const wrap = findOne(group, (node) => (
        isHost(node)
        && hasClass(node, 'dgp-row-wrap')
        && findOne(node, (child) => (
          isHost(child) && attr(child, 'data-dgp-path') === relPath && attr(child, 'data-dgp-row') === 'file'
        )) !== null
      ))
      assert(wrap !== null, groupKey + ' 里缺少 ' + relPath + ' 的行')
      const button = findOne(wrap, (node) => (
        isHost(node) && node.type === 'button' && attr(node, 'data-dgp-action') === action
      ))
      assert(button !== null, relPath + ' 缺少行尾按钮 ' + action)
      return button
    }

    const stageButton = buttonFor('unstaged', 'app.js', 'stage')
    const unstageButton = buttonFor('staged', 'util.ts', 'unstage')
    // 合并模式下未跟踪文件就在「未暂存」组里，同样带加号
    const untrackedButton = buttonFor('unstaged', 'notes.txt', 'stage')

    const mark = panel.router.mark()
    click(stageButton)
    await panel.flush()
    eq(stagedCalls.length, 1, '点一次只暂存一次')
    eq(stagedCalls[0], { rootPath: PROJECT, path: 'app.js', action: 'stage' }, '暂存载荷')
    assert(panel.router.all('status', mark).length >= 1, '暂存后应重读 status，文件才会换组')

    click(unstageButton)
    await panel.flush()
    eq(stagedCalls[1], { rootPath: PROJECT, path: 'util.ts', action: 'unstage' }, '取消暂存载荷')
  })
})

/* ================================================================== */
/* 用例 1s2：行尾退回（↶）—— 就地确认，只退这一个文件                     */
/* ================================================================== */

test('用例 1s2：未暂存行点退回 → 就地确认 → 只把这个文件的改动退掉', async () => {
  const discarded = []
  let round = 0
  const after = statusThree()
  after.files = after.files.filter((entry) => entry.path !== 'app.js')
  after.counts = { total: 2, staged: 1, unstaged: 0, untracked: 1, conflicted: 0 }

  await withPanel({
    routes: {
      'project/resolve': () => resolveOk([ROOT], PROJECT),
      status: () => {
        round += 1
        return sayOk(round === 1 ? statusThree() : after)
      },
      'index/discard': (payload) => {
        discarded.push(payload)
        return sayOk({ path: payload.path, action: 'discard', kind: 'reverted' })
      },
      diff: () => sayOk(diffText())
    }
  }, async (panel) => {
    await panel.flush()

    const rowButton = (relPath, action) => {
      const wrap = findOne(panel.tree, (node) => (
        isHost(node) && hasClass(node, 'dgp-row-wrap')
        && findOne(node, (child) => (
          isHost(child) && attr(child, 'data-dgp-path') === relPath && attr(child, 'data-dgp-row') === 'file'
        )) !== null
      ))
      assert(wrap !== null, '缺少 ' + relPath + ' 的行')
      const button = findOne(wrap, (node) => (
        isHost(node) && node.type === 'button' && attr(node, 'data-dgp-action') === action
      ))
      assert(button !== null, relPath + ' 缺少 ' + action + ' 按钮')
      return button
    }
    const confirmNode = () => findOne(panel.tree, (node) => (
      isHost(node) && attr(node, 'data-dgp-discard-confirm') !== undefined
    ))

    // 先选中这一行：退回之后它从列表消失，选中项与 diff 都要跟着清空
    const appRow = panel.fileRow('app.js')
    assert(appRow !== null, '缺少 app.js 行')
    click(appRow)
    await panel.flush()
    assert(panel.text().includes('const c = 4'), '选中后 diff 应渲染出来')

    const discardButton = rowButton('app.js', 'discard')
    eq(attr(discardButton, 'data-dgp-discard-kind'), 'revert', '已跟踪文件的退回 = 工作区回到索引')

    // 点 ↶ 只展开确认，不发请求（退回不可恢复）
    click(discardButton)
    await panel.flush()
    eq(discarded.length, 0, '点退回不应立刻发请求')
    const confirm = confirmNode()
    assert(confirm !== null, '应就地展开一行确认')
    eq(attr(confirm, 'data-dgp-discard-confirm'), 'revert', '确认的种类跟着行来')
    assert(textOf(confirm).includes('app.js'), '确认文案要点出文件名：' + textOf(confirm))

    // 取消：确认收起，仍然没有请求
    const cancelButton = findOne(confirm, (node) => isHost(node) && attr(node, 'data-dgp-discard-cancel') === 'true')
    assert(cancelButton !== null, '确认行里应有取消按钮')
    click(cancelButton)
    await panel.flush()
    eq(confirmNode(), null, '取消后确认应收起')
    eq(discarded.length, 0, '取消不应发请求')

    // 未跟踪文件的退回是删除，文案要说清
    click(rowButton('notes.txt', 'discard'))
    await panel.flush()
    eq(attr(confirmNode(), 'data-dgp-discard-confirm'), 'delete', '未跟踪文件的退回 = 删除')
    assert(textOf(confirmNode()).includes('删除'), '删除类文案要说清后果：' + textOf(confirmNode()))
    click(findOne(confirmNode(), (node) => isHost(node) && attr(node, 'data-dgp-discard-cancel') === 'true'))
    await panel.flush()

    // 确认：请求只带路径，宿主自己判定退回成什么
    const mark = panel.router.mark()
    click(rowButton('app.js', 'discard'))
    await panel.flush()
    click(findOne(confirmNode(), (node) => isHost(node) && attr(node, 'data-dgp-discard-run') === 'revert'))
    await panel.flush()

    eq(discarded.length, 1, '确认后只发一次')
    eq(discarded[0], { rootPath: PROJECT, path: 'app.js' }, '退回载荷只带仓库与路径')
    assert(panel.router.all('status', mark).length >= 1, '退回后要重读 status')
    assert(panel.fileRow('app.js') === null, '退回成功的文件应从列表消失')
    assert(!panel.text().includes('const c = 4'), '文件消失后 diff 要清空')
    eq(confirmNode(), null, '成功后退回确认态要收起')
  })
})

test('用例 1t：提交框在有暂存且有说明时可提交，生成按钮走 commit/message', async () => {  const commits = []
  const generated = []
  await withPanel({
    routes: {
      'project/resolve': () => resolveOk([ROOT], PROJECT),
      status: () => sayOk(statusThree()),
      commit: (payload) => {
        commits.push(payload)
        return sayOk({ head: 'def5678', subject: payload.message })
      },
      'commit/message': (payload) => {
        generated.push(payload)
        return sayOk({ message: 'feat: generated', model: 'kedaya-grok/grok-4.7', source: 'staged' })
      }
    }
  }, async (panel) => {
    await panel.flush()
    eq(panel.one((node) => isHost(node) && attr(node, 'data-dgp-commit') === 'submit'), null,
      '没有说明时不渲染提交按钮')

    const input = panel.one((node) => isHost(node) && attr(node, 'data-dgp-commit') === 'input')
    input.props.onChange({ target: { value: 'feat: add panel' } })
    await panel.flush()
    const submitReady = panel.one((node) => isHost(node) && attr(node, 'data-dgp-commit') === 'submit')
    eq(attr(submitReady, 'disabled'), false, '有暂存且有说明时可以提交')

    click(submitReady)
    await panel.flush()
    eq(commits.length, 1, '应提交一次')
    eq(commits[0].message, 'feat: add panel', '提交说明')
    eq(commits[0].rootPath, PROJECT, '提交的仓库')

    // 提交成功：同一条状态行显示结果（短 SHA + 主题），输入框清空
    const statusEl = () => panel.one((node) => isHost(node) && attr(node, 'data-dgp-commit') === 'status')
    const done = statusEl()
    eq(attr(done, 'data-kind'), 'note', '成功后状态行显示结果')
    eq(attr(done, 'data-tone'), 'info', '成功用 info 色调')
    const doneText = textOf(done)
    assert(doneText.includes('def5678'), '结果里要带新提交的短 SHA：' + doneText)
    assert(doneText.includes('feat: add panel'), '结果里要带提交主题：' + doneText)
    eq(attr(panel.one((node) => isHost(node) && attr(node, 'data-dgp-commit') === 'input'), 'value'), '',
      '提交后输入框清空')

    // 开始写新说明时结果提示立刻让位：有说明 + 有暂存时可以提交，状态行整行消失
    panel.one((node) => isHost(node) && attr(node, 'data-dgp-commit') === 'input')
      .props.onChange({ target: { value: 'feat: next' } })
    await panel.flush()
    eq(statusEl(), null, '输入后结果提示消失，状态行不再占位')

    const generate = panel.one((node) => isHost(node) && attr(node, 'data-dgp-commit') === 'generate')
    click(generate)
    await panel.flush()
    eq(generated.length, 1, '应请求一次生成')
    eq(attr(panel.one((node) => isHost(node) && attr(node, 'data-dgp-commit') === 'input'), 'value'),
      'feat: generated', '生成结果应填进输入框')
  })
})

test('用例 1z：只有未暂存改动也能提交（按钮可用，提交时先暂存全部）', async () => {
  const commits = []
  const onlyUnstaged = {
    ...statusThree(),
    files: [
      file({ path: 'app.js', status: 'M', unstaged: true, adds: 3, dels: 1 }),
      file({ path: 'notes.txt', status: '?', untracked: true })
    ],
    counts: { total: 2, staged: 0, unstaged: 1, untracked: 1, conflicted: 0 }
  }
  await withPanel({
    routes: {
      'project/resolve': () => resolveOk([ROOT], PROJECT),
      status: () => sayOk(onlyUnstaged),
      commit: (payload) => {
        commits.push(payload)
        return sayOk({ head: 'abc9999', subject: payload.message, includedUnstaged: true })
      }
    }
  }, async (panel) => {
    await panel.flush()
    const statusEl = () => panel.one((node) => isHost(node) && attr(node, 'data-dgp-commit') === 'status')
    const submitEl = () => panel.one((node) => isHost(node) && attr(node, 'data-dgp-commit') === 'submit')

    // 有改动但都没暂存：还没写说明，此时没有提交按钮
    eq(textOf(statusEl()), '填写提交说明后提交')
    eq(submitEl(), null, '没有说明时不渲染提交按钮')

    panel.one((node) => isHost(node) && attr(node, 'data-dgp-commit') === 'input')
      .props.onChange({ target: { value: 'feat: 全部提交' } })
    await panel.flush()
    eq(attr(submitEl(), 'disabled'), false, '只有未暂存改动 + 有说明时也能提交')
    eq(textOf(statusEl()), '没有已暂存的改动，提交时会先暂存全部', '提示说明会发生什么')

    click(submitEl())
    await panel.flush()
    eq(commits.length, 1, '应提交一次')
    eq(commits[0].message, 'feat: 全部提交')
  })
})

test('用例 1t2：生成成功后右上角变「重新生成 + 提交」两个图标，说明为空时不渲染提交', async () => {
  const commits = []
  await withPanel({
    routes: {
      'project/resolve': () => resolveOk([ROOT], PROJECT),
      status: () => sayOk(statusThree()),
      'commit/message': () => sayOk({ message: 'feat: generated', model: 'p1/m1', source: 'staged' }),
      commit: (payload) => {
        commits.push(payload)
        return sayOk({ head: 'abc1234', subject: payload.message })
      }
    }
  }, async (panel) => {
    await panel.flush()
    const mark = (name) => panel.one((node) => isHost(node) && attr(node, 'data-dgp-commit') === name)
    const submit = () => mark('submit')

    // 说明为空：右上角只有生成图标
    eq(submit(), null, '说明为空时没有提交按钮')
    const generate = mark('generate')
    assert(generate !== null, '应有生成按钮')
    eq(attr(generate, 'data-mode'), 'generate', '未生成时是生成态')
    eq(findAll(generate, (node) => isHost(node) && node.type === 'svg').length, 1, '生成按钮是 SVG')

    // 生成成功：同一个位置变成两个 SVG，重新生成 + 提交
    click(generate)
    await panel.flush()
    eq(attr(mark('input'), 'value'), 'feat: generated', '生成结果写进输入框')
    const regenerate = mark('generate')
    eq(attr(regenerate, 'data-mode'), 'regenerate', '有说明后生成按钮变重新生成')
    assert(attr(regenerate, 'title').includes('重新生成'), '重新生成要有明确 title：' + attr(regenerate, 'title'))
    const ready = submit()
    assert(ready !== null, '有说明时应出现提交按钮')
    eq(attr(ready, 'disabled'), false, '有说明且有改动时可提交')
    eq(attr(ready, 'title'), '提交', '提交图标 title')
    eq(findAll(ready, (node) => isHost(node) && node.type === 'svg').length, 1, '提交按钮也是 SVG')
    eq(panel.all((node) => isHost(node) && attr(node, 'data-dgp-commit') === 'submit').length, 1,
      '提交按钮只有一个，底部旧按钮已移除')

    // 就在右上角点提交，不需要移动鼠标
    click(ready)
    await panel.flush()
    eq(commits.length, 1, '应提交一次')
    eq(commits[0].message, 'feat: generated', '提交的是刚生成的说明')
    eq(attr(mark('input'), 'value'), '', '提交后输入框清空')
    eq(submit(), null, '说明清空后提交按钮随之消失')
  })
})

test('用例 1u：设置按钮打开设置页，选择模型即保存', async () => {
  const saved = []
  await withPanel({
    routes: {
      'project/resolve': () => resolveOk([ROOT], PROJECT),
      status: () => sayOk(statusThree()),
      'models/list': () => sayOk({ models: [
        { ref: 'kedaya-grok/grok-4.7', provider: 'kedaya-grok', model: 'grok-4.7', providerLabel: 'Kedaya Grok', modelLabel: 'Grok 4.7' }
      ], failed: [] }),
      'settings/get': () => sayOk({ commitModel: null }),
      'settings/set': (payload) => {
        saved.push(payload)
        const split = (ref) => {
          const at = String(ref).indexOf('/')
          return { provider: String(ref).slice(0, at), model: String(ref).slice(at + 1) }
        }
        return sayOk({
          commitModel: payload.commitModel === undefined ? null : (payload.commitModel === null ? null : split(payload.commitModel)),
          reviewModel: payload.reviewModel === undefined ? null : (payload.reviewModel === null ? null : split(payload.reviewModel))
        })
      }
    }
  }, async (panel) => {
    await panel.flush()
    click(panel.one((node) => isHost(node) && attr(node, 'data-action') === 'open-settings'))
    await panel.flush()
    const view = panel.one((node) => isHost(node) && attr(node, 'data-dgp-view') === 'settings')
    assert(view !== null, '应进入设置页')
    const select = panel.one((node) => isHost(node) && attr(node, 'data-dgp-settings') === 'model')
    assert(select !== null, '应有模型下拉')
    select.props.onChange({ target: { value: 'kedaya-grok/grok-4.7' } })
    await panel.flush()
    eq(saved.length, 1, '选择即保存')
    eq(saved[0].commitModel, 'kedaya-grok/grok-4.7', '保存的模型')

    // 审阅模型是独立的一项：只改它时请求里只带 reviewModel
    const reviewSelect = panel.one((node) => isHost(node) && attr(node, 'data-dgp-settings') === 'review-model')
    assert(reviewSelect !== null, '设置页应有 AI 审阅模型下拉')
    reviewSelect.props.onChange({ target: { value: 'kedaya-grok/grok-4.7' } })
    await panel.flush()
    eq(Object.keys(saved[saved.length - 1]), ['reviewModel'], '只改审阅模型时不要带 commitModel')
    eq(saved[saved.length - 1].reviewModel, 'kedaya-grok/grok-4.7')
    click(panel.one((node) => isHost(node) && attr(node, 'data-dgp-settings') === 'back'))
    await panel.flush()
    eq(panel.one((node) => isHost(node) && attr(node, 'data-dgp-view') === 'settings'), null, '返回后离开设置页')
  })
})

test('提交说明思考设置：默认关闭、开启和档位保存、重新进入设置仍保留', async () => {
  let settings = { commitModel: { provider: 'p', model: 'm' }, commitThinking: false, commitReasoningEffort: null }
  const patches = []
  await withPanel({ routes: {
    'project/resolve': () => resolveOk([ROOT], PROJECT),
    status: () => sayOk(statusThree()),
    'models/list': () => sayOk({ models: [{ ref: 'p/m', provider: 'p', model: 'm', providerLabel: 'P', modelLabel: 'M',
      reasoning: { supported: true, toggleable: true, efforts: [{ id: 'off', name: 'Off' }, { id: 'low', name: 'Low' }, { id: 'high', name: 'High' }] } }], failed: [] }),
    'settings/get': () => sayOk(settings),
    'settings/set': (patch) => { patches.push(patch); settings = { ...settings, ...patch }; return sayOk(settings) }
  } }, async (panel) => {
    const control = (key) => panel.one((node) => isHost(node) && attr(node, 'data-dgp-settings') === key)
    await panel.flush()
    click(panel.one((node) => isHost(node) && attr(node, 'data-action') === 'open-settings'))
    await panel.flush()
    eq(control('commit-thinking').props.value, 'off')
    control('commit-thinking').props.onChange({ target: { value: 'on' } })
    await panel.flush()
    eq(patches[0], { commitThinking: true })
    control('commit-reasoning-effort').props.onChange({ target: { value: 'high' } })
    await panel.flush()
    eq(patches[1], { commitReasoningEffort: 'high' })
    click(control('back'))
    await panel.flush()
    click(panel.one((node) => isHost(node) && attr(node, 'data-action') === 'open-settings'))
    await panel.flush()
    eq(control('commit-thinking').props.value, 'on')
    eq(control('commit-reasoning-effort').props.value, 'high')
    control('commit-thinking').props.onChange({ target: { value: 'off' } })
    await panel.flush()
    eq(control('commit-reasoning-effort'), null)
    eq(settings.commitThinking, false)
  })
})

test('仓库扫描忽略设置：保存后更新仓库，可重新打开并清空', async () => {
  const saved = []
  const result = (roots, ignoredPaths) => sayOk({ projectRoot: PROJECT, roots, warnings: [], ignoredPaths })
  const worktree = { ...ROOT, id: PROJECT + '/worktree-ai', path: PROJECT + '/worktree-ai', name: 'worktree-ai', kind: 'discovered' }
  await withPanel({ routes: {
    'project/resolve': () => result([ROOT, worktree], []),
    status: () => sayOk(statusThree()),
    'models/list': () => sayOk({ models: [], failed: [] }),
    'settings/get': () => sayOk({ commitModel: null }),
    'roots/ignore/set': (payload) => {
      saved.push(payload)
      return result(payload.paths.length > 0 ? [ROOT] : [ROOT, worktree], payload.paths)
    }
  } }, async (panel) => {
    const control = (key) => panel.one((node) => isHost(node) && attr(node, 'data-dgp-settings') === key)
    const open = () => click(panel.one((node) => isHost(node) && attr(node, 'data-action') === 'open-settings'))
    const submit = () => panel.one((node) => isHost(node) && node.type === 'form' && typeof node.props.onSubmit === 'function').props.onSubmit({ preventDefault() {} })
    await panel.flush()
    open()
    await panel.flush()
    eq(control('ignored-paths').props.value, '')
    control('ignored-paths').props.onChange({ target: { value: '  worktree-ai  \n\n' } })
    await panel.flush()
    await submit()
    await panel.flush()
    eq(saved[0], { projectRoot: PROJECT, paths: ['worktree-ai'] })
    click(control('back'))
    await panel.flush()
    open()
    await panel.flush()
    eq(control('ignored-paths').props.value, 'worktree-ai')
    control('ignored-paths').props.onChange({ target: { value: '' } })
    await panel.flush()
    await submit()
    await panel.flush()
    eq(saved[1], { projectRoot: PROJECT, paths: [] })
  })
})

/* ================================================================== */
/* 用例 2：点选 → diff 载荷 → diff 行                                  */
/* ================================================================== */

test('用例 1C：远端页签列出账号与仓库，点「拉取」把仓库克隆到项目里', async () => {
  const clones = []
  await withPanel({
    routes: {
      'project/resolve': () => resolveOk([ROOT], PROJECT),
      status: () => sayOk(statusThree()),
      'accounts/list': () => sayOk({
        accounts: [{ id: 'github:alice', provider: 'github', login: 'alice', label: '工作号', providerLabel: 'GitHub' }],
        providers: [{ id: 'github', label: 'GitHub' }, { id: 'gitee', label: 'Gitee' }]
      }),
      'remote/repos': () => sayOk({
        repos: [{
          fullName: 'alice/app', name: 'app', private: false, description: '演示仓库', language: 'TypeScript',
          updatedAt: '2026-01-02T03:04:05Z', sizeKb: 120, defaultBranch: 'main',
          htmlUrl: 'https://github.com/alice/app', cloneUrl: 'https://github.com/alice/app.git',
          provider: 'github', accountId: 'github:alice'
        }],
        page: 1,
        hasMore: false
      }),
      'remote/clone': (payload) => {
        clones.push(payload)
        return sayOk({ path: PROJECT + '/app', name: 'app', fullName: 'alice/app' })
      }
    }
  }, async (panel) => {
    await panel.flush()
    const tabs = panel.all((node) => isHost(node) && hasClass(node, 'dgp-seg-btn'))
    click(tabs[2])
    await panel.flush()

    const chip = panel.one((node) => isHost(node) && attr(node, 'data-dgp-account') === 'github:alice')
    assert(chip !== null, '应有账号 chip')
    assert(textOf(chip).includes('工作号'), 'chip 显示账号备注名')

    const rows = panel.all((node) => isHost(node) && hasClass(node, 'dgp-remote-item'))
    eq(rows.length, 1, '应列出仓库')
    assert(textOf(rows[0]).includes('app'), '行里显示仓库名')
    assert(textOf(rows[0]).includes('演示仓库'), '行里显示描述')

    click(panel.one((node) => isHost(node) && attr(node, 'data-dgp-remote-clone') === 'alice/app'))
    await panel.flush()
    const folderInput = panel.one((node) => isHost(node) && attr(node, 'data-dgp-remote-folder') === 'alice/app')
    assert(folderInput !== null, '应出现目标文件夹输入框')
    eq(folderInput.props.value, 'app', '默认用仓库名')

    folderInput.props.onChange({ target: { value: 'my-app' } })
    await panel.flush()
    click(panel.one((node) => isHost(node) && attr(node, 'data-dgp-remote-confirm') === 'alice/app'))
    await panel.flush()

    eq(clones.length, 1, '应调用一次 remote/clone')
    eq(clones[0], {
      accountId: 'github:alice',
      fullName: 'alice/app',
      cloneUrl: 'https://github.com/alice/app.git',
      projectRoot: PROJECT,
      targetName: 'my-app'
    }, '克隆载荷')
  })
})

test('用例 1D：没有账号时远端页签给空态，可直接去设置', async () => {
  await withPanel({
    routes: {
      'project/resolve': () => resolveOk([ROOT], PROJECT),
      status: () => sayOk(statusThree()),
      'accounts/list': () => sayOk({ accounts: [], providers: [{ id: 'github', label: 'GitHub' }] })
    }
  }, async (panel) => {
    await panel.flush()
    click(panel.all((node) => isHost(node) && hasClass(node, 'dgp-seg-btn'))[2])
    await panel.flush()

    const empty = panel.one((node) => isHost(node) && attr(node, 'data-dgp-remote') === 'no-accounts')
    assert(empty !== null, '应给空态')
    click(panel.one((node) => isHost(node) && attr(node, 'data-dgp-remote') === 'open-settings'))
    await panel.flush()

    assert(panel.one((node) => isHost(node) && attr(node, 'data-dgp-view') === 'settings') !== null,
      '点「去设置」应打开设置页')
    assert(panel.one((node) => isHost(node) && attr(node, 'data-dgp-accounts') === 'add') !== null,
      '设置页应有添加账号的入口')
  })
})

/* ---------------------- 远端账号按工作区记忆（store + Panel） ---------------------- */

test('store：远端账号按工作区只存 id、坏数据不炸', async () => {
  const storage = createFakeStorage()
  await withPanel({
    storage,
    routes: {
      'project/resolve': () => resolveOk([ROOT], PROJECT),
      status: () => sayOk(statusThree())
    }
  }, async (panel) => {
    const store = panel.loadModule('./store.js')

    eq(store.readRemoteAccount(PROJECT), null, '一开始没有记忆')
    store.saveRemoteAccount(PROJECT, 'gitee:bob')
    eq(store.readRemoteAccount(PROJECT), 'gitee:bob', '记下后能读回来')
    eq(store.readRemoteAccount('C:/work/other'), null, '工作区之间互不影响')
    eq(JSON.parse(storage.raw(REMOTE_ACCOUNTS)), { 'C:/work/project': 'gitee:bob' },
      '键就是宿主下发的 projectRoot，值只有账号 id（provider:login）')

    // 坏数据：JSON 坏了 / 值类型不对 → 当作没有记忆，绝不抛异常把面板打挂
    storage.setItem(REMOTE_ACCOUNTS, '{oops')
    eq(store.readRemoteAccount(PROJECT), null, 'JSON 坏了按没有记忆处理')
    storage.setItem(REMOTE_ACCOUNTS, JSON.stringify({ 'C:/work/project': 42 }))
    eq(store.readRemoteAccount(PROJECT), null, '值不是非空字符串也按没有记忆处理')
  })
})

test('用例 1E：远端页签按工作区记住选中的账号（重开 / 切工作区都不退回第一个）', async () => {
  const storage = createFakeStorage()
  const OTHER = 'C:/work/other'
  const OTHER_ROOT = { ...ROOT, id: 'root-2', path: OTHER, repoRoot: OTHER, name: 'other' }
  const routesFor = (root, projectRoot) => ({
    'project/resolve': () => resolveOk([root], projectRoot),
    status: () => sayOk(statusThree()),
    'accounts/list': twoAccounts,
    'remote/repos': () => sayOk({ repos: [], page: 1, hasMore: false })
  })

  // 工作区 A：第一次进入用第一个账号；点选第二个后应立刻记住
  await withPanel({ storage, routes: routesFor(ROOT, PROJECT) }, async (panel) => {
    await panel.flush()
    click(remoteTab(panel))
    await panel.flush()
    eq(activeAccounts(panel), ['github:alice'], '第一次进入用第一个账号')
    eq(accountChips(panel).length, 2, '两个账号都要列出来')

    click(accountChips(panel)[1])
    await panel.flush()
    eq(activeAccounts(panel), ['gitee:bob'], '点选后选中态切到第二个账号')

    const saved = JSON.parse(storage.raw(REMOTE_ACCOUNTS))
    eq(saved, { 'C:/work/project': 'gitee:bob' }, '按 projectRoot 记下这个选择')
  })

  // 重新打开同一工作区：恢复上次选中的账号，而不是第一个
  await withPanel({ storage, routes: routesFor(ROOT, PROJECT) }, async (panel) => {
    await panel.flush()
    eq(activeAccounts(panel), ['gitee:bob'], '重开面板恢复上次选中的账号')
  })

  // 另一个工作区：只用自己的记忆（没有记忆就还是第一个），不会跟着 A 走
  await withPanel({ storage, routes: routesFor(OTHER_ROOT, OTHER) }, async (panel) => {
    await panel.flush()
    eq(activeAccounts(panel), ['github:alice'], '别的工作区不继承 A 的选择')
    click(accountChips(panel)[0])
    await panel.flush()
    eq(activeAccounts(panel), ['github:alice'], 'B 明确选中第一个账号')
    eq(JSON.parse(storage.raw(REMOTE_ACCOUNTS))['C:/work/other'], 'github:alice', 'B 记住的是自己的选择')
  })

  // 两个工作区各自恢复自己的选择（A=bob / B=alice，互不影响）
  await withPanel({ storage, routes: routesFor(OTHER_ROOT, OTHER) }, async (panel) => {
    await panel.flush()
    eq(activeAccounts(panel), ['github:alice'], '重开 B 恢复 B 的选择')
  })
  await withPanel({ storage, routes: routesFor(ROOT, PROJECT) }, async (panel) => {
    await panel.flush()
    eq(activeAccounts(panel), ['gitee:bob'], '切回 A 还是 A 的选择')
  })
})

test('用例 1F：记住的账号被删掉时回退到第一个，不崩', async () => {
  const storage = createFakeStorage({
    [REMOTE_ACCOUNTS]: JSON.stringify({ 'C:/work/project': 'gitee:gone' })
  })
  await withPanel({
    storage,
    routes: {
      'project/resolve': () => resolveOk([ROOT], PROJECT),
      status: () => sayOk(statusThree()),
      'accounts/list': () => sayOk({
        accounts: [{ id: 'github:alice', provider: 'github', login: 'alice', label: '工作号', providerLabel: 'GitHub' }],
        providers: [{ id: 'github', label: 'GitHub' }]
      }),
      'remote/repos': () => sayOk({ repos: [], page: 1, hasMore: false })
    }
  }, async (panel) => {
    await panel.flush()
    click(remoteTab(panel))
    await panel.flush()
    eq(activeAccounts(panel), ['github:alice'], '记的账号已不存在 → 回退到第一个')
    eq(accountChips(panel).length, 1, '只列出真实存在的账号')
  })
})

test('用例 1A：直接打开文件 Tab 默认浏览项目根', async () => {
  const calls = []
  await withPanel({
    routes: {
      'project/resolve': () => resolveOk([ROOT], PROJECT),
      status: () => sayOk(statusThree()),
      'tree/list': (payload) => {
        calls.push(payload)
        return sayOk({ entries: [], truncated: false })
      }
    }
  }, async (panel) => {
    await panel.flush()
    const filesTab = panel.all((node) => isHost(node) && hasClass(node, 'dgp-seg-btn'))
    click(filesTab[1])
    await panel.flush()

    assert(panel.class('dgp-pill').length === 0, '文件模式不应出现仓库下拉框')
    assert(panel.all((node) => isHost(node) && hasClass(node, 'dgp-rootpicker')).length === 0, '也不应有根选择器')
    eq(calls.length >= 1, true, '应去列目录')
    eq(calls[0].rootPath, PROJECT, '固定浏览项目根')
    eq(calls[0].path, '', '根目录')
  })
})

test('双击仓库行显示该仓库根，普通单击只选中仓库', async () => {
  await withPanel({ routes: {
    'project/resolve': () => resolveOk([ROOT, ROOT_OTHER], PROJECT),
    status: (payload) => sayOk({ ...statusThree(), repoRoot: payload.rootPath }),
    'tree/list': () => sayOk({ entries: [{ name: 'src', type: 'dir' }], truncated: false })
  } }, async (panel) => {
    await panel.flush()
    const repo = () => byAttr(panel.tree, 'data-dgp-repo', ROOT_OTHER.id)[0]
    click(repo())
    await panel.flush()
    eq(attr(panel.class('dgp-root')[0], 'data-mode'), 'changes', '单击仍停在变更 Tab')
    click(repo())
    repo().props.onDoubleClick()
    await panel.flush()

    eq(attr(panel.class('dgp-root')[0], 'data-mode'), 'files', '双击打开文件 Tab')
    eq(panel.router.all('tree/list').map((call) => call.payload), [{ rootPath: ROOT_OTHER.repoRoot, path: '' }], '仅列出双击的仓库根')
    eq(attr(byAttr(panel.tree, 'data-dgp-row', 'dir')[0], 'data-dgp-path'), 'src', '显示该仓库的目录')
    eq(panel.router.count('file/read'), 0, '打开仓库时不预览文件')
  })
})

for (const root of [ROOT_OTHER, { ...ROOT, path: PROJECT + '/workspace' }]) {
  test('双击变更文件展开所属 Git 根并预览内容：' + root.path, async () => {
    const path = 'src/lib/new name.js'
    const levels = {
      '': [{ name: 'src', type: 'dir' }],
      src: [{ name: 'lib', type: 'dir' }],
      'src/lib': [{ name: 'new name.js', type: 'file' }]
    }
    const record = { ...fileText(), text: 'const fromCorrectRepo = true\n' }
    await withPanel({ routes: {
      'project/resolve': () => resolveOk([ROOT_PLAIN, root], ROOT_PLAIN.path),
      status: () => sayOk({
        ...statusThree(), repoRoot: root.repoRoot,
        files: [file({ path, oldPath: 'old.js', status: 'R', staged: true })]
      }),
      diff: () => sayOk(diffText()),
      'tree/list': (payload) => sayOk({ entries: levels[payload.path], truncated: false }),
      'file/read': () => sayOk(record)
    } }, async (panel) => {
      await panel.flush()
      const filter = () => panel.one((node) => isHost(node) && node.props.type === 'search')
      filter().props.onChange({ target: { value: 'new name' } })
      await panel.flush()
      click(panel.fileRow(path))
      await panel.flush()
      eq(attr(panel.class('dgp-root')[0], 'data-mode'), 'changes', '单击继续查看 diff')
      click(panel.fileRow(path))
      panel.fileRow(path).props.onDoubleClick()
      await panel.flush()

      eq(attr(panel.class('dgp-root')[0], 'data-mode'), 'files', '双击打开文件 Tab')
      eq(filter().props.value, '', '清除变更筛选')
      eq(panel.router.all('tree/list').map((call) => call.payload), ['', 'src', 'src/lib'].map((dir) => ({ rootPath: root.repoRoot, path: dir })), '每级目录只读一次，使用 Git 根')
      eq(byAttr(panel.tree, 'data-dgp-row', 'dir').map((row) => [attr(row, 'data-dgp-path'), attr(row, 'data-open')]), [['src', 'true'], ['src/lib', 'true']], '展开所有父目录')
      const selected = panel.fileRow(path)
      eq(attr(selected, 'aria-selected'), 'true', '选中新路径')
      eq(attr(selected, 'data-cursor'), 'true', '游标跟随选中项')
      eq(panel.router.all('file/read').map((call) => call.payload), [{ rootPath: root.repoRoot, path }], '读取所属仓库的工作区文件')
      eq(panel.class('dgp-editor-input')[0]?.props.value, record.text, '编辑器显示文件内容')
    })
  })
}

test('用例 1B：点仓库行的分支名可以切换分支', async () => {
  const switches = []
  let resolveCalls = 0
  // 宿主在切分支后重新解析根时会返回新的 branch —— 行尾按钮必须跟着变
  let resolvedBranch = 'main'
  await withPanel({
    routes: {
      'project/resolve': () => {
        resolveCalls += 1
        return resolveOk([{ ...ROOT, branch: resolvedBranch }], PROJECT)
      },
      status: () => sayOk(statusThree()),
      'branches/list': () => sayOk(branchesOk([
        { name: 'main', local: true, current: resolvedBranch === 'main', remote: 'origin', upstream: 'origin/main', ahead: 1, behind: 0 },
        { name: 'feature', local: true, current: resolvedBranch === 'feature', remote: null, upstream: null, ahead: 0, behind: 0 }
      ])),
      'branch/switch': (payload) => {
        switches.push(payload)
        resolvedBranch = payload.name
        return sayOk({ branch: payload.name, head: 'aaa1111' })
      }
    }
  }, async (panel) => {
    await panel.flush()
    const before = resolveCalls
    click(panel.one((node) => isHost(node) && attr(node, 'data-dgp-repo') !== undefined))
    await panel.flush()
    eq(panel.all((node) => isHost(node) && hasClass(node, 'dgp-menu')).length, 0, '点仓库名不应打开分支菜单')

    const rowBranch = () => {
      const node = panel.one((item) => isHost(item) && attr(item, 'data-dgp-branch') !== undefined)
      return node === null ? null : textOf(node)
    }
    eq(rowBranch(), 'main', '行尾按钮显示当前分支')

    const branchButton = panel.one((node) => isHost(node) && attr(node, 'data-dgp-branch') !== undefined)
    click(branchButton)
    await panel.flush()

    const branchItems = panel.all((node) => isHost(node) && attr(node, 'data-menu-key') !== undefined
      && attr(node, 'data-menu-key').startsWith('branch:'))
    eq(branchItems.length, 2, '菜单里应列出两个分支')
    eq(branchItems.map((node) => attr(node, 'data-menu-key')), ['branch:main', 'branch:feature'], '顺序：当前分支在最前')
    eq(attr(branchItems[0], 'data-checked'), 'true', '当前分支打勾')
    assert(textOf(branchItems[0]).includes('↑1'), '领先要显示 ↑n：' + textOf(branchItems[0]))
    const badges = (node) => findAll(node, (child) => isHost(child) && hasClass(child, 'dgp-menu-badge'))
    eq(badges(branchItems[0]).map((node) => attr(node, 'data-active')), ['true', 'true'], 'main 本地与远程都亮')
    eq(badges(branchItems[1]).map((node) => attr(node, 'data-active')), ['true', 'false'], 'feature 只有本地亮')
    const feature = branchItems[1]

    click(feature)
    await panel.flush()
    eq(switches.length, 1, '应调用一次 branch/switch')
    eq(switches[0], { rootPath: PROJECT, name: 'feature' }, '切换载荷')
    eq(panel.all((node) => isHost(node) && hasClass(node, 'dgp-menu-item')).length, 0, '切完菜单应关闭')
    assert(resolveCalls > before, '切完要重新解析根，分支名才会更新')
    eq(rowBranch(), 'feature', '行尾按钮必须跟着显示切过去的分支')
  })
})

test('用例 1C：分支菜单输入名字后按当前 HEAD 创建并切过去（改动跟随）', async () => {
  const created = []
  let resolveCalls = 0
  await withPanel({
    routes: {
      'project/resolve': () => {
        resolveCalls += 1
        return resolveOk([ROOT], PROJECT)
      },
      status: () => sayOk(statusThree()),
      'branches/list': () => sayOk(branchesOk([
        { name: 'main', local: true, current: true, remote: 'origin', upstream: 'origin/main', ahead: 0, behind: 0 },
        { name: 'feature', local: true, current: false, remote: 'origin', upstream: null, ahead: 0, behind: 0 }
      ], { state: { dirty: { total: 3, staged: 1, unstaged: 1, untracked: 1, conflicted: 0 } } })),
      'branch/create': (payload) => {
        created.push(payload)
        return sayOk({
          branch: payload.name,
          head: 'bbb2222',
          previousBranch: 'main',
          previousHead: 'aaa1111',
          base: { ref: payload.base, kind: 'head', sha: 'aaa1111' },
          switched: payload.checkout,
          carried: { total: 3, staged: 1, unstaged: 1, untracked: 1, conflicted: 0 }
        })
      }
    }
  }, async (panel) => {
    await panel.flush()
    const before = resolveCalls
    click(panel.one((node) => isHost(node) && attr(node, 'data-dgp-branch') !== undefined))
    await panel.flush()

    const form = panel.one((node) => isHost(node) && attr(node, 'data-dgp-branch-create') === 'true')
    assert(form !== null, '分支菜单底部应有创建表单')
    const submit = panel.one((node) => isHost(node) && attr(node, 'data-dgp-branch-create-submit') === 'true')
    eq(attr(submit, 'disabled'), true, '没填名字时不能创建')
    eq(textOf(submit), '创建', '勾着「创建后切换」时按钮就是「创建」')

    // 脏工作区要如实显示改动计数（这是「改动会不会跟过去」的现场证据）
    const dirty = panel.one((node) => isHost(node) && attr(node, 'data-dgp-branch-dirty') === 'dirty')
    assert(dirty !== null, '脏工作区应显示改动计数')
    assert(textOf(dirty).includes('3 处改动'), '要写清有几处改动：' + textOf(dirty))

    // 起点默认是当前分支，且可以切成别的分支 / 远端分支
    const base = panel.one((node) => isHost(node) && attr(node, 'data-dgp-branch-base') !== undefined)
    eq(base.props.value, 'HEAD', '默认从当前 HEAD 创建')
    const baseValues = findAll(base, (node) => isHost(node) && node.type === 'option').map((node) => attr(node, 'value'))
    eq(baseValues, ['HEAD', 'feature', 'origin/main', 'origin/feature'], '起点候选：HEAD + 其它本地分支 + 远端分支')
    const baseLabels = findAll(base, (node) => isHost(node) && node.type === 'option').map((node) => textOf(node))
    eq(baseLabels, ['当前分支 main', 'feature（本地）', 'origin/main（远端）', 'origin/feature（远端）'],
      '选项要写清本地 / 远端：只写 origin/x 对不熟 git 的人等于天书')
    eq(panel.one((node) => isHost(node) && attr(node, 'data-dgp-branch-base-note') !== undefined), null,
      '起点是当前分支时不需要额外解释（默认路径不加仪式）')

    const input = panel.one((node) => isHost(node) && attr(node, 'data-dgp-branch-name') === 'true')
    input.props.onChange({ target: { value: '  topic  ' } })
    await panel.flush()
    const ready = panel.one((node) => isHost(node) && attr(node, 'data-dgp-branch-create-submit') === 'true')
    eq(attr(ready, 'disabled'), false, '填了名字就可以创建')

    panel.one((node) => isHost(node) && attr(node, 'data-dgp-branch-create') === 'true')
      .props.onSubmit({ preventDefault() {} })
    await panel.flush()
    eq(created.length, 1, '应调用一次 branch/create')
    eq(created[0], { rootPath: PROJECT, name: 'topic', base: 'HEAD', checkout: true }, '名字去空白、默认从 HEAD 建并切换')
    eq(panel.all((node) => isHost(node) && hasClass(node, 'dgp-menu')).length, 0, '创建后菜单应关闭')
    assert(resolveCalls > before, '创建后要重新解析根，行上的分支名才会换成新的')
    const note = panel.one((node) => isHost(node) && attr(node, 'data-update-note') !== undefined)
    assert(note !== null && textOf(note).includes('3 处改动已跟随'), '要有「改动已跟随、未提交」的确认：' + (note === null ? '(无提示)' : textOf(note)))
  })
})

test('用例 1C2：只建分支（取消勾选「创建后切换」）不发切换语义，按钮文案跟着变', async () => {
  const created = []
  await withPanel({
    routes: {
      'project/resolve': () => resolveOk([ROOT], PROJECT),
      status: () => sayOk(statusThree()),
      'branches/list': () => sayOk(branchesOk([
        { name: 'main', local: true, current: true, remote: 'origin', upstream: 'origin/main', ahead: 0, behind: 0 },
        { name: 'dev', local: true, current: false, remote: 'origin', upstream: null, ahead: 0, behind: 0 }
      ], { state: { dirty: { total: 1, staged: 0, unstaged: 1, untracked: 0, conflicted: 0 } } })),
      'branch/create': (payload) => {
        created.push(payload)
        return sayOk({
          branch: payload.name,
          head: 'aaa1111',
          previousBranch: 'main',
          previousHead: 'aaa1111',
          base: { ref: payload.base, kind: 'local', sha: 'ccc3333' },
          switched: false,
          carried: { total: 1, staged: 0, unstaged: 1, untracked: 0, conflicted: 0 }
        })
      }
    }
  }, async (panel) => {
    await panel.flush()
    click(panel.one((node) => isHost(node) && attr(node, 'data-dgp-branch') !== undefined))
    await panel.flush()

    const input = panel.one((node) => isHost(node) && attr(node, 'data-dgp-branch-name') === 'true')
    input.props.onChange({ target: { value: 'only' } })
    await panel.flush()

    // 换成别的起点：界面要用一句人话说明「新分支从哪开始、改动会怎样」
    panel.one((node) => isHost(node) && attr(node, 'data-dgp-branch-base') !== undefined)
      .props.onChange({ target: { value: 'dev' } })
    await panel.flush()
    const baseNote = panel.one((node) => isHost(node) && attr(node, 'data-dgp-branch-base-note') === 'dev')
    assert(baseNote !== null, '换成别的起点后要解释这句话')
    assert(textOf(baseNote).includes('dev') && textOf(baseNote).includes('1 处改动'),
      '要写清起点是哪、改动会怎么处理：' + textOf(baseNote))
    const check = panel.one((node) => isHost(node) && attr(node, 'data-dgp-branch-checkout') !== undefined)
    eq(check.props.checked, true, '默认勾着「创建后切换」')
    check.props.onChange({ target: { checked: false } })
    await panel.flush()

    const submit = panel.one((node) => isHost(node) && attr(node, 'data-dgp-branch-create-submit') === 'true')
    eq(textOf(submit), '只建分支', '不切换时按钮要说清只建分支')

    panel.one((node) => isHost(node) && attr(node, 'data-dgp-branch-create') === 'true')
      .props.onSubmit({ preventDefault() {} })
    await panel.flush()
    eq(created.length, 1)
    eq(created[0], { rootPath: PROJECT, name: 'only', base: 'dev', checkout: false }, '要把基准与不切换都发给宿主')
    const note = panel.one((node) => isHost(node) && attr(node, 'data-update-note') !== undefined)
    assert(note !== null && textOf(note).includes('未切换'), '只建分支的提示要说明没切过去：' + (note === null ? '(无提示)' : textOf(note)))
  })
})

test('用例 1C3：跨基准撞车时给出两个零风险出口，各自带着正确参数重试', async () => {
  const created = []
  await withPanel({
    routes: {
      'project/resolve': () => resolveOk([ROOT], PROJECT),
      status: () => sayOk(statusThree()),
      'branches/list': () => sayOk(branchesOk([
        { name: 'main', local: true, current: true, remote: 'origin', upstream: 'origin/main', ahead: 0, behind: 0 },
        { name: 'dev', local: true, current: false, remote: 'origin', upstream: null, ahead: 0, behind: 0 }
      ], { state: { dirty: { total: 2, staged: 0, unstaged: 2, untracked: 0, conflicted: 0 } } })),
      'branch/create': (payload) => {
        created.push(payload)
        if (payload.base === 'dev') {
          return sayFail('would-overwrite',
            '有 2 个文件的改动与 dev 的差异重叠，git 会拒绝这次切换：\n  a.ts\n  b.ts\n可以：改为从当前分支创建（改动零风险跟随），或者只建分支不切换。',
            { base: 'dev', tracked: ['a.ts', 'b.ts'], untracked: [] })
        }
        return sayOk({
          branch: payload.name,
          head: 'aaa1111',
          previousBranch: 'main',
          previousHead: 'aaa1111',
          base: { ref: payload.base, kind: 'head', sha: 'aaa1111' },
          switched: true,
          carried: { total: 2, staged: 0, unstaged: 2, untracked: 0, conflicted: 0 }
        })
      }
    }
  }, async (panel) => {
    await panel.flush()
    click(panel.one((node) => isHost(node) && attr(node, 'data-dgp-branch') !== undefined))
    await panel.flush()
    panel.one((node) => isHost(node) && attr(node, 'data-dgp-branch-name') === 'true')
      .props.onChange({ target: { value: 'feat' } })
    await panel.flush()
    panel.one((node) => isHost(node) && attr(node, 'data-dgp-branch-base') !== undefined)
      .props.onChange({ target: { value: 'dev' } })
    await panel.flush()
    panel.one((node) => isHost(node) && attr(node, 'data-dgp-branch-create') === 'true')
      .props.onSubmit({ preventDefault() {} })
    await panel.flush()

    // 撞车不是「失败」：菜单还开着，而且给出文件清单与两个出口
    const blocked = panel.one((node) => isHost(node) && attr(node, 'data-dgp-branch-blocked') === 'true')
    assert(blocked !== null, '撞车时要显示提示块而不是普通错误')
    assert(textOf(blocked).includes('a.ts'), '要列出撞车文件：' + textOf(blocked))
    const fromHead = panel.one((node) => isHost(node) && attr(node, 'data-dgp-branch-from-head') === 'true')
    const only = panel.one((node) => isHost(node) && attr(node, 'data-dgp-branch-only') === 'true')
    assert(fromHead !== null && only !== null, '必须提供两个出口')
    assert(!textOf(panel.one((node) => isHost(node) && hasClass(node, 'dgp-menu'))).includes('失败：'), '撞车不应再叠一条普通错误')

    // 出口一：改为从当前分支创建 → base 变成 HEAD，改动零风险跟随
    click(fromHead)
    await panel.flush()
    eq(created.length, 2)
    eq(created[1], { rootPath: PROJECT, name: 'feat', base: 'HEAD', checkout: true }, '出口一改的是基准')
    eq(panel.all((node) => isHost(node) && hasClass(node, 'dgp-menu')).length, 0, '成功后菜单关闭')
  })
})

test('用例 1C4：合并进行中只能「只建分支」，勾选框禁用并解释原因', async () => {
  const created = []
  await withPanel({
    routes: {
      'project/resolve': () => resolveOk([ROOT], PROJECT),
      status: () => sayOk(statusThree()),
      'branches/list': () => sayOk(branchesOk(
        [{ name: 'main', local: true, current: true, remote: null, upstream: null, ahead: 0, behind: 0 }],
        { state: { inProgress: 'merge' } }
      )),
      'branch/create': (payload) => {
        created.push(payload)
        return sayOk({
          branch: payload.name,
          head: 'aaa1111',
          previousBranch: 'main',
          previousHead: 'aaa1111',
          base: { ref: payload.base, kind: 'head', sha: 'aaa1111' },
          switched: false,
          carried: { total: 0, staged: 0, unstaged: 0, untracked: 0, conflicted: 0 }
        })
      }
    }
  }, async (panel) => {
    await panel.flush()
    click(panel.one((node) => isHost(node) && attr(node, 'data-dgp-branch') !== undefined))
    await panel.flush()

    const check = panel.one((node) => isHost(node) && attr(node, 'data-dgp-branch-checkout') !== undefined)
    eq(check.props.checked, false, '合并中不应默认勾着必然失败的切换')
    eq(check.props.disabled, true, '合并中切换勾选框要禁用')
    const hint = panel.one((node) => isHost(node) && attr(node, 'data-dgp-branch-dirty') === 'in-progress')
    assert(hint !== null, '要解释为什么不能切换')
    assert(textOf(hint).includes('合并进行中'), '文案要说明是合并在进行：' + textOf(hint))

    panel.one((node) => isHost(node) && attr(node, 'data-dgp-branch-name') === 'true')
      .props.onChange({ target: { value: 'during-merge' } })
    await panel.flush()
    panel.one((node) => isHost(node) && isHost(node) && attr(node, 'data-dgp-branch-create') === 'true')
      .props.onSubmit({ preventDefault() {} })
    await panel.flush()
    eq(created.length, 1)
    eq(created[0], { rootPath: PROJECT, name: 'during-merge', base: 'HEAD', checkout: false }, '只能只建分支')
  })
})

test('用例 1C5：输入的名字是已有远端分支时提示该把基准选成它', async () => {
  await withPanel({
    routes: {
      'project/resolve': () => resolveOk([ROOT], PROJECT),
      status: () => sayOk(statusThree()),
      'branches/list': () => sayOk(branchesOk([
        { name: 'main', local: true, current: true, remote: 'origin', upstream: 'origin/main', ahead: 0, behind: 0 },
        { name: 'topic', local: false, current: false, remote: 'origin', upstream: null, ahead: 0, behind: 0 }
      ]))
    }
  }, async (panel) => {
    await panel.flush()
    click(panel.one((node) => isHost(node) && attr(node, 'data-dgp-branch') !== undefined))
    await panel.flush()
    panel.one((node) => isHost(node) && attr(node, 'data-dgp-branch-name') === 'true')
      .props.onChange({ target: { value: 'topic' } })
    await panel.flush()
    const hint = panel.one((node) => isHost(node) && attr(node, 'data-dgp-branch-same-remote') === 'origin/topic')
    assert(hint !== null, '同名远端分支要提示，否则用户会以为建的是「远端那个分支的本地副本」')
    assert(textOf(hint).includes('origin/topic'), '提示里要带远端 ref：' + textOf(hint))
  })
})

test('用例 1F：没账号时远端页签就地添加账号，不用跳设置页', async () => {
  let accounts = []
  const added = []
  await withPanel({
    routes: {
      'project/resolve': () => resolveOk([ROOT], PROJECT),
      status: () => sayOk(statusThree()),
      'accounts/list': () => sayOk({
        accounts,
        providers: [
          { id: 'github', label: 'GitHub', tokenUrl: 'https://github.com/settings/tokens/new?scopes=repo' },
          { id: 'gitee', label: 'Gitee', tokenUrl: 'https://gitee.com/profile/personal_access_tokens' }
        ]
      }),
      'accounts/add': (payload) => {
        added.push(payload)
        accounts = [{
          id: payload.provider + ':alice',
          provider: payload.provider,
          login: 'alice',
          label: payload.label === '' ? 'alice' : payload.label,
          providerLabel: payload.provider === 'gitee' ? 'Gitee' : 'GitHub'
        }]
        return sayOk({ account: accounts[0] })
      },
      'remote/repos': () => sayOk({ repos: [], page: 1, hasMore: false })
    }
  }, async (panel) => {
    await panel.flush()
    click(panel.all((node) => isHost(node) && hasClass(node, 'dgp-seg-btn'))[2])
    await panel.flush()

    // 空态只给一个「添加账号」入口，平台在表单的下拉里选
    const addButtons = panel.all((node) => isHost(node) && attr(node, 'data-dgp-remote') === 'add-account')
    eq(addButtons.length, 1, '空态应有一个添加账号入口')

    click(addButtons[0])
    await panel.flush()
    const form = panel.one((node) => isHost(node) && attr(node, 'data-dgp-remote') === 'account-form')
    assert(form !== null, '点平台按钮应就地展开表单，而不是跳设置页')
    assert(panel.one((node) => isHost(node) && attr(node, 'data-dgp-view') === 'settings') === null,
      '不应跳到设置页')

    const providerSelect = panel.one((node) => isHost(node) && attr(node, 'data-dgp-remote') === 'account-provider')
    assert(providerSelect !== null, '表单里应有平台下拉')
    eq(providerSelect.props.value, 'github', '默认选中第一个平台')

    click(panel.one((node) => isHost(node) && attr(node, 'data-dgp-remote') === 'open-token-page'))
    await panel.flush()
    eq(panel.window.opened.length, 1, '应打开令牌页面')
    assert(panel.window.opened[0].url.includes('github.com/settings/tokens'), '打开的是 GitHub 令牌页')

    // 打开成功后要告诉用户下一步做什么
    const hint = panel.one((node) => isHost(node) && attr(node, 'data-dgp-remote') === 'token-hint')
    assert(hint !== null, '点过获取令牌后应有提示')
    assert(textOf(hint).includes('已在浏览器打开'), '提示文案：' + textOf(hint))

    panel.one((node) => isHost(node) && attr(node, 'data-dgp-remote') === 'account-token')
      .props.onChange({ target: { value: 'ghp_zzz' } })
    await panel.flush()
    click(panel.one((node) => isHost(node) && attr(node, 'data-dgp-remote') === 'account-submit'))
    await panel.flush()

    eq(added.length, 1, '应调用一次 accounts/add')
    eq(added[0], { provider: 'github', label: '', token: 'ghp_zzz' }, '添加载荷')
    eq(panel.one((node) => isHost(node) && attr(node, 'data-dgp-remote') === 'account-form'), null,
      '成功后表单应收起')
    assert(panel.one((node) => isHost(node) && attr(node, 'data-dgp-account') === 'github:alice') !== null,
      '添加成功后出现账号 chip')
  })
})

test('用例 1G：已有账号时点 ＋ 也能就地添加', async () => {
  await withPanel({
    routes: {
      'project/resolve': () => resolveOk([ROOT], PROJECT),
      status: () => sayOk(statusThree()),
      'accounts/list': () => sayOk({
        accounts: [{ id: 'github:alice', provider: 'github', login: 'alice', label: '工作号', providerLabel: 'GitHub' }],
        providers: [{ id: 'github', label: 'GitHub', tokenUrl: 'https://github.com/settings/tokens/new' }]
      }),
      'remote/repos': () => sayOk({ repos: [], page: 1, hasMore: false })
    }
  }, async (panel) => {
    await panel.flush()
    click(panel.all((node) => isHost(node) && hasClass(node, 'dgp-seg-btn'))[2])
    await panel.flush()

    const add = panel.one((node) => isHost(node) && attr(node, 'data-dgp-remote') === 'add-account')
    assert(add !== null, '有账号时应有 ＋ 入口')
    click(add)
    await panel.flush()
    assert(panel.one((node) => isHost(node) && attr(node, 'data-dgp-remote') === 'account-form') !== null,
      '点 ＋ 应展开表单')
    click(panel.one((node) => isHost(node) && attr(node, 'data-dgp-remote') === 'account-cancel'))
    await panel.flush()
    eq(panel.one((node) => isHost(node) && attr(node, 'data-dgp-remote') === 'account-form'), null, '取消应收起')
  })
})

test('用例 1G2：点 ＋ 时表单平台来自当前账号（不是账号 id）', async () => {
  await withPanel({
    routes: {
      'project/resolve': () => resolveOk([ROOT], PROJECT),
      status: () => sayOk(statusThree()),
      'accounts/list': () => sayOk({
        accounts: [{ id: 'gitee:bob', provider: 'gitee', login: 'bob', label: '私人号', providerLabel: 'Gitee' }],
        providers: [
          { id: 'github', label: 'GitHub', tokenUrl: 'https://github.com/settings/tokens/new' },
          { id: 'gitee', label: 'Gitee', tokenUrl: 'https://gitee.com/profile/personal_access_tokens' }
        ]
      }),
      'remote/repos': () => sayOk({ repos: [], page: 1, hasMore: false })
    }
  }, async (panel) => {
    await panel.flush()
    click(panel.all((node) => isHost(node) && hasClass(node, 'dgp-seg-btn'))[2])
    await panel.flush()
    click(panel.one((node) => isHost(node) && attr(node, 'data-dgp-remote') === 'add-account'))
    await panel.flush()
    const select = panel.one((node) => isHost(node) && attr(node, 'data-dgp-remote') === 'account-provider')
    eq(select.props.value, 'gitee', '平台下拉应是当前账号的平台')
    const options = panel.all((node) => isHost(node) && node.type === 'option').map((node) => attr(node, 'value'))
    assert(options.includes('gitee'), '下拉里应有该平台：' + JSON.stringify(options))
  })
})

test('用例 1C3：克隆失败后该行可重试，不能一直显示「克隆中」', async () => {
  const clones = []
  let fail = true
  await withPanel({
    routes: {
      'project/resolve': () => resolveOk([ROOT], PROJECT),
      status: () => sayOk(statusThree()),
      'accounts/list': () => sayOk({
        accounts: [{ id: 'github:alice', provider: 'github', login: 'alice', label: '工作号', providerLabel: 'GitHub' }],
        providers: [{ id: 'github', label: 'GitHub' }]
      }),
      'remote/repos': () => sayOk({
        repos: [{
          fullName: 'alice/app', name: 'app', private: false, description: '', language: 'Go',
          updatedAt: '', sizeKb: 1, defaultBranch: 'main', htmlUrl: '', cloneUrl: 'https://x',
          provider: 'github', accountId: 'github:alice'
        }],
        page: 1,
        hasMore: false
      }),
      'remote/detail': () => sayOk({
        repo: { fullName: 'alice/app', description: '', language: 'Go', private: false, defaultBranch: 'main', sizeKb: 1, stars: 0, forks: 0, updatedAt: '', htmlUrl: '', issuesUrl: 'x', pullsUrl: 'x' },
        issues: { total: 0, items: [] }, pulls: { total: 0, items: [] }, failures: []
      }),
      'remote/clone': (payload) => {
        clones.push(payload)
        if (fail) { fail = false; return sayFail('clone-failed', '网络断了') }
        return sayOk({ path: '/tmp/app', name: 'app', fullName: 'alice/app' })
      }
    }
  }, async (panel) => {
    await panel.flush()
    click(panel.all((node) => isHost(node) && hasClass(node, 'dgp-seg-btn'))[2])
    await panel.flush()

    click(panel.one((node) => isHost(node) && attr(node, 'data-dgp-remote-clone') === 'alice/app'))
    await panel.flush()
    click(panel.one((node) => isHost(node) && attr(node, 'data-dgp-remote-confirm') === 'alice/app'))
    await panel.flush()

    eq(clones.length, 1, '第一次克隆')
    assert(panel.one((node) => isHost(node) && attr(node, 'data-dgp-remote-cloning') === 'alice/app') === null,
      '失败后不能继续显示「克隆中」转圈')
    const retry = panel.one((node) => isHost(node) && attr(node, 'data-dgp-remote-retry') === 'alice/app')
    assert(retry !== null, '失败后应给重试按钮')
    click(retry)
    await panel.flush()
    click(panel.one((node) => isHost(node) && attr(node, 'data-dgp-remote-confirm') === 'alice/app'))
    await panel.flush()
    eq(clones.length, 2, '重试应再克隆一次')
  })
})

test('用例 1I：账号可以改备注名、显示并复制令牌', async () => {
  const updates = []
  const tokenReads = []
  await withPanel({
    routes: {
      'project/resolve': () => resolveOk([ROOT], PROJECT),
      status: () => sayOk(statusThree()),
      'models/list': () => sayOk({ models: [], failed: [] }),
      'settings/get': () => sayOk({ commitModel: null }),
      'accounts/list': () => sayOk({
        accounts: [{ id: 'github:alice', provider: 'github', login: 'alice', label: '工作号', providerLabel: 'GitHub' }],
        providers: [{ id: 'github', label: 'GitHub', tokenUrl: 'https://github.com/settings/tokens/new' }]
      }),
      'accounts/token': (payload) => {
        tokenReads.push(payload)
        return sayOk({ id: payload.id, token: 'ghp_secret_value' })
      },
      'accounts/update': (payload) => {
        updates.push(payload)
        return sayOk({
          account: { id: payload.id, provider: 'github', login: 'alice', label: payload.label, providerLabel: 'GitHub' }
        })
      }
    }
  }, async (panel) => {
    await panel.flush()
    click(panel.one((node) => isHost(node) && attr(node, 'data-action') === 'open-settings'))
    await panel.flush()

    click(panel.one((node) => isHost(node) && attr(node, 'data-dgp-account-edit') === 'github:alice'))
    await panel.flush()
    assert(panel.one((node) => isHost(node) && attr(node, 'data-dgp-accounts') === 'editor') !== null,
      '应展开编辑区')

    eq(tokenReads.length, 0, '没点显示之前不应读取令牌')
    click(panel.one((node) => isHost(node) && attr(node, 'data-dgp-accounts') === 'reveal-token'))
    await panel.flush()
    eq(tokenReads.length, 1, '点显示后应读取一次令牌')
    eq(tokenReads[0], { id: 'github:alice' })
    const tokenNode = panel.one((node) => isHost(node) && attr(node, 'data-dgp-accounts') === 'token-value')
    assert(tokenNode !== null, '应显示令牌原文')
    assert(textOf(tokenNode).includes('ghp_secret_value'), '显示的是真实令牌：' + textOf(tokenNode))

    click(panel.one((node) => isHost(node) && attr(node, 'data-dgp-accounts') === 'copy-token'))
    await panel.flush()
    const notice = panel.one((node) => isHost(node) && attr(node, 'data-dgp-accounts') === 'editor-notice')
    assert(notice !== null, '复制后应有反馈')
    assert(textOf(notice).includes('剪贴板'), '反馈要提到剪贴板：' + textOf(notice))

    panel.one((node) => isHost(node) && attr(node, 'data-dgp-accounts') === 'edit-label')
      .props.onChange({ target: { value: '新名字' } })
    await panel.flush()
    click(panel.one((node) => isHost(node) && attr(node, 'data-dgp-accounts') === 'save-account'))
    await panel.flush()
    eq(updates.length, 1, '应调用一次 accounts/update')
    eq(updates[0], { id: 'github:alice', label: '新名字', token: '' }, '保存载荷')
  })
})

test('用例 1J：选中远端仓库后，右侧显示代码概况与 issues / PR 数量', async () => {
  const detailCalls = []
  const 合并查询 = []
  const payload = (fullName) => ({
    repo: {
      fullName, description: '演示仓库', language: 'TypeScript', private: false,
      defaultBranch: 'main', sizeKb: 120, stars: 9, forks: 2, updatedAt: '2026-02-02T00:00:00Z',
      htmlUrl: 'https://github.com/alice/' + fullName.split('/')[1],
      issuesUrl: 'https://github.com/alice/' + fullName.split('/')[1] + '/issues',
      pullsUrl: 'https://github.com/alice/' + fullName.split('/')[1] + '/pulls'
    },
    issues: {
      total: 7,
      items: [{ number: 7, title: 'issue A', url: 'https://github.com/alice/app/issues/7', author: 'bob', comments: 0, createdAt: '2026-01-01T00:00:00Z' }]
    },
    pulls: {
      total: 3,
      items: [{ number: 3, title: 'PR three', url: 'https://github.com/alice/app/pull/3', author: 'carl', comments: 0, createdAt: '2026-01-02T00:00:00Z' }]
    },
    failures: []
  })
  await withPanel({
    routes: {
      'project/resolve': () => resolveOk([ROOT], PROJECT),
      status: () => sayOk(statusThree()),
      'accounts/list': () => sayOk({
        accounts: [{ id: 'github:alice', provider: 'github', login: 'alice', label: '工作号', providerLabel: 'GitHub' }],
        providers: [{ id: 'github', label: 'GitHub', tokenUrl: 'https://github.com/settings/tokens/new' }]
      }),
      'remote/repos': () => sayOk({
        repos: [
          { fullName: 'alice/app', name: 'app', private: false, description: '演示仓库', language: 'TypeScript', updatedAt: '2026-02-02T00:00:00Z', sizeKb: 120, defaultBranch: 'main', htmlUrl: 'https://github.com/alice/app', cloneUrl: 'https://github.com/alice/app.git', provider: 'github', accountId: 'github:alice' },
          { fullName: 'alice/tool', name: 'tool', private: true, description: '', language: 'Go', updatedAt: '', sizeKb: 8, defaultBranch: 'master', htmlUrl: 'https://github.com/alice/tool', cloneUrl: 'https://github.com/alice/tool.git', provider: 'github', accountId: 'github:alice' }
        ],
        page: 1,
        hasMore: false
      }),
      'remote/detail': (p) => {
        detailCalls.push(p)
        return sayOk(payload(p.fullName))
      },
      'remote/merged-pulls': (p) => {
        合并查询.push(p)
        return sayOk({ total: 1, items: [{ number: 8, title: '已合并 PR eight', author: 'alice', createdAt: '2026-01-01T00:00:00Z' }] })
      }
    }
  }, async (panel) => {
    await panel.flush()
    click(panel.all((node) => isHost(node) && hasClass(node, 'dgp-seg-btn'))[2])
    await panel.flush()

    // 列表加载完默认选中第一个，右侧直接有内容
    eq(detailCalls.length >= 1, true, '进入远端页签应自动读取第一个仓库的详情')
    eq(detailCalls[0], { accountId: 'github:alice', fullName: 'alice/app' }, '详情载荷')

    const issuesSection = panel.one((node) => isHost(node) && attr(node, 'data-dgp-section') === 'issues')
    const pullsSection = panel.one((node) => isHost(node) && attr(node, 'data-dgp-section') === 'pulls')
    assert(issuesSection !== null && pullsSection !== null, '右侧应有 issues 与 PR 两块')
    assert(textOf(issuesSection).includes('7 个未关闭'), 'issue 数量：' + textOf(issuesSection))
    assert(textOf(pullsSection).includes('3 个未关闭'), 'PR 数量：' + textOf(pullsSection))
    assert(textOf(issuesSection).includes('issue A'), '应列出最近 issue')
    assert(textOf(pullsSection).includes('PR three'), '应列出最近 PR')
    assert(textOf(panel.tree).includes('TypeScript'), '代码概况里应有语言')
    const 标签 = (状态) => panel.one((node) => isHost(node) && attr(node, 'data-dgp-pull-tab') === 状态)
    eq(标签('open').props['aria-selected'], true, '默认显示未合并')
    eq(合并查询.length, 0, '未切换前不读历史合并 PR')
    click(标签('merged')); await panel.flush()
    eq(合并查询.length, 1)
    assert(textOf(panel.tree).includes('已合并 PR eight'), '切换后显示已合并 PR')
    assert(!textOf(panel.one((node) => isHost(node) && attr(node, 'data-dgp-section') === 'pulls')).includes('PR three'), '不能混用未合并列表')
    click(标签('open')); await panel.flush()
    assert(textOf(panel.tree).includes('PR three'), '可以切回未合并')

    // 点第二个仓库 → 重新拉详情
    click(panel.one((node) => isHost(node) && attr(node, 'data-dgp-remote-item') === 'alice/tool'))
    await panel.flush()
    eq(detailCalls[detailCalls.length - 1], { accountId: 'github:alice', fullName: 'alice/tool' }, '切换仓库要重拉详情')
  })
})

test('用例 1K：点开 PR 能看详情并在面板里审查、合并', async () => {
  const reviews = []
  const merges = []
  const pullCalls = []
  await withPanel({
    routes: {
      'project/resolve': () => resolveOk([ROOT], PROJECT),
      status: () => sayOk(statusThree()),
      'accounts/list': () => sayOk({
        accounts: [{ id: 'github:alice', provider: 'github', login: 'alice', label: '工作号', providerLabel: 'GitHub' }],
        providers: [{ id: 'github', label: 'GitHub', tokenUrl: 'https://github.com/settings/tokens/new' }]
      }),
      'remote/repos': () => sayOk({
        repos: [{
          fullName: 'alice/app', name: 'app', private: false, description: '', language: 'TypeScript',
          updatedAt: '', sizeKb: 10, defaultBranch: 'main',
          htmlUrl: 'https://github.com/alice/app', cloneUrl: 'https://github.com/alice/app.git',
          provider: 'github', accountId: 'github:alice'
        }],
        page: 1,
        hasMore: false
      }),
      'remote/detail': () => sayOk({
        repo: {
          fullName: 'alice/app', description: '', language: 'TypeScript', private: false, defaultBranch: 'main',
          sizeKb: 10, stars: 1, forks: 0, updatedAt: '', htmlUrl: 'https://github.com/alice/app',
          issuesUrl: 'https://github.com/alice/app/issues', pullsUrl: 'https://github.com/alice/app/pulls'
        },
        issues: { total: 1, items: [] },
        pulls: {
          total: 1,
          items: [{ number: 7, title: 'Add remote panel', url: 'https://github.com/alice/app/pull/7', author: 'alice', comments: 0, createdAt: '' }]
        },
        failures: []
      }),
      'remote/pull': (payload) => {
        pullCalls.push(payload)
        return sayOk({
          pull: {
            number: payload.number, title: 'Add remote panel', body: 'body text', state: 'open', draft: false,
            merged: false, mergeable: true, author: 'alice', baseBranch: 'main', headBranch: 'feature/remote',
            additions: 120, deletions: 8, changedFiles: 6, commits: 3, createdAt: '', updatedAt: '',
            htmlUrl: 'https://github.com/alice/app/pull/7'
          },
          comments: [],
          files: [],
          commits: [],
          reviews: [{ author: 'bob', state: 'APPROVED', body: 'LGTM', submittedAt: '' }],
          capabilities: { verdicts: ['approve', 'request-changes', 'comment'], reviews: true, mergeMethods: ['merge', 'squash', 'rebase'], deleteBranch: true }
        })
      },
      'remote/pull/review': (payload) => {
        reviews.push(payload)
        return sayOk({ verdict: payload.verdict })
      },
      'remote/pull/merge': (payload) => {
        merges.push(payload)
        return sayOk({ merged: true, headBranch: 'feature/remote' })
      }
    }
  }, async (panel) => {
    await panel.flush()
    click(panel.all((node) => isHost(node) && hasClass(node, 'dgp-seg-btn'))[2])
    await panel.flush()

    // 点详情里的 PR 条目 → 面板内打开 PR 详情（不再跳浏览器）
    click(panel.one((node) => isHost(node) && attr(node, 'data-dgp-item') === 'pulls'))
    await panel.flush()
    eq(pullCalls.length, 1, '应请求一次 PR 详情')
    eq(pullCalls[0], { accountId: 'github:alice', fullName: 'alice/app', number: 7 }, 'PR 详情载荷')
    eq(panel.window.opened.length, 0, '不应打开浏览器')

    const detail = panel.one((node) => isHost(node) && attr(node, 'data-dgp-pull') === 'detail')
    assert(detail !== null, '右侧应显示 PR 详情')
    assert(textOf(detail).includes('Add remote panel'), '标题')
    assert(textOf(detail).includes('body text'), '正文')
    assert(textOf(detail).includes('LGTM'), '审查记录')

    // 审批
    panel.one((node) => isHost(node) && attr(node, 'data-dgp-pull') === 'note')
      .props.onChange({ target: { value: '可以合' } })
    await panel.flush()
    click(panel.one((node) => isHost(node) && attr(node, 'data-dgp-pull') === 'verdict-approve'))
    await panel.flush()
    eq(reviews.length, 1, '应提交一次审查')
    eq(reviews[0], { accountId: 'github:alice', fullName: 'alice/app', number: 7, verdict: 'approve', body: '可以合' })

    // 合并（选 squash、删源分支）
    const method = panel.one((node) => isHost(node) && attr(node, 'data-dgp-pull') === 'merge-method')
    method.props.onChange({ target: { value: 'squash' } })
    await panel.flush()
    // 合并是两步确认：第一次点只进入确认态，第二次才发请求
    click(panel.one((node) => isHost(node) && attr(node, 'data-dgp-pull') === 'merge-run'))
    await panel.flush()
    eq(merges.length, 0, '第一次点击不应直接合并')
    click(panel.one((node) => isHost(node) && attr(node, 'data-dgp-pull') === 'merge-confirm-run'))
    await panel.flush()
    eq(merges.length, 1, '应合并一次')
    eq(merges[0].method, 'squash')
    eq(merges[0].deleteBranch, true)

    // 合并后 PR 已关闭：详情应自动关闭，回到仓库详情，并给出提示
    eq(panel.one((node) => isHost(node) && attr(node, 'data-dgp-pull') === 'detail'), null, '合并后应自动离开 PR 详情')
    const notice = panel.one((node) => isHost(node) && attr(node, 'data-dgp-remote') === 'notice')
    assert(notice !== null, '合并后应有提示')
    assert(textOf(notice).includes('已合并'), '提示文案：' + textOf(notice))
    // 提示可以手动关闭
    click(panel.one((node) => isHost(node) && attr(node, 'data-dgp-remote') === 'notice-dismiss'))
    await panel.flush()
    eq(panel.one((node) => isHost(node) && attr(node, 'data-dgp-remote') === 'notice'), null, '提示可关闭')
  })
})

test('用例 1L：Gitee 的 PR 可以标记测试通过（合并门禁）', async () => {
  const tests = []
  let pullReads = 0
  await withPanel({
    routes: {
      'project/resolve': () => resolveOk([ROOT], PROJECT),
      status: () => sayOk(statusThree()),
      'accounts/list': () => sayOk({
        accounts: [{ id: 'gitee:bob', provider: 'gitee', login: 'bob', label: 'Gitee 号', providerLabel: 'Gitee' }],
        providers: [{ id: 'gitee', label: 'Gitee', tokenUrl: 'https://gitee.com/profile/personal_access_tokens' }]
      }),
      'remote/repos': () => sayOk({
        repos: [{
          fullName: 'bob/tool', name: 'tool', private: false, description: '', language: 'Go',
          updatedAt: '', sizeKb: 1, defaultBranch: 'master',
          htmlUrl: 'https://gitee.com/bob/tool', cloneUrl: 'https://gitee.com/bob/tool.git',
          provider: 'gitee', accountId: 'gitee:bob'
        }],
        page: 1,
        hasMore: false
      }),
      'remote/detail': () => sayOk({
        repo: {
          fullName: 'bob/tool', description: '', language: 'Go', private: false, defaultBranch: 'master',
          sizeKb: 1, stars: 0, forks: 0, updatedAt: '', htmlUrl: 'https://gitee.com/bob/tool',
          issuesUrl: 'https://gitee.com/bob/tool/issues', pullsUrl: 'https://gitee.com/bob/tool/pulls'
        },
        issues: { total: 0, items: [] },
        pulls: { total: 1, items: [{ number: 2, title: 'Fix thing', url: 'https://gitee.com/bob/tool/pulls/2', author: 'bob', comments: 0, createdAt: '' }] },
        failures: []
      }),
      'remote/pull': (payload) => {
        pullReads += 1
        return sayOk({
          pull: {
            number: payload.number, title: 'Fix thing', body: '', state: 'open', draft: false,
            merged: false, mergeable: true, author: 'bob', baseBranch: 'master', headBranch: 'dev',
            additions: 0, deletions: 0, changedFiles: 0, commits: 1, statsComplete: false,
            createdAt: '', updatedAt: '', htmlUrl: 'https://gitee.com/bob/tool/pulls/2'
          },
          comments: [],
          files: [],
          commits: [],
          reviews: [],
          capabilities: { verdicts: ['approve'], reviews: false, mergeMethods: ['merge', 'squash'], deleteBranch: true, test: true }
        })
      },
      'remote/pull/test': (payload) => {
        tests.push(payload)
        return sayOk({ tested: true })
      }
    }
  }, async (panel) => {
    await panel.flush()
    click(panel.all((node) => isHost(node) && hasClass(node, 'dgp-seg-btn'))[2])
    await panel.flush()
    click(panel.one((node) => isHost(node) && attr(node, 'data-dgp-item') === 'pulls'))
    await panel.flush()

    const gate = panel.one((node) => isHost(node) && attr(node, 'data-dgp-pull') === 'test-gate')
    assert(gate !== null, 'Gitee 的 PR 应有「标记测试通过」按钮')
    const before = pullReads
    click(gate)
    await panel.flush()

    eq(tests.length, 1, '应调用一次 remote/pull/test')
    eq(tests[0], { accountId: 'gitee:bob', fullName: 'bob/tool', number: 2 }, '载荷')
    assert(pullReads > before, '操作后应刷新 PR 详情')
    const notice = panel.one((node) => isHost(node) && attr(node, 'data-dgp-pull') === 'notice')
    assert(notice !== null, '成功应有提示')
    assert(textOf(notice).includes('测试通过'), '提示文案：' + textOf(notice))
  })
})

test('用例 1M：门禁状态并排显示，一键按钮按平台能力执行', async () => {
  const passes = []
  await withPanel({
    routes: {
      'project/resolve': () => resolveOk([ROOT], PROJECT),
      status: () => sayOk(statusThree()),
      'accounts/list': () => sayOk({
        accounts: [{ id: 'github:alice', provider: 'github', login: 'alice', label: '工作号', providerLabel: 'GitHub' }],
        providers: [{ id: 'github', label: 'GitHub', tokenUrl: 'https://github.com/settings/tokens/new' }]
      }),
      'remote/repos': () => sayOk({
        repos: [{
          fullName: 'alice/app', name: 'app', private: false, description: '', language: 'Go',
          updatedAt: '', sizeKb: 1, defaultBranch: 'main',
          htmlUrl: 'https://github.com/alice/app', cloneUrl: 'https://github.com/alice/app.git',
          provider: 'github', accountId: 'github:alice'
        }],
        page: 1,
        hasMore: false
      }),
      'remote/detail': () => sayOk({
        repo: {
          fullName: 'alice/app', description: '', language: 'Go', private: false, defaultBranch: 'main',
          sizeKb: 1, stars: 0, forks: 0, updatedAt: '', htmlUrl: 'https://github.com/alice/app',
          issuesUrl: 'https://github.com/alice/app/issues', pullsUrl: 'https://github.com/alice/app/pulls'
        },
        issues: { total: 0, items: [] },
        pulls: {
          total: 1,
          items: [{
            number: 5, title: 'PR five', url: 'https://github.com/alice/app/pull/5', author: 'alice', comments: 0,
            createdAt: '2026-10-01T08:00:00Z', updatedAt: '2026-11-02T12:00:00Z'
          }]
        },
        failures: []
      }),
      'remote/pull': () => sayOk({
        pull: {
          number: 5, title: 'PR five', body: '', state: 'open', draft: false, merged: false, mergeable: true,
          author: 'alice', baseBranch: 'main', headBranch: 'feat', additions: 1, deletions: 1, changedFiles: 1,
          commits: 1, statsComplete: true, createdAt: '', updatedAt: '', htmlUrl: 'https://github.com/alice/app/pull/5'
        },
        comments: [],
        files: [],
        commits: [],
        reviews: [],
        gate: { review: { state: 'approved', approvals: 1, changesRequested: 0 }, test: { state: 'unknown' }, mergeState: 'blocked' },
        capabilities: { verdicts: ['approve', 'request-changes', 'comment'], reviews: true, mergeMethods: ['merge'], deleteBranch: true, test: false }
      }),
      'remote/pull/pass': (payload) => {
        passes.push(payload)
        return sayOk({ completed: ['review'], failures: [] })
      }
    }
  }, async (panel) => {
    await panel.flush()
    click(panel.all((node) => isHost(node) && hasClass(node, 'dgp-seg-btn'))[2])
    await panel.flush()
    // 先断言列表里的时间（打开详情后列表就不在了）
    const listRow = panel.one((node) => isHost(node) && hasClass(node, 'dgp-detail-item') && textOf(node).includes('PR five'))
    assert(listRow !== null, '应找到 PR 行')
    const listMeta = textOf(listRow)
    assert(listMeta.includes('创建'), 'PR 列表要标出创建时间：' + listMeta)
    assert(listMeta.includes('更新'), 'PR 列表要标出更新时间：' + listMeta)

    click(panel.one((node) => isHost(node) && attr(node, 'data-dgp-item') === 'pulls'))
    await panel.flush()

    // 门禁状态一行：审查已通过、测试平台未提供、合并状态 blocked
    const gate = panel.one((node) => isHost(node) && attr(node, 'data-dgp-pull') === 'gate')
    assert(gate !== null, '应有门禁状态行')
    const chips = findAll(gate, (node) => isHost(node) && hasClass(node, 'dgp-gate-chip'))
    eq(chips.map((node) => attr(node, 'data-gate')), ['review', 'test', 'merge-state'], '三项并排')
    assert(textOf(gate).includes('已通过'), '审查已通过：' + textOf(gate))
    assert(textOf(gate).includes('平台未提供'), '测试状态如实显示未提供：' + textOf(gate))
    assert(textOf(gate).includes('blocked'), '透出合并状态')

    // PR 列表要能看出「创建」与「更新」分别是哪个时间

    // GitHub 没有测试动作 → 一键按钮是「通过审查」
    const pass = panel.one((node) => isHost(node) && attr(node, 'data-dgp-pull') === 'pass-all')
    assert(pass !== null, '应有一键通过按钮')
    assert(textOf(pass).includes('通过审查'), '按钮文案按能力变化：' + textOf(pass))

    click(pass)
    await panel.flush()
    eq(passes.length, 1, '应调用一次 remote/pull/pass')
    eq(passes[0], { accountId: 'github:alice', fullName: 'alice/app', number: 5, body: '' })
  })
})

test('用例 1M2：PR 有冲突时，一键通过给一句人话，并给「到网页上解决冲突」的出口', async () => {
  await withPanel({
    routes: {
      'project/resolve': () => resolveOk([ROOT], PROJECT),
      status: () => sayOk(statusThree()),
      'accounts/list': () => sayOk({
        accounts: [{ id: 'gitee:bob', provider: 'gitee', login: 'bob', label: 'Gitee 号', providerLabel: 'Gitee' }],
        providers: [{ id: 'gitee', label: 'Gitee', tokenUrl: 'https://gitee.com/profile/personal_access_tokens' }]
      }),
      'remote/repos': () => sayOk({
        repos: [{
          fullName: 'bob/tool', name: 'tool', private: false, description: '', language: 'Go',
          updatedAt: '', sizeKb: 1, defaultBranch: 'master',
          htmlUrl: 'https://gitee.com/bob/tool', cloneUrl: 'https://gitee.com/bob/tool.git',
          provider: 'gitee', accountId: 'gitee:bob'
        }],
        page: 1,
        hasMore: false
      }),
      'remote/detail': () => sayOk({
        repo: {
          fullName: 'bob/tool', description: '', language: 'Go', private: false, defaultBranch: 'master',
          sizeKb: 1, stars: 0, forks: 0, updatedAt: '', htmlUrl: 'https://gitee.com/bob/tool',
          issuesUrl: 'x', pullsUrl: 'x'
        },
        issues: { total: 0, items: [] },
        pulls: {
          total: 1,
          items: [{
            number: 9, title: 'PR nine', url: 'https://gitee.com/bob/tool/pulls/9', author: 'bob', comments: 0,
            createdAt: '', updatedAt: ''
          }]
        },
        failures: []
      }),
      'remote/pull': () => sayOk({
        pull: {
          number: 9, title: 'PR nine', body: '', state: 'open', draft: false, merged: false, mergeable: false,
          author: 'bob', baseBranch: 'master', headBranch: 'dev', additions: 1, deletions: 1, changedFiles: 1,
          commits: 1, statsComplete: true, createdAt: '', updatedAt: '',
          htmlUrl: 'https://gitee.com/bob/tool/pulls/9'
        },
        comments: [],
        files: [],
        commits: [],
        reviews: [],
        gate: { review: { state: 'pending' }, test: { state: 'unknown' }, mergeState: 'blocked' },
        capabilities: { verdicts: ['approve'], reviews: true, mergeMethods: ['merge'], deleteBranch: true, test: true }
      }),
      // Gitee 用 403 + 「存在冲突」表达业务拒绝，宿主已归成 pull-conflict
      'remote/pull/pass': () => sayFail('pull-conflict',
        '平台拒绝了这次操作。解决冲突后再试：把目标分支合进本地分支、解决后推上来，或直接到网页上处理。'
        + '平台原文：此 Pull Request 存在冲突，请先解决冲突再继续操作')
    }
  }, async (panel) => {
    await panel.flush()
    click(panel.all((node) => isHost(node) && hasClass(node, 'dgp-seg-btn'))[2])
    await panel.flush()
    click(panel.one((node) => isHost(node) && attr(node, 'data-dgp-item') === 'pulls'))
    await panel.flush()

    click(panel.one((node) => isHost(node) && attr(node, 'data-dgp-pull') === 'pass-all'))
    await panel.flush()

    const errorBox = panel.one((node) => isHost(node) && attr(node, 'data-dgp-pull') === 'error')
    assert(errorBox !== null, '失败要就地显示')
    const text = textOf(errorBox)
    assert(text.includes('有冲突'), '要说清是冲突：' + text)
    assert(text.includes('解决冲突'), '要给出下一步：' + text)
    assert(text.includes('存在冲突'), '平台原文要留着：' + text)
    assert(!text.includes('令牌无效'), '不能把冲突说成令牌失效：' + text)
    assert(!text.includes('一键通过失败：review'), '不要出现「步骤：原因」这种拼贴：' + text)

    const openWeb = panel.one((node) => isHost(node) && attr(node, 'data-dgp-pull') === 'conflict-open-web')
    assert(openWeb !== null, '冲突时应给一条到网页解决的出口')
    click(openWeb)
    await panel.flush()
    eq(panel.window.opened.length, 1, '只打开一次')
    eq(panel.window.opened[0].url, 'https://gitee.com/bob/tool/pulls/9', '点开就是 PR 网页')
  })
})

test('用例 1M3：一键通过只成功一半时，提示同时说清「做了什么」和「没做成什么」', async () => {
  await withPanel({
    routes: {
      'project/resolve': () => resolveOk([ROOT], PROJECT),
      status: () => sayOk(statusThree()),
      'accounts/list': () => sayOk({
        accounts: [{ id: 'gitee:bob', provider: 'gitee', login: 'bob', label: 'Gitee 号', providerLabel: 'Gitee' }],
        providers: [{ id: 'gitee', label: 'Gitee', tokenUrl: 'https://gitee.com/profile/personal_access_tokens' }]
      }),
      'remote/repos': () => sayOk({
        repos: [{
          fullName: 'bob/tool', name: 'tool', private: false, description: '', language: 'Go',
          updatedAt: '', sizeKb: 1, defaultBranch: 'master',
          htmlUrl: 'https://gitee.com/bob/tool', cloneUrl: 'https://gitee.com/bob/tool.git',
          provider: 'gitee', accountId: 'gitee:bob'
        }],
        page: 1,
        hasMore: false
      }),
      'remote/detail': () => sayOk({
        repo: {
          fullName: 'bob/tool', description: '', language: 'Go', private: false, defaultBranch: 'master',
          sizeKb: 1, stars: 0, forks: 0, updatedAt: '', htmlUrl: 'https://gitee.com/bob/tool',
          issuesUrl: 'x', pullsUrl: 'x'
        },
        issues: { total: 0, items: [] },
        pulls: { total: 1, items: [{ number: 9, title: 'PR nine', url: 'x', author: 'bob', comments: 0, createdAt: '', updatedAt: '' }] },
        failures: []
      }),
      'remote/pull': () => sayOk({
        pull: {
          number: 9, title: 'PR nine', body: '', state: 'open', draft: false, merged: false, mergeable: true,
          author: 'bob', baseBranch: 'master', headBranch: 'dev', additions: 1, deletions: 1, changedFiles: 1,
          commits: 1, statsComplete: true, createdAt: '', updatedAt: '', htmlUrl: 'https://gitee.com/bob/tool/pulls/9'
        },
        comments: [],
        files: [],
        commits: [],
        reviews: [],
        gate: { review: { state: 'pending' }, test: { state: 'unknown' }, mergeState: null },
        capabilities: { verdicts: ['approve'], reviews: true, mergeMethods: ['merge'], deleteBranch: true, test: true }
      }),
      // 审查过了，标记测试没权限：不能只报「已通过：review」
      'remote/pull/pass': () => sayOk({
        completed: ['review'],
        failures: [{ step: 'test', code: 'remote-auth-failed', message: '没有权限执行这个操作（HTTP 403）：没有测试权限' }]
      })
    }
  }, async (panel) => {
    await panel.flush()
    click(panel.all((node) => isHost(node) && hasClass(node, 'dgp-seg-btn'))[2])
    await panel.flush()
    click(panel.one((node) => isHost(node) && attr(node, 'data-dgp-item') === 'pulls'))
    await panel.flush()
    click(panel.one((node) => isHost(node) && attr(node, 'data-dgp-pull') === 'pass-all'))
    await panel.flush()

    const notice = panel.one((node) => isHost(node) && attr(node, 'data-dgp-pull') === 'notice')
    assert(notice !== null, '部分成功也要有提示')
    const text = textOf(notice)
    assert(text.includes('review'), '要说清哪一步做成了：' + text)
    assert(text.includes('没有测试权限'), '失败原因不能吞掉：' + text)
    assert(!text.includes('已通过：review  '), '不能只说「已通过」让人以为全过了：' + text)
  })
})

test('用例 1N：有未合并 PR 的仓库在列表里显示红点数字', async () => {
  const counts = []
  await withPanel({
    routes: {
      'project/resolve': () => resolveOk([ROOT], PROJECT),
      status: () => sayOk(statusThree()),
      'accounts/list': () => sayOk({
        accounts: [{ id: 'github:alice', provider: 'github', login: 'alice', label: '工作号', providerLabel: 'GitHub' }],
        providers: [{ id: 'github', label: 'GitHub', tokenUrl: 'https://github.com/settings/tokens/new' }]
      }),
      'remote/repos': () => sayOk({
        repos: [
          { fullName: 'alice/app', name: 'app', private: false, description: '', language: 'Go', updatedAt: '', sizeKb: 1, defaultBranch: 'main', htmlUrl: 'https://github.com/alice/app', cloneUrl: 'https://github.com/alice/app.git', provider: 'github', accountId: 'github:alice' },
          { fullName: 'alice/tool', name: 'tool', private: false, description: '', language: 'Go', updatedAt: '', sizeKb: 1, defaultBranch: 'main', htmlUrl: 'https://github.com/alice/tool', cloneUrl: 'https://github.com/alice/tool.git', provider: 'github', accountId: 'github:alice' }
        ],
        page: 1,
        hasMore: false
      }),
      'remote/pr-counts': (payload) => {
        counts.push(payload)
        return sayOk({ counts: { 'alice/app': 3, 'alice/tool': 0 }, failures: [] })
      },
      'remote/detail': () => sayOk({
        repo: { fullName: 'alice/app', description: '', language: 'Go', private: false, defaultBranch: 'main', sizeKb: 1, stars: 0, forks: 0, updatedAt: '', htmlUrl: 'x', issuesUrl: 'x', pullsUrl: 'x' },
        issues: { total: 0, items: [] },
        pulls: { total: 0, items: [] },
        failures: []
      })
    }
  }, async (panel) => {
    await panel.flush()
    click(panel.all((node) => isHost(node) && hasClass(node, 'dgp-seg-btn'))[2])
    await panel.flush()

    eq(counts.length, 1, '列表加载后应取一次数量')
    eq(counts[0].accountId, 'github:alice')
    eq(counts[0].fullNames, ['alice/app', 'alice/tool'], '只问当前列表里的仓库')

    const badge = panel.one((node) => isHost(node) && attr(node, 'data-dgp-pr-count') === 'alice/app')
    assert(badge !== null, '有未合并 PR 的仓库要有红点数字')
    eq(textOf(badge), '3', '数字就是未合并数量')
    eq(panel.one((node) => isHost(node) && attr(node, 'data-dgp-pr-count') === 'alice/tool'), null,
      '数量为 0 的仓库不显示红点')
  })
})

test('用例 1O：分支菜单区分本地与仅远程，可跟踪远程分支并获取远程更新', async () => {
  const fetches = []
  const tracks = []
  let listCalls = 0
  const branchesPayload = branchesOk([
    { name: 'main', local: true, current: true, remote: 'origin', upstream: 'origin/main', ahead: 0, behind: 2 },
    { name: 'feat', local: false, current: false, remote: 'origin', upstream: null, ahead: 0, behind: 0 }
  ])
  await withPanel({
    routes: {
      'project/resolve': () => resolveOk([ROOT], PROJECT),
      status: () => sayOk(statusThree()),
      'branches/list': () => {
        listCalls += 1
        return sayOk(branchesPayload)
      },
      'remote/fetch': (payload) => {
        fetches.push(payload)
        return sayOk({ fetchedAt: 1 })
      },
      'branch/track': (payload) => {
        tracks.push(payload)
        return sayOk({ branch: payload.name, head: 'aaa1111', upstream: payload.remote + '/' + payload.name })
      }
    }
  }, async (panel) => {
    await panel.flush()
    click(panel.one((node) => isHost(node) && attr(node, 'data-dgp-branch') !== undefined))
    await panel.flush()

    // 本地分支：落后 2 → ↓2；远程只有的：单独的远程区
    const mainItem = panel.one((node) => isHost(node) && attr(node, 'data-menu-key') === 'branch:main')
    assert(mainItem !== null, '应有分支 main')
    assert(textOf(mainItem).includes('↓2'), '落后要显示 ↓n：' + textOf(mainItem))
    const remoteItem = panel.one((node) => isHost(node) && attr(node, 'data-menu-key') === 'branch:feat')
    assert(remoteItem !== null, '应有只有远程的 feat 分支')
    const featBadges = findAll(remoteItem, (node) => isHost(node) && hasClass(node, 'dgp-menu-badge'))
    eq(featBadges.map((node) => attr(node, 'data-active')), ['false', 'true'], 'feat 只有远程亮')

    // 点仅远程的分支 → 创建本地跟踪分支
    click(remoteItem)
    await panel.flush()
    eq(tracks.length, 1, '应调用 branch/track')
    eq(tracks[0], { rootPath: PROJECT, remote: 'origin', name: 'feat' })

    // 重新打开菜单，点「获取远程更新」→ 先 fetch 再重读
    click(panel.one((node) => isHost(node) && attr(node, 'data-dgp-branch') !== undefined))
    await panel.flush()
    const before = listCalls
    click(panel.one((node) => isHost(node) && attr(node, 'data-menu-key') === 'fetch-branches'))
    await panel.flush()
    eq(fetches.length, 1, '应调用 remote/fetch')
    eq(fetches[0], { rootPath: PROJECT })
    assert(listCalls > before, 'fetch 后应重读分支列表')
  })
})

test('分支菜单拉取自：列出其他本地/远端分支，选择后合并到当前分支', async () => {
  const pulls = []
  let attempts = 0
  await withPanel({
    routes: {
      'project/resolve': () => resolveOk([ROOT], PROJECT),
      status: () => sayOk(statusThree()),
      'branches/list': () => sayOk(branchesOk([
        { name: 'main', local: true, current: true, remote: 'origin', upstream: 'origin/main', ahead: 0, behind: 0 },
        { name: 'dev', local: true, current: false, remote: 'origin', upstream: null, ahead: 0, behind: 0 },
        { name: 'remote-only', local: false, current: false, remote: 'origin', upstream: null, ahead: 0, behind: 0 }
      ])),
      'branch/pull-from': (payload) => {
        pulls.push(payload)
        attempts += 1
        if (attempts === 1) return sayFail('working-tree-dirty', '工作区或暂存区有未提交的改动：请先提交后再拉取')
        return sayOk({
          branch: 'main',
          source: payload.remote === null ? payload.source : payload.remote + '/' + payload.source,
          head: 'bbb2222',
          previousHead: 'aaa1111',
          updated: true,
          upstream: 'origin/main',
          ahead: 0,
          behind: 0
        })
      }
    }
  }, async (panel) => {
    await panel.flush()
    const openBranches = () => {
      click(panel.one((node) => isHost(node) && attr(node, 'data-dgp-branch') !== undefined))
    }
    openBranches()
    await panel.flush()
    assert(panel.one((node) => isHost(node) && attr(node, 'data-menu-key') === 'pull-from') !== null,
      '分支菜单应有「拉取自」')
    click(panel.one((node) => isHost(node) && attr(node, 'data-menu-key') === 'pull-from'))
    await panel.flush()

    const localDev = panel.one((node) => isHost(node) && attr(node, 'data-menu-key') === 'pull-from-local:dev')
    const remoteDev = panel.one((node) => isHost(node) && attr(node, 'data-menu-key') === 'pull-from-remote:origin/dev')
    const remoteOnly = panel.one((node) => isHost(node) && attr(node, 'data-menu-key') === 'pull-from-remote:origin/remote-only')
    assert(localDev !== null && remoteDev !== null && remoteOnly !== null, '应列出本地与远端来源')
    assert(panel.one((node) => isHost(node) && attr(node, 'data-menu-key') === 'pull-from-local:main') === null,
      '当前分支不能作为来源')
    assert(panel.one((node) => isHost(node) && attr(node, 'data-menu-key') === 'pull-from-remote:origin/main') === null,
      '当前分支的同名远端也不能作为来源')

    click(localDev)
    await panel.flush()
    eq(pulls[0], { rootPath: PROJECT, source: 'dev', remote: null })
    assert(textOf(panel.tree).includes('工作区或暂存区有未提交的改动'), '失败原因应留在菜单里')
    assert(panel.one((node) => isHost(node) && attr(node, 'data-menu-key') === 'pull-from-local:dev') !== null,
      '失败后仍停留在来源选择里')

    click(panel.one((node) => isHost(node) && attr(node, 'data-menu-key') === 'pull-from-local:dev'))
    await panel.flush()
    eq(pulls.length, 2)
    assert(panel.one((node) => isHost(node) && attr(node, 'data-menu-key') === 'pull-from') === null,
      '成功后关闭菜单')

    openBranches()
    await panel.flush()
    click(panel.one((node) => isHost(node) && attr(node, 'data-menu-key') === 'pull-from'))
    await panel.flush()
    click(panel.one((node) => isHost(node) && attr(node, 'data-menu-key') === 'pull-from-remote:origin/remote-only'))
    await panel.flush()
    eq(pulls[2], { rootPath: PROJECT, source: 'remote-only', remote: 'origin' })
  })
})

test('用例 1P：粘贴带引号的路径/分支名会自动去掉引号', async () => {
  const addedRoots = []
  const createdBranches = []
  await withPanel({
    routes: {
      'project/resolve': () => resolveOk([ROOT], PROJECT),
      status: () => sayOk(statusThree()),
      'roots/add': (payload) => {
        addedRoots.push(payload)
        return resolveOk([ROOT], PROJECT)
      },
      'branches/list': () => sayOk(branchesOk([
        { name: 'main', local: true, current: true, remote: null, ahead: 0, behind: 0 }
      ])),
      'branch/create': (payload) => {
        createdBranches.push(payload)
        return sayOk({
          branch: payload.name,
          head: 'aaa1111',
          previousBranch: 'main',
          previousHead: 'aaa1111',
          base: { ref: payload.base, kind: 'head', sha: 'aaa1111' },
          switched: payload.checkout,
          carried: { total: 0, staged: 0, unstaged: 0, untracked: 0, conflicted: 0 }
        })
      }
    }
  }, async (panel) => {
    await panel.flush()

    // 1) 储存库的 + 里粘贴 Windows「复制为路径」的结果：带引号
    click(panel.one((node) => isHost(node) && attr(node, 'data-action') === 'add-root'))
    await panel.flush()
    let addForm = panel.one((node) => isHost(node) && attr(node, 'data-dgp-addform') !== undefined)
    assert(addForm !== null, '应展开添加表单')
    findOne(addForm, (node) => isHost(node) && node.type === 'input')
      .props.onChange({ target: { value: '"H:\\my-repo"' } })
    await panel.flush()
    addForm = panel.one((node) => isHost(node) && attr(node, 'data-dgp-addform') !== undefined)
    const confirm = findOne(addForm, (node) => isHost(node) && attr(node, 'data-dgp-addform-confirm') !== undefined)
    assert(confirm !== null, '应有添加按钮')
    click(confirm)
    await panel.flush()
    eq(addedRoots.length, 1, '应提交一次 roots/add')
    eq(addedRoots[0].path, 'H:\\my-repo', '引号必须被去掉')

    // 2) 分支菜单底部新建分支，名字同样粘贴带引号
    click(panel.one((node) => isHost(node) && attr(node, 'data-dgp-branch') !== undefined))
    await panel.flush()
    panel.one((node) => isHost(node) && attr(node, 'data-dgp-branch-name') !== undefined)
      .props.onChange({ target: { value: '"feature/from-clipboard"' } })
    await panel.flush()
    panel.one((node) => isHost(node) && attr(node, 'data-dgp-branch-create') !== undefined)
      .props.onSubmit({ preventDefault() {} })
    await panel.flush()
    eq(createdBranches.length, 1, '应创建分支一次')
    eq(createdBranches[0].name, 'feature/from-clipboard', '分支名的引号也要去掉')
  })
})

for (const outcome of ['selected', 'cancelled', 'failed']) {
  test('目录选择：' + outcome + ' 保留输入并仅在确认后添加', async () => {
    const added = []
    await withPanel({ routes: {
      'project/resolve': () => resolveOk([ROOT], PROJECT),
      status: () => sayOk(statusThree()),
      'roots/add': (payload) => { added.push(payload); return resolveOk([ROOT], PROJECT) }
    } }, async (panel) => {
      let finish
      let calls = 0
      panel.ctx.uiWorkspace = { pickDirectory: () => {
        calls += 1
        return new Promise((resolve, reject) => { finish = { resolve, reject } })
      } }
      await panel.flush()
      click(panel.one((node) => attr(node, 'data-action') === 'add-root'))
      await panel.flush()
      const form = () => panel.one((node) => attr(node, 'data-dgp-addform') !== undefined)
      const input = () => findOne(form(), (node) => isHost(node) && node.type === 'input')
      const browse = () => findOne(form(), (node) => attr(node, 'data-dgp-addform-browse') !== undefined)
      const confirm = () => findOne(form(), (node) => attr(node, 'data-dgp-addform-confirm') !== undefined)
      input().props.onChange({ target: { value: 'C:/original' } })
      await panel.flush()
      click(browse())
      click(browse())
      await panel.flush()
      eq(calls, 1, '重复点击不能重复打开选择器')
      assert(browse().props.disabled && confirm().props.disabled, '选择期间禁用浏览和添加')
      if (outcome === 'failed') finish.reject(new Error('picker unavailable'))
      else finish.resolve(outcome === 'selected' ? 'C:/中文 repo' : null)
      await panel.flush()
      eq(input().props.value, outcome === 'selected' ? 'C:/中文 repo' : 'C:/original')
      eq(added.length, 0, '选中目录不应自动添加')
      assert(!browse().props.disabled, '结束后可再次选择')
      if (outcome === 'failed') assert(textOf(form()).includes('picker unavailable'), '显示错误并允许手动输入')
      click(confirm())
      await panel.flush()
      eq(added.length, 1)
      eq(added[0].path, outcome === 'selected' ? 'C:/中文 repo' : 'C:/original')
    })
  })
}

test('用例 1Q：AI 审阅 PR，问题编号列出，评论草稿可编辑后手动提交', async () => {
  const comments = []
  await withPanel({
    routes: {
      'project/resolve': () => resolveOk([ROOT], PROJECT),
      status: () => sayOk(statusThree()),
      'accounts/list': () => sayOk({
        accounts: [{ id: 'github:alice', provider: 'github', login: 'alice', label: '工作号', providerLabel: 'GitHub' }],
        providers: [{ id: 'github', label: 'GitHub', tokenUrl: 'https://github.com/settings/tokens/new' }]
      }),
      'remote/repos': () => sayOk({
        repos: [{
          fullName: 'alice/app', name: 'app', private: false, description: '', language: 'Go',
          updatedAt: '', sizeKb: 1, defaultBranch: 'main',
          htmlUrl: 'https://github.com/alice/app', cloneUrl: 'https://github.com/alice/app.git',
          provider: 'github', accountId: 'github:alice'
        }],
        page: 1,
        hasMore: false
      }),
      'remote/detail': () => sayOk({
        repo: {
          fullName: 'alice/app', description: '', language: 'Go', private: false, defaultBranch: 'main',
          sizeKb: 1, stars: 0, forks: 0, updatedAt: '', htmlUrl: 'https://github.com/alice/app',
          issuesUrl: 'https://github.com/alice/app/issues', pullsUrl: 'https://github.com/alice/app/pulls'
        },
        issues: { total: 0, items: [] },
        pulls: { total: 1, items: [{ number: 7, title: 'PR seven', url: 'https://github.com/alice/app/pull/7', author: 'alice', comments: 0, createdAt: '' }] },
        failures: []
      }),
      'remote/pull': () => sayOk({
        pull: {
          number: 7, title: 'PR seven', body: '', state: 'open', draft: false, merged: false, mergeable: true,
          author: 'alice', baseBranch: 'main', headBranch: 'feat', additions: 9, deletions: 2, changedFiles: 2,
          commits: 2, statsComplete: true, createdAt: '', updatedAt: '', htmlUrl: 'https://github.com/alice/app/pull/7'
        },
        files: [],
        commits: [],
        reviews: [],
        comments: [{ id: 1, author: 'author-one', body: '这个改动我先看下', createdAt: '2026-11-01T10:00:00Z', url: '' }],
        commentsUnavailable: null,
        gate: { review: { state: 'pending', approvals: 0, changesRequested: 0 }, test: { state: 'unknown' }, mergeState: null },
        capabilities: { verdicts: ['approve', 'request-changes', 'comment'], reviews: true, mergeMethods: ['merge'], deleteBranch: true, test: false }
      }),
      'remote/pull/ai-review': () => sayOk({
        summary: '整体方向正确，但重试没有上限。',
        verdict: 'request-changes',
        findings: [
          { severity: 'blocker', file: 'src/retry.js', line: 12, title: '重试没有上限', detail: '可能无限重试', suggestion: '加最大次数' },
          { severity: 'nit', file: 'src/retry.js', line: null, title: '命名不一致', detail: '两个变量风格不同', suggestion: '统一命名' }
        ],
        skippedFiles: [
          { filename: 'assets/logo.png', additions: 0, deletions: 0, changes: 0 },
          { filename: 'src/big.js', additions: 900, deletions: 400, changes: 1300 }
        ],
        comment: '1. src/retry.js:12 重试没有上限，建议加最大次数。\n2. 命名建议统一。',
        model: 'p1/m1',
        truncated: false,
        filesIncluded: 2
      }),
      'remote/pull/comment': (payload) => {
        comments.push(payload)
        return sayOk({ posted: true, url: null })
      }
    }
  }, async (panel) => {
    await panel.flush()
    click(panel.all((node) => isHost(node) && hasClass(node, 'dgp-seg-btn'))[2])
    await panel.flush()
    click(panel.one((node) => isHost(node) && attr(node, 'data-dgp-item') === 'pulls'))
    await panel.flush()

    // 触发 AI 审阅
    const runButton = panel.one((node) => isHost(node) && attr(node, 'data-dgp-pull') === 'ai-run')
    assert(runButton !== null, '应有 AI 审阅按钮')
    // 区块标题已经是「AI 审阅」，按钮必须换一个说法，不能重复
    eq(textOf(runButton), panel.t('pull.aiStart'), '按钮文案应为「开始审阅」')
    click(runButton)
    await panel.flush()

    // 结论：总评 + 编号清单 + 严重度
    const summary = panel.one((node) => isHost(node) && attr(node, 'data-dgp-pull') === 'ai-summary')
    assert(summary !== null, '应显示总评')
    assert(textOf(summary).includes('重试没有上限'), '总评内容：' + textOf(summary))

    const findings = panel.all((node) => isHost(node) && attr(node, 'data-dgp-finding') !== undefined)
    eq(findings.length, 2, '应列出两条问题')
    eq(findings.map((node) => attr(node, 'data-dgp-finding')), ['1', '2'], '问题要编号')
    eq(attr(findings[0], 'data-severity'), 'blocker', '严重度要带上')
    assert(textOf(findings[0]).includes('src/retry.js:12'), '要显示文件与行号：' + textOf(findings[0]))
    assert(textOf(findings[0]).includes('加最大次数'), '要给出调整建议：' + textOf(findings[0]))

    // 平台没给内容的文件要列出来，并显示它有多大
    const skipped = panel.one((node) => isHost(node) && attr(node, 'data-dgp-pull') === 'ai-skipped')
    assert(skipped !== null, '应列出未审阅的文件')
    assert(textOf(skipped).includes('assets/logo.png'), '要有文件名：' + textOf(skipped))
    assert(textOf(skipped).includes('src/big.js'), '第二个文件也要列出')
    assert(textOf(skipped).includes('1300 行'), '要显示改动行数：' + textOf(skipped))

    // 已有评论要能看到
    const commentRow = panel.one((node) => isHost(node) && attr(node, 'data-dgp-comment') === '1')
    assert(commentRow !== null, '评论区应列出已有评论')
    assert(textOf(commentRow).includes('这个改动我先看下'), '评论正文：' + textOf(commentRow))

    // AI 草稿是只读展示，点「填入评论框」写进常驻评论框
    const draftBox = panel.one((node) => isHost(node) && attr(node, 'data-dgp-pull') === 'ai-comment')
    assert(draftBox !== null, '应有 AI 草稿')
    assert(textOf(draftBox).includes('重试没有上限'), '草稿带 AI 内容：' + textOf(draftBox))
    click(panel.one((node) => isHost(node) && attr(node, 'data-dgp-pull') === 'ai-fill-comment'))
    await panel.flush()

    const composer = panel.one((node) => isHost(node) && attr(node, 'data-dgp-pull') === 'comment-draft')
    assert(composer !== null, '应有常驻评论框')
    assert(String(composer.props.value).includes('重试没有上限'), '填入后评论框带 AI 内容')

    // 人工改稿：高度随内容自适应
    const baseHeight = Number.parseInt(String(composer.props.style.height), 10)
    assert(Number.isFinite(baseHeight) && baseHeight >= 100, '评论框默认至少 4 行：' + composer.props.style.height)
    composer.props.onChange({ target: { value: Array.from({ length: 18 }, (_, i) => '第 ' + (i + 1) + ' 条：建议').join('\n') } })
    await panel.flush()
    const tallerBox = panel.one((node) => isHost(node) && attr(node, 'data-dgp-pull') === 'comment-draft')
    assert(Number.parseInt(String(tallerBox.props.style.height), 10) > baseHeight,
      '内容变多后评论框应变高')

    tallerBox.props.onChange({ target: { value: '我自己改过的评论内容' } })
    await panel.flush()

    click(panel.one((node) => isHost(node) && attr(node, 'data-dgp-pull') === 'comment-submit'))
    await panel.flush()
    eq(comments.length, 1, '应提交一次评论')
    eq(comments[0].comment, '我自己改过的评论内容', '提交的是用户编辑后的内容')
    eq(comments[0].number, 7)
    assert(panel.one((node) => isHost(node) && attr(node, 'data-dgp-pull') === 'comment-notice') !== null, '提交后要有提示')
    eq(panel.one((node) => isHost(node) && attr(node, 'data-dgp-pull') === 'comment-draft').props.value, '',
      '提交成功后评论框要清空')
  })
})

test('用例 1S：深度审阅先找本地仓库，没有就弹框确认克隆到哪里', async () => {
  const sessionCalls = []
  const prepCalls = []
  const clones = []
  await withPanel({
    routes: {
      'project/resolve': () => resolveOk([ROOT], PROJECT),
      status: () => sayOk(statusThree()),
      'accounts/list': () => sayOk({
        accounts: [{ id: 'github:alice', provider: 'github', login: 'alice', label: '工作号', providerLabel: 'GitHub' }],
        providers: [{ id: 'github', label: 'GitHub', tokenUrl: 'https://github.com/settings/tokens/new' }]
      }),
      'remote/repos': () => sayOk({
        repos: [{
          fullName: 'alice/app', name: 'app', private: false, description: '', language: 'Go',
          updatedAt: '', sizeKb: 1, defaultBranch: 'main',
          htmlUrl: 'https://github.com/alice/app', cloneUrl: 'https://github.com/alice/app.git',
          provider: 'github', accountId: 'github:alice'
        }],
        page: 1,
        hasMore: false
      }),
      'remote/detail': () => sayOk({
        repo: {
          fullName: 'alice/app', description: '', language: 'Go', private: false, defaultBranch: 'main',
          sizeKb: 1, stars: 0, forks: 0, updatedAt: '', htmlUrl: 'https://github.com/alice/app',
          issuesUrl: 'x', pullsUrl: 'x'
        },
        issues: { total: 0, items: [] },
        pulls: { total: 1, items: [{ number: 7, title: 'PR seven', url: 'x', author: 'alice', comments: 0, createdAt: '', updatedAt: '' }] },
        failures: []
      }),
      'remote/pull': () => sayOk({
        pull: {
          number: 7, title: 'PR seven', body: '', state: 'open', draft: false, merged: false, mergeable: true,
          author: 'alice', baseBranch: 'main', headBranch: 'feat', additions: 1, deletions: 0, changedFiles: 1,
          commits: 1, statsComplete: true, createdAt: '', updatedAt: '', htmlUrl: 'https://github.com/alice/app/pull/7'
        },
        comments: [],
        files: [],
        commits: [],
        reviews: [],
        gate: { review: { state: 'pending' }, test: { state: 'unknown' }, mergeState: null },
        capabilities: { verdicts: ['approve'], reviews: true, mergeMethods: ['merge'], deleteBranch: true, test: false }
      }),
      // 阶段一：本地没有这个仓库 → 让界面确认拉到哪里
      'remote/pull/prepare-review': (payload) => {
        prepCalls.push(payload)
        return sayOk({ needsClone: true, repoUsed: 'alice/app', headBranch: 'feat', suggestedName: 'app', url: 'https://github.com/alice/app.git' })
      },
      // 阶段二：新建会话并发送审阅指令
      'remote/pull/session-review': (payload) => {
        sessionCalls.push(payload)
        return sayOk({
          sessionId: 'session-review-1', rootPath: payload.rootPath, branch: payload.branch,
          steps: [{ at: 0, level: 'info', step: '已新建审阅会话', detail: 'session-review-1' }], logPath: null
        })
      },
      'remote/pull/deep-review': (payload) => {
        deepCalls.push(payload)
        return sayOk({
          summary: '深度审阅结论', verdict: 'comment',
          findings: [{ severity: 'minor', file: 'src/a.js', line: 3, title: '边界', detail: 'd', suggestion: 's' }],
          comment: '1. 边界检查',
          model: 'p1/m1', truncated: false, filesIncluded: 1,
          deep: true, objectSource: 'local', localRootUsed: payload.rootPath, branch: payload.branch,
          filesRead: 1, fullFilesSkipped: [],
          logPath: 'C:/Users/x/.dsh/dsh-git-panel/review.log',
          steps: [
            { at: 0, level: 'info', step: '查找本地仓库', detail: '候选 1 个仓库根' },
            { at: 12, level: 'info', step: '拉取并切换到 PR 分支', detail: 'origin/feat，耗时 120ms' },
            { at: 500, level: 'info', step: '完成', detail: '读取完整文件 1 个' }
          ]
        })
      },
      'remote/pull/clone-for-review': (payload) => {
        clones.push(payload)
        return sayOk({ rootPath: PROJECT + '/app', branch: 'feat', head: 'abc1234' })
      }
    }
  }, async (panel) => {
    await panel.flush()
    click(panel.all((node) => isHost(node) && hasClass(node, 'dgp-seg-btn'))[2])
    await panel.flush()
    click(panel.one((node) => isHost(node) && attr(node, 'data-dgp-item') === 'pulls'))
    await panel.flush()

    click(panel.one((node) => isHost(node) && attr(node, 'data-dgp-pull') === 'ai-deep-run'))
    await panel.flush()
    eq(prepCalls.length, 1, '应先调用阶段一 prepare-review')
    eq(prepCalls[0].rootPaths, [PROJECT], '先带项目里的仓库根让宿主找')
    eq(sessionCalls.length, 0, '阶段一还没准备好，不应进入阶段二')
    eq(clones.length, 0, '还没确认前不应克隆')

    // 确认框：文案说明要拉到哪里
    const prompt = panel.one((node) => isHost(node) && attr(node, 'data-dgp-pull') === 'clone-prompt')
    assert(prompt !== null, '本地没有仓库时应出现确认框')
    assert(textOf(prompt).includes('alice/app'), '确认框要写清是哪个仓库：' + textOf(prompt))

    // 选「克隆到项目工作区」
    click(panel.one((node) => isHost(node) && attr(node, 'data-dgp-pull') === 'clone-workspace'))
    await panel.flush()
    eq(clones.length, 1, '应调用 clone-for-review')
    eq(clones[0].targetDir, PROJECT + '/app', '默认克隆到项目工作区下的仓库名目录')
    eq(prepCalls.length, 1, '克隆后直接进阶段二，不再重复准备')
    eq(sessionCalls.length, 1, '克隆完要进入会话审阅阶段')
    eq(sessionCalls[0].rootPath, PROJECT + '/app', '带着刚克隆的目录')
    eq(sessionCalls[0].branch, 'feat')

    const session = panel.one((node) => isHost(node) && attr(node, 'data-dgp-pull') === 'ai-session')
    assert(session !== null, '会话审阅结果要显示已开始')
    assert(textOf(session).includes('session-review-1'), '要显示会话 id：' + textOf(session))
  })
})

/* ---------------- 分支名在「面板之外被切走」时的刷新（储存库行 vs 分支菜单） ---------------- */

/** 储存库行尾那个分支按钮的文字（当前分支名）。 */
function rowBranchText(panel) {
  const node = panel.one((item) => isHost(item) && attr(item, 'data-dgp-branch') !== undefined)
  return node === null ? null : textOf(node)
}

test('用例 1Q：面板外切了分支（status 先看到新分支）时，储存库行的分支名要跟着刷新', async () => {
  let repoBranch = 'main'
  let resolveCalls = 0
  await withPanel({
    routes: {
      'project/resolve': () => {
        resolveCalls += 1
        return resolveOk([{ ...ROOT, branch: repoBranch }], PROJECT)
      },
      status: () => sayOk({ ...statusThree(), branch: repoBranch })
    }
  }, async (panel) => {
    await panel.flush()
    eq(rowBranchText(panel), 'main', '一开始是 main')

    // 面板之外（终端 / VS Code / 深度审阅）切到了 dev：status 先读到 dev，根上还是 main
    repoBranch = 'dev'
    await refreshViaMenu(panel)
    eq(rowBranchText(panel), 'dev', 'status 和根上的分支对不上时要补一次解析，行尾按钮跟着变')
    assert(resolveCalls >= 2, '应该重新解析过根：' + resolveCalls)
  })
})

test('用例 1T：PR 深度审阅切了本地分支后，储存库行的分支名要跟上', async () => {
  let repoBranch = 'main'
  let resolveCalls = 0
  const sessionCalls = []
  await withPanel({
    routes: {
      'project/resolve': () => {
        resolveCalls += 1
        return resolveOk([{ ...ROOT, branch: repoBranch }], PROJECT)
      },
      status: () => sayOk({ ...statusThree(), branch: repoBranch }),
      'accounts/list': () => sayOk({
        accounts: [{ id: 'github:alice', provider: 'github', login: 'alice', label: '工作号', providerLabel: 'GitHub' }],
        providers: [{ id: 'github', label: 'GitHub', tokenUrl: 'https://github.com/settings/tokens/new' }]
      }),
      'remote/repos': () => sayOk({
        repos: [{
          fullName: 'alice/app', name: 'app', private: false, description: '', language: 'Go',
          updatedAt: '', sizeKb: 1, defaultBranch: 'main',
          htmlUrl: 'https://github.com/alice/app', cloneUrl: 'https://github.com/alice/app.git',
          provider: 'github', accountId: 'github:alice'
        }],
        page: 1,
        hasMore: false
      }),
      'remote/detail': () => sayOk({
        repo: {
          fullName: 'alice/app', description: '', language: 'Go', private: false, defaultBranch: 'main',
          sizeKb: 1, stars: 0, forks: 0, updatedAt: '', htmlUrl: 'https://github.com/alice/app',
          issuesUrl: 'x', pullsUrl: 'x'
        },
        issues: { total: 0, items: [] },
        pulls: { total: 1, items: [{ number: 7, title: 'PR seven', url: 'x', author: 'alice', comments: 0, createdAt: '', updatedAt: '' }] },
        failures: []
      }),
      'remote/pull': () => sayOk({
        pull: {
          number: 7, title: 'PR seven', body: '', state: 'open', draft: false, merged: false, mergeable: true,
          author: 'alice', baseBranch: 'main', headBranch: 'feat', additions: 1, deletions: 0, changedFiles: 1,
          commits: 1, statsComplete: true, createdAt: '', updatedAt: '', htmlUrl: 'https://github.com/alice/app/pull/7'
        },
        comments: [],
        files: [],
        commits: [],
        reviews: [],
        gate: { review: { state: 'pending' }, test: { state: 'unknown' }, mergeState: null },
        capabilities: { verdicts: ['approve'], reviews: true, mergeMethods: ['merge'], deleteBranch: true, test: false }
      }),
      // 阶段一：宿主在准备阶段把本地仓库切到了 PR 的分支
      'remote/pull/prepare-review': () => {
        repoBranch = 'feat'
        return sayOk({ mode: 'local', rootPath: PROJECT, branch: 'feat', steps: [{ at: 0, level: 'info', step: '拉取并切换到 PR 分支', detail: 'origin/feat' }], logPath: null })
      },
      'remote/pull/session-review': (payload) => {
        sessionCalls.push(payload)
        return sayOk({ sessionId: 'session-review-1', rootPath: payload.rootPath, branch: payload.branch, steps: [], logPath: null })
      }
    }
  }, async (panel) => {
    await panel.flush()
    eq(rowBranchText(panel), 'main', '审阅前是 main')

    click(panel.all((node) => isHost(node) && hasClass(node, 'dgp-seg-btn'))[2])
    await panel.flush()
    click(panel.one((node) => isHost(node) && attr(node, 'data-dgp-item') === 'pulls'))
    await panel.flush()
    click(panel.one((node) => isHost(node) && attr(node, 'data-dgp-pull') === 'ai-deep-run'))
    await panel.flush()
    eq(sessionCalls.length, 1, '阶段二应创建一次审阅会话')
    eq(sessionCalls[0].rootPath, PROJECT, '阶段二用的是阶段一准备好的目录')
    eq(sessionCalls[0].branch, 'feat')

    // 回到变更页签：储存库行上的分支名必须是审阅切过去的那一个
    click(panel.all((node) => isHost(node) && hasClass(node, 'dgp-seg-btn'))[0])
    await panel.flush()
    eq(rowBranchText(panel), 'feat', '深度审阅切了分支后，储存库行尾按钮要跟着变')
    assert(resolveCalls >= 2, '深度审阅成功后应重新解析根：' + resolveCalls)
  })
})

test('用例 1U：PR 可以关闭（两步确认）与重新打开，并能看到提交列表', async () => {
  const states = []
  let pullState = 'open'
  const detail = () => ({
    repo: {
      fullName: 'alice/app', description: '', language: 'Go', private: false, defaultBranch: 'main',
      sizeKb: 1, stars: 0, forks: 0, updatedAt: '', htmlUrl: 'https://github.com/alice/app',
      issuesUrl: 'x', pullsUrl: 'x'
    },
    issues: { total: 0, items: [] },
    pulls: { total: 1, items: [{ number: 7, title: 'PR seven', url: 'x', author: 'alice', comments: 0, createdAt: '', updatedAt: '' }] },
    failures: []
  })
  const pullDetail = () => ({
    pull: {
      number: 7, title: 'PR seven', body: '', state: pullState, draft: false, merged: false, mergeable: true,
      author: 'alice', baseBranch: 'main', headBranch: 'feat', additions: 1, deletions: 0, changedFiles: 1,
      commits: 2, statsComplete: true, createdAt: '', updatedAt: '', htmlUrl: 'https://github.com/alice/app/pull/7'
    },
    files: [],
    commits: [],
    reviews: [],
    comments: [],
    commentsUnavailable: null,
    commits: [
      { sha: 'abc1234def', message: 'feat: first\n\nbody', author: 'alice', date: '2026-11-01T10:00:00Z', url: '' },
      { sha: 'def5678abc', message: 'fix: second', author: 'bob', date: '2026-11-02T10:00:00Z', url: '' }
    ],
    commitsUnavailable: null,
    gate: { review: { state: 'pending' }, test: { state: 'unknown' }, mergeState: null },
    capabilities: { verdicts: ['approve'], reviews: true, mergeMethods: ['merge'], deleteBranch: true, test: false }
  })
  await withPanel({
    routes: {
      'project/resolve': () => resolveOk([ROOT], PROJECT),
      status: () => sayOk(statusThree()),
      'accounts/list': () => sayOk({
        accounts: [{ id: 'github:alice', provider: 'github', login: 'alice', label: '工作号', providerLabel: 'GitHub' }],
        providers: [{ id: 'github', label: 'GitHub', tokenUrl: 'https://github.com/settings/tokens/new' }]
      }),
      'remote/repos': () => sayOk({
        repos: [{
          fullName: 'alice/app', name: 'app', private: false, description: '', language: 'Go',
          updatedAt: '', sizeKb: 1, defaultBranch: 'main',
          htmlUrl: 'https://github.com/alice/app', cloneUrl: 'https://github.com/alice/app.git',
          provider: 'github', accountId: 'github:alice'
        }],
        page: 1,
        hasMore: false
      }),
      'remote/detail': () => sayOk(detail()),
      'remote/pull': () => sayOk(pullDetail()),
      'remote/pull/state': (payload) => {
        states.push(payload)
        pullState = payload.state
        return sayOk({ number: payload.number, state: payload.state })
      }
    }
  }, async (panel) => {
    await panel.flush()
    click(panel.all((node) => isHost(node) && hasClass(node, 'dgp-seg-btn'))[2])
    await panel.flush()
    click(panel.one((node) => isHost(node) && attr(node, 'data-dgp-item') === 'pulls'))
    await panel.flush()

    // 提交列表：短 sha + 第一行标题
    const commitRow = panel.one((node) => isHost(node) && attr(node, 'data-dgp-commit-row') === 'abc1234def')
    assert(commitRow !== null, '应列出 PR 的提交')
    assert(textOf(commitRow).includes('abc1234'), '要显示短 sha：' + textOf(commitRow))
    assert(textOf(commitRow).includes('feat: first'), '要显示提交标题')

    // 关闭：第一步只是确认，不发请求
    click(panel.one((node) => isHost(node) && attr(node, 'data-dgp-pull') === 'close-pull'))
    await panel.flush()
    eq(states.length, 0, '第一次点击只是确认，不应发请求')
    assert(panel.one((node) => isHost(node) && attr(node, 'data-dgp-pull') === 'close-confirm') !== null, '应出现确认')
    click(panel.one((node) => isHost(node) && attr(node, 'data-dgp-pull') === 'close-run'))
    await panel.flush()
    eq(states.length, 1, '确认后应请求关闭')
    eq(states[0], { accountId: 'github:alice', fullName: 'alice/app', number: 7, state: 'closed' })

    // 关闭后详情刷新：出现「重新打开」
    const reopen = panel.one((node) => isHost(node) && attr(node, 'data-dgp-pull') === 'reopen-pull')
    assert(reopen !== null, '关闭后应出现重新打开')
    click(reopen)
    await panel.flush()
    eq(states.length, 2, '重新打开只发一次请求')
    eq(states[1].state, 'open')
  })
})

test('用例 1U2：PR 详情列出变动的文件，点开能看该文件的 diff', async () => {
  const fileCalls = []
  await withPanel({
    routes: {
      'project/resolve': () => resolveOk([ROOT], PROJECT),
      status: () => sayOk(statusThree()),
      'accounts/list': () => sayOk({
        accounts: [{ id: 'github:alice', provider: 'github', login: 'alice', label: '工作号', providerLabel: 'GitHub' }],
        providers: [{ id: 'github', label: 'GitHub', tokenUrl: 'https://github.com/settings/tokens/new' }]
      }),
      'remote/repos': () => sayOk({
        repos: [{
          fullName: 'alice/app', name: 'app', private: false, description: '', language: 'Go',
          updatedAt: '', sizeKb: 1, defaultBranch: 'main',
          htmlUrl: 'https://github.com/alice/app', cloneUrl: 'https://github.com/alice/app.git',
          provider: 'github', accountId: 'github:alice'
        }],
        page: 1,
        hasMore: false
      }),
      'remote/detail': () => sayOk({
        repo: {
          fullName: 'alice/app', description: '', language: 'Go', private: false, defaultBranch: 'main',
          sizeKb: 1, stars: 0, forks: 0, updatedAt: '', htmlUrl: 'https://github.com/alice/app',
          issuesUrl: 'x', pullsUrl: 'x'
        },
        issues: { total: 0, items: [] },
        pulls: { total: 1, items: [{ number: 7, title: 'PR seven', url: 'x', author: 'alice', comments: 0, createdAt: '', updatedAt: '' }] },
        failures: []
      }),
      'remote/pull': () => sayOk({
        pull: {
          number: 7, title: 'PR seven', body: '', state: 'open', draft: false, merged: false, mergeable: true,
          author: 'alice', baseBranch: 'main', headBranch: 'feat', additions: 3, deletions: 1, changedFiles: 2,
          commits: 1, statsComplete: true, createdAt: '', updatedAt: '', htmlUrl: 'https://github.com/alice/app/pull/7'
        },
        files: [],
        commits: [],
        reviews: [],
        comments: [],
        commentsUnavailable: null,
        commits: [],
        commitsUnavailable: null,
        files: [
          { filename: 'src/app.js', status: 'modified', additions: 2, deletions: 1, changes: 3, patchAvailable: true },
          { filename: 'assets/logo.png', status: 'added', additions: 0, deletions: 0, changes: 0, patchAvailable: false }
        ],
        filesTruncated: false,
        filesUnavailable: null,
        gate: { review: { state: 'pending' }, test: { state: 'unknown' }, mergeState: null },
        capabilities: { verdicts: ['approve'], reviews: true, mergeMethods: ['merge'], deleteBranch: true, test: false }
      }),
      'remote/pull/file': (payload) => {
        fileCalls.push(payload)
        return sayOk({
          file: { filename: payload.filename, status: 'modified', additions: 2, deletions: 1, changes: 3, patchAvailable: true },
          truncated: false,
          diff: {
            kind: 'text',
            hunks: [{
              header: '@@ -1,2 +1,2 @@',
              section: '',
              oldStart: 1,
              oldLines: 2,
              newStart: 1,
              newLines: 2,
              lines: [
                { kind: 'ctx', oldLine: 1, newLine: 1, text: 'const a = 1' },
                { kind: 'del', oldLine: 2, newLine: undefined, text: 'const b = 2' },
                { kind: 'add', oldLine: undefined, newLine: 2, text: 'const b = 3' }
              ]
            }],
            stats: { adds: 1, dels: 1 }
          }
        })
      }
    }
  }, async (panel) => {
    await panel.flush()
    click(panel.all((node) => isHost(node) && hasClass(node, 'dgp-seg-btn'))[2])
    await panel.flush()
    click(panel.one((node) => isHost(node) && attr(node, 'data-dgp-item') === 'pulls'))
    await panel.flush()

    const section = panel.one((node) => isHost(node) && attr(node, 'data-dgp-pull') === 'files')
    assert(section !== null, 'PR 详情应有「变动的文件」区')
    const rows = panel.all((node) => isHost(node) && attr(node, 'data-dgp-pull') === 'file-row')
    eq(rows.length, 2, '应列出两个文件')
    assert(textOf(rows[0]).includes('src/app.js'), '文件名：' + textOf(rows[0]))
    assert(textOf(rows[0]).includes('+2'), '要显示增加行数：' + textOf(rows[0]))
    assert(textOf(rows[0]).includes('−1'), '要显示删除行数：' + textOf(rows[0]))

    const firstRow = () => panel.one((node) => isHost(node)
      && attr(node, 'data-dgp-pull') === 'file-row' && attr(node, 'data-file') === 'src/app.js')

    click(firstRow())
    await panel.flush()
    eq(fileCalls.length, 1, '点开文件时才读 diff')
    eq(fileCalls[0], { accountId: 'github:alice', fullName: 'alice/app', number: 7, filename: 'src/app.js' })
    const diffBox = panel.one((node) => isHost(node) && attr(node, 'data-dgp-pull') === 'file-diff')
    assert(diffBox !== null, '应就地展开 diff')
    assert(textOf(diffBox).includes('const b = 3'), '应显示新增行：' + textOf(diffBox))
    assert(textOf(diffBox).includes('const b = 2'), '应显示删除行：' + textOf(diffBox))

    // 收起再展开：走缓存，不重复请求
    click(firstRow())
    await panel.flush()
    eq(panel.one((node) => isHost(node) && attr(node, 'data-dgp-pull') === 'file-diff'), null, '再点一次应收起')
    click(firstRow())
    await panel.flush()
    eq(fileCalls.length, 1, '再次展开应复用已读到的 diff')
    assert(panel.one((node) => isHost(node) && attr(node, 'data-dgp-pull') === 'file-diff') !== null, '应重新展开')
  })
})

test('用例 1V：变更页签创建 PR：选目标分支、生成标题描述、创建后记住该分支', async () => {
  const prepared = []
  const generated = []
  const created = []
  await withPanel({
    storage: createFakeStorage(),
    routes: {
      'project/resolve': () => resolveOk([ROOT], PROJECT),
      status: () => sayOk(statusThree()),
      'pr/prepare': (payload) => {
        prepared.push(payload)
        return sayOk({
          repo: { provider: 'github', fullName: 'alice/app' },
          head: 'feat/x',
          bases: ['dev', 'main'],
          accounts: [{ id: 'github:alice', provider: 'github', login: 'alice', label: '工作号', providerLabel: 'GitHub' }]
        })
      },
      'pr/generate': (payload) => {
        generated.push(payload)
        return sayOk({ title: 'feat: 新增按钮', body: '## 变更摘要\n- 加了按钮', commits: 2 })
      },
      'pr/create': (payload) => {
        created.push(payload)
        return sayOk({ number: 12, url: 'https://github.com/alice/app/pull/12', state: 'open', head: 'feat/x', base: payload.base })
      }
    }
  }, async (panel) => {
    await panel.flush()

    // 变更页签：提交框旁边有「创建 PR」
    click(panel.one((node) => isHost(node) && attr(node, 'data-dgp-commit') === 'create-pr'))
    await panel.flush()
    eq(prepared.length, 1, '打开表单前应先问宿主准备信息')
    eq(prepared[0].rootPath, PROJECT)
    assert(panel.one((node) => isHost(node) && attr(node, 'data-dgp-pr') === 'form') !== null, '应出现创建 PR 表单')

    // 目标分支默认 dev（排序优先），可以改成 main
    const base = panel.one((node) => isHost(node) && attr(node, 'data-dgp-pr') === 'base')
    eq(base.props.value, 'dev', '默认目标分支 dev')
    base.props.onChange({ target: { value: 'main' } })
    await panel.flush()

    // 生成：宿主用提交说明模型产出标题与描述
    click(panel.one((node) => isHost(node) && attr(node, 'data-dgp-pr') === 'generate'))
    await panel.flush()
    eq(generated.length, 1, '应请求生成')
    eq(generated[0].base, 'main', '按当前目标分支生成')
    eq(attr(panel.one((node) => isHost(node) && attr(node, 'data-dgp-pr') === 'title'), 'value'), 'feat: 新增按钮')
    assert(panel.one((node) => isHost(node) && attr(node, 'data-dgp-pr') === 'body').props.value.includes('变了按钮') ||
      panel.one((node) => isHost(node) && attr(node, 'data-dgp-pr') === 'body').props.value.includes('加了按钮'), '描述被填入')

    // 自己改标题后创建
    panel.one((node) => isHost(node) && attr(node, 'data-dgp-pr') === 'title').props.onChange({ target: { value: 'feat: 我自己改的标题' } })
    await panel.flush()
    click(panel.one((node) => isHost(node) && attr(node, 'data-dgp-pr') === 'create'))
    await panel.flush()
    eq(created.length, 1, '应创建一次')
    eq(created[0], {
      rootPath: PROJECT,
      accountId: 'github:alice',
      fullName: 'alice/app',
      base: 'main',
      title: 'feat: 我自己改的标题',
      body: '## 变更摘要\n- 加了按钮'
    })
    assert(panel.one((node) => isHost(node) && attr(node, 'data-dgp-pr') === 'open-created') !== null, '成功后给打开 PR 的入口')

    // 完成关闭后再次打开：上次的目标分支 main 要记住
    click(panel.one((node) => isHost(node) && textOf(node) === '完成'))
    await panel.flush()
    click(panel.one((node) => isHost(node) && attr(node, 'data-dgp-commit') === 'create-pr'))
    await panel.flush()
    eq(panel.one((node) => isHost(node) && attr(node, 'data-dgp-pr') === 'base').props.value, 'main',
      '下次默认记住上次选择的目标分支')
  })
})

/* ---------------------------------------------- 分支与远端同步状态（sync） */

const SYNC_NEVER = { state: 'never-pushed', ahead: 0, behind: 0 }
const SYNC_AHEAD = { state: 'ahead', ahead: 2, behind: 0 }
const SYNC_DELETED = { state: 'remote-deleted', ahead: 0, behind: 0 }

function statusWithSync(sync) {
  return { ...statusThree(), branch: 'feat/x', sync }
}

test('用例 1V2：分支从没推过时，提示只在左侧出现一处，表单只说明创建为什么点不了', async () => {
  await withPanel({
    storage: createFakeStorage(),
    routes: {
      'project/resolve': () => resolveOk([ROOT], PROJECT),
      status: () => sayOk(statusWithSync(SYNC_NEVER)),
      'pr/prepare': () => sayOk({
        repo: { provider: 'github', fullName: 'alice/app' },
        head: 'feat/x',
        bases: ['main'],
        accounts: [{ id: 'github:alice', provider: 'github', login: 'alice', label: '工作号', providerLabel: 'GitHub' }]
      })
    }
  }, async (panel) => {
    await panel.flush()
    click(panel.one((node) => isHost(node) && attr(node, 'data-dgp-commit') === 'create-pr'))
    await panel.flush()

    // 同一句话只出现在一个地方：左栏那条常驻提示；表单只说明创建按钮为什么不可用
    const hints = panel.all((node) => isHost(node) && attr(node, 'data-dgp-sync') === 'never-pushed')
    eq(hints.length, 1, '同一屏只应出现一处同步提示，实际 ' + hints.length + ' 处')
    assert(textOf(hints[0]).includes('尚未同步到远端'), '左栏要继续说人话：' + textOf(hints[0]))
    eq(panel.one((node) => isHost(node) && attr(node, 'data-dgp-push-command') === 'true'), null,
      '日常同步不再展示低层 push 命令')

    const blocked = panel.one((node) => isHost(node) && attr(node, 'data-dgp-pr') === 'blocked')
    assert(blocked !== null, '表单要说明创建按钮为什么不可用')
    assert(textOf(blocked).includes('还没和远端同步'), '原因要说清楚：' + textOf(blocked))
    eq(attr(panel.one((node) => isHost(node) && attr(node, 'data-dgp-pr') === 'create'), 'disabled'), true,
      '没同步前不能创建 PR')
  })
})

test('用例 1V3：从没推过 → 常驻提示带推送按钮；推完提示自动消失', async () => {
  let sync = SYNC_NEVER
  await withPanel({
    storage: createFakeStorage(),
    routes: {
      'project/resolve': () => resolveOk([ROOT], PROJECT),
      status: () => sayOk(statusWithSync(sync))
    }
  }, async (panel) => {
    await panel.flush()
    const hint = panel.one((node) => isHost(node) && attr(node, 'data-dgp-sync') === 'never-pushed')
    assert(hint !== null, '分支没推到远端时应在变更页签常驻提示（创建完分支就能看到）')
    assert(textOf(hint).includes('尚未同步到远端'), '要用大白话：' + textOf(hint))
    assert(textOf(hint).includes('同步'), '要告诉用户推完会怎样：' + textOf(hint))

    // 在终端里推完之后：下一次 status 刷新（工具条「立即刷新」）提示就该消失
    sync = { state: 'synced', ahead: 0, behind: 0 }
    await refreshViaMenu(panel)
    eq(panel.one((node) => isHost(node) && attr(node, 'data-dgp-sync') !== undefined), null,
      '同步之后不应再提示')
  })
})

test('用例 1V4：提示条里点「同步」就推完了，并给出成功确认', async () => {
  let sync = SYNC_NEVER
  const pushes = []
  await withPanel({
    storage: createFakeStorage(),
    routes: {
      'project/resolve': () => resolveOk([ROOT], PROJECT),
      status: () => sayOk({ ...statusWithSync(sync), remoteUrl: 'git@github.com:alice/app.git' }),
      'branch/sync': (payload) => {
        pushes.push(payload)
        sync = { state: 'synced', ahead: 0, behind: 0 }
        return sayOk({ branch: 'feat/x', head: 'abc1234', upstream: 'origin/feat/x', output: '' })
      }
    }
  }, async (panel) => {
    await panel.flush()
    const run = panel.one((node) => isHost(node) && attr(node, 'data-dgp-sync-run') === 'true')
    assert(run !== null, '提示条里必须有推送按钮')
    eq(textOf(run), '同步')

    click(run)
    await panel.flush()
    eq(pushes.length, 1, '应调用一次 branch/sync')
    eq(pushes[0], { rootPath: PROJECT }, '只推当前仓库的当前分支')
    eq(panel.one((node) => isHost(node) && attr(node, 'data-dgp-sync') !== undefined), null,
      '推成功后提示应立刻消失')
    const note = panel.one((node) => isHost(node) && attr(node, 'data-update-note') !== undefined)
    assert(note !== null && textOf(note).includes('已同步'), '要有推送成功的确认：' + (note === null ? '(无)' : textOf(note)))
  })
})

test('用例 1V5：推送失败时把真实原因留在提示条里（不弹窗、不吞、可重试）', async () => {
  await withPanel({
    storage: createFakeStorage(),
    routes: {
      'project/resolve': () => resolveOk([ROOT], PROJECT),
      status: () => sayOk(statusWithSync(SYNC_NEVER)),
      'branch/sync': () => sayFail('git-auth-failed', '远端拒绝了这次推送：这台机器上没有可用的 git 凭据。')
    }
  }, async (panel) => {
    await panel.flush()
    click(panel.one((node) => isHost(node) && attr(node, 'data-dgp-sync-run') === 'true'))
    await panel.flush()
    const error = panel.one((node) => isHost(node) && attr(node, 'data-dgp-sync-error') === 'true')
    assert(error !== null, '失败原因要显示在提示条里')
    assert(textOf(error).includes('凭据'), '要显示宿主给的真实原因：' + textOf(error))
    assert(panel.one((node) => isHost(node) && attr(node, 'data-dgp-sync') !== undefined) !== null,
      '失败后提示条还在，按钮可重试')
  })
})

test('用例 1V6：本地领先远端时，标题说清领先几个提交（仍可推送）', async () => {
  const pushes = []
  await withPanel({
    storage: createFakeStorage(),
    routes: {
      'project/resolve': () => resolveOk([ROOT], PROJECT),
      status: () => sayOk(statusWithSync(SYNC_AHEAD)),
      'branch/sync': (payload) => {
        pushes.push(payload)
        return sayOk({ branch: 'feat/x', head: 'abc1234', upstream: 'origin/feat/x', output: '' })
      }
    }
  }, async (panel) => {
    await panel.flush()
    const hint = panel.one((node) => isHost(node) && attr(node, 'data-dgp-sync') === 'ahead')
    assert(hint !== null, '领先远端时要提示')
    assert(textOf(hint).includes('待同步：2 个本地提交 / 0 个远端提交'), '标题要写清领先几个：' + textOf(hint))
    eq(panel.one((node) => isHost(node) && attr(node, 'data-dgp-sync-run') === 'true') !== null, true,
      '领先也走推送按钮')
    eq(panel.one((node) => isHost(node) && attr(node, 'data-dgp-cleanup-run') === true), null,
      '领先不是「远端已删除」，不应出现收尾按钮')
  })
})

test('用例 1V7：远端分支已被删除时只给「收尾」，不给普通推送（避免重建已合并分支）', async () => {
  const cleanupCalls = []
  let sync = SYNC_DELETED
  await withPanel({
    storage: createFakeStorage(),
    routes: {
      'project/resolve': () => resolveOk([ROOT], PROJECT),
      status: () => sayOk({ ...statusWithSync(sync), branch: 'feat/x', head: 'abc1234', upstream: 'origin/feat/x' }),
      'branch/cleanup': (payload) => {
        cleanupCalls.push(payload)
        sync = { state: 'synced', ahead: 0, behind: 0 }
        return sayOk({ branch: 'feat/x', base: 'main', deleted: true, current: 'main', steps: ['获取远程更新（--prune）'] })
      }
    }
  }, async (panel) => {
    await panel.flush()
    const hint = panel.one((node) => isHost(node) && attr(node, 'data-dgp-sync') === 'remote-deleted')
    assert(hint !== null, '远端分支被删时要提示（这是合并后最常见的情况）')
    assert(textOf(hint).includes('远端分支已被删除'), '标题要说清是远端被删了：' + textOf(hint))
    eq(panel.one((node) => isHost(node) && attr(node, 'data-dgp-sync-run') === 'true'), null,
      '这里不能给普通推送按钮：推一次会把已合并的分支重建出来')
    eq(panel.one((node) => isHost(node) && attr(node, 'data-dgp-push-command') === 'true'), null,
      '也不该显示 push 命令')
    assert(textOf(hint).includes('从最新默认分支新建一个分支'), '要告诉用户接下来怎么继续干活：' + textOf(hint))

    const run = panel.one((node) => isHost(node) && attr(node, 'data-dgp-cleanup-run') === 'true')
    assert(run !== null, '要提供「收尾」动作')
    click(run)
    await panel.flush()
    eq(cleanupCalls.length, 1, '应调用一次 branch/cleanup')
    eq(cleanupCalls[0], { rootPath: PROJECT })
    eq(panel.one((node) => isHost(node) && attr(node, 'data-dgp-sync') !== undefined), null,
      '收尾成功后提示消失')
    const note = panel.one((node) => isHost(node) && attr(node, 'data-update-note') !== undefined)
    assert(note !== null && textOf(note).includes('已收尾'), '要有收尾成功的确认：' + (note === null ? '(无)' : textOf(note)))
  })
})

test('用例 1V8：没有可作目标的远端分支时，生成与创建都不可点、也不会发出缺 base 的请求', async () => {
  const generated = []
  await withPanel({
    storage: createFakeStorage(),
    routes: {
      'project/resolve': () => resolveOk([ROOT], PROJECT),
      status: () => sayOk(statusWithSync({ state: 'synced', ahead: 0, behind: 0 })),
      // 极端但真实的情形：pr/prepare 没给出任何目标分支候选（例如远端只有源分支）
      'pr/prepare': () => sayOk({
        repo: { provider: 'github', fullName: 'alice/app' },
        head: 'feat/x',
        bases: [],
        accounts: [{ id: 'github:alice', provider: 'github', login: 'alice', label: '工作号', providerLabel: 'GitHub' }]
      }),
      'pr/generate': (payload) => {
        generated.push(payload)
        return sayOk({ title: 't', body: 'b', commits: 0 })
      }
    }
  }, async (panel) => {
    await panel.flush()
    click(panel.one((node) => isHost(node) && attr(node, 'data-dgp-commit') === 'create-pr'))
    await panel.flush()

    const generate = panel.one((node) => isHost(node) && attr(node, 'data-dgp-pr') === 'generate')
    const create = panel.one((node) => isHost(node) && attr(node, 'data-dgp-pr') === 'create')
    eq(attr(generate, 'disabled'), true, '没有目标分支时「生成」必须禁用（否则就是那次「缺少参数 base」）')
    eq(attr(create, 'disabled'), true, '没有目标分支时「创建」必须禁用')

    // 就算绕过禁用态直接触发，也不该发出注定被宿主拒绝的请求
    generate.props.onClick()
    await panel.flush()
    eq(generated.length, 0, '不应发出缺 base 的请求')
  })
})

test('用例 1V9：提交后自动同步默认开；设置里关掉之后提交不再推送', async () => {
  const commits = []
  const pushes = []
  let sync = { state: 'synced', ahead: 0, behind: 0 }
  await withPanel({
    storage: createFakeStorage(),
    routes: {
      'project/resolve': () => resolveOk([ROOT], PROJECT),
      status: () => sayOk(statusWithSync(sync)),
      commit: (payload) => {
        commits.push(payload)
        sync = { state: 'ahead', ahead: 1, behind: 0 }
        return sayOk({ head: 'def5678', subject: payload.message })
      },
      'branch/sync': (payload) => {
        pushes.push(payload)
        sync = { state: 'synced', ahead: 0, behind: 0 }
        return sayOk({ branch: 'feat/x', head: 'def5678', upstream: 'origin/feat/x', output: '' })
      },
      'models/list': () => sayOk({ models: [], failed: [] }),
      'settings/get': () => sayOk({ commitModel: null, reviewModel: null }),
      'accounts/list': () => sayOk({ accounts: [], providers: [] })
    }
  }, async (panel) => {
    await panel.flush()

    // 默认开：提交成功后自动推一次
    const input = () => panel.one((node) => isHost(node) && attr(node, 'data-dgp-commit') === 'input')
    const submit = () => panel.one((node) => isHost(node) && attr(node, 'data-dgp-commit') === 'submit')
    input().props.onChange({ target: { value: 'feat: first' } })
    await panel.flush()
    click(submit())
    await panel.flush()
    eq(commits.length, 1, '应提交一次')
    eq(pushes.length, 1, '默认「提交后自动同步」开着：提交成功后应自动同步一次')
    eq(pushes[0], { rootPath: PROJECT })

    // 设置里关掉：选择立即生效并持久化
    click(panel.one((node) => isHost(node) && attr(node, 'data-action') === 'open-settings'))
    await panel.flush()
    const toggle = panel.one((node) => isHost(node) && attr(node, 'data-dgp-settings') === 'post-commit-push')
    assert(toggle !== null, '设置页要有「提交后自动同步」')
    eq(toggle.props.value, 'on', '默认是开')
    toggle.props.onChange({ target: { value: 'off' } })
    await panel.flush()
    eq(panel.one((node) => isHost(node) && attr(node, 'data-dgp-settings') === 'post-commit-push').props.value, 'off')

    // 回到变更页签再提交：这次不推送
    click(panel.one((node) => isHost(node) && attr(node, 'data-dgp-settings') === 'back'))
    await panel.flush()
    input().props.onChange({ target: { value: 'feat: second' } })
    await panel.flush()
    click(submit())
    await panel.flush()
    eq(commits.length, 2, '第二次提交仍然成功')
    eq(pushes.length, 1, '关掉之后提交不应再自动同步')
  })
})

test('用例 1V10：没有配置 origin 的本地仓库提交后不调用同步，只保留本地提交', async () => {
  const commits = []
  const pushes = []
  await withPanel({
    storage: createFakeStorage(),
    routes: {
      'project/resolve': () => resolveOk([ROOT], PROJECT),
      status: () => sayOk({
        ...statusWithSync({ state: 'unknown', ahead: 0, behind: 0 }),
        remoteUrl: null,
        upstream: null
      }),
      commit: (payload) => {
        commits.push(payload)
        return sayOk({ head: 'def5678', subject: payload.message })
      },
      'branch/sync': (payload) => {
        pushes.push(payload)
        return sayOk({ branch: 'feat/x', head: 'def5678', upstream: 'origin/feat/x', output: '' })
      },
      'models/list': () => sayOk({ models: [], failed: [] }),
      'settings/get': () => sayOk({ commitModel: null, reviewModel: null }),
      'accounts/list': () => sayOk({ accounts: [], providers: [] })
    }
  }, async (panel) => {
    await panel.flush()
    const input = panel.one((node) => isHost(node) && attr(node, 'data-dgp-commit') === 'input')
    input.props.onChange({ target: { value: 'chore: local only' } })
    await panel.flush()
    click(panel.one((node) => isHost(node) && attr(node, 'data-dgp-commit') === 'submit'))
    await panel.flush()
    eq(commits.length, 1, '应提交一次')
    eq(pushes.length, 0, '没有远端时不应调用同步')
    const statusNode = panel.one((node) => isHost(node) && attr(node, 'data-dgp-commit') === 'status')
    assert(statusNode !== null, '提交结果应显示')
    assert(textOf(statusNode).includes('chore: local only'), '提交成功提示应保留')
    eq(attr(statusNode, 'data-tone'), 'info', '不应出现「没有配置远端」的错误提示')
  })
})

test('用例 1W：变更页签显示当前分支的 PR 状态与未读反馈，可点开；评论可交给 AI 处理', async () => {
  const storage = createFakeStorage()
  const sessionCalls = []
  await withPanel({
    storage,
    routes: {
      'project/resolve': () => resolveOk([ROOT], PROJECT),
      status: () => sayOk(statusThree()),
      'pr/linked': () => sayOk({
        linked: true,
        provider: 'github',
        fullName: 'alice/app',
        branch: 'feat/x',
        accountId: 'github:alice',
        number: 7,
        pull: {
          number: 7, title: 'PR seven', body: '', state: 'open', draft: false, merged: false, mergeable: true,
          author: 'alice', baseBranch: 'dev', headBranch: 'feat/x', additions: 1, deletions: 0, changedFiles: 1,
          commits: 1, statsComplete: true, createdAt: '', updatedAt: '', htmlUrl: 'https://github.com/alice/app/pull/7'
        },
        gate: { review: { state: 'changes-requested', approvals: 0, changesRequested: 1 }, test: { state: 'unknown' }, mergeState: null },
        comments: [
          { id: 1, author: 'bob', body: '这里没判空', createdAt: '2026-11-01T10:00:00Z', url: '' },
          { id: 2, author: 'bob', body: '顺便补个测试', createdAt: '2026-11-02T10:00:00Z', url: '' }
        ],
        commentsUnavailable: null
      }),
      'accounts/list': () => sayOk({
        accounts: [{ id: 'github:alice', provider: 'github', login: 'alice', label: '工作号', providerLabel: 'GitHub' }],
        providers: [{ id: 'github', label: 'GitHub', tokenUrl: 'https://github.com/settings/tokens/new' }]
      }),
      'remote/repos': () => sayOk({ repos: [], page: 1, hasMore: false }),
      'remote/pull': (payload) => sayOk({
        pull: {
          number: payload.number, title: 'PR seven', body: '', state: 'open', draft: false, merged: false, mergeable: true,
          author: 'alice', baseBranch: 'dev', headBranch: 'feat/x', additions: 1, deletions: 0, changedFiles: 1,
          commits: 1, statsComplete: true, createdAt: '', updatedAt: '', htmlUrl: 'https://github.com/alice/app/pull/7'
        },
        files: [],
        commits: [],
        reviews: [],
        comments: [
          { id: 1, author: 'bob', body: '这里没判空', createdAt: '2026-11-01T10:00:00Z', url: '' },
          { id: 2, author: 'bob', body: '顺便补个测试', createdAt: '2026-11-02T10:00:00Z', url: '' }
        ],
        commentsUnavailable: null,
        commits: [],
        commitsUnavailable: null,
        gate: { review: { state: 'changes-requested', approvals: 0, changesRequested: 1 }, test: { state: 'unknown' }, mergeState: null },
        capabilities: { verdicts: ['approve'], reviews: true, mergeMethods: ['merge'], deleteBranch: true, test: false }
      }),
      'remote/pull/session-review': (payload) => {
        sessionCalls.push(payload)
        return sayOk({ sessionId: 'session-c1', steps: [], logPath: null })
      }
    }
  }, async (panel) => {
    await panel.flush()

    // 卡片：需要修改 + 2 条未读
    const card = panel.one((node) => isHost(node) && attr(node, 'data-dgp-pr-card') === 'changes')
    assert(card !== null, '应显示 PR 状态卡')
    assert(textOf(card).includes('需要修改'), '状态要显示「需要修改」：' + textOf(card))
    assert(textOf(card).includes('2 条新反馈'), '未读数：' + textOf(card))

    // 点开：切到远端页签并载入详情，未读清零（已读水位写入）
    click(panel.one((node) => isHost(node) && attr(node, 'data-dgp-pr-card') === 'open'))
    await panel.flush()
    assert(panel.one((node) => isHost(node) && attr(node, 'data-dgp-pull') === 'comments') !== null, '应进入 PR 详情')

    // 评论「让 AI 处理」
    const buttons = panel.all((node) => isHost(node) && attr(node, 'data-dgp-pull') === 'comment-ai')
    assert(buttons.length === 2, '每条评论都有 AI 处理按钮')
    click(buttons[1])
    await panel.flush()
    eq(sessionCalls.length, 1, '应调用会话端点')
    eq(sessionCalls[0].comment.body, '顺便补个测试', '带的是点中的那条评论')
    eq(sessionCalls[0].number, 7)
    assert(Array.isArray(sessionCalls[0].rootPaths), '要带本地仓库候选')
    assert(panel.one((node) => isHost(node) && attr(node, 'data-dgp-pull') === 'comment-ai-notice') !== null,
      '要提示已新建会话')
  })
})

test('用例 1W2：从 PR 卡片进入、返回后补读仓库详情', async () => {
  const detailCalls = []
  await withPanel({
    routes: {
      'project/resolve': () => resolveOk([ROOT], PROJECT),
      status: () => sayOk(statusThree()),
      'pr/linked': () => sayOk({
        linked: true, provider: 'github', fullName: 'alice/app', branch: 'feat/x',
        accountId: 'github:alice', number: 7,
        pull: {
          number: 7, title: 'PR seven', body: '', state: 'open', draft: false, merged: false, mergeable: true,
          author: 'alice', baseBranch: 'dev', headBranch: 'feat/x', additions: 1, deletions: 0, changedFiles: 1,
          commits: 1, statsComplete: true, createdAt: '', updatedAt: '', htmlUrl: 'https://github.com/alice/app/pull/7'
        },
        gate: { review: { state: 'approved' }, test: { state: 'unknown' }, mergeState: null },
        comments: [], commentsUnavailable: null
      }),
      'accounts/list': () => sayOk({
        accounts: [{ id: 'github:alice', provider: 'github', login: 'alice', label: '工作号', providerLabel: 'GitHub' }],
        providers: [{ id: 'github', label: 'GitHub', tokenUrl: 'https://github.com/settings/tokens/new' }]
      }),
      'remote/repos': () => sayOk({
        repos: [{
          fullName: 'alice/app', name: 'app', private: false, description: '', language: 'Go', updatedAt: '',
          sizeKb: 1, defaultBranch: 'main', htmlUrl: '', cloneUrl: '', provider: 'github', accountId: 'github:alice'
        }],
        page: 1, hasMore: false
      }),
      'remote/detail': (payload) => {
        detailCalls.push(payload)
        return sayOk({
          repo: { fullName: 'alice/app', description: '', language: 'Go', private: false, defaultBranch: 'main', sizeKb: 1, stars: 0, forks: 0, updatedAt: '', htmlUrl: '', issuesUrl: 'x', pullsUrl: 'x' },
          issues: { total: 0, items: [] }, pulls: { total: 0, items: [] }, failures: []
        })
      },
      'remote/branches': () => sayOk({
        accountId: 'github:alice', fullName: 'alice/app', provider: 'github', htmlUrl: '', defaultBranch: 'main',
        remoteKnown: true, localKnown: true, truncated: false,
        counts: { total: 0, local: 0, remoteOnly: 0, localOnly: 0 }, branches: [], local: null, failures: []
      }),
      'remote/pull': (payload) => sayOk({
        pull: { ...{
          number: 7, title: 'PR seven', body: '', state: 'open', draft: false, merged: false, mergeable: true,
          author: 'alice', baseBranch: 'dev', headBranch: 'feat/x', additions: 1, deletions: 0, changedFiles: 1,
          commits: 1, statsComplete: true, createdAt: '', updatedAt: '', htmlUrl: 'https://github.com/alice/app/pull/7'
        }, number: payload.number },
        files: [], commits: [], reviews: [], comments: [], commentsUnavailable: null,
        gate: { review: { state: 'approved' }, test: { state: 'unknown' }, mergeState: null },
        capabilities: { verdicts: ['approve'], reviews: true, mergeMethods: ['merge'], deleteBranch: true, test: false }
      })
    }
  }, async (panel) => {
    await panel.flush()
    click(panel.one((node) => isHost(node) && attr(node, 'data-dgp-pr-card') === 'open'))
    await panel.flush()
    assert(panel.one((node) => isHost(node) && attr(node, 'data-dgp-pull') === 'detail') !== null, '应进入 PR 详情')

    click(panel.one((node) => isHost(node) && attr(node, 'data-dgp-pull') === 'back'))
    await panel.flush()
    assert(detailCalls.length >= 1, '返回仓库详情时应补读 remote/detail（不能停在旧的空数据上）')
    const repoDetail = panel.one((node) => isHost(node) && attr(node, 'data-dgp-detail') === 'repo')
    assert(repoDetail !== null, '应显示仓库详情')
    assert(textOf(repoDetail).includes('alice/app'), '详情是当前仓库')
  })
})

test('用例 1W3：已合并的 PR 不显示「重新打开」', async () => {
  await withPanel({
    routes: {
      'project/resolve': () => resolveOk([ROOT], PROJECT),
      status: () => sayOk(statusThree()),
      'accounts/list': () => sayOk({
        accounts: [{ id: 'github:alice', provider: 'github', login: 'alice', label: '工作号', providerLabel: 'GitHub' }],
        providers: [{ id: 'github', label: 'GitHub', tokenUrl: 'x' }]
      }),
      'remote/repos': () => sayOk({ repos: [{
        fullName: 'alice/app', name: 'app', private: false, description: '', language: 'Go', updatedAt: '',
        sizeKb: 1, defaultBranch: 'main', htmlUrl: '', cloneUrl: '', provider: 'github', accountId: 'github:alice'
      }], page: 1, hasMore: false }),
      'remote/detail': () => sayOk({
        repo: { fullName: 'alice/app', description: '', language: 'Go', private: false, defaultBranch: 'main', sizeKb: 1, stars: 0, forks: 0, updatedAt: '', htmlUrl: '', issuesUrl: 'x', pullsUrl: 'x' },
        issues: { total: 0, items: [] },
        pulls: { total: 1, items: [{ number: 9, title: 'merged one', url: 'x', author: 'alice', comments: 0, createdAt: '', updatedAt: '' }] },
        failures: []
      }),
      'remote/branches': () => sayOk({
        accountId: 'github:alice', fullName: 'alice/app', provider: 'github', htmlUrl: '', defaultBranch: 'main',
        remoteKnown: true, localKnown: true, truncated: false,
        counts: { total: 0, local: 0, remoteOnly: 0, localOnly: 0 }, branches: [], local: null, failures: []
      }),
      'remote/pull': (payload) => sayOk({
        pull: {
          number: payload.number, title: 'merged one', body: '', state: 'closed', draft: false, merged: true, mergeable: true,
          author: 'alice', baseBranch: 'main', headBranch: 'feat/y', additions: 1, deletions: 0, changedFiles: 0,
          commits: 1, statsComplete: true, createdAt: '', updatedAt: '', htmlUrl: 'x'
        },
        files: [], commits: [], reviews: [], comments: [], commentsUnavailable: null,
        gate: { review: { state: 'pending' }, test: { state: 'unknown' }, mergeState: null },
        capabilities: { verdicts: ['approve'], reviews: true, mergeMethods: ['merge'], deleteBranch: true, test: false }
      })
    }
  }, async (panel) => {
    await panel.flush()
    click(panel.all((node) => isHost(node) && hasClass(node, 'dgp-seg-btn'))[2])
    await panel.flush()
    click(panel.one((node) => isHost(node) && attr(node, 'data-dgp-item') === 'pulls'))
    await panel.flush()
    eq(panel.one((node) => isHost(node) && attr(node, 'data-dgp-pull') === 'reopen-pull'), null,
      '已合并的 PR 没有「重新打开」这个必然失败的下一步')
  })
})

test('用例 1X：没有 PR 时不显示状态卡；查询失败才显示错误与重试', async () => {
  // 1) 当前分支没有 PR：卡片完全不存在，不占位、不给无意义的刷新按钮
  await withPanel({
    routes: {
      'project/resolve': () => resolveOk([ROOT], PROJECT),
      status: () => sayOk(statusThree()),
      'pr/linked': () => sayOk({ linked: false, reason: 'no-pull' })
    }
  }, async (panel) => {
    await panel.flush()
    eq(panel.one((node) => isHost(node) && attr(node, 'data-dgp-pr-card') !== undefined), null,
      '没有 PR 时不应出现任何状态卡')
    assert(panel.one((node) => isHost(node) && attr(node, 'data-dgp-commit') === 'create-pr') !== null,
      '「创建 PR」仍然是可见的下一步')
  })

  // 2) 查询失败：必须让人看见，并给重试
  const calls = []
  await withPanel({
    routes: {
      'project/resolve': () => resolveOk([ROOT], PROJECT),
      status: () => sayOk(statusThree()),
      'pr/linked': () => {
        calls.push(1)
        return sayFail('remote-api-failed', 'HTTP 500：平台接口暂时不可用')
      }
    }
  }, async (panel) => {
    await panel.flush()
    const card = panel.one((node) => isHost(node) && attr(node, 'data-dgp-pr-card') === 'error')
    assert(card !== null, '查询失败要显示错误卡')
    assert(textOf(card).includes('HTTP 500'), '要带真实原因：' + textOf(card))
    const before = calls.length
    click(panel.one((node) => isHost(node) && attr(node, 'data-dgp-pr-card') === 'retry'))
    await panel.flush()
    eq(calls.length, before + 1, '点重试要真的再查一次')
  })
})

test('401 设置等待异步账号列表，刷新列表不重置已输入内容', async () => {
  let releaseAccounts
  let first = true
  const account = { id: 'github:bob', provider: 'github', login: 'bob', label: 'work', providerLabel: 'GitHub' }
  const listed = () => sayOk({ accounts: [account], providers: [{ id: 'github', label: 'GitHub', tokenUrl: 'https://github.com/settings/tokens/new' }] })
  await withPanel({ routes: {
    'project/resolve': () => resolveOk([ROOT], PROJECT), status: () => sayOk(statusThree()),
    'pr/linked': () => sayFail('remote-auth-failed', 'HTTP 401 Bad credentials', { status: 401, accountId: account.id, provider: 'github' }),
    'models/list': () => sayOk({ models: [], failed: [] }), 'settings/get': () => sayOk({ commitModel: null }),
    'accounts/list': () => { if (!first) return listed(); first = false; return new Promise((resolve) => { releaseAccounts = resolve }) },
    'accounts/update': () => sayOk({ account })
  } }, async (panel) => {
    const control = (key) => panel.one((n) => isHost(n) && attr(n, 'data-dgp-accounts') === key)
    await panel.flush()
    click(panel.one((n) => isHost(n) && attr(n, 'data-dgp-pr-card') === 'reauth')); await panel.flush()
    eq(control('editor'), null, '账号尚未加载时不能编辑错误账号')
    releaseAccounts(listed()); await panel.flush()
    assert(control('reauth-section'), '账号到达后自动显示重新授权区域')
    assert(control('edit-token'), '重新授权区域应显示目标账号令牌输入框')
    control('edit-token').props.onChange({ target: { value: 'new-token' } }); await panel.flush()
    click(control('reauth-provider-link')); await panel.flush()
    eq(control('edit-token').props.value, 'new-token', '异步账号列表刷新不能清空已输入令牌')
    assert(control('reauth-section'), '未提交前应保持重新授权区域')
  })
})

for (const origin of ['changes', 'remote']) {
  test('401 恢复闭环：' + origin + ' → 目标账号 → 失败留输入 → 成功重查来源', async () => {
    let recovered = false
    let attempts = 0
    let reads = 0
    let linkedQueries = 0
    let repoQueries = 0
    const target = { id: 'github:bob', provider: 'github', login: 'bob', label: '实际失败账号', providerLabel: 'GitHub' }
    const failure = () => sayFail('remote-auth-failed', 'HTTP 401 Bad credentials', { status: 401, accountId: target.id, provider: 'github' })
    await withPanel({ routes: {
      'project/resolve': () => resolveOk([ROOT], PROJECT), status: () => sayOk(statusThree()),
      'models/list': () => sayOk({ models: [], failed: [] }), 'settings/get': () => sayOk({ commitModel: null }),
      'accounts/list': () => sayOk({ accounts: [{ ...target, id: 'github:alice', login: 'alice', label: '另一个账号' }, target], providers: [{ id: 'github', label: 'GitHub' }] }),
      'accounts/token': () => { reads++; return sayFail('unexpected', '不应读取令牌') },
      'accounts/update': (payload) => {
        eq(payload.id, target.id, '必须编辑实际失败账号，不是第一个或选中的账号')
        attempts++
        if (attempts === 1) return sayFail('remote-auth-failed', '验证失败')
        recovered = true
        return sayOk({ account: target })
      },
      'pr/linked': () => { linkedQueries++; return origin === 'changes' && !recovered ? failure() : sayOk({ linked: false }) },
      'remote/repos': () => { repoQueries++; return origin === 'remote' && !recovered ? failure() : sayOk({ repos: [], hasMore: false }) }
    } }, async (panel) => {
      const control = (key) => panel.one((n) => isHost(n) && attr(n, 'data-dgp-accounts') === key)
      await panel.flush()
      if (origin === 'remote') { click(panel.all((n) => isHost(n) && hasClass(n, 'dgp-seg-btn'))[2]); await panel.flush() }
      click(panel.one((n) => isHost(n) && attr(n, origin === 'changes' ? 'data-dgp-pr-card' : 'data-dgp-remote') === 'reauth'))
      await panel.flush()
      assert(control('reauth-section'), '应显示目标账号专用重新授权表单')
      control('edit-token').props.onChange({ target: { value: 'test-replacement' } })
      await panel.flush()
      click(control('save-account')); await panel.flush()
      eq(control('edit-token').props.value, 'test-replacement', '失败保留输入')
      assert(panel.one((n) => isHost(n) && n.props.role === 'alert' && textOf(n).includes('验证失败')))
      const before = origin === 'changes' ? linkedQueries : repoQueries
      click(control('save-account')); await panel.flush()
      eq(control('editor'), null, '成功返回来源')
      assert((origin === 'changes' ? linkedQueries : repoQueries) > before, '成功后重新查询原始来源')
      eq(reads, 0, '恢复流程不得读取旧令牌')
      eq(attempts, 2, '只执行用户明确提交的请求')
    })
  })
}

test('用例 1R：没配 AI 审阅模型时，报错旁边有「去设置模型」入口', async () => {
  await withPanel({
    routes: {
      'project/resolve': () => resolveOk([ROOT], PROJECT),
      status: () => sayOk(statusThree()),
      'accounts/list': () => sayOk({
        accounts: [{ id: 'github:alice', provider: 'github', login: 'alice', label: '工作号', providerLabel: 'GitHub' }],
        providers: [{ id: 'github', label: 'GitHub', tokenUrl: 'https://github.com/settings/tokens/new' }]
      }),
      'remote/repos': () => sayOk({
        repos: [{
          fullName: 'alice/app', name: 'app', private: false, description: '', language: 'Go',
          updatedAt: '', sizeKb: 1, defaultBranch: 'main',
          htmlUrl: 'https://github.com/alice/app', cloneUrl: 'https://github.com/alice/app.git',
          provider: 'github', accountId: 'github:alice'
        }],
        page: 1,
        hasMore: false
      }),
      'remote/detail': () => sayOk({
        repo: {
          fullName: 'alice/app', description: '', language: 'Go', private: false, defaultBranch: 'main',
          sizeKb: 1, stars: 0, forks: 0, updatedAt: '', htmlUrl: 'https://github.com/alice/app',
          issuesUrl: 'x', pullsUrl: 'x'
        },
        issues: { total: 0, items: [] },
        pulls: { total: 1, items: [{ number: 7, title: 'PR seven', url: 'x', author: 'alice', comments: 0, createdAt: '' }] },
        failures: []
      }),
      'remote/pull': () => sayOk({
        pull: {
          number: 7, title: 'PR seven', body: '', state: 'open', draft: false, merged: false, mergeable: true,
          author: 'alice', baseBranch: 'main', headBranch: 'feat', additions: 0, deletions: 0, changedFiles: 0,
          commits: 1, statsComplete: true, createdAt: '', updatedAt: '', htmlUrl: 'https://github.com/alice/app/pull/7'
        },
        comments: [],
        files: [],
        commits: [],
        reviews: [],
        gate: { review: { state: 'pending' }, test: { state: 'unknown' }, mergeState: null },
        capabilities: { verdicts: ['approve'], reviews: true, mergeMethods: ['merge'], deleteBranch: true, test: false }
      }),
      // 宿主明确报「没配审阅模型」
      'remote/pull/ai-review': () => sayFail('no-review-model', '还没有配置 AI 审阅模型（设置页里选「审阅模型」）'),
      'models/list': () => sayOk({ models: [], failed: [] }),
      'settings/get': () => sayOk({ commitModel: null, reviewModel: null })
    }
  }, async (panel) => {
    await panel.flush()
    click(panel.all((node) => isHost(node) && hasClass(node, 'dgp-seg-btn'))[2])
    await panel.flush()
    click(panel.one((node) => isHost(node) && attr(node, 'data-dgp-item') === 'pulls'))
    await panel.flush()

    click(panel.one((node) => isHost(node) && attr(node, 'data-dgp-pull') === 'ai-run'))
    await panel.flush()

    const error = panel.one((node) => isHost(node) && attr(node, 'data-dgp-pull') === 'ai-error')
    assert(error !== null, '应显示错误')
    const jump = panel.one((node) => isHost(node) && attr(node, 'data-dgp-pull') === 'ai-open-settings')
    assert(jump !== null, '错误旁边应有「去设置模型」')
    click(jump)
    await panel.flush()
    assert(panel.one((node) => isHost(node) && attr(node, 'data-dgp-view') === 'settings') !== null,
      '点击后应进入设置页')
  })
})

test('用例 1H：浏览器拦截新窗口时，把令牌页地址原样显示出来', async () => {
  await withPanel({
    routes: {
      'project/resolve': () => resolveOk([ROOT], PROJECT),
      status: () => sayOk(statusThree()),
      'accounts/list': () => sayOk({
        accounts: [],
        providers: [{ id: 'github', label: 'GitHub', tokenUrl: 'https://github.com/settings/tokens/new?scopes=repo' }]
      }),
      'remote/repos': () => sayOk({ repos: [], page: 1, hasMore: false })
    }
  }, async (panel) => {
    await panel.flush()
    panel.window.openReturns = null // 模拟弹窗被拦截
    click(panel.all((node) => isHost(node) && hasClass(node, 'dgp-seg-btn'))[2])
    await panel.flush()
    click(panel.one((node) => isHost(node) && attr(node, 'data-dgp-remote') === 'add-account'))
    await panel.flush()
    click(panel.one((node) => isHost(node) && attr(node, 'data-dgp-remote') === 'open-token-page'))
    await panel.flush()

    const hint = panel.one((node) => isHost(node) && attr(node, 'data-dgp-remote') === 'token-hint')
    assert(hint !== null, '被拦截时应有提示')
    const hintText = textOf(hint)
    assert(hintText.includes('拦截'), '要说明被拦截：' + hintText)
    assert(hintText.includes('https://github.com/settings/tokens/new'), '要把地址显示出来：' + hintText)
    eq(panel.window.opened.length, 1, '仍然尝试打开过')
  })
})

test('用例 1E：设置页的账号引导按平台给三步，并能一键打开令牌页面', async () => {
  const added = []
  await withPanel({
    routes: {
      'project/resolve': () => resolveOk([ROOT], PROJECT),
      status: () => sayOk(statusThree()),
      'models/list': () => sayOk({ models: [], failed: [] }),
      'settings/get': () => sayOk({ commitModel: null }),
      'accounts/list': () => sayOk({
        accounts: [],
        providers: [
          { id: 'github', label: 'GitHub', tokenUrl: 'https://github.com/settings/tokens/new?scopes=repo' },
          { id: 'gitee', label: 'Gitee', tokenUrl: 'https://gitee.com/profile/personal_access_tokens' }
        ]
      }),
      'accounts/add': (payload) => {
        added.push(payload)
        return sayOk({ account: { id: 'github:alice', provider: 'github', login: 'alice', label: 'alice' } })
      }
    }
  }, async (panel) => {
    await panel.flush()
    // 进「远端」页签 → 空态 → 去设置
    click(panel.all((node) => isHost(node) && hasClass(node, 'dgp-seg-btn'))[2])
    await panel.flush()
    click(panel.one((node) => isHost(node) && attr(node, 'data-dgp-remote') === 'open-settings'))
    await panel.flush()

    const guide = panel.one((node) => isHost(node) && attr(node, 'data-dgp-accounts') === 'guide')
    assert(guide !== null, '设置页应有获取令牌的引导')
    const steps = findOne(guide, (node) => isHost(node) && node.type === 'ol')
    assert(steps !== null, '引导里应有序步骤')
    eq(findAll(steps, (node) => isHost(node) && node.type === 'li').length, 3, '三步')
    assert(textOf(guide).includes('repo'), 'GitHub 引导应提到 repo scope')

    // 一键打开令牌页面
    click(panel.one((node) => isHost(node) && attr(node, 'data-dgp-accounts') === 'open-token-page'))
    await panel.flush()
    eq(panel.window.opened.length, 1, '应打开一次新页面')
    assert(panel.window.opened[0].url.includes('github.com/settings/tokens'), '打开的是 GitHub 令牌页')

    // 切到 Gitee：步骤跟着换
    const providerSelect = panel.one((node) => isHost(node) && attr(node, 'data-dgp-accounts') === 'provider')
    providerSelect.props.onChange({ target: { value: 'gitee' } })
    await panel.flush()
    const guideAfter = panel.one((node) => isHost(node) && attr(node, 'data-dgp-accounts') === 'guide')
    assert(textOf(guideAfter).includes('projects'), 'Gitee 引导应提到 projects scope')

    // 填令牌并添加：成功后给出「已连接」
    panel.one((node) => isHost(node) && attr(node, 'data-dgp-accounts') === 'token')
      .props.onChange({ target: { value: 'ghp_abc' } })
    await panel.flush()
    click(panel.one((node) => isHost(node) && attr(node, 'data-dgp-accounts') === 'add'))
    await panel.flush()
    eq(added.length, 1, '应调用一次 accounts/add')
    eq(added[0].provider, 'gitee', '用的是当前选择的平台')
    eq(added[0].token, 'ghp_abc')
    assert(textOf(panel.tree).includes('已连接：alice'), '添加成功应有反馈')
  })
})

test('用例 1v：多仓库时储存库列表列出全部，点另一个仓库切走变更区', async () => {
  await withPanel({
    routes: {
      'project/resolve': () => resolveOk([ROOT, ROOT_OTHER], PROJECT),
      status: (payload) => (payload.rootPath === ROOT_OTHER.path
        ? sayOk({
          ...statusThree(),
          repoRoot: ROOT_OTHER.path,
          branch: 'dev',
          files: [file({ path: 'only-in-other.js', status: 'M', unstaged: true, adds: 2, dels: 0 })],
          counts: { total: 1, staged: 0, unstaged: 1, untracked: 0, conflicted: 0 }
        })
        : sayOk(statusThree()))
    }
  }, async (panel) => {
    await panel.flush()
    const rows = panel.all((node) => isHost(node) && attr(node, 'data-dgp-repo') !== undefined)
    eq(rows.map((node) => attr(node, 'data-dgp-repo')), [ROOT.id, ROOT_OTHER.id], '储存库行')
    eq(attr(rows[0], 'data-active'), 'true', '默认在第一个仓库')

    const other = rows.find((node) => attr(node, 'data-dgp-repo') === ROOT_OTHER.id)
    click(other)
    await panel.flush()

    assert(panel.fileRow('only-in-other.js') !== null, '变更区应换成第二个仓库的改动')
    assert(panel.fileRow('app.js') === null, '第一个仓库的改动不应还留着')
    eq(attr(panel.one((node) => isHost(node) && attr(node, 'data-dgp-repo') === ROOT_OTHER.id), 'data-active'), 'true', '高亮跟着切')
    eq(attr(panel.one((node) => isHost(node) && attr(node, 'data-dgp-repo') === ROOT.id), 'data-active'), 'false', '旧仓库不再高亮')

    // 折叠储存库区：行消失，标题还在
    click(panel.one((node) => isHost(node) && attr(node, 'data-dgp-repolist-toggle') !== undefined))
    await panel.flush()
    eq(panel.all((node) => isHost(node) && attr(node, 'data-dgp-repo') !== undefined).length, 0, '折叠后不显示仓库行')
    assert(panel.text().includes('储存库') || panel.text().includes('Repositories'), '折叠后仍有标题')
  })
})

test('用例 1v2：右键隐藏主仓库，切换显示全部后用键盘取消隐藏', async () => {
  const hiddenCalls = []
  const unhiddenCalls = []
  let currentRoots = [ROOT, ROOT_OTHER]
  await withPanel({
    routes: {
      'project/resolve': () => resolveOk(currentRoots, PROJECT),
      status: () => sayOk(statusThree()),
      'roots/hide': (payload) => {
        hiddenCalls.push(payload)
        currentRoots = [{ ...ROOT, hidden: true }, ROOT_OTHER]
        return sayOk({ projectRoot: PROJECT, roots: currentRoots, warnings: [] })
      },
      'roots/unhide': (payload) => {
        unhiddenCalls.push(payload)
        currentRoots = [{ ...ROOT }, { ...ROOT_OTHER }]
        return sayOk({ projectRoot: PROJECT, roots: currentRoots, warnings: [] })
      }
    }
  }, async (panel) => {
    await panel.flush()

    // 行内不再有动作按钮
    eq(panel.all((node) => isHost(node) && attr(node, 'data-dgp-repo-hide') !== undefined).length, 0,
      '行内不应再有隐藏按钮')

    const primary = (node) => isHost(node) && attr(node, 'data-dgp-repo') === ROOT.id
    const wrap = (row) => panel.all((node) => hasClass(node, 'dgp-repo-wrap')).find((node) => node.children.includes(row))
    const primaryRow = panel.one(primary)
    const visibleFilter = () => panel.one((node) => attr(node, 'data-dgp-repolist-hidden') !== undefined)
    eq(attr(visibleFilter(), 'aria-pressed'), false, '默认仅显示未隐藏')
    wrap(primaryRow).props.onContextMenu({
      target: { closest: () => primaryRow }, clientX: 120, clientY: 80,
      preventDefault() {}, stopPropagation() {}
    })
    await panel.flush()
    eq(panel.all((node) => attr(node, 'data-menu-key') === 'repo-hide').length, 1, '主仓库右键菜单可隐藏')
    eq(panel.class('dgp-branch-create').length, 0, '右键菜单不取分支、不展示创建表单')
    click(panel.one((node) => isHost(node) && attr(node, 'data-menu-key') === 'repo-hide'))
    await panel.flush()
    eq(hiddenCalls.length, 1, '应调用一次 roots/hide')
    eq(hiddenCalls[0], { projectRoot: PROJECT, path: ROOT.path }, '隐藏载荷')
    eq(panel.all(primary).length, 0, '隐藏后主仓库不再显示')
    eq(attr(panel.one((node) => attr(node, 'data-dgp-repo') === ROOT_OTHER.id), 'data-active'), 'true', '自动选中下一个可用仓库')

    const toggle = panel.one((node) => isHost(node) && attr(node, 'data-dgp-repolist-hidden') !== undefined)
    assert(toggle !== null, '有隐藏仓库时应出现「显示已隐藏」开关')
    click(toggle)
    await panel.flush()

    eq(attr(visibleFilter(), 'aria-pressed'), true, '当前显示全部')
    const hiddenRow = panel.one(primary)
    assert(hiddenRow !== null, '展开后能再次看到该行')
    eq(attr(hiddenRow, 'data-hidden'), 'true', '已隐藏的行带标记')

    keydown(wrap(hiddenRow), 'F10', { shiftKey: true, target: {
      getBoundingClientRect: () => ({ left: 10, top: 20, bottom: 40 })
    } })
    await panel.flush()
    eq(panel.all((node) => isHost(node) && attr(node, 'data-menu-key') === 'repo-unhide').length, 1,
      '已隐藏仓库的菜单里应有「取消隐藏」')
    click(panel.one((node) => isHost(node) && attr(node, 'data-menu-key') === 'repo-unhide'))
    await panel.flush()
    eq(unhiddenCalls.length, 1, '应调用一次 roots/unhide')
    eq(unhiddenCalls[0], { projectRoot: PROJECT, path: ROOT.path }, '取消隐藏载荷')
    eq(attr(visibleFilter(), 'aria-pressed'), true, '没有隐藏仓库也保留显示模式')
    eq(attr(panel.one(primary), 'data-hidden'), undefined, '取消隐藏后清除行标记')
    click(visibleFilter())
    await panel.flush()
    eq(attr(visibleFilter(), 'aria-pressed'), false, '可以再次切回仅显示未隐藏')
  })
})

test('用例 1v4：所有仓库都被隐藏时给空态，不再在渲染期解引用 null', async () => {
  // 全隐藏 = 没有可操作的仓库（activeRoot 为 null）。渲染层曾经直接读 `activeRoot.isGit`，
  // 抛出的异常逃到宿主后被换成一块空 div，并且会把这次注册退役 ——
  // 用户看到的正是「变更页签全黑、什么都没有，重开也还是黑」。
  const allHidden = [{ ...ROOT, hidden: true }]
  await withPanel({
    routes: {
      'project/resolve': () => resolveOk(allHidden, PROJECT)
    }
  }, async (panel) => {
    await panel.flush()

    eq(panel.class('dgp-root').length, 1, '面板应正常渲染（不是空树、不是错误边界）')
    eq(panel.all((node) => isHost(node) && attr(node, 'data-dgp-crash') !== undefined).length, 0,
      '不应进入渲染错误态')
    assert(panel.text().includes('储存库'), '储存库标题还在：取消隐藏的入口不能在崩掉的那条路上')
    eq(panel.all((node) => isHost(node) && attr(node, 'data-dgp-repo') !== undefined).length, 0,
      '已隐藏的仓库默认不列出来')
    assert(panel.one((node) => isHost(node) && attr(node, 'data-dgp-repolist-hidden') !== undefined) !== null,
      '「显示已隐藏」开关必须在，否则用户没有回到有仓库状态的路')
    eq(panel.all((node) => isHost(node) && attr(node, 'data-dgp-commit') === 'input').length, 0,
      '没有可操作的仓库时提交框不该出现')
  })
})

test('用例 1w：变更列表的列表 / 树形两种显示方式，设置页与 ⋯ 菜单共用同一个偏好', async () => {
  const nested = {
    repoRoot: PROJECT,
    branch: 'main',
    head: 'abc1234',
    detached: false,
    upstream: 'origin/main',
    ahead: 0,
    behind: 0,
    sync: { state: 'synced', ahead: 0, behind: 0 },
    files: [
      file({ path: 'src/app.js', status: 'M', unstaged: true, adds: 1, dels: 0 }),
      file({ path: 'src/util.ts', status: 'M', unstaged: true, adds: 1, dels: 0 })
    ],
    counts: { total: 2, staged: 0, unstaged: 2, untracked: 0, conflicted: 0 },
    truncated: false
  }
  await withPanel({
    routes: {
      'project/resolve': () => resolveOk([ROOT], PROJECT),
      status: () => sayOk(nested),
      'models/list': () => sayOk({ models: [], failed: [] }),
      'settings/get': () => sayOk({ commitModel: null })
    }
  }, async (panel) => {
    await panel.flush()

    // 默认列表模式：两个文件各自一行（没有目录行）
    eq(panel.all((node) => isHost(node) && attr(node, 'data-dgp-row') === 'file').length, 2, '列表模式两个文件行')
    eq(panel.all((node) => isHost(node) && attr(node, 'data-dgp-row') === 'dir').length, 0, '列表模式没有目录行')
    const row = panel.fileRow('src/app.js')
    assert(row !== null, '列表模式要能按路径找到行')
    assert(textOf(row).includes('app.js'), '文件名是主体：' + textOf(row))
    assert(textOf(row).includes('src'), '路径在行内弱化显示：' + textOf(row))

    // 设置页切成树形
    click(panel.one((node) => isHost(node) && attr(node, 'data-action') === 'open-settings'))
    await panel.flush()
    const select = panel.one((node) => isHost(node) && attr(node, 'data-dgp-settings') === 'changes-view')
    assert(select !== null, '设置页应有显示方式选项')
    eq(attr(select, 'value'), 'list', '默认是列表')
    select.props.onChange({ target: { value: 'tree' } })
    await panel.flush()
    click(panel.one((node) => isHost(node) && attr(node, 'data-dgp-settings') === 'back'))
    await panel.flush()

    // 树形：出现目录行，文件行收在折叠的目录里
    eq(panel.all((node) => isHost(node) && attr(node, 'data-dgp-row') === 'dir').length, 1, '树形模式应有 src 目录行')
    eq(panel.fileRow('src/app.js'), null, '目录折叠时看不到文件行')

    // ⋯ 菜单切回列表（同一个偏好）
    const more = panel.one((node) => isHost(node) && node.type === 'button' && attr(node, 'title') === panel.t('toolbar.more'))
    click(more)
    await panel.flush()
    const toggle = panel.one((node) => isHost(node) && node.type === 'button' && textOf(node).includes('以列表显示'))
    assert(toggle !== null, '树形模式下菜单项应提示「以列表显示」')
    click(toggle)
    await panel.flush()
    eq(panel.all((node) => isHost(node) && attr(node, 'data-dgp-row') === 'file').length, 2, '切回列表后又是两个文件行')
  })
})

test('用例 1x：两种分组下未跟踪文件都显示为整篇新增', async () => {
  const addedText = 'first line of the new file'
  const addedDiff = { kind: 'text', newFile: true, stats: { adds: 1, dels: 0 }, hunks: [{
    header: '@@ -0,0 +1 @@', oldStart: 0, oldLines: 0, newStart: 1, newLines: 1,
    lines: [{ kind: 'add', newLine: 1, text: addedText }]
  }] }
  const assertNewFileDiff = async (panel) => {
    click(panel.fileRow('app.js'))
    await panel.flush()
    const mark = panel.router.mark()
    click(panel.fileRow('notes.txt'))
    await panel.flush()
    eq(panel.router.all('diff', mark).at(-1)?.payload.untracked, true, '未跟踪应按文件状态而非分组发请求')
    const added = panel.one((node) => isHost(node) && hasClass(node, 'dgp-diff-text') && textOf(node) === addedText)
    assert(added !== null, '右侧应显示新增文件内容')
    assert(panel.text().includes('新增文件'), '右侧应标记为新增')
  }
  await withPanel({
    routes: {
      'project/resolve': () => resolveOk([ROOT], PROJECT),
      status: () => sayOk(statusThree()),
      'models/list': () => sayOk({ models: [], failed: [] }),
      'settings/get': () => sayOk({ commitModel: null }),
      diff: (payload) => sayOk(payload.untracked ? addedDiff : { kind: 'empty', hunks: [], stats: { adds: 0, dels: 0 } })
    }
  }, async (panel) => {
    await panel.flush()
    const groupKeys = () => panel.all((node) => isHost(node) && attr(node, 'data-dgp-group') !== undefined)
      .map((node) => attr(node, 'data-dgp-group'))

    // 默认合并：notes.txt（未跟踪）在「未暂存」里，没有单独的未跟踪组
    eq(groupKeys(), ['staged', 'unstaged'], '默认合并成两组')
    const unstaged = panel.one((node) => isHost(node) && attr(node, 'data-dgp-group') === 'unstaged')
    assert(findAll(unstaged, (node) => isHost(node) && attr(node, 'data-dgp-path') === 'notes.txt').length > 0,
      '未跟踪文件应出现在未暂存组里')
    await assertNewFileDiff(panel)
    // 合并模式下这一组的批量按钮是「全部暂存」
    const stageAllButton = panel.one((node) => isHost(node) && attr(node, 'data-dgp-group-action') === 'stage-all')
    assert(stageAllButton !== null, '合并模式的未暂存组应是「全部暂存」')

    // 设置里改成单列
    click(panel.one((node) => isHost(node) && attr(node, 'data-action') === 'open-settings'))
    await panel.flush()
    const select = panel.one((node) => isHost(node) && attr(node, 'data-dgp-settings') === 'untracked-mode')
    assert(select !== null, '设置页应有未跟踪文件的分组选项')
    eq(attr(select, 'value'), 'merge', '默认合并')
    select.props.onChange({ target: { value: 'separate' } })
    await panel.flush()
    click(panel.one((node) => isHost(node) && attr(node, 'data-dgp-settings') === 'back'))
    await panel.flush()

    eq(groupKeys(), ['staged', 'unstaged', 'untracked'], '单列后三组')
    eq(panel.all((node) => isHost(node) && attr(node, 'data-dgp-group-action') === 'stage-untracked').length, 1,
      '未跟踪组的批量按钮应只暂存新文件')
    eq(panel.all((node) => isHost(node) && attr(node, 'data-dgp-group-action') === 'stage-unstaged').length, 1,
      '未暂存组的批量按钮应只暂存已跟踪改动')
    await assertNewFileDiff(panel)
  })
})

test('用例 1y：生成提交说明时显示进度，失败时把真实原因显示出来', async () => {
  let pending = null
  let reply = 'pending'
  await withPanel({
    routes: {
      'project/resolve': () => resolveOk([ROOT], PROJECT),
      status: () => sayOk(statusThree()),
      'models/list': () => sayOk({ models: [], failed: [] }),
      'settings/get': () => sayOk({ commitModel: null }),
      'commit/message': () => {
        if (reply === 'ok') return sayOk({ message: 'feat: 生成好了', model: 'p1/m1', source: 'staged' })
        if (reply === 'error') return sayFail('model-failed', '额度不足，请稍后再试')
        // 挂住不返回：由测试决定它最后成功还是失败
        return new Promise((resolve) => { pending = resolve })
      }
    }
  }, async (panel) => {
    await panel.flush()
    const generate = () => panel.one((node) => isHost(node) && attr(node, 'data-dgp-commit') === 'generate')
    const statusEl = () => panel.one((node) => isHost(node) && attr(node, 'data-dgp-commit') === 'status')

    eq(attr(statusEl(), 'data-kind'), 'hint', '空闲时是提示行')

    click(generate())
    await panel.flush()
    const running = statusEl()
    eq(attr(running, 'data-kind'), 'progress', '生成中状态行切到进度')
    assert(textOf(running).includes('正在生成'), '进度行应带说明文字：' + textOf(running))
    eq(findAll(generate(), (node) => isHost(node) && hasClass(node, 'dgp-spinner')).length, 1,
      '生成按钮里应换成转圈')
    eq(panel.one((node) => isHost(node) && attr(node, 'data-dgp-commit') === 'submit'), null,
      '说明为空时生成中没有提交按钮')

    // 让它以失败结束：必须显示服务端给的真实原因，而不是字面的 {message}
    assert(pending !== null, '请求没有挂住')
    pending(sayFail('model-failed', '额度不足，请稍后再试'))
    await panel.flush()
    const failed = statusEl()
    eq(attr(failed, 'data-kind'), 'note', '失败后同一条状态行显示结果')
    eq(attr(failed, 'data-tone'), 'error', '错误色调')
    const noteText = textOf(failed)
    assert(noteText.includes('额度不足'), '错误提示要带上真实原因，实际：' + noteText)
    assert(!noteText.includes('{message}'), '占位符不能被原样显示：' + noteText)

    // 成功：说明填进输入框
    reply = 'ok'
    click(generate())
    await panel.flush()
    eq(attr(panel.one((node) => isHost(node) && attr(node, 'data-dgp-commit') === 'input'), 'value'),
      'feat: 生成好了', '生成结果应填进输入框')
  })
})

test('用例 1y2：模型失败的错误提示换行显示，并给「去设置换模型」的直达按钮', async () => {
  await withPanel({
    routes: {
      'project/resolve': () => resolveOk([ROOT], PROJECT),
      status: () => sayOk(statusThree()),
      'models/list': () => sayOk({ models: [], failed: [] }),
      'settings/get': () => sayOk({ commitModel: null }),
      'commit/message': () => sayFail('model-failed',
        '模型调用失败：模型账号余额不足（deepseek-account/deepseek-flash），这次调用被拒绝了。'
        + '请到该平台充值，或在设置里换一个可用模型。原始错误：Insufficient Balance (request_id: abc123)')
    }
  }, async (panel) => {
    await panel.flush()
    click(panel.one((node) => isHost(node) && attr(node, 'data-dgp-commit') === 'generate'))
    await panel.flush()

    const statusEl = panel.one((node) => isHost(node) && attr(node, 'data-dgp-commit') === 'status')
    assert(statusEl !== null, '应显示失败提示')
    eq(attr(statusEl, 'data-tone'), 'error', '错误色调')
    eq(attr(statusEl, 'data-wrap'), 'true', '错误提示要换行显示，而不是单行省略')

    const text = textOf(statusEl)
    assert(text.includes('余额不足'), '提示要说清原因：' + text)
    assert(text.includes('充值'), '提示要给出下一步：' + text)
    assert(text.includes('Insufficient Balance'), '原始错误要留着：' + text)
    // 单行省略 class 只给非错误状态用
    const textNode = panel.one((node) => isHost(node) && hasClass(node, 'dgp-commit-status-text'))
    assert(!hasClass(textNode, 'dgp-oneline'), '错误提示不能被单行省略吃掉')

    const shortcut = panel.one((node) => isHost(node) && attr(node, 'data-dgp-commit') === 'open-settings')
    assert(shortcut !== null, '「换模型就能解决」时要有直达设置页的按钮')
    click(shortcut)
    await panel.flush()
    assert(panel.one((node) => isHost(node) && attr(node, 'data-dgp-view') === 'settings') !== null,
      '点按钮应进入设置页')
  })
})

for (const tracked of [false, true]) {
  test('右键忽略文件：' + (tracked ? '已跟踪需确认保留本地停止跟踪' : '未跟踪直接写精确规则'), async () => {
    const writes = []
    await withPanel({ routes: {
      'project/resolve': () => resolveOk([ROOT], PROJECT),
      status: () => sayOk(statusThree()),
      'ignore/probe': () => sayOk({ path: 'app.js', tracked }),
      'ignore/add': (payload) => { writes.push(payload); return sayOk({ path: payload.path, tracked, stoppedTracking: payload.stopTracking }) }
    } }, async (panel) => {
      await panel.flush()
      const row = panel.fileRow('app.js')
      row.props.onContextMenu({ preventDefault() {}, stopPropagation() {}, currentTarget: row, clientX: 120, clientY: 80 })
      await panel.flush()
      click(panel.one((node) => isHost(node) && attr(node, 'data-menu-key') === 'ignore'))
      await panel.flush()
      if (tracked) {
        eq(writes.length, 0, '已跟踪文件不能在确认前修改索引')
        assert(panel.text().includes('历史提交'), '确认应说明不清理历史')
        click(panel.one((node) => isHost(node) && attr(node, 'data-dgp-ignore-run') === 'stop-tracking'))
        await panel.flush()
      }
      eq(writes.length, 1, '只执行一次忽略')
      eq(writes[0], { rootPath: PROJECT, path: 'app.js', stopTracking: tracked }, '忽略操作范围必须是当前单个文件')
    })
  })
}

test('用例 2a：点未暂存文件 → diff 载荷', async () => {
  const status = statusWithBoth()
  await withPanel({
    routes: {
      'project/resolve': () => resolveOk([ROOT], PROJECT),
      status: () => sayOk(status),
      diff: () => sayOk(diffText())
    }
  }, async (panel) => {
    await panel.flush()

    const frame = panel.changesFrame()
    assert(frame !== null, '没有渲染出变更行')
    const row = panel.fileRow('app.js', frame)
    assert(row !== null, '缺少 app.js 行')

    const mark = panel.router.mark()
    click(row)
    await panel.flush()

    const expected = {
      rootPath: PROJECT,
      path: 'app.js',
      staged: false,
      untracked: false,
      contextLines: 3,
      ignoreWhitespace: false
    }
    const calls = panel.router.all('diff', mark)
    assert(calls.length >= 1, '点选后没有发 diff')
    for (const call of calls) eq(call.payload, expected, 'diff 载荷')
    // 注意：这里不再断言「选中行变绿」——缺陷 #1 让 status 在两次响应之间恒为 null，
    // 点选发生在骨架屏帧上，选中态与行永远不会同时出现（见 xfail 用例 4b）。
  })
})

test('图片变更：只请求当前侧，暂存重命名才携带旧路径', async () => {
  const status = statusWithBoth()
  Object.assign(status.files[1], { path: 'new.PNG', oldPath: 'old.png', index: 'R', worktree: 'M', binary: true })
  await withPanel({ routes: {
    'project/resolve': () => resolveOk([ROOT], PROJECT),
    status: () => sayOk(status),
    'preview/read': () => sayOk({ before: { kind: 'oversized', size: 5242880 }, after: null })
  } }, async (panel) => {
    await panel.flush()
    const mark = panel.router.mark()
    for (const [scope, expected] of [
      ['staged', { rootPath: PROJECT, path: 'new.PNG', scope: 'staged', oldPath: 'old.png' }],
      ['unstaged', { rootPath: PROJECT, path: 'new.PNG', scope: 'unstaged' }]
    ]) {
      const group = byAttr(panel.tree, 'data-dgp-group', scope)[0]
      click(findOne(group, (node) => isHost(node) && attr(node, 'data-dgp-path') === 'new.PNG' && attr(node, 'data-dgp-row') === 'file'))
      await panel.flush()
      eq(panel.router.all('preview/read', mark).at(-1)?.payload, expected, '图片请求的版本与路径')
    }
    eq(panel.router.count('diff', mark), 0, '图片不请求文本 diff')
    assert(panel.text().includes('超过预览限制'), '显示超限状态')
  })
})

test('用例 2b：MM 文件从「已暂存」组点选 → staged:true', async () => {
  const status = statusWithBoth()
  await withPanel({
    routes: {
      'project/resolve': () => resolveOk([ROOT], PROJECT),
      status: () => sayOk(status),
      diff: () => sayOk(diffText())
    }
  }, async (panel) => {
    await panel.flush()

    const frame = panel.changesFrame()
    assert(frame !== null, '没有渲染出变更行')
    // 同一个路径在两个组里各有一行：取 staged 组里那一行 = 「已暂存」视角
    const group = byAttr(frame, 'data-dgp-group', 'staged')[0]
    assert(group !== undefined, '缺少已暂存组')
    const row = findOne(group, (node) => (
      isHost(node) && node.props['data-dgp-path'] === 'both.js' && node.props['data-dgp-row'] === 'file'
    ))
    assert(row !== null, '已暂存组里没有 both.js 行')

    const mark = panel.router.mark()
    const frameMark = panel.frameSeq
    click(row)
    await panel.flush()

    const calls = panel.router.all('diff', mark)
    assert(calls.length >= 1, '点选后没有发 diff')
    for (const call of calls) {
      eq(call.payload, {
        rootPath: PROJECT,
        path: 'both.js',
        staged: true,
        untracked: false,
        contextLines: 3,
        ignoreWhitespace: false
      }, 'MM 文件从已暂存组点选的 diff 载荷')
    }

    // 两侧都有改动 → 面板给出「未暂存 / 已暂存」切换
    const sidesFrame = panel.findFrame((tree) => {
      const labels = findAll(tree, (node) => isHost(node) && hasClass(node, 'dgp-seg-btn')).map(textOf)
      return labels.includes('已暂存') && labels.includes('未暂存')
    }, frameMark)
    assert(sidesFrame !== null, '两侧都有改动时应出现「未暂存/已暂存」切换')
  })
})

/* ================================================================== */
/* 用例 3：文件模式                                                    */
/* ================================================================== */

test('代码坞没有工作区：保留三个页签，变更与文件提示选择且不解析会话', async () => {
  await withPanel({ dock: true, routes: {
    'accounts/list': () => sayOk({ accounts: [{ id: 'github:alice', provider: 'github', login: 'alice' }], providers: [] }),
    'remote/repos': () => sayOk({ repos: [], hasMore: false })
  } }, async (panel) => {
    await panel.flush()
    assert(panel.text().includes('选择一个工作区'), '未选择时应给出选择提示')
    eq(panel.router.count('project/resolve'), 0, '无工作区不应尝试解析空会话')
    eq(panel.class('dgp-seg-btn').length, 3, '三个tab始终保留')
    const { initialDockWorkspaceId } = panel.loadModule('./dock-workspace.js')
    const items = [{ workspaceId: 'a', sessionIds: ['s'] }, { workspaceId: 'b', sessionIds: [] }]
    eq(initialDockWorkspaceId(items, 's', 'b'), 'a', '当前工作区优先于记忆')
    eq(initialDockWorkspaceId(items, null, 'b'), 'b', '无当前工作区时恢复上次选择')
    eq(initialDockWorkspaceId(items, null, 'deleted'), null, '已删除的工作区不能恢复')
    eq(initialDockWorkspaceId(items, null, null), null, '首次不自动选第一项')
    click(panel.class('dgp-seg-btn')[1])
    await panel.flush()
    assert(panel.text().includes('选择一个工作区'), '文件tab同样需要工作区')
    click(panel.class('dgp-seg-btn')[2])
    await panel.flush()
    assert(!panel.text().includes('选择一个工作区'), '远端tab不被本地工作区空态阻挡')
    eq(panel.router.all('remote/repos').at(-1)?.payload.accountId, 'github:alice', '无工作区也应选中账号并加载远端仓库')
  })
})

test('代码坞恢复时会话晚于工作区到达，仍采用当前工作区', async () => {
  const sessions = { byId: {} }
  const workspaces = { items: [{ workspaceId: 'a', title: 'A', path: 'C:/work/a', sessionIds: ['s1'] }], phase: 'ready', state: 'idle', error: null }
  await withPanel({ dock: true, sessions, workspaces, routes: {
    'project/resolve': (payload) => sayOk({ projectRoot: payload.cwd, roots: [], warnings: [] })
  } }, async (panel) => {
    await panel.flush()
    eq(panel.router.count('project/resolve'), 0, '会话未恢复且没有记忆时不自动选第一项')
    sessions.byId.s1 = { id: 's1', retainedBy: { mainView: 1 } }
    click(panel.class('dgp-seg-btn')[1])
    await panel.flush()
    eq(panel.router.all('project/resolve').at(-1)?.payload, { cwd: 'C:/work/a' }, '晚到的初始会话应决定默认工作区')
  })
})

test('代码坞优先当前工作区，手动切换按路径重新解析', async () => {
  const items = [
    { workspaceId: 'a', title: 'A', path: 'C:/work/a', sessionIds: ['s1'] },
    { workspaceId: 'b', title: 'B', path: 'C:/work/b', sessionIds: [] }
  ]
  await withPanel({
    dock: true,
    sessions: { byId: { s1: { id: 's1', retainedBy: { mainView: 1 } } } },
    workspaces: { items, phase: 'ready', state: 'idle', error: null },
    routes: {
      'project/resolve': (payload) => sayOk({ projectRoot: payload.cwd, roots: [], warnings: [] })
    }
  }, async (panel) => {
    await panel.flush()
    eq(panel.router.all('project/resolve').at(-1).payload, { cwd: 'C:/work/a' }, '当前工作区应优先')
    const select = panel.one((node) => isHost(node) && node.type === 'select' && hasClass(node, 'dgp-dock-select'))
    select.props.onChange({ currentTarget: { value: 'b' } })
    await panel.flush()
    eq(panel.router.all('project/resolve').at(-1).payload, { cwd: 'C:/work/b' }, '手选工作区应按其路径加载')
  })
})

test('文件树刷新到空目录：卸载选中行后不访问空 ref', async () => {
  let loads = 0
  await withPanel({
    routes: {
      'project/resolve': () => resolveOk([ROOT], PROJECT),
      status: () => sayOk(statusThree()),
      'tree/list': () => sayOk({
        entries: ++loads === 1 ? [{ name: 'app.js', type: 'file' }] : [],
        truncated: false
      }),
      'file/read': () => sayOk(fileText())
    }
  }, async (panel) => {
    await panel.flush()
    click(findOne(panel.tree, (node) => isHost(node) && hasClass(node, 'dgp-seg-btn') && textOf(node) === '文件'))
    await panel.flush()
    click(panel.fileRow('app.js'))
    await panel.flush()
    await refreshViaMenu(panel)
    eq(byAttr(panel.tree, 'data-dgp-row', 'file').length, 0, '空目录不应保留文件行')
    eq(byAttr(panel.tree, 'data-cursor', 'true').length, 0, '提示行不应占用键盘游标')
  })
})

test('文件树方向键跳过空目录提示和截断提示', async () => {
  await withPanel({
    routes: {
      'project/resolve': () => resolveOk([ROOT], PROJECT),
      status: () => sayOk(statusThree()),
      'tree/list': (payload) => sayOk({
        entries: payload.path === '' ? [{ name: 'src', type: 'dir' }, { name: 'app.js', type: 'file' }] : [],
        truncated: payload.path === ''
      })
    }
  }, async (panel) => {
    await panel.flush()
    click(findOne(panel.tree, (node) => isHost(node) && hasClass(node, 'dgp-seg-btn') && textOf(node) === '文件'))
    await panel.flush()
    click(byAttr(panel.tree, 'data-dgp-row', 'dir')[0])
    await panel.flush()
    const list = () => byAttr(panel.tree, 'data-dgp-list', 'files')[0]
    keydown(list(), 'ArrowDown')
    await panel.flush()
    eq(attr(byAttr(panel.tree, 'data-cursor', 'true')[0], 'data-dgp-path'), 'app.js', '方向键应跳过空目录提示')
    keydown(list(), 'ArrowDown')
    await panel.flush()
    eq(attr(byAttr(panel.tree, 'data-cursor', 'true')[0], 'data-dgp-path'), 'app.js', '末行之后的截断提示不能获得游标')
  })
})

test('文件模式中的 PDF 走预览接口，不走文本编辑器', async () => {
  await withPanel({ routes: {
    'project/resolve': () => resolveOk([ROOT], PROJECT),
    status: () => sayOk(statusThree()),
    'tree/list': () => sayOk({ entries: [{ name: 'report.PDF', type: 'file' }], truncated: false }),
    'preview/read': () => sayOk({ before: null, after: { kind: 'oversized', size: 5242880 } })
  } }, async (panel) => {
    await panel.flush()
    click(findOne(panel.tree, (node) => isHost(node) && hasClass(node, 'dgp-seg-btn') && textOf(node) === '文件'))
    await panel.flush()
    click(panel.fileRow('report.PDF'))
    await panel.flush()
    eq(panel.router.all('preview/read').at(-1)?.payload, { rootPath: PROJECT, path: 'report.PDF', scope: 'working' }, '文件模式读取工作区版本')
    eq(panel.router.count('file/read'), 0, 'PDF 不进入文本编辑流程')
    assert(panel.text().includes('工作区版本'), '显示预览版本标签')
  })
})

for (const 类型 of ['file', 'dir']) {
  for (const 触发 of ['pointer', 'F10', 'ContextMenu']) {
    test('文件右键资源管理器：' + 类型 + '/' + 触发, async () => {
      await withPanel({ routes: {
        'project/resolve': () => resolveOk([ROOT], PROJECT),
        status: () => sayOk(statusThree()),
        'tree/list': () => sayOk({ entries: [{ name: 'target', type: 类型 }], truncated: false }),
        'file/reveal': () => sayOk({ opened: true })
      } }, async (panel) => {
        await panel.flush()
        click(panel.one((node) => isHost(node) && hasClass(node, 'dgp-seg-btn') && textOf(node) === '文件'))
        await panel.flush()
        const 行 = panel.one((node) => isHost(node) && attr(node, 'data-dgp-path') === 'target')
        let 恢复次数 = 0
        行.focus = () => { 恢复次数 += 1 }
        const 事件 = { preventDefault() {}, stopPropagation() {}, currentTarget: 行, target: 行, clientX: 120, clientY: 80, key: 触发, shiftKey: 触发 === 'F10' }
        if (触发 === 'pointer') 行.props.onContextMenu(事件)
        else 行.props.onKeyDown(事件)
        await panel.flush()
        assert(panel.one((node) => isHost(node) && attr(node, 'data-menu-key') === 'reveal'), '菜单应出现')
        eq(panel.router.count('file/read'), 0, '右键和菜单键不能打开预览')
        eq(panel.router.count('preview/read'), 0, '右键和菜单键不能打开媒体预览')
        eq(panel.router.count('tree/list'), 1, '目录菜单不能展开目录')
        panel.window.dispatchEvent({ type: 'keydown', key: 'Escape', preventDefault() {}, stopPropagation() {} })
        await panel.flush()
        assert(!panel.one((node) => isHost(node) && attr(node, 'data-menu-key') === 'reveal'), 'Escape关闭菜单')
        eq(恢复次数, 1, 'Escape恢复到对应行')
        const 当前行 = panel.one((node) => isHost(node) && attr(node, 'data-dgp-path') === 'target')
        当前行.props.onContextMenu(事件)
        await panel.flush()
        click(panel.one((node) => isHost(node) && attr(node, 'data-menu-key') === 'reveal'))
        await panel.flush()
        eq(panel.router.all('file/reveal').map((call) => call.payload), [{ rootPath: PROJECT, path: 'target' }], '菜单只打开当前根选中路径')
        assert(!panel.one((node) => isHost(node) && attr(node, 'data-menu-key') === 'reveal'), '动作关闭菜单')
      })
    })
  }
}

for (const 根路径 of ['C:/work/project', 'C:\\工作目录\\项目\\', '/home/project/', '/']) {
  for (const 类型 of ['dir', 'file']) {
    for (const 失败 of [false, true]) {
      test(`文件复制路径：${根路径}/${类型}/${失败 ? '拒绝' : '成功'}`, async () => {
        const 原导航器 = Object.getOwnPropertyDescriptor(globalThis, 'navigator')
        const 已写入 = []
        Object.defineProperty(globalThis, 'navigator', { configurable: true, value: {
          clipboard: { writeText: async (路径) => {
            if (失败) throw new Error('NotAllowedError')
            已写入.push(路径)
          } }
        } })
        try {
          const 根 = { ...ROOT, path: 根路径 }
          await withPanel({ routes: {
            'project/resolve': () => resolveOk([根], 根路径),
            status: () => sayOk(statusThree()),
            'tree/list': () => sayOk({ entries: [{ name: '中文 目录', type: 类型 }], truncated: false })
          } }, async (panel) => {
            await panel.flush()
            click(panel.one((node) => isHost(node) && hasClass(node, 'dgp-seg-btn') && textOf(node) === '文件'))
            await panel.flush()
            const 行 = panel.one((node) => isHost(node) && attr(node, 'data-dgp-path') === '中文 目录')
            行.props.onKeyDown({ key: 'ContextMenu', preventDefault() {}, stopPropagation() {} })
            await panel.flush()
            assert(panel.one((node) => isHost(node) && attr(node, 'data-menu-key') === 'reveal'), '保留资源管理器菜单')
            click(panel.one((node) => isHost(node) && attr(node, 'data-menu-key') === 'copy-path'))
            await panel.flush()
            const 分隔符 = 根路径.includes('\\') ? '\\' : '/'
            const 预期 = 根路径.replace(/[\\/]+$/, '') + 分隔符 + '中文 目录'
            eq(已写入, 失败 ? [] : [预期], '复制当前根下的绝对路径')
            assert(panel.text().includes(失败 ? '复制路径失败' : '已复制路径'), '复制结果可见')
            assert(panel.one((node) => isHost(node) && attr(node, 'role') === 'status'), '结果可被辅助技术读取')
            assert(!panel.one((node) => isHost(node) && attr(node, 'data-menu-key') === 'copy-path'), '操作关闭菜单')
            eq(panel.router.count('file/reveal'), 0, '复制不能打开资源管理器')
            eq(panel.router.count('file/read'), 0, '复制不能打开文件')
          })
        } finally {
          if (原导航器) Object.defineProperty(globalThis, 'navigator', 原导航器)
          else delete globalThis.navigator
        }
      })
    }
  }
}

test('文件资源管理器失败可见', async () => {
  await withPanel({ routes: {
    'project/resolve': () => resolveOk([ROOT], PROJECT), status: () => sayOk(statusThree()),
    'tree/list': () => sayOk({ entries: [{ name: 'app.js', type: 'file' }], truncated: false }),
    'file/reveal': () => ({ ok: false, error: { code: 'desktop-unavailable', message: '当前主机无法打开资源管理器', details: {} } })
  } }, async (panel) => {
    await panel.flush()
    click(panel.one((node) => isHost(node) && hasClass(node, 'dgp-seg-btn') && textOf(node) === '文件'))
    await panel.flush()
    const 行 = panel.fileRow('app.js')
    行.props.onContextMenu({ preventDefault() {}, stopPropagation() {}, clientX: 120, clientY: 80 })
    await panel.flush()
    click(panel.one((node) => isHost(node) && attr(node, 'data-menu-key') === 'reveal'))
    await panel.flush()
    assert(panel.text().includes('当前主机无法打开资源管理器'), '显示实际错误')
    assert(panel.one((node) => isHost(node) && attr(node, 'role') === 'alert'), '错误应可被辅助技术发现')
  })
})

test('用例 3：文件模式 → tree/list → file/read', async () => {
  const status = statusThree()
  await withPanel({
    routes: {
      'project/resolve': () => resolveOk([ROOT], PROJECT),
      status: () => sayOk(status),
      'tree/list': () => sayOk({
        entries: [
          { name: 'app.js', type: 'file' },
          { name: 'src', type: 'dir' }
        ],
        truncated: false
      }),
      'file/read': () => sayOk(fileText())
    }
  }, async (panel) => {
    await panel.flush()

    const filesTab = findOne(panel.tree, (node) => (
      isHost(node) && hasClass(node, 'dgp-seg-btn') && textOf(node) === '文件'
    ))
    assert(filesTab !== null, '找不到「文件」段按钮')

    const mark = panel.router.mark()
    click(filesTab)
    await panel.flush()

    eq(attr(panel.class('dgp-root')[0], 'data-mode'), 'files', 'root data-mode 应切到 files')

    // tree/list：根目录列举，path 是空串
    const treeCalls = panel.router.all('tree/list', mark)
    assert(treeCalls.length >= 1, '切到文件模式后没有发 tree/list')
    for (const call of treeCalls) eq(call.payload, { rootPath: PROJECT, path: '' }, 'tree/list 载荷')

    // 目录优先 + 文件行（FileTree 的缓存活在 ref 里，不受缺陷 #1 清 state 影响）
    const fileRows = byAttr(panel.tree, 'data-dgp-row', 'file')
    eq(fileRows.map((node) => attr(node, 'data-dgp-path')), ['app.js'], '文件行')
    eq(byAttr(panel.tree, 'data-dgp-row', 'dir').map((node) => attr(node, 'data-dgp-path')), ['src'], '目录行')

    // 点文件 → file/read
    const readRow = panel.fileRow('app.js')
    assert(readRow !== null, '文件模式里找不到 app.js 行')
    const readMark = panel.router.mark()
    click(readRow)
    await panel.flush()

    const readCalls = panel.router.all('file/read', readMark)
    assert(readCalls.length >= 1, '点文件后没有发 file/read')
    for (const call of readCalls) eq(call.payload, { rootPath: PROJECT, path: 'app.js' }, 'file/read 载荷')
  })
})

/* ================================================================== */
/* 用例 4：刷新重新拉 status（+ 保留选中见 xfail 4b）                   */
/* ================================================================== */

test('用例 4：刷新按钮重新拉 status', async () => {
  const status = statusWithBoth()
  await withPanel({
    routes: {
      'project/resolve': () => resolveOk([ROOT], PROJECT),
      status: () => sayOk(status),
      diff: () => sayOk(diffText())
    }
  }, async (panel) => {
    await panel.flush()

    const frame = panel.changesFrame()
    const row = panel.fileRow('app.js', frame)
    assert(row !== null, '缺少 app.js 行')
    click(row)
    await panel.flush()

    // 冻结后台请求：确保后数到的 status 调用确实来自刷新按钮
    panel.router.hold()
    await panel.flush()

    // 手动刷新走「⋯」菜单（工具条按钮已移除）

    const mark = panel.router.mark()
    await refreshViaMenu(panel)

    const calls = panel.router.all('status', mark)
    assert(calls.length >= 1, '点刷新没有重新请求 status')
    for (const call of calls) eq(call.payload, { rootPath: PROJECT }, '刷新时 status 载荷')

    // 放行响应：面板应能重新拿到 status（随后再被缺陷清空，见诊断 1）
    const frameMark = panel.frameSeq
    panel.router.release()
    await panel.flush()
    assert(panel.changesFrame(frameMark) !== null, '刷新后应重新渲染出变更行')
  })
})

test('用例 4b：刷新后应保留选中', async () => {
  const status = statusWithBoth()
  await withPanel({
    routes: {
      'project/resolve': () => resolveOk([ROOT], PROJECT),
      status: () => sayOk(status),
      diff: () => sayOk(diffText())
    }
  }, async (panel) => {
    await panel.flush()

    const frame = panel.changesFrame()
    const row = panel.fileRow('app.js', frame)
    assert(row !== null, '缺少 app.js 行')
    click(row)
    await panel.flush()

    panel.router.hold()
    await panel.flush()

    // 手动刷新走「⋯」菜单（工具条按钮已移除）

    const frameMark = panel.frameSeq
    panel.router.release()
    await refreshViaMenu(panel)
    panel.router.hold()
    await panel.flush()
    panel.router.release()
    await panel.flush()

    // 刷新后 app.js 行仍应是选中态
    const kept = panel.findFrame((tree) => {
      const active = panel.fileRow('app.js', tree)
      return active !== null && attr(active, 'data-active') === 'true'
    }, frameMark)
    assert(kept !== null, '刷新后没有任何一帧显示 app.js 仍被选中')
  })
}, '缺陷 #1：status effect 每帧先 setSelection(null)，选中态在刷新前就已经被清掉，refreshStatus 里的「按 path 重新映射 selection」永远拿到 null。')

/* ================================================================== */
/* 用例 5：切根                                                        */
/* ================================================================== */

test('用例 5：切根会 abort 旧根的 in-flight status 请求', async () => {
  await withPanel({
    routes: {
      'project/resolve': () => resolveOk([ROOT, ROOT_OTHER], PROJECT),
      status: (payload) => {
        if (payload.rootPath === PROJECT) return new Promise(() => {}) // 旧根：永远在途
        return sayOk({ ...statusThree(), repoRoot: ROOT_OTHER.path, branch: 'dev' })
      }
    }
  }, async (panel) => {
    await panel.flush()

    const otherRow = findOne(panel.tree, (node) => (
      isHost(node) && attr(node, 'data-dgp-repo') === ROOT_OTHER.id
    ))
    assert(otherRow !== null, '储存库列表里找不到第二个仓库')

    const mark = panel.router.mark()
    click(otherRow)
    await panel.flush()

    // 新根有发 status
    const nextCalls = panel.router.all('status', mark)
    assert(nextCalls.length >= 1, '切根后没有为新根发 status')
    assert(nextCalls.every((call) => call.payload.rootPath === ROOT_OTHER.path), '切根后的 status 应指向新根')

    // 旧根的请求必须被 abort（这个断言记录 src 缺陷 #2）
    const stale = panel.router.all('status', 0).filter((call) => call.payload.rootPath === PROJECT)
    assert(stale.length >= 1, '旧根应至少发过一次 status')
    const aborted = stale.filter((call) => call.aborted === true || (call.signal && call.signal.aborted === true))
    eq(aborted.length, stale.length, '旧根的 in-flight status 请求应全部被 abort（实际一个都没 abort）')
  })
}, '缺陷 #2：Panel.js:175 refreshStatus 调 readStatus 时没有传 signal；切根只有 statusSeq 序号守护，没有 abort（与 Panel.js 文件头「切根时 abort 掉旧请求」的约定不符）。')

test('用例 5b：切根后旧根的迟到响应不会覆盖新根', async () => {
  const pending = []
  await withPanel({
    routes: {
      'project/resolve': () => resolveOk([ROOT, ROOT_OTHER], PROJECT),
      status: (payload) => {
        if (payload.rootPath === PROJECT) {
          return new Promise((resolve) => pending.push(() => resolve(sayOk({
            ...statusThree(),
            files: [file({ path: 'stale-only.js', status: 'M', unstaged: true, adds: 1, dels: 0 })],
            counts: { total: 1, staged: 0, unstaged: 1, untracked: 0, conflicted: 0 }
          }))))
        }
        return sayOk({
          ...statusThree(),
          repoRoot: ROOT_OTHER.path,
          files: [file({ path: 'fresh-only.js', status: 'M', unstaged: true, adds: 5, dels: 0 })],
          counts: { total: 1, staged: 0, unstaged: 1, untracked: 0, conflicted: 0 }
        })
      }
    }
  }, async (panel) => {
    await panel.flush()

    const otherRow = findOne(panel.tree, (node) => (
      isHost(node) && attr(node, 'data-dgp-repo') === ROOT_OTHER.id
    ))
    assert(otherRow !== null, '储存库列表里找不到第二个仓库')

    const mark = panel.router.mark()
    click(otherRow)
    await panel.flush()

    const fresh = panel.findFrame((tree) => findAll(tree, (node) => (
      isHost(node) && node.props['data-dgp-path'] === 'fresh-only.js'
    )).length > 0, mark)
    assert(fresh !== null, '新根的行应渲染')

    // 旧根的响应现在才到：序号守护应丢弃它
    for (const resume of pending.splice(0)) resume()
    const after = panel.frameSeq
    await panel.flush()

    // 旧响应被丢弃时，状态可能完全没变 —— 那就不会提交新帧，所以这里看「当前画面」。
    const staleNow = findAll(panel.tree, (node) => (
      isHost(node) && node.props['data-dgp-path'] === 'stale-only.js'
    ))
    eq(staleNow.length, 0, '旧根的迟到响应不应写回当前画面')
    const freshAfter = findAll(panel.tree, (node) => (
      isHost(node) && node.props['data-dgp-path'] === 'fresh-only.js'
    ))
    assert(freshAfter.length > 0, '新根的行应仍然在（当前画面）')
    const staleFrame = panel.findFrame((tree) => findAll(tree, (node) => (
      isHost(node) && node.props['data-dgp-path'] === 'stale-only.js'
    )).length > 0, after)
    eq(staleFrame, null, '旧根的迟到响应也不应产生任何新帧')
  })
})

/* ================================================================== */
/* 用例 6：status 失败 → 错误文案 + 重试                               */
/* ================================================================== */

test('用例 6：status 失败 → 错误文案 + 重试控件', async () => {
  let fail = true
  await withPanel({
    routes: {
      'project/resolve': () => resolveOk([ROOT], PROJECT),
      status: () => {
        if (fail === true) {
          return {
            ok: false,
            error: { code: 'git-missing', message: 'git not found', details: {} }
          }
        }
        return sayOk(statusThree())
      }
    }
  }, async (panel) => {
    await panel.flush()

    // 错误文案：errorMessageKey('git-missing') → error.gitMissing → 中文文案
    const errorFrame = panel.findFrame((tree) => textOf(tree).includes('系统里找不到 git'))
    assert(errorFrame !== null, '没有任何一帧显示 git-missing 的错误文案，当前文本: ' + panel.text().slice(0, 200))
    const notes = findAll(errorFrame, (node) => (
      isHost(node) && hasClass(node, 'dgp-inline-note') && attr(node, 'data-tone') === 'error'
    ))
    eq(notes.length >= 1, true, '应有 data-tone=error 的行内提示')

    // 重试控件（status 失败态没有专属的行内重试，只能点工具栏刷新；见报告）
    const retry = findOne(panel.tree, (node) => (
      isHost(node) && node.type === 'button' && textOf(node).includes(panel.t('action.retry'))
    ))
    assert(retry !== null, '找不到可重试的控件')

    const mark = panel.router.mark()
    click(retry)
    await panel.flush()
    assert(panel.router.count('status', mark) >= 1, '点重试后没有重新请求 status')

    // 恢复后应重新渲染出正常内容
    fail = false
    const okMark = panel.frameSeq
    click(retry)
    await panel.flush()
    const okFrame = panel.findFrame((tree) => byAttr(tree, 'data-dgp-row', 'file').length === 3, okMark)
    assert(okFrame !== null, '重试成功后应渲染出 3 行')
  })
})

/* ================================================================== */
/* 用例 7：非 git 的浏览根                                             */
/* ================================================================== */

test('用例 7：isGit:false 根 → 非仓库态 → 切文件模式', async () => {
  await withPanel({
    cwd: 'C:/work/plain',
    routes: {
      'project/resolve': () => resolveOk([ROOT_PLAIN], 'C:/work/plain'),
      'tree/list': () => sayOk({
        entries: [{ name: 'readme.md', type: 'file' }],
        truncated: false
      }),
      status: () => { throw new Error('非 git 根不应该请求 status') }
    }
  }, async (panel) => {
    await panel.flush()

    const text = panel.text()
    assert(text.includes('当前目录不是 Git 仓库'), '缺少「不是仓库」文案，实际: ' + text.slice(0, 200))
    eq(panel.router.count('status'), 0, '非 git 根不应发 status')

    // 「不是仓库」空态里的按钮 → 切到文件模式
    const state = panel.class('dgp-state')[0]
    assert(state !== undefined, '缺少空态')
    const actions = oneByClass(state, 'dgp-state-actions')
    assert(actions !== null, '空态缺少 actions')
    const browse = findOne(actions, (node) => isHost(node) && node.type === 'button' && textOf(node) === '文件')
    assert(browse !== null, '空态里没有「文件」按钮')

    const mark = panel.router.mark()
    click(browse)
    await panel.flush()

    eq(attr(panel.class('dgp-root')[0], 'data-mode'), 'files', '应切到文件模式')
    const treeCalls = panel.router.all('tree/list', mark)
    assert(treeCalls.length >= 1, '文件模式应发 tree/list')
    for (const call of treeCalls) eq(call.payload, { rootPath: 'C:/work/plain', path: '' }, '浏览根的 tree/list 载荷')
    eq(panel.router.count('status'), 0, '整个流程都不应发 status')
    eq(panel.fileRow('readme.md') !== null, true, '浏览根的文件应能列出')
  })
})

/* ================================================================== */
/* 用例 2c / 3b：diff 行与文件内容行（xfail）                          */
/* ================================================================== */

test('用例 2c/3b：diff 行与文件内容行应渲染', async () => {
  const status = statusThree()
  await withPanel({
    routes: {
      'project/resolve': () => resolveOk([ROOT], PROJECT),
      status: () => sayOk(status),
      diff: () => sayOk(diffText()),
      'tree/list': () => sayOk({ entries: [{ name: 'app.js', type: 'file' }], truncated: false }),
      'file/read': () => sayOk(fileText())
    }
  }, async (panel) => {
    await panel.flush()

    // ---- 变更模式：点一行 → DiffView 应画出 diff 行 ----
    const frame = panel.changesFrame()
    const row = panel.fileRow('app.js', frame)
    assert(row !== null, '缺少 app.js 行')
    const mark = panel.frameSeq
    click(row)
    await panel.flush()

    const problems = []
    if (panel.diffFrame(mark) === null) {
      problems.push('diff 行一帧都没渲染出来（DiffView 永远拿不到 diff）')
    }

    // ---- 文件模式：点文件 → FileView 应画出内容行 ----
    const filesTab = findOne(panel.tree, (node) => (
      isHost(node) && hasClass(node, 'dgp-seg-btn') && textOf(node) === '文件'
    ))
    assert(filesTab !== null, '找不到「文件」段按钮')
    click(filesTab)
    await panel.flush()
    const readRow = panel.fileRow('app.js')
    assert(readRow !== null, '文件模式里找不到 app.js 行')
    const readMark = panel.frameSeq
    click(readRow)
    await panel.flush()
    if (panel.fileFrame(readMark) === null) {
      problems.push('编辑器一帧都没渲染出来（FileEditor 永远拿不到 file）')
    }

    eq(problems, [], '渲染结果')
  })
}, '缺陷 #1：status effect 每次渲染都重跑（store.js:124 每次返回新对象 → Panel.js:191/203），它先 setStatus(null)/setSelection(null)，于是 diff/file 请求刚发出就在同一个 pump 的 cleanup 里被 abort（Panel.js:263/292），响应永远到不了 DiffView/FileView。')

/* ================================================================== */
/* ================================================================== */
/* 用例 11：编辑 → 变脏 → 保存（payload 带 expectedHash）                */
/* ================================================================== */

test('用例 11：文件模式编辑后变脏，Ctrl+S 保存带上 expectedHash 并刷新 status', async () => {
  const writes = []
  await withPanel({
    routes: {
      'project/resolve': () => resolveOk([ROOT], PROJECT),
      status: () => sayOk(statusThree()),
      'tree/list': () => sayOk({ entries: [{ name: 'app.js', type: 'file' }], truncated: false }),
      'file/read': () => sayOk({
        kind: 'text',
        text: 'const a = 1\n',
        size: 12,
        language: 'javascript',
        eol: 'lf',
        bom: false,
        hash: 'hash-v1',
        lines: 1
      }),
      'file/write': () => {
        writes.push('write')
        return sayOk({ size: 20, mtimeMs: 1, hash: 'hash-v2' })
      }
    }
  }, async (panel) => {
    await panel.flush()

    const filesTab = findOne(panel.tree, (node) => (
      isHost(node) && hasClass(node, 'dgp-seg-btn') && textOf(node) === '文件'
    ))
    assert(filesTab !== null, '找不到「文件」段按钮')
    click(filesTab)
    await panel.flush()

    const row = panel.fileRow('app.js')
    assert(row !== null, '找不到 app.js 行')
    click(row)
    await panel.flush()

    const area = findOne(panel.tree, (node) => isHost(node) && node.type === 'textarea')
    assert(area !== null, '没有编辑区')

    // 输入 → 变脏
    area.props.onChange({ target: { value: 'const a = 1\nconst b = 2\n' } })
    await panel.flush()
    const dirtyDot = findOne(panel.tree, (node) => isHost(node) && node.props['data-dirty'] === 'true')
    assert(dirtyDot !== null, '编辑后应出现未保存标记')
    const saveBtn = findOne(panel.tree, (node) => (
      isHost(node) && node.props['data-action'] === 'save'
    ))
    eq(saveBtn.props.disabled, false, '脏时保存按钮应可点')

    // Ctrl+S（编辑器内）→ file/write
    const writer = panel.router.mark()
    const latest = findOne(panel.tree, (node) => isHost(node) && node.type === 'textarea')
    latest.props.onKeyDown({
      key: 's', ctrlKey: true, metaKey: false, altKey: false,
      preventDefault() {},
      currentTarget: { value: 'const a = 1\nconst b = 2\n', selectionStart: 0, selectionEnd: 0 }
    })
    await panel.flush()

    const calls = panel.router.all('file/write', writer)
    eq(calls.length, 1, '应只保存一次')
    eq(calls[0].channel, '/api', 'channel')
    const payload = calls[0].payload
    eq(payload.rootPath, PROJECT, 'rootPath')
    eq(payload.path, 'app.js', 'path')
    eq(payload.text, 'const a = 1\nconst b = 2\n', 'text 是编辑后的内容')
    eq(payload.expectedHash, 'hash-v1', '必须带读取时拿到的 hash')
    eq(payload.eol, 'lf', 'eol 原样回传')
    eq(payload.bom, false, 'bom 原样回传')
    eq(payload.force, undefined, '普通保存不应带 force')

    // 保存成功：脏标记消失 + 提示已保存 + status 被刷新
    const dirtyLeft = findOne(panel.tree, (node) => isHost(node) && node.props['data-dirty'] === 'true')
    assert(dirtyLeft === null, '保存后不应再有未保存标记')
    assert(/已保存 \d{2}:\d{2}:\d{2}/.test(panel.text()), '应显示已保存提示，实际: ' + panel.text().slice(0, 160))
    assert(panel.router.all('status', writer).length >= 1, '保存后应刷新 status')
  })
})

/* ================================================================== */
/* 用例 12：外部改动 → 冲突 → 重新加载 / 覆盖保存                        */
/* ================================================================== */

test('用例 12：磁盘改动导致冲突时给出两个显式选择', async () => {
  let readRound = 0
  const writes = []
  await withPanel({
    routes: {
      'project/resolve': () => resolveOk([ROOT], PROJECT),
      status: () => sayOk(statusThree()),
      'tree/list': () => sayOk({ entries: [{ name: 'app.js', type: 'file' }], truncated: false }),
      'file/read': () => {
        readRound += 1
        return sayOk({
          kind: 'text',
          text: readRound === 1 ? 'v1\n' : 'external\n',
          size: 3,
          language: 'text',
          eol: 'lf',
          bom: false,
          hash: readRound === 1 ? 'hash-v1' : 'hash-ext',
          lines: 1
        })
      },
      'file/write': (payload) => {
        writes.push(payload)
        if (payload.force === true) return sayOk({ size: 9, mtimeMs: 2, hash: 'hash-forced' })
        return sayFail('conflict', '文件在磁盘上已被修改')
      }
    }
  }, async (panel) => {
    await panel.flush()
    const filesTab = findOne(panel.tree, (node) => (
      isHost(node) && hasClass(node, 'dgp-seg-btn') && textOf(node) === '文件'
    ))
    click(filesTab)
    await panel.flush()
    click(panel.fileRow('app.js'))
    await panel.flush()

    // 改内容后保存 → 宿主回冲突
    findOne(panel.tree, (node) => isHost(node) && node.type === 'textarea')
      .props.onChange({ target: { value: 'mine\n' } })
    await panel.flush()
    click(findOne(panel.tree, (node) => isHost(node) && node.props['data-action'] === 'save'))
    await panel.flush()

    eq(writes.length, 1, '应尝试保存一次')
    const bar = findOne(panel.tree, (node) => isHost(node) && node.props['data-conflict'] === 'true')
    assert(bar !== null, '冲突时应出现冲突条')
    const actions = findAll(panel.tree, (node) => (
      isHost(node) && (node.props['data-action'] === 'reload' || node.props['data-action'] === 'overwrite')
    )).map((node) => node.props['data-action'])
    eq(actions.sort(), ['overwrite', 'reload'], '冲突条应给出两个显式选择')

    // 覆盖保存：显式带 force，且不带 expectedHash
    click(findOne(panel.tree, (node) => isHost(node) && node.props['data-action'] === 'overwrite'))
    await panel.flush()
    eq(writes.length, 2, '应再次写入')
    eq(writes[1].force, true, '覆盖保存必须显式 force')
    eq(writes[1].expectedHash, undefined, '覆盖保存不应伪装成带凭据的保存')
    eq(writes[1].text, 'mine\n', '覆盖的是本地内容')
  })
})

/* ================================================================== */
/* 用例 13：切走再切回，未保存的草稿还在                                  */
/* ================================================================== */

test('用例 13：切到别的文件再切回，未保存改动仍在（草稿按路径保留）', async () => {
  await withPanel({
    routes: {
      'project/resolve': () => resolveOk([ROOT], PROJECT),
      status: () => sayOk(statusThree()),
      'tree/list': () => sayOk({
        entries: [{ name: 'app.js', type: 'file' }, { name: 'b.js', type: 'file' }],
        truncated: false
      }),
      'file/read': (payload) => sayOk({
        kind: 'text',
        text: payload.path === 'app.js' ? 'A\n' : 'B\n',
        size: 2,
        language: 'text',
        eol: 'lf',
        bom: false,
        hash: payload.path === 'app.js' ? 'hash-a' : 'hash-b',
        lines: 1
      })
    }
  }, async (panel) => {
    await panel.flush()
    click(findOne(panel.tree, (node) => isHost(node) && hasClass(node, 'dgp-seg-btn') && textOf(node) === '文件'))
    await panel.flush()

    click(panel.fileRow('app.js'))
    await panel.flush()
    findOne(panel.tree, (node) => isHost(node) && node.type === 'textarea')
      .props.onChange({ target: { value: 'A-edited\n' } })
    await panel.flush()

    // 切到 b.js
    click(panel.fileRow('b.js'))
    await panel.flush()
    const bArea = findOne(panel.tree, (node) => isHost(node) && node.type === 'textarea')
    eq(bArea.props.value, 'B\n', 'b.js 应是磁盘内容')

    // 切回 app.js：草稿还在，且文件树上有脏点
    click(panel.fileRow('app.js'))
    await panel.flush()
    const aArea = findOne(panel.tree, (node) => isHost(node) && node.type === 'textarea')
    eq(aArea.props.value, 'A-edited\n', '切回后未保存的改动必须还在')
    const dirtyRow = findOne(panel.tree, (node) => (
      isHost(node) && node.props['data-dgp-path'] === 'app.js' && node.props['data-dirty'] === 'true'
    ))
    assert(dirtyRow !== null, '文件树上该有未保存脏点')
  })
})
/* 诊断 1：面板应当稳定（xfail）                                        */
/* ================================================================== */

/* ================================================================== */
/* 用例 8：文件模式刷新 —— 保留选中 + 重读文件内容                        */
/* ================================================================== */

test('用例 8：文件模式下刷新不清空选中，并重读文件内容', async () => {
  const reads = []
  await withPanel({
    routes: {
      'project/resolve': () => resolveOk([ROOT], PROJECT),
      status: () => sayOk(statusThree()),
      'tree/list': () => sayOk({
        entries: [{ name: 'README.md', type: 'file' }],
        truncated: false
      }),
      'file/read': () => {
        reads.push(1)
        return sayOk(fileText())
      }
    }
  }, async (panel) => {
    await panel.flush()

    const filesTab = findOne(panel.tree, (node) => (
      isHost(node) && hasClass(node, 'dgp-seg-btn') && textOf(node) === '文件'
    ))
    assert(filesTab !== null, '找不到「文件」段按钮')
    click(filesTab)
    await panel.flush()

    // README.md 是「未修改」的文件：它不在 status.files 里
    const row = panel.fileRow('README.md')
    assert(row !== null, '找不到 README.md 行')
    click(row)
    await panel.flush()
    assert(reads.length >= 1, '点文件后没有读文件')
    const before = reads.length

    // 手动刷新走「⋯」菜单（工具条按钮已移除）
    await refreshViaMenu(panel)

    // ① 选中不能被清空（根因：刷新时不该拿 status.files 去校验「路径型选中」）
    const active = findOne(panel.tree, (node) => (
      isHost(node) && node.props['data-dgp-path'] === 'README.md' && node.props['data-active'] === 'true'
    ))
    assert(active !== null, '刷新后选中被清空了：文件模式下刷新不应清空正在浏览的文件')

    // ② 主动刷新要重读文件内容（文件模式没有轮询，这是唯一的手动更新入口）
    assert(reads.length > before, '刷新没有重读文件内容')
    const area = findOne(panel.tree, (node) => isHost(node) && node.type === 'textarea')
    assert(area !== null, '刷新后编辑区应仍在画面上')
    assert(String(area.props.value).includes('function demo'), '刷新后文件内容应仍在编辑区')
  })
})

/* ================================================================== */
/* 用例 9：变更模式刷新 —— 文件从 status 消失则清空选中                    */
/* ================================================================== */

test('用例 9：变更模式下刷新，文件消失则清空选中与 diff', async () => {
  let round = 0
  const after = statusThree()
  after.files = after.files.filter((entry) => entry.path !== 'app.js')
  after.counts = { total: 2, staged: 1, unstaged: 0, untracked: 1, conflicted: 0 }

  await withPanel({
    routes: {
      'project/resolve': () => resolveOk([ROOT], PROJECT),
      status: () => {
        round += 1
        return sayOk(round === 1 ? statusThree() : after)
      },
      diff: () => sayOk(diffText())
    }
  }, async (panel) => {
    await panel.flush()

    const appRow = panel.fileRow('app.js')
    assert(appRow !== null, '找不到 app.js 行')
    click(appRow)
    await panel.flush()
    assert(panel.text().includes('const c = 4'), '选中后 diff 没渲染出来')

    // 手动刷新走「⋯」菜单（工具条按钮已移除）
    await refreshViaMenu(panel)

    // 文件已不在 status 里 → 选中清空、diff 区域回到空态
    const stillActive = findOne(panel.tree, (node) => (
      isHost(node) && node.props['data-dgp-path'] === 'app.js' && node.props['data-active'] === 'true'
    ))
    assert(stillActive === null, '文件已从 status 消失，选中应被清空')
    assert(!panel.text().includes('const c = 4'), '文件消失后 diff 应清空')
    assert(panel.fileRow('app.js') === null, 'app.js 行本身也应消失')
  })
})

/* ================================================================== */
/* 用例 9b：行数变少时游标当场收敛（不能留一个「没有游标」的帧）            */
/* ================================================================== */

test('用例 9b：行数变少时游标在同一帧就收敛到仍然存在的行', async () => {
  let round = 0
  const after = statusThree()
  after.files = after.files.filter((entry) => entry.path !== 'notes.txt')
  after.counts = { total: 2, staged: 1, unstaged: 1, untracked: 0, conflicted: 0 }

  await withPanel({
    routes: {
      'project/resolve': () => resolveOk([ROOT], PROJECT),
      status: () => {
        round += 1
        return sayOk(round === 1 ? statusThree() : after)
      },
      diff: () => sayOk(diffText())
    }
  }, async (panel) => {
    await panel.flush()

    // 点最后一行（notes.txt，第 3 行），游标停在 2
    const last = panel.fileRow('notes.txt')
    assert(last !== null, '找不到 notes.txt 行')
    click(last)
    await panel.flush()
    eq(byAttr(panel.tree, 'data-cursor', 'true').length, 1, '点完这一行之后游标应在它上面')

    const seq = panel.frameSeq
    await refreshViaMenu(panel)

    // notes.txt 消失：列表从 3 行变 2 行。游标必须在**同一帧**就落到仍然存在的行上。
    // 「先把游标改回合法值、下一遍渲染再修正」的写法会先渲染出一个游标指向不存在行的帧，
    // 那一帧里滚动 effect 读到的是已经被卸载的行（React 把它的 ref 传成 null），
    // `null.scrollIntoView` 就是「面板渲染失败」的来源。
    let sawRows = 0
    for (const frame of panel.framesSince(seq)) {
      if (byAttr(frame.tree, 'data-dgp-row', 'file').length === 0) continue
      sawRows += 1
      eq(byAttr(frame.tree, 'data-cursor', 'true').length, 1,
        '第 ' + frame.seq + ' 帧：游标必须落在真实存在的行上')
    }
    assert(sawRows > 0, '刷新期间应有带变更行的提交')
    assert(panel.fileRow('notes.txt') === null, 'notes.txt 行应已消失')
  })
})

/* ================================================================== */
/* 用例 10：刷新按钮提示带上次刷新时刻                                    */
/* ================================================================== */

/* ================================================================== */
/* 用例 10a：版本号 chip = 插件版本，点击 = 检查插件是否有新版本           */
/* ================================================================== */

test('用例 10a：版本号显示插件版本；点击检查插件更新，有新版本可点开 release', async () => {
  const checks = []
  await withPanel({
    routes: {
      'project/resolve': () => resolveOk([ROOT], PROJECT),
      status: () => sayOk({ ...statusThree(), remoteUrl: 'git@github.com:owner/repo.git' }),
      'plugin/info': () => sayOk({
        name: 'dsh-git-panel', version: '0.35.1',
        repositoryUrl: 'git+https://github.com/lcx19970714/dsh-git-panel.git',
        fullName: 'lcx19970714/dsh-git-panel'
      }),
      'plugin/update': () => {
        checks.push('update')
        return sayOk({
          currentVersion: '0.35.1',
          latestVersion: '0.36.0',
          url: 'https://github.com/lcx19970714/dsh-git-panel/releases/tag/v0.36.0',
          publishedAt: '2026-11-01T00:00:00Z',
          newer: true
        })
      }
    }
  }, async (panel) => {
    await panel.flush()

    const chip = findOne(panel.tree, (node) => (
      isHost(node) && node.type === 'button' && attr(node, 'data-action') === 'check-updates'
    ))
    assert(chip !== null, '找不到版本号按钮')
    eq(textOf(chip), 'v0.35.1', '版本号显示插件版本，不是提交 SHA')
    eq(chip.props.disabled, false, '没有仓库时也应能检查插件更新')

    click(chip)
    await panel.flush()
    eq(checks.length, 1, '点一次只应检查一次')
    eq(panel.router.all('remote/fetch', panel.router.mark()).length, 0, '检查插件更新不应触发 git fetch')

    const note = findOne(panel.tree, (node) => isHost(node) && node.props['data-update-note'] !== undefined)
    assert(note !== null, '应显示检查结果')
    eq(attr(note, 'data-update-note'), 'warn', '有新版本应是 warn')
    assert(textOf(note).includes('0.36.0'), '结果要带新版本号：' + textOf(note))
    assert(textOf(note).includes('0.35.1'), '结果要带当前版本：' + textOf(note))

    // 有新版本时按钮高亮，并且结果可点开 release 页
    const newerChip = findOne(panel.tree, (node) => (
      isHost(node) && node.type === 'button' && attr(node, 'data-action') === 'check-updates'
    ))
    eq(attr(newerChip, 'data-newer'), 'true', '有新版本时按钮要有标记')
    click(note)
    eq(panel.window.opened.length, 1, '点结果应打开 release 页')
    assert(panel.window.opened[0].url.includes('/releases/tag/v0.36.0'), '打开的是 release 地址')
  })
})

/* ================================================================== */
/* 用例 10b：插件已是最新时给 info 提示                                    */
/* ================================================================== */

test('用例 10b：插件已是最新时给 info 提示，且不带可点链接', async () => {
  await withPanel({
    routes: {
      'project/resolve': () => resolveOk([ROOT], PROJECT),
      status: () => sayOk(statusThree()),
      'plugin/info': () => sayOk({ name: 'dsh-git-panel', version: '0.35.1', repositoryUrl: '', fullName: null }),
      'plugin/update': () => sayOk({
        currentVersion: '0.35.1',
        latestVersion: '0.35.1',
        url: 'https://github.com/lcx19970714/dsh-git-panel/releases/tag/v0.35.1',
        publishedAt: '2026-11-01T00:00:00Z',
        newer: false
      })
    }
  }, async (panel) => {
    await panel.flush()
    click(findOne(panel.tree, (node) => isHost(node) && attr(node, 'data-action') === 'check-updates'))
    await panel.flush()
    const note = findOne(panel.tree, (node) => isHost(node) && node.props['data-update-note'] !== undefined)
    eq(attr(note, 'data-update-note'), 'info')
    assert(textOf(note).includes('已是最新'), '文案：' + textOf(note))
    eq(note.type, 'span', '已是最新时不是一个可点的链接')
    eq(attr(findOne(panel.tree, (node) => isHost(node) && attr(node, 'data-action') === 'check-updates'), 'data-newer'), undefined,
      '已是最新时不应有更新标记')
  })
})

/* ================================================================== */
/* 用例 10c：检查插件更新失败 → 错误提示（不假装"已是最新"）               */
/* ================================================================== */

test('用例 10c：检查插件更新失败 → 错误提示（不留"看起来成功"的状态）', async () => {
  await withPanel({
    routes: {
      'project/resolve': () => resolveOk([ROOT], PROJECT),
      status: () => sayOk(statusThree()),
      'plugin/info': () => sayOk({ name: 'dsh-git-panel', version: '0.35.1', repositoryUrl: '', fullName: null }),
      'plugin/update': () => sayFail('update-check-failed', 'HTTP 403：GitHub 未登录的请求有频率限制')
    }
  }, async (panel) => {
    await panel.flush()
    click(findOne(panel.tree, (node) => isHost(node) && attr(node, 'data-action') === 'check-updates'))
    await panel.flush()
    const note = findOne(panel.tree, (node) => isHost(node) && node.props['data-update-note'] !== undefined)
    eq(attr(note, 'data-update-note'), 'error')
    assert(textOf(note).includes('检查更新失败'), '文案：' + textOf(note))
    assert(textOf(note).includes('403'), '要带真实原因：' + textOf(note))
  })
})

/* ================================================================== */
/* 用例 10f：上游检查（git fetch）在 ⋯ 菜单里                             */
/* ================================================================== */

test('用例 10f：分支菜单里 fetch 只报差距，pull 才真的拉代码', async () => {
  const fetches = []
  const pulls = []
  await withPanel({
    routes: {
      'project/resolve': () => resolveOk([ROOT], PROJECT),
      status: () => sayOk({ ...statusThree(), remoteUrl: 'git@github.com:owner/repo.git' }),
      'branch/list': () => sayOk({
        branches: [
          { name: 'main', ref: 'refs/heads/main', current: true, remote: false, upstream: 'origin/main', ahead: 0, behind: 3 },
          { name: 'feat', ref: 'refs/heads/feat', current: false, remote: false, upstream: null, ahead: 0, behind: 0 }
        ]
      }),
      'remote/fetch': (payload) => {
        fetches.push(payload)
        return sayOk({
          url: 'git@github.com:owner/repo.git',
          branch: 'main', head: 'abc1234', upstream: 'origin/main',
          ahead: 0, behind: 3, fetchedAt: Date.now()
        })
      },
      'branch/pull': (payload) => {
        pulls.push(payload)
        return sayOk({
          branch: 'main', upstream: 'origin/main', head: 'def5678', previousHead: 'abc1234', ahead: 0, behind: 0
        })
      }
    }
  }, async (panel) => {
    await panel.flush()

    // 打开分支菜单（储存库行右侧的分支按钮）
    const branchBtn = panel.one((node) => isHost(node) && node.type === 'button' && attr(node, 'data-dgp-branch') !== undefined)
    assert(branchBtn !== null, '应能找到分支按钮')
    click(branchBtn)
    await panel.flush()

    // 顺序：拉取在前（真正拿代码），获取远程更新在后（只问不改）
    const keys = panel.all((node) => isHost(node) && attr(node, 'data-menu-key') !== undefined)
      .map((node) => String(attr(node, 'data-menu-key')))
    assert(keys.indexOf('pull-branch') !== -1 && keys.indexOf('fetch-branches') !== -1, '两个动作都应在菜单里')
    assert(keys.indexOf('pull-branch') < keys.indexOf('fetch-branches'),
      '「拉取当前分支最新代码」应排在「获取远程更新」前面：' + keys.join(','))

    // fetch：只更新远端信息
    click(panel.one((node) => isHost(node) && textOf(node) === '获取远程更新'))
    await panel.flush()
    eq(fetches.length, 1, '应执行一次 git fetch')
    eq(pulls.length, 0, 'fetch 不应触发拉取')
    const note = findOne(panel.tree, (node) => isHost(node) && node.props['data-update-note'] !== undefined)
    assert(note !== null, 'fetch 后应报差距')
    assert(textOf(note).includes('落后 3 个提交'), '文案：' + textOf(note))

    // pull：真正拉代码
    click(panel.one((node) => isHost(node) && textOf(node) === '拉取当前分支最新代码'))
    await panel.flush()
    eq(pulls.length, 1, '应调用 branch/pull')
    eq(pulls[0], { rootPath: PROJECT })
    const pulledNote = findOne(panel.tree, (node) => isHost(node) && node.props['data-update-note'] !== undefined)
    assert(textOf(pulledNote).includes('def5678'), '拉取后要报新提交：' + textOf(pulledNote))
  })
})

/* ================================================================== */
/* 用例 10d：打开 Git 仓库（远端地址 → https，本地路径则禁用）           */
/* ================================================================== */

test('用例 10d：点「打开仓库」在新标签打开转换后的 https 地址', async () => {
  await withPanel({
    routes: {
      'project/resolve': () => resolveOk([ROOT], PROJECT),
      status: () => sayOk({ ...statusThree(), remoteUrl: 'git@github.com:owner/repo.git' })
    }
  }, async (panel) => {
    await panel.flush()
    const open = findOne(panel.tree, (node) => (
      isHost(node) && node.type === 'button' && attr(node, 'data-action') === 'open-remote'
    ))
    assert(open !== null, '找不到「打开仓库」按钮')
    eq(open.props.disabled, false, '有远端时应可点')
    click(open)
    const opened = panel.window.opened
    eq(opened.length, 1, '应调用一次 window.open')
    eq(opened[0].url, 'https://github.com/owner/repo', 'scp 形式应转成 https')
    eq(opened[0].target, '_blank', '新标签打开')
  })
})

test('用例 10e：没有远端（或本地路径远端）时「打开仓库」禁用', async () => {
  await withPanel({
    routes: {
      'project/resolve': () => resolveOk([ROOT], PROJECT),
      status: () => sayOk({ ...statusThree(), remoteUrl: 'C:\\repos\\local-only' })
    }
  }, async (panel) => {
    await panel.flush()
    const open = findOne(panel.tree, (node) => (
      isHost(node) && node.type === 'button' && attr(node, 'data-action') === 'open-remote'
    ))
    assert(open !== null, '找不到「打开仓库」按钮')
    eq(open.props.disabled, true, '本地路径远端没有网页可开，按钮必须禁用')
  })
})


test('诊断 1：空闲时画面应当稳定，不应在内容/骨架屏之间摆动', async () => {
  const status = statusThree()
  await withPanel({
    routes: {
      'project/resolve': () => resolveOk([ROOT], PROJECT),
      status: () => sayOk(status)
    }
  }, async (panel) => {
    await panel.flush()

    // 稳定态：当前画面就是 3 行
    eq(byAttr(panel.tree, 'data-dgp-row', 'file').length, 3, '空闲时当前画面应稳定显示 3 行')

    const mark = panel.frameSeq
    await panel.flush()
    const frames = panel.framesSince(mark)
    const withSkeleton = frames.filter((frame) => byClass(frame.tree, 'dgp-skeleton').length > 0)
    console.log('       (空闲一轮: ' + frames.length + ' 帧提交, ' + withSkeleton.length + ' 帧是骨架屏)')
    eq(withSkeleton.length, 0, '空闲时不应提交「骨架屏」帧（面板在内容与骨架屏之间无限摆动）')
    // 状态没变就不该有反复提交：最多允许一次收敛帧
    assert(frames.length <= 1, '空闲时不应反复提交渲染（实际 ' + frames.length + ' 帧）')
  })
})

/* ================================================================== */
/* 诊断 2：空闲时不应重复请求（xfail）                                  */
/* ================================================================== */

test('诊断 2：空闲时不应重复请求同一份 status', async () => {
  const status = statusThree()
  await withPanel({
    routes: {
      'project/resolve': () => resolveOk([ROOT], PROJECT),
      status: () => sayOk(status)
    }
  }, async (panel) => {
    await panel.flush()

    const first = panel.router.count('status')
    await panel.flush()
    const second = panel.router.count('status')
    await panel.flush()
    const third = panel.router.count('status')

    console.log('       (status 调用次数: ' + first + ' → ' + second + ' → ' + third + ')')
    eq(second, first, '空闲一轮后 status 调用次数不应增加')
    eq(third, second, '再空闲一轮后 status 调用次数不应再增加')
  })
}, '缺陷 #1 的另一个后果：每个响应都会触发两遍渲染，两遍都重跑 status effect，于是每个响应又换出两个新请求（面板空闲时也在刷 RPC）。')

/* ================================================================== */
/* 跑                                                                */
/* ================================================================== */

/* ================================================================== */
/* 储存库改动规模 / 选择模型 / 刷新策略                                 */
/* ================================================================== */

test('用例 1v3：储存库行显示改动文件数与增删行数，没改动的仓库不占位', async () => {
  await withPanel({
    routes: {
      'project/resolve': () => resolveOk([ROOT, ROOT_OTHER], PROJECT),
      status: (payload) => sayOk({
        ...statusThree(),
        repoRoot: payload.rootPath,
        files: payload.rootPath === ROOT.path
          ? statusThree().files
          : [],
        counts: payload.rootPath === ROOT.path
          ? statusThree().counts
          : { total: 0, staged: 0, unstaged: 0, untracked: 0, conflicted: 0 }
      }),
      'roots/stats': (payload) => sayOk({
        summaries: payload.paths.map((path) => (path === ROOT.path
          ? { path, counts: { total: 3, staged: 1, unstaged: 1, untracked: 1, conflicted: 0 }, adds: 11, dels: 2, binary: 0, truncated: false }
          : { path, counts: { total: 0, staged: 0, unstaged: 0, untracked: 0, conflicted: 0 }, adds: 0, dels: 0, binary: 0, truncated: false }))
      })
    }
  }, async (panel) => {
    await panel.flush()
    const badges = panel.all((node) => isHost(node) && attr(node, 'data-dgp-repo-stats') !== undefined)
    eq(badges.length, 1, '只有有改动的仓库显示数字')
    eq(attr(badges[0], 'data-dgp-repo-stats'), '3', '文件数')
    assert(textOf(badges[0]).includes('+11'), '新增行数：' + textOf(badges[0]))
    assert(textOf(badges[0]).includes('−2'), '删除行数：' + textOf(badges[0]))
    assert(String(attr(badges[0], 'title')).includes('3'), 'title 里给出完整说明')
  })
})

test('用例 2f：键盘游标 ↑↓ 在列表内移动，Enter 打开当前行', async () => {
  await withPanel({
    routes: {
      'project/resolve': () => resolveOk([ROOT], PROJECT),
      status: () => sayOk(statusThree()),
      diff: () => sayOk(diffText())
    }
  }, async (panel) => {
    await panel.flush()

    const list = panel.one((node) => isHost(node) && node.props['data-dgp-list'] === 'changes')
    assert(list !== null, '没有变更列表容器')

    keydown(list, 'ArrowDown')
    await panel.flush()
    const cursored = panel.all((node) => isHost(node) && attr(node, 'data-cursor') === 'true')
    eq(cursored.length, 1, '↓ 之后应有一行带光标')

    const mark = panel.router.mark()
    // 重新取容器节点：ArrowDown 之后已经重渲染，旧节点的闭包里 cursor 还是 -1
    keydown(panel.one((node) => isHost(node) && node.props['data-dgp-list'] === 'changes'), 'Enter')
    await panel.flush()
    assert(panel.router.count('diff', mark) >= 1, 'Enter 应打开光标所在行（取 diff）')
  })
})

test('用例 4c：轮询一轮只刷新 status / 汇总，不重取 diff', async () => {
  await withPanel({
    routes: {
      'project/resolve': () => resolveOk([ROOT], PROJECT),
      status: () => sayOk(statusThree()),
      diff: () => sayOk(diffText()),
      'roots/stats': (payload) => sayOk({ summaries: payload.paths.map((path) => ({ path, counts: { total: 3, staged: 1, unstaged: 1, untracked: 1, conflicted: 0 }, adds: 1, dels: 0, binary: 0, truncated: false })) })
    }
  }, async (panel) => {
    await panel.flush()
    click(panel.fileRow('app.js', panel.changesFrame()))
    await panel.flush()

    const mark = panel.router.mark()
    panel.timers.tick() // 走一轮 8 秒轮询
    await panel.flush()

    assert(panel.router.count('status', mark) >= 1, '轮询应该刷新 status')
    eq(panel.router.count('diff', mark), 0, '内容没变时轮询不该重取 diff')
    assert(panel.fileRow('app.js', panel.changesFrame(mark)) !== null, '轮询后选中行还在')
  })
})

test('用例 2d：把选中的未暂存文件暂存后，diff 按已暂存侧重取', async () => {
  let staged = false
  const diffs = []
  await withPanel({
    routes: {
      'project/resolve': () => resolveOk([ROOT], PROJECT),
      status: () => {
        const base = statusThree()
        if (!staged) return sayOk(base)
        return sayOk({
          ...base,
          files: base.files.map((item) => (item.path === 'app.js' ? { ...item, staged: true, unstaged: false } : item)),
          counts: { ...base.counts, staged: 2, unstaged: 0 }
        })
      },
      diff: (payload) => { diffs.push(payload); return sayOk(diffText()) },
      'index/stage': () => { staged = true; return sayOk({ path: 'app.js', action: 'stage' }) }
    }
  }, async (panel) => {
    await panel.flush()
    click(panel.fileRow('app.js', panel.changesFrame()))
    await panel.flush()
    eq(diffs[diffs.length - 1].staged, false, '一开始是未暂存')

    click(panel.one((node) => isHost(node) && attr(node, 'data-dgp-action') === 'stage'))
    await panel.flush()
    const last = diffs[diffs.length - 1]
    eq(last.staged, true, '暂存后 diff 必须按已暂存侧取（否则右栏会显示无改动）')
    eq(last.untracked, false)
  })
})

test('用例 2e：变更页签的选中项不会跑到文件页签里打开另一个根下的同名路径', async () => {
  const BROWSE = { id: 'browse', path: PROJECT, repoRoot: null, name: 'project', kind: 'primary', isGit: false, branch: null }
  const SUB = { id: 'sub', path: PROJECT + '/sub', repoRoot: PROJECT + '/sub', name: 'sub', kind: 'discovered', isGit: true, branch: 'main' }
  await withPanel({
    routes: {
      'project/resolve': () => resolveOk([BROWSE, SUB], PROJECT),
      status: () => sayOk({
        ...statusThree(),
        repoRoot: SUB.path,
        files: [file({ path: 'src/app.js', status: 'M', unstaged: true, adds: 1, dels: 0 })],
        counts: { total: 1, staged: 0, unstaged: 1, untracked: 0, conflicted: 0 }
      }),
      diff: () => sayOk(diffText()),
      'tree/list': () => sayOk({ entries: [{ name: 'src', type: 'dir' }], truncated: false }),
      'file/read': () => sayOk(fileText())
    }
  }, async (panel) => {
    await panel.flush()
    click(panel.fileRow('src/app.js', panel.changesFrame()))
    await panel.flush()

    const mark = panel.router.mark()
    click(panel.all((node) => isHost(node) && hasClass(node, 'dgp-seg-btn'))[1])
    await panel.flush()

    eq(panel.router.count('file/read', mark), 0, '切到文件页签不应自动读「另一个根 + 同名相对路径」的文件')
    assert(panel.one((node) => isHost(node) && node.type === 'textarea') === null, '文件页签不该直接进入编辑器')
  })
})

test('用例 3c：文件页签的手动刷新会清空目录缓存并重读', async () => {
  await withPanel({
    routes: {
      'project/resolve': () => resolveOk([ROOT], PROJECT),
      status: () => sayOk(statusThree()),
      'tree/list': () => sayOk({ entries: [{ name: 'app.js', type: 'file' }], truncated: false }),
      'file/read': () => sayOk(fileText())
    }
  }, async (panel) => {
    await panel.flush()
    click(panel.all((node) => isHost(node) && hasClass(node, 'dgp-seg-btn'))[1])
    await panel.flush()
    const before = panel.router.count('tree/list')
    assert(before >= 1, '进入文件页签应读取根目录')

    await refreshViaMenu(panel)
    await panel.flush()
    assert(panel.router.count('tree/list') > before, '手动刷新应重读目录（否则外部新建的文件永远看不到）')
  })
})

test('解决冲突保留本地内容导致index为空：刷新识别merge状态，用户可手动提交后同步', async () => {
  let inProgress = null
  await withPanel({
    storage: createFakeStorage(),
    routes: {
      'project/resolve': () => resolveOk([ROOT], PROJECT),
      status: () => sayOk({ ...statusWithSync({ state: 'diverged', ahead: 1, behind: 1 }), files: [], counts: { total: 0, staged: 0, unstaged: 0, untracked: 0, conflicted: 0 }, inProgress }),
      commit: () => { inProgress = null; return sayOk({ head: 'abc1234', subject: 'resolve merge' }) },
      'branch/sync': () => sayOk({ branch: 'main' })
    }
  }, async (panel) => {
    await panel.flush()
    assert(panel.text().includes('没有可提交的改动'))
    inProgress = 'merge'
    await refreshViaMenu(panel)
    assert(panel.text().includes('提交完成合并'), '只有inProgress变化也必须重渲染')
    eq(panel.router.count('commit'), 0, '绝不自动完成合并')
    byAttr(panel.tree, 'data-dgp-commit', 'input')[0].props.onChange({ target: { value: 'resolve merge' } })
    await panel.flush()
    const button = byAttr(panel.tree, 'data-dgp-commit', 'submit')[0]
    eq(attr(button, 'disabled'), false, '空index的待完成merge允许显式提交')
    eq(attr(button, 'aria-label'), '提交完成合并')
    click(button)
    await panel.flush()
    eq(panel.router.count('commit'), 1)
    eq(panel.router.count('branch/sync'), 1)
    eq(panel.router.payloads('commit'), [{ rootPath: PROJECT, message: 'resolve merge' }])
  })
})

test('提交在途切仓库：提交后只同步原仓库，不同步新选中的仓库', async () => {
  let 完成提交
  await withPanel({
    storage: createFakeStorage(),
    routes: {
      'project/resolve': () => resolveOk([ROOT, ROOT_OTHER], PROJECT),
      status: ({ rootPath }) => sayOk({ ...statusThree(), repoRoot: rootPath, branch: rootPath === PROJECT ? ROOT.branch : ROOT_OTHER.branch }),
      commit: () => new Promise((resolve) => { 完成提交 = resolve }),
      'branch/sync': () => sayOk({ branch: 'main' })
    }
  }, async (panel) => {
    await panel.flush()
    byAttr(panel.tree, 'data-dgp-commit', 'input')[0].props.onChange({ target: { value: 'keep repository' } })
    await panel.flush()
    click(byAttr(panel.tree, 'data-dgp-commit', 'submit')[0])
    await panel.flush()
    click(byAttr(panel.tree, 'data-dgp-repo', ROOT_OTHER.id)[0])
    await panel.flush()
    byAttr(panel.tree, 'data-dgp-commit', 'input')[0].props.onChange({ target: { value: 'new repository draft' } })
    await panel.flush()
    完成提交(sayOk({ head: 'abc1234', subject: 'keep repository' }))
    await panel.flush()
    eq(panel.router.payloads('branch/sync'), [{ rootPath: PROJECT }])
    eq(byAttr(panel.tree, 'data-dgp-commit', 'input')[0].props.value, 'new repository draft', '原仓库完成不能清空新仓库草稿')
    assert(!textOf(byAttr(panel.tree, 'data-dgp-commit', 'status')[0]).includes('keep repository'), '原仓库成功提示不能串到新仓库')
  })
})

test('不同仓库可以同时生成提交说明，结果只写回各自仓库', async () => {
  const 生成中 = new Map()
  await withPanel({
    storage: createFakeStorage(),
    routes: {
      'project/resolve': () => resolveOk([ROOT, ROOT_OTHER], PROJECT),
      status: ({ rootPath }) => sayOk({ ...statusThree(), repoRoot: rootPath, branch: rootPath === PROJECT ? ROOT.branch : ROOT_OTHER.branch }),
      'commit/message': ({ rootPath }) => new Promise((resolve) => { 生成中.set(rootPath, resolve) })
    }
  }, async (panel) => {
    await panel.flush()
    const 生成按钮 = () => byAttr(panel.tree, 'data-dgp-commit', 'generate')[0]
    const 输入框 = () => byAttr(panel.tree, 'data-dgp-commit', 'input')[0]
    const 切仓库 = async (id) => {
      click(byAttr(panel.tree, 'data-dgp-repo', id)[0])
      await panel.flush()
    }

    click(生成按钮())
    await panel.flush()
    await 切仓库(ROOT_OTHER.id)
    eq(attr(生成按钮(), 'disabled'), false, '另一个仓库不应被原仓库的生成阻塞')
    click(生成按钮())
    await panel.flush()
    eq(panel.router.payloads('commit/message'), [{ rootPath: PROJECT }, { rootPath: ROOT_OTHER.path }], '两个仓库都发起了生成')

    生成中.get(ROOT_OTHER.path)(sayOk({ message: 'feat: other', model: 'p/m', source: 'staged' }))
    await panel.flush()
    eq(attr(输入框(), 'value'), 'feat: other', 'B 的结果写入 B')
    生成中.get(PROJECT)(sayOk({ message: 'feat: project', model: 'p/m', source: 'staged' }))
    await panel.flush()
    eq(attr(输入框(), 'value'), 'feat: other', 'A 完成不能覆盖正在查看的 B')
    await 切仓库(ROOT.id)
    eq(attr(输入框(), 'value'), 'feat: project', '切回 A 能看到 A 的生成结果')
  })
})

test('不同仓库可以同时提交，各自完成自己的同步且草稿互不影响', async () => {
  const 提交中 = new Map()
  await withPanel({
    storage: createFakeStorage(),
    routes: {
      'project/resolve': () => resolveOk([ROOT, ROOT_OTHER], PROJECT),
      status: ({ rootPath }) => sayOk({ ...statusThree(), repoRoot: rootPath, branch: rootPath === PROJECT ? ROOT.branch : ROOT_OTHER.branch }),
      commit: ({ rootPath, message }) => new Promise((resolve) => { 提交中.set(rootPath, () => resolve(sayOk({ head: rootPath === PROJECT ? 'aaaa111' : 'bbbb222', subject: message }))) }),
      'branch/sync': ({ rootPath }) => sayOk({ branch: rootPath === PROJECT ? ROOT.branch : ROOT_OTHER.branch, head: 'abc1234', upstream: 'origin/main', output: '' })
    }
  }, async (panel) => {
    await panel.flush()
    const 输入框 = () => byAttr(panel.tree, 'data-dgp-commit', 'input')[0]
    const 提交按钮 = () => byAttr(panel.tree, 'data-dgp-commit', 'submit')[0]
    const 切仓库 = async (id) => {
      click(byAttr(panel.tree, 'data-dgp-repo', id)[0])
      await panel.flush()
    }

    输入框().props.onChange({ target: { value: 'commit project' } })
    await panel.flush()
    click(提交按钮())
    await panel.flush()
    await 切仓库(ROOT_OTHER.id)
    输入框().props.onChange({ target: { value: 'commit other' } })
    await panel.flush()
    eq(attr(提交按钮(), 'disabled'), false, '另一个仓库提交在途时，当前仓库仍可提交')
    click(提交按钮())
    await panel.flush()
    eq(panel.router.payloads('commit'), [
      { rootPath: PROJECT, message: 'commit project' },
      { rootPath: ROOT_OTHER.path, message: 'commit other' }
    ], '两个仓库都发起了提交')

    提交中.get(ROOT_OTHER.path)()
    await panel.flush()
    提交中.get(PROJECT)()
    await panel.flush()
    eq(panel.router.payloads('branch/sync'), [{ rootPath: ROOT_OTHER.path }, { rootPath: PROJECT }], '各自只同步自己的仓库')
    eq(attr(输入框(), 'value'), '', 'B 成功后清空 B 的草稿')
    await 切仓库(ROOT.id)
    eq(attr(输入框(), 'value'), '', 'A 成功后清空 A 的草稿')
  })
})

test('不同仓库可以同时同步，互不占用忙碌状态', async () => {
  const 同步中 = new Map()
  await withPanel({
    storage: createFakeStorage(),
    routes: {
      'project/resolve': () => resolveOk([ROOT, ROOT_OTHER], PROJECT),
      status: ({ rootPath }) => sayOk({ ...statusThree(), repoRoot: rootPath, branch: rootPath === PROJECT ? ROOT.branch : ROOT_OTHER.branch, sync: { state: 'ahead', ahead: 1, behind: 0 } }),
      'branch/sync': ({ rootPath }) => new Promise((resolve) => { 同步中.set(rootPath, resolve) })
    }
  }, async (panel) => {
    await panel.flush()
    const 切仓库 = async (id) => {
      click(byAttr(panel.tree, 'data-dgp-repo', id)[0])
      await panel.flush()
    }
    click(byAttr(panel.tree, 'data-dgp-sync-run', 'true')[0])
    await panel.flush()
    await 切仓库(ROOT_OTHER.id)
    const 同步按钮 = byAttr(panel.tree, 'data-dgp-sync-run', 'true')[0]
    eq(attr(同步按钮, 'disabled'), false, '另一个仓库同步在途时，当前仓库仍可同步')
    click(同步按钮)
    await panel.flush()
    eq(panel.router.payloads('branch/sync'), [{ rootPath: PROJECT }, { rootPath: ROOT_OTHER.path }], '两个仓库都发起同步')
    同步中.get(ROOT_OTHER.path)(sayOk({ branch: ROOT_OTHER.branch }))
    同步中.get(PROJECT)(sayOk({ branch: ROOT.branch }))
    await panel.flush()
    await 切仓库(ROOT.id)
    const 提示 = panel.one((node) => isHost(node) && attr(node, 'data-update-note') !== undefined)
    assert(提示 !== null && textOf(提示).includes('已同步'), '切回 A 仍能看到 A 的同步结果')
  })
})

test('面板卸载后生成任务继续，结果留在仓库任务状态里', async () => {
  let 完成生成 = null
  await withPanel({
    storage: createFakeStorage(),
    routes: {
      'project/resolve': () => resolveOk([ROOT], PROJECT),
      status: () => sayOk(statusThree()),
      'commit/message': () => new Promise((resolve) => { 完成生成 = resolve })
    }
  }, async (panel) => {
    await panel.flush()
    const 任务 = panel.loadModule('./repo-tasks.js')
    const 进行中 = 任务.generateRepoMessage(ROOT)
    await panel.flush()
    panel.unmount()
    完成生成(sayOk({ message: 'feat: after unmount', model: 'p/m', source: 'staged' }))
    await 进行中
    eq(任务.readRepoTask(ROOT).draft, 'feat: after unmount', '组件卸载后结果仍保存在发起仓库')
  })
})

test('同一仓库提交在途时不能重复提交或同时生成', async () => {
  let 完成提交 = null
  await withPanel({
    storage: createFakeStorage(),
    routes: {
      'project/resolve': () => resolveOk([ROOT], PROJECT),
      status: () => sayOk(statusThree()),
      commit: ({ message }) => new Promise((resolve) => { 完成提交 = () => resolve(sayOk({ head: 'abc1234', subject: message })) }),
      'branch/sync': () => sayOk({ branch: ROOT.branch })
    }
  }, async (panel) => {
    await panel.flush()
    const 输入框 = byAttr(panel.tree, 'data-dgp-commit', 'input')[0]
    输入框.props.onChange({ target: { value: 'same repo' } })
    await panel.flush()
    const 提交按钮 = byAttr(panel.tree, 'data-dgp-commit', 'submit')[0]
    click(提交按钮)
    click(提交按钮)
    await panel.flush()
    eq(panel.router.count('commit'), 1, '同一仓库只能有一个提交请求')
    eq(attr(byAttr(panel.tree, 'data-dgp-commit', 'generate')[0], 'disabled'), true, '提交在途时同仓库不能生成')
    完成提交()
    await panel.flush()
    eq(attr(byAttr(panel.tree, 'data-dgp-commit', 'generate')[0], 'disabled'), false, '提交完成后恢复生成')
  })
})

test('分支写操作占用仓库锁时，同仓库提交和同步被禁用', async () => {
  let 完成拉取 = null
  await withPanel({
    storage: createFakeStorage(),
    routes: {
      'project/resolve': () => resolveOk([ROOT], PROJECT),
      status: () => sayOk({ ...statusThree(), sync: { state: 'ahead', ahead: 1, behind: 0 } }),
      'branches/list': () => sayOk(branchesOk([
        { name: 'main', local: true, current: true, remote: 'origin', upstream: 'origin/main', ahead: 0, behind: 0 },
        { name: 'dev', local: true, current: false, remote: 'origin', upstream: null, ahead: 0, behind: 0 }
      ])),
      'branch/pull-from': () => new Promise((resolve) => { 完成拉取 = resolve })
    }
  }, async (panel) => {
    await panel.flush()
    const 输入框 = byAttr(panel.tree, 'data-dgp-commit', 'input')[0]
    输入框.props.onChange({ target: { value: 'branch lock' } })
    await panel.flush()
    click(panel.one((node) => isHost(node) && attr(node, 'data-dgp-branch') !== undefined))
    await panel.flush()
    click(panel.one((node) => isHost(node) && attr(node, 'data-menu-key') === 'pull-from'))
    await panel.flush()
    click(panel.one((node) => isHost(node) && attr(node, 'data-menu-key') === 'pull-from-local:dev'))
    await panel.flush()

    eq(attr(byAttr(panel.tree, 'data-dgp-commit', 'generate')[0], 'disabled'), true, '分支操作期间同仓库不能生成')
    eq(attr(byAttr(panel.tree, 'data-dgp-commit', 'submit')[0], 'disabled'), true, '分支操作期间同仓库不能提交')
    eq(attr(byAttr(panel.tree, 'data-dgp-sync-run', 'true')[0], 'disabled'), true, '分支操作期间同仓库不能同步')

    完成拉取(sayOk({
      branch: 'main', source: 'dev', head: 'bbb2222', previousHead: 'aaa1111',
      updated: true, upstream: 'origin/main', ahead: 0, behind: 0
    }))
    await panel.flush()
    eq(attr(byAttr(panel.tree, 'data-dgp-commit', 'generate')[0], 'disabled'), false, '分支操作完成后恢复提交框')
  })
})

test('仓库操作在途时任务层拒绝改写草稿', async () => {
  let 完成提交 = null
  await withPanel({
    storage: createFakeStorage(),
    routes: {
      'project/resolve': () => resolveOk([ROOT], PROJECT),
      status: () => sayOk(statusThree()),
      commit: ({ message }) => new Promise((resolve) => { 完成提交 = () => resolve(sayOk({ head: 'abc1234', subject: message })) })
    }
  }, async (panel) => {
    await panel.flush()
    const 任务 = panel.loadModule('./repo-tasks.js')
    任务.setRepoDraft(ROOT, 'original')
    const 进行中 = 任务.commitRepo(ROOT, 'original', { postCommitPush: false })
    await panel.flush()
    任务.setRepoDraft(ROOT, 'changed')
    eq(任务.readRepoTask(ROOT).draft, 'original', '提交在途时草稿写入被拒绝')
    完成提交()
    await 进行中
    eq(任务.readRepoTask(ROOT).draft, '', '提交成功后草稿清空')
  })
})

for (const 状态 of ['ahead', 'behind', 'diverged', 'never-pushed']) {
  test('同步主提示：' + 状态 + ' 只有一个同步按钮，连续点击只执行一次', async () => {
    await withPanel({
      storage: createFakeStorage(),
      routes: {
        'project/resolve': () => resolveOk([ROOT], PROJECT),
        status: () => sayOk(statusWithSync({ state: 状态, ahead: 2, behind: 3 })),
        'branch/sync': () => sayOk({ branch: 'main' })
      }
    }, async (panel) => {
      await panel.flush()
      const 按钮 = byAttr(panel.tree, 'data-dgp-sync-run', 'true')
      eq(按钮.length, 1)
      eq(textOf(按钮[0]), '同步')
      assert(!panel.text().includes('只允许快进') && !panel.text().includes('已分叉'))
      click(按钮[0])
      click(按钮[0])
      await panel.flush()
      eq(panel.router.count('branch/sync'), 1)
      eq(panel.router.count('branch/push'), 0)
      eq(panel.router.count('branch/pull'), 0)
      eq(panel.router.payloads('branch/sync'), [{ rootPath: PROJECT }])
    })
  })
}

for (const 错误码 of ['sync-conflict', 'dirty-worktree', 'git-auth-failed']) {
  test('同步失败：' + 错误码 + ' 刷新真实工作区，不回退或自动重试', async () => {
    let 已失败 = false
    await withPanel({
      storage: createFakeStorage(),
      routes: {
        'project/resolve': () => resolveOk([ROOT], PROJECT),
        status: () => {
          const value = statusWithSync({ state: 'diverged', ahead: 2, behind: 3 })
          if (已失败 && 错误码 === 'sync-conflict') {
            value.files = [file({ path: 'conflicted.js', conflicted: true, status: 'U' })]
            value.counts = { total: 1, conflicted: 1, staged: 0, unstaged: 0, untracked: 0 }
          }
          return sayOk(value)
        },
        'branch/sync': () => { 已失败 = true; return sayFail(错误码, '真实网络错误') }
      }
    }, async (panel) => {
      await panel.flush()
      const mark = panel.router.mark()
      click(byAttr(panel.tree, 'data-dgp-sync-run', 'true')[0])
      await panel.flush()
      assert(panel.router.count('status', mark) > 0, '失败后仍读取工作区')
      assert(panel.router.count('roots/stats', mark) > 0, '失败后仍刷新汇总')
      eq(panel.router.count('branch/sync'), 1, '没有自动重试')
      eq(panel.router.count('branch/push') + panel.router.count('branch/pull'), 0, '没有降级裸推或快进拉取')
      const error = textOf(byAttr(panel.tree, 'data-dgp-sync-error', 'true')[0])
      if (错误码 === 'sync-conflict') {
        eq(error, '', '冲突状态提示取代过期的同步错误')
        assert(panel.fileRow('conflicted.js') !== null, '冲突文件必须出现在变更列表')
      } else if (错误码 === 'dirty-worktree') assert(error.includes('先提交'))
      else assert(error.includes('真实网络错误'))
      if (错误码 === 'sync-conflict') {
        eq(byAttr(panel.tree, 'data-dgp-sync-run', 'true').length, 0, '冲突时不给重复同步')
        assert(byAttr(panel.tree, 'data-dgp-resolve-run', 'true').length === 1)
      } else {
        click(byAttr(panel.tree, 'data-dgp-sync-run', 'true')[0])
        await panel.flush()
        eq(panel.router.count('branch/sync'), 2, '只有用户再次点击才重执行')
      }
    })
  })
}

test('首次提交成功但同步失败：保留提交成功结果，单独展示同步失败', async () => {
  let 已提交 = false
  await withPanel({
    storage: createFakeStorage(),
    routes: {
      'project/resolve': () => resolveOk([ROOT], PROJECT),
      status: () => sayOk({ ...statusWithSync(已提交 ? { state: 'ahead', ahead: 1, behind: 0 } : SYNC_NEVER), head: 已提交 ? 'abc1234' : null }),
      commit: () => { 已提交 = true; return sayOk({ head: 'abc1234', subject: 'initial commit' }) },
      'branch/sync': () => sayFail('git-auth-failed', '同步凭据失败')
    }
  }, async (panel) => {
    await panel.flush()
    byAttr(panel.tree, 'data-dgp-commit', 'input')[0].props.onChange({ target: { value: 'initial commit' } })
    await panel.flush()
    click(byAttr(panel.tree, 'data-dgp-commit', 'submit')[0])
    await panel.flush()
    eq(panel.router.count('commit'), 1)
    eq(panel.router.count('branch/sync'), 1)
    eq(panel.router.count('branch/push'), 0)
    const result = byAttr(panel.tree, 'data-dgp-commit', 'status')[0]
    eq(attr(result, 'data-tone'), 'info', '同步失败不把提交显示为失败')
    assert(textOf(result).includes('initial commit'))
    assert(textOf(byAttr(panel.tree, 'data-dgp-sync-error', 'true')[0]).includes('同步凭据失败'))
    eq(byAttr(panel.tree, 'data-dgp-commit', 'input')[0].props.value, '')
  })
})

/* ================================================================== */
/* Python：文件入口 → 保存门禁 → 显式环境 → pdb / stdin / 生命周期       */
/* 仅消费统一构建的 client.js；本套件不构建、不启动真实 Python。          */
/* ================================================================== */

const PYTHON_ENVIRONMENTS = [
  { id: 'venv-python', kind: 'venv', version: '3.12.7', path: PROJECT + '/.venv/Scripts/python.exe' },
  { id: 'system-python', kind: 'system', version: '3.13.1', path: 'C:/Python313/python.exe' }
]

function pythonRoutes(overrides = {}) {
  return {
    'project/resolve': () => resolveOk([ROOT], PROJECT),
    status: () => sayOk(statusThree()),
    'tree/list': () => sayOk({
      entries: ['main.py', 'other.py', 'UPPER.PY', 'notes.txt'].map((name) => ({ name, type: 'file' })),
      truncated: false
    }),
    'file/read': ({ path }) => sayOk({
      kind: 'text', text: 'print("hello")\n', size: 15, language: path.endsWith('.txt') ? 'text' : 'python',
      eol: 'lf', bom: false, hash: 'hash:' + path, lines: 1
    }),
    'file/write': () => sayOk({ size: 16, mtimeMs: 2, hash: 'hash:saved' }),
    'python/environments': () => sayOk({ environments: PYTHON_ENVIRONMENTS, selectedId: 'venv-python' }),
    'python/start': ({ mode, interpreterId }) => sayOk({
      id: 'python-task-1', mode, interpreter: PYTHON_ENVIRONMENTS.find((env) => env.id === interpreterId)
    }),
    'python/poll': () => new Promise(() => {}),
    'python/input': () => sayOk({}),
    'python/stop': () => sayOk({}),
    ...overrides
  }
}

async function openPythonFile(panel, path = 'main.py') {
  await panel.flush()
  const filesTab = panel.one((node) => hasClass(node, 'dgp-seg-btn') && textOf(node) === panel.t('mode.files'))
  assert(filesTab !== null, '找不到文件页签')
  click(filesTab)
  await panel.flush()
  const row = panel.fileRow(path)
  assert(row !== null, '找不到文件 ' + path)
  click(row)
  await panel.flush()
}

function pythonAction(panel, action) {
  const button = panel.one((node) => attr(node, 'data-action') === 'python-' + action)
  assert(button !== null, '找不到 Python 动作 ' + action)
  return button
}

function pythonEnvironment(panel) {
  const select = panel.one((node) => node.type === 'select' && hasClass(node, 'dgp-python-environment'))
  assert(select !== null, '找不到 Python 环境选择')
  return select
}

test('Python 入口：仅 .py（含大写扩展名）显示运行/调试，非 Python 不发现环境', async () => {
  await withPanel({ routes: pythonRoutes() }, async (panel) => {
    await openPythonFile(panel, 'notes.txt')
    eq(panel.class('dgp-python').length, 0, '普通文本不显示运行区')
    eq(panel.router.count('python/environments'), 0, '普通文本不触发环境发现')
    for (const path of ['main.py', 'UPPER.PY']) {
      click(panel.fileRow(path))
      await panel.flush()
      eq(panel.class('dgp-python').length, 1, '.py 显示一个运行区')
      for (const action of ['run', 'debug']) {
        const button = pythonAction(panel, action)
        eq(button.type, 'button', '原生按钮支持键盘')
        eq(button.props.disabled, false, '已加载环境的干净文件可启动')
        eq(button.props['aria-label'], panel.t('python.' + action), '图标按钮有明确无障碍名称')
      }
    }
    eq(panel.router.payloads('python/environments'), [
      { rootPath: PROJECT, path: 'main.py' }, { rootPath: PROJECT, path: 'UPPER.PY' }
    ], '发现环境使用工作区根和当前文件')
    click(panel.fileRow('notes.txt'))
    await panel.flush()
    eq(panel.class('dgp-python').length, 0, '切回非 Python 文件移除入口')
  })
})

test('Python 保存门禁：dirty 与保存中均阻止启动，保存后使用新 hash 和默认 venv', async () => {
  let finishSave
  await withPanel({ routes: pythonRoutes({
    'file/write': () => new Promise((resolve) => { finishSave = resolve })
  }) }, async (panel) => {
    await openPythonFile(panel)
    eq(pythonEnvironment(panel).props.value, 'venv-python', '采用宿主的 venv 优先默认值')
    panel.class('dgp-editor-input')[0].props.onChange({ target: { value: 'print("edited")\n' } })
    await panel.flush()
    for (const action of ['run', 'debug']) {
      eq(pythonAction(panel, action).props.disabled, true, 'dirty 禁止 ' + action)
      click(pythonAction(panel, action)) // 直接调用也必须由业务门禁拦住
    }
    await panel.flush()
    eq(panel.router.count('python/start'), 0, 'dirty 不发启动 RPC')
    assert(panel.text().includes(panel.t('python.saveFirst')), '说明先保存再运行')
    click(panel.one((node) => attr(node, 'data-action') === 'save'))
    await panel.flush()
    eq(panel.router.payloads('file/write')[0].expectedHash, 'hash:main.py', '保存仍使用原磁盘凭据')
    eq(pythonAction(panel, 'run').props.disabled, true, '保存未完成前不运行')
    click(pythonAction(panel, 'run'))
    await panel.flush()
    eq(panel.router.count('python/start'), 0, '保存中也不发启动 RPC')
    finishSave(sayOk({ size: 16, mtimeMs: 2, hash: 'hash:saved' }))
    await panel.flush()
    eq(pythonAction(panel, 'run').props.disabled, false, '保存完成可运行')
    click(pythonAction(panel, 'run'))
    await panel.flush()
    eq(panel.router.payloads('python/start'), [{
      rootPath: PROJECT, path: 'main.py', interpreterId: 'venv-python', mode: 'run', expectedHash: 'hash:saved'
    }], '运行只使用明确环境与最新保存 hash')
    eq(panel.router.all('python/start')[0].channel, CHANNEL, 'Python 也走标准 RPC 路由')
  })
})

test('Python 环境失败：保留显式系统选择，失败不自动换环境或重试，选择消失则要求人工处理', async () => {
  let environments = PYTHON_ENVIRONMENTS
  await withPanel({ routes: pythonRoutes({
    'python/environments': () => sayOk({ environments, selectedId: 'venv-python' }),
    'python/start': () => sayFail('python-start-failed', '所选解释器无法启动')
  }) }, async (panel) => {
    await openPythonFile(panel)
    const options = findAll(pythonEnvironment(panel), (node) => node.type === 'option').map(textOf).join(' ')
    assert(options.includes('3.12.7') && options.includes('3.13.1'), '环境展示版本')
    assert(options.includes(PYTHON_ENVIRONMENTS[0].path) && options.includes(PYTHON_ENVIRONMENTS[1].path), '环境展示完整路径')
    pythonEnvironment(panel).props.onChange({ target: { value: 'system-python' } })
    await panel.flush()
    click(pythonAction(panel, 'run'))
    await panel.flush()
    eq(panel.router.count('python/start'), 1, '失败无自动重试')
    eq(panel.router.payloads('python/start')[0].interpreterId, 'system-python', '只启动手选系统解释器')
    eq(pythonEnvironment(panel).props.value, 'system-python', '失败不切换 venv')
    assert(panel.class('dgp-python-error').some((node) => attr(node, 'role') === 'alert'), '错误可被播报')
    click(pythonAction(panel, 'refresh'))
    await panel.flush()
    eq(pythonEnvironment(panel).props.value, 'system-python', '刷新也保留显式选择')
    environments = [PYTHON_ENVIRONMENTS[0]]
    click(pythonAction(panel, 'refresh'))
    await panel.flush()
    eq(pythonEnvironment(panel).props.value, 'system-python', '解释器消失也不能悄悄回退')
    eq(pythonAction(panel, 'run').props.disabled, true, '失效选择阻止执行')
    assert(panel.text().includes(panel.t('python.selectionMissing')), '提示明确重选解释器')
    eq(panel.router.count('python/start'), 1, '环境发现不能自动启动')
  })
})

test('Python pdb：debug 模式、快捷命令、标准输入、stop 与退出输出全部使用同一任务', async () => {
  let finishPoll
  await withPanel({ routes: pythonRoutes({
    'python/poll': () => new Promise((resolve) => { finishPoll = resolve }),
    'python/stop': () => {
      finishPoll(sayOk({ output: 'final output\n', nextOffset: 13, state: 'exited', exitCode: 0 }))
      return sayOk({})
    }
  }) }, async (panel) => {
    await openPythonFile(panel)
    click(pythonAction(panel, 'debug'))
    await panel.flush()
    eq(panel.router.payloads('python/start')[0], {
      rootPath: PROJECT, path: 'main.py', interpreterId: 'venv-python', mode: 'debug', expectedHash: 'hash:main.py'
    }, 'pdb 走 debug 模式，非 DAP 会话')
    eq(panel.router.payloads('python/poll'), [{ rootPath: PROJECT, id: 'python-task-1', offset: 0 }], '首次从零偏移取输出')
    assert(panel.text().includes(panel.t('python.pdb')), '显示 pdb 命令帮助')
    eq(pythonEnvironment(panel).props.disabled, true, '运行中不能切解释器')
    eq(pythonAction(panel, 'run').props.disabled, true, '不并发运行第二任务')
    panel.one((node) => node.type === 'input' && attr(node, 'aria-label') === panel.t('python.input'))
      .props.onChange({ target: { value: '尚未发送的 pdb 命令' } })
    await panel.flush()
    for (const key of ['continue', 'next', 'step', 'return']) {
      const button = panel.one((node) => node.type === 'button' && textOf(node) === panel.t('python.' + key))
      click(button)
      await panel.flush()
      eq(panel.one((node) => node.type === 'input' && attr(node, 'aria-label') === panel.t('python.input')).props.value,
        '尚未发送的 pdb 命令', 'pdb 快捷按钮不能清掉尚未提交的输入')
    }
    const input = panel.one((node) => node.type === 'input' && attr(node, 'aria-label') === panel.t('python.input'))
    input.props.onChange({ target: { value: 'p value' } })
    await panel.flush()
    panel.class('dgp-python-input')[0].props.onSubmit({ preventDefault() {} })
    await panel.flush()
    eq(panel.router.payloads('python/input'), ['c\r', 'n\r', 's\r', 'r\r', 'p value\r'].map((data) => ({
      rootPath: PROJECT, id: 'python-task-1', data
    })), '快捷命令和输入均经同一任务 stdin，使用回车提交')
    eq(panel.one((node) => node.type === 'input' && attr(node, 'aria-label') === panel.t('python.input')).props.value, '', '成功提交后清空输入')
    click(pythonAction(panel, 'stop'))
    await panel.flush()
    eq(panel.router.payloads('python/stop'), [{ rootPath: PROJECT, id: 'python-task-1' }], '停止当前任务')
    assert(textOf(panel.class('dgp-python-output')[0]).includes('final output'), '停止仍读取最后输出')
    assert(panel.text().includes(panel.t('python.exited', { code: 0 })), '显示真实退出码')
    eq(pythonAction(panel, 'run').props.disabled, false, '退出后恢复运行入口')
    const sent = panel.router.count('python/input')
    panel.class('dgp-python-input')[0].props.onSubmit({ preventDefault() {} })
    await panel.flush()
    eq(panel.router.count('python/input'), sent, '已退出任务不能继续发送输入')
  })
})

test('Python 输入失败：保留用户输入与当前任务，不重启、不切解释器', async () => {
  await withPanel({ routes: pythonRoutes({
    'python/input': () => sayFail('python-input-failed', '标准输入写入失败')
  }) }, async (panel) => {
    await openPythonFile(panel)
    click(pythonAction(panel, 'run'))
    await panel.flush()
    panel.one((node) => node.type === 'input' && attr(node, 'aria-label') === panel.t('python.input'))
      .props.onChange({ target: { value: '保留这条输入' } })
    await panel.flush()
    panel.class('dgp-python-input')[0].props.onSubmit({ preventDefault() {} })
    await panel.flush()
    eq(panel.one((node) => node.type === 'input' && attr(node, 'aria-label') === panel.t('python.input')).props.value,
      '保留这条输入', '失败不丢失用户输入')
    eq(panel.router.count('python/input'), 1, '失败不自动重发')
    eq(panel.router.count('python/start'), 1, '失败不重启任务')
    eq(pythonEnvironment(panel).props.value, 'venv-python', '失败不切换解释器')
    assert(panel.class('dgp-python-error').length > 0, '失败就地可见')
    eq(pythonAction(panel, 'stop').props.disabled, false, '失败后仍可停止任务')
  })
})

test('Python 生命周期：切文件停止旧任务、取消旧 poll；启动未返回就切走也停止迟到任务', async () => {
  for (const lateStart of [false, true]) {
    let finishStart
    await withPanel({ routes: pythonRoutes(lateStart ? {
      'python/start': () => new Promise((resolve) => { finishStart = resolve })
    } : {}) }, async (panel) => {
      await openPythonFile(panel)
      click(pythonAction(panel, 'run'))
      await panel.flush()
      const polls = panel.router.all('python/poll')
      eq(polls.length, lateStart ? 0 : 1, '只有启动成功才 poll')
      click(panel.fileRow('notes.txt'))
      await panel.flush()
      eq(panel.class('dgp-python').length, 0, '切走后移除旧运行区')
      if (lateStart) {
        finishStart(sayOk({ id: 'late-task', mode: 'run', interpreter: PYTHON_ENVIRONMENTS[0] }))
        await panel.flush()
      } else eq(polls[0].aborted, true, '卸载取消旧 poll')
      eq(panel.router.payloads('python/stop'), [{ rootPath: PROJECT, id: lateStart ? 'late-task' : 'python-task-1' }], '切文件回收成功或迟到的进程')
      eq(panel.router.count('python/start'), 1, '切文件不自动重启')
    })
  }
})

let passed = 0
let failed = 0
let xfailed = 0

test('冲突编辑闭环：逐块采用、切文件保留草稿、保存后标记、清零后等待提交', async () => {
  let 已解决 = false
  let 正文 = '<<<<<<< HEAD\nours\n=======\ntheirs\n>>>>>>> incoming\n'
  let hash = 'h1'
  await withPanel({
    storage: createFakeStorage(),
    routes: {
      'project/resolve': () => resolveOk([ROOT], PROJECT),
      status: () => sayOk({ ...statusThree(), inProgress: 'merge',
        files: [file({ path: 'conflict.txt', conflicted: !已解决, staged: 已解决, status: 已解决 ? 'M' : 'U' }), file({ path: 'app.js', unstaged: true })],
        counts: { total: 2, conflicted: 已解决 ? 0 : 1, staged: 已解决 ? 1 : 0, unstaged: 1, untracked: 0 } }),
      'conflict/read': () => sayOk({ token: 'index1', sides: { base: { kind: 'text', text: 'base\n' }, ours: { kind: 'text', text: 'ours\n' }, theirs: { kind: 'text', text: 'theirs\n' } }, working: { kind: 'text', text: 正文, hash, eol: 'lf', bom: false } }),
      'file/write': (p) => { 正文 = p.text; hash = 'h2'; return sayOk({ hash }) },
      'conflict/resolve': () => { 已解决 = true; return sayOk({ resolved: true }) },
      diff: () => sayOk({ kind: 'text', hunks: [], stats: { adds: 0, dels: 0 } })
    }
  }, async (panel) => {
    const 动作 = (key) => byAttr(panel.tree, 'data-dgp-conflict-action', key)[0]
    await panel.flush()
    click(byAttr(panel.tree, 'data-dgp-resolve-run', 'true')[0])
    await panel.flush()
    assert(动作('resolve').props.disabled, '仍有标记时不能解决')
    eq(panel.router.count('diff'), 0, '冲突不调用普通 diff')
    click(动作('ours-0'))
    await panel.flush()
    assert(动作('resolve').props.disabled, '未保存不能解决')
    click(panel.fileRow('app.js'))
    await panel.flush()
    click(panel.fileRow('conflict.txt'))
    await panel.flush()
    const 编辑 = panel.one((node) => isHost(node) && node.type === 'textarea' && attr(node, 'name') === 'result')
    eq(编辑.props.value, 'ours\n', '切文件保留冲突草稿')
    click(动作('save'))
    await panel.flush()
    eq(panel.router.payloads('file/write')[0], { rootPath: PROJECT, path: 'conflict.txt', text: 'ours\n', expectedHash: 'h1', eol: 'lf', bom: false })
    eq(动作('resolve').props.disabled, false)
    click(动作('resolve'))
    await panel.flush()
    eq(panel.router.payloads('conflict/resolve'), [{ rootPath: PROJECT, path: 'conflict.txt', token: 'index1', expectedHash: 'h2' }])
    eq(panel.router.count('commit'), 0)
    eq(panel.router.count('branch/sync'), 0)
    assert(panel.text().includes('填写说明并提交以完成合并'))
    eq(byAttr(panel.tree, 'data-dgp-resolve-run', 'true').length, 0)
  })
})

for (const item of cases) {
  try {
    await item.fn()
    if (item.expect === 'fail') {
      failed += 1
      console.log('  XPASS ' + item.name)
      console.log('        这个用例本来预期失败（缺陷已修？）：' + (item.note ?? ''))
    } else {
      passed += 1
      console.log('  ok    ' + item.name)
    }
  } catch (error) {
    if (item.expect === 'fail') {
      xfailed += 1
      console.log('  xfail ' + item.name)
      console.log('        已知缺陷：' + (item.note ?? ''))
      console.log('        未通过断言：' + (error && error.message ? error.message : String(error)).split('\n')[0])
    } else {
      failed += 1
      console.log('  FAIL  ' + item.name)
      console.log('        ' + (error && error.message ? error.message : String(error)))
      // 渲染类失败只有一句「无法渲染的节点」时根本没法定位：需要堆栈就开这个开关
      if (process.env.DGP_TEST_STACK === '1' && error && typeof error.stack === 'string') {
        console.log(String(error.stack).split('\n').slice(1, 7).join('\n'))
      }
    }
  }
}

console.log('')
if (failed > 0) {
  console.error(failed + ' failed, ' + passed + ' passed, ' + xfailed + ' xfailed')
  process.exit(1)
}
console.log(passed + ' passed' + (xfailed > 0 ? ', ' + xfailed + ' xfail（已记录 src 缺陷）' : ''))
