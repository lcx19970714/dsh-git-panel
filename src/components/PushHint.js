/** 分支日常操作只有「同步」；远端已删除的分支仍单独收尾，避免重建。 */
import { h } from '../platform.js'

export function PushHint(props) {
  const { branch, sync, t, onSync, onCleanup, busy, error } = props
  const deleted = sync.state === 'remote-deleted'

  return h('div', { className: 'dgp-push-hint', 'data-dgp-sync': sync.state, 'aria-busy': busy === true },
    h('p', { className: 'dgp-push-hint-title' },
      deleted ? t('sync.deletedTitle', { branch })
        : sync.state === 'never-pushed' ? t('sync.neverTitle')
          : t('sync.pending', { local: sync.ahead, remote: sync.behind })),
    deleted ? h('p', { className: 'dgp-push-hint-why' }, t('sync.deletedWhy')) : null,
    h('div', { className: 'dgp-push-hint-action' },
      h('button', {
        type: 'button',
        className: 'dgp-btn',
        'data-size': 'sm',
        'data-variant': 'primary',
        ...(deleted ? { 'data-dgp-cleanup-run': 'true' } : { 'data-dgp-sync-run': 'true' }),
        disabled: busy === true,
        onClick: () => { if (!busy) (deleted ? onCleanup : onSync)() }
      }, t(deleted ? (busy ? 'sync.cleaning' : 'sync.cleanupRun') : (busy ? 'sync.running' : 'sync.run')))),
    deleted ? h('p', { className: 'dgp-push-hint-after' }, t('sync.deletedAfter')) : null,
    deleted ? h('p', { className: 'dgp-push-hint-after' }, t('sync.deletedNext')) : null,
    h('p', { className: 'dgp-push-hint-error', 'data-dgp-sync-error': 'true', 'aria-live': 'polite' }, error))
}
