# emos-playlists

用 Cloudflare D1 里的电影库 + TMDB 榜单，自动生成 [emos](https://github.com/edwin99701) 动态片单 JSON，并通过 GitHub Actions 定时发布到 GitHub Pages。

零 npm 依赖，只用 Node.js 20 内置的 `fetch`。

## 产物

| 文件 | 片单名 | 说明 |
| --- | --- | --- |
| `dist/recent.json` | 近几年新片 | `ProductionYear >= 2023`，年份倒序，最多 1500 部 |
| `dist/top.json` | 高分电影 | TMDB `/movie/top_rated` 前 50 页 ∩ 本地库，保持原排名 |

格式：

```json
{
  "name": "近几年新片",
  "cover": "",
  "updated_at": "2026-01-01T00:00:00.000Z",
  "videos": [
    { "tmdb_id": 123456, "tmdb_type": "movie", "title": "片名", "sort": 1 }
  ]
}
```

`sort` 由列表位置线性映射到 `1–100`，越靠前越小。

## 生成逻辑

1. 从 `emos_catalog` 查出所有 `emos_cat_v1%` 分块键；
2. 按 key 逐块取 `data`，避免一次拉取过大；
3. 解析每块 JSON，只保留 `Type === "Movie"` 且 `ProviderIds.Tmdb` 为纯数字、非 0 的条目，按 TMDB ID 去重；
4. 用去重后的电影库生成「近几年新片」，用 TMDB 前 50 页榜单与电影库取交集生成「高分电影」。

## 环境变量

| 变量 | 用途 |
| --- | --- |
| `CF_ACCOUNT_ID` | Cloudflare 账户 ID |
| `CF_D1_DATABASE_ID` | D1 数据库 ID |
| `CF_API_TOKEN` | 具备 D1 读权限的 API Token |
| `TMDB_API_KEY` | TMDB v3 API Key（也兼容 v4 Read Access Token） |

## 本地运行

```bash
export CF_ACCOUNT_ID=...
export CF_D1_DATABASE_ID=...
export CF_API_TOKEN=...
export TMDB_API_KEY=...

node scripts/generate.mjs
```

可选 `OUTPUT_DIR` 覆盖输出目录（默认 `dist`）。

## 自动更新

`.github/workflows/update.yml` 在以下时间运行（北京时间）：

- `07:30`
- `16:30`

也支持在 Actions 页面手动 `workflow_dispatch`。

发布前需要在仓库 **Settings → Pages → Source** 选择 **GitHub Actions**，并把 4 个环境变量配置为仓库 Secrets。

## 目录结构

```
.
├── .github/workflows/update.yml
├── scripts/generate.mjs
├── package.json
└── README.md
```
