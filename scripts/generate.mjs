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
const PLAYLIST_COVER = 'https://edwin99701.github.io/emos-playlists/cover.jpg';

const MIXED_NAME = '电影精选';
const NEW_MIN_DATE = '2022-01-01';
const QUALITY_MIN_DATE = '2018-01-01';
const QUALITY_MAX_DATE = '2021-12-31';
const CLASSIC_MAX_DATE = '2017-12-31';

const MIXED_LIMIT = 4000;
const NEW_GLOBAL_PAGES = 150;
const NEW_ZH_PAGES = 60;
const QUALITY_GLOBAL_PAGES = 80;
const QUALITY_ZH_PAGES = 40;
const CLASSIC_GLOBAL_PAGES = 100;
const CLASSIC_ZH_PAGES = 60;

const SORT_MIN = 1;
const SORT_MAX = 100;
const SORT_BANDS = {
  new_release: { min: 1, max: 60 },
  recent_quality: { min: 61, max: 85 },
  classic: { min: 86, max: 100 },
};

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

/** 按权重交替多个梯队，并按 TMDB ID 全局去重。 */
function interleaveWeightedUnique(lists, weights, limit) {
  const result = [];
  const seen = new Set();
  const indexes = lists.map(() => 0);

  while (result.length < limit) {
    let progressed = false;

    for (let listIndex = 0; listIndex < lists.length; listIndex += 1) {
      let added = 0;
      while (
        added < weights[listIndex] &&
        indexes[listIndex] < lists[listIndex].length &&
        result.length < limit
      ) {
        const item = lists[listIndex][indexes[listIndex]];
        indexes[listIndex] += 1;
        if (seen.has(item.tmdb_id)) continue;
        seen.add(item.tmdb_id);
        result.push(item);
        added += 1;
        progressed = true;
      }
    }

    if (!progressed) break;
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
        title: typeof item.title === 'string' ? item.title : '',
        original_title: typeof item.original_title === 'string' ? item.original_title : '',
        original_language: typeof item.original_language === 'string' ? item.original_language : '',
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
  return ['zh', 'cn'].includes(String(language || '').toLowerCase());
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

function sortRecentEntries(entries) {
  return [...entries].sort((a, b) =>
    b.release_date.localeCompare(a.release_date) ||
    b.popularity - a.popularity ||
    b.vote_count - a.vote_count
  );
}

function sortQualityEntries(entries) {
  return [...entries].sort((a, b) =>
    b.vote_average - a.vote_average ||
    b.vote_count - a.vote_count ||
    b.popularity - a.popularity ||
    b.release_date.localeCompare(a.release_date)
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

function buildPlaylist(name, entries, updatedAt, tmdbType = 'movie') {
  const tierTotals = new Map();
  for (const entry of entries) {
    const tier = SORT_BANDS[entry.tier] ? entry.tier : 'new_release';
    tierTotals.set(tier, (tierTotals.get(tier) || 0) + 1);
  }

  const tierIndexes = new Map();
  return {
    name,
    cover: PLAYLIST_COVER,
    updated_at: updatedAt,
    videos: entries.map((entry) => {
      const tier = SORT_BANDS[entry.tier] ? entry.tier : 'new_release';
      const band = SORT_BANDS[tier];
      const index = tierIndexes.get(tier) || 0;
      tierIndexes.set(tier, index + 1);
      return {
        tmdb_id: entry.tmdb_id,
        tmdb_type: tmdbType,
        title: entry.title,
        sort: sortValue(index, tierTotals.get(tier), band.min, band.max),
      };
    }),
  };
}

async function createCover(entries, apiKey) {
  const sharp = (await import('sharp')).default;
  const sampleCount = 8;
  const selected = [];
  const seen = new Set();

  for (let i = 0; i < sampleCount && entries.length > 0; i += 1) {
    const index = sampleCount === 1
      ? 0
      : Math.round((i * (entries.length - 1)) / (sampleCount - 1));
    const entry = entries[index];
    if (entry && !seen.has(entry.tmdb_id)) {
      seen.add(entry.tmdb_id);
      selected.push(entry);
    }
  }

  const posterResults = await Promise.all(selected.map(async (entry) => {
    try {
      const request = tmdbRequest(apiKey, '/movie/' + entry.tmdb_id, { language: 'zh-CN' });
      const details = await readJson(
        await fetchWithRetry(request.url, { headers: request.headers }, { label: '获取海报信息：' + entry.title }),
        'TMDB 海报信息',
      );
      if (!details.poster_path) return null;

      const imageUrl = 'https://image.tmdb.org/t/p/w500' + details.poster_path;
      const response = await fetchWithRetry(imageUrl, {}, { label: '下载电影海报：' + entry.title });
      if (!response.ok) return null;

      return {
        title: entry.title,
        buffer: Buffer.from(await response.arrayBuffer()),
      };
    } catch (error) {
      console.warn('  ! 海报获取失败：' + entry.title + '：' + error.message);
      return null;
    }
  }));

  const posters = posterResults.filter(Boolean);
  if (posters.length < 4) {
    throw new Error('真实电影海报不足 4 张，停止部署以避免生成空白封面');
  }

  const width = 1729;
  const height = 910;
  const backgroundSvg = Buffer.from(
    '<svg width="1729" height="910" xmlns="http://www.w3.org/2000/svg">' +
    '<defs>' +
    '<linearGradient id="bg" x1="0" y1="0" x2="1" y2="1">' +
    '<stop offset="0" stop-color="#b99a6a"/><stop offset=".55" stop-color="#d1b887"/><stop offset="1" stop-color="#8f7048"/>' +
    '</linearGradient>' +
    '<radialGradient id="light" cx=".18" cy=".48" r=".72">' +
    '<stop offset="0" stop-color="#f2dfb8" stop-opacity=".62"/><stop offset="1" stop-color="#f2dfb8" stop-opacity="0"/>' +
    '</radialGradient>' +
    '</defs>' +
    '<rect width="1729" height="910" fill="url(#bg)"/>' +
    '<rect width="1729" height="910" fill="url(#light)"/>' +
    '<path d="M610 0 L920 0 L650 910 L340 910 Z" fill="#fff" opacity=".035"/>' +
    '<path d="M0 760 Q380 650 760 910 L0 910 Z" fill="#6c5031" opacity=".08"/>' +
    '<text x="82" y="390" fill="#fffaf0" font-family="Noto Sans CJK SC, sans-serif" font-size="112" font-weight="700" letter-spacing="2">电影精选</text>' +
    '<rect x="86" y="448" width="9" height="43" rx="2" fill="#9be36f"/>' +
    '<text x="126" y="486" fill="#f7f0df" font-family="Arial, sans-serif" font-size="42" font-weight="300" letter-spacing="19">MOVIE</text>' +
    '<text x="87" y="552" fill="#fff7e6" opacity=".72" font-family="Arial, sans-serif" font-size="18" letter-spacing="4">NEW RELEASES  ·  TOP RATED  ·  WORLD CINEMA</text>' +
    '</svg>',
  );

  const canvas = sharp({ create: { width, height, channels: 4, background: '#b99a6a' } });
  const composites = [{ input: backgroundSvg, left: 0, top: 0 }];

  const positions = [
    { x: 670, y: 210, w: 245, h: 368, angle: 9 },
    { x: 875, y: -35, w: 225, h: 338, angle: -8 },
    { x: 1095, y: 180, w: 235, h: 353, angle: 8 },
    { x: 1360, y: -45, w: 220, h: 330, angle: 12 },
    { x: 865, y: 585, w: 215, h: 323, angle: -8 },
    { x: 1110, y: 585, w: 225, h: 338, angle: 7 },
    { x: 1435, y: 500, w: 220, h: 330, angle: -9 },
    { x: 1540, y: 140, w: 205, h: 308, angle: 8 },
  ];

  for (let i = 0; i < posters.length; i += 1) {
    const pos = positions[i];
    const poster = await sharp(posters[i].buffer)
      .resize(pos.w - 12, pos.h - 12, { fit: 'cover', position: 'attention' })
      .png()
      .toBuffer();

    const frameSvg = Buffer.from(
      '<svg width="' + pos.w + '" height="' + pos.h + '" xmlns="http://www.w3.org/2000/svg">' +
      '<rect x="1" y="1" width="' + (pos.w - 2) + '" height="' + (pos.h - 2) + '" rx="17" fill="#fffaf0"/>' +
      '</svg>',
    );
    const posterLayer = await sharp({
      create: { width: pos.w, height: pos.h, channels: 4, background: '#fffaf0' },
    }).composite([
      { input: frameSvg, left: 0, top: 0 },
      { input: poster, left: 6, top: 6 },
    ]).png().toBuffer();

    const shadowSvg = Buffer.from(
      '<svg width="' + pos.w + '" height="' + pos.h + '" xmlns="http://www.w3.org/2000/svg">' +
      '<rect x="8" y="8" width="' + (pos.w - 16) + '" height="' + (pos.h - 16) + '" rx="18" fill="#382817"/>' +
      '</svg>',
    );
    const shadow = await sharp(shadowSvg).blur(18).png().toBuffer();
    const shadowRotated = await sharp(shadow)
      .rotate(pos.angle, { background: { r: 0, g: 0, b: 0, alpha: 0 } })
      .png().toBuffer();
    const posterRotated = await sharp(posterLayer)
      .rotate(pos.angle, { background: { r: 0, g: 0, b: 0, alpha: 0 } })
      .png().toBuffer();

    // 裁剪超出画布的部分，避免 sharp composite 对负坐标报错。
    const addLayer = async (input, offsetX = 0, offsetY = 0) => {
      const meta = await sharp(input).metadata();
      const x = Math.round(pos.x + (pos.w - meta.width) / 2 + offsetX);
      const y = Math.round(pos.y + (pos.h - meta.height) / 2 + offsetY);
      const left = Math.max(0, x), top = Math.max(0, y);
      const right = Math.min(width, x + meta.width), bottom = Math.min(height, y + meta.height);
      if (right <= left || bottom <= top) return;
      const clipped = await sharp(input).extract({
        left: left - x, top: top - y, width: right - left, height: bottom - top,
      }).png().toBuffer();
      composites.push({ input: clipped, left, top });
    };
    await addLayer(shadowRotated, 7, 9);
    await addLayer(posterRotated);
  }

  const outputPath = path.join(OUTPUT_DIR, 'cover.jpg');
  await canvas.composite(composites).jpeg({ quality: 90, mozjpeg: true }).toFile(outputPath);
  console.log('  ✓ cover.jpg（使用 ' + posters.length + ' 张真实 TMDB 电影海报）→ ' + outputPath);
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

  console.log('== 2/4 生成「近年院线新片」（2022年至今） ==');
  const today = new Intl.DateTimeFormat('sv-SE', {
    timeZone: 'Asia/Shanghai', year: 'numeric', month: '2-digit', day: '2-digit',
  }).format(new Date());
  const theatrical = { with_release_type: '3|2' };

  const newDateParams = {
    ...theatrical,
    'primary_release_date.gte': NEW_MIN_DATE,
    'primary_release_date.lte': today,
    sort_by: 'primary_release_date.desc',
  };
  const [zhNewRaw, globalNewRaw] = await Promise.all([
    fetchTmdbList(
      config.tmdbApiKey, '/discover/movie',
      { ...newDateParams, with_original_language: 'zh|cn' },
      NEW_ZH_PAGES, 'TMDB 华语院线新片',
    ),
    fetchTmdbList(
      config.tmdbApiKey, '/discover/movie',
      newDateParams,
      NEW_GLOBAL_PAGES, 'TMDB 全球院线新片',
    ),
  ]);

  const zhNewMatched = sortRecentEntries(intersectWithLocal(
    filterTheatricalReleased(zhNewRaw, NEW_MIN_DATE, today)
      .filter((movie) => isChineseLanguage(movie.original_language)),
    movies,
  ));
  const globalNewMatched = sortRecentEntries(intersectWithLocal(
    filterTheatricalReleased(globalNewRaw, NEW_MIN_DATE, today)
      .filter((movie) => !isChineseLanguage(movie.original_language)),
    movies,
  ));
  const newTier = interleaveUnique(globalNewMatched, zhNewMatched, 1, 1, MIXED_LIMIT)
    .map((entry) => ({ ...entry, tier: 'new_release' }));
  console.log(`  · 院线新片：海外 ${globalNewMatched.length} 部，华语 ${zhNewMatched.length} 部，混排 ${newTier.length} 部`);

  console.log('== 3/4 生成近年口碑佳作与经典高分电影 ==');
  const qualityParams = {
    ...theatrical,
    'primary_release_date.gte': QUALITY_MIN_DATE,
    'primary_release_date.lte': QUALITY_MAX_DATE,
    'vote_average.gte': 7.0,
    sort_by: 'vote_average.desc',
  };
  const classicParams = {
    ...theatrical,
    'primary_release_date.gte': '1900-01-01',
    'primary_release_date.lte': CLASSIC_MAX_DATE,
    'vote_average.gte': 7.5,
    sort_by: 'vote_average.desc',
  };

  const [
    globalQualityRaw, zhQualityRaw,
    globalClassicRaw, zhClassicRaw,
  ] = await Promise.all([
    fetchTmdbList(
      config.tmdbApiKey, '/discover/movie',
      { ...qualityParams, 'vote_count.gte': 300 },
      QUALITY_GLOBAL_PAGES, 'TMDB 海外近年口碑片',
    ),
    fetchTmdbList(
      config.tmdbApiKey, '/discover/movie',
      { ...qualityParams, with_original_language: 'zh|cn', 'vote_count.gte': 100 },
      QUALITY_ZH_PAGES, 'TMDB 华语近年口碑片',
    ),
    fetchTmdbList(
      config.tmdbApiKey, '/discover/movie',
      { ...classicParams, 'vote_count.gte': 1000 },
      CLASSIC_GLOBAL_PAGES, 'TMDB 海外经典高分',
    ),
    fetchTmdbList(
      config.tmdbApiKey, '/discover/movie',
      { ...classicParams, with_original_language: 'zh|cn', 'vote_count.gte': 200 },
      CLASSIC_ZH_PAGES, 'TMDB 华语经典高分',
    ),
  ]);

  const qualityDateFilteredGlobal = filterTheatricalReleased(
    globalQualityRaw, QUALITY_MIN_DATE, QUALITY_MAX_DATE,
  ).filter((movie) => !isChineseLanguage(movie.original_language));
  const qualityDateFilteredZh = filterTheatricalReleased(
    zhQualityRaw, QUALITY_MIN_DATE, QUALITY_MAX_DATE,
  ).filter((movie) => isChineseLanguage(movie.original_language));
  const classicDateFilteredGlobal = filterTheatricalReleased(
    globalClassicRaw, '1900-01-01', CLASSIC_MAX_DATE,
  ).filter((movie) => !isChineseLanguage(movie.original_language));
  const classicDateFilteredZh = filterTheatricalReleased(
    zhClassicRaw, '1900-01-01', CLASSIC_MAX_DATE,
  ).filter((movie) => isChineseLanguage(movie.original_language));

  const qualityGlobalMatched = sortQualityEntries(intersectWithLocal(qualityDateFilteredGlobal, movies));
  const qualityZhMatched = sortQualityEntries(intersectWithLocal(qualityDateFilteredZh, movies));
  const classicGlobalMatched = sortQualityEntries(intersectWithLocal(classicDateFilteredGlobal, movies));
  const classicZhMatched = sortQualityEntries(intersectWithLocal(classicDateFilteredZh, movies));

  const qualityTier = interleaveUnique(
    qualityGlobalMatched, qualityZhMatched, 1, 1, MIXED_LIMIT,
  ).map((entry) => ({ ...entry, tier: 'recent_quality' }));
  const classicTier = interleaveUnique(
    classicGlobalMatched, classicZhMatched, 1, 1, MIXED_LIMIT,
  ).map((entry) => ({ ...entry, tier: 'classic' }));

  console.log(`  · 近年口碑片：海外 ${qualityGlobalMatched.length} 部，华语 ${qualityZhMatched.length} 部`);
  console.log(`  · 经典高分片：海外 ${classicGlobalMatched.length} 部，华语 ${classicZhMatched.length} 部`);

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
  // 按 60% 新片、25% 近年口碑片、15% 经典高分片混排；各梯队内部海外/华语 1:1。
  const mixed = interleaveWeightedUnique(
    [newTier, qualityTier, classicTier],
    [60, 25, 15],
    MIXED_LIMIT,
  );
  console.log(
    `  · 三梯队合并：新片 ${newTier.length} 部、近年口碑片 ${qualityTier.length} 部、经典高分片 ${classicTier.length} 部；去重后输出 ${mixed.length} 部`,
  );
  await createCover(mixed, config.tmdbApiKey);
  await writePlaylist('recent.json', buildPlaylist(MIXED_NAME, mixed, updatedAt, 'movie'));

  console.log('');
  console.log('== 汇总 ==');
  console.log(`  分块数：${chunks}`);
  console.log(`  去重后总电影数：${movies.size}`);
  console.log(`  「${MIXED_NAME}」：${mixed.length} 条`);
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
