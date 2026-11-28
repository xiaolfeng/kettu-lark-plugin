import { beforeEach, describe, expect, it, vi } from 'vitest'
import type {
  DetailViewData,
  FetchInit,
  FetchResponse,
  Kettu,
} from '../types/kettu-plugin-api'
import { clearCardCache, handleLinkCard } from '../src/cards'
import { invalidateToken } from '../src/feishu/auth'
import { detectEditionFromUrl, formatFeishuTimestamp, parseUrlParts } from '../src/feishu/url'
import { clearMentionCache, handleMentionContent, handleMentionSearch } from '../src/mentions'
import { handleViewAction, handleViewData } from '../src/views'

type FetchMock = (url: string, init?: FetchInit) => Promise<FetchResponse>

function installMockKettu(fetchImpl: FetchMock) {
  const storage = new Map<string, unknown>()
  const settings: Record<string, string | boolean> = {
    edition: 'feishu',
    appId: 'cli_test_app_1234',
    fetchSummary: true,
  }
  const secrets: Record<string, string> = {
    appSecret: 'sec_test_secret_5678',
  }
  const statusCalls: Array<string | null> = []

  const call = vi.fn(async (name: string, ...args: unknown[]) => {
    switch (name) {
      case 'settings.get':
        return settings[String(args[0])] ?? ''
      case 'settings.secret':
        return secrets[String(args[0])] ?? null
      case 'storage.get':
        return storage.get(String(args[0])) ?? null
      case 'storage.set':
        storage.set(String(args[0]), args[1])
        return null
      case 'storage.delete':
        storage.delete(String(args[0]))
        return null
      case 'status.set':
        statusCalls.push((args[0] as string | null) ?? null)
        return null
      case 'network.fetch':
        return fetchImpl(String(args[0]), args[1] as FetchInit | undefined)
      default:
        throw new Error(`Unexpected call: ${name}`)
    }
  })

  ;(globalThis as unknown as { kettu: Kettu }).kettu = {
    call: call as Kettu['call'],
    on: (() => () => undefined) as Kettu['on'],
  }

  return { call, storage, settings, secrets, statusCalls }
}

function jsonOk(data: unknown): FetchResponse {
  return {
    status: 200,
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ code: 0, msg: 'ok', data }),
  }
}

describe('url helpers', () => {
  it('parses query params and detects edition without URL global', () => {
    const parsed = parseUrlParts(
      'https://acme.feishu.cn/base/bascn123?table=tblAAA&view=vewBBB#frag',
    )
    expect(parsed.host).toBe('acme.feishu.cn')
    expect(parsed.path).toBe('/base/bascn123')
    expect(parsed.query).toEqual({ table: 'tblAAA', view: 'vewBBB' })

    expect(detectEditionFromUrl('https://acme.larksuite.com/docx/abc', 'feishu')).toBe('lark')
    expect(detectEditionFromUrl('https://acme.feishu.cn/docx/abc', 'lark')).toBe('feishu')
  })

  it('formats unix seconds timestamps', () => {
    expect(formatFeishuTimestamp('1700000000')).toMatch(/^\d{4}-\d{2}-\d{2} \d{2}:\d{2}$/)
    expect(formatFeishuTimestamp(undefined)).toBeNull()
  })
})

