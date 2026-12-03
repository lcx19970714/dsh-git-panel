/**
 * src/components/RemoteDetail.js —— 远端仓库右侧详情：分支 / Issues / PR
 * 展示仓库概况与远端活动；数据请求由 Panel 管理。
 */
import { h, useEffect, useState } from '../platform.js'
import { Icon } from '../ui/Icon.js'
import { formatDateTime } from '../util/time.js'
import { BranchList } from './BranchList.js'

function Section(props) {
  const { title, total, items, emptyLabel, openLabel, onOpen, t, kind } = props
  const countText = total === null ? t('detail.countUnknown') : t('detail.countOf', { count: total })
  return h('section', { className: 'dgp-detail-section', 'data-dgp-section': kind },
    h('div', { className: 'dgp-detail-head' },
      h('span', { className: 'dgp-detail-title' }, title),
      h('span', { className: 'dgp-detail-count', 'data-dgp-count': kind }, countText),
      h('button', { type: 'button', className: 'dgp-btn', 'data-size': 'sm', 'data-variant': 'ghost',
        'data-dgp-open': kind, onClick: () => onOpen() }, openLabel, h(Icon, { name: 'external', size: 12 }))),
    items.length === 0
      ? h('p', { className: 'dgp-detail-empty' }, emptyLabel)
      : h('ul', { className: 'dgp-detail-list' },
        items.map((item, index) => h('li', { key: String(item.number ?? index), className: 'dgp-detail-item' },
          h('button', { type: 'button', className: 'dgp-detail-link', title: item.title, 'data-dgp-item': kind,
            onClick: () => {
              if (kind === 'pulls' && item.number !== null) { props.onOpenPull(item.number); return }
              onOpen(item.url)
            } }, (item.number === null ? '' : '#' + item.number + ' ') + item.title),
          h('span', { className: 'dgp-detail-meta' },
            item.author === '' ? null : h('span', { className: 'dgp-detail-author' }, item.author),
            item.createdAt !== '' ? h('span', null, t('detail.created', { time: formatDateTime(Date.parse(item.createdAt)) })) : null,
            item.updatedAt !== '' && item.updatedAt !== item.createdAt
              ? h('span', null, t('detail.updated', { time: formatDateTime(Date.parse(item.updatedAt)) })) : null)))))
}

