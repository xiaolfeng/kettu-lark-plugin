import type {
  LinkCard,
  LinkCardRequest,
  ViewBadge,
  ViewIcon,
} from '../types/kettu-plugin-api'
import { readCredentials, readFetchSummarySetting } from './feishu/auth'
import {
  batchQueryMeta,
  getBitableApp,
  getContactUser,
  getDocxRawContent,
  getSpreadsheetInfo,
  getWikiNode,
  getWikiSpace,
  listBitableRecords,
  listBitableTables,
  listSpreadsheetSheets,
  type DriveMeta,
  type FeishuDriveDocType,
  type FeishuUser,
} from './feishu/client'
import {
  compactText,
  detectEditionFromUrl,
  formatFeishuTimestamp,
  parseUrlParts,
  truncateChars,
  type FeishuEdition,
} from './feishu/url'

interface CardCacheEntry {
  card: LinkCard
  expireAt: number
}

const CARD_TTL_MS = 2 * 60 * 1000
const USER_TTL_MS = 15 * 60 * 1000
const CARD_CACHE_MAX = 200
const USER_CACHE_MAX = 200
const SOFT_ENRICH_BUDGET_MS = 1800
const ENRICH_TIMEOUT_MS = 900

const cardCache = new Map<string, CardCacheEntry>()
const inFlightCards = new Map<string, Promise<LinkCard>>()
const userCache = new Map<string, { user: FeishuUser | null; expireAt: number }>()
const inFlightUsers = new Map<string, Promise<FeishuUser | null>>()

export function clearCardCache(): void {
  cardCache.clear()
  userCache.clear()
}

function getCachedCard(url: string): LinkCard | null {
  const entry = cardCache.get(url)
  if (!entry) return null
  if (entry.expireAt <= Date.now()) {
    cardCache.delete(url)
    return null
  }
  return entry.card
}

function setCachedCard(url: string, card: LinkCard): void {
  if (cardCache.size >= CARD_CACHE_MAX) {
    const oldest = cardCache.keys().next().value
    if (oldest !== undefined) cardCache.delete(oldest)
  }
  cardCache.set(url, { card, expireAt: Date.now() + CARD_TTL_MS })
}

function raceTimeout<T>(promise: Promise<T>, ms: number): Promise<T | null> {
  return new Promise((resolve) => {
    let settled = false
    const timer = setTimeout(() => {
      if (!settled) {
        settled = true
        resolve(null)
      }
    }, ms)
    promise.then(
      (value) => {
        if (!settled) {
          settled = true
          clearTimeout(timer)
          resolve(value)
        }
      },
      () => {
        if (!settled) {
          settled = true
          clearTimeout(timer)
          resolve(null)
        }
      },
    )
  })
}

function docTypeMeta(docType: string, isZh: boolean): {
  label: string
  badge: string
  icon: ViewIcon
  tone: ViewBadge['tone']
} {
  switch (docType) {
    case 'docx':
    case 'doc':
      return { label: isZh ? '飞书文档' : 'Doc', badge: docType === 'doc' ? 'Doc' : 'Docx', icon: 'file', tone: 'info' }
    case 'wiki':
      return { label: 'Wiki', badge: 'Wiki', icon: 'folder', tone: 'info' }
    case 'bitable':
      return { label: isZh ? '多维表格' : 'Bitable', badge: 'Bitable', icon: 'database', tone: 'success' }
    case 'sheet':
      return { label: isZh ? '电子表格' : 'Sheet', badge: 'Sheet', icon: 'list', tone: 'success' }
    case 'slides':
      return { label: isZh ? '幻灯片' : 'Slides', badge: 'Slides', icon: 'chart', tone: 'warning' }
    case 'mindnote':
      return { label: isZh ? '思维笔记' : 'Mindnote', badge: 'Mindnote', icon: 'sparkles', tone: 'neutral' }
    case 'file':
      return { label: isZh ? '云文件' : 'File', badge: 'File', icon: 'file', tone: 'neutral' }
    default:
      return { label: isZh ? '飞书' : 'Feishu', badge: docType.toUpperCase(), icon: 'link', tone: 'neutral' }
  }
}

