# 领域的创建、合并与退役

> 领域不是目录的别名，是**知识所有权**的边界：谁负责、哪些文档总是一起读/一起改、写权落在哪。
> 本文回答两件事：什么时候建、什么时候合；以及具体怎么操作。

## 一、什么时候创建一个领域

同时满足下面几条才值得建：

1. **有一个能拍板的 owner**。领域出问题找谁，是明确的。
2. **这组文档总被当成一个整体**：读者查一件事会连着看它们，写者改一处往往要改另一处。
3. **根路径稳定**。是长期存在的知识，不是一次任务的产物。
4. **写权能划清**，且不与现有领域重叠（工具会强制拒绝重叠）。
5. **名字是业务名**：`hosts`、`nas`、`inference`、`video_dairy`；不是 `docs`、`md`、`misc` 这种技术分层。

典型信号：你在 `AGENTS.md` 的索引表里已经为它单独写了一行，并且这一行有独立的更新节奏。

### 不该建的情况

- 一个文件一个领域——领域是边界，不是标签；
- 按目录机械切分（`docs/` 一个、`notes/` 一个），但读者从不分开看；
- 临时任务、一次性调研——放 `unfiled/`，等梦归并；
- **为了"让 agent 能写这里"而建域**——这是自扩权，不是建模。

## 二、怎么创建

```text
evergreen_register_domain(
  id="inference",
  owner="clarityai",
  roots=["INFERENCE_STACK.md", "HARDWARE_CONSTRAINTS.md", "docs/inference"],
  writeScopes=["INFERENCE_STACK.md", "HARDWARE_CONSTRAINTS.md", "docs/inference"],
)
```

- `roots` 是知识范围（索引会列这些路径下的 Markdown，最多两层）；
- `writeScopes` 省略时等于 `roots`；写权必须与其他领域**互不重叠**，否则注册被拒并指出冲突方；
- 注册即重建索引；之后该域内的写入直接落盘，域外写入变提案；
- 更新同一个 id 就是改领域（改 roots/写权/owner），不会产生第二个域。

谁发起：**人明确要求**时由 agent 调用；agent 自己发现"这里该有个域"时，先说清楚理由让用户拍板，
不要静默扩权。门禁是协作层，不是安全层——真要防自扩权，用 DSH 的权限预设限制这个工具。

## 三、什么时候合并

满足任意两条通常就该合并：

1. **owner 相同**，且两边都找不到第二个人会独立维护；
2. **读者总是同时读**：查 A 的时候一定要翻 B；
3. **写者总是成对修改**：改 A 的同一件事必然要改 B；
4. **一方的 roots 是另一方的子集**，或者写权已经无法在不重叠的前提下分开；
5. **两个域都很小**（各 1–2 篇）且主题相同，名字上的区分已经名存实亡。

反例（不要合并）：

- owner 不同、更新节奏差一个数量级（如 `HISTORY.md` 和 `HOSTS.md`）；
- 合并后写权会覆盖半个工作区，失去"越权转提案"的意义；
- 只是为了少一个领域名。

## 四、怎么合并

```text
evergreen_merge_domains(into="hosts", from=["nas", "nas_openapi"])
```

它做的事：

- 注册表：`roots`、`writeScopes`、`exceptions` 取并集；`from` 从注册表移除；保留 `into` 的 owner 与 driveMode；
- 历史：`from` 的历史正文追加进 `into` 的历史（带 `## 合并自 <id>` 标记），源文件移入
  `.dsh/memory/history/archive/`；
- 索引：重建；
- 冲突检查：并集后的写权若与**第三个**领域重叠，合并被拒，什么都不改。

它不做的事：

- **不移动、不删除任何文档**——roots 只是路径集合，文档留在原地；
- 不改 owner（若 `from` 的 owner 不同，输出会提醒）；
- 不重写提案（提案记录的是路径，合并后自然按新域判定）；
- 不碰 Team 任务（写权是 advisory，合并后用 `evergreen_teams` 复核对齐）。

合并后检查清单：

1. `evergreen_domains` 里只剩目标域，写权无重叠警告；
2. `index.md` 的 docs 列包含原来的两批文档；
3. `history/<into>.md` 出现 `## 合并自 ...`；
4. 之前 pending 的提案，目标路径现在落在新写权内，可以直接 `evergreen_apply_proposal`。

## 五、拆分

工具没有单独的 split，因为拆分 = **先缩小旧域，再建新域**：

1. `evergreen_register_domain(id="old", roots=[剩余部分], writeScopes=[剩余部分])`——先缩，避免写权重叠；
2. `evergreen_register_domain(id="new", roots=[拆出部分], ...)`；
3. 历史行仍留在旧域；需要在新域交代来龙去脉时，用 `evergreen_history(domain="new", note="从 old 拆出：...")`。

## 六、改名与退役

- **改名**：`evergreen_rename_domain(from="nas", to="nas_openapi")`——注册表与历史文件一起改名，
  旧历史归档一份；根路径与写权不变。
- **退役**：优先 `evergreen_merge_domains` 并进继任者；确属废弃才
  `evergreen_remove_domain(id="...")`——文档原地保留（从此不再受该域写权保护），历史归档。

## 七、一个可用的判据

> **如果一个新 session 进来，能否用一句话说清"这个域归谁、管哪些文件、写哪里"？**
> 说不清就是还没到建域的时候；两个域要用两句话才能区分，就是该合并了。

以 `~/ops` 为例：`hosts` / `nas` / `inference` / `monitoring` / `video_dairy` / `dsh` /
`wireguard` / `ops_history` 各自有独立 owner 视角、独立更新节奏，所以不合并；
如果哪天 `NAS_OPENAPI.md` 不再是独立主题、只是 `NAS.md` 的一节，就把它并进 `nas`。
