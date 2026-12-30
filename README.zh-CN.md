# Meru Mind

**面向下一代人机团队的「空间隔离 × 单真相库分层演化」共享上下文内核。**

[English README](./README.md) · [识界治理规范 (REALM_METHOD.md)](./docs/REALM_METHOD.md) · [架构设计 (ARCHITECTURE.md)](./ARCHITECTURE.md) · [安全威胁模型 (THREAT_MODEL.md)](./THREAT_MODEL.md) · [云端部署与可组合前端指南](./docs/deployment-and-frontend.md) · [自定义前端搭建 Skill](./docs/UI_BUILDER_SKILL.md)

Meru Mind 是一个**单 SQLite、MIT 开源**的 TypeScript 引擎（`CLI` + `MCP Server` + `HTTP/WS 服务` + `内置 Web 治理前端` + `SDK`）——**引擎本身零 Docker、零外部数据库即可直接运行**，云端团队部署另提供可选 Docker Compose 一键栈（内置 Caddy HTTPS + 可选 Pocket ID / Dex SSO）。它将 **空间与可见性（`MindRealm`）** 与 **时间与真相深度（`MindSea`）** 正交分离，让多个人类与编码 Agent 共享规矩、决策与排查证据，避免上下文爆炸、过期结论复活与跨分支泄密。

```mermaid
flowchart LR
    subgraph REALM["MindRealm（空间与边界）"]
        ROOT["/（组织根域）<br/>人类红线向下自动继承"]
        ENG["/engineering<br/>open 软边界 或 tree 硬墙"]
        OPS["/ops<br/>tree 模式下兄弟域物理不可见"]
        INBOX["/inbox<br/>未指定域的记录自动落此分拣"]
        ROOT --> ENG
        ROOT --> OPS
        ROOT --> INBOX
    end

    subgraph SEA["MindSea（单真相库：证据 Seabed ⊥ 定论 Ledger）"]
        SEABED["Seabed 海床（不可变原文）<br/>消息 · 证据 · 制品 · 0o444 不可变 blobs"]
        LEDGER["Ledger 账本（追加式现行真相）<br/>规则 · 决策 · 发现 · 提案 · supersedes 原子取代链"]
        SEABED -. "提炼 / 引证" .-> LEDGER
    end

    subgraph SURFACE["极简人机交互面"]
        CLI["日常 CLI 动词 + 字面/OR grep<br/>whoami · tree · ls · show · search · grep · changes · write"]
        MCP["7 工具 MCP Server（mind_search mode: grep）+ 官方 Skill（<= 25 行）<br/>支持 Claude Code · Codex · Cursor · Antigravity"]
    end

    REALM --> SEA --> SURFACE
```

---

## 核心设计优势

- **树状空间隔离与继承（`open | tree`）**：所有读写、检索、向量查询与只读切片导出均经过同一套纯函数策略引擎（`src/policy.ts`）。`tree` 模式下兄弟分支在 Top-K 之前即被 SQL/分区键物理排除；祖先规矩向下继承；跨分支访问必须经人类显式 `@mount`。
- **单真相库，证据（`Seabed`）与定论（`Ledger`）分层**：在同一座 SQLite 真相库内，不可变原始证据（`seabed_entries` + `0o444` 内容寻址 `blobs/`）与水上定论（带原子 `supersedes` 取代链和合规级 `redact` 字节抹除的 `records`）严格分层；FTS5 与可选 `sqlite-vec` 等派生索引随时可用 `admin rebuild` 无损重建。
- **引擎本身零 Docker、云端可选一键栈**：直接构建于 Node.js 22+ 内置 `node:sqlite`（WAL + CJK 双字 FTS5 + 局部滑动窗口覆盖度），无需 Docker、无需外部数据库即可在本地或裸机毫秒级运行；云端团队部署另提供可选 Docker Compose 一键栈（Caddy HTTPS + Pocket ID / Dex OIDC SSO）。
- **极简 7 工具 MCP + 精简官方 Skill（`<= 25` 行）**：严格遵循渐进式披露——宿主规则文件只留极简连接壳，软链 Skill 教日常节奏（`whoami -> tree -> show -> search / grep`），详细参数由 CLI `--help` 与 MCP 工具描述按需披露，避免一上来灌爆上下文。

---

## 60 秒快速上手

环境要求：**Node.js >= 22.13**（使用内置 `node:sqlite`，目前为 Node.js 实验内置模块，CI 已覆盖 Node 22 与 Node 24 矩阵）。

```bash
pnpm install
pnpm build
pnpm test
```

运行时数据**强制存放在代码仓外部**（默认 `~/.meru-mind`，可通过 `MERU_MIND_HOME` 或 `--home` 指定）。

```bash
export MERU_MIND_HOME="$HOME/.meru-mind-quickstart"

# 1. 初始化组织与根域
node dist/cli.js admin init --org "Acme"

# 2. 创建子域（域拓扑与生命周期变更均需 --as-human）
node dist/cli.js realm create --parent / --slug backend --name "Backend" --scope "Include: APIs, storage, deploys. Exclude: marketing." --as-human
node dist/cli.js realm create --parent / --slug marketing --name "Marketing" --scope "Include: launches, campaigns. Exclude: infra." --as-human

# 3. 写入全局红线、指定域决策、以及零参数随手记（自动路由到 /inbox）
node dist/cli.js rule add --in / --title "未过 CI 严禁发布生产" --body "所有生产合入必须先过完整自动化测试。" --as-human
node dist/cli.js write --in /backend --kind decision --when "为单机本地工作流选择默认状态存储引擎时" --title "本地单机状态统一使用 SQLite WAL" --body "单写者 WAL 保持零 Docker 开箱体验。"
node dist/cli.js write --title "排查 p95 延迟毛刺" --body "不指定 --in 时自动落入 /inbox 等人工分拣。"

# 4. 查看身份、域树与子域简报（自动继承祖先红线）
node dist/cli.js whoami
node dist/cli.js tree
node dist/cli.js show /backend

# 5. 作用域词法检索 + 精准字面/OR grep（同时覆盖结论、海床与已索引的 .md/.txt 附件正文）
node dist/cli.js search "SQLite WAL" --in /backend
node dist/cli.js grep "SQLite|WAL" --in /backend -C 1

# 6. 人工分拣 /inbox 与归档旧域
node dist/cli.js entry move <rec_id> --to /backend --dry-run --as-human
node dist/cli.js realm archive /marketing --as-human

# 7. 启动单写者 HTTP + Pump WS + Streamable HTTP MCP + Web 治理前端（独立临时目录运行 Northstar 展示 Demo）
MERU_MIND_HOME="$(mktemp -d)" node dist/cli.js serve --demo --host 127.0.0.1 --port 3800

# 8. 按需弹出官方前端壳让 Agent 定制，或绑定外部 Linear / GitHub 单真源任务
node dist/cli.js ui eject ./my-custom-ui
node dist/cli.js work bind --in /backend --provider github --repo acme/api --token-env GITHUB_TOKEN --as-human
```

### 可选云端自托管速启（GHCR 预构建多架构镜像 + Caddy 自动 HTTPS）

云端团队部署可直接通过 Docker Compose 拉取预构建的 `linux/amd64` + `linux/arm64` 镜像：

```bash
docker compose -f deploy/docker-compose.yml run --rm meru-mind admin init --org "MyTeam" --policy open
docker compose -f deploy/docker-compose.yml run --rm meru-mind token create --actor-id admin --kind human --role admin --as-human
MERU_DOMAIN=mind.example.com docker compose -f deploy/docker-compose.yml up -d
```

更多关于 Pocket ID / Dex OIDC SSO、四面原子备份包（`meru-mind admin backup --bundle` + 离线校验 `meru-mind admin restore-verify` + `meru-mind admin restore`，配合 `examples/ops/backup.sh` 定时自动备份）、离线 `v18 -> v19` `admin migrate`、`meru-mind upgrade` 及多 Harness `/swarm` 会话透传配置，详见 [`docs/deployment-and-frontend.md`](./docs/deployment-and-frontend.md)。若需零 Schema 变更治理外部任务系统（`tool:linear`、Jira、GitHub Issues 的 `1 + 1 + N` 范式），请参阅官方模板 [`examples/task-governance/`](./examples/task-governance/)。

---

## MCP 接入与精简官方 Skill（`<= 25` 行）

`meru-mind-mcp` 仅暴露 **7 个精炼工具**（`mind_whoami`、`mind_tree`、`mind_ls`、`mind_show`、`mind_search`、`mind_changes`、`mind_write`），进程内将 `actor.kind` 硬编码为 `"agent"`（规则写入、`redact`、域拓扑变更等高危治理指令仅保留在 CLI）。

```json
{
  "mcpServers": {
    "meru-mind": {
      "command": "node",
      "args": ["/path/to/meru-mind/dist/mcp.js"],
      "env": {
        "MERU_MIND_HOME": "/path/to/your/data-dir"
      }
    }
  }
}
```

配合 [`skills/meru-mind/SKILL.md`](./skills/meru-mind/SKILL.md)（精简官方 Skill，`<= 25` 行；建议将各宿主的 Skill 目录软链接至 `<install-root>/current/skills/meru-mind` 以随升级同步）即可接入 Claude Code、Codex、Cursor 或 Antigravity。配置 `MERU_MIND_EMBED_URL` / `MERU_MIND_EMBED_API_KEY` 后可按需开启 `sqlite-vec` 混合检索；未配置或离线时自动退化为纯 FTS5。

### 首次宿主接入指引（`AGENTS.md` / `GEMINI.md` / `CLAUDE.md`）

遵循**渐进式披露**：宿主规则文件只放跨版本不变的极简连接壳（绝不往 `AGENTS.md` / `GEMINI.md` / `CLAUDE.md` 里硬编码动词清单或参数手册），将各宿主 Skill 目录软链至 `<install-root>/current/skills/meru-mind`（`<= 25` 行）让新能力（如 `grep`）随发版自动同步，具体参数由 `--help` 与 MCP 工具描述按需披露：

```markdown
## Meru Mind 记忆与规矩接入
- 加载并遵循精简官方 `meru-mind` Skill（`skills/meru-mind/SKILL.md`，`<= 25` 行；软链接至 `<install-root>/current/skills/meru-mind`）。动词清单、检索策略与参数用法由 Skill 和 `--help` / MCP 描述渐进式披露。
- 每次会话开始及**上下文压缩（compaction）之后**，立即按 Skill 完成定向、检索与持久结论写回。
- 严格遵守读写末尾 `规矩` 尾注中的所有 `[rule]` 行（`complete` 且为空时会省略页脚）；同一作用域内 `digest` 变化时重跑 `show <realm>`；`digest` 仅覆盖硬规矩，行动前仍须核对方法论触发条件并调用 `show <rec_id>`。
- 仅接入 MCP 的宿主无法上传文件：如有未绑定制品须显式说明（需要挂载已定稿文件时改用 CLI `write --attach`）。
```

**渐进式披露四层边界**：宿主规则文件只留连接/身份/红线壳，软链 Skill 负责日常节奏与路由（`search` vs `grep`、`write` 分类），CLI `--help` 与 MCP 描述在调用当场披露参数细节，诊断工具（`admin doctor`）捕获结构错误，`/` 硬规矩仅保留给组织专属行为红线——详见 [`docs/REALM_METHOD.md`](./docs/REALM_METHOD.md) 与 [`docs/deployment-and-frontend.md`](./docs/deployment-and-frontend.md)。