function linkToDriveType(linkId: string, path: string): FeishuDriveDocType {
  if (linkId === 'docx') return path.startsWith('/docs/') ? 'doc' : 'docx'
  if (linkId === 'wiki') return 'wiki'
  if (linkId === 'bitable') return 'bitable'
  if (linkId === 'sheet') return 'sheet'
  if (linkId === 'slides') return 'slides'
  if (linkId === 'mindnote') return 'mindnote'
  if (linkId === 'file') return 'file'
  return 'docx'
}

function canEnrich(startedAt: number): number | null {
  const remaining = SOFT_ENRICH_BUDGET_MS - (Date.now() - startedAt)
  if (remaining < 200) return null
  return Math.min(ENRICH_TIMEOUT_MS, remaining)
}

async function resolveAuthorDisplay(
  edition: FeishuEdition,
  userId: string | undefined,
  startedAt: number,
): Promise<string | undefined> {
  if (!userId) return undefined
  const cacheKey = `${edition}:${userId}`
  const cached = userCache.get(cacheKey)
  let user: FeishuUser | null = null
  if (cached && cached.expireAt > Date.now()) {
    user = cached.user
  } else {
    const budget = canEnrich(startedAt)
    if (budget) {
      let pending = inFlightUsers.get(cacheKey)
      if (!pending) {
        pending = getContactUser(edition, userId)
          .catch(() => null)
          .then((found) => {
            if (userCache.size >= USER_CACHE_MAX) {
              const oldest = userCache.keys().next().value
              if (oldest !== undefined) userCache.delete(oldest)
            }
            userCache.set(cacheKey, { user: found, expireAt: Date.now() + USER_TTL_MS })
            return found
          })
          .finally(() => inFlightUsers.delete(cacheKey))
        inFlightUsers.set(cacheKey, pending)
      }
      user = await raceTimeout(pending, budget)
    }
  }
  const name = user?.name?.trim() || user?.nickname?.trim() || user?.en_name?.trim()
  if (!name) return undefined
  const title = user?.job_title?.trim()
  return truncateChars(title && title !== name ? `${name} (${title})` : name, 60)
}

async function buildDocxSummary(
  edition: FeishuEdition,
  token: string,
  startedAt: number,
  allowSummary: boolean,
): Promise<string | undefined> {
  if (!allowSummary) return undefined
  const budget = canEnrich(startedAt)
  if (!budget) return undefined
  const raw = await raceTimeout(getDocxRawContent(edition, token), budget)
  if (!raw) return undefined
  const summary = compactText(raw, 400)
  return summary || undefined
}

