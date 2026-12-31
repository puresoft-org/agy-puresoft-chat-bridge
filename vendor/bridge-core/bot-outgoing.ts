import { BOT_SUMMARY_COLLAPSE_THRESHOLD, countMessageChars } from './chat-collapse.ts'

function compact(text: string, limit: number) {
  return Array.from(text.trim().replace(/\s+/g, ' ')).slice(0, limit).join('').trimEnd()
}

// Use the first readable sentence, skipping fenced code, link destinations and list markup.
function fallbackSummary(content: string) {
  let fence = ''
  for (const line of content.split(/\r?\n/)) {
    const marker = line.trimStart().match(/^(`{3,}|~{3,})/)?.[1]
    if (fence) {
      if (marker?.startsWith(fence)) fence = ''
      continue
    }
    if (marker) { fence = marker; continue }
    const text = line.trim()
      .replace(/^(?:(?:#{1,6}|>|[-+*]|\d+[.)])\s+)+(?:\[[ xX]\]\s+)?/, '')
      .replace(/!?\[([^\[\]]*)\]\((?:[^()]|\([^()]*\))*\)/g, '$1')
      .replace(/<?https?:\/\/[^\s<>，。！？；]+>?/gi, '')
      .replace(/[*`~]|_{2,}/g, '')
      .trim()
    if (!text || /^[-=#|: ]+$/.test(text)) continue
    const sentence = text.split(/[。！？!?]|\.(?=\s|$)/, 1)[0] || text
    return compact(sentence, 99) + '…'
  }
  return '查看完整消息…'
}

function withFallback(content: string) {
  return countMessageChars(content) > BOT_SUMMARY_COLLAPSE_THRESHOLD
    ? { content, summary: fallbackSummary(content) } : { content }
}

export function prepareBotOutgoingMessage(content: string, explicitSummary?: string) {
  const summary = compact(explicitSummary ?? '', BOT_SUMMARY_COLLAPSE_THRESHOLD)
  if (summary) return { content, summary }
  if (countMessageChars(content) <= BOT_SUMMARY_COLLAPSE_THRESHOLD) return { content }
  const newline = content.indexOf('\n')
  if (newline >= 0) {
    const first = content.slice(0, newline).trim()
    const match = first.match(/^(?:摘要\s*[:：](.+)|\[摘要\s*[:：](.+)\]|【摘要】\s*[:：]?(.*))$/)
    if (match) {
      const extracted = compact(match[1] ?? match[2] ?? match[3], BOT_SUMMARY_COLLAPSE_THRESHOLD)
      const body = content.slice(newline + 1).replace(/^(?:[ \t]*\r?\n)+/, '')
      if (extracted && body.trim()) return { content: body, summary: extracted }
    }
  }
  return { content, summary: fallbackSummary(content) }
}

// Extract only once. A continuation can start with a literal “摘要：” inside the original body.
export function* botReplyParts(content: string, explicitSummary?: string) {
  if (!content.trim()) return
  const prepared = prepareBotOutgoingMessage(content, explicitSummary)
  const limit = 32768
  if (prepared.content.length <= limit) {
    yield prepared
    return
  }
  const chars = Array.from(prepared.content)
  for (let offset = 0; offset < chars.length; offset += limit) {
    const part = chars.slice(offset, offset + limit).join('')
    if (part.trim()) yield offset === 0 ? { ...prepared, content: part } : withFallback(part)
  }
}