### Agent 派发意图与写入强校验（`v0.8.2`）

- **派发意图声明（`MERU_MIND_PULSE_NOTE`）**：编排器启动子 Agent 时可设置 `MERU_MIND_PULSE_NOTE="ENG-42 排查网关超时"`，`RemoteMindSurface` 会经 percent-encoded `X-Meru-Pulse-Note` 头随请求上报，将任务意图锚定在会话家域并自动提取确定性 key（`ENG-42`）点亮 MindPulse `inFlight`；Studio 左侧采用统一会话行与最多 5 条平铺溯源轨迹弹层（加置顶 `lastWrite`）。
- **对象别名解析、严格模式、规范名/别名桥接与读期对象提及（`--strict-about` / `object create --alias` / `show <object>`）**：日常 `write` 在回落为 `resource_tag` 前会自动解析可见范围内唯一的同 kind 别名与连字符/下划线归一化对象名（未命中时优先给别名提示），`object create` 支持可重复 `--alias`（并新增 2B Agent 可见重名守卫，禁止 Agent 跨识界重复建同名对象）；传入 `--strict-about`（或 `MERU_MIND_STRICT_ABOUT=1` / HTTP `strictAbout: true`）可在路由前强拒绝未命中或有歧义的 `--about`（零落盘、零 `/inbox` 副作用）。检索时，`search` 在调用方可见范围内自动桥接符合条件的多词规范对象名与 `object_aliases`（含仅可见歧义提示），`grep` 保持严格字面并在命中对象别名时输出不展开提示；`show <object>` 同时提供读期派生 `relatedMentions`（最多 5 条未绑定提及，严格隔离治理/规矩/计数）与 `crossRealmEvidence`（跨识界活跃定论实时聚合）。

---

## 稳定性承诺、实验面与已知局限

### 稳定性与落盘承诺（`0.x`）
- **`0.x` 稳定契约**：承诺 **7 个日常 CLI 动词名**、**7 个 MCP 工具名**、**`MindSurface` TypeScript 统一门面**，以及 **SQLite 数据库只向前兼容迁移**（`v0.2.0` 创建的 `mind.sqlite` 后续版本皆可无损打开，迁移前自动做 `VACUUM INTO` 快照；不支持降级）。
- **`0.x` 非稳定面**：Markdown 输出排版、排序权重与底层内部适配器导出符号在 `0.x` 期间可能调整。
- **实验功能面**（已在 `--help` 标注 `[experimental]`，未写入官方 Skill）：`file`（本地共享文件盘）、`raw`（直接写入海床 CLI）、`settle`（蒸馏卡片）及 `thing` 记录类型。
- **SQLite 唯一核心后端**：SQLite（`node:sqlite` WAL）是唯一核心存储与在线真源；未来迁移至 Postgres 属于由明确容量指标触发的独立迁移项目，不承诺接口层零重写替换。

### 已知局限（`v0.10.4`）
1. **默认纯字面检索（可选本机向量混合）**：未配置 Embedding 端点（如本机 `llama-server` / `MERU_MIND_EMBED_URL`）时使用 CJK 双字 + 拉丁 FTS5（含两轮共享稀有词预算回收、对象链接评分解耦与否定词保留）、作用域 IDF、可见规范对象名与 `object_aliases` 桥接及局部窗口覆盖度（返回客观 `matchedTerms` + `absentTerms`）。默认 `grep` 采用线性时间受限 RE2 正则（`re2-v1`，保留 ASCII `\b`/`\B` 词边界，传 `-F`/`--literal` 做纯固定串匹配）扫描可见正文与已索引 `.md`/`.txt` 附件。
2. **批量导入不自动建 `supersedes` 链**：导入语料中未声明取代关系的新旧文档会并排保持 `active`（日常写入——含 `--supersedes` 写入——已附带同对象 24h 活跃兄弟条目回显与安全的 `--retires <old> --because <new>` 提示，`admin doctor` 也会提示 `partial_supersede_suspects`）。
3. **单写者 SQLite 服务约束**：`meru-mind serve` 持有独占写锁，需部署在带持久本地块存储的单实例节点（避免多副本共享 NFS/SMB）。
4. **`node:sqlite` 实验接口**：属于 Node.js 当前实验内置 API，CI 已覆盖 Node 22 与 Node 24 矩阵。
5. **`tree` 模式写权限边界**：在 `--policy tree` 模式下，凭据默认仅可写所绑定的当前识界（`--write-scope self`）。非根领域 Token 可在签发时显式开启 `--write-scope subtree` 以向后代识界写入内容（非根人工规则仍严格限于自身识界；根域 `/` 禁止签发 `subtree`，但经核验的根人类管理员可在 Bearer/本地模式下管理后代域对象，并在 Bearer/本地模式及官方内置 Studio 中治理后代域规矩）。单团队共享写作建议使用 `--policy open`。
6. **`sensitivity: "secret"` 条目不参与发现与增强（仅限可见域内精确 ID 读取）**：标记为 `secret` 的条目绕过 FTS5、向量索引、`ls`、`search`、`brief`、`changes`、`exportSlice`、写入相似回显、`import verify`、附件及 `v0.9.8` 引证/反查/下潜提示增强，且重导时不做去重（每次重导均新建条目，避免产生存在性探测口）；它们仅在**可见域内按精确 ID 查询**时可读（`show rec_...` / `show sea_...`；精确 `show sea_...` / `show att_...` 默认开启授权后代海床可见性，同时严格维持 `scopeCeiling`、`@mount` 与显式 `false` 拒斥）。将同一 `sourceRef` 从 `secret` 降级为 `internal` 重导时会新建一条非 secret 活跃记录，原封存的 `secret` 记录保持不动。
7. **离线 Mermaid 渲染边界**：内置 `mermaid@11.17.2` 离线包会增加约 3.57 MB（`dist/vendor/mermaid.min.js`，打包后不引入运行时依赖），仅在 Studio 主文档阅读器打开含 `mermaid` 代码块的文档时按需懒加载（单图上限 50,000 字符、单篇上限 20 张）；搜索摘要、属性预览、`.md` 附件在线预览弹窗、静态 HTML 沙箱预览及打印/导出场景不渲染 Mermaid iframe，保持纯代码块展示。
8. **附件与 HMAC 密钥备份恢复边界**：`meru-mind admin backup` 通过 `VACUUM INTO` 仅生成 `mind.sqlite` 快照（覆盖文本记忆、附件元数据与 SQLite `meta`——包含按组织存放、用于派生 `originSessionHash` 的 `origin_session_hmac_key:v1:<orgId>` 密钥，故整库备份须与在线库保持同等保密级别；只读 `exportSlice` 严格排除 `origin_session_hmac_key:*`）。SQLite 运行在 WAL 模式（`mind.sqlite`、`mind.sqlite-wal`、`mind.sqlite-shm`）——**严禁**在 WAL 可能持有已提交事务时单独拷贝 `mind.sqlite`，且在线并发拷贝 `<MERU_MIND_HOME>/attachments/blobs/` 可能与并发写入或 `redact` 物理清理产生竞态导致恢复不一致。启用不可变条目附件时，请二选一采用无竞态流程：（1）对整个 `<MERU_MIND_HOME>` 目录（包含 `mind.sqlite`、`mind.sqlite-wal`、`mind.sqlite-shm`、`<MERU_MIND_HOME>/attachments/blobs/`、历史 `<MERU_MIND_HOME>/blobs/` 与 `<MERU_MIND_HOME>/drive/`）执行原子文件系统/卷快照（APFS / ZFS / LVM / EBS）；或（2）停止 `meru-mind serve`（推荐；若保持在线，须冻结全部待备份面上的所有写入、上传、`drive` 修改与 `redact`/清理路径——仅暂停附件变更仍可能因 `redact` 删除旧 `blobs/` 文件导致不一致）：停服离线执行 `MERU_MIND_HOME=<data-dir> meru-mind admin backup --out <snapshot.sqlite> --as-human`（若在线全量静默则执行 `MERU_MIND_URL=<url> MERU_MIND_TOKEN=<admin-token> meru-mind admin backup`），并在恢复写入前拷贝 `<MERU_MIND_HOME>/attachments/blobs/`（以及仍在使用的 `blobs/` 与 `drive/`）。恢复后须核验 `SELECT storage_key, bytes, sha256 FROM entry_blobs WHERE redacted_at IS NULL` 的每条活跃记录均存在于 `<MERU_MIND_HOME>/attachments/blobs/`，且精确字节长度（`bytes`）与 SHA-256（`sha256`）均一致。
9. **Markdown 附件预览边界**：`.md` 附件在线预览（`previewMode: "markdown"`）仅限同源默认本机存储（`LocalSignedAttachmentAdapter`）且体积 `<= 256 KiB`（`262,144` 字节）的文件，并在 `<meru-markdown>` 中强制关闭 Mermaid（`enableMermaid = false`）；超过 `256 KiB`、配置跨源 `contentBaseUrl` 或使用自定义外部 `AttachmentStoragePort` 的 `.md` 附件自动失败关闭为仅下载。

---

## 内部评测方法与实测结果（附 4 条诚实限定）

我们在关闭向量检索（`vector_enabled: false`）的纯确定性内核下，对照真实文件型个人/工程知识库基线进行了 **7 轮零重叠留出集（R2–R8，共 222 道配对题）** 盲测（同等调用次数与字符预算；Round 6–8 在开跑前经独立盲审审计修清泄露点，全链路空气隔离宿主记忆，并由双盲裁判在独立平衡翻转与乱序批次上交叉评分）：

- **七轮累计（222 道零重叠配对题，R2–R8）**：Meru Mind 全对 **`181/222 (81.5%)`** vs 基线 **`161/222 (72.5%)`**（`+9.0 pp`）；严格分数配对 **`45W / 17L / 160T`**（双侧精确二项符号检验 **`p = 0.0005`**）。
- **最新 Round 8（`v0.5.1`，空气隔离 Skill-vs-Skill，31 道有效配对题；Meru Mind `0/32` 报错，基线 `1/32` 解析报错隔离）**：
  - **主盲评裁判**：Meru Mind **`26/31 (83.9%)`**（均分 `87.1%`、可答 `22/27`、负样本弃权 `4/4`、被取代回归 `0/6`）vs 基线 **`23/31 (74.2%)`**（均分 `79.0%`、可答 `19/27`、负样本弃权 `4/4`、被取代回归 `0/6`）；严格配对 **`6W / 2L / 23T`**（对 2 道失分题做 `v0.5.0` 机械对照重放与逐行 CLI Diff 核实，`0` 例归因于 `v0.5.1` 改动）。
  - **第二盲评裁判（独立反向翻转 + 乱序）**：Meru Mind **`24/31 (77.4%)`**（均分 `83.9%`）vs 基线 **`22/31 (71.0%)`**（均分 `77.4%`），配对 `7W / 4L / 20T`；双裁判严格胜负序一致率 **`28/31 (90.3%)`**（A/B 互换题 `12/14 = 85.7%`）。
  - **内核召回与延迟**：Gold Hit@10 **`22/28 (78.6%)`** vs 基线 **`18/28 (64.3%)`**（`+14.3 pp`），MCP 常驻热态 **`p50 = 33.1 ms / p95 = 69.6 ms`**，CLI 冷启动 **`155.4 ms`** vs **`5,092.5 ms`**（快 **`32.8×`**），端到端单题工具耗时 **`499 ms`** vs **`8,151 ms`**（快 **`16.3×`**），平均字符输出 **`6,579` vs `8,531`**（省 **`22.9%`**）。