async function buildBitableCard(
  edition: FeishuEdition,
  token: string,
  query: Record<string, string>,
  meta: DriveMeta | null,
  startedAt: number,
  isZh: boolean,
  badgeOverride?: ViewBadge,
): Promise<LinkCard> {
  const typeInfo = docTypeMeta('bitable', isZh)
  const tableId = query.table
  const viewId = query.view
  const budget = canEnrich(startedAt)
  const authorId = meta?.latest_modify_user || meta?.owner_id
  const authorLabel = meta?.latest_modify_user
    ? isZh
      ? '最近编辑'
      : 'Editor'
    : isZh
      ? '所有者'
      : 'Owner'

  const [app, tables, authorName] = budget
    ? await Promise.all([
        raceTimeout(getBitableApp(edition, token), budget),
        raceTimeout(listBitableTables(edition, token), budget),
        resolveAuthorDisplay(edition, authorId, startedAt),
      ])
    : [null, null, undefined]

  const matchedTable =
    tables && tableId ? tables.find((t) => t.table_id === tableId) : tables?.[0]

  let recordTotal: number | undefined
  const secondBudget = canEnrich(startedAt)
  if (matchedTable && secondBudget) {
    const rec = await raceTimeout(
      listBitableRecords(edition, token, matchedTable.table_id, viewId, 1),
      secondBudget,
    )
    if (rec && typeof rec.total === 'number') recordTotal = rec.total
  }

  const title = truncateChars(
    meta?.title?.trim() || app?.name?.trim() || (isZh ? '飞书多维表格' : 'Feishu Bitable'),
    200,
  )
  const fields: { label: string; value: string; mono?: boolean }[] = []
  if (authorName) fields.push({ label: authorLabel, value: authorName })
  if (matchedTable) {
    fields.push({ label: isZh ? '数据表' : 'Table', value: matchedTable.name })
  } else if (tables && tables.length > 0) {
    fields.push({ label: isZh ? '数据表数' : 'Tables', value: String(tables.length) })
  }
  if (recordTotal !== undefined) {
    fields.push({ label: isZh ? '记录数' : 'Records', value: String(recordTotal) })
  }
  const updated = formatFeishuTimestamp(meta?.latest_modify_time)
  if (updated) fields.push({ label: isZh ? '更新时间' : 'Updated', value: updated })
  if (viewId && fields.length < 4) fields.push({ label: 'View', value: viewId, mono: true })

  const subtitleParts: string[] = []
  if (tables && tables.length > 0) {
    subtitleParts.push(
      isZh
        ? `${tables.length} 张表${matchedTable ? ` · 当前：${matchedTable.name}` : ''}`
        : `${tables.length} tables${matchedTable ? ` · ${matchedTable.name}` : ''}`,
    )
  }
  if (viewId) subtitleParts.push(`View ${viewId}`)

  return {
    label: typeInfo.label,
    title,
    ...(subtitleParts.length > 0 ? { subtitle: truncateChars(subtitleParts.join(' · '), 300) } : {}),
    icon: typeInfo.icon,
    badges: [
      badgeOverride ?? { text: typeInfo.badge, tone: typeInfo.tone },
      ...(tables && tables.length > 1
        ? [{ text: isZh ? `${tables.length} 张数据表` : `${tables.length} Tables`, tone: 'neutral' as const }]
        : []),
      ...(viewId ? [{ text: isZh ? '指定视图' : 'Filtered View', tone: 'neutral' as const }] : []),
    ].slice(0, 3),
    ...(fields.length > 0 ? { fields: fields.slice(0, 4) } : {}),
  }
}

