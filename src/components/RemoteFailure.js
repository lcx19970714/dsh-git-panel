import { h } from '../platform.js'

/** HTTP 状态而非宽泛的错误码决定恢复动作；保留平台原文。 */
export function RemoteFailure({ details, accounts = [], onReauthenticate, t, marker }) {
  const status = details?.status
  if (![401, 403, 404].includes(status)) return null
  const account = accounts.find((item) => item.id === details.accountId)
  const identity = account ? `${account.providerLabel} · ${account.label} (${account.login})`
    : details.accountLogin ? `${details.provider} · ${details.accountLabel} (${details.accountLogin})` : details.accountId
  return h('div', null,
    identity ? h('p', { className: 'dgp-settings-hint' }, t('remote.failedAccount', { account: identity })) : null,
    h('p', { className: 'dgp-settings-hint' }, t(status === 401 ? 'remote.authFailedHint' : status === 403 ? 'remote.forbiddenHint' : 'remote.notFoundHint')),
    status === 401 && details.accountId && typeof onReauthenticate === 'function'
      ? h('button', { type: 'button', className: 'dgp-btn', 'data-size': 'sm', 'data-variant': 'primary', [marker]: 'reauth', onClick: onReauthenticate }, t('remote.reauthenticate'))
      : null)
}
