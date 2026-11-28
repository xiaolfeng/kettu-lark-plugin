import { apiOriginFor, type FeishuEdition } from './url'

interface CachedToken {
  token: string
  expireAt: number
}

export interface FeishuCredentials {
  edition: FeishuEdition
  appId: string
  appSecret: string
}

const TOKEN_REFRESH_BUFFER_MS = 5 * 60 * 1000
const memoryTokens = new Map<FeishuEdition, CachedToken>()
const inFlightTokens = new Map<FeishuEdition, Promise<string>>()

function storageKey(edition: FeishuEdition): string {
  return `tenant_token:${edition}`
}

export async function readCredentials(): Promise<FeishuCredentials> {
  const [rawEdition, rawAppId, appSecret] = await Promise.all([
    kettu.call('settings.get', 'edition'),
    kettu.call('settings.get', 'appId'),
    kettu.call('settings.secret', 'appSecret'),
  ])
  const edition: FeishuEdition = rawEdition === 'lark' ? 'lark' : 'feishu'
  const appId = typeof rawAppId === 'string' ? rawAppId.trim() : ''
  return {
    edition,
    appId,
    appSecret: typeof appSecret === 'string' ? appSecret.trim() : '',
  }
}

export async function readFetchSummarySetting(): Promise<boolean> {
  const value = await kettu.call('settings.get', 'fetchSummary')
  return value !== false
}

export async function invalidateToken(edition?: FeishuEdition): Promise<void> {
  const targets: FeishuEdition[] = edition ? [edition] : ['feishu', 'lark']
  for (const target of targets) {
    memoryTokens.delete(target)
    await kettu.call('storage.delete', storageKey(target)).catch(() => undefined)
  }
}

export function getCachedTokenExpiry(edition: FeishuEdition): number | null {
  const entry = memoryTokens.get(edition)
  if (!entry || entry.expireAt <= Date.now()) return null
  return entry.expireAt
}

async function fetchTenantToken(edition: FeishuEdition, creds: FeishuCredentials): Promise<string> {
  if (!creds.appId || !creds.appSecret) {
    throw new Error('请先在插件设置中填写飞书 App ID 与 App Secret。')
  }
  const url = `${apiOriginFor(edition)}/open-apis/auth/v3/tenant_access_token/internal`
  const res = await kettu.call('network.fetch', url, {
    method: 'POST',
    headers: { 'content-type': 'application/json; charset=utf-8' },
    body: JSON.stringify({
      app_id: creds.appId,
      app_secret: creds.appSecret,
    }),
  })
  let data: { code?: number; msg?: string; tenant_access_token?: string; expire?: number }
  try {
    data = JSON.parse(res.body) as typeof data
  } catch {
    throw new Error(`飞书鉴权响应异常（HTTP ${res.status}）`)
  }
  if (res.status !== 200 || data.code !== 0 || !data.tenant_access_token) {
    throw new Error(`飞书鉴权失败：${data.msg ?? `HTTP ${res.status}`}${data.code !== undefined ? ` (${data.code})` : ''}`)
  }
  const ttlSec = typeof data.expire === 'number' && data.expire > 0 ? data.expire : 7200
  const expireAt = Date.now() + Math.max(60_000, ttlSec * 1000 - TOKEN_REFRESH_BUFFER_MS)
  const cached: CachedToken = { token: data.tenant_access_token, expireAt }
  memoryTokens.set(edition, cached)
  await kettu.call('storage.set', storageKey(edition), cached).catch(() => undefined)
  return cached.token
}

/**
 * Returns a valid `tenant_access_token` using memory cache -> persistent storage -> Open API,
 * deduplicating concurrent refreshes per edition.
 */
export async function getTenantToken(edition: FeishuEdition, forceRefresh = false): Promise<string> {
  if (!forceRefresh) {
    const mem = memoryTokens.get(edition)
    if (mem && mem.expireAt > Date.now()) return mem.token

    const stored = (await kettu.call('storage.get', storageKey(edition)).catch(() => null)) as
      | Partial<CachedToken>
      | null
    if (stored && typeof stored.token === 'string' && typeof stored.expireAt === 'number' && stored.expireAt > Date.now()) {
      const valid: CachedToken = { token: stored.token, expireAt: stored.expireAt }
      memoryTokens.set(edition, valid)
      return valid.token
    }
  } else {
    memoryTokens.delete(edition)
  }

  const existing = inFlightTokens.get(edition)
  if (existing) return existing

  const pending = (async () => {
    const creds = await readCredentials()
    return fetchTenantToken(edition, creds)
  })().finally(() => {
    inFlightTokens.delete(edition)
  })
  inFlightTokens.set(edition, pending)
  return pending
}
