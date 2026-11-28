import { getTenantToken, invalidateToken } from './auth'
import { apiOriginFor, type FeishuEdition } from './url'

interface FeishuEnvelope<T> {
  code?: number
  msg?: string
  data?: T
}

export class FeishuApiError extends Error {
  constructor(
    message: string,
    readonly code?: number,
    readonly httpStatus?: number,
  ) {
    super(message)
    this.name = 'FeishuApiError'
  }
}

const TOKEN_INVALID_CODES = new Set([99991661, 99991663, 99991664, 99991668])

function friendlyError(code: number | undefined, msg: string | undefined, status: number): string {
  if (code === 99991672) {
    return '飞书应用缺少对应接口权限，请在开放平台开通并发布版本。'
  }
  if (code === 1770032 || code === 1061004 || code === 131006 || status === 403) {
    return '飞书应用暂无该文档访问权限，请确认已为应用授权对应文档或知识库。'
  }
  if (code === 1770002 || code === 1254040 || code === 131005 || status === 404) {
    return '未找到对应飞书资源，链接可能已失效或被删除。'
  }
  if (code === 99991400 || status === 429) {
    return '飞书接口触发限流，请稍后再试。'
  }
  return `飞书接口报错：${msg ?? `HTTP ${status}`}${code !== undefined ? ` (${code})` : ''}`
}

export async function feishuRequest<T>(
  edition: FeishuEdition,
  path: string,
  options: { method?: 'GET' | 'POST'; body?: unknown } = {},
): Promise<T> {
  const attempt = async (forceRefresh: boolean): Promise<T> => {
    const token = await getTenantToken(edition, forceRefresh)
    const headers: Record<string, string> = {
      authorization: `Bearer ${token}`,
    }
    let bodyText: string | undefined
    if (options.body !== undefined) {
      headers['content-type'] = 'application/json; charset=utf-8'
      bodyText = JSON.stringify(options.body)
    }
    const res = await kettu.call('network.fetch', `${apiOriginFor(edition)}${path}`, {
      method: options.method ?? 'GET',
      headers,
      ...(bodyText !== undefined ? { body: bodyText } : {}),
    })
    let parsed: FeishuEnvelope<T>
    try {
      parsed = JSON.parse(res.body) as FeishuEnvelope<T>
    } catch {
      throw new FeishuApiError(`飞书返回非 JSON 响应（HTTP ${res.status}）`, undefined, res.status)
    }
    if (parsed.code !== 0) {
      if (!forceRefresh && parsed.code !== undefined && TOKEN_INVALID_CODES.has(parsed.code)) {
        await invalidateToken(edition)
        return attempt(true)
      }
      throw new FeishuApiError(friendlyError(parsed.code, parsed.msg, res.status), parsed.code, res.status)
    }
    return parsed.data as T
  }

  return attempt(false)
}

export type FeishuDriveDocType =
  | 'doc'
  | 'docx'
  | 'sheet'
  | 'bitable'
  | 'mindnote'
  | 'file'
  | 'slides'
  | 'wiki'

export interface DriveMeta {
  doc_token: string
  doc_type: string
  title?: string
  owner_id?: string
  create_time?: string
  latest_modify_user?: string
  latest_modify_time?: string
  url?: string
}

export async function batchQueryMeta(
  edition: FeishuEdition,
  docToken: string,
  docType: FeishuDriveDocType,
): Promise<DriveMeta | null> {
  const data = await feishuRequest<{ metas?: DriveMeta[] }>(
    edition,
    '/open-apis/drive/v1/metas/batch_query',
    {
      method: 'POST',
      body: {
        request_docs: [{ doc_token: docToken, doc_type: docType }],
        with_url: true,
      },
    },
  )
  return data.metas?.[0] ?? null
}

export interface WikiNode {
  space_id: string
  node_token: string
  obj_token: string
  obj_type: string
  title?: string
  node_type?: string
  obj_create_time?: string
  obj_edit_time?: string
  owner?: string
  creator?: string
}

export async function getWikiNode(edition: FeishuEdition, token: string): Promise<WikiNode> {
  const data = await feishuRequest<{ node: WikiNode }>(
    edition,
    `/open-apis/wiki/v2/spaces/get_node?token=${encodeURIComponent(token)}`,
  )
  return data.node
}

export async function getWikiSpace(
  edition: FeishuEdition,
  spaceId: string,
): Promise<{ name?: string; description?: string; visibility?: string } | null> {
  const data = await feishuRequest<{
    space?: { name?: string; description?: string; visibility?: string }
  }>(edition, `/open-apis/wiki/v2/spaces/${encodeURIComponent(spaceId)}`)
  return data.space ?? null
}

export async function getDocxRawContent(edition: FeishuEdition, documentId: string): Promise<string> {
  const data = await feishuRequest<{ content?: string }>(
    edition,
    `/open-apis/docx/v1/documents/${encodeURIComponent(documentId)}/raw_content`,
  )
  return data.content ?? ''
}

