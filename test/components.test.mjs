/**
 * test/components.test.mjs —— 组件级渲染冒烟（不需要浏览器）
 *
 * 通过产物上的 `__modules` 测试钩子直接取组件模块，用假 react 渲染成宿主元素树，
 * 断言关键 DOM 结构。这是没有浏览器时对 DiffView / FileView / ChangesList /
 * FileTree / States / RootPicker 唯一的结构性验证。
 *
 * 运行：node test/components.test.mjs   （需先 node build/build-client.mjs）
 */
import { readFile } from 'node:fs/promises'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const HERE = path.dirname(fileURLToPath(import.meta.url))
const PLUGIN_DIR = path.resolve(HERE, '..')
const BUNDLE_PATH = path.join(PLUGIN_DIR, 'client.js')

let passed = 0
const failures = []

function test(name, fn) {
  try {
    fn()
    passed += 1
    console.log('  ok   ' + name)
  } catch (error) {
    failures.push({ name, error })
    console.log('  FAIL ' + name + '\n       ' + (error && error.message ? error.message : error))
  }
}

function assert(condition, message) {
  if (!condition) throw new Error(message ?? 'assertion failed')
}

function eq(actual, expected, message) {
  const a = JSON.stringify(actual)
  const b = JSON.stringify(expected)
  if (a !== b) throw new Error((message ?? 'eq') + ': expected ' + b + ', got ' + a)
}

/* ------------------------------- 假 react ------------------------------- */

function createFakeReact() {
  let frame = null

  function createElement(type, props, ...children) {
    const flat = children.flat(Infinity).filter((child) => child !== null && child !== undefined && child !== false && child !== true)
    return { $$el: true, type, props: props ?? {}, children: flat }
  }

  function hook(slot) {
    if (frame === null) throw new Error('hook 在组件外被调用')
    const index = frame.cursor
    frame.cursor += 1
    if (frame.slots.length <= index) frame.slots[index] = slot()
    return [frame.slots[index], index]
  }

  function useState(initial) {
    const [value, index] = hook(() => (typeof initial === 'function' ? initial() : initial))
    const setter = (next) => {
      frame.slots[index] = typeof next === 'function' ? next(frame.slots[index]) : next
    }
    return [value, setter]
  }

  function render(node) {
    if (node === null || node === undefined || node === false || node === true) return null
    if (Array.isArray(node)) return node.map(render).filter((child) => child !== null)
    if (typeof node === 'string' || typeof node === 'number') return String(node)
    if (node.$$el !== true) return null
    const props = { ...node.props, children: node.children }
    if (typeof node.type === 'function' && node.type.prototype !== undefined && node.type.prototype.isReactComponent === true) {
      return render(new node.type(props).render())
    }
    if (typeof node.type === 'function') {
      const previous = frame
      frame = { slots: [], cursor: 0 }
      try {
        return render(node.type(props))
      } finally {
        frame = previous
      }
    }
    return { $$host: true, type: node.type, props: node.props, children: node.children.map(render).filter((child) => child !== null) }
  }

  /** 类组件基类：插件唯一的类组件是面板入口的渲染错误边界（见 GitPanelSurface.js）。 */
  class Component {
    constructor(props) {
      this.props = props
      this.state = {}
    }
  }
  Component.prototype.isReactComponent = true

  return { createElement, Fragment: 'Fragment', Component, useState, useRef: (v) => ({ current: v }), useMemo: (fn) => fn(), useCallback: (fn) => fn, useEffect: () => {}, useLayoutEffect: () => {}, render }
}

function collect(node, predicate, out = []) {
  if (node === null || node === undefined) return out
  if (Array.isArray(node)) {
    for (const child of node) collect(child, predicate, out)
    return out
  }
  if (node.$$host === true) {
    if (predicate(node)) out.push(node)
    for (const child of node.children) collect(child, predicate, out)
  }
  return out
}

function textOf(node) {
  if (node === null || node === undefined) return ''
  if (typeof node === 'string') return node
  if (Array.isArray(node)) return node.map(textOf).join('')
  if (node.$$host === true) return node.children.map(textOf).join('')
  return ''
}

function classOf(node) {
  const value = node && node.props ? node.props.className : undefined
  return typeof value === 'string' ? value : ''
}

/* --------------------------- 装载产物 + 假 ctx --------------------------- */

const bundle = await readFile(BUNDLE_PATH, 'utf8')
const fakeReact = createFakeReact()
let factory = null
const fakeDocument = {
  styleSheets: [],
  appended: [],
  head: {
    appendChild(node) {
      this.children = this.children ?? []
      this.children.push(node)
      fakeDocument.appended.push(node)
      return node
    }
  },
  getElementById() {
    return null
  },
  createElement(tag) {
    return { tagName: String(tag).toUpperCase(), id: '', textContent: '' }
  },
  visibilityState: 'visible',
  hasFocus: () => true,
  addEventListener() {},
  removeEventListener() {},
  body: { style: {} }
}

const fakeWindow = {
  __ModuleLoader__: {
    load(definition) {
      factory = definition.factory
    }
  },
  addEventListener() {},
  removeEventListener() {},
  innerWidth: 1280,
  innerHeight: 800,
  setTimeout,
  clearTimeout,
  setInterval: () => 0,
  clearInterval: () => {}
}

const fakeRequire = (id) => {
  if (id === 'react') return fakeReact
  throw new Error('missed the module table: ' + id)
}

const loader = new Function('window', 'document', 'setTimeout', 'clearTimeout', 'setInterval', 'clearInterval', 'require', 'localStorage',
  'return (function(){ ' + bundle + ' })()')
loader(fakeWindow, fakeDocument, setTimeout, clearTimeout, () => 0, () => {}, fakeRequire, undefined)

const exportsObject = factory(fakeRequire)
const loadModule = (id) => exportsObject.__modules(id)
const renderComponent = (component, props) => fakeReact.render(fakeReact.createElement(component, props))
const tKey = (key, params) => (params === undefined ? key : key + JSON.stringify(params))

const statusFixture = {
  repoRoot: 'C:/work/project',
  branch: 'main',
  head: 'abc1234',
  detached: false,
  upstream: 'origin/main',
  ahead: 1,
  behind: 0,
  files: [
    { path: 'src/app.js', status: 'M', staged: false, unstaged: true, untracked: false, conflicted: false, adds: 3, dels: 1, binary: false },
    { path: 'src/util.ts', status: 'M', staged: true, unstaged: false, untracked: false, conflicted: false, adds: 2, dels: 0, binary: false },
    { path: 'src/both.js', status: 'M', staged: true, unstaged: true, untracked: false, conflicted: false, adds: 1, dels: 1, binary: false },
    { path: 'docs/new.md', status: 'A', staged: true, unstaged: false, untracked: false, conflicted: false, adds: 9, dels: 0, binary: false },
    { path: 'src/gone.txt', status: 'D', staged: false, unstaged: true, untracked: false, conflicted: false, adds: 0, dels: 4, binary: false },
    { path: 'notes/todo.md', status: '?', staged: false, unstaged: false, untracked: true, conflicted: false, adds: 0, dels: 0, binary: false },
    { path: 'README.md', status: 'M', staged: false, unstaged: true, untracked: false, conflicted: false, adds: 1, dels: 0, binary: false }
  ],
  counts: { total: 7, staged: 3, unstaged: 3, untracked: 1, conflicted: 0 },
  truncated: false
}