> **4 条诚实限定**：
> 1. 评测语料为作者私有真实工作库（21,166 条 Atom + 2,104 篇 Markdown），外部开发者无法直接下载复现（评测脚本不入本开源仓）。
> 2. 全程关闭向量检索（`vector_enabled: false`），只衡量确定性 SQLite FTS5 + 领域结构 + 时间戳/取代图谱内核。
> 3. 222 题累计跨越 `v0.2a Slice 1` 至 `v0.5.1` 多个演进版本（各轮零重叠），并非单一冻结提交；单轮 `n = 31` 用于验证无退步，统计显著性来自七轮累计。
> 4. 双裁判属同模型家族双盲交叉审计（独立平衡翻转与乱序），非跨模型家族裁判。

---

## 已交付能力演进（`v0.2.0` → `v0.10.4`）

完整发版记录、云端自托管部署方案、安全模型与自定义前端指南见 [`CHANGELOG.md`](./CHANGELOG.md)、[`docs/deployment-and-frontend.md`](./docs/deployment-and-frontend.md)、[`docs/UI_BUILDER_SKILL.md`](./docs/UI_BUILDER_SKILL.md) 与 [`THREAT_MODEL.md`](./THREAT_MODEL.md)：

- **`v0.2.0`**：树状空间隔离 `MindRealm`（`open | tree` + `@mount`）、单真相库分层 `MindSea`（证据 `Seabed` ⊥ 定论 `Ledger`）、7 动词 CLI、7 工具 stdio MCP + 23 行官方 Skill、合规级 `redact`、只读切片导出与 Node 22/24 CI。
- **`v0.2.1`**：有方向跨 kind 取代、中性写入相似回显、导入保留同日精确时间戳、确定性 L1 简报（规则永不截断）与迁移前自动 `VACUUM INTO` 快照。
- **`v0.3.0`**：统一 `MindSurface` 门面（`LocalMindSurface` / `RemoteMindSurface`）、单写者 `meru-mind serve` 独占锁、哈希 Bearer Token 管理（`meru-mind token`）、写期 Secret Guard、泵模型 + 长轮询（`GET /v1/changes?wait=25`）、Streamable HTTP MCP（`/mcp`）、`meru-mind admin backup` 与云端部署套件（`deploy/Dockerfile`、`docker-compose.yml`、`Caddyfile`、`fly.toml`）。
- **`v0.4.0`**：零新增依赖 1.5 层可组合 Web 治理前端——服务端托管 `/_meru/client.js`、内置 `/_meru/shell`、7 条件泵 WebSocket（`WS /v1/ws`）、进程内 `MindPulse`、60 秒一次性 CLI 登录码换弱化 `HttpOnly; SameSite=Strict` Cookie（`meru-mind ui login`）、`meru-mind ui eject`、`--demo` 对抗演练沙箱与 6 条安全硬护栏。
- **`v0.5.0`**：单真源 `WorkProvider` 窄契约（`mind-core` 零任务表、MCP 严格保持 7 工具）、官方 Linear 与 GitHub Provider、`work_bindings`（仅存 `env:VAR` 凭据引用）、熔断降级、`DeliveryRetryWorker` 指数退避重试与死信、以及本地/远程 `meru-mind work` 命令。
- **`v0.5.1`**：下划线 `_` 词边界与 SQLite FTS5 `unicode61` 对齐及覆盖优先 `<= 240` 字两段摘要拼接。
- **`v0.6.0`**：标准 OIDC SSO（PKCE + `nonce`，提供 Pocket ID 与 Dex 一键栈）、自签发 Device-Code CLI 登录（`meru-mind login`）、一次性邀请链接与重构版内置 Studio UI（可折叠识界树、全栏 Markdown 阅读器、按身份折叠的 MindPulse 在线视图）。
- **`v0.6.1`**：组织显式角色权限（`admin` / `member`，`meru-mind actor set-role|disable|enable`）与安全清洗的用户可编辑 `displayName`（`POST /v1/me/profile` + Studio Profile Popover）。
- **`v0.6.2`**：GitHub Actions 自动发布多架构 GHCR 镜像（`linux/amd64` + `linux/arm64` + SLSA provenance）、预构建镜像 Compose 栈、`meru-mind upgrade` / `update`（容器内自动防原地升级），以及多 Harness（Antigravity / Claude Code / Codex / OpenCode）`/swarm` 与子 Agent 会话自动透传。
- **`v0.6.3`**：实测修复 GHCR Docker Compose 首次初始化引导（`admin init` + `--role admin`）、基础 Compose 补齐 `MERU_MIND_PUBLIC_URL`、CLI 新增 `--version` / `-v` 及零组织清晰报错指引。
- **`v0.6.4`**：内置 Studio UI 大白话与极简交互重构——统一 `VOCAB` 词汇层（识界 / 记录 / 对象 / 规矩 / 待分拣）、取消冗余 Overview 与 4 格统计条默认直出记录流、右侧属性栏自动收放（列表卡去 `rec_xxx`）、Linear 风格「发现 / 决定 / 提议」分段器新建弹窗（替代原生 `<select>`）以及可复制命令的引导空态。
- **`v0.6.5`**：支持非根领域 Token 显式开启 `--write-scope subtree` 后代内容写入（Schema v14，严格区分 `content` 与 `admin` 写策略，浏览器 Cookie 自动降级为 `self`）、补齐远程 `object` 全生命周期（`/v1/objects/*`、`--if-not-exists` 幂等与漂移报告、`object delete` 仅限人工），以及统一事务化在线/本地批量导入（`POST /v1/import/batch`）与零截断独立 SHA-256 核验（`POST /v1/import/verify`，支持 `--target record|seabed`、NFC 规范化、严格 UTF-8 解码、1.2 MB 单条上限，并封堵 `tree` 模式跨识界 `sourceRef` 存在性泄露）。说明：Seabed 导入按原始 UTF-8 字节精确保存（升级前若存在首尾被裁剪空白的旧 Seabed 记录，首次重导会追加一条字节精确的新版本）；`sensitivity: "secret"` 条目继续在所有发现面（`ls`/`search`/`changes`）与 `import verify` 中排除（导入/核验不可读、不可探测）。
- **`v0.6.6`**：Studio UI 沙箱化离线 Mermaid 渲染（SHA-256 校验内置 `mermaid@11.17.2`，通过 HTTP `Content-Security-Policy: sandbox allow-scripts` 在不透明 `null` 源隔离 iframe 中渲染，`securityLevel: "strict"` + `connect-src 'none'` + 懒加载串行队列 + 单图 50,000 字符 / 单篇 20 图上限 + 图表/源码/展开/复制工具栏 + 深浅主题原地同步 + 源码优先降级）、全站防跳顶滚动保活（独立 `#meru-popover-layer` / `#meru-modal-layer`、局部在线面板刷新、增量「加载更多」像素级保位与极简分页底栏）、基于真实挂载尺寸的弹窗精确定位，以及去黑话的在线状态视图（移除「未挂事」合成桶，统一「按任务 / 按成员 / 未关联任务」大白话文案）。
- **`v0.7.0`**：零 Schema 迁移（保持 Schema v14）的对象中心记忆内核与 Studio 中央对象主视图——Slice 0 可见性安全收敛（仅统计可见非 secret 非 redacted 对象计数与 ID、统一 `filterVisibleChangeFrames` 覆盖 `changes`/Pump/WebSocket/`write` 碰撞提示、`import verify --check-realm` 显式 `--target` 与无探针 `show sea_<id>` 下潜提示）、Slice 1 对象级规矩与 `show <object> [--with <objRef>...]` 完整对象简报（`within` 祖先上行继承、永不截断的 `realm > object > with` 规矩分层、识界简报拆分识界规矩与对象规矩、治理域内 I4 减法写守卫与 I3 写时绑定规矩回显）、Slice 3 L3 `card_object` 对象叙事卡（`POST /v1/settle` + secret-guard + 32 KB 上限、L5 源码闭包失败即隐藏、按读者现算的 V3 新鲜度 `fresh | soft_stale | hard_stale`、`hard_stale` 自动隐藏旧叙事与仅人类可读历史叙事、防提示词注入标题降级与 SQL 级 `changes --about <objRef>`），以及 Studio 全宽中央 Object Page（`?object=...`、默认收起右栏、单行线性 SVG 信号条、活跃决定收束、三态 L3 叙事卡与保位加载记录流）。
- **`v0.8.0`**：Slice 2 对象发现、未归位分拣与 Studio 对象森林（Schema v15 仅增单可空列 `objects.scope`，零新表、零新索引、`src/policy.ts` 零改动、MCP 严守 7 工具且 wire JSON `<= 6000`）——人工管理员 `object set --scope`（280 字单行 NFC/bidi/secret-guard 校验、Cookie `403`、不进 `tree` 且空值省略保兼容）、相对可见性 `unfiled` 谓词（SQL 层排除 `rule`/`thing`、零隐藏兄弟域存在性神谕）驱动 `ls <realm> --unfiled`、`ls <object> --mentions`（90 天 `created_at` 窗口、空候选集 0 次 FTS 与可见集内 `>200` 泛词熔断）及 `show /realm` 有界 `unfiledCount`（`1000+`）、仅限 CLI/stdio 入口读取的默认 `--about`（`--about` > `MERU_MIND_DEFAULT_ABOUT` > 非符号链接 `.meru-mind-about`，退出口 `--about none` / `about: []`，仅作用于日常 `write` 并在零 `about` 时通过统一 `buildWriteEcho()` 返回 `unfiled: true` 与 `suggestedObjects`）、独立前导 `/` 路径别名命名空间与只读 `show`/`ls` 不透明报错后回退（V8），以及 Studio 左栏默认折叠懒渲染 Root-`kind` 对象森林、底部 `未归位 N` 单条并发 `<= 4` 批量归位视图、对象页 `scope` 与可点击 `[SVG提及] N` 一键归位面板、`⌘K` 即时对象搜索、25 行 `SKILL.md`、Curator Workflow 3 与 `REALM_METHOD.md` 第 5 节。
- **`v0.8.1`**：零迁移 SQLite 冷规划器性能修复（保持 Schema v15、零 `ANALYZE` / `sqlite_stat1`、`src/policy.ts` 零改动）——消除无统计信息单组织库下的单列 `(org_id=?)` 误选索引扫描：抽离共享 `MATERIALIZED` 可见对象 CTE 与 `+org_id`/`+eo.object_id` 重写 3 条 unfiled 查询（`lsUnfiledRecords`、`countUnfiledRecordsBounded`、`listRecentUnfiledRecordIds`），在 6 条按 `entry_id` 查表方法上固定主键寻址，同步修复 `lsRealmEntriesUnified`、`lsEntriesByIdsUnified`、`countVisibleLinkedEntriesForObject`、`countLinkedEntriesByObjectRealm` 与 `listChangeLogForPump` 的冷规划器退化；`v02a-perf` 升级为冷库（无统计信息）与 `ANALYZE` 后双跑门禁，并新增动态冷规划器 EQP 与旧版 SQL 语义对拍门禁（`test/v081-cold-planner-gate.test.ts`）。
- **`v0.8.2`**：零迁移 MindPulse 家域轨迹与 Studio 极简重构、`--about` 别名解析与严格模式、以及根人类对象管理对称性（保持 Schema v15、`31` 核心表 / `37` 核心索引 / `0` `sqlite_stat%`、MCP 严守 `7` 工具且 `<= 6000` 字符、`TOP_LEVEL_HELP <= 30` 行、`SKILL.md` 恰好 `25` 行）——MindPulse 统一改用 `resolveWriteAccess(category: "content")` 与共享 `effectiveWriteScope()`，升级为「家域 + 5 条带出处 `trail` + 置顶 `lastWrite` + 逐查看者 `sanitizeRealmsForScope` 过滤 + `lastActionAt` 排序 + 快照 `v2`」，补齐 `settle`/`move`/对象变更被动覆盖与人类/根域搜索词隐私，新增派发意图环境变量 `MERU_MIND_PULSE_NOTE`（`X-Meru-Pulse-Note` 编码清洗与凭据拦截），重构 Studio MindPulse（按任务/按成员共用统一会话行、无 key 区彻底取代纯名字行、折叠成员预览、弹层最多 5 条平铺轨迹与置顶写入、零 403 心跳与服务端 Cookie focus 守卫）；`resolveAboutRefsForWrite` 支持可见范围内唯一同 kind 别名与连字符/下划线归一化解析、跨 kind `suggestedObjects` 建议以及路由前零副作用零神谕 `--strict-about` / `MERU_MIND_STRICT_ABOUT`；`src/policy.ts` 新增五条件 `orgAdmin` 后代对象管理规则（Cookie 恒为 `false`、归档冻结完整保留）并补齐普通别名与 `object set --state` 的管理回退。
- **`v0.8.3`**：修复 Node 22 远程 CLI 测试子进程 `stderr` `ExperimentalWarning: SQLite` 兼容问题，并以不可变补丁版本号发布包含完整 `v0.8.2` 能力的多架构 GHCR 镜像（零运行时与 Schema 变动）。
- **`v0.8.4`**：MindPulse 稳健性与出处投影统一、Studio 自解释抛光与 Linear 风格对象目录重构（Schema `v16` 仅增 `tokens.no_pulse` 列，严守 `31` 核心表 / `37` 核心索引 / `0` `sqlite_stat%` 与迁移前自动 `VACUUM INTO` 备份；MCP 严守 `7` 工具且 `<= 6000` 字符；`TOP_LEVEL_HELP <= 30` 行；`SKILL.md` 恰好 `25` 行）——管理员签发 `--no-pulse` 探针 Token、解除单主理人 16 会话上限并按跨主理人公平淘汰与 `turn_ended` → `observing` → `working` 优先级执行 `MAX_TOTAL_SESSIONS = 4096` 淘汰、冷导航不新建空壳会话、`N1–N4` 统一投影出处校验（`N1` 逐键 `ownerRealmId` 仅放行 `readableLedgerIds`、`N2` 移除 `settle` 原始回退、`N3` 进程内 HMAC 派生 `sessionTag` 且对外返回 `null`、`N4` `assetClass: "drive"` 仅放行 `readableDriveIds`、快照升级 `v3`）与 `N5`/`N9` 加固、`examples/hooks/heartbeat.sh` 节流前置免无效 git 子进程；Studio 拆分 10s 在线列表轮询与 40s 自身心跳并补齐 5 项零干扰自解释优化（区分实时绿/蓝点、被动灰空心点、回合结束青空心环与撞车专属琥珀点、图标与主文案同源、消除空任务矛盾横幅与静默切页、未归位/待分拣/提及与 AI 摘要/规矩分组大白话提示）、新增 26+1 单色线性 SVG 图标集与任意自定义分类（`kind`）新建弹窗（只读域自动切换可复制 CLI 命令，零 `403`），以及 `max-width: 960px` 无框分组对象目录（带定位范围的 1 列对齐行 + 无定位范围长名单的 3 列极简名录）。
- **`v0.8.5`**：零迁移「近期提议」语义统一、提议收口流、纯净摘要与 MindPulse 可读性升级（保持 Schema `v16`、`31` 核心表 / `37` 核心索引 / `0` `sqlite_stat%`；MCP 严守 `7` 工具且 `<= 6000` 字符；`TOP_LEVEL_HELP <= 30` 行；`SKILL.md` 恰好 `25` 行）——对象卡片、识界简报与 Markdown 统一 30 天 `recentProposals` 窗口（超期折叠为 `olderCount`），支持 `finding -> proposal` 取代闭环与写入期关联提议中性提示、摘要生成自动去 Markdown 符号、MindPulse 全链路与快照 `v3` 安全透传 `actorDisplayName`；Studio 移除琥珀色「待拍板」改在「现行决定」下方以克制排版呈现「近期提议」并联动记录流筛选、阅读器为可写未取代提议提供一键「写结论…」收口流程、补齐深色模式原生控件 `color-scheme` / 单行置顶简报行 / CLI 回退控制字符清洗，以及 MindPulse 展示 `actorDisplayName`、多会话清晰计数标签、会话卡片主副信息翻转与浏览器线性显示器图标。
- **`v0.8.6`**：零迁移安全加固、容器数学对象网格与 Markdown / Tooltip 抛光（保持 Schema `v16`、`31` 核心表 / `37` 核心索引 / `0` `sqlite_stat%`；MCP 严守 `7` 工具且 `<= 6000` 字符；`TOP_LEVEL_HELP <= 30` 行；`SKILL.md` 恰好 `25` 行）——移除 `.objects-directory` `960px` 限宽与视口媒体查询，改用纯容器宽度公式（最多 4 列、单列不小于 385px、不受 320px 检查器抽屉开关影响）；`stripMarkdownForSnippet` 升级为线性防 ReDoS 且代码感知（O(n) HTML 注释扫描、有界链接与反引号、围栏代码块原样保留、ASCII 词边界成对剥离强调）；服务端 `formatShellSafeArg` 与浏览器 `posixShellQuote` 统一 C0/C1/bidi/不可见字符清洗（保留 ZWJ/ZWNJ/VS16，前导 `-` 统一单引号包裹）并同步拓宽对象名 `CONTROL_CHAR_RE`；提议窗口与对象卡排序统一为单调 `min(occurredAt, createdAt)` 叠加严格 ISO-8601 UTC/偏移双端一致解析（`parseStrictSqlCompatibleIsoMs` + 守卫版 `PROPOSAL_TS_SQL`，彻底消除 JS 与 SQLite 解析漂移及未来日期延长过期/复活/置顶）；仅余超期提议时省略 `(0/0)` 并为识界简报提议行补齐日期；MindPulse Tooltip 按 ` · ` 拆平去重，并在 `THREAT_MODEL.md` 补齐 `v0.8.5` 与 `v0.8.6` 安全边界说明。
- **`v0.8.7`**：零迁移结构化 MindPulse 动作内核、Studio 在线动态与摘要新鲜度全双语本地化及结构化防泄露报错（保持 Schema `v16`、`31` 核心表 / `37` 核心索引 / `0` `sqlite_stat%`；保持 `PULSE_SNAPSHOT_VERSION = 3`；MCP 严守 `7` 工具且 `<= 6000` 字符；`TOP_LEVEL_HELP <= 30` 行；`SKILL.md` 恰好 `25` 行）——新增封闭 20 操作 `PulseActionDetail` 判别联合与单一原子净化入口 `settlePulseAction`（先去控制/双向/零宽字符再全量扫描凭据、安全截断不拆代理对、`live-pulse.ts` 编译期移除原始英文拼接并保持与 `v0.8.6` 英文 `summary` 逐字节一致、快照 `v3` 重载自动重算 `detail`/`summary` 并防御篡改）；Studio 按 EN/ZH-CN 完整本地化全部 20 类 MindPulse 动作（切换语言零额外请求即时重绘、本地化去重、兼容无 `detail` 旧轨迹）并直接基于结构化 `freshness.reasons` 本地化对象卡 `hard_stale`/`soft_stale` 提示（英文界面零 CJK）；`toSurfaceError`、`/_meru/client.js` 与 `parseSecretGuardError` 全链路透传结构化 `{ reason: "secret_detected", pattern }` 摆脱英文正则反解析。
- **`v0.8.8`**：零迁移规范权威搜索排序、CJK 停用词接缝修复、权威候选补池与跨范围歧义提示（保持 Schema `v16`、`31` 核心表 / `37` 核心索引 / `0` `sqlite_stat%`；保持 `PULSE_SNAPSHOT_VERSION = 3`；MCP 严守 `7` 工具且 `<= 6000` 字符；`TOP_LEVEL_HELP <= 30` 行；`SKILL.md` 恰好 `25` 行）——在生成 CJK 双字前按停用词切分连续中文段（`extractCjkNonFillerTerms`，消除跨停用词接缝垃圾 bigram）、去除单概念查询的重复 Pass-2 FTS 查询、仅在 FTS 候选池被截断且未显式传 `--kind` 时追加一次有界 `rule`/`decision` 权威补池（未截断零额外查询）、引入一元 `authorityBand`/`authorityTier` 排序键（保持 `coverageTier === 4` 标题全覆盖层完全兼容与全 9 级严格单调 `computeDisplayScore`），并在 JSON、Markdown（`Scope:` 首行提示与逐条 `about`/`[unfiled]` 标注）及 Studio 搜索弹窗（对象 chip、日期/未标日期与双语 `[data-ui="search-scope-banner"]` 即时切换）中透明暴露仅限可见范围脱敏后的 `objectRefs` 与 `scopeSummary`，保持未截断搜索净 SQL 数不增且零隐藏对象泄露。
- **`v0.8.9`**：未归位三态模型、令牌级强制表态、人类管理员跨识界归位通道与 Studio 对象归位体验升级（Schema `v17` 仅增 `records.about_explicit_none`、`tokens.strict_about`、`tokens.require_about` 三列，保持 `31` 核心表 / `37` 核心索引 / `0` `sqlite_stat%`；保持 `PULSE_SNAPSHOT_VERSION = 3`；MCP 严守 `7` 工具且 `<= 6000` 字符；`TOP_LEVEL_HELP <= 30` 行；`SKILL.md` 零字节改动恰好 `25` 行）——将「明确无对象」（写入 `about: ["none"]` 与事后 `object link <id> --to none`）升级为一等落库状态并在关联对象时同事务自动清零、默认未归位角标静默历史导入记录并新增 `ls --unfiled --include-imported` / `--declared-none` 回查、新增根人类管理员 `token update`（实时开关 `strict_about` / `require_about` / `no_pulse`；在 HTTP REST / HTTP MCP / 远程 CLI 上路由前零副作用拦截未表态写入并返 `ABOUT_REQUIRED` 与 `suggestedObjects`，本地直连库 CLI/stdio MCP 不受令牌门控）、通过 `assertContentOrOrgAdminWrite` 开放根人类 Bearer/本地管理员跨识界归位后代 ledger 记录（严格维持 Cookie 403、规矩隔离与后代 seabed 不透明 `NOT_FOUND`），并同步升级 Studio Client SDK（`objects.unlink`、`ls` 参数与错误 `code`/`try`）、未归位视图（只读态诚实切换可复制 Bearer CLI、N×M 目标对象多选、批量「无对象」、卡片可点击 `resourceTags` 标签批量勾选与导入/已声明无对象筛选）及记录详情页可编辑对象 chips 行（`+`、悬停 `×` 与安静的「无对象」chip）。
- **`v0.8.10`**：零迁移 P0 热修——单一真源 `isObjectInactive()` 谓词、徽章解析入口守卫与 Node 22 CI 兼容（保持 Schema `v17`、`31` 核心表 / `37` 核心索引 / `0` `sqlite_stat%`；保持 `PULSE_SNAPSHOT_VERSION = 3`；MCP 严守 `7` 工具且 `<= 6000` 字符；`TOP_LEVEL_HELP <= 30` 行；`SKILL.md` 零字节改动恰好 `25` 行）——在 `src/types.ts` 引入唯一对象失活谓词 `isObjectInactive()` 并在 `createInactiveBadgeResolver` 入口统一过滤 `preloadedInactiveObjects`、全仓统一对象状态读取点（`sea.ts`、`markdown.ts`、`surface-write.ts`、`refs.ts`、`live-pulse.ts`），彻底消除多识界 `search`/`ls` 中活跃对象（`state === undefined`）误报 `⚠ ... inactive` 徽章并恢复零别名查询快路径，同时补充 CI 源码扫描防回归门禁并合并 Node 22 `--no-warnings` CLI 测试修复以保障 Node 22/24 CI 与多架构 GHCR 镜像发布全绿。
- **`v0.8.11`**：零迁移 Northstar 展示型 Demo、防误伤隔离护栏与通配绑定/Docker 体验打通（保持 Schema `v17`、`31` 核心表 / `37` 核心索引 / `0` `sqlite_stat%`；保持 `PULSE_SNAPSHOT_VERSION = 3`；MCP 严守 `7` 工具且 `<= 6000` 字符；`TOP_LEVEL_HELP <= 30` 行；`SKILL.md` 零字节改动恰好 `25` 行）——将默认 `serve --demo` 升级为干净真实的 **Northstar** 展示数据集（含 `/engineering/api` 嵌套识界、5 条不同人工规矩、2 个带定位范围的 `service:*` 对象、`decision -> decision` 取代链、活跃提议与 `/inbox` 待分拣条目），并将对抗夹具（`RULE-TAIL-SENTINEL`、XSS 探针、撤回墓碑与未知 `extKind`）拆分到 `serve --demo --fixtures`（`seedAdversarialFixtures`）；新增固定 `DEMO_ORG_ID` 真实库防误伤护栏、未指定目录时自动分配临时目录防占坑以及重跑 `--demo` 自动补发 `Demo 60s Login URL`；在 `serve` 中读取并严格校验 `MERU_MIND_HOST` / `MERU_MIND_PORT`，并通过 `browserUrl` 单点归一化通配地址（`0.0.0.0`/`::` -> `localhost`）同步修通登录 URL、CLI 输出与 Mermaid 沙箱 CSP，且不放宽 `isOriginAllowed` 同源安全边界。
- **`v0.8.12`**：零迁移 Studio 侧边栏精细打磨与全功能实时搜索（`⌘K` 实时检索面板、画布 `?q=...` 搜索结果视图与三处原位作用域搜索）（保持 Schema `v17`、`31` 核心表 / `37` 核心索引 / `0` `sqlite_stat%`；保持 `PULSE_SNAPSHOT_VERSION = 3`；MCP 严守 `7` 工具且 `<= 6000` 字符；`TOP_LEVEL_HELP <= 30` 行；`SKILL.md` 零字节改动恰好 `25` 行）——全面升级侧边栏排版与动效（默认 `272px` 可拖动调整 `232–420px`、`⌘\` 桌面收起、侧边栏与在线区字号 `>= 12px`、CSS 箭头旋转与非破坏性 `.nav-subtree` 展开/收起、吸顶分组标题、在线面板折叠持久化与 `revealObjectInSidebar()` 自动定位），并将 Studio 搜索升级为共享引擎（支持 `AbortController` + 单调 `seq` 防并发乱序与 IME 组字安全防误触发），打通 `⌘K` 实时防抖检索（范围/类型/历史/下级原始归档筛选、无框平铺结果行、单色调 `mark.meru-hl`、`aria-activedescendant` 键盘导航与游标分页）、URL 同步的画布 `?q=...` 结果模式、识界记录流与对象记录流服务端原位搜索以及侧边栏对象快速查找图标。
- **`v0.8.13`**：零迁移对象影子重名守卫、显式 `--in` 歧义排序与非破坏性 `try:` 提示升级（保持 Schema `v17`、`31` 核心表 / `37` 核心索引 / `0` `sqlite_stat%`；保持 `PULSE_SNAPSHOT_VERSION = 3`；MCP 严守 `7` 工具且 `<= 6000` 字符；`TOP_LEVEL_HELP <= 30` 行；`SKILL.md` 零字节改动恰好 `25` 行）——省略 `--in` 的 `object create` 在其他可见识界已存在同名对象时直接返回 `CONFLICT`（附 `candidates` 与 `meru-mind show` 提示，零隐藏域存在性神谕，显式 `--in` 多团队同名对象原样保留）；`AMBIGUOUS_REF` 按显式 `--in`（不回落绑定域）与活跃态优先排序，无唯一命中时 `try:` 使用字面量 `<candidate>` 不替调用方盲选；`strict-about` `NOT_FOUND` 新增零神谕同 kind 近名匹配（词元子集与 `>=4` 码点去空格 / `>=2` 汉字 CJK 子串并拦截编号数字冲突，避免 `OPS-55` 误推 `OPS-56`），将 `try:` 改为非破坏性复用或 `ls <realm> --only objects`（原生适配 MCP），并将统一带字面量 `--in <realm>` 的 `createObjectHint` 移入 CLI/HTTP `details`（文本输出 `create:` 行、MCP 省略）；同时补齐 `object ls|list` 指路提示与 `supersedes` 类型不匹配跨 CLI/MCP 的可执行 `try:` 提示。
- **`v0.8.14`**：零迁移非叶子识界强制 `--in` 建对象守卫、结构化错误透传与 Linux CI 跨平台 Shell 兼容加固（保持 Schema `v17`、`31` 核心表 / `37` 核心索引 / `0` `sqlite_stat%`；保持 `PULSE_SNAPSHOT_VERSION = 3`；MCP 严守 `7` 工具且 `<= 6000` 字符；`TOP_LEVEL_HELP <= 30` 行；`SKILL.md` 零字节改动恰好 `25` 行）——在内核 `ObjectsService.createObjectWithStatus()` 拦截省略 `--in` 且隐式落点存在可见、活跃、非 `open`-`/inbox` 直接子识界的新建对象请求，返回 `INVALID_INPUT`（`details.reason: "explicit_realm_required"`、`boundRealmPath`、`childRealms` 上限 20 与 `totalChildRealms`）及不瞎猜子域的 `try:`（保留 `--parent`、`--if-not-exists` 与前导 `-` 安全引用；零隐藏子域存在性神谕，显式 `--in <父域>` 与叶子识界省略 `--in` 照常放行）；统一拦截空 `--in ""`（`empty_realm_ref`），并在 `toSurfaceError` 白名单补全 `explicit_realm_required`、`empty_realm_ref` 与 `object_exists_in_other_realm` 透传，移除 `refs.ts` 中硬编码的 `--in /ops`；新增可移植 `test/helpers/shells.ts`、CI 自动安装 `zsh` + `MERU_REQUIRE_ZSH=1` 与测试目录硬编码 shell 路径静态扫描门禁。
- **`v0.8.15`**：零迁移 Studio 弹性光条动效、左侧 Pulse 上滑全屏抽屉与中央成员/Agent 活动历史视图（保持 Schema `v17`、`31` 核心表 / `37` 核心索引 / `0` `sqlite_stat%`；保持 `PULSE_SNAPSHOT_VERSION = 3`；MCP 严守 `7` 工具且 `<= 6000` 字符；`TOP_LEVEL_HELP <= 30` 行；`SKILL.md` 零字节改动恰好 `25` 行）——为中间栏目 Tab（记录 / 对象 / 规矩 / 待分拣）上线 GPU 合成可打断弹性液态光条（拉伸 → 滑移过冲 → 回弹停靠）与一次性 `pendingNav` 内容/阅读器/对象/活动视图入场动效（后台 WS 与 10 秒轮询零误触发，完整支持 `prefers-reduced-motion`）；为左侧 Pulse 区新增纯线性 `1.5px` 向上箭头图标，点击丝滑上拉抽屉覆盖识界与对象树（顶栏 `Meru Mind` 与底栏账号区锚定不动、箭头旋 180°、保留底层滚动位与 `Esc` 收起）；新增零存在性神谕只读接口 `GET /v1/actors/activity`（严格隔离 `tree` 模式、`secret`/撤回记录、不发 Pulse 遥测、仅基于可见行生成游标）并在点击 Pulse 成员/会话时于中间内容区打开正式的「成员 / Agent 活动历史」视图（URL `?actor=...` 同步、实时会话轨迹与按天分页持久历史、点击记录进入阅读器并一键返回）。
- **`v0.8.16`**：零迁移 Studio `.tab-ink` 光条抗锯齿热修——将 `1px × 2px` GPU 合成 `.tab-ink` 改为 `border-radius: 0`，彻底消除 WAAPI 横向 `scaleX` 拉伸时圆角抗锯齿被放大导致的阶梯锯齿。
- **`v0.8.17`**：零迁移 MindPulse 无干扰重构、游标/意图拆分、人类隐私开关与权威快照 `v5`（保持 Schema `v17`、`31` 核心表 / `37` 核心索引 / `0` `sqlite_stat%`；`PULSE_SNAPSHOT_VERSION = 5`；MCP 严守 `7` 工具且 `<= 6000` 字符；`TOP_LEVEL_HELP <= 30` 行；`SKILL.md` 零字节改动恰好 `25` 行）——对观察态 `cursor` 与读类 `trail` 严格执行交集受众 `Readers(R) ∩ Legal(S)` 并按等价类物理分桶（`trailBuckets` 按 `realmId|assetClass|r/w` 独立留存每桶 `MAX_TRAIL_ITEMS = 5` 条，单会话内零跨桶挤出，命名空间级总预算 `MAX_TRAIL_ITEMS_PER_NAMESPACE = 1024`；`lastWriteBuckets` 按 `(realmId, assetClass)` 分桶），投影全程零读取全局 `lastSeenMs` 并按查看者独立派生 `turn_ended` 复工与过期寿命，杜绝隐藏浏览移动旁支 `lastSeenAt`/`online`、挤掉可见轨迹、覆盖 `lastWrite` 或续命过期行；在 `POST /v1/me/profile` 新增可配人类 `pulseVisibility`（`"scoped" | "private"`）并即时广播 WebSocket `pulse_refresh` 撤销；将浏览器 Cookie `POST /v1/pulse` 收敛为零意图 `declareCursorOnly`、单调 `cursorSeq` 防乱序覆盖与单主理人 `16` 标签页上限；快照升级至 `v5` 并在重启恢复时对照 SQLite 权威校验 Token/OIDC 身份、启用状态与绑定识界；Studio 同步上线按文档实例独立内存 Tab ID、导航/搜索/前进后退统一游标同步、基于已打开游标的后台 WS 重验结构识别（覆盖记录、seabed 与机密条目），以及悬停安全全场景即时撤回（左侧在线面板、弹层、成员活动页、识界「当前在线」、右栏检查器「同域活跃会话」与对象页活跃同行条/抽屉）。
- **`v0.9.0`**：不可变条目附件、两阶段流式存储与旧版 Drive 冻结加固（Schema `v18`：`33` 核心表 / `38` 核心索引 / `0` `sqlite_stat%`，迁移前自动生成 `pre-v18-from-v17` `VACUUM INTO` 备份；`src/policy.ts` 零字节改动；`PULSE_SNAPSHOT_VERSION = 5`；MCP 严守 `7` 工具且 `<= 6000` 字符；`TOP_LEVEL_HELP <= 30` 行；`SKILL.md` 零字节改动恰好 `25` 行）——纯增量引入 `entry_blobs` 与 `pending_uploads` 两张表，附件可见性恒等于所属条目（不透明 `404`、零新增 `AssetKind`、拒收 `sensitivity: "secret"`、单条目上限 10 个、单主体未消费限额 20 个 / 1 GiB、通过单一共享 `entryAttachmentText()` 同步进入写入 FTS5 / `rebuild()` / `syncEmbeddings()`、`exportSlice()` 仅导出元数据卡片、`redact` 撤回支持失败残留记录与 `sweepAttachments()` 重试清理）；引入 `AttachmentStoragePort` 与零配置本机签名流式适配器 `LocalSignedAttachmentAdapter`（仅 Bearer `POST /v1/uploads`、`PUT /_meru/content/:id?t=` 流式校验 `Content-Length` 与 SHA-256、HTTP `206` 单段 Range、强制 HTTP `Content-Security-Policy: sandbox`、回环与 `publicBaseUrl` 失败关闭 `sandboxAllowed` 判定、零存在性泄露 `/_meru/file/:id` 跨站 Strict-Cookie bounce）；CLI 新增 `--attach` / `--attach-caption` 与 `show att_... --out [--force]`；Studio 新增按需换票附件条（图片灯箱、原生音视频播放器、单文件自包含 HTML 沙箱预览 iframe 与直接下载）；服务端默认启用 `FrozenDriveAdapter` 冻结旧版 Drive 读写并修复 `redact` `countBlobReferences` 跨识界路径泄露。
- **`v0.9.1`**：零迁移附件可见性、统一 `attachmentCount` 与冷启动可发现性对齐（保持 Schema `v18`：`33` 核心表 / `38` 核心索引 / `0` `sqlite_stat%`；`src/policy.ts` 零字节改动；`PULSE_SNAPSHOT_VERSION = 5`；MCP 严守 `7` 工具且 `<= 6000` 字符并对齐 stdio/HTTP 深度一致；`TOP_LEVEL_HELP <= 30` 行；`SKILL.md` 严守 `25` 行）——修复默认 CLI `show rec_...` Markdown 输出在首窗渲染 `## Attachments (N)`（含 `att_id`、转义文件名、可读体积与单行转义说明，续页窗口省略）；通过批量聚合 `countActiveAttachmentsByEntryIds()` 与父条目可见/非撤回/非机密守卫在 `ls`、`search`（全阶段）、`show <realm>` 简报、`show <object>`、`show --history`/`--context` 与 `/v1/entry/:id/chain` 统一返回正整数 `attachmentCount`（0 值省略、支持被取代历史条目）；Studio 右侧属性栏常驻 `Attachments (N)`（`[data-ui="inspector-attachments"]`）并在识界/对象记录行、`⌘K`/画布搜索结果与右栏取代链节点增加纯 `1.5px` 线性 SVG 回形针计数徽标（`[data-ui="attachment-count-badge"]`，零预取票据、零 emoji）；同步对齐 `TOP_LEVEL_HELP`、子命令帮助、`refs.ts` 报错、stdio/HTTP `mind_write` 描述（`For files use CLI write --attach.`）与 25 行通用 `skills/meru-mind/SKILL.md`。
- **`v0.9.2`**：零迁移同源有界 `.md` 在线预览、可核验字面附件命中归因、统一服务端类型筛选、中文有序复合词覆盖排序修复与桌面滚动条防抖动（保持 Schema `v18`：`33` 核心表 / `38` 核心索引 / `0` `sqlite_stat%`；`src/policy.ts` 零字节改动；`PULSE_SNAPSHOT_VERSION = 5`；MCP 严守 `7` 工具且 `<= 6000` 字符并对齐 stdio/HTTP 深度一致；`TOP_LEVEL_HELP <= 30` 行；`SKILL.md` 严守 `25` 行）——新增失败关闭的同源 `<= 256 KiB` `.md` 在线预览（`previewMode: "markdown"`，原始端点维持 `Content-Disposition: attachment` 与无 `allow-scripts` 的严格 `sandbox; default-src 'none'` CSP，Studio `<meru-markdown>` 弹窗使用 `credentials: "omit"`、`redirect: "error"`、流式 256 KiB 字节上限、强制关闭 Mermaid，并在关闭/导航/撤回时立即中止与清空 DOM；超 256 KiB 或跨源 `.md` 保持仅下载）；在 `RecallItem` 上新增受父条目可见/非撤回/非机密守卫的 FTS 专属 `matchedAttachments`（上限 3 条、`both > filename > caption`、向量/精确 ID/纯过滤不臆造），并在 Markdown 搜索结果与 Studio 搜索行（`[data-ui="search-matched-attachment"]`）清晰呈现；在识界记录流与对象记录流统一常驻「全部 | 发现 | 决定 | 提议」筛选按钮并打通服务端 `kind` 分页（`GET /v1/ls` 与 `GET /v1/search` 支持重复 `?kind=`）；通过 `SearchConcept.evaluateText` 与 `CJK_COMPOUND_MAX_INSERTIONS = 4` 修复完整 `L >= 4` 中文复合词在单连续汉字串内按序 `>= 2` 字块对齐的覆盖度排序（统一 `fts-query.ts`、长文档 `sea.ts` 滑窗分支定界与 `snippet.ts`）；并在桌面端通过 `@media (width > 780px) { .workspace-scroll { scrollbar-gutter: stable; } }` 消除视图切换时的水平排版抖动。
- **`v0.9.3`**：零迁移 Studio 防闪屏局部切换、安全无闪返回阅读器与交互细节打磨（保持 Schema `v18`：`33` 核心表 / `38` 核心索引 / `0` `sqlite_stat%`；`src/policy.ts` 零字节改动；`PULSE_SNAPSHOT_VERSION = 5`；MCP 严守 `7` 工具且 `<= 6000` 字符并对齐 stdio/HTTP 深度一致；`TOP_LEVEL_HELP <= 30` 行；`SKILL.md` 严守 `25` 行）——将识界记录流、对象记录流、成员活动历史与对象目录的类型筛选/历史开关/内联搜索收口为局部原位切换（保留按钮、滚动容器与对象 `<meru-markdown>` 叙事卡 DOM 节点身份、同步清失效旧行、临时 `min-height` + `aria-busy` 占高、纯 CSS 120ms `.meru-loading-delayed` 延迟显字且绝不延误错误/重试/WS 撤回、仅在前台结算时单次播放 `.meru-panel-enter`）；在同代干净条件下支持阅读器无闪返回成员活动页与对象页（`objectSyncedRef` + `objectSyncedChangeGen` 任何变更或失配即失败关闭清旧重验）；原地化规矩条、对象规则与现行决定展开面板，为弹窗/弹层/附件补齐一次性入场与深色预加载主题底色（`var(--meru-surface)`、`.is-loading-img`）；桌面端 `@media (width > 780px)` 将 `scrollbar-gutter: stable` 扩展至 `.reader-scroll, .modal-body, .attachment-stage-markdown` 并为 `.workspace-scroll` 补齐 `overflow-x: hidden`；定义深浅主题 `--meru-surface-active`（零未定义 `--meru-*` 变量）、补齐 `:active` 触感与 17 处 `:focus-visible` 焦点环、补全 `prefers-reduced-motion` 并清理非阅读器视图中的错位 `readerRevalidatingError` 分支。
- **`v0.9.4`**：零迁移 Studio 局部 `SmoothSlots` 亮度连续过渡与默认加固版黑曜石液态玻璃材质（保持 Schema `v18`：`33` 核心表 / `38` 核心索引 / `0` `sqlite_stat%`；`src/policy.ts` 与 `src/server/ui-assets.ts` 零字节改动；`PULSE_SNAPSHOT_VERSION = 5`；MCP 严守 `7` 工具且 `<= 6000` 字符并对齐 stdio/HTTP 深度一致；`TOP_LEVEL_HELP <= 30` 行；`SKILL.md` 严守 `25` 行）——严格在识界记录流、对象记录流、成员活动历史与对象目录 4 个核心列表槽位落地轻量 `SmoothSlots` 控制器：以彻底脱敏的 `inert` 冻结旧层（清 `data-ui`/`id`/入场类、禁用原生控件、承接中途打断透明度 `--meru-stale-start`）取代清屏空帧，快路径无闪烁亮度连续入场（`.meru-slot-enter`），慢路径 100ms 柔暗 + 220ms 延迟覆盖层（`prefers-reduced-motion` 保留 220ms `step-end`），修复旧 `/v1/ls` 503 与新搜索竞态及 Actor Load More 无关重绘滚动快照，并在导航/WS/前台刷新/登出时通过 `failClosedAll()` 失败关闭；将黑曜石/轻霜单色调液态玻璃材质（`data-surface="liquid-glass"`，支持顶栏一键切换与设置 `role="radiogroup"` 持久切回 `"standard"`）升级为 Studio 默认材质，事件驱动 WebGL2 折射零空转重绘、视口裁剪零文本背景抓绘、兄弟画布同步浮层入场、`disable()`/`enable()` 与 `webglcontextlost`/`restored` 完整资源回收与旧监听摘除、瞬态初始化 GL 错误有界重试（最多 2 次），以及覆盖 `gl.getError()`/`isContextLost()`/`drawImage()` 的原子 fail-closed CSS 回退保障。
- **`v0.9.5`**：零迁移规矩精妙治理（硬规矩 ⊥ 方法论）、六入口无状态 `applicableGuidance`、稳定 `digest`、`doctor` 盘点与 Studio 治理双栏（保持 Schema `v18`：`33` 核心表 / `38` 核心索引 / `0` `sqlite_stat%`；`src/policy.ts` 零字节改动；`PULSE_SNAPSHOT_VERSION = 5`；MCP 严守 `7` 工具且 `<= 6000` 字符并对齐 stdio/HTTP 深度一致；`TOP_LEVEL_HELP <= 30` 行；`SKILL.md` 严守 `25` 行）——以单一真源双谓词（`isRuleAsset` / `isBindingRule` / `isMethodologyRule`）与 AST/SQL/Studio 静态门禁将硬规矩与 `extKind: "methodology"` 方法论彻底分流，新增 `rule add --methodology`、人类专属 `--reclassify` 与两阶段原子 `rule approve`/`rule reject`（`BEGIN IMMEDIATE` 单事务 `reviewSha` 防 TOCTOU + `verdict` 收口提案，Cookie 严守 `403`）；在 `show`/`ls`/`search`/`write` 六入口统一随读必达 `applicableGuidance`、稳定 SHA-256 `digest`（`g1:<sha256>`）与仅吐触发标题行的自足方法论尾注；在 `admin doctor` 新增预算与过期提案检查并在双语 README 补齐可直接复制的宿主持久规则；Studio 同步升级识界/对象顶部一行同源盘点条、分段式 `[硬规矩 | 方法论]` 双栏（方法论仅显触发标题，点击进阅读器看完整四段正文）与加固 `kindMeta` 分类。
- **`v0.9.6`**：零迁移 Studio 一体成型液态玻璃弹窗与全站点击/拖拽液态玻璃分段滑块（保持 Schema `v18`：`33` 核心表 / `38` 核心索引 / `0` `sqlite_stat%`；`src/policy.ts` 与 `src/server/ui-assets.ts` 零字节改动；`PULSE_SNAPSHOT_VERSION = 5`；MCP 严守 `7` 工具且 `<= 6000` 字符并对齐 stdio/HTTP 深度一致；`TOP_LEVEL_HELP <= 30` 行；`SKILL.md` 严守 `25` 行）——在 `data-surface="liquid-glass"` 下消除 `⌘K` 搜索、新建弹窗与设置弹窗的横向分割线与分层条带底色（严格限定 `.modal-panel > .inspector-head` 与 `.modal-panel .settings-nav` 同步覆盖桌面右边框与移动端 `@media (max-width: 780px)` 下边框，不误伤右栏检查器且保留 `.attachment-preview-header` 预览控件高对比实底），并在全站 5 类分段控件轨道（`.search-pill-group`、`.meru-choice-group`、`.kind-switcher`、`.kind-filter-group`、`.governance-tabs`）上线 `MeruLiquidSegmentedRails` 真实液态玻璃滑块（失败关闭 `data-seg-ready="1"`、弹性拉伸滑移与 `prefers-reduced-motion` 适配、跳过 `SmoothSlots` 冻结克隆、严格多指 `pointerId` 隔离、按同行按钮真实边界夹紧拖拽、跳过禁用项与完整 `disable()` 资源/缓存回收）。
- **`v0.9.7`**：零迁移 Phase 0 诚实性与确定性内核加固（保持 Schema `v18`：`33` 核心表 / `38` 核心索引 / `0` `sqlite_stat%`；`src/policy.ts`、`src/server/ui-assets.ts` 与 `skills/meru-mind/SKILL.md` 零字节改动；`PULSE_SNAPSHOT_VERSION = 5`；`VALID_PULSE_ACTION_OPS.size = 20`；MCP 严守 `7` 工具且 `<= 6000` 字符并对齐 stdio/HTTP 深度一致；`TOP_LEVEL_HELP <= 30` 行；`SKILL.md` 严守 `25` 行）——将 `read_raw`/`add_raw` 隔离进独立 `PulseAssetClass = "seabed"`（阻止仅账本 `@mount` 与未下潜父识界从 `GET /v1/pulse` 或 `activePeers` 窥见 `sea_*` 元数据）；在匹配与高亮中保留全角中文冒号/斜杠来源语义并按概念拆分纯连字符边界（`order-db` 命中 `告警：service:order-db`、`/baz/qux` 命中 `目录：／baz／qux`、`redis:6381` 命中 `DBA：redis:6381`，`agent-worker` 仍严格拒配 `agent-worker-bridge`）；区分显式 `occurredAt: null` 与省略 `occurredAt` 的幂等哈希并向后兼容 v0.9.7 之前历史记录；统一 `whoami` 版本号返回 `MERU_MIND_VERSION`；打通 `show <realm> --include-descendant-seabed` 向 `brief()` 的 `scopeCeiling` 受控透传；对齐对象卡活跃/历史/机密/原始记录计数及 `counts.records`/`counts.raw` 拆解；补齐远程 `POST /v1/raw` `--about`/`--strict-about` 与零神谕 Token 强制校验；将网络/5xx/非 JSON/204 远程异常诚实归类为 `UNAVAILABLE` 且仅保留调用方主动中止的 `AbortError`；为失效/撤销 Token 补充静态零神谕 `try:` 指引；全链路打通 CLI 与 stdio/HTTP MCP 的 `changes --generation` 失配重置提示；提供纯请求参数级空检索说明、严格基于已验证命中的 `resultsCapped`/`walkableCount`/`candidateBound` 截断尾注、无损转义下一页命令、现役动词 `drilldownHint`，并修复 Linux CI 大小写敏感 `BRIEF.md` 路径。
- **`v0.9.8`**：零迁移 Phase 1 引证溯源、反向引用查询与原子私有会话来源（保持 Schema `v18`：`33` 核心表 / `38` 核心索引 / `0` `sqlite_stat%`；`src/policy.ts`、`src/server/ui-assets.ts`、`skills/meru-mind/SKILL.md` 与 `src/ui/shell/` 零字节改动；`PULSE_SNAPSHOT_VERSION = 5`；`VALID_PULSE_ACTION_OPS.size = 20`；MCP 严守 `7` 工具且 `<= 6000` 字符并对齐 stdio/HTTP 深度一致；`TOP_LEVEL_HELP <= 30` 行；`SKILL.md` 严守 `25` 行）——在 `show <rec>` 首屏新增纯事实非活跃可见引证状态 `refStatuses` 并在对象卡核心摘要区新增 `citedStatusAlerts`（在 `resolveRefStatuses`、`resolveCurrentHeadId` 与 `traverseSupersedeDag` 全链路统一执行可见域逐跳取代头解析，严禁跨越兄弟域、`secret`、被排除的 `confidential` 或跨组织中间节点，`redactedAt` 优先于 `retracted`，Markdown 呈现 `No visible refs in scope`，并在 `secret` 锚点及正游标 `cursor > 0`（无论是否传 `--full`）下静默全部增强）；基于 Schema `v18` 守卫式 SQLite `json_each` 精确匹配在 `show sea_x` 上线反向引用查询（`referencedBy` 上限 `20` + 调用方作用域 `referencedByTotal`，默认活跃、`--history` 含 `superseded`，同样在 `secret` 锚点与正游标 `cursor > 0` 下静默），并在 `redact()` 附带调用方可见的 `referencingRecords` 回显（零隐藏计数、无可靠视角时省略并保留人工复核提示）；通过专用私密通道（`MERU_MIND_ORIGIN_SESSION_ID` / `X-Meru-Origin-Session-Id` / 显式 SDK `originSessionId`）实现原子私有会话溯源，绝不复用公开 MindPulse 环境变量（`MERU_MIND_SESSION_ID`、`ANTIGRAVITY_CONVERSATION_ID`、`CLAUDE_SESSION_ID`、`CODEX_THREAD_ID`、`OPENCODE_SESSION_ID`）以确保 `activePeers` 永不暴露私有来源（`validateRawOriginSessionInput` 拒绝 C0/DEL/C1 控制字符、首尾空白与超 `256` 字符输入，保证每个可接受原始 ID 严格满足 `decode(encode(x)) === x` 双射；非 ASCII 可打印 UTF-8、字面 `utf8b64:` 前缀及逗号 `,` 均通过无损互不相交的 `utf8b64:` HTTP 头双射编码以阻断代理逗号合并重复头并确保本地与远程哈希完全一致；HTTP `X-Meru-Origin-Session-Id` 对重复、数组、畸形或非法头统一返回 HTTP `400`——REST 返回 `invalid_input`，`/mcp` 在建会话/表面前返回 JSON-RPC `-32600`——仅缺失头解析为 `null`；按组织懒生成 32 字节 HMAC-SHA256 密钥存于 SQLite `meta` 且 `exportSlice` 严禁导出；SQLite `origin_session_id` 使用按行绑定的 keyed-MAC 内部存储标记 `v1:sh_<32hex>:<16hex>`，仅在 `meta` 存在对应组织 HMAC 密钥且逐行 MAC 校验通过时投影为对外 `sh_<32hex>`，确保 v0.9.8 之前的旧原始值（即便形如 `v1:sh_...` 或空串 `""`）绝不误判、绝不原样回显且平滑重放；幂等哈希固定 `originSessionId: null` 并兼容 v0.9.8 前历史记录、`redact()` 原子清零、跨 CLI/REST/stdio MCP/HTTP MCP/切片导出统一零原始值投影、合作式 `written by human:` 标签及 HTTP/stdio MCP `mind_write` `realmPath` 对齐）；在 `show <rec>` 新增零探针纯作用域下潜提示 `seabedScopeHint: "descendant_dive_available"`（在 `LocalMindSurface.show()` 上使用调用方显式传入的 `diveScopeCeiling`，绝不放宽独立受限 `scopeCeiling`，并在 `secret` 锚点及正游标 `cursor > 0`（含 `--full`）下静默）；并交付可复现拆变量 Phase 1 评测框架（`scripts/eval-phase1.mjs`），以规范生成器摘要权威校验防篡改、保护非托管文件并采用精确 BigInt 十进制有理数判定止损门禁。
- **`v0.9.9`**：零迁移展示层无损去重、Camp C 写入面契约与本机单机运维指南（保持 Schema `v18`：`33` 核心表 / `38` 核心索引 / `0` `sqlite_stat%`；`src/policy.ts`、`src/server/ui-assets.ts` 与 `src/ui/shell/` 零字节改动；`PULSE_SNAPSHOT_VERSION = 5`；`VALID_PULSE_ACTION_OPS.size = 20`；MCP 严守 `7` 工具且 `<= 6000` 字符并对齐 stdio/HTTP 深度一致；`TOP_LEVEL_HELP <= 30` 行；`SKILL.md` `<= 25` 行）——在真实识界/对象载荷上完成验证的 MCP 展示层无损去重（详见 `CHANGELOG.md`，排除 `card.recentEntries`，保持 REST、CLI `--json` 与 Engine 输出不变）以及 CLI Markdown `write` 去重；从零重写精简官方 `skills/meru-mind/SKILL.md`（`<= 25` 行），统一共享 MCP 工具描述与 `kind` 语义、补充 `write --help` 成对因果示例，并在 `skills/meru-mind-curator/SKILL.md` 与 `docs/REALM_METHOD.md` 中对齐 Camp C 与四层职责分离（禁止将通用工具用法塞进 `/` 硬规矩）；收口集中式发布门禁测试；并交付本机单机 `launchd`/`systemd` 守护进程指南（`docs/deployment-and-frontend.md` Track 0）、可执行参考备份脚本 `examples/ops/backup.sh`（强制 `0600` 非符号链接 Token 文件与诚实四面覆盖度输出）以及重写版双语宿主接入指引。
- **`v0.9.10`**：零迁移搜索、读取与写入 UX 加固（保持 Schema `v18`：`33` 核心表 / `38` 核心索引 / `0` `sqlite_stat%`；`src/policy.ts`、`src/server/ui-assets.ts` 与 `src/ui/shell/` 零字节改动；冻结 `SEARCH_RANKING_SPEC`；MCP 严守 `7` 工具且 `<= 6000` 字符并对齐 stdio/HTTP 深度一致；`TOP_LEVEL_HELP <= 30` 行；`SKILL.md` `<= 25` 行）——修复时区安全 ISO `since`/`until` SQL 比较与严格 `--occurred-at` 写入校验；全链路统一严格整数解析并给 `changes --since <iso>` 提供可执行的 `ls`/`search` 指路提示；新增按最新时间排序的字面检索（`search --sort recent`，跳过向量检索、带查询绑定 `r1:` 游标与诚实截断元数据，默认 `relevance` 权重零改动）；在 `show <realm>` 简报暴露仅限调用方可见范围的 `mountedRealms`；在 CLI 读/写动词支持可重复 `--if-rules-changed <digest>` 在硬规矩未变时折叠重复页脚（保留方法论触发行与非 `complete` 状态）；统一本地与远程 CLI 日常动词参数白名单、REST `refs`/`because` 校验及 MCP `mind_write` `.strict()` 拒绝未知字段；并在写入回显提供零查库词法 `unlinkedBodyMentions` 提示。
- **`v0.9.11`**：零迁移内置 Studio 规矩治理、正交 `orgRuleAdmin` 授权与两阶段评审落库（保持 Schema `v18`：`33` 核心表 / `38` 核心索引 / `0` `sqlite_stat%`；严守 `11` 个 `WireErrorCode`；`PULSE_SNAPSHOT_VERSION = 5`；`VALID_PULSE_ACTION_OPS.size = 20`；MCP 严守 `7` 工具且 `<= 6000` 字符并对齐 stdio/HTTP 深度一致；`TOP_LEVEL_HELP <= 30` 行；`SKILL.md` 零改动保持 `25` 行）——引入与对象/令牌 `orgAdmin` 正交的规矩治理授权（`assertRuleGovernancePermission`、`isOrgRootHumanRuleAdmin`，维持 `isOrgRootHumanAdmin` 对 Cookie 恒为 `false`），允许经实时核验的根人类管理员治理后代识界规矩；在官方内置 Studio（`cookieRuleGovernanceAllowed`，启用 `--web-dir`、`extraRouteHandler` 或自定义 `cookieAuthenticator` 时自动关闭）开放强制 `preview -> commit`（带 `reviewSha` 与确定性 `idempotencyKey`）的规矩新建/修订、提案批复与提案驳回，叠加精确协议+主机+端口 Origin 校验（`isExactOriginAllowed`）、强制 `Sec-Fetch-Site: same-origin`、`/` 及跨识界实时 DB `admin` 角色核验与 `Cache-Control: private, no-store`；新增显式 `--binding-mode <preserve|realm|explicit>` 与不可见绑定防误伤拦截、隐藏控制字符检测与方法论四段结构检查、`whoami.write.ruleScope`、零神谕 `show.actions`、预览态静默 Live Pulse，以及 `GET /_meru/auth` 安全同源相对路径 `return_to` 跳转。
- **`v0.10.0`**：共享大脑核心升级——原子四面备份包、Schema `v19` 生命周期（`receipt` / `retired` / `applies_when`）、分层检索与本机混合向量、写入治理、双向引证链与 Studio UI 全面适配（Schema `v19`：`34` 核心表 / `39` 核心索引 / `0` `sqlite_stat%`，以可移植 BLOB `vec_embeddings` 取代 `vec_items`；严守 `11` 个 `WireErrorCode`；`PULSE_SNAPSHOT_VERSION = 5`；`VALID_PULSE_ACTION_OPS.size = 20`；MCP 严守 `7` 工具且 `<= 6000` 字符并对齐 stdio/HTTP 深度一致；`TOP_LEVEL_HELP <= 30` 行；`SKILL.md` 严守 `<= 25` 行）——交付原子四面备份包（`admin backup --bundle`、`admin restore-verify` 与升级版 `examples/ops/backup.sh`）、SQLite 安全护栏与访问日志时间戳；引入编译期穷尽 `receipt`/`retired` 语义（`src/record-semantics.ts`）、`vec_embeddings` BLOB 向量扫描与 PKA 归档原语；打通 `.md`/`.txt` 附件正文索引、默认检索活跃授权后代海床、作用域 IDF、词项缺失诊断（`absentTerms`，后于 `v0.10.2` 演进为客观 `matchedTerms` + `absentTerms`）+ 自动有界历史线索兜底及可选本机 `llama-server` 混合向量；上线写入硬门禁（`decision` 必填 `--when`/`appliesWhen`、`receipt` 必填 `--about`/`--because` 锚点、保护人类所写决定/规矩不被 Agent 取代或停用）、`--retires` 无替代停用、人类专属 `admin reclassify`、`rec_` 双向 `referencedBy` 反查与 `admin doctor` 五项感知信号；同步修复 Studio 跨识界批复规矩导航失配与阅读器工具栏悬停串色两项实测缺陷，并补齐 `receipt` / `appliesWhen` / `retired` / `referencedBy` / 检索诊断栏等 `v0.10.0` 完整界面适配。
- **`v0.10.1`**：零迁移 Agent 原生字面/OR `grep`、弱命中尾部保留与摘要长度修正（保持 Schema `v19`：`34` 核心表 / `39` 核心索引 / `0` `sqlite_stat%`；严守 `11` 个 `WireErrorCode`；`PULSE_SNAPSHOT_VERSION = 5`；`VALID_PULSE_ACTION_OPS.size = 20`；MCP 严守 `7` 工具且 `<= 6000` 字符并对齐 stdio/HTTP 深度一致；`TOP_LEVEL_HELP <= 30` 行；`SKILL.md` 严守 `<= 25` 行）——修复 `search` 在存在强命中时丢弃弱线索尾部的问题并保持强优先精确分页（写入回显 `relatedActive` 保持纯强命中、`--sort recent` 始终暴露 `filteredWeakCount`）；修复附件/方法论/空白正文摘要的 `[shown/total chars]` 倒挂；并在 CLI（`meru-mind grep`）、HTTP（`GET /v1/grep`）与 MCP（`mind_search` `mode: "grep"`）三端上线零正则纯 JS 字面与 `|`/`\|` OR 全量扫描 `grep`，配备 100 行分块主键水化、整串预过滤、纯元数据 `--about` 可见性校验、与排序一致的 UTC+`id ASC` 扫描序、8ms 事件循环让出、扫描中实时令牌/策略/引用可见性重验、全扫海床 Pulse 隐私抑制、旧版服务端路由 404 失败关闭提示，以及同步更新的 25 行 `skills/meru-mind/SKILL.md`。
- **`v0.10.2`**：零迁移检索真实性、输出精简与可见对象别名桥接（保持 Schema `v19`：`34` 核心表 / `39` 核心索引 / `0` `sqlite_stat%`；严守 `11` 个 `WireErrorCode`；`PULSE_SNAPSHOT_VERSION = 5`；`VALID_PULSE_ACTION_OPS.size = 20`；MCP 严守 `7` 工具且 `<= 6000` 字符并对齐 stdio/HTTP 深度一致；`TOP_LEVEL_HELP <= 30` 行；`SKILL.md` 严守 `<= 25` 行）——新增同对象 24h 活跃兄弟条目写入回显（含 `--supersedes` 写入）与安全 `--retires <old> --because <new>` 提示、修复 `unlinkedBodyMentions` 误报已停用 ID 并在 `admin doctor` 新增建议级 `partial_supersede_suspects`（`info`）；将 `includeDescendantSeabed` 改为三态并在精确 `show sea_<id>` / `show att_<id>` 默认开启授权后代海床读取（严守 `scopeCeiling`、`@mount`、`secret`、撤回与显式 `false`，`show <realm>`/`show <object>` 保持默认 `false`）；将 `search`/`grep`/`ls` 规矩页脚 `digest` 收口为严格主作用域不变（命中条目的额外对象规矩以 `fromHitObject: true` 独立返回，永不被主 `--if-rules-changed` 折叠）；在 CLI/JSON/MCP/Studio 全链路移除误导性强弱分层，改以可见域客观 `matchedTerms`（`docCount`）+ `absentTerms` 呈现，修正 `SKILL.md` `--sort recent` 指引并明确 `grep` 两大实证角色（证伪无命中 + 精确/OR 扫描）；落地 Option 1A 安全优先精简（`show <object>` 继承墙规缩为单行摘要、对象级规矩保全文；`search` 省略冗余 `active` 与匹配 `--in` 的识界标签及第 6–10 条摘要）；新增检索期可见 `object_aliases` 桥接（`search`）与不展开别名提示（`grep`）、`object create` 可重复 `--alias` 与别名优先 `--about` 报错提示（20 条 3 臂离线口语微实验 `Gate 1b` 结论为 `REJECT`，不引入写期口语摘要膨胀）。
- **`v0.10.3`**：零迁移安全闭包、检索精准度与读期对象发现升级（保持 Schema `v19`：`34` 核心表 / `39` 核心索引 / `0` `sqlite_stat%`；严守 `11` 个 `WireErrorCode`；`PULSE_SNAPSHOT_VERSION = 5`；`VALID_PULSE_ACTION_OPS.size = 20`；MCP 严守 `7` 工具且 `<= 6000` 字符并对齐 stdio/HTTP 深度一致；`TOP_LEVEL_HELP <= 30` 行；`SKILL.md` 严守 `<= 25` 行）——统一全层蒸馏卡片源码可见性闭包（`canSeeDistillation` 覆盖全部 8 类蒸馏层、检索前 IDF/封顶过滤及 Studio Pulse Cookie 游标）；扩展 `card_object` 新鲜度至活跃 `finding` 增删/取代/停用追踪；上线 2B Agent 跨识界可见重名对象守卫（保留人类显式 `--in` 建多域同名对象，零隐藏域神谕）；修复 FTS5 候选池稀有词被挤掉、中文否定词（`没有`）被误删、`resultsCapped` 计账与 Top-K 来源多样性，并将可见对象桥接扩展至多词/连字符规范对象名（`is_name = 1`）；并在 `show <object>` 新增零维护读期派生 `relatedMentions`（最多 5 条未绑定高价值提及，遵守 `about_explicit_none = 0`、90 天/5000/4000 字/`>200` 护栏并显式记录 `skippedAmbiguousAliases`，严格隔离 `entry_objects`/规矩/现行决定/`digest`/正式计数，完整保留 `ls --mentions` 未归位语义）与跨识界活跃实证 `crossRealmEvidence`（最多 5 个其他可见识界，零不可见域神谕）。
- **`v0.10.4`**：零迁移线性安全 RE2JS 正则 `grep`、单按需 Worker 隔离、最终页二次水化、确定性召回精准度与任务治理模板（保持 Schema `v19`：`34` 核心表 / `39` 核心索引 / `0` `sqlite_stat%`；严守 `11` 个 `WireErrorCode`；`PULSE_SNAPSHOT_VERSION = 5`；`VALID_PULSE_ACTION_OPS.size = 20`；MCP 严守 `7` 工具且 `<= 6000` 字符并对齐 stdio/HTTP 深度一致；`TOP_LEVEL_HELP <= 30` 行；`SKILL.md` 严守 `<= 25` 行；精确固定 `re2js@2.13.1`）——默认 `grep` 升级为受限线性时间 RE2 正则（`dialect: "re2-v1"`，`-F`/`--literal` 为固定串 `fixed-v1`，新增 `-s`/`--case-sensitive`，`\|` 匹配字面管道，支持前置 `(?i)`/`(?-i)`，全分支编译前 AST 与 `programSize() <= 512` 预算校验，非法或过宽正则严格返回 `INVALID_INPUT` 并附 `-F` 提示、绝不静默降级，支持 Unicode 可证明必含字面量预过滤与安全纯字面量快路径、精确 UTF-16 偏移映射、`<= 160` 码点长跨度首尾双窗口摘录、仅对 AST 可证明独立字面量生成并正确转义的 `aliasHints`）；通过单个按需启动纯 ESM Worker（`dist/engine/grep-worker.mjs`）实现事件循环隔离、公平批轮转、字节与行数双预算（`<= 512 KiB`、`<= 4,096` 行）、全链路统一 `AbortSignal` 取消、空闲 `.unref()` 及时退出与失败关闭；落地 Option B 轻量候选描述符（`lineHash` 校验 + 延迟至最终页的 NFKC 偏移映射）+ 按描述符精确附件 ID 二次水化并在末段 `S0 == S1` 事务内原子校验快照一致性（配套共享首屏重试预算、`g2:` 方言绑定游标与 `RemoteMindSurface` 旧服务端方言守卫）；同步在 `search` 落地 P0 对象链接召回与评分解耦（突破最新 200 条上限）及 P1a 两轮共享 `<= 128` 稀有词预算回收（全链路保持零隐藏域差异隔离）；并交付官方 `1 + 1 + N` 外部任务治理模板（`examples/task-governance/`）。

## 开源协议

MIT
