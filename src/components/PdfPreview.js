import { h, useEffect, useRef, useState } from '../platform.js'
import { Icon } from '../ui/Icon.js'
import { EmptyState, LoadingState } from './States.js'

const ASSET_ROOT = '/api/dsh-git/preview/'
const MAX_CANVAS_PIXELS = 8_000_000
const MAX_CANVAS_EDGE = 8192
const ZOOM_LEVELS = [0, 0.75, 1, 1.25, 1.5, 2, 3]

function PdfButton({ icon, label, disabled, onClick }) {
  return h('button', { type: 'button', className: 'dgp-btn', 'data-variant': 'ghost', 'data-size': 'sm', 'aria-label': label, title: label, disabled, onClick },
    h(Icon, { name: icon, size: 14 }))
}

export function PdfPreview({ blob, filename, t }) {
  const [document, setDocument] = useState(null)
  const [failure, setFailure] = useState(null)
  const [page, setPage] = useState(1)
  const [zoom, setZoom] = useState(0)
  const [width, setWidth] = useState(0)
  const [painted, setPainted] = useState(null)
  const [failedPaint, setFailedPaint] = useState(null)
  const area = useRef(null)
  const canvas = useRef(null)

  useEffect(() => {
    let active = true
    let task
    let ended = false
    const destroy = () => {
      if (task === undefined || ended) return
      ended = true
      void task.destroy().catch(() => {})
    }
    async function load() {
      try {
        const engine = await import(ASSET_ROOT + 'pdf.mjs')
        if (!active) return
        const assets = new URL(ASSET_ROOT, globalThis.location.href)
        engine.GlobalWorkerOptions.workerSrc = new URL('pdf.worker.mjs', assets).href
        const data = new Uint8Array(await blob.arrayBuffer())
        if (!active) return
        task = engine.getDocument({
          data,
          cMapUrl: new URL('cmaps/', assets).href,
          standardFontDataUrl: new URL('standard_fonts/', assets).href,
          wasmUrl: new URL('wasm/', assets).href,
          iccUrl: new URL('iccs/', assets).href,
          canvasMaxAreaInBytes: MAX_CANVAS_PIXELS * 4,
          isEvalSupported: false,
          enableXfa: false
        })
        task.onPassword = () => {
          if (active) setFailure('media.pdfPassword')
          destroy()
        }
        const pdf = await task.promise
        if (active && !ended) setDocument(pdf)
      } catch {
        if (active && !ended) { setFailure('media.pdfFailed'); destroy() }
      }
    }
    void load()
    return () => { active = false; destroy() }
  }, [blob])

  useEffect(() => {
    const node = area.current
    const observer = new ResizeObserver(([entry]) => setWidth(Math.floor(entry.contentRect.width)))
    observer.observe(node)
    return () => observer.disconnect()
  }, [])

  const activeWidth = zoom === 0 ? width : 0
  const renderKey = page + ':' + zoom + ':' + activeWidth
  useEffect(() => {
    if (document === null || (zoom === 0 && activeWidth <= 0)) return undefined
    const node = canvas.current
    let active = true
    let renderTask
    let pdfPage
    async function draw() {
      try {
        pdfPage = await document.getPage(page)
        if (!active) return
        const unit = pdfPage.getViewport({ scale: 1 })
        const cssScale = zoom === 0 ? activeWidth / unit.width : zoom * 96 / 72
        const cssWidth = Math.max(1, Math.floor(unit.width * cssScale))
        const cssHeight = Math.max(1, Math.floor(unit.height * cssScale))
        if (!Number.isFinite(cssWidth * cssHeight)) throw new Error('Invalid PDF page dimensions')
        const ratio = Math.min(globalThis.devicePixelRatio || 1, 2,
          MAX_CANVAS_EDGE / Math.max(cssWidth, cssHeight), Math.sqrt(MAX_CANVAS_PIXELS / (cssWidth * cssHeight)))
        const viewport = pdfPage.getViewport({ scale: cssScale * ratio })
        node.width = Math.max(1, Math.floor(viewport.width))
        node.height = Math.max(1, Math.floor(viewport.height))
        node.style.width = cssWidth + 'px'
        node.style.height = cssHeight + 'px'
        renderTask = pdfPage.render({ canvas: node, viewport })
        await renderTask.promise
        if (active) setPainted(renderKey)
      } catch {
        if (active) setFailedPaint(renderKey)
      } finally {
        // Release operator/image buffers from this page; the loading task owns the document.
        pdfPage?.cleanup()
      }
    }
    void draw()
    return () => { active = false; renderTask?.cancel() }
  }, [document, page, zoom, activeWidth])

  const count = document?.numPages ?? 0
  const pageLabel = t('media.pdfPage', { page, count })
  const error = failure ?? (failedPaint === renderKey ? 'media.pdfFailed' : null)
  const ready = !error && painted === renderKey
  return h('div', { className: 'dgp-media-body' },
    document === null ? null : h('div', { className: 'dgp-media-tools' },
      h(PdfButton, { icon: 'chevron-left', label: t('media.pdfPrevious'), disabled: page <= 1, onClick: () => setPage((value) => Math.max(1, value - 1)) }),
      h('span', { className: 'dgp-pdf-page', role: 'status' }, pageLabel),
      h(PdfButton, { icon: 'chevron-right', label: t('media.pdfNext'), disabled: page >= count, onClick: () => setPage((value) => Math.min(count, value + 1)) }),
      h('select', { className: 'dgp-pdf-zoom', value: zoom, 'aria-label': t('media.pdfZoom'), onChange: (event) => setZoom(Number(event.currentTarget.value)) },
        ZOOM_LEVELS.map((level) => h('option', { key: level, value: level }, level === 0 ? t('media.pdfFit') : Math.round(level * 100) + '%')))),
    h('div', { className: 'dgp-pdf-scroll', tabIndex: 0, role: 'region', 'aria-label': filename },
      h('div', { className: 'dgp-pdf-area', ref: area },
        error ? h(EmptyState, { icon: 'file', title: t(error) }) : ready ? null : h(LoadingState, { t }),
        h('canvas', { key: renderKey, ref: canvas, hidden: !ready, role: 'img', 'aria-label': filename + ' · ' + pageLabel }),
        ready ? h('p', { className: 'dgp-note' }, t('media.pdfAccessibilityNote')) : null)))
}
