# 生效范围：接入，而不是配置

> 状态：**已实现，随 0.2.1 落地**（`src/activate.ts` + 两个常驻工具；本文与代码同源，验收结果见最后一节）。
> 一句话：**全局开关交给平台（关掉组合包），范围开关交给仓库（`.dsh-evergreen/activation.json`）。**

## 决定

1. **新工作区要先"接入"，接入是一次对话。** 装好插件 ≠ 每个仓库都在记。用户在想用的工作区里说一句
   （"给这个项目开一份项目记忆"），模型调 `evergreen_activate`，此后这个工作区的每条会话才带上全部工具。
   想停就在同一个工作区说"这里别再记了"。
2. **事实源只有工作区文件**：`.dsh-evergreen/activation.json`。不再有 profile 级的路径列表。
3. **不做 GUI 配置页**（`dsh.client` 浏览器半侧、`plugins.bundle.config` 都不做）。状态可查 = `evergreen_status`，
   以及 `cat .dsh-evergreen/activation.json`。

这三条合起来把"默认姿态"的难题吃掉了：**未接入的工作区没有工具、没有拦截、没有 footprint；已接入的工作区里
拦截正是用户明确要的东西。** 于是原先设想的"零领域时 gate 要不要放行"不必改——`gate.ts` 一行不动。

## 0.2.0 那套为什么不通

| 问题 | 位置 | 后果 |
|---|---|---|
| 默认全开 + 零领域时**每次**写入都被拦成提案 | `src/gate.ts:105` | 任何普通仓库一开就恼人，逼用户先去找"排除列表" |
| 只有精确路径相等，无子树语义 | `src/enabled.ts:23` | 父目录不覆盖 worktree；DSH 的 workspace 注册表以 `realpath` 为唯一规范，我们只 `path.resolve`，软链接下必然对不上 |
| `[]` = 一个都不开，省略 = 全开，再加 `["*"]` 与已弃用的 `workspaces` | `src/types.ts:31`–`51` | 三层心智模型；任何"清空列表"的操作都会静默全局关闭 |
| 停用不干净 | `README.md:341`、`:344` | 生成的 `AGENTS.local.md` 继续被 DSH 注入（要人手删）；已排的 dream 继续被唤醒 |
| 停用后模型完全隐身 | `src/tools.ts:46` | 用户没法让 AI"在这个仓库别记"，因为这里根本没有 evergreen 可说 |
| 开关是 per-profile-per-machine 绝对路径，状态是 per-workspace 文件 | 全局 | 换机器、换 profile、挂载点变了，全部重写 |

`docs/` 里此前对这件事一个字都没有；MARKET 里唯一诚实的那句是"给写代码的人一句实话：默认它会把你没登记过的
位置（包括代码）拦成提案"——新模型下这段直接删掉。

## 事实源：一个文件

```json
{ "enabled": false, "at": "2026-12-26T10:40:00+08:00", "note": "第三方仓库，别写脏" }
```

| 磁盘状态 | 判定 |
|---|---|
| `.dsh-evergreen/` 不存在，或其中没有 `activation.json` | **未接入**：只注册 `evergreen_status` / `evergreen_activate` |
| `enabled: true` | 已接入：全部工具 + hint / gate / history / change recorder 生效 |
| `enabled: false` | 已停用：同上未接入，但保留全部知识，`note` 会回显给用户 |
| 没有标记，但 `domains.json` 里有领域，且**没有任何"真的在用"的本地证据**（只提交了 `docs/`、或整个目录拷过来） | 判定未接入，**但 `evergreen_status` 必须说**："检测到已有 N 个领域，要接入吗"——绝不能静默当成空仓库。若确实有本地证据，则属于下面「迁移」的那条：自动补标记，不让它变哑 |

要点：**不引入第二个互斥标记**（不要 `ENABLED`/`DISABLED` 两个文件）；停用只翻标记，不删任何东西。
`activation.json` 不是知识文件，不参与 `isKnowledgeFile` / 变更记录 / 领域覆盖。
同样不参与覆盖与变更记录的还有收起来的清单 `.dsh-evergreen/AGENTS.local.md.disabled`。

## 工具面

| 常驻（任何工作区） | 作用 |
|---|---|
| `evergreen_status` | 只读。报告 未接入 / 已接入(N 个领域，M 份文档) / 已停用(原因)，并给出下一步该说什么 |
| `evergreen_activate` | 翻标记：`{ enabled: true \| false, note? }`。接入时建目录；**返回文案必须教下一步**（"先说：把 X 开成一个领域"），因为用户面对空目录是真的不知道干什么 |

其余全部工具与四类钩子的注册条件，从"路径在列表里"改成"这里已接入"。两个常驻 schema 的 token 成本可忽略，
而它们是"通过跟 AI 的对话初始化"唯一可能的入口。

## 边界（要写进文档的诚实部分）

