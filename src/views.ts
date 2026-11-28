import type {
  ViewActionRequest,
  ViewActionResult,
  ViewData,
  ViewRequest,
} from '../types/kettu-plugin-api'
import { clearCardCache } from './cards'
import { clearMentionCache } from './mentions'
import {
  getCachedTokenExpiry,
  getTenantToken,
  invalidateToken,
  readCredentials,
} from './feishu/auth'
import { apiOriginFor } from './feishu/url'

function maskAppId(appId: string): string {
  if (!appId) return '未设置'
  if (appId.length <= 8) return `${appId.slice(0, 2)}***`
  return `${appId.slice(0, 6)}...${appId.slice(-4)}`
}

function formatExpiry(ms: number | null, isZh: boolean): string {
  if (ms === null) return isZh ? '尚未缓存（将在首次请求时获取）' : 'Not cached yet'
  const minutes = Math.max(0, Math.round((ms - Date.now()) / 60_000))
  return isZh ? `有效（约 ${minutes} 分钟后刷新）` : `Active (refreshes in ~${minutes}m)`
}

export async function handleViewData(request: ViewRequest): Promise<ViewData> {
  if (request.view !== 'connection') {
    throw new Error(`Unknown view: ${request.view}`)
  }
  const isZh = request.locale === 'zh-CN'
  const creds = await readCredentials()
  const expiry = getCachedTokenExpiry(creds.edition)
  const configured = Boolean(creds.appId && creds.appSecret)

  return {
    title: isZh ? '飞书开放平台连接状态' : 'Feishu / Lark Connection',
    subtitle: apiOriginFor(creds.edition),
    icon: 'info',
    badges: [
      configured
        ? { text: isZh ? '凭据已配置' : 'Configured', tone: 'success' }
        : { text: isZh ? '待填写凭据' : 'Needs Setup', tone: 'warning' },
    ],
    fields: [
      {
        label: isZh ? '默认平台版本' : 'Edition',
        value: creds.edition === 'lark' ? 'Lark (open.larksuite.com)' : '飞书 (open.feishu.cn)',
      },
      {
        label: 'App ID',
        value: maskAppId(creds.appId),
        mono: true,
      },
      {
        label: 'App Secret',
        value: creds.appSecret ? (isZh ? '已保存在钥匙串' : 'Saved in Keychain') : isZh ? '未设置' : 'Not set',
      },
      {
        label: 'Tenant Token',
        value: formatExpiry(expiry, isZh),
      },
    ],
    body: isZh
      ? [
          '### 建议开通的飞书应用权限',
          '- `drive:drive:readonly` / `wiki:wiki:readonly`：读取文档与知识库元数据',
          '- `docx:document:readonly`：读取云文档内容摘要与 `@` 上下文正文',
          '- `bitable:app:readonly` / `sheets:spreadsheet:readonly`：读取多维表格与电子表格详情',
          '- `contact:user.base:readonly`：在卡片中显示文档作者/编辑者的真实姓名与职位',
          '',
          '提示：确认已将目标文档/知识库授权给该自建应用（或开启企业全员可读范围）。',
        ].join('\n')
      : [
          '### Recommended Feishu Scopes',
          '- `drive:drive:readonly`, `wiki:wiki:readonly` for document & wiki link cards',
          '- `docx:document:readonly` for summaries and `@` mentions',
          '- `bitable:app:readonly`, `sheets:spreadsheet:readonly` for Bitable & Sheets',
          '- `contact:user.base:readonly` for author name and title in link cards',
        ].join('\n'),
    actions: [
      {
        id: 'test-token',
        label: isZh ? '测试连接并刷新 Token' : 'Test & Refresh Token',
        icon: 'reload',
        primary: true,
        disabled: !configured,
      },
      {
        id: 'clear-cache',
        label: isZh ? '清空本地缓存' : 'Clear Caches',
        icon: 'trash',
      },
    ],
  }
}

export async function handleViewAction(request: ViewActionRequest): Promise<ViewActionResult> {
  const isZh = request.locale === 'zh-CN'
  if (request.action === 'test-token') {
    const creds = await readCredentials()
    await getTenantToken(creds.edition, true)
    await kettu.call('status.set', `${creds.edition === 'lark' ? 'Lark' : '飞书'}已连接 (${maskAppId(creds.appId)})`).catch(() => undefined)
    return {
      notice: isZh ? '飞书 tenant_access_token 获取成功！' : 'Connected and refreshed tenant token.',
    }
  }
  if (request.action === 'clear-cache') {
    await invalidateToken()
    clearCardCache()
    clearMentionCache()
    await kettu.call('status.set', null).catch(() => undefined)
    return {
      notice: isZh ? '已清空 Token、卡片与搜索缓存。' : 'Cleared token, card, and search caches.',
    }
  }
  return { error: `Unknown action: ${request.action}` }
}