const diffFixture = {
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

/* --------------------------------- 用例 --------------------------------- */

test('Icon：统一 24 网格 / 2px 描边，size 只缩放，未知名字直接抛错', () => {
  const { Icon } = loadModule('./ui/Icon.js')
  const big = renderComponent(Icon, { name: 'git-branch', size: 24 })
  const root = collect(big, (node) => node.$$host === true && node.type === 'svg')[0]
  assert(root !== undefined, '应渲染 svg')
  eq(root.props.viewBox, '0 0 24 24', '统一 24 网格')
  eq(root.props.width, 24)
  eq(root.props.height, 24)
  eq(root.props.strokeWidth, 2, '统一 2px 描边')
  eq(root.props.strokeLinecap, 'round', '统一圆角端点')
  assert(root.children.length >= 1, '至少有一条 path')

  const small = renderComponent(Icon, { name: 'check', size: 14 })
  const smallRoot = collect(small, (node) => node.$$host === true && node.type === 'svg')[0]
  eq(smallRoot.props.width, 14, '小尺寸只改宽高')
  eq(smallRoot.props.viewBox, '0 0 24 24', '几何不随尺寸变')

  const dots = renderComponent(Icon, { name: 'more', size: 16 })
  const dotRoot = collect(dots, (node) => node.$$host === true && node.type === 'svg')[0]
  eq(dotRoot.props.fill, 'currentColor', '更多按钮是实心点')
  eq(dotRoot.children.length, 3, '三个点')

  let threw = false
  try { renderComponent(Icon, { name: 'not-an-icon' }) } catch { threw = true }
  assert(threw, '未知图标必须抛错，不能静默回落')
})

test('DiffView（统一视图）：行 / 状态字母 / 计数都在', () => {
  const { DiffView } = loadModule('./components/DiffView.js')
  const tree = renderComponent(DiffView, {
    diff: diffFixture, loading: false, error: null, path: 'src/app.js',
    entry: statusFixture.files[0], view: 'unified', wrap: false, onRetry: () => {}, t: tKey
  })
  eq(collect(tree, (node) => classOf(node).split(' ').includes('dgp-viewer')).length, 1, '.dgp-viewer')
  const rows = collect(tree, (node) => node.$$host === true && node.props['data-kind'] !== undefined && classOf(node).includes('dgp-diff-row'))
  assert(rows.length >= 5, 'diff 行太少：' + rows.length)
  const kinds = rows.map((row) => row.props['data-kind'])
  assert(kinds.includes('add') && kinds.includes('del') && kinds.includes('ctx'), '缺行类型: ' + kinds.join(','))
  assert(collect(tree, (node) => classOf(node).includes('dgp-diff-mark')).length > 0, '缺少词级高亮 mark')
  assert(textOf(tree).includes('const c = 4'), '缺少行内容')
})

test('DiffView（并排视图）：两列', () => {
  const { DiffView } = loadModule('./components/DiffView.js')
  const tree = renderComponent(DiffView, {
    diff: diffFixture, loading: false, error: null, path: 'src/app.js',
    entry: statusFixture.files[0], view: 'split', wrap: false, onRetry: () => {}, t: tKey
  })
  eq(collect(tree, (node) => classOf(node).split(' ').includes('dgp-diff-columns')).length, 1, '.dgp-diff-columns')
  eq(collect(tree, (node) => classOf(node).split(' ').includes('dgp-diff-col')).length, 2, '并排应有两列')
})

test('DiffView：各种 kind 不崩', () => {
  const { DiffView } = loadModule('./components/DiffView.js')
  for (const kind of ['binary', 'oversized', 'empty', 'submodule', 'deleted', 'directory', 'error']) {
    const tree = renderComponent(DiffView, {
      diff: { kind, hunks: [], stats: { adds: 0, dels: 0 } }, loading: false, error: null,
      path: 'x.bin', entry: statusFixture.files[0], view: 'unified', wrap: false, onRetry: () => {}, t: tKey
    })
    assert(tree !== null, kind + ' 渲染为 null')
  }
})

test('FileEditor：文本 → textarea + 行号列', () => {
  const { FileEditor } = loadModule('./components/FileEditor.js')
  const tree = renderComponent(FileEditor, {
    record: { kind: 'text', text: 'const a = 1\nconst b = 2\n', size: 24, language: 'javascript', lines: 2, hash: 'h1', bom: false, eol: 'lf' },
    text: 'const a = 1\nconst b = 2\n',
    loading: false, error: null, path: 'src/app.js', wrap: false,
    dirty: false, busy: false, conflict: null, savedAt: 0, saveError: null,
    onChange: () => {}, onSave: () => {}, onReload: () => {}, onOverwrite: () => {}, onRetry: () => {}, t: tKey
  })
  const areas = collect(tree, (node) => node.$$host === true && node.type === 'textarea')
  eq(areas.length, 1, '应有一个 textarea')
  eq(areas[0].props.value, 'const a = 1\nconst b = 2\n', 'textarea 内容来自 text prop')
  eq(areas[0].props['data-role'], 'editor', 'data-role')
  eq(areas[0].props.spellCheck, false, '应关闭拼写检查')
  const lns = collect(tree, (node) => classOf(node).split(' ').includes('dgp-editor-ln'))
  eq(lns.map(textOf), ['1', '2'], '行号列')
  const save = collect(tree, (node) => node.$$host === true && node.props['data-action'] === 'save')
  eq(save.length, 1, '应有保存按钮')
  eq(save[0].props.disabled, true, '不脏时保存按钮应禁用')
})

test('FileEditor：脏 / 保存中 / 冲突 / 刚保存 的状态呈现', () => {
  const { FileEditor } = loadModule('./components/FileEditor.js')
  const base = {
    record: { kind: 'text', text: 'a\n', size: 2, language: 'text', lines: 1, hash: 'h1', bom: false, eol: 'lf' },
    text: 'a\nb\n', loading: false, error: null, path: 'x.txt', wrap: false,
    busy: false, savedAt: 0, saveError: null,
    onChange: () => {}, onSave: () => {}, onReload: () => {}, onOverwrite: () => {}, onRetry: () => {}, t: tKey
  }
  // 有未保存改动：脏点 + 保存按钮可用
  const dirtyTree = renderComponent(FileEditor, { ...base, dirty: true, conflict: null })
  assert(collect(dirtyTree, (node) => node.props['data-dirty'] === 'true').length >= 1, '缺少未保存标记')
  eq(collect(dirtyTree, (node) => node.props['data-action'] === 'save')[0].props.disabled, false, '脏时保存应可点')

  // 冲突：出现冲突条与两个动作
  const conflictTree = renderComponent(FileEditor, { ...base, dirty: true, conflict: { path: 'x.txt' } })
  eq(collect(conflictTree, (node) => node.props['data-conflict'] === 'true').length, 1, '缺少冲突条')
  assert(collect(conflictTree, (node) => node.props['data-action'] === 'reload').length === 1, '缺少重新加载')
  assert(collect(conflictTree, (node) => node.props['data-action'] === 'overwrite').length === 1, '缺少覆盖保存')

  // 刚保存过：显示已保存时刻（tKey 会带上插值参数）
  const savedTree = renderComponent(FileEditor, { ...base, dirty: false, conflict: null, savedAt: Date.now() })
  assert(/editor\.saved\{"time":"\d{2}:\d{2}:\d{2}"\}/.test(textOf(savedTree)), '应显示已保存时刻，实际: ' + textOf(savedTree).slice(0, 160))
})

test('FileEditor：不可编辑的读取结果不出现输入框', () => {
  const { FileEditor } = loadModule('./components/FileEditor.js')
  const base = {
    text: null, loading: false, error: null, path: 'a.bin', wrap: false,
    dirty: false, busy: false, conflict: null, savedAt: 0, saveError: null,
    onChange: () => {}, onSave: () => {}, onReload: () => {}, onOverwrite: () => {}, onRetry: () => {}, t: tKey
  }
  for (const kind of ['binary', 'oversized', 'missing', 'directory', 'other', 'error']) {
    const tree = renderComponent(FileEditor, { ...base, record: { kind, size: 10, message: 'm' } })
    assert(tree !== null, kind + ' 渲染为 null')
    eq(collect(tree, (node) => node.$$host === true && node.type === 'textarea').length, 0, kind + ' 不应出现输入框')
  }
})

test('FileEditor：wrap 开启时不画行号（避免与折行错位）', () => {
  const { FileEditor } = loadModule('./components/FileEditor.js')
  const record = { kind: 'text', text: 'a\nb\nc\n', size: 6, language: 'text', lines: 3, hash: 'h', bom: false, eol: 'lf' }
  const props = {
    record, text: record.text, loading: false, error: null, path: 'x.txt',
    dirty: false, busy: false, conflict: null, savedAt: 0, saveError: null,
    onChange: () => {}, onSave: () => {}, onReload: () => {}, onOverwrite: () => {}, onRetry: () => {}, t: tKey
  }
  const wrapped = renderComponent(FileEditor, { ...props, wrap: true })
  eq(collect(wrapped, (node) => classOf(node).split(' ').includes('dgp-editor-ln')).length, 0, 'wrap 时不应有行号')
  const plain = renderComponent(FileEditor, { ...props, wrap: false })
  eq(collect(plain, (node) => classOf(node).split(' ').includes('dgp-editor-ln')).length, 3, '不 wrap 时应有三行行号')
})
test('SettingsView：思考默认关闭，开启后只展示模型支持的非 off 档位', () => {
  const { SettingsView } = loadModule('./components/SettingsView.js')
  const changes = []
  const base = {
    models: [{ ref: 'p/m', providerLabel: 'P', modelLabel: 'M', reasoning: {
      supported: true, toggleable: true, efforts: [{ id: 'off', name: 'Off' }, { id: 'low', name: 'Low' }, { id: 'high', name: 'High' }]
    } }], commitModel: 'p/m',
    reviewModel: null, commitThinking: false, commitReasoningEffort: null,
    accounts: [], providers: [], accountsBusy: false, accountsError: null, accountsNotice: null,
    loading: false, error: null, saved: false, changesView: 'list', untrackedMode: 'merge', postCommitPush: true,
    t: tKey, onChangeCommitThinking: (patch) => changes.push(patch)
  }
  const control = (tree, key) => collect(tree, (node) => node.props['data-dgp-settings'] === key)[0]
  const off = renderComponent(SettingsView, base)
  eq(control(off, 'commit-thinking').props.value, 'off')
  eq(control(off, 'commit-reasoning-effort'), undefined)
  control(off, 'commit-thinking').props.onChange({ target: { value: 'on' } })
  eq(changes[0], { commitThinking: true })
  const on = renderComponent(SettingsView, { ...base, commitThinking: true, commitReasoningEffort: 'high' })
  const effort = control(on, 'commit-reasoning-effort')
  eq(effort.props.value, 'high')
  eq(collect(effort, (node) => node.type === 'option').map((node) => node.props.value), ['', 'low', 'high'])
  effort.props.onChange({ target: { value: 'low' } })
  eq(changes[1], { commitReasoningEffort: 'low' })
  eq(control(renderComponent(SettingsView, { ...base, models: [] }), 'commit-thinking').props.disabled, true)
})

test('ChangesList：默认合并未跟踪，分开模式四组齐全 + 数据钩子', () => {
  const { ChangesList } = loadModule('./components/ChangesList.js')
  const base = {
    status: statusFixture, loading: false, error: null, selectedPath: 'README.md',
    onSelect: () => {}, filter: '', onFilterChange: () => {}, collapsedGroups: {}, onToggleGroup: () => {}, t: tKey
  }
  const tree = renderComponent(ChangesList, base)
  const keys = collect(tree, (node) => node.$$host === true && node.props['data-dgp-group'] !== undefined).map((node) => node.props['data-dgp-group'])
  for (const group of ['staged', 'unstaged']) assert(keys.includes(group), '缺少分组 ' + group)
  assert(!keys.includes('untracked'), '默认（合并）不应出现「未跟踪」组')

  const separate = renderComponent(ChangesList, { ...base, untrackedMode: 'separate' })
  const separateKeys = collect(separate, (node) => node.$$host === true && node.props['data-dgp-group'] !== undefined).map((node) => node.props['data-dgp-group'])
  for (const group of ['staged', 'unstaged', 'untracked']) assert(separateKeys.includes(group), '分开模式缺少分组 ' + group)
  const paths = collect(tree, (node) => node.$$host === true && typeof node.props['data-dgp-path'] === 'string').map((node) => node.props['data-dgp-path'])
  assert(paths.length > 0, '没有 data-dgp-path 钩子')
  assert(collect(tree, (node) => node.$$host === true && node.props['data-active'] === 'true').length >= 1, '缺少选中态')
})

test('ChangesList：分组显示准确增删行数，保留零值和四位数字', () => {
  const { ChangesList } = loadModule('./components/ChangesList.js')
  const tree = renderComponent(ChangesList, {
    status: { files: [{ path: 'both.txt', staged: true, unstaged: true, adds: 1235, dels: 2,
      stagedStats: { adds: 1234, dels: 2 }, unstagedStats: { adds: 1, dels: 0 } }] },
    onSelect: () => {}, collapsedGroups: {}, onToggleGroup: () => {},
    t: (key, values) => (key === 'viewer.adds' ? '+' : key === 'viewer.dels' ? '−' : key) + (values?.count ?? '')
  })
  const groups = collect(tree, (node) => node.props['data-dgp-group'] !== undefined)
  const counts = (group) => collect(group, (node) => ['dgp-add', 'dgp-del'].includes(classOf(node))).map(textOf)
  eq(counts(groups.find((node) => node.props['data-dgp-group'] === 'staged')), ['+1234', '−2'])
  eq(counts(groups.find((node) => node.props['data-dgp-group'] === 'unstaged')), ['+1', '−0'])
})

test('ChangesList：空工作区 / 加载中 / 报错', () => {
  const { ChangesList } = loadModule('./components/ChangesList.js')
  const base = { onSelect: () => {}, filter: '', onFilterChange: () => {}, collapsedGroups: {}, onToggleGroup: () => {}, t: tKey }
  const clean = renderComponent(ChangesList, { ...base, status: { ...statusFixture, files: [], counts: { total: 0, staged: 0, unstaged: 0, untracked: 0, conflicted: 0 } }, loading: false, selectedPath: null })
  assert(textOf(clean).includes('status.clean'), '空工作区文案缺失')
  assert(renderComponent(ChangesList, { ...base, status: null, loading: true, selectedPath: null }) !== null, '加载态渲染为 null')
  assert(textOf(renderComponent(ChangesList, { ...base, status: null, loading: false, selectedPath: null })).includes('status.noRoots'), '没有 status 时给空态')
})

test('ChangesList：行尾按钮按分组给出「退回 + 暂存」/「取消暂存」，冲突行没有', () => {
  const { ChangesList } = loadModule('./components/ChangesList.js')
  const staged = []
  // 每个分组一个根级文件：目录默认折叠，放进子目录就看不到行尾按钮
  const flat = {
    ...statusFixture,
    files: [
      { path: 'staged.js', status: 'M', staged: true, unstaged: false, untracked: false, conflicted: false, adds: 1, dels: 0 },
      { path: 'work.js', status: 'M', staged: false, unstaged: true, untracked: false, conflicted: false, adds: 1, dels: 0 },
      { path: 'new.js', status: '?', staged: false, unstaged: false, untracked: true, conflicted: false, adds: 0, dels: 0 },
      { path: 'both.js', status: 'U', staged: false, unstaged: false, untracked: false, conflicted: true, adds: 0, dels: 0 }
    ]
  }
  const tree = renderComponent(ChangesList, {
    status: flat, loading: false, error: null, selectedPath: null,
    // 这个用例要看三个可操作分组各自的按钮，用分开模式
    untrackedMode: 'separate',
    onSelect: () => {}, filter: '', onFilterChange: () => {}, collapsedGroups: {}, onToggleGroup: () => {},
    pendingPath: 'work.js',
    onStage: (path, action) => staged.push({ path, action }),
    onDiscard: () => {},
    onStageGroup: () => {},
    t: tKey
  })
  const actions = collect(tree, (node) => node.$$host === true && node.type === 'button' && node.props['data-dgp-action'] !== undefined)
  const byGroup = (key) => {
    const group = collect(tree, (node) => node.$$host === true && node.props['data-dgp-group'] === key)[0]
    return collect(group, (node) => node.$$host === true && node.type === 'button' && node.props['data-dgp-action'] !== undefined)
  }
  const kindsOf = (nodes) => nodes.map((node) => node.props['data-dgp-action'])
  const stagedButtons = byGroup('staged')
  const unstagedButtons = byGroup('unstaged')
  const untrackedButtons = byGroup('untracked')
  // 未暂存 / 未跟踪的那一行有两个动作：退回（↶）与暂存（+）；已暂存那一行只有取消暂存
  eq(kindsOf(stagedButtons), ['unstage'], '已暂存行只有取消暂存')
  eq(kindsOf(unstagedButtons), ['discard', 'stage'], '未暂存行：退回 + 暂存')
  eq(kindsOf(untrackedButtons), ['discard', 'stage'], '未跟踪行：退回（= 删除）+ 暂存')
  eq(byGroup('conflicted').length, 0, '冲突行不应有按钮（退回会抹掉冲突标记）')
  // 退回的种类由「这个文件有没有 HEAD 版本」决定，不是由分组决定
  eq(unstagedButtons[0].props['data-dgp-discard-kind'], 'revert', '已跟踪的退回 = 工作区回到索引')
  eq(untrackedButtons[0].props['data-dgp-discard-kind'], 'delete', '未跟踪的退回 = 删除文件')
  eq(actions.length, stagedButtons.length + unstagedButtons.length + untrackedButtons.length, '按钮数应等于三个可操作分组之和')
  const groupAction = (key) => {
    const group = collect(tree, (node) => node.$$host === true && node.props['data-dgp-group'] === key)[0]
    return collect(group, (node) => node.$$host === true && node.props['data-dgp-group-action'] !== undefined)
  }
  eq(groupAction('staged')[0].props['data-dgp-group-action'], 'unstage', '已暂存组头是全部取消暂存')
  eq(groupAction('unstaged')[0].props['data-dgp-group-action'], 'stage-unstaged', '未暂存组头是全部暂存')
  eq(groupAction('untracked')[0].props['data-dgp-group-action'], 'stage-untracked', '未跟踪组头是全部暂存')
  eq(groupAction('conflicted').length, 0, '冲突组头没有批量按钮')

  // 点按钮只触发暂存，不冒泡成选中
  stagedButtons[0].props.onClick({ preventDefault() {}, stopPropagation() {} })
  eq(staged.length, 1, '应回调一次')
  eq(staged[0].action, 'unstage', '已暂存行的动作')

  const busy = actions.find((node) => node.props.disabled === true)
  assert(busy !== undefined, 'pendingPath 对应的按钮应禁用')
  eq(busy.props['data-busy'], 'true', '忙状态钩子')
})

test('ChangesList：行尾动作在行容器内，与行共享同一块高亮背景', () => {
  const { ChangesList } = loadModule('./components/ChangesList.js')
  const flat = {
    ...statusFixture,
    files: [
      { path: 'work.js', status: 'M', staged: false, unstaged: true, untracked: false, conflicted: false, adds: 1, dels: 0 }
    ]
  }
  const tree = renderComponent(ChangesList, {
    status: flat, loading: false, error: null, selectedPath: 'work.js',
    untrackedMode: 'merge',
    onSelect: () => {}, filter: '', collapsedGroups: {}, onToggleGroup: () => {},
    pendingPath: null,
    onStage: () => {}, onDiscard: () => {}, onStageGroup: () => {},
    t: tKey
  })
  const wraps = collect(tree, (node) => node.$$host === true && classOf(node).split(' ').includes('dgp-change-row'))
  eq(wraps.length, 1, '未暂存行应有一个变更行容器')
  const wrap = wraps[0]
  // 高亮画在这个容器上（悬停 / 选中 / 键盘游标三种状态），所以行按钮与两个动作必须在同一个容器里
  eq(collect(wrap, (node) => node.$$host === true && node.props['data-dgp-path'] !== undefined).length, 1,
    '行按钮在容器里')
  eq(collect(wrap, (node) => node.$$host === true && node.props['data-dgp-action'] !== undefined).length, 2,
    '退回与暂存两个动作也在同一个容器里')
})

test('输入框自动高度：夹在最小与最大之间，往上取整避免最后一行被截', () => {
  const { clampHeight } = loadModule('./ui/useAutoGrow.js')
  const { COMMIT_INPUT_MIN_HEIGHT, COMMIT_INPUT_MAX_HEIGHT } = loadModule('./components/CommitBox.js')
  eq(clampHeight(0, COMMIT_INPUT_MIN_HEIGHT, COMMIT_INPUT_MAX_HEIGHT), COMMIT_INPUT_MIN_HEIGHT, '空内容按最小高度')
  eq(clampHeight(72.4, COMMIT_INPUT_MIN_HEIGHT, COMMIT_INPUT_MAX_HEIGHT), 73, '往上取整')
  eq(clampHeight(COMMIT_INPUT_MAX_HEIGHT + 200, COMMIT_INPUT_MIN_HEIGHT, COMMIT_INPUT_MAX_HEIGHT), COMMIT_INPUT_MAX_HEIGHT, '超过上限就封顶（改为内部滚动）')
})

test('CommitBox：状态只占一行，按 结果 > 生成中 > 提交中 > 原因 取一个显示', () => {
  const { CommitBox } = loadModule('./components/CommitBox.js')
  const byMark = (tree, mark) => collect(tree, (node) => node.$$host === true && node.props['data-dgp-commit'] === mark)[0] ?? null
  const status = (tree) => byMark(tree, 'status')
  const base = {
    message: 'feat: x', stagedCount: 1, changeCount: 1, busy: false, generating: false, elapsedMs: 0, note: null,
    onChange: () => {}, onCommit: () => {}, onGenerate: () => {}, t: tKey
  }

  // 就绪：没有状态行，提交可用
  const ready = renderComponent(CommitBox, base)
  eq(status(ready), null, '就绪时状态行不占位')
  eq(byMark(ready, 'submit').props.disabled, false, '就绪可提交')

  // 完全没有改动：说清原因，而不是无声禁用
  const noChanges = renderComponent(CommitBox, { ...base, stagedCount: 0, changeCount: 0 })
  eq(status(noChanges).props['data-kind'], 'hint', '没有改动时给提示')
  eq(textOf(status(noChanges)), 'commit.hintNoChanges', '提示内容')
  eq(byMark(noChanges, 'submit').props.disabled, true, '没有改动时不可提交')

  // 有改动但都没暂存：仍然可以提交（提交时会先暂存全部），提示说明会发生什么
  const unstagedOnly = renderComponent(CommitBox, { ...base, stagedCount: 0, changeCount: 2 })
  eq(textOf(status(unstagedOnly)), 'commit.hintStageAll', '未暂存时的说明')
  eq(byMark(unstagedOnly, 'submit').props.disabled, false, '只有未暂存改动也能提交')

  // 有改动但没写说明
  const noMessage = renderComponent(CommitBox, { ...base, message: '   ' })
  eq(textOf(status(noMessage)), 'commit.hintNoMessage', '缺说明时的提示')
  eq(byMark(noMessage, 'submit'), null, '没有说明时不渲染提交按钮')

  // 生成中：转圈 + 已等待秒数，提交禁用
  const generating = renderComponent(CommitBox, { ...base, generating: true, elapsedMs: 3200 })
  eq(status(generating).props['data-kind'], 'progress', '生成中给进度')
  assert(textOf(status(generating)).includes('3.2'), '应显示已等待秒数，实际：' + textOf(status(generating)))
  eq(collect(generating, (node) => node.$$host === true && classOf(node).split(' ').includes('dgp-spinner')).length, 2,
    '生成按钮与状态行各有一个转圈')
  eq(byMark(generating, 'submit').props.disabled, true, '生成中禁止提交')
  eq(byMark(generating, 'input').props.disabled, true, '生成中输入框也要禁用，避免结果覆盖刚打的字')

  // 提交中
  const committing = renderComponent(CommitBox, { ...base, busy: true })
  eq(textOf(status(committing)), 'commit.submitting', '提交中显示进度文案')

  // 结果优先于其它状态
  const done = renderComponent(CommitBox, {
    ...base, message: '', stagedCount: 0, changeCount: 0, note: { tone: 'info', text: '已提交 abc1234 · feat: x' }
  })
  eq(status(done).props['data-kind'], 'note', '结果优先显示')
  eq(status(done).props['data-tone'], 'info', '结果色调')
  eq(textOf(status(done)), '已提交 abc1234 · feat: x')

  const failed = renderComponent(CommitBox, { ...base, note: { tone: 'error', text: '额度不足' } })
  eq(status(failed).props['data-tone'], 'error', '错误色调')
})

test('RepoList：列出全部仓库、当前仓库高亮、外部仓库可移除、折叠后不渲染行', () => {
  const { RepoList } = loadModule('./components/RepoList.js')
  const roots = [
    { id: 'r1', name: 'project', path: 'C:/work/project', kind: 'primary', isGit: true, branch: 'main' },
    { id: 'r2', name: 'web', path: 'C:/work/project/web', kind: 'discovered', isGit: true, branch: 'dev' },
    { id: 'r3', name: 'ext', path: 'D:/ext', kind: 'extra', isGit: true, branch: null }
  ]
  const picked = []
  const removed = []
  const base = {
    roots,
    activeRootId: 'r2',
    open: true,
    stats: {},
    onToggleOpen: () => {},
    onSelect: (root) => picked.push(root.id),
    onRemove: (root) => removed.push(root.id),
    onHide: () => Promise.resolve(),
    onUnhide: () => Promise.resolve(),
    onAdd: () => Promise.resolve(),
    onLoadBranches: () => Promise.resolve({ branches: [], current: null, state: { head: null, detached: false, unborn: true, inProgress: null, dirty: { total: 0, staged: 0, unstaged: 0, untracked: 0, conflicted: 0 } } }),
    onSwitchBranch: () => Promise.resolve(),
    onTrackBranch: () => Promise.resolve(),
    onPullBranch: () => Promise.resolve(),
    onFetchBranches: () => Promise.resolve({ branches: [], current: null, state: { head: null, detached: false, unborn: true, inProgress: null, dirty: { total: 0, staged: 0, unstaged: 0, untracked: 0, conflicted: 0 } } }),
    onCreateBranch: () => Promise.resolve(),
    t: tKey
  }
  const tree = renderComponent(RepoList, base)
  const rows = collect(tree, (node) => node.$$host === true && node.props['data-dgp-repo'] !== undefined)
  eq(rows.length, 3, '每个仓库一行')
  eq(rows.map((node) => node.props['data-dgp-repo']), ['r1', 'r2', 'r3'], '顺序与入参一致')
  eq(rows.find((node) => node.props['data-dgp-repo'] === 'r2').props['data-active'], 'true', '当前仓库高亮')
  eq(rows.find((node) => node.props['data-dgp-repo'] === 'r1').props['data-active'], 'false', '其它仓库不高亮')
  // 分支是贴在行最右侧的独立按钮；点仓库名只选中，点分支按钮才开菜单
  const branchButtons = collect(tree, (node) => node.$$host === true && node.props['data-dgp-branch'] !== undefined)
  eq(branchButtons.length, 3, '每个仓库一个分支按钮')
  eq(branchButtons.map((node) => node.props['data-dgp-branch']), ['r1', 'r2', 'r3'], '分支按钮按仓库顺序')
  eq(branchButtons.every((node) => node.type === 'button'), true, '分支是按钮')
  assert(textOf(branchButtons[0]).includes('main'), '分支按钮显示当前分支')
  eq(textOf(branchButtons[2]), 'root.noBranch', '没有分支时显示占位文案')
  eq(textOf(rows[0]).includes('main'), false, '分支名不在仓库名按钮里')

  rows[0].props.onClick({ preventDefault() {}, stopPropagation() {} })
  eq(picked, ['r1'], '点仓库名只选中该仓库')

  // 隐藏 / 移除不再是行内按钮：都收进分支菜单，行内只有「仓库名 + 分支」
  eq(collect(tree, (node) => node.$$host === true && node.props['data-dgp-repo-hide'] !== undefined).length, 0,
    '行内不应再有隐藏按钮')
  eq(collect(tree, (node) => node.$$host === true && node.props['data-dgp-repo-remove'] !== undefined).length, 0,
    '行内不应再有移除按钮')
  eq(collect(tree, (node) => node.$$host === true && classOf(node).includes('dgp-repo-wrap')).length, 3,
    '每个仓库行一个包裹（高亮框），分支按钮在框内')

  // 已隐藏的根默认不占行，只在标题行留一个「显示已隐藏」开关
  const withHidden = renderComponent(RepoList, {
    ...base,
    roots: [roots[0], { ...roots[1], hidden: true }]
  })
  eq(collect(withHidden, (node) => node.$$host === true && node.props['data-dgp-repo'] !== undefined).length, 1,
    '隐藏的根默认不渲染行')
  const hiddenToggle = collect(withHidden, (node) => node.$$host === true && node.props['data-dgp-repolist-hidden'] !== undefined)
  eq(hiddenToggle.length, 1, '有隐藏仓库时应出现开关')
  eq(hiddenToggle[0].props['data-dgp-repolist-hidden'], 'false', '默认是收起状态')
  eq(collect(tree, (node) => node.$$host === true && node.props['data-dgp-repolist-hidden'] !== undefined).length, 1,
    '即使没有隐藏仓库也保持筛选入口')

  const collapsed = renderComponent(RepoList, { ...base, open: false })
  eq(collect(collapsed, (node) => node.$$host === true && node.props['data-dgp-repo'] !== undefined).length, 0, '折叠后不渲染仓库行')
  eq(collect(collapsed, (node) => node.$$host === true && node.props['data-dgp-repolist-toggle'] !== undefined).length, 1, '折叠后仍有标题行')
})

test('RepoList：有改动的仓库显示文件数与增删行数，没改动/失败不占位', () => {
  const { RepoList } = loadModule('./components/RepoList.js')
  const roots = [
    { id: 'r1', name: 'a', path: 'C:/w/a', kind: 'primary', isGit: true, branch: 'main' },
    { id: 'r2', name: 'b', path: 'C:/w/b', kind: 'discovered', isGit: true, branch: 'dev' },
    { id: 'r3', name: 'c', path: 'C:/w/c', kind: 'extra', isGit: true, branch: null }
  ]
  const stats = {
    'C:/w/a': { path: 'C:/w/a', counts: { total: 3, conflicted: 0 }, adds: 42, dels: 8, binary: 0 },
    'C:/w/b': { path: 'C:/w/b', counts: { total: 0, conflicted: 0 }, adds: 0, dels: 0, binary: 0 },
    'C:/w/c': { path: 'C:/w/c', error: '不是 Git 仓库' }
  }
  const tree = renderComponent(RepoList, {
    roots, activeRootId: 'r1', open: true, stats,
    onToggleOpen: () => {}, onSelect: () => {}, onAdd: () => Promise.resolve(),
    onHide: () => Promise.resolve(), onUnhide: () => Promise.resolve(), onRemove: () => Promise.resolve(),
    onLoadBranches: () => Promise.resolve({ branches: [], current: null, state: { head: null, detached: false, unborn: true, inProgress: null, dirty: { total: 0, staged: 0, unstaged: 0, untracked: 0, conflicted: 0 } } }),
    onSwitchBranch: () => Promise.resolve(), onTrackBranch: () => Promise.resolve(),
    onPullBranch: () => Promise.resolve(),
    onFetchBranches: () => Promise.resolve({ branches: [], current: null, state: { head: null, detached: false, unborn: true, inProgress: null, dirty: { total: 0, staged: 0, unstaged: 0, untracked: 0, conflicted: 0 } } }),
    onCreateBranch: () => Promise.resolve(), t: tKey
  })
  const badges = collect(tree, (node) => node.$$host === true && node.props['data-dgp-repo-stats'] !== undefined)
  eq(badges.length, 2, '只有「有改动」和「读取失败」两种行出现标记')
  const changed = badges.find((node) => node.props['data-dgp-repo-stats'] === '3')
  assert(changed !== undefined, '有改动的仓库应显示文件数')
  assert(textOf(changed).includes('+42'), '应显示新增行数，实际：' + textOf(changed))
  assert(textOf(changed).includes('−8'), '应显示删除行数，实际：' + textOf(changed))
  assert(String(changed.props.title).includes('3'), 'title 里给出完整说明')
  const failed = badges.find((node) => node.props['data-dgp-repo-stats'] === 'error')
  assert(failed !== undefined, '读取失败的仓库给一个可悬停的标记')
  eq(failed.props.title, '不是 Git 仓库', '失败原因放在 title 里')
  eq(badges.some((node) => node.props['data-dgp-repo-stats'] === '0'), false, '没有改动的仓库不占位')
})

test('ChangesList：筛选无结果给出提示', () => {
  const { ChangesList } = loadModule('./components/ChangesList.js')
  const tree = renderComponent(ChangesList, {
    status: statusFixture, loading: false, error: null, selectedPath: null,
    onSelect: () => {}, filter: 'zzz-not-exist', onFilterChange: () => {}, collapsedGroups: {}, onToggleGroup: () => {}, t: tKey
  })
  assert(textOf(tree).includes('status.emptyFilter'), '缺少筛选无结果提示')
})

test('ChangesList：筛选命中项不会被折叠的分组/目录藏起来', () => {
  const { ChangesList } = loadModule('./components/ChangesList.js')
  const tree = renderComponent(ChangesList, {
    status: statusFixture,
    loading: false,
    view: 'tree',
    selectedPath: null,
    onSelect: () => {},
    filter: 'app',
    collapsedGroups: { staged: true, unstaged: true, untracked: true },
    onToggleGroup: () => {},
    onStage: () => {},
    pendingPath: null,
    onStageGroup: () => {},
    pendingGroup: null,
    t: tKey
  })
  const rows = collect(tree, (node) => node.$$host === true && node.props['data-dgp-row'] !== undefined)
  assert(rows.length > 0, '筛选命中的行必须可见，哪怕分组原来的折叠状态是收起')
})

test('FileTree：无 rootPath 给空态，有 rootPath 不崩', () => {
  const { FileTree } = loadModule('./components/FileTree.js')
  const empty = renderComponent(FileTree, { rootPath: null, selectedPath: null, onSelectFile: () => {}, filter: '', onFilterChange: () => {}, loadDir: () => Promise.resolve({ entries: [], truncated: false }), t: tKey })
  assert(empty !== null, '空 rootPath 渲染为 null')
  const tree = renderComponent(FileTree, {
    rootPath: 'C:/work/project', selectedPath: 'src/app.js', onSelectFile: () => {}, filter: '', onFilterChange: () => {},
    loadDir: () => Promise.resolve({ entries: [{ name: 'src', path: 'src', type: 'dir' }], truncated: false }), t: tKey
  })
  assert(tree !== null, 'FileTree 渲染为 null')
})

test('States：四件套都能渲染文案', () => {
  const states = loadModule('./components/States.js')
  assert(textOf(renderComponent(states.EmptyState, { icon: 'check-circle', title: 'TITLE-A', description: 'DESC-A', actions: [], t: tKey })).includes('TITLE-A'), 'EmptyState 标题')
  assert(textOf(renderComponent(states.LoadingState, { label: 'LOADING-A', t: tKey })).includes('LOADING-A'), 'LoadingState 文案')
  assert(textOf(renderComponent(states.ErrorState, { message: 'BOOM', onRetry: () => {}, t: tKey })).includes('BOOM'), 'ErrorState 文案')
  assert(renderComponent(states.InlineNote, { tone: 'warn' }) !== undefined, 'InlineNote 渲染异常')
})

test('样式表覆盖了代码里用到的所有 dgp- class', () => {
  const css = fakeDocument.appended.filter((node) => node.tagName === 'STYLE')[0].textContent
  const defined = new Set()
  for (const match of css.matchAll(/\.([A-Za-z][\w-]*)/g)) defined.add(match[1])
  const used = new Set()
  for (const match of bundle.matchAll(/['"`]([^'"`\n]*\bdgp-[^'"`\n]*)['"`]/g)) {
    for (const token of match[1].split(/\s+/)) if (/^dgp-[a-z0-9-]+$/.test(token)) used.add(token)
  }
  const missing = [...used].filter((name) => !defined.has(name)).sort()
  eq(missing, [], '有 class 在代码里用到但样式表没定义')
})

test('RemoteDetail：有更新时间才显示「更新」，缺失时不出现占位符', () => {
  const { RemoteDetail } = loadModule('./components/RemoteDetail.js')
  const base = {
    selection: { accountId: 'github:alice', fullName: 'alice/app' },
    detail: {
      loading: false,
      error: null,
      data: {
        accountId: 'github:alice',
        repo: {
          fullName: 'alice/app', description: '', language: 'Go', private: false, defaultBranch: 'main',
          sizeKb: 1, stars: 0, forks: 0, updatedAt: '', htmlUrl: 'https://github.com/alice/app',
          issuesUrl: 'x', pullsUrl: 'x'
        },
        issues: { total: 0, items: [] },
        pulls: {
          total: 1,
          items: [{
            number: 5, title: 'PR five', url: 'x', author: 'alice',
            createdAt: '2026-10-31T13:48:00Z', updatedAt: ''
          }]
        },
        failures: []
      }
    },
    branchState: null,
    onOpenPull: () => {},
    t: tKey
  }

  // 缺失更新时间：只出现「创建」，不出现「更新」，更不能出现占位符
  const without = textOf(renderComponent(RemoteDetail, base))
  assert(without.includes('detail.created'), '应显示创建时间：' + without)
  assert(!without.includes('detail.updated'), '没有更新时间时不应显示更新：' + without)
  assert(!without.includes('—'), '不应出现占位符：' + without)

  // 有更新时间：两个都显示
  const withUpdated = textOf(renderComponent(RemoteDetail, {
    ...base,
    detail: {
      ...base.detail,
      data: {
        ...base.detail.data,
        pulls: {
          total: 1,
          items: [{ ...base.detail.data.pulls.items[0], updatedAt: '2026-11-02T12:00:00Z' }]
        }
      }
    }
  }))
  assert(withUpdated.includes('detail.created') && withUpdated.includes('detail.updated'),
    '两个时间都要显示：' + withUpdated)
})

/* ------------------------- 远端仓库详情 · 分支区 ------------------------- */

const branchStateFixture = {
  loading: false,
  error: null,
  data: {
    accountId: 'github:alice',
    fullName: 'alice/app',
    provider: 'github',
    htmlUrl: 'https://github.com/alice/app',
    defaultBranch: 'main',
    remoteKnown: true,
    localKnown: true,
    truncated: false,
    counts: { total: 3, local: 2, remoteOnly: 1, localOnly: 1 },
    local: { rootPath: 'C:/work/app', current: 'main', detached: false },
    branches: [
      {
        name: 'main', local: true, current: true, remote: true, default: true, protected: true,
        remoteSha: 'a1', upstream: 'origin/main', ahead: 2, behind: 3,
        upstreamGone: false, upstreamMissing: false, remoteUpdated: false
      },
      {
        name: 'feature/x', local: false, current: false, remote: true, default: false, protected: false,
        remoteSha: 'b2', upstream: null, ahead: 0, behind: 0,
        upstreamGone: false, upstreamMissing: false, remoteUpdated: true
      },
      {
        name: 'local-only', local: true, current: false, remote: false, default: false, protected: false,
        remoteSha: null, upstream: null, ahead: 0, behind: 0,
        upstreamGone: false, upstreamMissing: false, remoteUpdated: false
      }
    ],
    failures: []
  }
}

test('BranchList：分支行的当前 / 本地 / 远端 / 领先落后都画出来', () => {
  const { BranchList } = loadModule('./components/BranchList.js')
  const tree = renderComponent(BranchList, {
    selection: { accountId: 'github:alice', fullName: 'alice/app' },
    state: branchStateFixture,
    onReloadBranches: () => {},
    onFetchBranches: () => {},
    onSwitchBranch: () => {},
    onTrackBranch: () => {},
    onDeleteLocalBranch: () => {},
    onDeleteRemoteBranch: () => {},
    onOpenUrl: () => {},
    t: tKey
  })
  eq(collect(tree, (node) => classOf(node).split(' ').includes('dgp-branch-section')).length, 1, '.dgp-branch-section')

  const rows = collect(tree, (node) => node.$$host === true && node.props['data-dgp-branch-row'] !== undefined)
  eq(rows.map((row) => row.props['data-dgp-branch-row']), ['main', 'feature/x', 'local-only'], '分支行与顺序')

  const items = collect(tree, (node) => classOf(node).split(' ').includes('dgp-branch-item'))
  eq(items.length, 3, '三个分支项')
  eq(items[0].props['data-current'], 'true', '当前分支必须标记')

  // 本地 / 远端两个标签是「有没有」的唯一稳定表达：data-active 必须是 true/false
  const tags = collect(tree, (node) => classOf(node).split(' ').includes('dgp-branch-tag'))
  const localTags = tags.filter((tag) => tag.props['data-kind'] === 'local').map((tag) => tag.props['data-active'])
  const remoteTags = tags.filter((tag) => tag.props['data-kind'] === 'remote').map((tag) => tag.props['data-active'])
  eq(localTags, ['true', 'false', 'true'], '本地标签（main 有 / feature 无 / local-only 有）')
  eq(remoteTags, ['true', 'true', 'false'], '远端标签')
  assert(tags.some((tag) => tag.props['data-kind'] === 'default' && textOf(tag) === 'branch.defaultTag'), '默认分支标签')

  const text = textOf(tree)
  assert(text.includes('branch.sectionTitle'), '分区标题')
  assert(text.includes('branch.summary'), '数量摘要')
  assert(text.includes('branch.aheadBehind'), '领先落后')
  assert(text.includes('branch.localRepo'), '已克隆提示')
  eq(collect(tree, (node) => node.$$host === true && node.props['data-dgp-branch-more'] !== undefined).length, 3, '每行一个「更多」按钮')
})

test('BranchList：加载 / 失败 / 未克隆 / 无选中四种状态', () => {
  const { BranchList } = loadModule('./components/BranchList.js')
  const base = {
    selection: { accountId: 'github:alice', fullName: 'alice/app' },
    onReloadBranches: () => {}, onFetchBranches: () => {}, onSwitchBranch: () => {},
    onTrackBranch: () => {}, onDeleteLocalBranch: () => {}, onDeleteRemoteBranch: () => {},
    onOpenUrl: () => {}, t: tKey
  }

  const loading = textOf(renderComponent(BranchList, { ...base, state: { loading: true, error: null, data: null } }))
  assert(loading.includes('branch.loading'), '首屏加载文案：' + loading)

  const failed = textOf(renderComponent(BranchList, { ...base, state: { loading: false, error: 'boom', data: null } }))
  assert(failed.includes('branch.loadFailed') && failed.includes('boom'), '失败要说清原因：' + failed)

  const notCloned = textOf(renderComponent(BranchList, {
    ...base,
    state: {
      loading: false, error: null,
      data: { ...branchStateFixture.data, local: null, counts: { total: 2, local: 0, remoteOnly: 2, localOnly: 0 } }
    }
  }))
  assert(notCloned.includes('branch.notCloned'), '未克隆提示：' + notCloned)

  // 没有选中仓库时整个分区不占位
  eq(renderComponent(BranchList, { ...base, selection: null, state: null }), null, '无选中时不渲染')
})

test('RemoteDetail：分支区在详情里，旧的「代码」块已合并进 meta', () => {
  const { RemoteDetail } = loadModule('./components/RemoteDetail.js')
  const tree = renderComponent(RemoteDetail, {
    selection: { accountId: 'github:alice', fullName: 'alice/app' },
    detail: {
      loading: false, error: null,
      data: {
        accountId: 'github:alice',
        repo: {
          fullName: 'alice/app', description: '', language: 'Go', private: false, defaultBranch: 'main',
          sizeKb: 1, stars: 0, forks: 0, updatedAt: '', htmlUrl: 'https://github.com/alice/app',
          issuesUrl: 'x', pullsUrl: 'x'
        },
        issues: { total: 0, items: [] },
        pulls: { total: 0, items: [] },
        failures: []
      }
    },
    branchState: branchStateFixture,
    onOpenPull: () => {}, t: tKey
  })
  const text = textOf(tree)
  assert(text.includes('branch.sectionTitle'), '详情里应有分支区：' + text)
  assert(!text.includes('detail.code'), '重复的「代码」块应已移除：' + text)
  assert(!text.includes('detail.defaultBranch'), '默认分支只在分支区显示一次（meta 不再重复）')
  eq(collect(tree, (node) => classOf(node).split(' ').includes('dgp-branch-section')).length, 1, '分支区只出现一次')
})

test('BranchList：上一个仓库的旧数据不能画在新仓库下面（按 fullName 认数据）', () => {
  const { BranchList } = loadModule('./components/BranchList.js')
  const tree = renderComponent(BranchList, {
    selection: { accountId: 'github:alice', fullName: 'alice/other' },
    state: {
      loading: false,
      error: null,
      data: { ...branchStateFixture.data, fullName: 'alice/app' }
    },
    onReloadBranches: () => {}, onFetchBranches: () => {}, onSwitchBranch: () => {},
    onTrackBranch: () => {}, onDeleteLocalBranch: () => {}, onDeleteRemoteBranch: () => {},
    onOpenUrl: () => {}, t: tKey
  })
  const text = textOf(tree)
  assert(text.includes('branch.loading') || text.includes('branch.refreshing'), '旧数据应按加载中处理：' + text)
  assert(!text.includes('local-only'), '不能把上一个仓库的分支名画出来：' + text)
})

test('远端账号认证失败给出 GitHub 令牌说明与重新认证入口', () => {
  const { RemotePane } = loadModule('./components/RemotePane.js')
  let reauth = 0
  const tree = renderComponent(RemotePane, {
    accounts: [{ id: 'github:alice', provider: 'github', providerLabel: 'GitHub', label: 'alice', login: 'alice' }],
    accountId: 'github:alice', repos: [], loading: false,
    error: '令牌无效或已过期（HTTP 401）：Bad credentials', errorCode: 'remote-auth-failed', errorDetails: { status: 401, accountId: 'github:alice', provider: 'github' },
    hasMore: false, filter: '', selectedFullName: null, prCounts: {}, clone: null, now: 0,
    providers: [{ id: 'github', label: 'GitHub' }], t: tKey,
    onReauthenticate: () => { reauth += 1 }, onRefresh() {}, onSelectAccount() {}, onFilterChange() {}
  })
  const text = textOf(tree)
  assert(text.includes('remote.authFailedTitle'), '应显示认证专用标题：' + text)
  assert(text.includes('remote.authFailedHint'), '应说明 Bad credentials 的处理方式：' + text)
  const button = collect(tree, (node) => node.$$host === true && node.props['data-dgp-remote'] === 'reauth')[0]
  assert(button, '应显示重新认证按钮')
  button.props.onClick()
  eq(reauth, 1, '按钮应请求跳转账号设置')
})

for (const status of [401, 403, 404]) {
  test('PR 与远端按 HTTP 状态提供恢复动作：' + status, () => {
    const { PullStatusCard } = loadModule('./components/PullStatusCard.js')
    const { RemotePane } = loadModule('./components/RemotePane.js')
    const details = { status, accountId: 'gitee:bob', provider: 'gitee' }
    const account = { id: 'gitee:bob', label: 'work', login: 'bob', provider: 'gitee', providerLabel: 'Gitee' }
    const trees = [
      renderComponent(PullStatusCard, { card: { error: 'original ' + status, errorDetails: details, data: null, loading: false }, accounts: [account], onReauthenticate() {}, onRefresh() {}, t: tKey }),
      renderComponent(RemotePane, { accounts: [account], accountId: account.id, repos: [], loading: false, error: 'original ' + status, errorDetails: details, hasMore: false, filter: '', prCounts: {}, clone: null, providers: [], t: tKey, onReauthenticate() {} })
    ]
    for (const tree of trees) {
      assert(textOf(tree).includes('original ' + status), '平台原文应保留')
      const buttons = collect(tree, (n) => n.$$host && (n.props['data-dgp-pr-card'] === 'reauth' || n.props['data-dgp-remote'] === 'reauth'))
      eq(buttons.length, status === 401 ? 1 : 0, '只有 401 给更新入口')
      assert(textOf(tree).includes(status === 401 ? 'remote.authFailedHint' : status === 403 ? 'remote.forbiddenHint' : 'remote.notFoundHint'))
    }
  })
}

test('渲染错误边界：异常被面板自己接住并原样显示，不会变成空树', () => {
  const { PanelRenderBoundary } = loadModule('./components/GitPanelSurface.js')
  const t = (key) => 'T:' + key
  const child = () => fakeReact.createElement('div', { className: 'dgp-root', 'data-child': 'yes' })

  // 1. 没有异常：children 原样渲染（边界是透明的）
  const healthy = new PanelRenderBoundary({ t, children: child() })
  const okTree = fakeReact.render(healthy.render())
  eq(collect(okTree, (node) => node.$$host === true && node.props['data-child'] === 'yes').length, 1,
    '无异常时应原样渲染 children')

  // 2. 渲染期抛异常：异常原文显示在面板里。
  //    这一层如果不在，异常会逃到宿主的 slot 边界，那边渲染的是空的
  //    <div data-slot-error>，并且会把这次注册退役 —— 用户看到的是永久黑屏。
  const crashed = new PanelRenderBoundary({ t, children: child() })
  crashed.state = PanelRenderBoundary.getDerivedStateFromError(new Error('boom: bad icon'))
  const tree = fakeReact.render(crashed.render())
  const text = textOf(tree)
  assert(text.includes('T:error.panelCrashed'), '应显示错误标题：' + text)
  assert(text.includes('boom: bad icon'), '应显示异常原文：' + text)
  eq(collect(tree, (node) => node.$$host === true && node.props['data-dgp-crash'] !== undefined).length, 1,
    '错误态应带 data-dgp-crash 标记')
  eq(collect(tree, (node) => node.$$host === true && node.props['data-child'] === 'yes').length, 0,
    '崩溃后不应再渲染 children')
})

test('PushHint：所有日常状态统一同步，忙碌禁用，错误可读，无命令教学与快进死胡同', () => {
  const { PushHint } = loadModule('./components/PushHint.js')
  for (const state of ['ahead', 'behind', 'diverged', 'never-pushed']) {
    let calls = 0
    const props = { branch: 'main', sync: { state, ahead: 2, behind: 3 }, t: tKey, onSync: () => { calls += 1 }, onCleanup: () => {}, error: 'sync failed', busy: false }
    const tree = renderComponent(PushHint, props)
    const buttons = collect(tree, (node) => node.type === 'button')
    eq(buttons.length, 1)
    eq(textOf(buttons[0]), 'sync.run')
    buttons[0].props.onClick()
    eq(calls, 1)
    eq(collect(tree, (node) => node.type === 'code').length, 0)
    assert(!textOf(tree).includes('pull') && !textOf(tree).includes('diverged'))
    const errors = collect(tree, (node) => node.props['data-dgp-sync-error'] === 'true')
    eq(errors[0].props['aria-live'], 'polite')
    const busyTree = renderComponent(PushHint, { ...props, busy: true })
    const busyButton = collect(busyTree, (node) => node.type === 'button')[0]
    eq(busyButton.props.disabled, true)
    eq(textOf(busyButton), 'sync.running')
    busyButton.props.onClick()
    eq(calls, 1, 'busy 时回调也不可重入')
  }
})

console.log('')
if (failures.length > 0) {
  console.error(failures.length + ' failed, ' + passed + ' passed')
  for (const failure of failures) console.error(' - ' + failure.name + ': ' + (failure.error && failure.error.stack ? failure.error.stack : failure.error))
  process.exit(1)
}
console.log(passed + ' passed')
