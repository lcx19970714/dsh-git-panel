/**
 * src/components/FileTree.js —— 「文件」模式的浏览树（懒加载）
 *
 * 结构（与 src/styles.js 的 `.dgp-*` 选择器一一对应）：
 *
 *   div.dgp-list[role=tree]                    ← 滚动容器 + 键盘焦点
 *   └─ ul.dgp-level[role=none]
 *      └─ li.dgp-item[role=treeitem][aria-level]
 *         └─ button.dgp-row[data-kind=dir|file][data-active][data-cursor]
 *
 * 每个目录只在第一次展开时调用 `loadDir(relPath, signal)`；结果按 `relPath` 缓存在 useRef(Map) 里，
 * 每个请求一个 AbortController：根切换 / 卸载 / 手动刷新时全部 abort，晚到的响应不会再写回缓存。
 *
 * `reloadNonce` 由 Panel 在「立即刷新 / R」时 +1：清空已加载的目录缓存、保留展开状态并重读 ——
 * 否则外部新建/删除的文件在面板里永远看不到（目录缓存命中就直接返回）。
 *
 * 键盘游标与「变更」树共用 `../ui/useTreeCursor.js`。
 */
import { h, useEffect, useMemo, useRef, useState } from '../platform.js'
import { Icon } from '../ui/Icon.js'
import { useTreeCursor } from '../ui/useTreeCursor.js'
import { basename, matchesFilter, parentChain } from '../util/paths.js'
import { childPath, orderTreeEntries } from '../util/changes.js'
import { copyText } from '../util/clipboard.js'
import { describeError, revealFile } from '../api.js'
import { PopupMenu, MenuItem } from '../ui/Menu.js'
import { EmptyState, InlineNote } from './States.js'

