#!/usr/bin/env node
/**
 * emos 动态片单自动生成
 *
 * 数据来源：
 *   1. Cloudflare D1（emos_catalog 表，缓存键前缀 emos_cat_v1）—— 本地媒体库
 *   2. TMDB —— 全局高分榜 + 华语高分/热门新片
 *
 * 产物（emos 动态片单 JSON）：
 *   dist/recent.json —— 单一混合片单（近几年已上映新片 + 全球/华语高分电影）
 */

import { copyFile, mkdir, writeFile } from 'node:fs/promises';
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
const COVER_BASE_URL = 'https://edwin99701.github.io/emos-playlists/covers';

const MIXED_NAME = '电影精选';
const RECENT_MIN_YEAR = 2022;
const MOVIE_CATEGORY_LIMIT = 4000;
const FOREIGN_MOVIE_LIMIT = 11657;
const RECENT_GLOBAL_PAGES = 150;
const RECENT_ZH_PAGES = 60;
const TOP_GLOBAL_PAGES = 250;
const TOP_ZH_PAGES = 100;

const TV_POPULAR_PAGES = 120;
const TV_TOP_PAGES = 100;
const TV_LIMIT = 2000;

// 已核对的豆瓣候选，使用 TMDB ID 供后续自动更新时重新校验。
const CURATED_CHINESE_MOVIE_IDS = [
  418383, 358908, 457837, 535167, 612845, 543762, 618243, 584242,
  734778, 638032, 639557, 852355, 47423,
];
const CURATED_CHINESE_TV_IDS = [
  71272, 75517, 93362, 78984, 81992, 84401, 81558, 110834,
  115238, 241413, 271640, 220541, 54614, 108175, 98704, 118205,
  92430, 52461, 96191, 100187, 257738, 201065, 53648, 79430,
  76052, 90434, 121846, 92441, 93356, 128602, 135516, 89525,
  135466, 127622, 78989, 134627, 300278, 86393, 33342, 258980,
  111018, 108380, 81342, 92495, 92494, 198093, 88124, 105852,
];

const TV_CATEGORIES = [
  {
    slug: 'chinese-tv',
    name: '国产剧集',
    countries: ['CN', 'HK', 'TW'],
    popularVoteCount: 5,
    topVoteCount: 15,
  },
  {
    slug: 'western-tv',
    name: '欧美剧集',
    expandedLimit: 3021,
    countries: [
      'US', 'GB', 'CA', 'AU', 'NZ', 'IE', 'FR', 'DE', 'ES', 'IT',
      'NL', 'BE', 'CH', 'AT', 'SE', 'NO', 'DK', 'FI', 'PT', 'PL',
      'CZ', 'GR', 'IS', 'LU', 'RO', 'HU', 'BG', 'HR', 'SI', 'SK',
      'EE', 'LV', 'LT',
    ],
    popularVoteCount: 30,
    topVoteCount: 100,
  },
  {
    slug: 'japanese-korean-tv',
    name: '日韩剧集',
    expandedLimit: 3707,
    countries: ['JP', 'KR'],
    popularVoteCount: 10,
    topVoteCount: 30,
  },
];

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
      // TMDB 原始结果使用 id；与本地库匹配后的条目使用 tmdb_id。
      // 统一取值，避免原始候选合并时所有条目都被当成 undefined 而去重掉。
      const itemId = item.tmdb_id ?? item.id;
      if (itemId === null || itemId === undefined || seen.has(itemId)) continue;
      seen.add(itemId);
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