async function buildSheetCard(
  edition: FeishuEdition,
  token: string,
  query: Record<string, string>,
  meta: DriveMeta | null,
  startedAt: number,
  isZh: boolean,
  badgeOverride?: ViewBadge,
): Promise<LinkCard> {
  const typeInfo = docTypeMeta('sheet', isZh)
  const budget = canEnrich(startedAt)
  const authorId = meta?.latest_modify_user || meta?.owner_id
  const authorLabel = meta?.latest_modify_user
    ? isZh
      ? '最近编辑'
      : 'Editor'
    : isZh
      ? '所有者'
      : 'Owner'

  const [info, sheets, authorName] = budget
    ? await Promise.all([
        raceTimeout(getSpreadsheetInfo(edition, token), budget),
        raceTimeout(listSpreadsheetSheets(edition, token), budget),
        resolveAuthorDisplay(edition, authorId, startedAt),
      ])
    : [null, null, undefined]

  const targetSheet =
    sheets && query.sheet ? sheets.find((s) => s.sheet_id === query.sheet) : sheets?.[0]
  const title = truncateChars(
    meta?.title?.trim() || info?.title?.trim() || (isZh ? '飞书电子表格' : 'Feishu Sheet'),
    200,
  )
  const fields: { label: string; value: string; mono?: boolean }[] = []
  if (authorName) fields.push({ label: authorLabel, value: authorName })
  if (targetSheet) {
    fields.push({ label: isZh ? '工作表' : 'Sheet', value: targetSheet.title })
    const rows = targetSheet.grid_properties?.row_count
    const cols = targetSheet.grid_properties?.column_count
    if (rows !== undefined && cols !== undefined) {
      fields.push({ label: isZh ? '规模' : 'Grid', value: `${rows} × ${cols}` })
    }
  }
  const updated = formatFeishuTimestamp(meta?.latest_modify_time)
  if (updated) fields.push({ label: isZh ? '更新时间' : 'Updated', value: updated })

  return {
    label: typeInfo.label,
    title,
    ...(targetSheet
      ? {
          subtitle: truncateChars(
            isZh ? `当前工作表：${targetSheet.title}` : `Sheet: ${targetSheet.title}`,
            300,
          ),
        }
      : {}),
    icon: typeInfo.icon,
    badges: [
      badgeOverride ?? { text: typeInfo.badge, tone: typeInfo.tone },
      ...(sheets && sheets.length > 1
        ? [{ text: isZh ? `${sheets.length} 个工作表` : `${sheets.length} Sheets`, tone: 'neutral' as const }]
        : []),
    ].slice(0, 3),
    ...(fields.length > 0 ? { fields: fields.slice(0, 4) } : {}),
  }
}

