import { h, useEffect, useState } from '../platform.js'
import { readPreview, describeError } from '../api.js'
import { EmptyState, ErrorState, LoadingState } from './States.js'
import { PdfPreview } from './PdfPreview.js'

const IMAGE_TYPES = new Set(['image/png', 'image/jpeg', 'image/gif', 'image/webp', 'image/bmp', 'image/x-icon', 'image/vnd.microsoft.icon', 'image/avif'])

export function mediaKind(path) {
  if (/\.pdf$/i.test(path ?? '')) return 'pdf'
  if (/\.(?:png|jpe?g|gif|webp|bmp|ico|avif)$/i.test(path ?? '')) return 'image'
  return null
}

function makeBlob(record) {
  if (record?.kind !== 'image' && record?.kind !== 'pdf') return null
  if (record.kind === 'pdf' ? record.mime !== 'application/pdf' : !IMAGE_TYPES.has(record.mime)) return null
  if (typeof record.base64 !== 'string') return null
  const bytes = typeof Uint8Array.fromBase64 === 'function'
    ? Uint8Array.fromBase64(record.base64)
    : Uint8Array.from(atob(record.base64), (byte) => byte.charCodeAt(0))
  return new Blob([bytes], { type: record.mime })
}

function displaySize(size) {
  if (!Number.isFinite(size)) return ''
  if (size < 1024) return size + ' B'
  if (size < 1024 * 1024) return (size / 1024).toFixed(1) + ' KiB'
  return (size / (1024 * 1024)).toFixed(1) + ' MiB'
}

function Button({ onClick, pressed, children }) {
  return h('button', { type: 'button', className: 'dgp-btn', 'data-variant': 'ghost', 'data-size': 'sm', 'aria-pressed': pressed, onClick }, children)
}

function MediaSide({ record, label, path, original, t }) {
  const [asset, setAsset] = useState(null)
  const url = asset?.url ?? null
  const [failed, setFailed] = useState(false)
  const [dimensions, setDimensions] = useState('')
  useEffect(() => {
    if (record?.kind !== 'image' && record?.kind !== 'pdf') return undefined
    let created
    try {
      const blob = makeBlob(record)
      if (blob === null) { setFailed(true); return undefined }
      created = URL.createObjectURL(blob)
      setAsset({ blob, url: created })
    } catch {
      setFailed(true)
      return undefined
    }
    return () => URL.revokeObjectURL(created)
  }, [record])

  const size = displaySize(record?.size)
  const isPdf = record?.kind === 'pdf'
  const filename = path.split('/').pop()
  let errorKey
  if (record === null) errorKey = 'media.absent'
  else if (record.kind === 'oversized') errorKey = 'media.oversized'
  else if (record.kind === 'unsupported') errorKey = 'media.unsupported'
  else if (record.kind === 'error') errorKey = 'media.failed'
  else if (failed) errorKey = 'media.decodeFailed'
  const heading = h('div', { className: 'dgp-media-caption' },
    h('span', { className: 'dgp-oneline' }, label),
    h('span', { className: 'dgp-media-data' }, [dimensions, size].filter(Boolean).join(' · ')),
    url === null ? null : h('a', { className: 'dgp-btn', 'data-variant': 'ghost', 'data-size': 'sm', href: url, download: filename }, t('media.download')))
  let body
  if (errorKey !== undefined) body = h(EmptyState, { icon: 'file', title: t(errorKey) })
  else if (url === null) body = h(LoadingState, { t })
  else if (isPdf) body = h(PdfPreview, { blob: asset.blob, filename, t })
  else body = h('div', { className: 'dgp-media-image-wrap', 'data-original': original, tabIndex: original ? 0 : undefined, role: original ? 'region' : undefined, 'aria-label': original ? label : undefined },
    dimensions === '' ? h(LoadingState, { t }) : null,
    h('img', { src: url, alt: filename, hidden: dimensions === '', decoding: 'async', onError: () => setFailed(true), onLoad: (event) => {
      const { naturalWidth, naturalHeight } = event.currentTarget
      setDimensions(naturalWidth + ' × ' + naturalHeight)
    } }))
  return h('section', { className: 'dgp-media-side', 'aria-label': label }, heading, body)
}

