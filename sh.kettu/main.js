"use strict";

// src/feishu/url.ts
function safeDecode(text) {
  try {
    return decodeURIComponent(text.replace(/\+/g, " "));
  } catch {
    return text;
  }
}
function parseUrlParts(rawUrl) {
  const withoutHash = rawUrl.split("#", 1)[0] ?? "";
  const qIndex = withoutHash.indexOf("?");
  const base = qIndex >= 0 ? withoutHash.slice(0, qIndex) : withoutHash;
  const queryStr = qIndex >= 0 ? withoutHash.slice(qIndex + 1) : "";
  const afterScheme = base.replace(/^https?:\/\//i, "");
  const slashIndex = afterScheme.indexOf("/");
  const host = (slashIndex >= 0 ? afterScheme.slice(0, slashIndex) : afterScheme).toLowerCase();
  const path = slashIndex >= 0 ? afterScheme.slice(slashIndex) : "/";
  const query = {};
  if (queryStr !== "") {
    for (const pair of queryStr.split("&")) {
      if (!pair) continue;
      const eq = pair.indexOf("=");
      if (eq < 0) {
        query[safeDecode(pair)] = "";
      } else {
        const key = safeDecode(pair.slice(0, eq));
        const value = safeDecode(pair.slice(eq + 1));
        if (key !== "") query[key] = value;
      }
    }
  }
  return { host, path, query };
}
function detectEditionFromUrl(rawUrl, fallback) {
  const { host } = parseUrlParts(rawUrl);
  if (host === "larksuite.com" || host.endsWith(".larksuite.com")) return "lark";
  if (host === "feishu.cn" || host.endsWith(".feishu.cn")) return "feishu";
  return fallback;
}
function apiOriginFor(edition) {
  return edition === "lark" ? "https://open.larksuite.com" : "https://open.feishu.cn";
}
function webOriginFor(edition) {
  return edition === "lark" ? "https://www.larksuite.com" : "https://www.feishu.cn";
}
function formatFeishuTimestamp(raw) {
  if (raw === void 0 || raw === null || raw === "") return null;
  const numeric = typeof raw === "number" ? raw : Number(raw);
  if (!Number.isFinite(numeric) || numeric <= 0) return null;
  const ms = numeric < 1e12 ? numeric * 1e3 : numeric;
  const date = new Date(ms);
  if (Number.isNaN(date.getTime())) return null;
  const pad = (n) => String(n).padStart(2, "0");
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())} ${pad(date.getHours())}:${pad(date.getMinutes())}`;
}
function truncateChars(text, maxChars) {
  const chars = [...text];
  if (chars.length <= maxChars) return text;
  return chars.slice(0, Math.max(0, maxChars - 1)).join("") + "\u2026";
}
function compactText(text, maxChars = 400) {
  const normalized = text.replace(/\r\n/g, "\n").replace(/\n{3,}/g, "\n\n").replace(/[ \t]+/g, " ").trim();
  return truncateChars(normalized, maxChars);
}

// src/feishu/auth.ts
var TOKEN_REFRESH_BUFFER_MS = 5 * 60 * 1e3;
var memoryTokens = /* @__PURE__ */ new Map();
var inFlightTokens = /* @__PURE__ */ new Map();
function storageKey(edition) {
  return `tenant_token:${edition}`;
}
async function readCredentials() {
  const [rawEdition, rawAppId, appSecret] = await Promise.all([
    kettu.call("settings.get", "edition"),
    kettu.call("settings.get", "appId"),
    kettu.call("settings.secret", "appSecret")
  ]);
  const edition = rawEdition === "lark" ? "lark" : "feishu";
  const appId = typeof rawAppId === "string" ? rawAppId.trim() : "";
  return {
    edition,
    appId,
    appSecret: typeof appSecret === "string" ? appSecret.trim() : ""
  };
}
async function readFetchSummarySetting() {
  const value = await kettu.call("settings.get", "fetchSummary");
  return value !== false;
}
async function invalidateToken(edition) {
  const targets = edition ? [edition] : ["feishu", "lark"];
  for (const target of targets) {
    memoryTokens.delete(target);
    await kettu.call("storage.delete", storageKey(target)).catch(() => void 0);
  }
}
function getCachedTokenExpiry(edition) {
  const entry = memoryTokens.get(edition);
  if (!entry || entry.expireAt <= Date.now()) return null;
  return entry.expireAt;
}
async function fetchTenantToken(edition, creds) {
  if (!creds.appId || !creds.appSecret) {
    throw new Error("\u8BF7\u5148\u5728\u63D2\u4EF6\u8BBE\u7F6E\u4E2D\u586B\u5199\u98DE\u4E66 App ID \u4E0E App Secret\u3002");
  }
  const url = `${apiOriginFor(edition)}/open-apis/auth/v3/tenant_access_token/internal`;
  const res = await kettu.call("network.fetch", url, {
    method: "POST",
    headers: { "content-type": "application/json; charset=utf-8" },
    body: JSON.stringify({
      app_id: creds.appId,
      app_secret: creds.appSecret
    })
  });
  let data;
  try {
    data = JSON.parse(res.body);
  } catch {
    throw new Error(`\u98DE\u4E66\u9274\u6743\u54CD\u5E94\u5F02\u5E38\uFF08HTTP ${res.status}\uFF09`);
  }
  if (res.status !== 200 || data.code !== 0 || !data.tenant_access_token) {
    throw new Error(`\u98DE\u4E66\u9274\u6743\u5931\u8D25\uFF1A${data.msg ?? `HTTP ${res.status}`}${data.code !== void 0 ? ` (${data.code})` : ""}`);
  }
  const ttlSec = typeof data.expire === "number" && data.expire > 0 ? data.expire : 7200;
  const expireAt = Date.now() + Math.max(6e4, ttlSec * 1e3 - TOKEN_REFRESH_BUFFER_MS);
  const cached = { token: data.tenant_access_token, expireAt };
  memoryTokens.set(edition, cached);
  await kettu.call("storage.set", storageKey(edition), cached).catch(() => void 0);
  return cached.token;
}
async function getTenantToken(edition, forceRefresh = false) {
  if (!forceRefresh) {
    const mem = memoryTokens.get(edition);
    if (mem && mem.expireAt > Date.now()) return mem.token;
    const stored = await kettu.call("storage.get", storageKey(edition)).catch(() => null);
    if (stored && typeof stored.token === "string" && typeof stored.expireAt === "number" && stored.expireAt > Date.now()) {
      const valid = { token: stored.token, expireAt: stored.expireAt };
      memoryTokens.set(edition, valid);
      return valid.token;
    }
  } else {
    memoryTokens.delete(edition);
  }
  const existing = inFlightTokens.get(edition);
  if (existing) return existing;
  const pending = (async () => {
    const creds = await readCredentials();
    return fetchTenantToken(edition, creds);
  })().finally(() => {
    inFlightTokens.delete(edition);
  });
  inFlightTokens.set(edition, pending);
  return pending;
}

// src/feishu/client.ts
var FeishuApiError = class extends Error {
  constructor(message, code, httpStatus) {
    super(message);
    this.code = code;
    this.httpStatus = httpStatus;
    this.name = "FeishuApiError";
  }
};
var TOKEN_INVALID_CODES = /* @__PURE__ */ new Set([99991661, 99991663, 99991664, 99991668]);
function friendlyError(code, msg, status) {
  if (code === 99991672) {
    return "\u98DE\u4E66\u5E94\u7528\u7F3A\u5C11\u5BF9\u5E94\u63A5\u53E3\u6743\u9650\uFF0C\u8BF7\u5728\u5F00\u653E\u5E73\u53F0\u5F00\u901A\u5E76\u53D1\u5E03\u7248\u672C\u3002";
  }
  if (code === 1770032 || code === 1061004 || code === 131006 || status === 403) {
    return "\u98DE\u4E66\u5E94\u7528\u6682\u65E0\u8BE5\u6587\u6863\u8BBF\u95EE\u6743\u9650\uFF0C\u8BF7\u786E\u8BA4\u5DF2\u4E3A\u5E94\u7528\u6388\u6743\u5BF9\u5E94\u6587\u6863\u6216\u77E5\u8BC6\u5E93\u3002";
  }
  if (code === 1770002 || code === 1254040 || code === 131005 || status === 404) {
    return "\u672A\u627E\u5230\u5BF9\u5E94\u98DE\u4E66\u8D44\u6E90\uFF0C\u94FE\u63A5\u53EF\u80FD\u5DF2\u5931\u6548\u6216\u88AB\u5220\u9664\u3002";
  }
  if (code === 99991400 || status === 429) {
    return "\u98DE\u4E66\u63A5\u53E3\u89E6\u53D1\u9650\u6D41\uFF0C\u8BF7\u7A0D\u540E\u518D\u8BD5\u3002";
  }
  return `\u98DE\u4E66\u63A5\u53E3\u62A5\u9519\uFF1A${msg ?? `HTTP ${status}`}${code !== void 0 ? ` (${code})` : ""}`;
}
async function feishuRequest(edition, path, options = {}) {
  const attempt = async (forceRefresh) => {
    const token = await getTenantToken(edition, forceRefresh);
    const headers = {
      authorization: `Bearer ${token}`
    };
    let bodyText;
    if (options.body !== void 0) {
      headers["content-type"] = "application/json; charset=utf-8";
      bodyText = JSON.stringify(options.body);
    }
    const res = await kettu.call("network.fetch", `${apiOriginFor(edition)}${path}`, {
      method: options.method ?? "GET",
      headers,
      ...bodyText !== void 0 ? { body: bodyText } : {}
    });
    let parsed;
    try {
      parsed = JSON.parse(res.body);
    } catch {
      throw new FeishuApiError(`\u98DE\u4E66\u8FD4\u56DE\u975E JSON \u54CD\u5E94\uFF08HTTP ${res.status}\uFF09`, void 0, res.status);
    }
    if (parsed.code !== 0) {
      if (!forceRefresh && parsed.code !== void 0 && TOKEN_INVALID_CODES.has(parsed.code)) {
        await invalidateToken(edition);
        return attempt(true);
      }
      throw new FeishuApiError(friendlyError(parsed.code, parsed.msg, res.status), parsed.code, res.status);
    }
    return parsed.data;
  };
  return attempt(false);
}
async function batchQueryMeta(edition, docToken, docType) {
  const data = await feishuRequest(
    edition,
    "/open-apis/drive/v1/metas/batch_query",
    {
      method: "POST",
      body: {
        request_docs: [{ doc_token: docToken, doc_type: docType }],
        with_url: true
      }
    }
  );
  return data.metas?.[0] ?? null;
}
async function getWikiNode(edition, token) {
  const data = await feishuRequest(
    edition,
    `/open-apis/wiki/v2/spaces/get_node?token=${encodeURIComponent(token)}`
  );
  return data.node;
}
async function getWikiSpace(edition, spaceId) {
  const data = await feishuRequest(edition, `/open-apis/wiki/v2/spaces/${encodeURIComponent(spaceId)}`);
  return data.space ?? null;
}
async function getDocxRawContent(edition, documentId) {
  const data = await feishuRequest(
    edition,
    `/open-apis/docx/v1/documents/${encodeURIComponent(documentId)}/raw_content`
  );
  return data.content ?? "";
}
async function getBitableApp(edition, appToken) {
  const data = await feishuRequest(
    edition,
    `/open-apis/bitable/v1/apps/${encodeURIComponent(appToken)}`
  );
  return data.app ?? null;
}
async function listBitableTables(edition, appToken) {
  const data = await feishuRequest(
    edition,
    `/open-apis/bitable/v1/apps/${encodeURIComponent(appToken)}/tables?page_size=20`
  );
  return data.items ?? [];
}
async function listBitableRecords(edition, appToken, tableId, viewId, pageSize = 15) {
  const params = [`page_size=${pageSize}`];
  if (viewId) params.push(`view_id=${encodeURIComponent(viewId)}`);
  const data = await feishuRequest(
    edition,
    `/open-apis/bitable/v1/apps/${encodeURIComponent(appToken)}/tables/${encodeURIComponent(tableId)}/records?${params.join("&")}`
  );
  return { items: data.items ?? [], total: data.total };
}
async function getSpreadsheetInfo(edition, token) {
  const data = await feishuRequest(
    edition,
    `/open-apis/sheets/v3/spreadsheets/${encodeURIComponent(token)}`
  );
  return data.spreadsheet ?? null;
}
async function listSpreadsheetSheets(edition, token) {
  const data = await feishuRequest(
    edition,
    `/open-apis/sheets/v3/spreadsheets/${encodeURIComponent(token)}/sheets/query`
  );
  return data.sheets ?? [];
}
async function listDriveFiles(edition, pageSize = 20) {
  const data = await feishuRequest(
    edition,
    `/open-apis/drive/v1/files?page_size=${pageSize}`
  );
  return data.files ?? [];
}
async function listWikiSpaces(edition, pageSize = 10) {
  const data = await feishuRequest(
    edition,
    `/open-apis/wiki/v2/spaces?page_size=${pageSize}`
  );
  return data.items ?? [];
}
async function listWikiSpaceNodes(edition, spaceId, pageSize = 15) {
  const data = await feishuRequest(
    edition,
    `/open-apis/wiki/v2/spaces/${encodeURIComponent(spaceId)}/nodes?page_size=${pageSize}`
  );
  return data.items ?? [];
}
async function searchObjects(edition, query, count = 20) {
  return feishuRequest(edition, "/open-apis/suite/docs-api/search/object", {
    method: "POST",
    body: { search_key: query, count, offset: 0 }
  });
}
async function getContactUser(edition, id) {
  const idType = id.startsWith("ou_") ? "open_id" : "user_id";
  const data = await feishuRequest(
    edition,
    `/open-apis/contact/v3/users/${encodeURIComponent(id)}?user_id_type=${idType}`
  );
  return data.user ?? null;
}

// src/cards.ts
var CARD_TTL_MS = 2 * 60 * 1e3;
var USER_TTL_MS = 15 * 60 * 1e3;
var CARD_CACHE_MAX = 200;
var USER_CACHE_MAX = 200;
var SOFT_ENRICH_BUDGET_MS = 1800;
var ENRICH_TIMEOUT_MS = 900;
var cardCache = /* @__PURE__ */ new Map();
var inFlightCards = /* @__PURE__ */ new Map();
var userCache = /* @__PURE__ */ new Map();
var inFlightUsers = /* @__PURE__ */ new Map();
function clearCardCache() {
  cardCache.clear();
  userCache.clear();
}
function getCachedCard(url) {
  const entry = cardCache.get(url);
  if (!entry) return null;
  if (entry.expireAt <= Date.now()) {
    cardCache.delete(url);
    return null;
  }
  return entry.card;
}
function setCachedCard(url, card) {
  if (cardCache.size >= CARD_CACHE_MAX) {
    const oldest = cardCache.keys().next().value;
    if (oldest !== void 0) cardCache.delete(oldest);
  }
  cardCache.set(url, { card, expireAt: Date.now() + CARD_TTL_MS });
}
function raceTimeout(promise, ms) {
  return new Promise((resolve) => {
    let settled = false;
    const timer = setTimeout(() => {
      if (!settled) {
        settled = true;
        resolve(null);
      }
    }, ms);
    promise.then(
      (value) => {
        if (!settled) {
          settled = true;
          clearTimeout(timer);
          resolve(value);
        }
      },
      () => {
        if (!settled) {
          settled = true;
          clearTimeout(timer);
          resolve(null);
        }
      }
    );
  });
}
function docTypeMeta(docType, isZh) {
  switch (docType) {
    case "docx":
    case "doc":
      return { label: isZh ? "\u98DE\u4E66\u6587\u6863" : "Doc", badge: docType === "doc" ? "Doc" : "Docx", icon: "file", tone: "info" };
    case "wiki":
      return { label: "Wiki", badge: "Wiki", icon: "folder", tone: "info" };
    case "bitable":
      return { label: isZh ? "\u591A\u7EF4\u8868\u683C" : "Bitable", badge: "Bitable", icon: "database", tone: "success" };
    case "sheet":
      return { label: isZh ? "\u7535\u5B50\u8868\u683C" : "Sheet", badge: "Sheet", icon: "list", tone: "success" };
    case "slides":
      return { label: isZh ? "\u5E7B\u706F\u7247" : "Slides", badge: "Slides", icon: "chart", tone: "warning" };
    case "mindnote":
      return { label: isZh ? "\u601D\u7EF4\u7B14\u8BB0" : "Mindnote", badge: "Mindnote", icon: "sparkles", tone: "neutral" };
    case "file":
      return { label: isZh ? "\u4E91\u6587\u4EF6" : "File", badge: "File", icon: "file", tone: "neutral" };
    default:
      return { label: isZh ? "\u98DE\u4E66" : "Feishu", badge: docType.toUpperCase(), icon: "link", tone: "neutral" };
  }
}
function linkToDriveType(linkId, path) {
  if (linkId === "docx") return path.startsWith("/docs/") ? "doc" : "docx";
  if (linkId === "wiki") return "wiki";
  if (linkId === "bitable") return "bitable";
  if (linkId === "sheet") return "sheet";
  if (linkId === "slides") return "slides";
  if (linkId === "mindnote") return "mindnote";
  if (linkId === "file") return "file";
  return "docx";
}
function canEnrich(startedAt) {
  const remaining = SOFT_ENRICH_BUDGET_MS - (Date.now() - startedAt);
  if (remaining < 200) return null;
  return Math.min(ENRICH_TIMEOUT_MS, remaining);
}
async function resolveAuthorDisplay(edition, userId, startedAt) {
  if (!userId) return void 0;
  const cacheKey = `${edition}:${userId}`;
  const cached = userCache.get(cacheKey);
  let user = null;
  if (cached && cached.expireAt > Date.now()) {
    user = cached.user;
  } else {
    const budget = canEnrich(startedAt);
    if (budget) {
      let pending = inFlightUsers.get(cacheKey);
      if (!pending) {
        pending = getContactUser(edition, userId).catch(() => null).then((found) => {
          if (userCache.size >= USER_CACHE_MAX) {
            const oldest = userCache.keys().next().value;
            if (oldest !== void 0) userCache.delete(oldest);
          }
          userCache.set(cacheKey, { user: found, expireAt: Date.now() + USER_TTL_MS });
          return found;
        }).finally(() => inFlightUsers.delete(cacheKey));
        inFlightUsers.set(cacheKey, pending);
      }
      user = await raceTimeout(pending, budget);
    }
  }
  const name = user?.name?.trim() || user?.nickname?.trim() || user?.en_name?.trim();
  if (!name) return void 0;
  const title = user?.job_title?.trim();
  return truncateChars(title && title !== name ? `${name} (${title})` : name, 60);
}
async function buildDocxSummary(edition, token, startedAt, allowSummary) {
  if (!allowSummary) return void 0;
  const budget = canEnrich(startedAt);
  if (!budget) return void 0;
  const raw = await raceTimeout(getDocxRawContent(edition, token), budget);
  if (!raw) return void 0;
  const summary = compactText(raw, 400);
  return summary || void 0;
}
async function buildBitableCard(edition, token, query, meta, startedAt, isZh, badgeOverride) {
  const typeInfo = docTypeMeta("bitable", isZh);
  const tableId = query.table;
  const viewId = query.view;
  const budget = canEnrich(startedAt);
  const authorId = meta?.latest_modify_user || meta?.owner_id;
  const authorLabel = meta?.latest_modify_user ? isZh ? "\u6700\u8FD1\u7F16\u8F91" : "Editor" : isZh ? "\u6240\u6709\u8005" : "Owner";
  const [app, tables, authorName] = budget ? await Promise.all([
    raceTimeout(getBitableApp(edition, token), budget),
    raceTimeout(listBitableTables(edition, token), budget),
    resolveAuthorDisplay(edition, authorId, startedAt)
  ]) : [null, null, void 0];
  const matchedTable = tables && tableId ? tables.find((t) => t.table_id === tableId) : tables?.[0];
  let recordTotal;
  const secondBudget = canEnrich(startedAt);
  if (matchedTable && secondBudget) {
    const rec = await raceTimeout(
      listBitableRecords(edition, token, matchedTable.table_id, viewId, 1),
      secondBudget
    );
    if (rec && typeof rec.total === "number") recordTotal = rec.total;
  }
  const title = truncateChars(
    meta?.title?.trim() || app?.name?.trim() || (isZh ? "\u98DE\u4E66\u591A\u7EF4\u8868\u683C" : "Feishu Bitable"),
    200
  );
  const fields = [];
  if (authorName) fields.push({ label: authorLabel, value: authorName });
  if (matchedTable) {
    fields.push({ label: isZh ? "\u6570\u636E\u8868" : "Table", value: matchedTable.name });
  } else if (tables && tables.length > 0) {
    fields.push({ label: isZh ? "\u6570\u636E\u8868\u6570" : "Tables", value: String(tables.length) });
  }
  if (recordTotal !== void 0) {
    fields.push({ label: isZh ? "\u8BB0\u5F55\u6570" : "Records", value: String(recordTotal) });
  }
  const updated = formatFeishuTimestamp(meta?.latest_modify_time);
  if (updated) fields.push({ label: isZh ? "\u66F4\u65B0\u65F6\u95F4" : "Updated", value: updated });
  if (viewId && fields.length < 4) fields.push({ label: "View", value: viewId, mono: true });
  const subtitleParts = [];
  if (tables && tables.length > 0) {
    subtitleParts.push(
      isZh ? `${tables.length} \u5F20\u8868${matchedTable ? ` \xB7 \u5F53\u524D\uFF1A${matchedTable.name}` : ""}` : `${tables.length} tables${matchedTable ? ` \xB7 ${matchedTable.name}` : ""}`
    );
  }
  if (viewId) subtitleParts.push(`View ${viewId}`);
  return {
    label: typeInfo.label,
    title,
    ...subtitleParts.length > 0 ? { subtitle: truncateChars(subtitleParts.join(" \xB7 "), 300) } : {},
    icon: typeInfo.icon,
    badges: [
      badgeOverride ?? { text: typeInfo.badge, tone: typeInfo.tone },
      ...tables && tables.length > 1 ? [{ text: isZh ? `${tables.length} \u5F20\u6570\u636E\u8868` : `${tables.length} Tables`, tone: "neutral" }] : [],
      ...viewId ? [{ text: isZh ? "\u6307\u5B9A\u89C6\u56FE" : "Filtered View", tone: "neutral" }] : []
    ].slice(0, 3),
    ...fields.length > 0 ? { fields: fields.slice(0, 4) } : {}
  };
}
async function buildSheetCard(edition, token, query, meta, startedAt, isZh, badgeOverride) {
  const typeInfo = docTypeMeta("sheet", isZh);
  const budget = canEnrich(startedAt);
  const authorId = meta?.latest_modify_user || meta?.owner_id;
  const authorLabel = meta?.latest_modify_user ? isZh ? "\u6700\u8FD1\u7F16\u8F91" : "Editor" : isZh ? "\u6240\u6709\u8005" : "Owner";
  const [info, sheets, authorName] = budget ? await Promise.all([
    raceTimeout(getSpreadsheetInfo(edition, token), budget),
    raceTimeout(listSpreadsheetSheets(edition, token), budget),
    resolveAuthorDisplay(edition, authorId, startedAt)
  ]) : [null, null, void 0];
  const targetSheet = sheets && query.sheet ? sheets.find((s) => s.sheet_id === query.sheet) : sheets?.[0];
  const title = truncateChars(
    meta?.title?.trim() || info?.title?.trim() || (isZh ? "\u98DE\u4E66\u7535\u5B50\u8868\u683C" : "Feishu Sheet"),
    200
  );
  const fields = [];
  if (authorName) fields.push({ label: authorLabel, value: authorName });
  if (targetSheet) {
    fields.push({ label: isZh ? "\u5DE5\u4F5C\u8868" : "Sheet", value: targetSheet.title });
    const rows = targetSheet.grid_properties?.row_count;
    const cols = targetSheet.grid_properties?.column_count;
    if (rows !== void 0 && cols !== void 0) {
      fields.push({ label: isZh ? "\u89C4\u6A21" : "Grid", value: `${rows} \xD7 ${cols}` });
    }
  }
  const updated = formatFeishuTimestamp(meta?.latest_modify_time);
  if (updated) fields.push({ label: isZh ? "\u66F4\u65B0\u65F6\u95F4" : "Updated", value: updated });
  return {
    label: typeInfo.label,
    title,
    ...targetSheet ? {
      subtitle: truncateChars(
        isZh ? `\u5F53\u524D\u5DE5\u4F5C\u8868\uFF1A${targetSheet.title}` : `Sheet: ${targetSheet.title}`,
        300
      )
    } : {},
    icon: typeInfo.icon,
    badges: [
      badgeOverride ?? { text: typeInfo.badge, tone: typeInfo.tone },
      ...sheets && sheets.length > 1 ? [{ text: isZh ? `${sheets.length} \u4E2A\u5DE5\u4F5C\u8868` : `${sheets.length} Sheets`, tone: "neutral" }] : []
    ].slice(0, 3),
    ...fields.length > 0 ? { fields: fields.slice(0, 4) } : {}
  };
}
async function resolveLinkCard(request) {
  const startedAt = Date.now();
  const isZh = request.locale === "zh-CN";
  const creds = await readCredentials();
  const edition = detectEditionFromUrl(request.url, creds.edition);
  const { path, query } = parseUrlParts(request.url);
  const token = request.match.token;
  if (!token) throw new Error("\u672A\u80FD\u4ECE\u94FE\u63A5\u4E2D\u63D0\u53D6\u98DE\u4E66\u8D44\u6E90 Token\u3002");
  const allowSummary = await readFetchSummarySetting();
  if (request.link === "wiki") {
    const node = await getWikiNode(edition, token);
    const objType = node.obj_type || "docx";
    const objToken = node.obj_token || token;
    const objMetaInfo = docTypeMeta(objType, isZh);
    const budget = canEnrich(startedAt);
    const [space, meta2] = budget ? await Promise.all([
      node.space_id ? raceTimeout(getWikiSpace(edition, node.space_id), budget) : Promise.resolve(null),
      raceTimeout(batchQueryMeta(edition, objToken, objType), budget)
    ]) : [null, null];
    if (objType === "bitable") {
      const card = await buildBitableCard(edition, objToken, query, meta2, startedAt, isZh, {
        text: `Wiki \xB7 ${objMetaInfo.badge}`,
        tone: objMetaInfo.tone
      });
      return {
        ...card,
        label: "Wiki",
        title: truncateChars(node.title?.trim() || card.title, 200),
        subtitle: truncateChars(
          [space?.name, card.subtitle].filter(Boolean).join(" \xB7 ") || "Wiki",
          300
        )
      };
    }
    if (objType === "sheet") {
      const card = await buildSheetCard(edition, objToken, query, meta2, startedAt, isZh, {
        text: `Wiki \xB7 ${objMetaInfo.badge}`,
        tone: objMetaInfo.tone
      });
      return {
        ...card,
        label: "Wiki",
        title: truncateChars(node.title?.trim() || card.title, 200),
        subtitle: truncateChars(
          [space?.name, card.subtitle].filter(Boolean).join(" \xB7 ") || "Wiki",
          300
        )
      };
    }
    const authorId2 = meta2?.latest_modify_user || node.owner || node.creator || meta2?.owner_id;
    const authorLabel2 = meta2?.latest_modify_user ? isZh ? "\u6700\u8FD1\u7F16\u8F91" : "Editor" : isZh ? "\u6240\u6709\u8005" : "Owner";
    const [body2, authorName2] = await Promise.all([
      objType === "docx" ? buildDocxSummary(edition, objToken, startedAt, allowSummary) : Promise.resolve(void 0),
      resolveAuthorDisplay(edition, authorId2, startedAt)
    ]);
    const fields2 = [];
    if (authorName2) fields2.push({ label: authorLabel2, value: authorName2 });
    const updated2 = formatFeishuTimestamp(node.obj_edit_time ?? meta2?.latest_modify_time);
    if (updated2) fields2.push({ label: isZh ? "\u66F4\u65B0\u65F6\u95F4" : "Updated", value: updated2 });
    if (space?.name) fields2.push({ label: isZh ? "\u77E5\u8BC6\u5E93" : "Space", value: space.name });
    fields2.push({ label: isZh ? "\u7C7B\u578B" : "Type", value: objMetaInfo.badge });
    return {
      label: "Wiki",
      title: truncateChars(node.title?.trim() || meta2?.title?.trim() || objToken, 200),
      ...space?.name ? { subtitle: truncateChars(space.name, 300) } : {},
      icon: objMetaInfo.icon,
      badges: [
        { text: `Wiki \xB7 ${objMetaInfo.badge}`, tone: objMetaInfo.tone },
        ...space?.visibility === "public" ? [{ text: isZh ? "\u516C\u5F00\u7A7A\u95F4" : "Public Space", tone: "success" }] : []
      ].slice(0, 3),
      ...fields2.length > 0 ? { fields: fields2.slice(0, 4) } : {},
      ...body2 ? { body: body2 } : {}
    };
  }
  const driveType = linkToDriveType(request.link, path);
  const meta = await batchQueryMeta(edition, token, driveType);
  if (driveType === "bitable") {
    return buildBitableCard(edition, token, query, meta, startedAt, isZh);
  }
  if (driveType === "sheet") {
    return buildSheetCard(edition, token, query, meta, startedAt, isZh);
  }
  const typeInfo = docTypeMeta(driveType, isZh);
  const authorId = meta?.latest_modify_user || meta?.owner_id;
  const authorLabel = meta?.latest_modify_user ? isZh ? "\u6700\u8FD1\u7F16\u8F91" : "Editor" : isZh ? "\u6240\u6709\u8005" : "Owner";
  const [body, authorName] = await Promise.all([
    driveType === "docx" ? buildDocxSummary(edition, token, startedAt, allowSummary) : Promise.resolve(void 0),
    resolveAuthorDisplay(edition, authorId, startedAt)
  ]);
  const fields = [];
  if (authorName) fields.push({ label: authorLabel, value: authorName });
  const updated = formatFeishuTimestamp(meta?.latest_modify_time);
  if (updated) fields.push({ label: isZh ? "\u66F4\u65B0\u65F6\u95F4" : "Updated", value: updated });
  const created = formatFeishuTimestamp(meta?.create_time);
  if (created && fields.length < 3) fields.push({ label: isZh ? "\u521B\u5EFA\u65F6\u95F4" : "Created", value: created });
  fields.push({ label: "Token", value: truncateChars(token, 18), mono: true });
  return {
    label: typeInfo.label,
    title: truncateChars(meta?.title?.trim() || `${typeInfo.label} (${token})`, 200),
    icon: typeInfo.icon,
    badges: [
      { text: typeInfo.badge, tone: typeInfo.tone },
      ...body ? [{ text: isZh ? "\u542B\u6458\u8981" : "Summary", tone: "neutral" }] : []
    ].slice(0, 3),
    fields: fields.slice(0, 4),
    ...body ? { body } : {}
  };
}
async function handleLinkCard(request) {
  const cached = getCachedCard(request.url);
  if (cached) return cached;
  const existing = inFlightCards.get(request.url);
  if (existing) return existing;
  const pending = resolveLinkCard(request).then((card) => {
    setCachedCard(request.url, card);
    return card;
  }).finally(() => {
    inFlightCards.delete(request.url);
  });
  inFlightCards.set(request.url, pending);
  return pending;
}

// src/mentions.ts
var SEARCH_CACHE_TTL_MS = 30 * 1e3;
var MAX_MENTION_CHARS = 15500;
var recentPoolCache = null;
function clearMentionCache() {
  recentPoolCache = null;
}
function iconForDocType(docType) {
  switch (docType) {
    case "bitable":
      return "database";
    case "sheet":
      return "list";
    case "wiki":
      return "folder";
    case "slides":
      return "chart";
    case "mindnote":
      return "sparkles";
    default:
      return "file";
  }
}
function makeMentionWord(type, token) {
  const clean = `${type}-${token}`.replace(/[^A-Za-z0-9._#/-]+/g, "");
  return clean.slice(0, 40) || "feishu-doc";
}
async function fetchRecentPool(edition, isZh) {
  if (recentPoolCache && recentPoolCache.edition === edition && recentPoolCache.expireAt > Date.now()) {
    return recentPoolCache.items;
  }
  const results = [];
  const seen = /* @__PURE__ */ new Set();
  const [driveFiles, spaces] = await Promise.all([
    listDriveFiles(edition, 20).catch(() => []),
    listWikiSpaces(edition, 5).catch(() => [])
  ]);
  for (const file of driveFiles) {
    if (!file.token || !file.name) continue;
    const type = file.type || "docx";
    const id = `${type}:${file.token}`;
    if (seen.has(id)) continue;
    seen.add(id);
    results.push({
      id,
      title: truncateChars(file.name, 200),
      subtitle: file.url ?? `${webOriginFor(edition)}/${type}/${file.token}`,
      end: type,
      icon: iconForDocType(type),
      word: makeMentionWord(type, file.token)
    });
  }
  if (spaces.length > 0 && results.length < 20) {
    const spaceNodes = await Promise.all(
      spaces.slice(0, 3).map(async (space) => ({
        space,
        nodes: await listWikiSpaceNodes(edition, space.space_id, 10).catch(() => [])
      }))
    );
    for (const { space, nodes } of spaceNodes) {
      for (const node of nodes) {
        if (!node.node_token) continue;
        const id = `wiki:${node.node_token}`;
        if (seen.has(id)) continue;
        seen.add(id);
        results.push({
          id,
          title: truncateChars(node.title?.trim() || node.node_token, 200),
          subtitle: isZh ? `\u77E5\u8BC6\u5E93 \xB7 ${space.name}` : `Wiki \xB7 ${space.name}`,
          end: `wiki/${node.obj_type || "doc"}`,
          icon: "folder",
          word: makeMentionWord("wiki", node.node_token)
        });
      }
    }
  }
  const sliced = results.slice(0, 40);
  recentPoolCache = {
    edition,
    items: sliced,
    expireAt: Date.now() + SEARCH_CACHE_TTL_MS
  };
  return sliced;
}
async function handleMentionSearch(request) {
  const isZh = request.locale === "zh-CN";
  const { edition } = await readCredentials();
  const keyword = request.query.trim();
  if (keyword !== "") {
    try {
      const res = await searchObjects(edition, keyword, 20);
      const entities = res.docs_entities ?? [];
      if (entities.length > 0) {
        return {
          items: entities.slice(0, 20).map((item) => {
            const type = item.docs_type || "docx";
            return {
              id: `${type}:${item.docs_token}`,
              title: truncateChars(item.title || item.docs_token, 200),
              subtitle: item.url ?? `${webOriginFor(edition)}/${type}/${item.docs_token}`,
              end: type,
              icon: iconForDocType(type),
              word: makeMentionWord(type, item.docs_token)
            };
          })
        };
      }
    } catch {
    }
  }
  const pool = await fetchRecentPool(edition, isZh);
  if (!keyword) return { items: pool.slice(0, 20) };
  const lower = keyword.toLowerCase();
  const filtered = pool.filter(
    (item) => item.title.toLowerCase().includes(lower) || (item.subtitle?.toLowerCase().includes(lower) ?? false) || item.id.toLowerCase().includes(lower)
  );
  return { items: filtered.slice(0, 20) };
}
function parseItemId(raw) {
  const colon = raw.indexOf(":");
  if (colon < 0) return { type: "docx", token: raw };
  return {
    type: raw.slice(0, colon) || "docx",
    token: raw.slice(colon + 1)
  };
}
function formatBitableCell(value) {
  if (value === null || value === void 0) return "";
  if (typeof value === "string" || typeof value === "number" || typeof value === "boolean") {
    return String(value);
  }
  if (Array.isArray(value)) {
    return value.map((item) => {
      if (item && typeof item === "object" && "text" in item) return String(item.text);
      if (item && typeof item === "object" && "name" in item) return String(item.name);
      return typeof item === "object" ? JSON.stringify(item) : String(item);
    }).join(", ");
  }
  if (typeof value === "object" && "text" in value) return String(value.text);
  return JSON.stringify(value);
}
async function readBitableText(edition, appToken) {
  const [app, tables] = await Promise.all([
    getBitableApp(edition, appToken).catch(() => null),
    listBitableTables(edition, appToken)
  ]);
  const title = app?.name?.trim() || `Feishu Bitable (${appToken})`;
  const lines = [`# ${title}`, `Token: ${appToken}`, `Tables: ${tables.length}`];
  for (const table of tables.slice(0, 3)) {
    lines.push("", `## Table: ${table.name} (${table.table_id})`);
    const records = await listBitableRecords(edition, appToken, table.table_id, void 0, 15).catch(
      () => ({ items: [], total: void 0 })
    );
    if (records.total !== void 0) lines.push(`Total records: ${records.total}`);
    for (const rec of records.items) {
      const pairs = Object.entries(rec.fields).map(([k, v]) => `${k}: ${formatBitableCell(v)}`).filter((s) => !s.endsWith(": "));
      lines.push(`- [${rec.record_id}] ${pairs.join(" | ")}`);
    }
  }
  return { title, text: truncateChars(lines.join("\n"), MAX_MENTION_CHARS) };
}
async function readSheetText(edition, token) {
  const [info, sheets] = await Promise.all([
    getSpreadsheetInfo(edition, token).catch(() => null),
    listSpreadsheetSheets(edition, token)
  ]);
  const title = info?.title?.trim() || `Feishu Sheet (${token})`;
  const lines = [`# ${title}`, `Token: ${token}`, "", "Sheets:"];
  for (const sheet of sheets) {
    const rows = sheet.grid_properties?.row_count ?? "?";
    const cols = sheet.grid_properties?.column_count ?? "?";
    lines.push(`- ${sheet.title} (id: ${sheet.sheet_id}, grid: ${rows}x${cols})`);
  }
  return { title, text: truncateChars(lines.join("\n"), MAX_MENTION_CHARS) };
}
async function handleMentionContent(request) {
  const { edition } = await readCredentials();
  const parsed = parseItemId(request.item);
  let docType = parsed.type;
  let docToken = parsed.token;
  let titleOverride;
  if (docType === "wiki") {
    const node = await getWikiNode(edition, docToken);
    docType = node.obj_type || "docx";
    docToken = node.obj_token || docToken;
    titleOverride = node.title?.trim() || void 0;
  }
  if (docType === "bitable") {
    const result = await readBitableText(edition, docToken);
    return {
      title: truncateChars(titleOverride || result.title, 200),
      text: result.text
    };
  }
  if (docType === "sheet") {
    const result = await readSheetText(edition, docToken);
    return {
      title: truncateChars(titleOverride || result.title, 200),
      text: result.text
    };
  }
  if (docType === "docx" || docType === "doc") {
    const [meta2, raw] = await Promise.all([
      batchQueryMeta(edition, docToken, docType).catch(() => null),
      docType === "docx" ? getDocxRawContent(edition, docToken).catch(() => "") : Promise.resolve("")
    ]);
    const title2 = titleOverride || meta2?.title?.trim() || `Feishu Doc (${docToken})`;
    const body = raw.trim() ? raw : `Title: ${title2}
Token: ${docToken}
URL: ${meta2?.url ?? `${webOriginFor(edition)}/${docType}/${docToken}`}`;
    return {
      title: truncateChars(title2, 200),
      text: truncateChars(body, MAX_MENTION_CHARS)
    };
  }
  const meta = await batchQueryMeta(edition, docToken, docType).catch(() => null);
  const title = titleOverride || meta?.title?.trim() || `${docType} (${docToken})`;
  return {
    title: truncateChars(title, 200),
    text: truncateChars(
      `Title: ${title}
Type: ${docType}
Token: ${docToken}
URL: ${meta?.url ?? `${webOriginFor(edition)}/${docType}/${docToken}`}`,
      MAX_MENTION_CHARS
    )
  };
}

