export type FeishuEdition = 'feishu' | 'lark'

export interface ParsedUrl {
  host: string
  path: string
  query: Record<string, string>
}

function safeDecode(text: string): string {
  try {
    return decodeURIComponent(text.replace(/\+/g, ' '))
  } catch {
    return text
  }
}

/**
 * Parses an HTTPS URL without relying on global `URL` / `URLSearchParams`,
 * which are absent in Kettu's QuickJS sandbox.
 */
export function parseUrlParts(rawUrl: string): ParsedUrl {
  const withoutHash = rawUrl.split('#', 1)[0] ?? ''
  const qIndex = withoutHash.indexOf('?')
  const base = qIndex >= 0 ? withoutHash.slice(0, qIndex) : withoutHash
  const queryStr = qIndex >= 0 ? withoutHash.slice(qIndex + 1) : ''

  const afterScheme = base.replace(/^https?:\/\//i, '')
  const slashIndex = afterScheme.indexOf('/')
  const host = (slashIndex >= 0 ? afterScheme.slice(0, slashIndex) : afterScheme).toLowerCase()
  const path = slashIndex >= 0 ? afterScheme.slice(slashIndex) : '/'

  const query: Record<string, string> = {}
  if (queryStr !== '') {
    for (const pair of queryStr.split('&')) {
      if (!pair) continue
      const eq = pair.indexOf('=')
      if (eq < 0) {
        query[safeDecode(pair)] = ''
      } else {
        const key = safeDecode(pair.slice(0, eq))
        const value = safeDecode(pair.slice(eq + 1))
        if (key !== '') query[key] = value
      }
    }
  }

  return { host, path, query }
}

export function detectEditionFromUrl(rawUrl: string, fallback: FeishuEdition): FeishuEdition {
  const { host } = parseUrlParts(rawUrl)
  if (host === 'larksuite.com' || host.endsWith('.larksuite.com')) return 'lark'
  if (host === 'feishu.cn' || host.endsWith('.feishu.cn')) return 'feishu'
  return fallback
}

export function apiOriginFor(edition: FeishuEdition): string {
  return edition === 'lark' ? 'https://open.larksuite.com' : 'https://open.feishu.cn'
}

export function webOriginFor(edition: FeishuEdition): string {
  return edition === 'lark' ? 'https://www.larksuite.com' : 'https://www.feishu.cn'
}

export function formatFeishuTimestamp(raw: string | number | undefined | null): string | null {
  if (raw === undefined || raw === null || raw === '') return null
  const numeric = typeof raw === 'number' ? raw : Number(raw)
  if (!Number.isFinite(numeric) || numeric <= 0) return null
  // Feishu metadata timestamps are usually in Unix seconds.
  const ms = numeric < 1e12 ? numeric * 1000 : numeric
  const date = new Date(ms)
  if (Number.isNaN(date.getTime())) return null
  const pad = (n: number) => String(n).padStart(2, '0')
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())} ${pad(date.getHours())}:${pad(date.getMinutes())}`
}

export function truncateChars(text: string, maxChars: number): string {
  const chars = [...text]
  if (chars.length <= maxChars) return text
  return chars.slice(0, Math.max(0, maxChars - 1)).join('') + '…'
}

export function compactText(text: string, maxChars = 400): string {
  const normalized = text
    .replace(/\r\n/g, '\n')
    .replace(/\n{3,}/g, '\n\n')
    .replace(/[ \t]+/g, ' ')
    .trim()
  return truncateChars(normalized, maxChars)
}