describe('link.card', () => {
  beforeEach(async () => {
    installMockKettu(async () => jsonOk({}))
    await invalidateToken()
    clearCardCache()
    clearMentionCache()
  })

  it('builds a docx card with cached token and summary', async () => {
    let authHits = 0
    installMockKettu(async (url) => {
      if (url.endsWith('/auth/v3/tenant_access_token/internal')) {
        authHits++
        return {
          status: 200,
          headers: {},
          body: JSON.stringify({ code: 0, msg: 'ok', tenant_access_token: 't-123', expire: 7200 }),
        }
      }
      if (url.endsWith('/drive/v1/metas/batch_query')) {
        return jsonOk({
          metas: [
            {
              doc_token: 'doxcnABC',
              doc_type: 'docx',
              title: 'Q4 架构评审方案',
              latest_modify_user: 'ou_123456',
              latest_modify_time: '1700000000',
            },
          ],
        })
      }
      if (url.includes('/contact/v3/users/ou_123456')) {
        return jsonOk({
          user: {
            open_id: 'ou_123456',
            name: '筱锋',
            job_title: '架构师',
            avatar: { avatar_240: 'https://s1-imfile.feishu.cn/avatar/240.png' },
          },
        })
      }
      if (url.endsWith('/docx/v1/documents/doxcnABC/raw_content')) {
        return jsonOk({ content: '本文档总结了 Q4 核心服务拆分方案与灰度发布策略。' })
      }
      throw new Error(`Unexpected URL: ${url}`)
    })

    const card = await handleLinkCard({
      link: 'docx',
      url: 'https://acme.feishu.cn/docx/doxcnABC?from=copylink',
      match: { token: 'doxcnABC' },
      locale: 'zh-CN',
    })

    expect(authHits).toBe(1)
    expect(card.label).toBe('飞书文档')
    expect(card.title).toBe('Q4 架构评审方案')
    expect(card.badges?.[0]).toEqual({ text: 'Docx', tone: 'info' })
    expect(card.fields).toEqual(
      expect.arrayContaining([
        { label: '最近编辑', value: '筱锋 (架构师)' },
      ]),
    )
    expect(card.body).toContain('Q4 核心服务拆分方案')
  })

  it('resolves wiki node into bitable card using query table & view', async () => {
    installMockKettu(async (url) => {
      if (url.endsWith('/auth/v3/tenant_access_token/internal')) {
        return {
          status: 200,
          headers: {},
          body: JSON.stringify({ code: 0, msg: 'ok', tenant_access_token: 't-wiki', expire: 7200 }),
        }
      }
      if (url.includes('/wiki/v2/spaces/get_node?token=wikcnXYZ')) {
        return jsonOk({
          node: {
            space_id: 'spc1',
            node_token: 'wikcnXYZ',
            obj_token: 'bascn999',
            obj_type: 'bitable',
            title: '迭代缺陷看板',
            obj_edit_time: '1700000000',
          },
        })
      }
      if (url.endsWith('/wiki/v2/spaces/spc1')) {
        return jsonOk({ space: { name: '研发空间' } })
      }
      if (url.endsWith('/drive/v1/metas/batch_query')) {
        return jsonOk({ metas: [{ doc_token: 'bascn999', doc_type: 'bitable', title: '迭代缺陷看板' }] })
      }
      if (url.endsWith('/bitable/v1/apps/bascn999')) {
        return jsonOk({ app: { app_token: 'bascn999', name: '迭代缺陷看板' } })
      }
      if (url.includes('/bitable/v1/apps/bascn999/tables?')) {
        return jsonOk({
          items: [
            { table_id: 'tblOne', name: '默认表' },
            { table_id: 'tblTarget', name: 'Bug 跟踪表' },
          ],
        })
      }
      if (url.includes('/bitable/v1/apps/bascn999/tables/tblTarget/records')) {
        return jsonOk({ items: [], total: 42 })
      }
      throw new Error(`Unexpected URL: ${url}`)
    })

    const card = await handleLinkCard({
      link: 'wiki',
      url: 'https://acme.feishu.cn/wiki/wikcnXYZ?table=tblTarget&view=vewMain',
      match: { token: 'wikcnXYZ' },
      locale: 'zh-CN',
    })

    expect(card.label).toBe('Wiki')
    expect(card.title).toBe('迭代缺陷看板')
    expect(card.subtitle).toContain('研发空间')
    expect(card.badges?.[0]).toEqual({ text: 'Wiki · Bitable', tone: 'success' })
    expect(card.fields).toEqual(
      expect.arrayContaining([
        { label: '数据表', value: 'Bug 跟踪表' },
        { label: '记录数', value: '42' },
      ]),
    )
  })

  it('refreshes token automatically when Feishu returns 99991663', async () => {
    let tokenSeq = 0
    installMockKettu(async (url, init) => {
      if (url.endsWith('/auth/v3/tenant_access_token/internal')) {
        tokenSeq++
        return {
          status: 200,
          headers: {},
          body: JSON.stringify({
            code: 0,
            msg: 'ok',
            tenant_access_token: `tok-${tokenSeq}`,
            expire: 7200,
          }),
        }
      }
      if (url.endsWith('/drive/v1/metas/batch_query')) {
        if (init?.headers?.authorization === 'Bearer tok-1') {
          return {
            status: 200,
            headers: {},
            body: JSON.stringify({ code: 99991663, msg: 'Invalid access token' }),
          }
        }
        return jsonOk({
          metas: [{ doc_token: 'sht1', doc_type: 'sheet', title: '排期表' }],
        })
      }
      return jsonOk({})
    })

    const card = await handleLinkCard({
      link: 'sheet',
      url: 'https://acme.feishu.cn/sheets/sht1',
      match: { token: 'sht1' },
      locale: 'zh-CN',
    })

    expect(tokenSeq).toBe(2)
    expect(card.title).toBe('排期表')
  })
})

