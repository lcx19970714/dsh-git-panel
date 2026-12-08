/** 把 PTY 的控制序列从文本日志移除；状态跨数据块保留，不把脚本输出当 HTML。 */
export function createTerminalTextFilter() {
  let 状态 = 'text'
  return function 过滤(片段) {
    let 文本 = ''
    for (const 字符 of 片段) {
      if (状态 === 'text') {
        if (字符 === '\x1b') 状态 = 'escape'
        else if (字符 === '\n' || 字符 === '\t' || 字符 >= ' ' && 字符 !== '\x7f') 文本 += 字符
      } else if (状态 === 'escape') {
        if (字符 === '[') 状态 = 'csi'
        else if (字符 === ']' || 字符 === 'P' || 字符 === '^' || 字符 === '_') 状态 = 'string'
        else if (字符 >= '0' && 字符 <= '~') 状态 = 'text'
      } else if (状态 === 'csi') {
        if (字符 >= '@' && 字符 <= '~') 状态 = 'text'
      } else if (状态 === 'string') {
        if (字符 === '\x07') 状态 = 'text'
        else if (字符 === '\x1b') 状态 = 'string-escape'
      } else if (状态 === 'string-escape') {
        状态 = 字符 === '\\' ? 'text' : 'string'
      }
    }
    return 文本
  }
}