- **只读工作区不支持接入**：标记写不进去，知识也写不进去。给一条明确的拒绝话术，不留 profile 兜底——留了就等于
  有第二个事实源。
- **`activation.json` 默认建议随仓库提交**：这份意图对协作者有用，clone 到别的机器仍然生效。若它只是个人偏好，
  把 `.dsh-evergreen/activation.json` 单独加进 `.gitignore`（README/MARKET 的常见问题里给这一行）。
- **`disabledWorkspaces` 那种"这台机器上全部别开"的需求**：正确答案是关掉组合包本身——那是平台唯一存在、
  也最显眼的开关。插件不再自带总闸。
- 同一目录被两个 profile 打开：判定一致（只看文件），不再有"一个 profile 开、另一个关"的分裂状态。

## 停用时收回自己的产物

1. 生成的 `AGENTS.local.md` 改名收进 `.dsh-evergreen/AGENTS.local.md.disabled`，接入时放回原位；
   若该文件不是插件生成的（用户自己写的），只提示、不动它。
2. 该工作区的 dream schedule 置为 paused（`schedule_edit active: false`），接入时 resume。
   这条必须做：否则"停用了还被叫醒"是新模型里唯一还会咬人的地方。
3. `.dsh-evergreen/` 其余内容一律不动（与今天一致）。

## 迁移

原则：**已经在用的工作区不能因为升级而变哑；只在共享过来的知识前面，才要求一句接入。**

因此迁移是**惰性、按工作区**的，在读取标记发现"没有标记"时顺带完成（不枚举 profile 里的路径，
也不额外扫盘）。判定用「有没有真的在用过的证据」：

```ts
// src/activate.ts —— 任一即是证据
dream.json / changes.jsonl / AGENTS.local.md.disabled 存在
|| 根目录 AGENTS.local.md 以插件的生成标记开头
```

为什么 `domains.json` 本身不算证据：它可能只是被 `git clone` 带过来的。共享一个项目 ≠ 授权它开始记；
而"我这条机器上跑了很久"是一定发生的。有了这条区分，两个方向都不会出错：老用户不丢现场，
新克隆的仓库仍然只被一句话叫醒（`evergreen_status` 会点名"检测到已有 N 个领域"）。

| 旧策略在这个工作区的判定 | 这里的磁盘状态 | 迁移结果 |
|---|---|---|
| 生效（省略键 = 全部生效；或被 `enabledWorkspaces` / 旧 `workspaces` 白名单列出） | 有上面说的**任一使用证据** | 写 `{ "enabled": true, "note": MIGRATION_NOTE }` —— 行为不变 |
| 生效 | 只有知识，或什么都没有 | **不写**：这正是新的"先接入"姿态，`evergreen_status` 会点名已有的领域 |
| 不生效（`disabledWorkspaces` 命中，或不在白名单里） | 任意 | **不写**：没有标记本来就等价于停用 |

- 旧语义的判定沿用 `resolveWorkspaceActivation`（搬进 `activate.ts`，`enabled.ts` 转出以兼容旧引用）
  跑最后一次，之后不再参与任何决策；键的 `realpath` / `[]` vs 省略 缺陷都不修——它们不再决定任何事。
- **三个键暂时留在 schema 里当"已弃用、只读一次"**：DSH 的 loader 会校验 config，直接删会让老 profile
  报配置错。等一个 minor 再摘掉，摘掉时在 CHANGELOG 里点名。
- **空列表不算策略。** schemastery 会把省略的数组补成 `[]`，所以 `!== undefined` 判断"有没有配过"是错的——
  那样一来所有没配过的老安装都会被读成"一个都不启用"，正好是这条设计要防的事。因此
  `legacyScopePolicy()` 把三个键里的空数组一律当作没配，返回 `undefined`（= 旧的"全部生效"）。
  代价写在这里：故意写 `enabledWorkspaces: []` 的人，升级后本地有使用痕迹的工作区会变成接入状态——
  一句「这个项目别再记了」即可，方向是可见的、可逆的。

## 落地情况（0.2.1）