export function FileTree(props) {
  const { rootPath, selectedPath, onSelectFile, filter, loadDir, dirtyPaths, reloadNonce, t } = props
  const hasRoot = rootPath !== null
  const filtering = filter.trim() !== ''

  /** relPath -> { status:'loading'|'ok'|'failed', entries, truncated, message } */
  const levelsRef = useRef(new Map())
  /** relPath -> AbortController */
  const controllersRef = useRef(new Map())
  const [菜单, 设置菜单] = useState(null)
  const [复制结果, 设置复制结果] = useState(null)
  const [打开错误, 设置打开错误] = useState(null)
  const 打开控制器 = useRef(null)
  const 错误节点 = useRef(null)
  useEffect(() => { if (打开错误 !== null) 错误节点.current?.scrollIntoView({ block: 'nearest' }) }, [打开错误])
  useEffect(() => () => 打开控制器.current?.abort(), [rootPath])
  const [tick, setTick] = useState(0)
  const [expanded, setExpanded] = useState(() => new Set(parentChain(selectedPath)))

  const bump = () => setTick((value) => value + 1)

  /* ------------------------------ 取目录 ------------------------------ */

  function abortAll() {
    for (const controller of controllersRef.current.values()) controller.abort()
    controllersRef.current.clear()
  }

  function request(relPath) {
    const key = relPath
    const cached = levelsRef.current.get(key)
    if (cached !== undefined && (cached.status === 'loading' || cached.status === 'ok')) return
    controllersRef.current.get(key)?.abort()

    const controller = new AbortController()
    controllersRef.current.set(key, controller)
    levelsRef.current.set(key, { status: 'loading', entries: [], truncated: false, message: null })
    bump()

    loadDir(key, controller.signal).then((result) => {
      if (controller.signal.aborted) return
      levelsRef.current.set(key, {
        status: 'ok',
        entries: result.entries,
        truncated: result.truncated,
        message: null
      })
      controllersRef.current.delete(key)
      bump()
    }, (error) => {
      if (controller.signal.aborted) return
      levelsRef.current.set(key, {
        status: 'failed',
        entries: [],
        truncated: false,
        message: describeError(error, t)
      })
      controllersRef.current.delete(key)
      bump()
    })
  }

  /* ------------------------------ 副作用 ------------------------------ */

  // Panel 按根挂载文件树。刷新保留展开状态，卸载取消所有在途请求。
  useEffect(() => {
    if (!hasRoot) return undefined
    levelsRef.current.clear()
    request('')
    for (const dirPath of expanded) request(dirPath)
    return abortAll
  }, [rootPath, reloadNonce])

  // 手动展开的目录跟首次定位一样，复用同一份目录缓存。
  useEffect(() => {
    if (!hasRoot) return
    for (const dirPath of expanded) {
      if (!levelsRef.current.has(dirPath)) request(dirPath)
    }
  }, [expanded, hasRoot])

  /* ------------------------------ 行模型 ------------------------------ */

  /**
   * 过滤判定：条目自身（名字 / 根相对路径）命中，或**已加载**的子项里有命中
   * （这样 `src/app.js` 命中时祖先目录 `src` 仍然显示，用户能点进去）。
   * 只看已加载的层级，不做服务端搜索。
   */
  function entryMatches(relPath, entry) {
    const rel = childPath(relPath, entry)
    if (matchesFilter(rel, filter) || matchesFilter(entry.name, filter)) return true
    if (entry.type !== 'dir') return false
    const level = levelsRef.current.get(rel)
    if (level === undefined || level.status !== 'ok') return false
    return level.entries.some((child) => entryMatches(rel, child))
  }

  /**
   * 把「已加载 + 已展开」的部分压成一个扁平行数组（深度优先）。
   * 筛选时把所有已加载目录都当成展开：命中项不能藏在折叠的目录里。
   */
  function collectLevel(relPath, depth, out) {
    const level = levelsRef.current.get(relPath)
    const baseKey = relPath === '' ? 'root' : relPath
    if (level === undefined || level.status === 'loading') {
      out.push({ kind: 'note', key: baseKey + ':loading', tone: 'info', text: t('status.loading'), depth })
      return
    }
    if (level.status === 'failed') {
      out.push({ kind: 'note', key: baseKey + ':failed', tone: 'error', text: level.message, depth })
      return
    }

    const visible = filtering ? level.entries.filter((entry) => entryMatches(relPath, entry)) : level.entries
    const ordered = orderTreeEntries(visible)

    if (ordered.length === 0) {
      const text = filtering ? t('status.emptyFilter', { filter }) : t('status.emptyDir')
      out.push({ kind: 'note', key: baseKey + ':empty', tone: 'info', text, depth })
    }

    for (const entry of ordered) {
      const rel = childPath(relPath, entry)
      const type = entry.type === 'dir' ? 'dir' : (entry.type === 'file' ? 'file' : 'other')
      const name = entry.name !== '' ? entry.name : basename(rel)
      if (type === 'dir') {
        const open = filtering || expanded.has(rel)
        out.push({ kind: 'dir', key: 'dir:' + rel, path: rel, name, depth, open })
        if (open) collectLevel(rel, depth + 1, out)
      } else {
        out.push({ kind: 'file', key: type + ':' + rel, path: rel, name, depth, other: type === 'other' })
      }
    }

    if (level.truncated === true) {
      out.push({ kind: 'note', key: baseKey + ':truncated', tone: 'info', text: t('status.truncated'), depth })
    }
  }

  const rows = useMemo(() => {
    const out = []
    if (hasRoot) collectLevel('', 0, out)
    return out
    // eslint-disable-next-line -- tick 让 ref 缓存的变化进入依赖
  }, [hasRoot, rootPath, tick, expanded, filter, t])

  const rootLevel = hasRoot ? levelsRef.current.get('') : undefined
  const rootFailed = rootLevel !== undefined && rootLevel.status === 'failed'
  const rootReady = rootLevel !== undefined && rootLevel.status === 'ok'
  const hasVisibleRows = rows.some((row) => row.kind === 'dir' || row.kind === 'file')
  const filterNote = filtering ? t('filter.loadedOnly') : null
  const filterEmpty = filtering && rootReady && !hasVisibleRows

  /* ------------------------------ 交互 ------------------------------ */

  function toggleDir(dirPath) {
    setExpanded((previous) => {
      const next = new Set(previous)
      if (next.has(dirPath)) next.delete(dirPath)
      else next.add(dirPath)
      return next
    })
  }

  function activateRow(row) {
    if (row.kind === 'note') return
    if (row.kind === 'dir') toggleDir(row.path)
    else if (row.other !== true) onSelectFile(row.path)
  }

  // 提示行仅用于展示，没有可聚焦按钮；导航和 ref 必须共用过滤后的下标。
  const cursorRows = useMemo(() => rows.filter((row) => row.kind !== 'note'), [rows])
  const cursorIndexes = useMemo(() => new Map(cursorRows.map((row, index) => [row, index])), [cursorRows])
  const cursorState = useTreeCursor({
    rows: cursorRows,
    isDir: (row) => row.kind === 'dir',
    isOpen: (row) => expanded.has(row.path),
    onToggle: (row) => toggleDir(row.path),
    onActivate: activateRow
  })
  const { cursor, rowRefs, focusRow, handleKeyDown } = cursorState

  // 外部选中项变化 → 键盘游标跟随。
  useEffect(() => {
    if (selectedPath === null) return
    const index = cursorRows.findIndex((row) => row.kind === 'file' && row.path === selectedPath)
    if (index >= 0) focusRow(index)
  }, [selectedPath, cursorRows])

  function 关闭菜单(恢复焦点 = true) {
    if (恢复焦点 && 菜单?.元素?.isConnected !== false) 菜单?.元素?.focus()
    设置菜单(null)
  }

  function 打开菜单(event, row, index, 键盘 = false) {
    event.preventDefault()
    event.stopPropagation()
    if (row.other) return
    设置复制结果(null)
    focusRow(index)
    const 元素 = rowRefs.current[index]
    const 矩形 = 键盘 ? 元素.getBoundingClientRect() : { left: event.clientX, top: event.clientY, bottom: event.clientY }
    设置菜单({ row, 元素, 矩形 })
  }

  function 行菜单事件(row, index) {
    return {
      onContextMenu: (event) => 打开菜单(event, row, index, event.clientX === 0 && event.clientY === 0),
      onKeyDown: (event) => {
        if (event.key === 'ContextMenu' || (event.shiftKey && event.key === 'F10')) 打开菜单(event, row, index, true)
      },
      'aria-haspopup': row.other ? undefined : 'menu'
    }
  }

  async function 在资源管理器中打开() {
    const 目标 = 菜单.row
    关闭菜单()
    设置打开错误(null)
    打开控制器.current?.abort()
    const 控制器 = new AbortController()
    打开控制器.current = 控制器
    try {
      await revealFile({ rootPath, path: 目标.path }, { signal: 控制器.signal })
    } catch (错误) {
      if (!控制器.signal.aborted) 设置打开错误(describeError(错误, t))
    }
  }

  async function 复制路径() {
    const 分隔符 = rootPath.includes('\\') ? '\\' : '/'
    const 路径 = rootPath.replace(/[\\/]+$/, '') + 分隔符 + 菜单.row.path.replaceAll('/', 分隔符)
    关闭菜单()
    const 结果 = await copyText(路径)
    设置复制结果({ 成功: 结果.ok, 路径 })
  }

  /* ------------------------------ 渲染 ------------------------------ */

  function renderRow(row) {
    const depth = row.depth

    if (row.kind === 'note') {
      return h('li', { key: row.key, className: 'dgp-item', role: 'none' },
        h('span', {
          className: 'dgp-note',
          'data-tone': row.tone,
          'data-dgp-note': row.key,
          // 提示文字缩进跟层级走（唯一允许的内联布局属性）
          style: { paddingLeft: String(8 + depth * 14) + 'px' }
        }, row.text))
    }

    const index = cursorIndexes.get(row)
    const isCursor = cursor === index
    if (row.kind === 'dir') {
      const open = expanded.has(row.path)
      return h('li', {
        key: row.key,
        className: 'dgp-item',
        role: 'treeitem',
        'aria-level': depth + 1,
        'aria-expanded': open
      },
      h('button', {
        type: 'button',
        className: 'dgp-row',
        style: { '--dgp-depth': depth },
        ...行菜单事件(row, index),
        'data-kind': 'dir',
        'data-dgp-entry': 'dir',
        'data-dgp-path': row.path,
        'data-dgp-row': 'dir',
        'data-open': open ? 'true' : 'false',
        'data-cursor': isCursor ? 'true' : undefined,
        title: row.path,
        'aria-expanded': open,
        ref: (element) => {
          rowRefs.current[index] = element
        },
        onClick: () => {
          focusRow(index)
          toggleDir(row.path)
        }
      },
      h('span', { className: 'dgp-caret', 'data-open': open ? 'true' : 'false' },
        h(Icon, { name: 'chevron-right', size: 12 })),
      h(Icon, { name: open ? 'folder-open' : 'folder', size: 14 }),
      h('span', { className: 'dgp-name dgp-name-dir dgp-oneline' }, row.name)))
    }

    const isActive = selectedPath !== null && row.path === selectedPath
    const dirty = dirtyPaths.has(row.path) === true
    return h('li', {
      key: row.key,
      className: 'dgp-item',
      role: 'treeitem',
      'aria-level': depth + 1,
      'aria-selected': isActive ? 'true' : 'false'
    },
    h('button', {
      type: 'button',
      className: 'dgp-row',
      style: { '--dgp-depth': depth },
      ...行菜单事件(row, index),
      'data-kind': 'file',
      'data-dgp-entry': 'file',
      'data-dgp-path': row.path,
      'data-dgp-row': 'file',
      'data-active': isActive ? 'true' : 'false',
      'aria-selected': isActive ? 'true' : 'false',
      'data-dirty': dirty === true ? 'true' : undefined,
      'data-cursor': isCursor ? 'true' : undefined,
      'aria-disabled': row.other === true ? 'true' : undefined,
      title: row.path,
      ref: (element) => {
        rowRefs.current[index] = element
      },
      onClick: () => {
        focusRow(index)
        activateRow(row)
      }
    },
    h(Icon, { name: 'file', size: 14 }),
    h('span', { className: 'dgp-name dgp-oneline' }, row.name),
    dirty === true
      ? h('span', { className: 'dgp-dirty-dot', 'data-dirty': 'true', 'aria-label': t('editor.unsaved') })
      : null))
  }

  const container = (children) => h('div', {
    className: 'dgp-list',
    role: 'tree',
    tabIndex: 0,
    'aria-label': t('mode.files'),
    'data-dgp-list': 'files',
    onKeyDown: (event) => { if (菜单 === null) handleKeyDown(event) }
  }, children)

  if (!hasRoot) {
    return container(h(EmptyState, {
      icon: 'folder',
      title: t('status.noRoots'),
      description: t('status.noRootsHint')
    }))
  }

  if (rootFailed) return container(h(InlineNote, { tone: 'error' }, rootLevel.message))

  if (filterEmpty) {
    return container([
      filterNote === null ? null : h(InlineNote, { key: 'filter-note', tone: 'info' }, filterNote),
      h(EmptyState, {
        key: 'empty',
        icon: 'search',
        title: t('status.emptyFilter', { filter })
      })
    ])
  }

  return container([
    打开错误 === null ? null : h('div', { key: 'open-error', ref: 错误节点, role: 'alert' }, h(InlineNote, { tone: 'error' }, 打开错误)),
    h('div', { key: 'copy-result', role: 'status' }, 复制结果 === null ? null : h(InlineNote, {
      tone: 复制结果.成功 ? 'info' : 'error'
    }, t(复制结果.成功 ? 'file.pathCopied' : 'file.pathCopyFailed', { path: 复制结果.路径 }))),
    菜单 === null ? null : h(PopupMenu, {
      key: 'file-menu', open: true, context: true, anchorRect: 菜单.矩形,
      label: 菜单.row.name, onClose: 关闭菜单
    }, h(MenuItem, {
      dataKey: 'reveal', icon: 'folder-open',
      label: t(菜单.row.kind === 'dir' ? 'file.openDirectory' : 'file.reveal'),
      onClick: 在资源管理器中打开
    }), h(MenuItem, {
      dataKey: 'copy-path', icon: 'copy',
      label: t('file.copyPath'), onClick: 复制路径
    })),
    filterNote === null ? null : h(InlineNote, { key: 'filter-note', tone: 'info' }, filterNote),
    h('ul', { key: 'level', className: 'dgp-level', role: 'none' }, rows.map((row) => renderRow(row)))
  ])
}
