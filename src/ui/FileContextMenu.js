/** File-only context menu, using the existing popup's Electron-compatible placement. */
import { h, useLayoutEffect, useRef } from '../platform.js'
import { PopupMenu, MenuItem } from './Menu.js'

export function FileContextMenu({ anchorRect, returnFocus, keyboard = false, disabled = false, onClose, onIgnore, t }) {
  const rootRef = useRef(null)
  const close = () => {
    // The row may have disappeared after an RPC refresh.
    if (returnFocus !== null && returnFocus !== undefined && returnFocus.isConnected !== false) returnFocus.focus()
    onClose()
  }
  const focusItem = () => {
    const item = rootRef.current?.querySelector?.('[role="menuitem"]:not(:disabled)')
    if (item !== null && item !== undefined) item.focus()
    else rootRef.current?.focus()
  }

  useLayoutEffect(() => {
    // A context menu has no separate trigger. Enter it immediately so arrows and
    // Tab cannot leak to the file tree even after a pointer open.
    rootRef.current?.querySelector?.('[role="menu"]')?.setAttribute('aria-label', t('ignore.menu'))
    focusItem()
  }, [keyboard, t])

  function onKeyDown(event) {
    // This popup lives inside the tree DOM: no menu key may operate the tree cursor.
    event.stopPropagation()
    if (event.key === 'Escape') {
      event.preventDefault()
      close()
    } else if (event.key === 'Tab') {
      // Focus the owning row before the native Tab traversal; do not trap Tab.
      close()
    } else if (['ArrowDown', 'ArrowUp', 'Home', 'End'].includes(event.key)) {
      event.preventDefault()
      focusItem()
    }
  }

  return h('div', {
    ref: rootRef,
    tabIndex: -1,
    onKeyDown,
    onContextMenu: (event) => { event.preventDefault(); event.stopPropagation() }
  }, h(PopupMenu, { open: true, anchorRect, onClose: close },
    h(MenuItem, {
      label: t('ignore.menu'),
      dataKey: 'ignore',
      disabled,
      onClick: () => { close(); onIgnore() }
    })))
}