| 文件 | 实际改动 |
|---|---|
| 新 `src/activate.ts` | `ActivationRecord`、标记的同步读（`stat` + 按 mtime+size 缓存解析结果）、`writeActivation`（原子写；**停用一处从没落盘的目录时不建目录**）、`importLegacy` 一次性导入、`parkOverlay` / `restoreOverlay`、`setDreamToggle` / `toggleDreamTask` 的交接点、`resolveWorkspaceActivation` 与 `workspaceEnabled`（只为那一次导入服务） |
| `src/enabled.ts` | 只剩接缝：`workspacePathOfAgent`、`isWorkspaceEnabled(ws)`、`enabledForAgent(agent)`，判定全部转给 `activate.ts`。第二参数（config）已去掉，调用点同步简化 |
| `src/types.ts` | `EvergreenConfig` 去掉三个列表键；`EvergreenConfigInput` 保留它们并标 `@deprecated` |
| `src/index.ts` | 三个键留在 `Config`（描述写明"只参与一次迁移"），并把旧语义交给 `setLegacyActivation`；没带任何旧键时传 `undefined` = 旧默认"全部生效" |
| `src/tools.ts` | 两个常驻工具 `evergreen_status` / `evergreen_activate` 在最前，**不带 `when`**；其余全部带 `when = enabledForAgent(agent)`；`registerTools(ctx)` 不再收 config |
| `src/dream.ts` | 新增 `setDreamTaskActive(ctx, ws, active)`（view→edit `patch.active`，带 `expectedUpdatedAt` 的一次重试；`ended` 不重开；无记录不动作），并在 `ctx.inject(['schedule'])` 里把 toggle 交出去 |
| `src/index-gen.ts` | 导出 `OVERLAY_MARKER`——"这个文件是我们生成的"是收/放唯一敢动手的依据 |
| `src/hooks.ts` / `changes.ts` / `teams.ts` | 同一判定换实现 |
| `src/time.ts` | `localIso()`：标记里的 `at` 用带时区的本地时间，跟人写的一致 |

## 验收清单

`node --test test/` = 42 项全过。标注 = 这条是被哪一种证据覆盖的。

- [x] 没有标记 = 不生效；`writeActivation(true)` → 生效；`writeActivation(false, note)` → 不生效且 `note` 读得回来，
      知识文件一个没动。**（unit：`activation: the marker is the only fact…`）**
- [x] 停用一处从没落盘的目录**不会**建出 `.dsh-evergreen/`。**（unit，同上最后一句）**
- [x] 导入：有使用证据 + 旧策略生效 → 补 `enabled:true` 与 `MIGRATION_NOTE`；只有知识（`domains.json` + `docs/`）
      → 不生效、不写标记；旧白名单排除 → 不写；旧白名单点名 → 补上。**（unit：`the one-time import…`）**
- [x] 收回/放回清单：生成的被移到 `.dsh-evergreen/AGENTS.local.md.disabled` 并能放回；
      你自己写的两个方向都不动；没收过时放回是安静无话。**（unit：`deactivating takes back the generated overlay…`）**
- [x] 整理任务：停用 → `edit({active:false})` 带 `expectedUpdatedAt`；接回来 → `active:true`；
      已经是目标状态就不写；没有 dream 记录的工作区不发明任务。**（unit：stateful schedule stub）**
- [x] 只读工作区：`writeActivation` 抛错、不写任何文件；工具把它翻成一句"范围只记在这里，不放别处"。
      **（unit：`a workspace that cannot hold the marker…` + `src/tools.ts`）**
- [x] 空列表不是策略：`{}` 与 `[]` 都读作"没配过"，真实名单才被尊重。**（unit：`an omitted or empty list…`）**
- [x] 三个旧键仍在 schema（`Config.dict` 里能看到），旧 profile 与空 profile 都 `issues: null`。
      **（用 schemastery 的 Standard Schema 直接跑过）**
- [x] "只注册 2 个不带条件的工具"、其余全部带 `when`、`when` 随标记翻转、接入/停用的返回文案、
      停用后清单不在根目录、重新接入会重建清单：**桩宿主跑过**（`the host sees two resident tools…`）。
- [ ] 剩下的那一半——"下一条会话真的带上全部工具"、"接入后未覆盖的写入变成提案"——是 `when` 与
      `hooks` 在真实宿主里的行为，代码是同一判定，但**要在升级后的 profile 里人肉走一遍**：
      先 `evergreen_status`，再接入，再让它写一次没登记的位置。

## 文档同步（**已改完**，实现必须与这些文案对齐）

> 代码与这些文案同源（0.2.1）。下面记的是当初改了哪些位置，以后动范围逻辑时按同一批地方一起改。

- `MARKET.zh.md` / `MARKET.md`：`第一次怎么用` 加"第 0 步：先接入"；**删掉**"给写代码的人一句实话…拦成提案"整段；
  `它会往你的文件夹里写什么` 加 `activation.json`；常见问题里补"怎么彻底不用它 / 只想在这个仓库停 / `.gitignore` 那一行"；
  `你会不会需要它` 里"只在你打开的那一个工作区生效"改成"只在你接入过的那一个工作区生效"。
- `README.*`：`按工作区启用` 一节改写为 `接入与停用`；配置表删三键；磁盘结构加 `activation.json`；工具表加两行并标注常驻；
  边界补"只读工作区"；docs map 加本页。
- `CHANGELOG.md`：`## Unreleased` 已写好 Added / Changed / Removed / Upgrade notes。

实际落地时的两处偏差（比原计划更好，已在文档里这么写）：第 0 步直接编进「第一次怎么用」的编号列表第 1 条，
而不是单列；迁移从"启动时导入 profile 列表"改成**惰性、按工作区**（见上一节），因为升级绝不能让正在用的工作区变哑。
