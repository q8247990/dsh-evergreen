# 领域：开、合、退役

> 领域**不是**所有权实体，没有 owner，也没有“知识归属”。它就是一组命名路径：
> 这块知识覆盖哪些文件、写哪里可以直落。任何 session 遇到新区域就开一个；梦定期把重复和重叠的合并掉。

## 开

```text
evergreen_open_domain(paths=["HOSTS.md"])
evergreen_open_domain(paths=["NAS.md", "NAS_OPENAPI.md"])
evergreen_open_domain(paths=["docs/inference"], id="inference")
```

规则：

- `paths` 是文件或目录（工作区相对）；目录覆盖其下所有内容，索引最多扫两层；
- 不传 `id` 时从第一个路径生成（`HOSTS.md` → `hosts`，`NAS_OPENAPI.md` → `nas-openapi`），
  重名自动加 `-2`；
- **已经被覆盖的路径不会重复开**：调用直接返回现有领域；
- 传一个已存在的 `id` 表示“把这些路径并进这个领域”。

什么时候开：你正要写一块还没有名字的地方，且它值得长期存在。不值得长期存在的写入，让它变成提案就好。

## 为什么会重复，以及怎么算

多个 session 并发、或两个人对同一块区域用了不同名字，都会产生重复或重叠。**这是允许的**：
覆盖判断只看“有没有领域覆盖”，历史记账取最长前缀（最具体的那个领域）。

重复不靠人去防，靠梦定期合并。

## 合

该合的信号（任意两条）：

1. 两个领域的路径互相包含或大量重叠；
2. 名字已经说不清区别（`nas` 和 `nas2`）；
3. 一个领域只剩一两个文件，且和另一个领域总是一起读、一起改；
4. 索引里同一批文档出现在两行。

```text
evergreen_merge_domains(into="nas", from=["nas2", "nas-openapi"])
```

做：

- 路径取并集，`from` 从注册表移除；
- `from` 的历史正文追加进目标（`## 合并自 <id>`），源历史移入 `history/archive/`；
- 重建索引。

不做：

- 不移动、不删除任何文档；
- 不改 id（要改用 `evergreen_rename_domain`）；
- 不碰提案（提案记的是路径，合并后按新领域判定）；
- 不碰 Team 任务（写权是 advisory，合并后用 `evergreen_teams` 复核）。

合后检查：`evergreen_domains` 里只剩目标；`index.md` 的 docs 列包含两批；目标历史出现“合并自”；
原先 pending 的提案现在能被覆盖，可直接 `evergreen_apply_proposal`。

## 改名

```text
evergreen_rename_domain(from="nas-openapi", to="nas")
```

注册表与历史文件一起改名，旧历史归档一份；路径不变。

## 拆与退役

- **退役**：`evergreen_remove_domain(id="...")`——从注册表移除，文档原地保留，历史归档。
- **拆**：现在没有单独的 split 工具；做法是 `remove` 之后用 `open` 重开成两个（旧历史在
  `history/archive/`，需要交代来龙去脉时用 `evergreen_history` 补一条）。拆分不常发生，
  真需要频繁拆时再加工具。

## 梦负责什么

梦的提示词里固定有一步：**合并重叠/重复的领域、改掉说不清的名字、退役废弃的领域**，然后再归并
`unfiled` 与历史。也就是说，领域的“整洁”是周期性的后台工作，不需要每个 session 都做对。

## 别自欺

开领域不是授权。任何 session 都能开，`bash` 和手工编辑也绕过检查。领域覆盖是**协作命名**，
不是安全边界；真正的隔离要靠 DSH 的权限预设和沙箱。
