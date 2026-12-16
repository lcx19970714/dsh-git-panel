/** Git merge / diff3 标记解析；区间按原文字符偏移，替换不会改动块外文本。 */
export function parseConflicts(text) {
  const 标记 = /^(<{7,}|\|{7,}|={7,}|>{7,})(?: [^\n]*)?\r?$/gm
  const blocks = []
  let 当前 = null
  let malformed = false
  for (const 匹配 of text.matchAll(标记)) {
    const 符号 = 匹配[1][0]
    const 结束 = 匹配.index + 匹配[0].length + (text[匹配.index + 匹配[0].length] === '\n' ? 1 : 0)
    if (符号 === '<' && 当前 === null) {
      当前 = { start: 匹配.index, width: 匹配[1].length, oursStart: 结束, oursEnd: null, theirsStart: null }
    } else if (当前 !== null && 匹配[1].length === 当前.width && 符号 === '|' && 当前.oursEnd === null && 当前.theirsStart === null) {
      当前.oursEnd = 匹配.index
    } else if (当前 !== null && 匹配[1].length === 当前.width && 符号 === '=' && 当前.theirsStart === null) {
      if (当前.oursEnd === null) 当前.oursEnd = 匹配.index
      当前.theirsStart = 结束
    } else if (当前 !== null && 匹配[1].length === 当前.width && 符号 === '>' && 当前.theirsStart !== null) {
      blocks.push({ start: 当前.start, end: 结束, ours: text.slice(当前.oursStart, 当前.oursEnd), theirs: text.slice(当前.theirsStart, 匹配.index) })
      当前 = null
    } else if (当前 !== null || 符号 === '<' || 符号 === '>' || 符号 === '|') {
      malformed = true
    }
  }
  return { blocks, malformed: malformed || 当前 !== null }
}

export function acceptConflictBlock(text, block, side) {
  return text.slice(0, block.start) + block[side] + text.slice(block.end)
}
