#!/usr/bin/env node
/**
 * emos 动态片单自动生成
 *
 * 数据来源：
 *   1. Cloudflare D1（emos_catalog 表，缓存键前缀 emos_cat_v1）—— 本地媒体库
 *   2. TMDB —— 全局高分榜 + 华语高分/热门新片
 *
 * 产物（emos 动态片单 JSON）：
 *   dist/recent.json —— 近几年新片（华语与海外混排）
 *   dist/top.json    —— 高分电影（全球高分与华语高分混排）
 */

import { mkdir, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { setTimeout as sleep } from 'node:timers/promises';

// ---------------------------------------------------------------------------
// 常量配置（在 emos 成功保存地址后，可把 200 改大到 2000 或 3000）
// ---------------------------------------------------------------------------

const PROJECT_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const OUTPUT_DIR = process.env.OUTPUT_DIR
  ? path.resolve(process.env.OUTPUT_DIR)
  : path.join(PROJECT_ROOT, 'dist');

const CACHE_KEY_PREFIX = 'emos_cat_v1';
const PLAYLIST_COVER = 'https://image.tmdb.org/t/p/w500/q6y0Go1tsGEsmtFryDOJo3dEmqu.jpg';

const RECENT_NAME = '近几年新片';
const RECENT_MIN_YEAR = 2023;
const RECENT_LIMIT = 200; // 先用 200 确保 emos 保存不超时，存住地址后可改大

const TOP_NAME = '高分电影';
const TOP_LIMIT = 200;    // 同上
const TOP_GLOBAL_PAGES = 25;
const TOP_ZH_PAGES = 15;
const RECENT_ZH_PAGES = 15;
const RECENT_GLOBAL_PAGES = 50;

const SORT_MIN = 1;
const SORT_MAX = 100;

const TMDB_BASE = 'https://api.themoviedb.org/3';
const REQUEST_TIMEOUT_MS = 30_000;
const MAX_ATTEMPTS = 4;

const RETRYABLE_STATUS = new Set([408, 425, 429, 500, 502, 503, 504]);

// ---------------------------------------------------------------------------
// 通用工具
// ---------------------------------------------------------------------------

function backoffMs(attempt) {
  return Math.min(1_000 * 2 ** (attempt - 1), 15_000) + Math.floor(Math.random() * 250);
}

async function fetchWithRetry(url, init = {}, { label = url, attempts = MAX_ATTEMPTS } = {}) {
  let lastError;

  for (let attempt = 1; attempt <= attempts; attempt += 1) {
    try {
      const response = await fetch(url, {
        ...init,
        signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
      });

      if (RETRYABLE_STATUS.has(response.status) && attempt < attempts) {
        const retryAfter = Number(response.headers.get('retry-after'));
        const waitMs =
          Number.isFinite(retryAfter) && retryAfter > 0 ? retryAfter * 1000 : backoffMs(attempt);
        console.warn(`  ! ${label} 返回 ${response.status}，${Math.round(waitMs / 1000)}s 后重试（${attempt}/${attempts}）`);
        await sleep(waitMs);
        continue;
      }

      return response;
    } catch (error) {
      lastError = error;
      if (attempt < attempts) {
        const waitMs = backoffMs(attempt);
        console.warn(`  ! ${label} 请求异常（${error.name}: ${error.message}），${Math.round(waitMs / 1000)}s 后重试（${attempt}/${attempts}）`);
        await sleep(waitMs);
        continue;
      }
      throw new Error(`${label} 请求失败：${error.message}`, { cause: error });
    }
  }

  throw lastError ?? new Error(`${label} 请求失败`);
}

async function readJson(response, label) {
  const text = await response.text();
  if (!response.ok) {
    throw new Error(`${label} 返回 HTTP ${response.status}：${text.slice(0, 300)}`);
  }
  try {
    return JSON.parse(text);
  } catch (error) {
    throw new Error(`${label} 返回的不是合法 JSON：${text.slice(0, 300)}`, { cause: error });
  }
}

/**
 * 按比例交替混排两个列表并去重（例如 ratioA=2, ratioB=1 表示每 2 条 A 穿插 1 条 B）
 */
function interleaveUnique(listA, listB, ratioA, ratioB, limit) {
  const result = [];
  const seen = new Set();
  let i = 0;
  let j = 0;

  const pushNext = (list, getIdx, setIdx, count) => {
    let added = 0;
    while (added < count && getIdx() < list.length && result.length < limit) {
      const item = list[getIdx()];
      setIdx(getIdx() + 1);
      if (seen.has(item.tmdb_id)) continue;
      seen.add(item.tmdb_id);
      result.push(item);
      added += 1;
    }
  };

  while (result.length < limit && (i < listA.length || j < listB.length)) {
    pushNext(listA, () => i, (v) => { i = v; }, ratioA);
    pushNext(listB, () => j, (v) => { j = v; }, ratioB);
  }

  return result;
}

// ---------------------------------------------------------------------------
// Cloudflare D1
// ---------------------------------------------------------------------------

async function d1Query(config, sql, params = []) {
  const url =
    `https://api.cloudflare.com/client/v4/accounts/${config.accountId}` +
    `/d1/database/${config.databaseId}/query`;

  const response = await fetchWithRetry(
    url,
    {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${config.apiToken}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({ sql, params }),
    },
    { label: `D1 查询（${sql.slice(0, 60)}…）` },
  );

  const payload = await readJson(response, 'D1 查询');
  if (!payload?.success) {
    const detail = payload?.errors?.map((e) => e.message).join('; ') || '未知错误';
    throw new Error(`D1 查询失败：${detail}`);
  }

  const first = Array.isArray(payload.result) ? payload.result[0] : undefined;
  if (!first) throw new Error('D1 查询没有返回结果集');
  if (first.success === false) {
    throw new Error(`D1 查询失败：${first.error ?? '未知错误'}`);
  }

  return Array.isArray(first.results) ? first.results : [];
}

async function listChunkKeys(config) {
  const rows = await d1Query(
    config,
    `SELECT cache_key FROM emos_catalog WHERE cache_key LIKE '${CACHE_KEY_PREFIX}%' ORDER BY cache_key`,
  );

  return rows
    .map((row) => (typeof row === 'string' ? row : row?.cache_key))
    .filter((key) => typeof key === 'string' && key.length > 0);
}

async function fetchChunkData(config, cacheKey) {
  const rows = await d1Query(
    config,
    'SELECT data FROM emos_catalog WHERE cache_key = ?',
    [cacheKey],
  );

  return rows.length > 0 ? rows[0]?.data : null;
}

// ---------------------------------------------------------------------------
// 解析与筛选
// ---------------------------------------------------------------------------

function parseChunkData(raw) {
  if (raw === null || raw === undefined) return [];

  let value = raw;
  if (typeof value === 'string') {
    const text = value.trim();
    if (!text) return [];
    try {
      value = JSON.parse(text);
    } catch {
      console.warn('  ! 跳过无法解析为 JSON 的分块');
      return [];
    }
  }

  if (Array.isArray(value)) return value;

  if (value && typeof value === 'object') {
    for (const field of ['Items', 'items', 'results', 'data', 'Movies', 'movies']) {
      if (Array.isArray(value[field])) return value[field];
    }
  }

  return [];
}

function extractTmdbId(providerIds) {
  if (!providerIds || typeof providerIds !== 'object') return null;

  const raw = providerIds.Tmdb ?? providerIds.tmdb ?? providerIds.TMDB;
  if (raw === null || raw === undefined) return null;

  const text = String(raw).trim();
  if (!/^\d+$/.test(text)) return null;

  const id = Number(text);
  if (!Number.isSafeInteger(id) || id === 0) return null;

  return id;
}

function extractYear(item) {
  const raw = item?.ProductionYear;
  if (raw === null || raw === undefined) return Number.NaN;
  const year = Number.parseInt(String(raw).trim(), 10);
  return Number.isFinite(year) && year > 0 ? year : Number.NaN;
}

async function collectMovies(config) {
  const keys = await listChunkKeys(config);
  if (keys.length === 0) {
    throw new Error(`未在 emos_catalog 中找到前缀为 ${CACHE_KEY_PREFIX} 的分块`);
  }

  const movies = new Map();
  let scannedEntries = 0;

  for (let index = 0; index < keys.length; index += 1) {
    const cacheKey = keys[index];
    const raw = await fetchChunkData(config, cacheKey);
    const items = parseChunkData(raw);
    scannedEntries += items.length;

    for (const item of items) {
      if (item?.Type !== 'Movie') continue;

      const tmdbId = extractTmdbId(item.ProviderIds);
      if (tmdbId === null) continue;

      const title = typeof item.Name === 'string' ? item.Name.trim() : '';
      const year = extractYear(item);
      const existing = movies.get(tmdbId);

      if (existing) {
        if (!existing.title && title) existing.title = title;
        if (Number.isNaN(existing.year) && !Number.isNaN(year)) existing.year = year;
        continue;
      }

      movies.set(tmdbId, { tmdb_id: tmdbId, title, year });
    }

    if ((index + 1) % 20 === 0 || index === keys.length - 1) {
      console.log(`  · 已读取 ${index + 1}/${keys.length} 个分块，累计去重电影 ${movies.size} 部`);
    }
  }

  console.log(`  · 共扫描条目 ${scannedEntries} 条`);
  return { movies, chunks: keys.length };
}

// ---------------------------------------------------------------------------
// TMDB
// ---------------------------------------------------------------------------

function tmdbRequest(key, pathname, searchParams = {}) {
  const url = new URL(`${TMDB_BASE}${pathname}`);
  for (const [name, value] of Object.entries(searchParams)) {
    url.searchParams.set(name, String(value));
  }

  const headers = { accept: 'application/json' };
  const looksLikeJwt = key.startsWith('eyJ') && key.length > 100;
  if (looksLikeJwt) {
    headers.authorization = `Bearer ${key}`;
  } else {
    url.searchParams.set('api_key', key);
  }

  return { url: url.toString(), headers };
}

/** 通用 TMDB 分页拉取 */
async function fetchTmdbList(apiKey, pathname, params, maxPages, labelPrefix) {
  const list = [];
  const seen = new Set();
  let totalPages = maxPages;

  for (let page = 1; page <= Math.min(maxPages, totalPages); page += 1) {
    const { url, headers } = tmdbRequest(apiKey, pathname, {
      language: 'zh-CN',
      ...params,
      page,
    });

    const response = await fetchWithRetry(url, { headers }, { label: `${labelPrefix} 第 ${page} 页` });
    const payload = await readJson(response, `${labelPrefix} 第 ${page} 页`);

    const results = Array.isArray(payload?.results) ? payload.results : [];
    for (const item of results) {
      const id = Number(item?.id);
      if (!Number.isInteger(id) || id <= 0 || seen.has(id)) continue;
      seen.add(id);
      list.push({
        id,
        release_date: typeof item.release_date === 'string' ? item.release_date : '',
        title: typeof (item.title ?? item.name) === 'string' ? (item.title ?? item.name) : '',
      });
    }

    if (Number.isInteger(payload?.total_pages) && payload.total_pages > 0) {
      totalPages = payload.total_pages;
    }

    if (results.length === 0) break;
    if (page < Math.min(maxPages, totalPages)) await sleep(60);
  }

  return list;
}

/** 与本地 D1 电影库取交集 */
function intersectWithLocal(tmdbList, localMovies) {
  const matched = [];
  for (const item of tmdbList) {
    const local = localMovies.get(item.id);
    if (!local) continue;
    matched.push({
      tmdb_id: local.tmdb_id,
      title: local.title || item.title,
      year: local.year,
    });
  }
  return matched;
}

// ---------------------------------------------------------------------------
// 片单组装（已预留 tmdbType 参数，后续支持 'tv' 剧集）
// ---------------------------------------------------------------------------

function sortValue(index, total) {
  if (total <= 1) return SORT_MIN;
  const raw = SORT_MIN + (index * (SORT_MAX - SORT_MIN)) / (total - 1);
  return Math.min(SORT_MAX, Math.max(SORT_MIN, Math.round(raw)));
}

function buildPlaylist(name, entries, updatedAt, tmdbType = 'movie') {
  return {
    name,
    cover: PLAYLIST_COVER,
    updated_at: updatedAt,
    videos: entries.map((entry, index) => ({
      tmdb_id: entry.tmdb_id,
      tmdb_type: tmdbType,
      title: entry.title,
      sort: sortValue(index, entries.length),
    })),
  };
}

async function writePlaylist(fileName, playlist) {
  const filePath = path.join(OUTPUT_DIR, fileName);
  await writeFile(filePath, `${JSON.stringify(playlist, null, 2)}\n`, 'utf8');
  console.log(`  ✓ ${fileName}（${playlist.videos.length} 条）→ ${filePath}`);
  return filePath;
}

// ---------------------------------------------------------------------------
// 主流程
// ---------------------------------------------------------------------------

function readConfig() {
  const config = {
    accountId: process.env.CF_ACCOUNT_ID?.trim(),
    databaseId: process.env.CF_D1_DATABASE_ID?.trim(),
    apiToken: process.env.CF_API_TOKEN?.trim(),
    tmdbApiKey: process.env.TMDB_API_KEY?.trim(),
  };

  const missing = [
    ['CF_ACCOUNT_ID', config.accountId],
    ['CF_D1_DATABASE_ID', config.databaseId],
    ['CF_API_TOKEN', config.apiToken],
    ['TMDB_API_KEY', config.tmdbApiKey],
  ]
    .filter(([, value]) => !value)
    .map(([name]) => name);

  if (missing.length > 0) {
    throw new Error(`缺少环境变量：${missing.join('、')}`);
  }

  return config;
}

async function main() {
  const startedAt = Date.now();
  const config = readConfig();

  console.log('== 1/4 读取 D1 电影库 ==');
  const { movies, chunks } = await collectMovies(config);

  console.log('== 2/4 生成「近几年新片」（混入华语新片） ==');
  const today = new Intl.DateTimeFormat('sv-SE', {
    timeZone: 'Asia/Shanghai', year: 'numeric', month: '2-digit', day: '2-digit',
  }).format(new Date());
  const earliest = `${RECENT_MIN_YEAR}-01-01`;
  const recentParams = {
    'primary_release_date.gte': earliest,
    'primary_release_date.lte': today,
    sort_by: 'popularity.desc',
  };
  const zhRecentRaw = await fetchTmdbList(
    config.tmdbApiKey, '/discover/movie',
    { ...recentParams, with_original_language: 'zh|cn' },
    RECENT_ZH_PAGES, 'TMDB 华语新片',
  );
  const globalRecentRaw = await fetchTmdbList(
    config.tmdbApiKey, '/discover/movie',
    recentParams, RECENT_GLOBAL_PAGES, 'TMDB 全球新片',
  );
  // 二次校验实际上映日期，不再仅凭本地 ProductionYear 判断。
  const isReleasedRecent = (movie) =>
    /^\d{4}-\d{2}-\d{2}$/.test(movie.release_date) &&
    movie.release_date >= earliest && movie.release_date <= today;
  const zhRecentMatched = intersectWithLocal(zhRecentRaw.filter(isReleasedRecent), movies);
  const allRecent = intersectWithLocal(globalRecentRaw.filter(isReleasedRecent), movies);
  // 每 1 部华语新片 + 2 部全局新片交替混排，自动去重。
  const recent = interleaveUnique(zhRecentMatched, allRecent, 1, 2, RECENT_LIMIT);
  console.log(`  · 命中华语新片 ${zhRecentMatched.length} 部，全球新片 ${allRecent.length} 部，混排后输出 ${recent.length} 部`);

  console.log('== 3/4 生成「高分电影」（混入华语高分） ==');
  const globalTopRaw = await fetchTmdbList(
    config.tmdbApiKey,
    '/movie/top_rated',
    {},
    TOP_GLOBAL_PAGES,
    'TMDB 全球高分',
  );
  const zhTopRaw = await fetchTmdbList(
    config.tmdbApiKey,
    '/discover/movie',
    {
      with_original_language: 'zh|cn',
      sort_by: 'vote_average.desc',
      'vote_count.gte': 50,
    },
    TOP_ZH_PAGES,
    'TMDB 华语高分',
  );

  const globalTopMatched = intersectWithLocal(globalTopRaw, movies);
  const zhTopMatched = intersectWithLocal(zhTopRaw, movies);

  // 每 2 部全球高分 + 1 部华语高分交替混排
  const top = interleaveUnique(globalTopMatched, zhTopMatched, 2, 1, TOP_LIMIT);
  console.log(`  · 命中全球高分 ${globalTopMatched.length} 部，华语高分 ${zhTopMatched.length} 部，混排后输出 ${top.length} 部`);

  console.log('== 4/4 写入产物 ==');
  const updatedAtParts = Object.fromEntries(
    new Intl.DateTimeFormat('en-CA', {
      timeZone: 'Asia/Shanghai',
      year: 'numeric',
      month: '2-digit',
      day: '2-digit',
      hour: '2-digit',
      minute: '2-digit',
      second: '2-digit',
      hourCycle: 'h23',
    }).formatToParts(new Date()).map((part) => [part.type, part.value]),
  );
  const updatedAt =
    `${updatedAtParts.year}-${updatedAtParts.month}-${updatedAtParts.day} ` +
    `${updatedAtParts.hour}:${updatedAtParts.minute}:${updatedAtParts.second}`;
  await mkdir(OUTPUT_DIR, { recursive: true });
  await writePlaylist('recent.json', buildPlaylist(RECENT_NAME, recent, updatedAt, 'movie'));
  await writePlaylist('top.json', buildPlaylist(TOP_NAME, top, updatedAt, 'movie'));

  // 分批诊断片单：用同一批正式候选影片逐步增加数量，定位触发 EMOS 500 的记录或数量阈值。
  const diagnosticSizes = [1, 2, 10, 50, 100, 200];
  for (const size of diagnosticSizes) {
    const entries = recent.slice(0, size);
    if (entries.length === 0) continue;
    await writePlaylist(
      `diagnostic-${size}.json`,
      buildPlaylist(`动态诊断（前${entries.length}条）`, entries, updatedAt, 'movie'),
    );
  }

  console.log('');
  console.log('== 汇总 ==');
  console.log(`  分块数：${chunks}`);
  console.log(`  去重后总电影数：${movies.size}`);
  console.log(`  「${RECENT_NAME}」：${recent.length} 条`);
  console.log(`  「${TOP_NAME}」：${top.length} 条`);
  console.log(`  耗时：${((Date.now() - startedAt) / 1000).toFixed(1)}s`);
}

main().catch((error) => {
  console.error('');
  console.error(`生成失败：${error?.message ?? error}`);
  if (error?.cause?.message && error.cause.message !== error.message) {
    console.error(`原因：${error.cause.message}`);
  }
  process.exitCode = 1;
});
