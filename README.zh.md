# dsh-evergreen（常青）

**让同一工作区的每个 session，始终在同一页上。**

给 DeepSeek Harness 的工作区一层共享的、按区域组织的知识：写到没被命名的区域会转成提案而不是悄悄落盘，
每一步前给一行新鲜度提示，外加一条定时启动的梦 session。没有账本、没有独立记忆层、不依赖审批，也没有所有者模型。

中文 | [English](README.md)

---

## 为什么

一个工作区里会跑很多 session：交互的、定时的、派生的。它们各自带着自己的上下文，于是同一个事实
被记住三遍、一份状态被改乱两次、一次协作在会话结束时消失。

dsh-evergreen 给工作区一层共享底座：

- **领域（区域）就是一组命名路径**：这块知识覆盖哪些文件。任何 session 遇到新区域就开一个；
  没有 owner 字段要填；
- **写入**：被覆盖的路径直接、原子落盘；没被任何区域覆盖的路径变成可审阅的**提案**，
  既不失败，也不弹审批；
- **新鲜度**：下一步开始前，用一行提示点名"你读过、现在已变"的文件；
- **梦**：不过是一条挂了周期任务的 workspace session：合并重复领域、归并事实、归档、重建索引、
  写 `dreams.md`，每次全新、预算有界。

## 安装

要求 DSH **0.2.3-alpha.2 或更新**（更早的版本不支持），Node ≥ 20。

```bash
# 插件市场安装，或直接：
dsh plugin --profile web add dsh-evergreen
```

`dsh plugin add` 会把 bundle 追加进 profile 的 `dsh.profile.bundles`；重启宿主
（`dsh web` 或 DSH Desktop）让新 profile 生效。

确认已挂载：

```bash
dsh --profile web --dump-config | grep dsh-evergreen
```

## 快速开始

在已经在用的工作区里，遇到一块区域就开一个：

```text
调用 evergreen_open_domain：name="托管主机"，paths=["HOSTS.md"]
调用 evergreen_open_domain：name="推理栈"，paths=["INFERENCE_STACK.md", "docs/inference"]
调用 evergreen_open_domain：name="NAS 与访问通道"，paths=["NAS.md", "NAS_OPENAPI.md"]
```

名字必填，也是之后所有工具用的句柄：模型判断"这块区域是否已经存在"时读的就是它，
所以要用能说明这块知识的词，没有 id。开一条已经被覆盖的路径会直接复用现有领域；新开时会列出
相近领域，发现重复可以直接合并。这会写入 `.dsh/memory/domains.json` 并生成
`.dsh/memory/index.md`。之后：

- 写 `HOSTS.md` 或 `docs/inference/` 下的文件：直接成功；
- 写 `notes/scratch.md`：调用被拒绝，但内容已存成 `.dsh/memory/proposals/` 下的提案；如果这是长期区域，
  提示里会让你先开领域；
- 读过某个文件、它又被别处改动：下一步前出现
  `[常青] HOSTS.md 已在 11:07 更新；需要最新内容请重读。`；
- `evergreen_dream` 排定周期归并 session。

## 工作方式

### 四层

| 层 | 位置 | 时机 | 谁写 |
|---|---|---|---|
| 指令 | `AGENTS.md` | 每一步 | 人；插件只读 |
| 领域知识 | 领域路径下的 Markdown | 按需 | 覆盖内直写，覆盖外转提案 |
| 历史 | `.dsh/memory/history/<area>.md` | 不主动加载 | 只追加，一次写入一行 |
| 归档 | `.dsh/memory/archive/` | 仅恢复时 | 移入，不删除 |

优先级：指令 > 领域 > 历史。**刻意不设独立记忆层**——`AGENTS.md` 就是常驻指令通道。

### 覆盖与提案

一个文件落在某个领域的路径之下，就算被覆盖。覆盖只是命名边界，不是权限：任何 session 都能开领域。
插件只要求 session **给要写的地方起个名字**。

| 工具 | 已覆盖 | 未覆盖 / `AGENTS.md` |
|---|---|---|
| `write`、`edit` | 原子直写 | 存为提案，调用被拒绝并给出提案 id |
| `apply_patch` | 直接落盘 | 每个涉及文件一条提案 |
| `bash`、手工编辑 | 允许 | 不拦截——已知缺口，不是安全边界 |

`evergreen_apply_proposal` 用来应用待审提案。目标仍未覆盖时默认拒绝；`force: true` 表示一次明确的
越权落盘。提案是普通 JSON + Markdown，人可以读、改、删。

### 新鲜度提示

- 每个 session 一个读集合：每次 `read` 成功后记录 `路径 → mtime`；
- 每步开始前比对；报过的文件从集合里移除，同一处变化每个 session **只提示一次**；
- 一行、≤ 120 字符、最多三个文件名、不带 diff、不带内容；
- 本 session 自己的 `write`/`edit`/`apply_patch` 不会触发自己的提示。

### 领域：开、合、退役

