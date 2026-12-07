# emos-playlists

从 Cloudflare D1 的 `emos_catalog` 读取本地 Emby/Jellyfin 媒体库，结合 TMDB 生成 EMOS Club 动态片单，并通过 GitHub Pages 发布。

## 输出片单

| JSON 文件 | 片单名称 | 类型 |
| --- | --- | --- |
| `dist/recent.json` | 华语电影 | `movie` |
| `dist/foreign-movies.json` | 外语电影 | `movie` |
| `dist/chinese-tv.json` | 国产剧集 | `tv` |
| `dist/western-tv.json` | 欧美剧集 | `tv` |
| `dist/japanese-korean-tv.json` | 日韩剧集 | `tv` |

每个片单都有独立封面，使用 TMDB 真实海报生成 1920×1080（16:9）横版封面：左侧深色渐变文字区，右侧无边框、错位倾斜的海报墙，输出在 `dist/covers/`。

GitHub Pages 地址：

- `https://edwin99701.github.io/emos-playlists/recent.json`
- `https://edwin99701.github.io/emos-playlists/foreign-movies.json`
- `https://edwin99701.github.io/emos-playlists/chinese-tv.json`
- `https://edwin99701.github.io/emos-playlists/western-tv.json`
- `https://edwin99701.github.io/emos-playlists/japanese-korean-tv.json`

## 分类与筛选

### 电影

- 华语电影：按 TMDB 原始语言 `zh/cn` 分类，结合 2022 年以来已上映院线热门电影与华语高分电影。
- 外语电影：排除 `zh/cn` 原始语言，结合 2022 年以来已上映院线热门电影与全球高分榜。
- 近期电影按 TMDB 热度优先排序；高分片按评分、评价人数和热度排序。
- 所有电影统一校验实际上映日期，不收录未来上映条目。
- 每个电影片单最多 4000 条。

### 剧集

- 国产剧集：TMDB 制作/播出来源国家为中国大陆、香港或台湾（CN/HK/TW）。
- 欧美剧集：TMDB 来源国家为美国、英国、加拿大、澳大利亚、新西兰、爱尔兰及欧洲国家。
- 日韩剧集：TMDB 来源国家为日本或韩国。
- 每个分类合并热门剧集和高分剧集，按 TMDB ID 去重。
- 统一校验首播日期，不收录未来首播条目。
- 每个剧集片单最多 2000 条。

所有片单只输出本地 D1 媒体库中存在 TMDB ID、且能解析出可读片名的项目。中文片名优先，没有可用中文名时回退到英文名。

## 数据流程

1. 从 `emos_catalog` 查询 `emos_cat_v1%` 分块。
2. 解析 `Type === "Movie"` 和 `Type === "Series"`，分别按 TMDB ID 去重。
3. 使用 TMDB 电影与剧集接口获取热门/高分候选。
4. 按片单类别、上映/首播日期及本地媒体库交集筛选。
5. 为五个分类生成独立 JSON 与海报拼贴封面。
6. GitHub Actions 将 `dist/` 发布到 GitHub Pages。

## 环境变量

| 变量 | 用途 |
| --- | --- |
| `CF_ACCOUNT_ID` | Cloudflare 账户 ID |
| `CF_D1_DATABASE_ID` | D1 数据库 ID |
| `CF_API_TOKEN` | 具备 D1 读取权限的 API Token |
| `TMDB_API_KEY` | TMDB v3 API Key 或 v4 Read Access Token |

## 自动更新

`.github/workflows/update.yml` 每天按北京时间 07:30 和 16:30 运行，也支持在 GitHub Actions 页面手动运行。

EMOS 动态抓取的自动同步时间由 EMOS 平台自身控制。新增片单后，需要在 EMOS 中分别创建/配置对应动态抓取地址。

## 本地运行

需要 Node.js 20+。封面生成使用 `sharp`：

```bash
npm install --no-save --package-lock=false sharp@0.34.5
node scripts/generate.mjs
```

GitHub Actions 会安装 `sharp` 与 Noto CJK 字体后执行生成流程。