// src/views.ts
function maskAppId(appId) {
  if (!appId) return "\u672A\u8BBE\u7F6E";
  if (appId.length <= 8) return `${appId.slice(0, 2)}***`;
  return `${appId.slice(0, 6)}...${appId.slice(-4)}`;
}
function formatExpiry(ms, isZh) {
  if (ms === null) return isZh ? "\u5C1A\u672A\u7F13\u5B58\uFF08\u5C06\u5728\u9996\u6B21\u8BF7\u6C42\u65F6\u83B7\u53D6\uFF09" : "Not cached yet";
  const minutes = Math.max(0, Math.round((ms - Date.now()) / 6e4));
  return isZh ? `\u6709\u6548\uFF08\u7EA6 ${minutes} \u5206\u949F\u540E\u5237\u65B0\uFF09` : `Active (refreshes in ~${minutes}m)`;
}
async function handleViewData(request) {
  if (request.view !== "connection") {
    throw new Error(`Unknown view: ${request.view}`);
  }
  const isZh = request.locale === "zh-CN";
  const creds = await readCredentials();
  const expiry = getCachedTokenExpiry(creds.edition);
  const configured = Boolean(creds.appId && creds.appSecret);
  return {
    title: isZh ? "\u98DE\u4E66\u5F00\u653E\u5E73\u53F0\u8FDE\u63A5\u72B6\u6001" : "Feishu / Lark Connection",
    subtitle: apiOriginFor(creds.edition),
    icon: "info",
    badges: [
      configured ? { text: isZh ? "\u51ED\u636E\u5DF2\u914D\u7F6E" : "Configured", tone: "success" } : { text: isZh ? "\u5F85\u586B\u5199\u51ED\u636E" : "Needs Setup", tone: "warning" }
    ],
    fields: [
      {
        label: isZh ? "\u9ED8\u8BA4\u5E73\u53F0\u7248\u672C" : "Edition",
        value: creds.edition === "lark" ? "Lark (open.larksuite.com)" : "\u98DE\u4E66 (open.feishu.cn)"
      },
      {
        label: "App ID",
        value: maskAppId(creds.appId),
        mono: true
      },
      {
        label: "App Secret",
        value: creds.appSecret ? isZh ? "\u5DF2\u4FDD\u5B58\u5728\u94A5\u5319\u4E32" : "Saved in Keychain" : isZh ? "\u672A\u8BBE\u7F6E" : "Not set"
      },
      {
        label: "Tenant Token",
        value: formatExpiry(expiry, isZh)
      }
    ],
    body: isZh ? [
      "### \u5EFA\u8BAE\u5F00\u901A\u7684\u98DE\u4E66\u5E94\u7528\u6743\u9650",
      "- `drive:drive:readonly` / `wiki:wiki:readonly`\uFF1A\u8BFB\u53D6\u6587\u6863\u4E0E\u77E5\u8BC6\u5E93\u5143\u6570\u636E",
      "- `docx:document:readonly`\uFF1A\u8BFB\u53D6\u4E91\u6587\u6863\u5185\u5BB9\u6458\u8981\u4E0E `@` \u4E0A\u4E0B\u6587\u6B63\u6587",
      "- `bitable:app:readonly` / `sheets:spreadsheet:readonly`\uFF1A\u8BFB\u53D6\u591A\u7EF4\u8868\u683C\u4E0E\u7535\u5B50\u8868\u683C\u8BE6\u60C5",
      "- `contact:user.base:readonly`\uFF1A\u5728\u5361\u7247\u4E2D\u663E\u793A\u6587\u6863\u4F5C\u8005/\u7F16\u8F91\u8005\u7684\u771F\u5B9E\u59D3\u540D\u4E0E\u804C\u4F4D",
      "",
      "\u63D0\u793A\uFF1A\u786E\u8BA4\u5DF2\u5C06\u76EE\u6807\u6587\u6863/\u77E5\u8BC6\u5E93\u6388\u6743\u7ED9\u8BE5\u81EA\u5EFA\u5E94\u7528\uFF08\u6216\u5F00\u542F\u4F01\u4E1A\u5168\u5458\u53EF\u8BFB\u8303\u56F4\uFF09\u3002"
    ].join("\n") : [
      "### Recommended Feishu Scopes",
      "- `drive:drive:readonly`, `wiki:wiki:readonly` for document & wiki link cards",
      "- `docx:document:readonly` for summaries and `@` mentions",
      "- `bitable:app:readonly`, `sheets:spreadsheet:readonly` for Bitable & Sheets",
      "- `contact:user.base:readonly` for author name and title in link cards"
    ].join("\n"),
    actions: [
      {
        id: "test-token",
        label: isZh ? "\u6D4B\u8BD5\u8FDE\u63A5\u5E76\u5237\u65B0 Token" : "Test & Refresh Token",
        icon: "reload",
        primary: true,
        disabled: !configured
      },
      {
        id: "clear-cache",
        label: isZh ? "\u6E05\u7A7A\u672C\u5730\u7F13\u5B58" : "Clear Caches",
        icon: "trash"
      }
    ]
  };
}
async function handleViewAction(request) {
  const isZh = request.locale === "zh-CN";
  if (request.action === "test-token") {
    const creds = await readCredentials();
    await getTenantToken(creds.edition, true);
    await kettu.call("status.set", `${creds.edition === "lark" ? "Lark" : "\u98DE\u4E66"}\u5DF2\u8FDE\u63A5 (${maskAppId(creds.appId)})`).catch(() => void 0);
    return {
      notice: isZh ? "\u98DE\u4E66 tenant_access_token \u83B7\u53D6\u6210\u529F\uFF01" : "Connected and refreshed tenant token."
    };
  }
  if (request.action === "clear-cache") {
    await invalidateToken();
    clearCardCache();
    clearMentionCache();
    await kettu.call("status.set", null).catch(() => void 0);
    return {
      notice: isZh ? "\u5DF2\u6E05\u7A7A Token\u3001\u5361\u7247\u4E0E\u641C\u7D22\u7F13\u5B58\u3002" : "Cleared token, card, and search caches."
    };
  }
  return { error: `Unknown action: ${request.action}` };
}

// src/main.ts
kettu.on("settings.changed", async ({ key }) => {
  if (key === "edition" || key === "appId" || key === "appSecret") {
    await invalidateToken();
    clearCardCache();
    clearMentionCache();
    await kettu.call("status.set", null).catch(() => void 0);
  } else if (key === "fetchSummary") {
    clearCardCache();
  }
});
kettu.on("link.card", (request) => handleLinkCard(request));
kettu.on("mention.search", (request) => handleMentionSearch(request));
kettu.on("mention.content", (request) => handleMentionContent(request));
kettu.on("view.data", (request) => handleViewData(request));
kettu.on("view.action", (request) => handleViewAction(request));
