/** 分支日常操作只有「同步」；远端已删除的分支仍单独收尾，避免重建。 */
import { h } from '../platform.js'

export function PushHint(props) {
  const { branch, sync, t, onSync, onCleanup, busy, blocked = false, error, conflicted = 0, inProgress = null, onResolve } = props
  const 冲突中 = conflicted > 0
  const 操作中 = inProgress !== null
  const deleted = sync.state === 'remote-deleted'

  return h('div', { className: 'dgp-push-hint', 'data-dgp-sync': sync.state, 'aria-busy': busy === true },
    h('p', { className: 'dgp-push-hint-title' },
      冲突中 ? t('conflict.summary', { count: conflicted })
        : 操作中 ? t('conflict.operation.' + inProgress)
        : deleted ? t('sync.deletedTitle', { branch })
        : sync.state === 'never-pushed' ? t('sync.neverTitle')
          : t('sync.pending', { local: sync.ahead, remote: sync.behind })),
    !冲突中 && !操作中 && deleted ? h('p', { className: 'dgp-push-hint-why' }, t('sync.deletedWhy')) : null,
    操作中 && !冲突中 ? h('p', { className: 'dgp-push-hint-why' }, t(inProgress === 'merge' ? 'conflict.commitMerge' : 'conflict.continueExternal')) : null,
    !操作中 || 冲突中 ? h('div', { className: 'dgp-push-hint-action' },
      h('button', {
        type: 'button',
        className: 'dgp-btn',
        'data-size': 'sm',
        'data-variant': 'primary',
        ...(冲突中 ? { 'data-dgp-resolve-run': 'true' } : deleted ? { 'data-dgp-cleanup-run': 'true' } : { 'data-dgp-sync-run': 'true' }),
        disabled: busy === true || blocked === true,
        onClick: () => { if (!busy) (冲突中 ? onResolve : deleted ? onCleanup : onSync)() }
      }, t(冲突中 ? 'conflict.inspect' : deleted ? (busy ? 'sync.cleaning' : 'sync.cleanupRun') : (busy ? 'sync.running' : 'sync.run')))) : null,
    !冲突中 && !操作中 && deleted ? h('p', { className: 'dgp-push-hint-after' }, t('sync.deletedAfter')) : null,
    !冲突中 && !操作中 && deleted ? h('p', { className: 'dgp-push-hint-after' }, t('sync.deletedNext')) : null,
    h('p', { className: 'dgp-push-hint-error', 'data-dgp-sync-error': 'true', 'aria-live': 'polite' }, 冲突中 || 操作中 ? null : error))
}