function renderPullSection({ pullState, setPullState, mergedData, mergedState, pulls, selection, repo, props, t }) {
  // 保留公开 PR 列表原有的完整时间元数据渲染。
  const 状态标签 = ['open', 'merged'].map((state) => h('button', {
    type: 'button',
    role: 'tab',
    'aria-selected': pullState === state,
    tabIndex: pullState === state ? 0 : -1,
    'data-dgp-pull-tab': state,
    onClick: () => {
      setPullState(state)
      if (state === 'merged' && !mergedState?.loading) props.onLoadMergedPulls(selection)
    },
    onKeyDown: (event) => {
      if (event.key !== 'ArrowLeft' && event.key !== 'ArrowRight') return
      event.preventDefault()
      const 下一个状态 = state === 'open' ? 'merged' : 'open'
      setPullState(下一个状态)
      event.currentTarget.parentElement.querySelector('[data-dgp-pull-tab="' + 下一个状态 + '"]').focus()
      if (下一个状态 === 'merged' && !mergedState?.loading) props.onLoadMergedPulls(selection)
    }
  }, t(state === 'open' ? 'detail.unmerged' : 'detail.merged')))

  const 列表内容 = pullState === 'merged' && mergedState?.error
    ? h('div', { role: 'alert', className: 'dgp-detail-failure' }, mergedState.error,
      h('button', { type: 'button', className: 'dgp-btn', 'data-size': 'sm', onClick: () => props.onLoadMergedPulls(selection) }, t('action.retry')))
    : pullState === 'merged' && mergedState?.loading && mergedData === null
    ? h('p', { className: 'dgp-detail-empty' }, t('detail.loadingMerged'))
    : pulls.items.length === 0
      ? h('p', { className: 'dgp-detail-empty' }, t(pullState === 'open' ? 'detail.noPulls' : 'detail.noMergedPulls'))
      : h('ul', { className: 'dgp-detail-list' }, pulls.items.map((item, index) => (
        h('li', { key: String(item.number ?? index), className: 'dgp-detail-item' },
          h('button', {
            type: 'button', className: 'dgp-detail-link', title: item.title, 'data-dgp-item': 'pulls',
            onClick: () => item.number !== null && props.onOpenPull(item.number)
          }, (item.number === null ? '' : '#' + item.number + ' ') + item.title),
          h('span', { className: 'dgp-detail-meta' },
            item.author ? h('span', { className: 'dgp-detail-author' }, item.author) : null,
            item.createdAt ? h('span', null, t('detail.created', { time: formatDateTime(Date.parse(item.createdAt)) })) : null,
            item.updatedAt && item.updatedAt !== item.createdAt
              ? h('span', null, t('detail.updated', { time: formatDateTime(Date.parse(item.updatedAt)) })) : null)))))

  return h('section', { className: 'dgp-detail-section', 'data-dgp-section': 'pulls' },
    h('div', { className: 'dgp-detail-head' },
      h('span', { className: 'dgp-detail-title' }, t('detail.pulls')),
      h('div', { role: 'tablist', 'aria-label': t('detail.pulls'), className: 'dgp-detail-tabs' }, 状态标签),
      h('span', { className: 'dgp-detail-count', 'data-dgp-count': 'pulls' },
        pulls.total === null ? t('detail.countUnknown') : t(pullState === 'merged' ? 'detail.mergedCount' : 'detail.countOf', { count: pulls.total })),
      h('button', {
        type: 'button', className: 'dgp-btn', 'data-size': 'sm', 'data-variant': 'ghost', 'data-dgp-open': 'pulls',
        onClick: () => props.onOpenUrl(repo.pullsUrl)
      }, t('detail.openOnWeb'), h(Icon, { name: 'external', size: 12 }))),
    h('div', {
      role: 'tabpanel', 'aria-label': t(pullState === 'open' ? 'detail.unmerged' : 'detail.merged'),
      tabIndex: 0, 'data-dgp-pull-panel': pullState
    }, 列表内容,
      pullState === 'merged' && mergedData?.truncated
        ? h('p', { className: 'dgp-detail-empty' }, t('detail.mergedLimited')) : null))
}

