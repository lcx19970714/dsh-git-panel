/**
 * src/ui/Menu.js —— 轻量浮层菜单
 *
 * 没有 react-dom（拿不到 createPortal），所以菜单就渲染在面板根内，用 `position: fixed`
 * 定位于锚点附近，并在布局后做视口钳制。祖先若有 transform 会让 fixed 退化，
 * 因此坐标钳制按「锚点相对视口的矩形」计算，最坏情况也只是偏移，不会不可用。
 */
import { h, useEffect, useLayoutEffect, useRef, useState } from '../platform.js'
import { Icon } from './Icon.js'

const MARGIN = 8

/**
 * 浮层容器。
 * @param {{open: boolean, anchorRect: {left: number, top: number, bottom: number}, onClose: (restoreFocus?: boolean) => void, minWidth?: number, label?: string, context?: boolean, children: any}} props
 */
export function PopupMenu(props) {
  const { open, anchorRect, onClose, minWidth = 200, label, context = false, children } = props
  const menuRef = useRef(null)
  const [placement, setPlacement] = useState(null)

  useLayoutEffect(() => {
    if (!open) {
      setPlacement(null)
      return
    }
    const node = menuRef.current
    const viewportW = window.innerWidth
    const viewportH = window.innerHeight
    const anchor = anchorRect
    const box = node.getBoundingClientRect()
    const width = Math.max(box.width, minWidth)
    const height = box.height

    let left = anchor.left
    if (left + width + MARGIN > viewportW) left = Math.max(MARGIN, viewportW - width - MARGIN)
    let top = anchor.bottom + 4
    if (top + height + MARGIN > viewportH) {
      const above = anchor.top - 4 - height
      top = above >= MARGIN ? above : Math.max(MARGIN, viewportH - height - MARGIN)
    }
    setPlacement({ left, top, width })
  }, [open, anchorRect, minWidth])

  useLayoutEffect(() => {
    if (open && context) menuRef.current?.querySelector?.('[data-menu-key]:not(:disabled)')?.focus({ preventScroll: true })
  }, [open, context, anchorRect])

  useEffect(() => {
    if (!open) return undefined
    const onKeyDown = (event) => {
      if (event.key === 'Escape') {
        event.preventDefault()
        event.stopPropagation()
        onClose(true)
      } else if (context && event.key === 'Tab') {
        // Return to the trigger before the browser advances the normal tab order.
        onClose(true)
      }
    }
    const onPointerDown = (event) => {
      const node = menuRef.current
      if (node !== null && node.contains(event.target)) return
      onClose(false)
    }
    window.addEventListener('keydown', onKeyDown, true)
    window.addEventListener('pointerdown', onPointerDown, true)
    return () => {
      window.removeEventListener('keydown', onKeyDown, true)
      window.removeEventListener('pointerdown', onPointerDown, true)
    }
  }, [open, onClose, context])

  const navigate = (event) => {
    if (!['ArrowDown', 'ArrowUp', 'Home', 'End'].includes(event.key)) return
    const items = Array.from(menuRef.current.querySelectorAll('[data-menu-key]:not(:disabled)'))
    if (items.length === 0) return
    event.preventDefault()
    event.stopPropagation()
    const index = items.indexOf(document.activeElement)
    const next = event.key === 'Home' ? 0 : event.key === 'End' ? items.length - 1
      : (index + (event.key === 'ArrowDown' ? 1 : -1) + items.length) % items.length
    items[next].focus()
  }

  if (!open) return null

  const style = placement === null
    ? { left: -9999, top: -9999, minWidth }
    : { left: placement.left, top: placement.top, minWidth: placement.width }

  return h('div', { className: 'dgp-menu-scrim', 'data-dgp-scrim': 'true', 'data-context': context || undefined },
    h('div', {
      className: 'dgp-menu',
      ref: menuRef,
      style,
      role: 'menu',
      'aria-label': label,
      onKeyDown: context ? navigate : undefined,
      onContextMenu: context ? (event) => event.preventDefault() : undefined,
      onPointerDown: (event) => event.stopPropagation()
    }, children))
}

/** 菜单项。`checked` 有值时显示勾选位（此时不再画 icon）；两种标记不要同时传。 */
export function MenuItem(props) {
  const { icon, label, sub, checked, disabled, onClick, danger, dataKey, badges } = props
  const left = checked === undefined
    ? (icon === undefined ? null : h(Icon, { name: icon, size: 14 }))
    : h('span', { className: 'dgp-menu-check', style: { width: 14, display: 'flex' } },
      checked ? h(Icon, { name: 'check', size: 14 }) : null)
  return h('button', {
    type: 'button',
    className: 'dgp-menu-item',
    role: 'menuitem',
    'data-checked': checked === true ? 'true' : undefined,
    'data-menu-key': dataKey === undefined ? undefined : dataKey,
    'data-danger': danger === true ? 'true' : undefined,
    disabled: disabled === true,
    title: props.title === undefined ? label : props.title,
    onClick: (event) => {
      event.preventDefault()
      event.stopPropagation()
      if (disabled !== true) onClick(event)
    }
  },
  left,
  h('span', { className: 'dgp-menu-item-main' }, label),
  // 分支这类条目用两个小标签表示「本地有 / 远程有」：亮 = 有，暗 = 没有
  Array.isArray(badges) && badges.length > 0
    ? h('span', { className: 'dgp-menu-badges' }, badges.map((badge) => h('span', {
      key: badge.label,
      className: 'dgp-menu-badge',
      'data-active': badge.active === true ? 'true' : 'false'
    }, badge.label)))
    : null,
  sub === undefined || sub === null ? null : h('span', { className: 'dgp-menu-item-sub' }, sub))
}

/** 菜单分组标题。 */
export function MenuLabel(props) {
  return h('div', { className: 'dgp-menu-label' }, props.children)
}

/** 分隔线。 */
export function MenuSeparator() {
  return h('div', { className: 'dgp-menu-sep', role: 'separator' })
}
