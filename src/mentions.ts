import type {
  MentionContent,
  MentionContentRequest,
  MentionItem,
  MentionSearchRequest,
  MentionSearchResult,
  ViewIcon,
} from '../types/kettu-plugin-api'
import { readCredentials } from './feishu/auth'
import {
  batchQueryMeta,
  getBitableApp,
  getDocxRawContent,
  getSpreadsheetInfo,
  getWikiNode,
  listBitableRecords,
  listBitableTables,
  listDriveFiles,
  listSpreadsheetSheets,
  listWikiSpaceNodes,
  listWikiSpaces,
  searchObjects,
  type FeishuDriveDocType,
} from './feishu/client'
import { truncateChars, webOriginFor, type FeishuEdition } from './feishu/url'

const SEARCH_CACHE_TTL_MS = 30 * 1000
const MAX_MENTION_CHARS = 15_500

interface SearchPoolCache {
  edition: FeishuEdition
  items: MentionItem[]
  expireAt: number
}

let recentPoolCache: SearchPoolCache | null = null

export function clearMentionCache(): void {
  recentPoolCache = null
}

function iconForDocType(docType: string): ViewIcon {
  switch (docType) {
    case 'bitable':
      return 'database'
    case 'sheet':
      return 'list'
    case 'wiki':
      return 'folder'
    case 'slides':
      return 'chart'
    case 'mindnote':
      return 'sparkles'
    default:
      return 'file'
  }
}