export function RemoteDetail(props) {
  const { selection, detail, branchState, t } = props
  const [pullState, setPullState] = useState('open')
  useEffect(() => { setPullState('open') }, [selection?.accountId, selection?.fullName])

  if (selection === null) return h('div', { className: 'dgp-viewer' },
    h('div', { className: 'dgp-state', 'data-dgp-detail': 'empty' },
      h('div', { className: 'dgp-state-icon' }, h(Icon, { name: 'file-diff', size: 24 })),
      h('div', { className: 'dgp-state-title' }, t('detail.pickRepo')),
      h('div', { className: 'dgp-state-desc' }, t('detail.pickRepoHint'))))
  if (detail === null || detail.loading) return h('div', { className: 'dgp-viewer' },
    h('div', { className: 'dgp-state', 'data-dgp-detail': 'loading' },
      h('div', { className: 'dgp-state-icon' }, h('span', { className: 'dgp-spinner' })),
      h('div', { className: 'dgp-state-title' }, t('detail.loading', { name: selection.fullName }))))
  if (detail.error !== null) return h('div', { className: 'dgp-viewer' },
    h('div', { className: 'dgp-state', 'data-dgp-detail': 'error' },
      h('div', { className: 'dgp-state-icon' }, h(Icon, { name: 'warning', size: 24 })),
      h('div', { className: 'dgp-state-title' }, t('detail.failed')),
      h('div', { className: 'dgp-state-desc' }, detail.error),
      h('button', { type: 'button', className: 'dgp-btn', 'data-size': 'sm', onClick: props.onRetry }, t('action.retry'))))

  const data = detail.data
  if (data.accountId !== selection.accountId || data.repo.fullName !== selection.fullName) return h('div', { className: 'dgp-viewer' },
    h('div', { className: 'dgp-state', 'data-dgp-detail': 'loading' },
      h('div', { className: 'dgp-state-icon' }, h('span', { className: 'dgp-spinner' })),
      h('div', { className: 'dgp-state-title' }, t('detail.loading', { name: selection.fullName }))))
  const repo = data.repo
  const sizeText = repo.sizeKb > 0 ? t('detail.sizeKb', { size: repo.sizeKb }) : ''
  const meta = [repo.language, sizeText].filter((part) => part !== '').join(' · ')
  const mergedState = props.mergedPulls
  const mergedData = mergedState?.data?.accountId === selection.accountId && mergedState?.data?.fullName === selection.fullName
    ? mergedState.data : null
  const pulls = pullState === 'open' ? data.pulls : (mergedData ?? { total: null, items: [] })

  return h('div', { className: 'dgp-detail', 'data-dgp-detail': 'repo' },
    h('div', { className: 'dgp-detail-top' },
      h('div', { className: 'dgp-detail-name-row' },
        h('span', { className: 'dgp-detail-name dgp-oneline', title: repo.fullName }, repo.fullName),
        repo.private === true ? h('span', { className: 'dgp-remote-badge' }, t('remote.private')) : null),
      h('div', { className: 'dgp-detail-actions' },
        h('button', { type: 'button', className: 'dgp-btn', 'data-size': 'sm', 'data-variant': 'primary',
          'data-dgp-detail-clone': repo.fullName, onClick: () => props.onClone(selection) }, t('remote.clone')),
        h('button', { type: 'button', className: 'dgp-btn', 'data-size': 'sm', 'data-dgp-detail-open': 'repo',
          onClick: () => props.onOpenUrl(repo.htmlUrl) }, t('remote.openWeb'), h(Icon, { name: 'external', size: 12 })))),
    repo.description === '' ? null : h('p', { className: 'dgp-detail-desc' }, repo.description),
    h('div', { className: 'dgp-detail-meta' }, meta === '' ? null : h('span', null, meta),
      h('span', null, t('detail.stars', { count: repo.stars })), h('span', null, t('detail.forks', { count: repo.forks })),
      repo.updatedAt === '' ? null : h('span', null, t('remote.updatedAt', { time: formatDateTime(Date.parse(repo.updatedAt)) }))),
    data.failures.map((failure) => h('p', { key: failure.section, className: 'dgp-detail-failure' },
      t('detail.sectionFailed', { section: t('detail.' + failure.section), message: failure.message }))),
    h(BranchList, {
      key: selection.accountId + '#' + selection.fullName, selection, state: branchState,
      onReloadBranches: props.onReloadBranches, onFetchBranches: props.onFetchBranches, onSwitchBranch: props.onSwitchBranch,
      onTrackBranch: props.onTrackBranch, onDeleteLocalBranch: props.onDeleteLocalBranch,
      onDeleteRemoteBranch: props.onDeleteRemoteBranch, onOpenUrl: props.onOpenUrl, t
    }),
    h(Section, { kind: 'issues', title: t('detail.issues'), total: data.issues.total, items: data.issues.items,
      emptyLabel: t('detail.noIssues'), openLabel: t('detail.openOnWeb'),
      onOpen: (url) => props.onOpenUrl(url || repo.issuesUrl), t }),
    renderPullSection({ pullState, setPullState, mergedData, mergedState, pulls, selection, repo, props, t })
  )
}
