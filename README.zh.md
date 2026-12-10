# dsh-evergreen（常青）

**让同一工作区的每个 session，始终在同一页上。**

给 DeepSeek Harness 的工作区一层共享的、按领域归属的知识：越权写入自动转提案而不是悄悄落盘，
每一步前给一行新鲜度提示，外加一条定时启动的梦 session。没有账本、没有独立记忆层、不依赖审批弹窗。

中文 | [English](README.md)

---

## 为什么

一个工作区里会跑很多 session：交互的、定时的、派生的。它们各自带着自己的上下文，于是同一个事实
被记住三遍、一份状态被改乱两次、一次协作在会话结束时消失。

dsh-evergreen 给工作区一层共享底座：

- **领域**拥有知识：一个领域 = 一组路径（或文件）+ 归属 + 写权；
- **写入**：领域写权内直接、原子落盘；写权之外变成可审阅的**提案**，既不失败，也不弹审批；
- **新鲜度**：只在真正需要的时候校验——下一步开始前，用一行提示点名"你读过、现在已变"的文件；
- **梦**：不过是一条挂了周期任务的 workspace session：归并、归档、重建索引、写 `dreams.md`，
  每次全新、预算有界。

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

在已经在用的工作区里，让 agent 注册领域：

```text
调用 evergreen_register_domain：
  id="hosts", owner="you", roots=["HOSTS.md"], writeScopes=["HOSTS.md"]
调用 evergreen_register_domain：
  id="inference", owner="you", roots=["INFERENCE_STACK.md", "docs/inference"]
```

这会写入 `.dsh/memory/domains.json` 并生成 `.dsh/memory/index.md`。之后：

- 写 `HOSTS.md` 或 `docs/inference/` 下的文件：直接成功；
- 写 `notes/scratch.md`：调用被拒绝，但内容已存成 `.dsh/memory/proposals/` 下的提案，可审阅后应用；
- 读过某个文件、它又被别处改动：下一步前出现
  `[常青] HOSTS.md 已在 11:07 更新；需要最新内容请重读。`；
- `evergreen_dream` 排定周期归并 session。

## 工作方式

### 四层

| 层 | 位置 | 时机 | 谁写 |
|---|---|---|---|
| 指令 | `AGENTS.md` | 每一步 | 人；插件只读 |
| 领域知识 | 领域根下的 Markdown | 按需 | 写权内直写，写权外转提案 |
| 历史 | `.dsh/memory/history/<domain>.md` | 不主动加载 | 只追加，一次写入一行 |
| 归档 | `.dsh/memory/archive/` | 仅恢复时 | 移入，不删除 |

优先级：指令 > 领域 > 历史。**刻意不设独立记忆层**——`AGENTS.md` 就是常驻指令通道。

### 写路由

| 工具 | 写权内 | 写权外 |
|---|---|---|
| `write`、`edit` | 原子直写 | 存为提案，调用被拒绝并给出提案 id |
| `apply_patch` | 直接落盘 | 每个涉及文件一条提案 |
| `bash`、手工编辑 | 允许 | 不受门禁——这是已知缺口，不是安全边界 |

`evergreen_apply_proposal` 用来应用待审提案。目标仍不在任何领域写权内时它会拒绝；
`force: true` 表示一次明确的人工越权。提案是普通 JSON + Markdown，人可以读、改、删。

### 新鲜度提示

- 每个 session 一个读集合：每次 `read` 成功后记录 `路径 → mtime`；
- 每步开始前比对；报过的文件从集合里移除，所以同一处变化每个 session **只提示一次**；
- 一行、≤ 120 字符、最多三个文件名、不带 diff、不带内容；
- 本 session 自己的 `write`/`edit`/`apply_patch` 不会触发自己的提示。

### 领域的创建、合并与退役

写权保持**互斥**：新领域的写权与现有领域重叠时注册会被拒绝。生命周期操作只改注册表，
从不移动或删除文档：

- `evergreen_register_domain` — 新建或更新一个领域；
- `evergreen_merge_domains` — 把一个或多个领域并进另一个：根路径/写权取并集，历史以
  `## 合并自 <id>` 追加、源历史归档，重建索引；