任何 session 都能开领域；没有 owner、没有指派。重复和重叠是允许的——梦会清理。

- `evergreen_open_domain` — 开路径；传已有名字表示把路径并进该领域；
- `evergreen_merge_domains` — 把一到多个领域并进目标：路径取并集，历史以 `## 合并自 <name>` 追加、
  源历史归档，重建索引；
- `evergreen_rename_domain` — 改名字，历史文件跟着改；
- `evergreen_remove_domain` — 退役领域，文档原地保留、历史归档。

不再有 `writeScopes` / `owner` 的拆分：一个领域的 `paths` 既是索引范围，也是写入覆盖范围。
完整判据见 [docs/DOMAINS.md](docs/DOMAINS.md)。

### 梦

`evergreen_dream` 创建（或更新）**一个** Schedule 任务，`target: new`，每次触发都在同一工作区
新开一条 session。提示词自包含、有预算：

- 浅睡：≤ 3 分钟、≤ 50 条目；深睡：≤ 15 分钟、≤ 200 条目；
- **合并领域**：重叠的、重复的、只剩一两个文件且没有独立职责的；改掉说不清的名字；退役废弃的；
- 把 `.dsh/memory/unfiled/` 归并进领域文档（先领域、后指令，指令层只出提案）；
- 归档过期项（不删除）、重建索引；
- 覆盖写 `.dsh/memory/dreams.md`，只留最新梦报。

> 梦需要能创建 Session 的宿主。Web 宿主可以；headless 一次性宿主不行，此时
> `evergreen_dream` 会明确报错，不会留下坏任务。

### Teams

Team 任务的 `writeScopes` 按设计只是建议。dsh-evergreen 读取它并：

- 报告每个任务写权属于哪个领域、哪些写权没有对应领域（`evergreen_teams`）；
- 写目标被**别人的未完成任务**占用时，视为无法命名，转提案并在原因里点名该任务。

不引入新的任务概念：任务、依赖、归属仍然在 `@deepseek-ai/dsh-agent-team`。

## 工具

| 工具 | 用途 |
|---|---|
| `evergreen_open_domain` | 开/命名领域（同名并路径，全覆盖复用） |
| `evergreen_domains` | 列出领域及其路径 |
| `evergreen_index` | 重建 `.dsh/memory/index.md` |
| `evergreen_merge_domains` | 合并领域（路径并集、历史合并） |
| `evergreen_rename_domain` | 领域改名（历史跟随） |
| `evergreen_remove_domain` | 退役领域（文档保留、历史归档） |
| `evergreen_proposals` | 列出待审/已应用提案 |
| `evergreen_apply_proposal` | 应用提案（`force` 用于明确落盘） |
| `evergreen_history` | 给领域历史追加一行说明 |
| `evergreen_teams` | 把 Team `writeScopes` 对齐到领域 |
| `evergreen_dream` | 排定/更新梦 session |

## 磁盘状态

```text
<workspace>/.dsh/memory/
├── domains.json     # 注册表：name / paths
├── index.md         # 生成物，不要手改
├── dream.json       # 本工作区唯一的梦任务
├── dreams.md        # 最新梦报（每次覆盖）
├── history/<name>.md # 只追加
├── history/archive/ # 合并/改名/移除后的历史
├── proposals/       # 每条被拦截的写入：<id>.json + <id>.md
├── unfiled/         # 一事实一文件，等梦归并
└── archive/         # 从领域文档移出，永不删除
```

状态以 workspace 为单位：另一个工作区不读、不写这里；迁移就是复制目录。0.1.x 写下的注册表
（`roots` / `writeScopes` / `owner`）会被读成 `paths`，并在下次变更时重写。

## 配置

| 键 | 默认 | 含义 |
|---|---|---|
| `hintEnabled` | `true` | 每步前的一行新鲜度提示 |
| `gateEnabled` | `true` | 未覆盖写入转提案 |
| `historyEnabled` | `true` | 覆盖内写入成功后追加历史行 |

```yaml
- id: dsh-evergreen
  config:
    hintEnabled: true
    gateEnabled: true
    historyEnabled: true
```

## 边界

- **协作层，不是安全层**：`bash` 与手工编辑绕过检查，任何 session 也都能开领域；命名是协作动作，
  不是授权；
- **只管工作区内**：工作区外的路径不受检查；
- **无账本、无重放、无审计**：文档即事实源，session 日志即审计线索；
- **无裁决**：新事实覆盖旧事实，历史层保留时间戳；
- **梦依赖能创建 session 的宿主**；
- **Team 写权只是建议**：重叠产生提案，不是锁。
- **`apply_patch` 提案只记录、不重放**：需要人工审阅后手工应用；只有 `write` / `edit` 提案能由工具应用。

## 开发

```bash
pnpm install
pnpm build
node --test test/
```

P0–P3 的验收跑法（headless 测试 profile）见 `docs/PLAN.md`，验收对象是一份真实笔记工作区的副本。

## 许可

MIT