export interface BitableApp {
  app_token: string
  name?: string
  revision?: number
  is_advanced?: boolean
}

export interface BitableTable {
  table_id: string
  name: string
  revision?: number
}

export interface BitableRecordItem {
  record_id: string
  fields: Record<string, unknown>
}

export async function getBitableApp(edition: FeishuEdition, appToken: string): Promise<BitableApp | null> {
  const data = await feishuRequest<{ app?: BitableApp }>(
    edition,
    `/open-apis/bitable/v1/apps/${encodeURIComponent(appToken)}`,
  )
  return data.app ?? null
}

export async function listBitableTables(
  edition: FeishuEdition,
  appToken: string,
): Promise<BitableTable[]> {
  const data = await feishuRequest<{ items?: BitableTable[] }>(
    edition,
    `/open-apis/bitable/v1/apps/${encodeURIComponent(appToken)}/tables?page_size=20`,
  )
  return data.items ?? []
}

export async function listBitableRecords(
  edition: FeishuEdition,
  appToken: string,
  tableId: string,
  viewId?: string,
  pageSize = 15,
): Promise<{ items: BitableRecordItem[]; total?: number }> {
  const params = [`page_size=${pageSize}`]
  if (viewId) params.push(`view_id=${encodeURIComponent(viewId)}`)
  const data = await feishuRequest<{ items?: BitableRecordItem[]; total?: number }>(
    edition,
    `/open-apis/bitable/v1/apps/${encodeURIComponent(appToken)}/tables/${encodeURIComponent(tableId)}/records?${params.join('&')}`,
  )
  return { items: data.items ?? [], total: data.total }
}

export interface SpreadsheetInfo {
  title?: string
  owner_id?: string
  token?: string
  url?: string
}

export interface SheetSummary {
  sheet_id: string
  title: string
  index?: number
  grid_properties?: { row_count?: number; column_count?: number }
}

export async function getSpreadsheetInfo(
  edition: FeishuEdition,
  token: string,
): Promise<SpreadsheetInfo | null> {
  const data = await feishuRequest<{ spreadsheet?: SpreadsheetInfo }>(
    edition,
    `/open-apis/sheets/v3/spreadsheets/${encodeURIComponent(token)}`,
  )
  return data.spreadsheet ?? null
}

export async function listSpreadsheetSheets(
  edition: FeishuEdition,
  token: string,
): Promise<SheetSummary[]> {
  const data = await feishuRequest<{ sheets?: SheetSummary[] }>(
    edition,
    `/open-apis/sheets/v3/spreadsheets/${encodeURIComponent(token)}/sheets/query`,
  )
  return data.sheets ?? []
}

export interface DriveFileItem {
  token: string
  name: string
  type: string
  url?: string
  modified_time?: string
}

export async function listDriveFiles(
  edition: FeishuEdition,
  pageSize = 20,
): Promise<DriveFileItem[]> {
  const data = await feishuRequest<{ files?: DriveFileItem[] }>(
    edition,
    `/open-apis/drive/v1/files?page_size=${pageSize}`,
  )
  return data.files ?? []
}

export interface WikiSpaceSummary {
  space_id: string
  name: string
  description?: string
}

export async function listWikiSpaces(edition: FeishuEdition, pageSize = 10): Promise<WikiSpaceSummary[]> {
  const data = await feishuRequest<{ items?: WikiSpaceSummary[] }>(
    edition,
    `/open-apis/wiki/v2/spaces?page_size=${pageSize}`,
  )
  return data.items ?? []
}

export async function listWikiSpaceNodes(
  edition: FeishuEdition,
  spaceId: string,
  pageSize = 15,
): Promise<WikiNode[]> {
  const data = await feishuRequest<{ items?: WikiNode[] }>(
    edition,
    `/open-apis/wiki/v2/spaces/${encodeURIComponent(spaceId)}/nodes?page_size=${pageSize}`,
  )
  return data.items ?? []
}

export async function searchObjects(
  edition: FeishuEdition,
  query: string,
  count = 20,
): Promise<{ docs_entities?: Array<{ docs_token: string; docs_type: string; title: string; url?: string }> }> {
  return feishuRequest(edition, '/open-apis/suite/docs-api/search/object', {
    method: 'POST',
    body: { search_key: query, count, offset: 0 },
  })
}

export interface FeishuUser {
  open_id?: string
  user_id?: string
  name?: string
  en_name?: string
  nickname?: string
  job_title?: string
  avatar?: {
    avatar_72?: string
    avatar_240?: string
    avatar_640?: string
  }
}

export async function getContactUser(
  edition: FeishuEdition,
  id: string,
): Promise<FeishuUser | null> {
  const idType = id.startsWith('ou_') ? 'open_id' : 'user_id'
  const data = await feishuRequest<{ user?: FeishuUser }>(
    edition,
    `/open-apis/contact/v3/users/${encodeURIComponent(id)}?user_id_type=${idType}`,
  )
  return data.user ?? null
}