- `evergreen_rename_domain` — 改 id，历史文件跟着改名；
- `evergreen_remove_domain` — 退役领域，文档原地保留、历史归档。

拆分 = 先缩小旧领域 roots，再注册新领域。完整判据（什么时候值得建、什么时候该合并、合并
做什么不做什么）见 [docs/DOMAINS.md](docs/DOMAINS.md)。

### 梦

`evergreen_dream` 创建（或更新）**一个** Schedule 任务，`target: new`，每次触发都在同一工作区
新开一条 session。它的提示词自包含、有预算：

- 浅睡：≤ 3 分钟、≤ 50 条目；深睡：≤ 15 分钟、≤ 200 条目；
- 把 `.dsh/memory/unfiled/` 归并进领域文档（先领域、后指令，指令层只出提案）；
- 归档过期项（不删除）、重建索引；
- 覆盖写 `.dsh/memory/dreams.md`，只留最新梦报。

> 梦需要能创建 Session 的宿主。Web 宿主可以；headless 一次性宿主不行，此时
> `evergreen_dream` 会明确报错，不会留下坏任务。

### Teams

Team 任务的 `writeScopes` 按设计只是建议。dsh-evergreen 读取它并：

- 报告每个任务写权属于哪个领域、哪些写权没有落在任何领域（`evergreen_teams`）；
- 写目标被**别人的未完成任务**占用时，视为越权，转提案并在原因里点名该任务。

不引入新的任务概念：任务、依赖、归属仍然在 `@deepseek-ai/dsh-agent-team`。

## 工具

| 工具 | 用途 |
|---|---|
| `evergreen_register_domain` | 新建/更新领域并重建索引 |
| `evergreen_domains` | 列出领域，标出本会话的 home 领域 |
| `evergreen_index` | 重建 `.dsh/memory/index.md` |
| `evergreen_merge_domains` | 合并领域（根路径/写权并集、历史合并） |
| `evergreen_rename_domain` | 领域改名（历史跟随） |
| `evergreen_remove_domain` | 退役领域（文档保留、历史归档） |
| `evergreen_proposals` | 列出待审/已应用提案 |
| `evergreen_apply_proposal` | 应用提案（`force` 用于人工确认的越权） |
| `evergreen_history` | 给领域历史追加一行说明 |
| `evergreen_teams` | 把 Team `writeScopes` 对齐到领域 |
| `evergreen_dream` | 排定/更新梦 session |

## 磁盘状态

```text
<workspace>/.dsh/memory/
├── domains.json     # 注册表：id / owner / roots / writeScopes / driveMode
├── index.md         # 生成物，不要手改
├── dream.json       # 本工作区唯一的梦任务
├── dreams.md        # 最新梦报（每次覆盖）
├── history/<id>.md  # 只追加
├── proposals/       # 每条被拦截的写入：<id>.json + <id>.md
├── unfiled/         # 一事实一文件，等梦归并
└── archive/         # 从领域文档移出，永不删除
```

状态以 workspace 为单位：另一个工作区不读、不写这里；迁移就是复制目录。

## 配置

| 键 | 默认 | 含义 |
|---|---|---|
| `hintEnabled` | `true` | 每步前的一行新鲜度提示 |
| `gateEnabled` | `true` | 越权写入转提案 |
| `historyEnabled` | `true` | 领域内写入成功后追加历史行 |

```yaml
- id: dsh-evergreen
  config:
    hintEnabled: true
    gateEnabled: true
    historyEnabled: true
```

## 边界

- **协作层，不是安全层**：`bash` 与手工编辑绕过门禁；
- **只管工作区内**：工作区外的路径不受门禁；
- **无账本、无重放、无审计**：文档即事实源，session 日志即审计线索；
- **无裁决**：新事实覆盖旧事实，历史层保留时间戳；
- **梦依赖能创建 session 的宿主**；
- **Team 写权只是建议**：重叠产生提案，不是锁。

## 开发

```bash
pnpm install
pnpm build
node --test test/
```

P0–P3 的验收跑法（headless 测试 profile）见 `docs/PLAN.md`，验收对象是一份真实笔记工作区的副本。

## 许可

MIT