async function resolveLinkCard(request: LinkCardRequest): Promise<LinkCard> {
  const startedAt = Date.now()
  const isZh = request.locale === 'zh-CN'
  const creds = await readCredentials()
  const edition = detectEditionFromUrl(request.url, creds.edition)
  const { path, query } = parseUrlParts(request.url)
  const token = request.match.token
  if (!token) throw new Error('未能从链接中提取飞书资源 Token。')

  const allowSummary = await readFetchSummarySetting()

  if (request.link === 'wiki') {
    const node = await getWikiNode(edition, token)
    const objType = (node.obj_type || 'docx') as FeishuDriveDocType
    const objToken = node.obj_token || token
    const objMetaInfo = docTypeMeta(objType, isZh)

    const budget = canEnrich(startedAt)
    const [space, meta] = budget
      ? await Promise.all([
          node.space_id ? raceTimeout(getWikiSpace(edition, node.space_id), budget) : Promise.resolve(null),
          raceTimeout(batchQueryMeta(edition, objToken, objType), budget),
        ])
      : [null, null]

    if (objType === 'bitable') {
      const card = await buildBitableCard(edition, objToken, query, meta, startedAt, isZh, {
        text: `Wiki · ${objMetaInfo.badge}`,
        tone: objMetaInfo.tone,
      })
      return {
        ...card,
        label: 'Wiki',
        title: truncateChars(node.title?.trim() || card.title, 200),
        subtitle: truncateChars(
          [space?.name, card.subtitle].filter(Boolean).join(' · ') || 'Wiki',
          300,
        ),
      }
    }

    if (objType === 'sheet') {
      const card = await buildSheetCard(edition, objToken, query, meta, startedAt, isZh, {
        text: `Wiki · ${objMetaInfo.badge}`,
        tone: objMetaInfo.tone,
      })
      return {
        ...card,
        label: 'Wiki',
        title: truncateChars(node.title?.trim() || card.title, 200),
        subtitle: truncateChars(
          [space?.name, card.subtitle].filter(Boolean).join(' · ') || 'Wiki',
          300,
        ),
      }
    }

    const authorId = meta?.latest_modify_user || node.owner || node.creator || meta?.owner_id
    const authorLabel = meta?.latest_modify_user
      ? isZh
        ? '最近编辑'
        : 'Editor'
      : isZh
        ? '所有者'
        : 'Owner'

    const [body, authorName] = await Promise.all([
      objType === 'docx'
        ? buildDocxSummary(edition, objToken, startedAt, allowSummary)
        : Promise.resolve(undefined),
      resolveAuthorDisplay(edition, authorId, startedAt),
    ])

    const fields: { label: string; value: string; mono?: boolean }[] = []
    if (authorName) fields.push({ label: authorLabel, value: authorName })
    const updated = formatFeishuTimestamp(node.obj_edit_time ?? meta?.latest_modify_time)
    if (updated) fields.push({ label: isZh ? '更新时间' : 'Updated', value: updated })
    if (space?.name) fields.push({ label: isZh ? '知识库' : 'Space', value: space.name })
    fields.push({ label: isZh ? '类型' : 'Type', value: objMetaInfo.badge })

    return {
      label: 'Wiki',
      title: truncateChars(node.title?.trim() || meta?.title?.trim() || objToken, 200),
      ...(space?.name ? { subtitle: truncateChars(space.name, 300) } : {}),
      icon: objMetaInfo.icon,
      badges: [
        { text: `Wiki · ${objMetaInfo.badge}`, tone: objMetaInfo.tone },
        ...(space?.visibility === 'public'
          ? [{ text: isZh ? '公开空间' : 'Public Space', tone: 'success' as const }]
          : []),
      ].slice(0, 3),
      ...(fields.length > 0 ? { fields: fields.slice(0, 4) } : {}),
      ...(body ? { body } : {}),
    }
  }

  const driveType = linkToDriveType(request.link, path)
  const meta = await batchQueryMeta(edition, token, driveType)

  if (driveType === 'bitable') {
    return buildBitableCard(edition, token, query, meta, startedAt, isZh)
  }
  if (driveType === 'sheet') {
    return buildSheetCard(edition, token, query, meta, startedAt, isZh)
  }

  const typeInfo = docTypeMeta(driveType, isZh)
  const authorId = meta?.latest_modify_user || meta?.owner_id
  const authorLabel = meta?.latest_modify_user
    ? isZh
      ? '最近编辑'
      : 'Editor'
    : isZh
      ? '所有者'
      : 'Owner'

  const [body, authorName] = await Promise.all([
    driveType === 'docx'
      ? buildDocxSummary(edition, token, startedAt, allowSummary)
      : Promise.resolve(undefined),
    resolveAuthorDisplay(edition, authorId, startedAt),
  ])

  const fields: { label: string; value: string; mono?: boolean }[] = []
  if (authorName) fields.push({ label: authorLabel, value: authorName })
  const updated = formatFeishuTimestamp(meta?.latest_modify_time)
  if (updated) fields.push({ label: isZh ? '更新时间' : 'Updated', value: updated })
  const created = formatFeishuTimestamp(meta?.create_time)
  if (created && fields.length < 3) fields.push({ label: isZh ? '创建时间' : 'Created', value: created })
  fields.push({ label: 'Token', value: truncateChars(token, 18), mono: true })

  return {
    label: typeInfo.label,
    title: truncateChars(meta?.title?.trim() || `${typeInfo.label} (${token})`, 200),
    icon: typeInfo.icon,
    badges: [
      { text: typeInfo.badge, tone: typeInfo.tone },
      ...(body ? [{ text: isZh ? '含摘要' : 'Summary', tone: 'neutral' as const }] : []),
    ].slice(0, 3),
    fields: fields.slice(0, 4),
    ...(body ? { body } : {}),
  }
}

export async function handleLinkCard(request: LinkCardRequest): Promise<LinkCard> {
  const cached = getCachedCard(request.url)
  if (cached) return cached

  const existing = inFlightCards.get(request.url)
  if (existing) return existing

  const pending = resolveLinkCard(request)
    .then((card) => {
      setCachedCard(request.url, card)
      return card
    })
    .finally(() => {
      inFlightCards.delete(request.url)
    })
  inFlightCards.set(request.url, pending)
  return pending
}