function makeMentionWord(type: string, token: string): string {
  const clean = `${type}-${token}`.replace(/[^A-Za-z0-9._#/-]+/g, '')
  return clean.slice(0, 40) || 'feishu-doc'
}

async function fetchRecentPool(edition: FeishuEdition, isZh: boolean): Promise<MentionItem[]> {
  if (recentPoolCache && recentPoolCache.edition === edition && recentPoolCache.expireAt > Date.now()) {
    return recentPoolCache.items
  }

  const results: MentionItem[] = []
  const seen = new Set<string>()

  const [driveFiles, spaces] = await Promise.all([
    listDriveFiles(edition, 20).catch(() => []),
    listWikiSpaces(edition, 5).catch(() => []),
  ])

  for (const file of driveFiles) {
    if (!file.token || !file.name) continue
    const type = file.type || 'docx'
    const id = `${type}:${file.token}`
    if (seen.has(id)) continue
    seen.add(id)
    results.push({
      id,
      title: truncateChars(file.name, 200),
      subtitle: file.url ?? `${webOriginFor(edition)}/${type}/${file.token}`,
      end: type,
      icon: iconForDocType(type),
      word: makeMentionWord(type, file.token),
    })
  }

  if (spaces.length > 0 && results.length < 20) {
    const spaceNodes = await Promise.all(
      spaces.slice(0, 3).map(async (space) => ({
        space,
        nodes: await listWikiSpaceNodes(edition, space.space_id, 10).catch(() => []),
      })),
    )
    for (const { space, nodes } of spaceNodes) {
      for (const node of nodes) {
        if (!node.node_token) continue
        const id = `wiki:${node.node_token}`
        if (seen.has(id)) continue
        seen.add(id)
        results.push({
          id,
          title: truncateChars(node.title?.trim() || node.node_token, 200),
          subtitle: isZh ? `知识库 · ${space.name}` : `Wiki · ${space.name}`,
          end: `wiki/${node.obj_type || 'doc'}`,
          icon: 'folder',
          word: makeMentionWord('wiki', node.node_token),
        })
      }
    }
  }

  const sliced = results.slice(0, 40)
  recentPoolCache = {
    edition,
    items: sliced,
    expireAt: Date.now() + SEARCH_CACHE_TTL_MS,
  }
  return sliced
}

export async function handleMentionSearch(request: MentionSearchRequest): Promise<MentionSearchResult> {
  const isZh = request.locale === 'zh-CN'
  const { edition } = await readCredentials()
  const keyword = request.query.trim()

  if (keyword !== '') {
    try {
      const res = await searchObjects(edition, keyword, 20)
      const entities = res.docs_entities ?? []
      if (entities.length > 0) {
        return {
          items: entities.slice(0, 20).map((item) => {
            const type = item.docs_type || 'docx'
            return {
              id: `${type}:${item.docs_token}`,
              title: truncateChars(item.title || item.docs_token, 200),
              subtitle: item.url ?? `${webOriginFor(edition)}/${type}/${item.docs_token}`,
              end: type,
              icon: iconForDocType(type),
              word: makeMentionWord(type, item.docs_token),
            }
          }),
        }
      }
    } catch {
      // `suite/docs-api/search/object` requires user_access_token in some tenants; fallback to Drive/Wiki pool.
    }
  }

  const pool = await fetchRecentPool(edition, isZh)
  if (!keyword) return { items: pool.slice(0, 20) }

  const lower = keyword.toLowerCase()
  const filtered = pool.filter(
    (item) =>
      item.title.toLowerCase().includes(lower) ||
      (item.subtitle?.toLowerCase().includes(lower) ?? false) ||
      item.id.toLowerCase().includes(lower),
  )
  return { items: filtered.slice(0, 20) }
}

function parseItemId(raw: string): { type: string; token: string } {
  const colon = raw.indexOf(':')
  if (colon < 0) return { type: 'docx', token: raw }
  return {
    type: raw.slice(0, colon) || 'docx',
    token: raw.slice(colon + 1),
  }
}

function formatBitableCell(value: unknown): string {
  if (value === null || value === undefined) return ''
  if (typeof value === 'string' || typeof value === 'number' || typeof value === 'boolean') {
    return String(value)
  }
  if (Array.isArray(value)) {
    return value
      .map((item) => {
        if (item && typeof item === 'object' && 'text' in item) return String((item as { text: unknown }).text)
        if (item && typeof item === 'object' && 'name' in item) return String((item as { name: unknown }).name)
        return typeof item === 'object' ? JSON.stringify(item) : String(item)
      })
      .join(', ')
  }
  if (typeof value === 'object' && 'text' in value) return String((value as { text: unknown }).text)
  return JSON.stringify(value)
}

async function readBitableText(edition: FeishuEdition, appToken: string): Promise<{ title: string; text: string }> {
  const [app, tables] = await Promise.all([
    getBitableApp(edition, appToken).catch(() => null),
    listBitableTables(edition, appToken),
  ])
  const title = app?.name?.trim() || `Feishu Bitable (${appToken})`
  const lines: string[] = [`# ${title}`, `Token: ${appToken}`, `Tables: ${tables.length}`]

  for (const table of tables.slice(0, 3)) {
    lines.push('', `## Table: ${table.name} (${table.table_id})`)
    const records = await listBitableRecords(edition, appToken, table.table_id, undefined, 15).catch(
      () => ({ items: [], total: undefined }),
    )
    if (records.total !== undefined) lines.push(`Total records: ${records.total}`)
    for (const rec of records.items) {
      const pairs = Object.entries(rec.fields)
        .map(([k, v]) => `${k}: ${formatBitableCell(v)}`)
        .filter((s) => !s.endsWith(': '))
      lines.push(`- [${rec.record_id}] ${pairs.join(' | ')}`)
    }
  }

  return { title, text: truncateChars(lines.join('\n'), MAX_MENTION_CHARS) }
}

async function readSheetText(edition: FeishuEdition, token: string): Promise<{ title: string; text: string }> {
  const [info, sheets] = await Promise.all([
    getSpreadsheetInfo(edition, token).catch(() => null),
    listSpreadsheetSheets(edition, token),
  ])
  const title = info?.title?.trim() || `Feishu Sheet (${token})`
  const lines: string[] = [`# ${title}`, `Token: ${token}`, '', 'Sheets:']
  for (const sheet of sheets) {
    const rows = sheet.grid_properties?.row_count ?? '?'
    const cols = sheet.grid_properties?.column_count ?? '?'
    lines.push(`- ${sheet.title} (id: ${sheet.sheet_id}, grid: ${rows}x${cols})`)
  }
  return { title, text: truncateChars(lines.join('\n'), MAX_MENTION_CHARS) }
}

export async function handleMentionContent(request: MentionContentRequest): Promise<MentionContent> {
  const { edition } = await readCredentials()
  const parsed = parseItemId(request.item)
  let docType = parsed.type
  let docToken = parsed.token
  let titleOverride: string | undefined

  if (docType === 'wiki') {
    const node = await getWikiNode(edition, docToken)
    docType = node.obj_type || 'docx'
    docToken = node.obj_token || docToken
    titleOverride = node.title?.trim() || undefined
  }

  if (docType === 'bitable') {
    const result = await readBitableText(edition, docToken)
    return {
      title: truncateChars(titleOverride || result.title, 200),
      text: result.text,
    }
  }

  if (docType === 'sheet') {
    const result = await readSheetText(edition, docToken)
    return {
      title: truncateChars(titleOverride || result.title, 200),
      text: result.text,
    }
  }

  if (docType === 'docx' || docType === 'doc') {
    const [meta, raw] = await Promise.all([
      batchQueryMeta(edition, docToken, docType as FeishuDriveDocType).catch(() => null),
      docType === 'docx' ? getDocxRawContent(edition, docToken).catch(() => '') : Promise.resolve(''),
    ])
    const title = titleOverride || meta?.title?.trim() || `Feishu Doc (${docToken})`
    const body = raw.trim()
      ? raw
      : `Title: ${title}\nToken: ${docToken}\nURL: ${meta?.url ?? `${webOriginFor(edition)}/${docType}/${docToken}`}`
    return {
      title: truncateChars(title, 200),
      text: truncateChars(body, MAX_MENTION_CHARS),
    }
  }

  const meta = await batchQueryMeta(edition, docToken, docType as FeishuDriveDocType).catch(() => null)
  const title = titleOverride || meta?.title?.trim() || `${docType} (${docToken})`
  return {
    title: truncateChars(title, 200),
    text: truncateChars(
      `Title: ${title}\nType: ${docType}\nToken: ${docToken}\nURL: ${meta?.url ?? `${webOriginFor(edition)}/${docType}/${docToken}`}`,
      MAX_MENTION_CHARS,
    ),
  }
}