function MediaContent({ result, path, oldPath, scope, t }) {
  const [original, setOriginal] = useState(false)
  const [selected, setSelected] = useState('after')
  const comparison = scope === 'staged' || scope === 'unstaged'
  const hasPdf = result.before?.kind === 'pdf' || result.after?.kind === 'pdf'
  const hasImage = result.before?.kind === 'image' || result.after?.kind === 'image'
  const beforeLabel = t(scope === 'staged' ? 'media.head' : 'media.index')
  const afterLabel = t(scope === 'staged' ? 'media.index' : 'media.working')
  // PDFs keep one active renderer. Images default to side-by-side on wide panes.
  const switchable = comparison && result.before !== null && result.after !== null
  const active = result.after === null ? 'before' : result.before === null ? 'after' : selected
  const showBefore = comparison && (hasPdf ? active === 'before' : result.before !== null || result.after === null)
  const showAfter = !comparison || (hasPdf ? active === 'after' : result.after !== null)
  const both = showBefore && showAfter
  const tools = (switchable || hasImage) ? h('div', { className: 'dgp-media-tools', 'data-image-compare': both },
    switchable ? h('div', { className: 'dgp-media-versions', role: 'group', 'aria-label': t('media.versions') },
      h(Button, { pressed: active === 'before', onClick: () => setSelected('before') }, beforeLabel),
      h(Button, { pressed: active === 'after', onClick: () => setSelected('after') }, afterLabel)) : null,
    hasImage ? h(Button, { pressed: original, onClick: () => setOriginal((value) => !value) }, t('media.originalSize')) : null) : null
  const missing = comparison && (result.before === null) !== (result.after === null)
    ? t('media.absentVersion', { version: result.before === null ? beforeLabel : afterLabel }) : null
  return h('div', { className: 'dgp-media-body dgp-media-container' }, tools,
    missing === null ? null : h('p', { className: 'dgp-note' }, missing),
    h('div', { className: 'dgp-media-sides', 'data-compare': both, 'data-active': active },
      showBefore ? h(MediaSide, { key: 'before', record: result.before, label: beforeLabel, path: oldPath ?? path, original, t }) : null,
      showAfter ? h(MediaSide, { key: 'after', record: result.after, label: afterLabel, path, original, t }) : null))
}

export function MediaPreview({ rootPath, path, oldPath, scope, revision, t }) {
  const [attempt, setAttempt] = useState(0)
  const [state, setState] = useState(null)
  const requestKey = JSON.stringify([rootPath, path, oldPath, scope, revision, attempt])
  useEffect(() => {
    const controller = new AbortController()
    readPreview({ rootPath, path, scope, ...(oldPath == null ? {} : { oldPath }) }, { signal: controller.signal }).then(
      (result) => { if (!controller.signal.aborted) setState({ requestKey, result }) },
      (error) => { if (!controller.signal.aborted) setState({ requestKey, error }) })
    return () => controller.abort()
  }, [requestKey])
  const current = state?.requestKey === requestKey ? state : null
  const title = oldPath == null ? path : oldPath + ' → ' + path
  return h('div', { className: 'dgp-viewer', 'data-dgp-path': path },
    h('div', { className: 'dgp-viewer-head' },
      h('div', { className: 'dgp-viewer-title', title }, title),
      h('div', { className: 'dgp-viewer-actions' }, h(Button, { onClick: () => setAttempt((value) => value + 1) }, t('action.retry')))),
    current === null ? h(LoadingState, { label: t('media.loading'), t })
      : current.error !== undefined ? h(ErrorState, { message: describeError(current.error, t), onRetry: () => setAttempt((value) => value + 1), t })
        : h(MediaContent, { key: requestKey, result: current.result, path, oldPath, scope, t }))
}