describe('mentions & connection view', () => {
  beforeEach(async () => {
    installMockKettu(async () => jsonOk({}))
    await invalidateToken()
    clearCardCache()
    clearMentionCache()
  })

  it('falls back to Drive/Wiki pool on mention.search and reads docx content', async () => {
    installMockKettu(async (url) => {
      if (url.endsWith('/auth/v3/tenant_access_token/internal')) {
        return {
          status: 200,
          headers: {},
          body: JSON.stringify({ code: 0, msg: 'ok', tenant_access_token: 't-m', expire: 7200 }),
        }
      }
      if (url.endsWith('/suite/docs-api/search/object')) {
        return {
          status: 200,
          headers: {},
          body: JSON.stringify({ code: 99991672, msg: 'User token required' }),
        }
      }
      if (url.includes('/drive/v1/files?')) {
        return jsonOk({
          files: [{ token: 'dox1', name: '接口规范文档', type: 'docx' }],
        })
      }
      if (url.includes('/wiki/v2/spaces?')) {
        return jsonOk({ items: [] })
      }
      if (url.endsWith('/drive/v1/metas/batch_query')) {
        return jsonOk({ metas: [{ doc_token: 'dox1', doc_type: 'docx', title: '接口规范文档' }] })
      }
      if (url.endsWith('/docx/v1/documents/dox1/raw_content')) {
        return jsonOk({ content: '所有对外接口必须带签名校验。' })
      }
      throw new Error(`Unexpected URL: ${url}`)
    })

    const searchRes = await handleMentionSearch({
      source: 'feishu-docs',
      query: '接口',
      locale: 'zh-CN',
    })
    expect(searchRes.items).toHaveLength(1)
    expect(searchRes.items[0]?.id).toBe('docx:dox1')

    const content = await handleMentionContent({
      source: 'feishu-docs',
      item: 'docx:dox1',
      locale: 'zh-CN',
    })
    expect(content.title).toBe('接口规范文档')
    expect(content.text).toContain('所有对外接口必须带签名校验')
  })

  it('renders connection view and refreshes token via view.action', async () => {
    const { statusCalls } = installMockKettu(async (url) => {
      if (url.endsWith('/auth/v3/tenant_access_token/internal')) {
        return {
          status: 200,
          headers: {},
          body: JSON.stringify({ code: 0, msg: 'ok', tenant_access_token: 't-ok', expire: 7200 }),
        }
      }
      return jsonOk({})
    })

    const view = (await handleViewData({ view: 'connection', params: {}, locale: 'zh-CN' })) as DetailViewData
    expect(view.title).toBe('飞书开放平台连接状态')
    expect(view.badges?.[0]?.tone).toBe('success')

    const act = await handleViewAction({ view: 'connection', params: {}, action: 'test-token', locale: 'zh-CN' })
    expect(act.notice).toContain('成功')
    expect(statusCalls.at(-1)).toContain('飞书已连接')
  })
})