async function collectCatalog(config) {
  const keys = await listChunkKeys(config);
  if (keys.length === 0) {
    throw new Error(`未在 emos_catalog 中找到前缀为 ${CACHE_KEY_PREFIX} 的分块`);
  }

  const movies = new Map();
  const series = new Map();
  let scannedEntries = 0;
  let movieEntries = 0;
  let seriesEntries = 0;

  for (let index = 0; index < keys.length; index += 1) {
    const cacheKey = keys[index];
    const raw = await fetchChunkData(config, cacheKey);
    const items = parseChunkData(raw);
    scannedEntries += items.length;

    for (const item of items) {
      let target;
      if (item?.Type === 'Movie') {
        target = movies;
        movieEntries += 1;
      } else if (item?.Type === 'Series') {
        target = series;
        seriesEntries += 1;
      } else {
        continue;
      }

      const tmdbId = extractTmdbId(item.ProviderIds);
      if (tmdbId === null) continue;

      const title = typeof item.Name === 'string' ? item.Name.trim() : '';
      const year = extractYear(item);
      const existing = target.get(tmdbId);

      if (existing) {
        if (!existing.title && title) existing.title = title;
        if (Number.isNaN(existing.year) && !Number.isNaN(year)) existing.year = year;
        continue;
      }

      target.set(tmdbId, { tmdb_id: tmdbId, title, year });
    }

    if ((index + 1) % 20 === 0 || index === keys.length - 1) {
      console.log(
        `  · 已读取 ${index + 1}/${keys.length} 个分块，电影 ${movies.size} 部，剧集 ${series.size} 部`,
      );
    }
  }

  console.log(`  · 共扫描条目 ${scannedEntries} 条；Movie 条目 ${movieEntries}，Series 条目 ${seriesEntries}`);
  console.log(`  · 去重后本地库：电影 ${movies.size} 部，剧集 ${series.size} 部`);
  return { movies, series, chunks: keys.length };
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
async function fetchTmdbList(apiKey, pathname, params, maxPages, labelPrefix, mediaType = 'movie') {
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
        hasPoster: typeof item.poster_path === 'string' && item.poster_path.trim().length > 0,
        // TV 使用 first_air_date；统一映射到 release_date，供通用日期筛选与排序复用。
        release_date: typeof (mediaType === 'tv' ? item.first_air_date : item.release_date) === 'string'
          ? (mediaType === 'tv' ? item.first_air_date : item.release_date)
          : '',
        title: typeof (item.title ?? item.name) === 'string' ? (item.title ?? item.name) : '',
        original_title: typeof (item.original_title ?? item.original_name) === 'string'
          ? (item.original_title ?? item.original_name)
          : '',
        original_language: typeof item.original_language === 'string' ? item.original_language : '',
        origin_country: Array.isArray(item.origin_country) ? item.origin_country : [],
        vote_average: Number.isFinite(Number(item.vote_average)) ? Number(item.vote_average) : 0,
        vote_count: Number.isFinite(Number(item.vote_count)) ? Number(item.vote_count) : 0,
        popularity: Number.isFinite(Number(item.popularity)) ? Number(item.popularity) : 0,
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

function isChineseLanguage(language) {
  return ['zh', 'cn', 'yue'].includes(String(language || '').toLowerCase());
}

function hasAnyOriginCountry(item, countries) {
  const originCountries = Array.isArray(item.origin_country) ? item.origin_country : [];
  return originCountries.some((country) => countries.includes(country));
}

function isChineseReadableTitle(value) {
  return typeof value === 'string' &&
    /\p{Script=Han}/u.test(value) &&
    !/[\u3040-\u30ff\uac00-\ud7af]/u.test(value);
}

function isEnglishReadableTitle(value) {
  return typeof value === 'string' &&
    /\p{Script=Latin}/u.test(value) &&
    !/[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Hangul}\p{Script=Arabic}\p{Script=Cyrillic}]/u.test(value);
}

/** 中文译名优先；没有中文译名时回退到英文片名，过滤难以辨认的原文文本。 */
function resolveDisplayTitle(item, local) {
  const tmdbTitle = String(item.title || '').trim();
  const originalTitle = String(item.original_title || '').trim();
  const localTitle = String(local.title || '').trim();

  const chineseCandidates = [];
  if (isChineseLanguage(item.original_language)) {
    chineseCandidates.push(tmdbTitle, originalTitle, localTitle);
  } else {
    if (tmdbTitle && tmdbTitle !== originalTitle) chineseCandidates.push(tmdbTitle);
    if (localTitle && localTitle !== originalTitle) chineseCandidates.push(localTitle);
  }

  const chineseTitle = chineseCandidates.find(isChineseReadableTitle);
  if (chineseTitle) return chineseTitle;

  const englishCandidates = [];
  if (String(item.original_language || '').toLowerCase() === 'en') {
    englishCandidates.push(originalTitle, tmdbTitle);
  }
  englishCandidates.push(localTitle);
  return englishCandidates.find(isEnglishReadableTitle) || '';
}

/** 与本地 D1 电影库取交集，并携带上映、评分、热度字段供后续排序。 */
function intersectWithLocal(tmdbList, localMovies) {
  const matched = [];
  for (const item of tmdbList) {
    const local = localMovies.get(item.id);
    if (!local) continue;

    const title = resolveDisplayTitle(item, local);
    if (!title) continue;

    matched.push({
      tmdb_id: local.tmdb_id,
      hasPoster: item.hasPoster,
      title,
      year: local.year,
      release_date: item.release_date,
      original_language: item.original_language,
      vote_average: item.vote_average,
      vote_count: item.vote_count,
      popularity: item.popularity,
    });
  }
  return matched;
}

async function appendCuratedTitles(config, {
  ids, mediaType, library, entries, limit, isEligible,
}) {
  const seen = new Set(entries.map((entry) => entry.tmdb_id));
  const candidates = ids.filter((id) => library.has(id) && !seen.has(id));
  const added = [];
  const isMovie = mediaType === 'movie';

  for (let offset = 0; offset < candidates.length && entries.length + added.length < limit; offset += 5) {
    const batch = await Promise.all(candidates.slice(offset, offset + 5).map(async (id) => {
      const { url, headers } = tmdbRequest(config.tmdbApiKey, `/${mediaType}/${id}`, { language: 'zh-CN' });
      const response = await fetchWithRetry(url, { headers }, { label: `精选条目 TMDB ${mediaType} ${id}` });
      if (response.status === 404) return null;
      const detail = await readJson(response, '精选条目 TMDB 详情');
      const item = {
        ...detail,
        release_date: (isMovie ? detail.release_date : detail.first_air_date) ?? '',
        title: isMovie ? detail.title : detail.name,
        original_title: isMovie ? detail.original_title : detail.original_name,
      };

      if (item.id !== id || !isEligible(item) || typeof item.poster_path !== 'string' || !item.poster_path.trim()) {
        return null;
      }
      const [entry] = intersectWithLocal([item], library);
      return entry ?? null;
    }));
    added.push(...batch.filter(Boolean));
  }

  const included = added.slice(0, limit - entries.length);
  console.log(`  · 补充精选 ${mediaType}：新增 ${included.length} 条，候选 ${ids.length} 条`);
  return [...entries, ...included];
}

function sortRecentEntries(entries) {
  // 近期电影优先按热度，避免小众新片仅凭上映日期挤到前面。
  return [...entries].sort((a, b) =>
    b.popularity - a.popularity ||
    b.vote_count - a.vote_count ||
    b.release_date.localeCompare(a.release_date)
  );
}

function sortQualityEntries(entries) {
  return [...entries].sort((a, b) =>
    b.vote_average - a.vote_average ||
    b.vote_count - a.vote_count ||
    b.popularity - a.popularity
  );
}

function filterTheatricalReleased(list, minDate, maxDate) {
  return list.filter((movie) =>
    /^\d{4}-\d{2}-\d{2}$/.test(movie.release_date) &&
    movie.release_date >= minDate &&
    movie.release_date <= maxDate
  );
}
// ---------------------------------------------------------------------------
// 片单组装（已预留 tmdbType 参数，后续支持 'tv' 剧集）
// ---------------------------------------------------------------------------

function sortValue(index, total, min = SORT_MIN, max = SORT_MAX) {
  if (total <= 1) return min;
  const raw = min + (index * (max - min)) / (total - 1);
  return Math.min(max, Math.max(min, Math.round(raw)));
}

function buildPlaylist(name, entries, updatedAt, tmdbType, coverUrl) {
  return {
    name,
    cover: coverUrl,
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

  console.log('== 1/5 读取 D1 电影与剧集库 ==');
  const { movies, series, chunks } = await collectCatalog(config);

  const today = new Intl.DateTimeFormat('sv-SE', {
    timeZone: 'Asia/Shanghai', year: 'numeric', month: '2-digit', day: '2-digit',
  }).format(new Date());

  // ------------------------------ 电影 ------------------------------
  console.log('== 2/5 生成华语电影与外语电影 ==');
  const earliest = `${RECENT_MIN_YEAR}-01-01`;
  const theatricalParams = { with_release_type: '2|3' };
  const recentParams = {
    ...theatricalParams,
    'primary_release_date.gte': earliest,
    'primary_release_date.lte': today,
    sort_by: 'popularity.desc',
  };

  // 分年抓取，避免最新热门榜独占候选池；单独查询普通话、粤语。
  const zhRecentRaw = [];
  const globalRecentRaw = [];
  for (let year = Number(today.slice(0, 4)); year >= RECENT_MIN_YEAR; year--) {
    const params = {
      ...recentParams,
      'primary_release_date.gte': year + '-01-01',
      'primary_release_date.lte': year === Number(today.slice(0, 4)) ? today : year + '-12-31',
    };
    const [zh, yue, global] = await Promise.all([
      fetchTmdbList(config.tmdbApiKey, '/discover/movie', {...params, with_original_language: 'zh', 'vote_count.gte': 3}, 55, '华语新片 ' + year),
      fetchTmdbList(config.tmdbApiKey, '/discover/movie', {...params, with_original_language: 'cn', 'vote_count.gte': 3}, 20, '粤语新片 ' + year),
      fetchTmdbList(config.tmdbApiKey, '/discover/movie', {...params, 'vote_count.gte': 10}, 100, '全球新片 ' + year),
    ]);
    zhRecentRaw.push(...zh, ...yue);
    globalRecentRaw.push(...global);
  }

  const isReleasedRecent = (movie) =>
    /^\d{4}-\d{2}-\d{2}$/.test(movie.release_date) &&
    movie.release_date >= earliest && movie.release_date <= today;

  const isChineseMovie = (movie) =>
    isChineseLanguage(movie.original_language) ||
    hasAnyOriginCountry(movie, ['CN', 'HK', 'TW']);
  const zhRecentLanguageCandidates = zhRecentRaw
    .filter(isReleasedRecent).filter(isChineseMovie);
  const zhRecentGlobalCandidates = globalRecentRaw
    .filter(isReleasedRecent).filter(isChineseMovie);
  const zhRecentCandidates = interleaveUnique(
    zhRecentLanguageCandidates,
    zhRecentGlobalCandidates,
    1, 1, Number.MAX_SAFE_INTEGER,
  );
  console.log(
    `  · 华语电影 TMDB 近期候选：语言筛选 ${zhRecentLanguageCandidates.length}，全球榜命中 ${zhRecentGlobalCandidates.length}，合并去重 ${zhRecentCandidates.length}`,
  );
  // This title has a TMDB poster but shows a blank card in the player's catalog.
  const excludedForeignMovieIds = new Set([1741419]); // WWE Survivor Series: WarGames 2026
  const hasUsableForeignMoviePoster = (movie) =>
    !isChineseMovie(movie) && movie.hasPoster && !excludedForeignMovieIds.has(movie.id);
  const foreignRecentCandidates = globalRecentRaw.filter(isReleasedRecent)
    .filter(hasUsableForeignMoviePoster);

  const [globalTopRaw, mandarinTop, cantoneseTop] = await Promise.all([
    fetchTmdbList(config.tmdbApiKey, '/movie/top_rated', {}, TOP_GLOBAL_PAGES, 'TMDB 全球高分电影'),
    ...['zh','cn'].map(language => fetchTmdbList(config.tmdbApiKey, '/discover/movie', {
      with_original_language: language,
      'primary_release_date.lte': today,
      'vote_average.gte': 7,
      'vote_count.gte': 20,
      sort_by: 'popularity.desc',
    }, TOP_ZH_PAGES, 'TMDB 华语口碑电影 ' + language)),
  ]);
  const zhTopRaw = [...mandarinTop, ...cantoneseTop];

  const isReleasedAnytime = (movie) =>
    /^\d{4}-\d{2}-\d{2}$/.test(movie.release_date) &&
    movie.release_date >= '1900-01-01' &&
    movie.release_date <= today;

  const zhTopLanguageCandidates = zhTopRaw
    .filter(isReleasedAnytime).filter(isChineseMovie);
  const zhTopGlobalCandidates = globalTopRaw
    .filter(isReleasedAnytime).filter(isChineseMovie);
  const zhTopCandidates = interleaveUnique(
    zhTopLanguageCandidates,
    zhTopGlobalCandidates,
    1, 1, Number.MAX_SAFE_INTEGER,
  );
  console.log(
    `  · 华语电影 TMDB 高分候选：语言筛选 ${zhTopLanguageCandidates.length}，全球榜命中 ${zhTopGlobalCandidates.length}，合并去重 ${zhTopCandidates.length}`,
  );
  const foreignTopCandidates = globalTopRaw.filter(isReleasedAnytime)
    .filter(hasUsableForeignMoviePoster);

  const chineseRecent = sortRecentEntries(intersectWithLocal(zhRecentCandidates, movies));
  const foreignRecent = sortRecentEntries(intersectWithLocal(foreignRecentCandidates, movies));
  const chineseTop = sortQualityEntries(intersectWithLocal(zhTopCandidates, movies));
  const foreignTop = sortQualityEntries(intersectWithLocal(foreignTopCandidates, movies));

  const chineseMovies = await appendCuratedTitles(config, {
    ids: CURATED_CHINESE_MOVIE_IDS,
    mediaType: 'movie',
    library: movies,
    entries: interleaveUnique(chineseRecent, chineseTop, 1, 1, MOVIE_CATEGORY_LIMIT),
    limit: MOVIE_CATEGORY_LIMIT,
    isEligible: (movie) => isReleasedAnytime(movie) && isChineseMovie(movie),
  });
  const foreignMovies = interleaveUnique(
    foreignRecent, foreignTop, 1, 1, FOREIGN_MOVIE_LIMIT,
  );

  console.log(
    `  · 华语电影：近期热门 ${chineseRecent.length} + 高分 ${chineseTop.length}，去重后 ${chineseMovies.length} 部`,
  );
  console.log(
    `  · 外语电影：近期热门 ${foreignRecent.length} + 高分 ${foreignTop.length}，去重后 ${foreignMovies.length} 部`,
  );

  // ------------------------------ 剧集 ------------------------------
  console.log('== 3/5 生成国产、欧美、日韩剧集 ==');
  const isReleasedTv = (show) =>
    /^\d{4}-\d{2}-\d{2}$/.test(show.release_date) &&
    show.release_date >= '1900-01-01' &&
    show.release_date <= today;

  const tvPlaylists = [];
  for (const category of TV_CATEGORIES) {
    console.log(`  · 正在筛选 ${category.name}（${category.countries.join('/')}）`);
    const countryFilter = category.countries.join('|');
    const countryGroups = category.slug === 'japanese-korean-tv' ? category.countries : [countryFilter];

    const popularRaw = [];
    const topRaw = [];
    for (const country of countryGroups) {
      const base = { with_origin_country: country, 'first_air_date.lte': today, without_genres: '10763,10764,10767' };
      const [popular, top] = await Promise.all([
        fetchTmdbList(config.tmdbApiKey, '/discover/tv', {
          ...base, 'vote_count.gte': category.popularVoteCount, sort_by: 'popularity.desc',
        }, TV_POPULAR_PAGES, category.name + ' 热门 ' + country, 'tv'),
        fetchTmdbList(config.tmdbApiKey, '/discover/tv', {
          ...base, 'vote_average.gte': 7, 'vote_count.gte': category.topVoteCount, sort_by: 'vote_average.desc',
        }, TV_TOP_PAGES, category.name + ' 高分 ' + country, 'tv'),
      ]);
      popularRaw.push(...popular);
      topRaw.push(...top);
    }

    const popularCandidates = popularRaw.filter(isReleasedTv)
      .filter((show) => hasAnyOriginCountry(show, category.countries));
    const topCandidates = topRaw.filter(isReleasedTv)
      .filter((show) => hasAnyOriginCountry(show, category.countries));

    const popularMatched = sortRecentEntries(intersectWithLocal(popularCandidates, series));
    const topMatched = sortQualityEntries(intersectWithLocal(topCandidates, series));
    const candidateLimit = category.expandedLimit ? Number.MAX_SAFE_INTEGER : TV_LIMIT;
    let entries = interleaveUnique(popularMatched, topMatched, 1, 1, candidateLimit);
    if (category.expandedLimit) {
      // Keep the original selections and require a TMDB poster for additional entries.
      const additions = entries.slice(TV_LIMIT)
        .filter((show) => show.hasPoster)
        .slice(0, category.expandedLimit - TV_LIMIT);
      entries = [...entries.slice(0, TV_LIMIT), ...additions];
    }
    if (category.slug === 'chinese-tv') {
      entries = await appendCuratedTitles(config, {
        ids: CURATED_CHINESE_TV_IDS,
        mediaType: 'tv',
        library: series,
        entries,
        limit: TV_LIMIT,
        isEligible: (show) => isReleasedTv(show) && hasAnyOriginCountry(show, category.countries),
      });
    }

    console.log(
      `  · ${category.name}：TMDB 热门 ${popularRaw.length} / 高分 ${topRaw.length}；日期及地区筛选后 ${popularCandidates.length} / ${topCandidates.length}；本地库匹配 ${popularMatched.length} / ${topMatched.length}；最终 ${entries.length} 部`,
    );

    tvPlaylists.push({ ...category, entries });
  }

  // ------------------------------ 写入 ------------------------------
  console.log('== 4/5 复制固定封面并生成 JSON ==');
  await mkdir(OUTPUT_DIR, { recursive: true });

  const outputs = [
    {
      file: 'recent.json',
      slug: 'chinese-movies',
      name: '华语电影',
      mediaType: 'movie',
      entries: chineseMovies,
    },
    {
      file: 'foreign-movies.json',
      slug: 'foreign-movies',
      name: '外语电影',
      mediaType: 'movie',
      entries: foreignMovies,
    },
    ...tvPlaylists.map((category) => ({
      file: category.slug + '.json',
      slug: category.slug,
      name: category.name,
      mediaType: 'tv',
      entries: category.entries,
    })),
  ];

  // 不允许空片单覆盖线上正常数据。
  for (const output of outputs) {
    if (!output.entries.length) throw new Error('拒绝发布空片单：' + output.name);
    if (output.entries.some(entry => !entry.release_date || entry.release_date > today)) {
      throw new Error('发现未来或未知日期作品：' + output.name);
    }
  }
  const updatedAt = new Intl.DateTimeFormat('sv-SE', {
    timeZone: 'Asia/Shanghai', year: 'numeric', month: '2-digit', day: '2-digit',
    hour: '2-digit', minute: '2-digit', second: '2-digit', hourCycle: 'h23',
  }).format(new Date());

  // Publish the fixed WebP covers and keep the older JPG addresses available.
  const coverOutputDir = path.join(OUTPUT_DIR, 'covers');
  await mkdir(coverOutputDir, { recursive: true });
  for (const output of outputs) {
    for (const extension of ['webp', 'jpg']) {
      const coverFileName = `${output.slug}.${extension}`;
      await copyFile(
        path.join(PROJECT_ROOT, 'covers', coverFileName),
        path.join(coverOutputDir, coverFileName),
      );
    }
    const coverUrl = `${COVER_BASE_URL}/${output.slug}.webp`;
    await writePlaylist(
      output.file,
      buildPlaylist(output.name, output.entries, updatedAt, output.mediaType, coverUrl),
    );
  }

  console.log('== 5/5 汇总 ==');
  console.log(`  D1 分块数：${chunks}`);
  console.log(`  本地库：电影 ${movies.size} 部，剧集 ${series.size} 部`);
  for (const output of outputs) {
    console.log(`  「${output.name}」：${output.entries.length} 条`);
  }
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
