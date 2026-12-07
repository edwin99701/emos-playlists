#!/usr/bin/env node
/**
 * emos 动态片单自动生成
 *
 * 数据来源：
 *   1. Cloudflare D1（emos_catalog 表，缓存键前缀 emos_cat_v1）—— 本地电影库
 *   2. TMDB /3/movie/top_rated —— 高分电影排名
 *
 * 产物（emos 动态片单 JSON）：
 *   dist/recent.json —— 近几年新片（year >= 2023，年份倒序，最多 1500 部）
 *   dist/top.json    —— 高分电影（TMDB 前 50 页 ∩ 本地库，保持原排名）
 *
 * 依赖：Node.js 20+（原生 fetch），无需安装任何 npm 包。
 */

import { mkdir, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { setTimeout as sleep } from 'node:timers/promises';

// ---------------------------------------------------------------------------
// 常量
// ---------------------------------------------------------------------------

const PROJECT_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const OUTPUT_DIR = process.env.OUTPUT_DIR
  ? path.resolve(process.env.OUTPUT_DIR)
  : path.join(PROJECT_ROOT, 'dist');

const CACHE_KEY_PREFIX = 'emos_cat_v1';

const RECENT_NAME = '近几年新片';
const RECENT_MIN_YEAR = 2023;
const RECENT_LIMIT = 1500;

const TOP_NAME = '高分电影';
const TOP_PAGES = 50;

const SORT_MIN = 1;
const SORT_MAX = 100;

const TMDB_BASE = 'https://api.themoviedb.org/3';
const REQUEST_TIMEOUT_MS = 30_000;
const MAX_ATTEMPTS = 4;

/** 需要重试的 HTTP 状态码 */
const RETRYABLE_STATUS = new Set([408, 425, 429, 500, 502, 503, 504]);

// ---------------------------------------------------------------------------
// 通用工具
// ---------------------------------------------------------------------------

/** 指数退避（毫秒） */
function backoffMs(attempt) {
  return Math.min(1_000 * 2 ** (attempt - 1), 15_000) + Math.floor(Math.random() * 250);
}

/**
 * 带超时与重试的 fetch。网络错误、429 与 5xx 会按退避重试。
 * @returns {Promise<Response>}
 */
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

/** 读取 JSON 响应体，失败时抛出带状态码与响应片段的错误 */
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

// ---------------------------------------------------------------------------
// Cloudflare D1
// ---------------------------------------------------------------------------

/** 执行一条 D1 SQL，返回结果行数组 */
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

/** 列出所有片单缓存分块的 key */
async function listChunkKeys(config) {
  const rows = await d1Query(
    config,
    `SELECT cache_key FROM emos_catalog WHERE cache_key LIKE '${CACHE_KEY_PREFIX}%' ORDER BY cache_key`,
  );

  return rows
    .map((row) => (typeof row === 'string' ? row : row?.cache_key))
    .filter((key) => typeof key === 'string' && key.length > 0);
}

/** 读取单个分块的原始 data 字段 */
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

/**
 * 把 data 字段解析成数组。
 * 兼容三种情况：JSON 数组、JSON 字符串、包了一层 Items/results 的对象。
 */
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

/** 从 ProviderIds 中提取合法的 TMDB ID（纯数字且非 0），否则返回 null */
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

/** 解析年份，失败返回 NaN */
function extractYear(item) {
  const raw = item?.ProductionYear;
  if (raw === null || raw === undefined) return Number.NaN;
  const year = Number.parseInt(String(raw).trim(), 10);
  return Number.isFinite(year) && year > 0 ? year : Number.NaN;
}

/**
 * 遍历所有分块，筛出电影并按 TMDB ID 去重。
 * @returns {Promise<{ movies: Map<number, {tmdb_id:number,title:string,year:number}>, chunks:number }>}
 */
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
        // 去重时保留先出现的记录，只用来补齐空字段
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

/** TMDB 鉴权：v3 API Key 用 query 参数，v4 Read Access Token 用 Bearer 头 */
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

/** 拉取 TMDB 高分电影前 50 页，返回按排名排序的 TMDB ID 数组 */
async function fetchTopRatedRanking(apiKey) {
  const ranking = [];
  const seen = new Set();
  let totalPages = TOP_PAGES;

  for (let page = 1; page <= Math.min(TOP_PAGES, totalPages); page += 1) {
    const { url, headers } = tmdbRequest(apiKey, '/movie/top_rated', {
      language: 'zh-CN',
      page,
    });

    const response = await fetchWithRetry(url, { headers }, { label: `TMDB top_rated 第 ${page} 页` });
    const payload = await readJson(response, `TMDB top_rated 第 ${page} 页`);

    const results = Array.isArray(payload?.results) ? payload.results : [];
    for (const movie of results) {
      const id = Number(movie?.id);
      if (!Number.isInteger(id) || id <= 0) continue;
      if (seen.has(id)) continue;
      seen.add(id);
      ranking.push({ id, title: typeof movie.title === 'string' ? movie.title : '' });
    }

    if (Number.isInteger(payload?.total_pages) && payload.total_pages > 0) {
      totalPages = payload.total_pages;
    }

    if (results.length === 0) break;
    if (page < Math.min(TOP_PAGES, totalPages)) await sleep(60);
  }

  return ranking;
}

// ---------------------------------------------------------------------------
// 片单组装
// ---------------------------------------------------------------------------

/**
 * 把位置线性映射到 1-100（越小越靠前）。
 * 第 0 个为 1，最后一个为 100。
 */
function sortValue(index, total) {
  if (total <= 1) return SORT_MIN;
  const raw = SORT_MIN + (index * (SORT_MAX - SORT_MIN)) / (total - 1);
  return Math.min(SORT_MAX, Math.max(SORT_MIN, Math.round(raw)));
}

/** 生成符合 emos 动态片单格式的对象 */
function buildPlaylist(name, entries, updatedAt) {
  return {
    name,
    cover: 'https://github.com/edwin99701.png',
    updated_at: updatedAt,
    videos: entries.map((entry, index) => ({
      tmdb_id: entry.tmdb_id,
      tmdb_type: 'movie',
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
  const allMovies = [...movies.values()];

  console.log('== 2/4 生成「近几年新片」 ==');
  const recent = allMovies
    .filter((movie) => Number.isFinite(movie.year) && movie.year >= RECENT_MIN_YEAR)
    .sort((a, b) => b.year - a.year || a.tmdb_id - b.tmdb_id)
    .slice(0, RECENT_LIMIT);

  console.log('== 3/4 生成「高分电影」 ==');
  const ranking = await fetchTopRatedRanking(config.tmdbApiKey);
  const top = [];
  for (const ranked of ranking) {
    const movie = movies.get(ranked.id);
    if (!movie) continue;
    top.push({
      tmdb_id: movie.tmdb_id,
      title: movie.title || ranked.title,
    });
  }
  console.log(`  · TMDB 榜单收录 ${ranking.length} 部，与本地库交集 ${top.length} 部`);

  if (top.length === 0) {
    console.warn('  ! 交集为空，请检查 TMDB 与本地库的 ID 口径是否一致');
  }

  console.log('== 4/4 写入产物 ==');
  const updatedAt = new Date().toISOString();
  await mkdir(OUTPUT_DIR, { recursive: true });
  await writePlaylist('recent.json', buildPlaylist(RECENT_NAME, recent, updatedAt));
  await writePlaylist('top.json', buildPlaylist(TOP_NAME, top, updatedAt));

  console.log('');
  console.log('== 汇总 ==');
  console.log(`  分块数：${chunks}`);
  console.log(`  去重后总电影数：${movies.size}`);
  console.log(`  「${RECENT_NAME}」：${recent.length} 条`);
  console.log(`  「${TOP_NAME}」：${top.length} 条`);
  console.log(`  耗时：${((Date.now() - startedAt) / 1000).toFixed(1)}s`);
  console.log(`  输出目录：${OUTPUT_DIR}`);
}

main().catch((error) => {
  console.error('');
  console.error(`生成失败：${error?.message ?? error}`);
  if (error?.cause?.message && error.cause.message !== error.message) {
    console.error(`原因：${error.cause.message}`);
  }
  process.exitCode = 1;
});
