import { h, useEffect, useId, useRef, useState } from '../platform.js'
import * as api from '../api.js'
import { readDrafts, writeDraft } from '../util/draft-cache.js'
import { parseConflicts, acceptConflictBlock } from '../util/conflicts.js'

export function ConflictView({ rootPath, path, onResolved, onOpenFile, t }) {
  const [记录, 设置记录] = useState(null)
  const [草稿, 设置草稿] = useState(null)
  const [错误, 设置错误] = useState(null)
  const [忙碌, 设置忙碌] = useState(false)
  const [序号, 设置序号] = useState(0)
  const 编辑器 = useRef(null)
  const id = useId()

  useEffect(() => {
    const 控制器 = new AbortController()
    设置错误(null)
    设置记录(null)
    api.readConflict({ rootPath, path }, { signal: 控制器.signal }).then((数据) => {
      if (控制器.signal.aborted) return
      设置记录(数据)
      if (数据.working.kind === 'text') {
        const 缓存 = readDrafts(rootPath).get(path)
        const 当前 = 缓存 !== undefined && 缓存.text !== 缓存.savedText ? 缓存 : {
          text: 数据.working.text, savedText: 数据.working.text, hash: 数据.working.hash,
          eol: 数据.working.eol, bom: 数据.working.bom
        }
        设置草稿(当前)
        if (当前.hash !== 数据.working.hash) 设置错误(t('conflict.changed'))
      } else 设置草稿(null)
    }, (失败) => {
      if (!控制器.signal.aborted) 设置错误(api.describeError(失败, t))
    })
    return () => 控制器.abort()
  }, [rootPath, path, 序号, t])

  function 更新草稿(当前) {
    设置草稿(当前)
    writeDraft(rootPath, path, 当前)
  }

  async function 保存() {
    设置忙碌(true)
    设置错误(null)
    try {
      const 结果 = await api.writeFile({ rootPath, path, text: 草稿.text, expectedHash: 草稿.hash, eol: 草稿.eol, bom: 草稿.bom })
      更新草稿({ ...草稿, savedText: 草稿.text, hash: 结果.hash })
      设置记录({ ...记录, working: { ...记录.working, hash: 结果.hash, text: 草稿.text } })
    } catch (失败) { 设置错误(api.describeError(失败, t)) }
    finally { 设置忙碌(false) }
  }

  async function 标记解决() {
    设置忙碌(true)
    设置错误(null)
    try {
      await api.resolveConflict({ rootPath, path, token: 记录.token, expectedHash: 记录.working.hash })
      await onResolved()
    } catch (失败) { 设置错误(api.describeError(失败, t)) }
    finally { 设置忙碌(false) }
  }

  const 解析 = 草稿 === null ? { blocks: [], malformed: false } : parseConflicts(草稿.text)
  const 未保存 = 草稿 !== null && 草稿.text !== 草稿.savedText
  const 可标记 = 记录 !== null && !未保存 && 解析.blocks.length === 0 && !解析.malformed
  const 按钮 = (key, 文案, 动作, 禁用 = false) => h('button', {
    type: 'button', className: 'dgp-btn', 'data-size': 'sm', 'data-dgp-conflict-action': key,
    disabled: 忙碌 || 禁用 || (记录 === null && key !== 'refresh' && key !== 'open'), onClick: 动作
  }, 文案)

  return h('section', { className: 'dgp-conflict', 'data-dgp-conflict': path, 'aria-busy': 忙碌 },
    h('div', { className: 'dgp-conflict-head' },
      h('strong', { className: 'dgp-oneline', title: path }, path),
      h('span', { role: 'status' }, t(未保存 ? 'editor.unsaved' : 'conflict.title'))),
    h('div', { className: 'dgp-conflict-actions' },
      草稿 === null ? null : 按钮('save', t('editor.save'), 保存, !未保存),
      按钮('resolve', t('conflict.resolve'), 标记解决, !可标记),
      按钮('refresh', t('conflict.refresh'), () => 设置序号((n) => n + 1)),
      按钮('open', t('conflict.open'), onOpenFile)),
    错误 === null ? null : h('p', { className: 'dgp-conflict-error', role: 'alert' }, 错误),
    记录 === null ? (错误 === null ? h('p', null, t('conflict.loading')) : null) : h('div', { className: 'dgp-conflict-body' },
      h('p', { className: 'dgp-conflict-note' }, t('conflict.sidesHint')),
      h('div', { className: 'dgp-conflict-sides' }, ['ours', 'theirs', 'base'].map((side) => h('details', { key: side },
        h('summary', null, t('conflict.' + side)),
        h('pre', null, 记录.sides[side] === null ? t('conflict.absent')
          : 记录.sides[side].kind === 'binary' ? t('conflict.binary') : 记录.sides[side].text)))),
      草稿 === null
        ? h('p', { className: 'dgp-conflict-note' }, t(记录.working.kind === 'missing' ? 'conflict.deleted' : 'conflict.binaryHint'))
        : h('form', { className: 'dgp-conflict-form', onSubmit: (事件) => { 事件.preventDefault(); if (!忙碌 && 未保存) 保存() } },
          h('div', { className: 'dgp-conflict-blocks' }, 解析.blocks.map((块, index) => h('div', { key: 块.start, className: 'dgp-conflict-block' },
            h('strong', null, t('conflict.block', { count: index + 1 })),
            h('div', { className: 'dgp-conflict-sides' }, ['ours', 'theirs'].map((side) => h('div', { key: side },
              h('pre', null, 块[side]),
              按钮(side + '-' + index, t('conflict.accept.' + side), () => {
                更新草稿({ ...草稿, text: acceptConflictBlock(草稿.text, 块, side) })
                编辑器.current.focus()
              }))))))),
          h('label', { htmlFor: id }, t('conflict.result')),
          h('textarea', {
            id, name: 'result', ref: 编辑器, className: 'dgp-conflict-editor', value: 草稿.text,
            spellCheck: false, autoCorrect: 'off', autoCapitalize: 'none', disabled: 忙碌,
            onChange: (事件) => 更新草稿({ ...草稿, text: 事件.target.value }),
            onKeyDown: (事件) => {
              if ((事件.ctrlKey || 事件.metaKey) && 事件.key === 's') {
                事件.preventDefault()
                if (!忙碌 && 未保存) 保存()
              }
            }
          }),
          h('p', { className: 'dgp-conflict-note', role: 'status' }, t(解析.malformed ? 'conflict.malformed'
            : 解析.blocks.length > 0 ? 'conflict.remaining' : 未保存 ? 'conflict.saveFirst' : 'conflict.ready', { count: 解析.blocks.length }))))
  )
}
