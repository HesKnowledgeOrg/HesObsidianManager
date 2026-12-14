# HesObsidianManager 项目审查

审查范围：`design/`、`docs/`、`README.md`、`schemas/`、`tools/cli/src`（约 3,700 行 TS）、`tools/cli/test`（89 个用例）、`HesObsidianProfiles` 子模块的当前数据。
在本机（macOS）实际跑了 `npm test`：**61 个测试中 3 个失败**（见 §5）。

## 总评

| 维度 | 评分 | 一句话 |
| --- | --- | --- |
| 设计理念 | ★★★★½ | “期望状态 / 结果 / 本机绑定”三分、锁 + 哈希、所有权记录、三方合并，思路清晰且克制 |
| 设计文档 | ★★★★ | 规则写得非常细，但与实现、与当前数据布局已有几处脱节 |
| 功能完整度 | ★★★½ | 主流程完整；多设备共用同一 Vault、子模块拉取、回收/导出等边界场景有漏洞 |
| 数据安全 | ★★★ | 写入很谨慎，但 `prune` 和 `export` 有静默丢失用户数据的路径 |
| 代码质量 | ★★★★ | 严格 TS、原子写入、输入白名单做得好；部分模块参数冗余、有重复代码 |
| 跨平台 | ★★½ | 测试在 macOS 失败；路径比较、进程检测、Obsidian 目录都偏向 Windows |
| 测试 | ★★★½ | 按期验收覆盖面广，但用例的环境与真实情况（子模块、符号链接、Windows 路径）不符 |

---

## 1. 高优先级问题（建议尽快修）

### 1.1 `hom pull` 对真实的子模块必定失败
- [cli.ts#L336-L347](file:///Users/hesphoros/HesObsidianManager/tools/cli/src/cli.ts#L336-L347) 在 `HesObsidianProfiles/` 里直接执行 `git pull --ff-only`。
- `git clone --recurse-submodules` 得到的子模块处在 **detached HEAD**（本机实测：`HEAD detached at e4426e1`）。在这种状态下 `git pull` 会报 “You are not currently on a branch” 并失败。
- 测试 [phase5.test.ts#L382-L383](file:///Users/hesphoros/HesObsidianManager/tools/cli/test/phase5.test.ts#L382-L383) 用普通 `git clone` 模拟子模块，所以没测出来。
- 更深一层是**设计没写清楚**：私有层的版本到底以父仓库记录的子模块指针为准，还是以子模块远端 `main` 为准？现在的写法是“各拉各的”：父仓库拉下新指针后，子模块并不会跟着更新；子模块单独拉到最新后，父仓库又会显示子模块有修改。
- 建议二选一：
  - 以指针为准：`git pull --ff-only && git submodule update --init`
  - 以远端为准：`git submodule update --remote --merge`，并在文档中说明父仓库的子模块指针需要另外提交

### 1.2 主题所有权记录错误，`prune` 可能删掉用户自己的主题
- [surface.ts#L238-L241](file:///Users/hesphoros/HesObsidianManager/tools/cli/src/surface.ts#L238-L241)：只要 `themeReady === false` 就会 `installedThemes.add(id)`。目录**已存在但哈希不同**（用户原本就装了这个主题，或在 Obsidian 里升级过）也算在内。
- 插件这边的处理是对的：只有 `install` 才记录所有权，`restore` 不记录。
- 结果：换主题后执行 `prune`，[prune.ts#L84](file:///Users/hesphoros/HesObsidianManager/tools/cli/src/prune.ts#L84) 会 `rm -rf` 这个原本属于用户的主题目录，违反设计里“本地原来就有的同名主题……保留”的规定。
- 修复：只有在目录原本不存在时才加入 `installedThemes`，要区分 install 和 restore。

### 1.3 `prune` 删除时不检查本地修改
- 片段：[prune.ts#L66-L75](file:///Users/hesphoros/HesObsidianManager/tools/cli/src/prune.ts#L66-L75) 直接删除 `.css`。可是 state 里明明有哈希快照，用户改过的片段也会被一起删掉。
- 插件：`rm -rf` 整个插件目录，**包括 `data.json`**（用户的插件配置），没有任何提示。
- 主题：删除时不检查 `appearance.json` 当前的 `cssTheme` 是否正在使用它。
- 建议：
  - 片段的哈希不等于快照时跳过并报告
  - 插件删除前把 `data.json` 备份到配置目录，或者在计划里明确列出
  - `prune` 也先打印计划，并支持 `--dry-run` / `--yes`

### 1.4 `export` 不使用三方快照，可能把仓库里较新的改动回退掉
- 片段 [export-cmd.ts#L130-L135](file:///Users/hesphoros/HesObsidianManager/tools/cli/src/export-cmd.ts#L130-L135)、快捷键 [L146-L158](file:///Users/hesphoros/HesObsidianManager/tools/cli/src/export-cmd.ts#L146-L158)、配置 [L223-L226](file:///Users/hesphoros/HesObsidianManager/tools/cli/src/export-cmd.ts#L223-L226) 都是“Vault 和仓库不同，就用 Vault 覆盖仓库”。
- 典型场景：设备 B `pull` 了 A 的新片段，还没 `apply` 就先 `export` → A 的改动被 B 的旧文件覆盖。
- `apply` 已经有完整的三方判断（快照、本地、仓库），`export` 应该反过来用同一套逻辑：**只导出“本地相对快照变了、而仓库没变”的条目**，两边都变了就报冲突。
- 另外，快捷键会写回“定义这条命令的那份文档”（[hotkeyOwner](file:///Users/hesphoros/HesObsidianManager/tools/cli/src/export-cmd.ts#L169-L180)）。在 `writing` 这个 Vault 里改一个键，结果会写进 `default`，影响所有 Profile。这一点至少要在计划或日志里明确说明。

### 1.5 多台设备同步同一个 Vault 时，所有权和快照会错乱
设计把 `state.json` 放在本机，理由是“避免被 Obsidian Sync 带走”。但**同一个 Vault 在多台设备之间同步**正是 Obsidian 用户最常见的用法：
- A 安装了插件 X，记为 A 所有。B 看到同步过来的目录，不会记录所有权，所以 B 的 `prune` 永远不会收回 X。
- B 没有 `managed` 配置的快照，会走“没有上次写入记录：直接写模板”的分支，**覆盖** A 上用户刚改过、已经同步过来的值。
- 片段和快捷键同理：每台机器都按自己的快照判断，会出现假的偏离或冲突。

建议在设计里明确这个场景，至少给出一种选择：
- 把快照放进 Vault（例如 `.obsidian/hom-state.json`），状态跟着 Vault 走
- 或者规定一个 Vault 只由一台“主设备”执行 `apply`，其余设备只做 `check`

---

## 2. 设计层面

| # | 问题 | 说明 / 建议 |
| --- | --- | --- |
| 2.1 | **公开层实际上是空的** | 当前全部 Profile、清单和锁都在私有子模块里（根目录的 `registry/plugins.lock.json` 是空的，也没有 `registry/plugins/`）。公开仓库只剩 CLI 和 schema，“共享清单放公开层”这条设计名存实亡；没有子模块权限的人克隆后 `init` 会因为找不到 Profile 而失败，`--recurse-submodules` 也会卡在认证。建议：要么把 CLI 和数据彻底拆成两个仓库（数据仓库 = Registry），要么在公开层放一个示例 Profile |
| 2.2 | **文档与实现矛盾** | [私有Profile.md#L176](file:///Users/hesphoros/HesObsidianManager/design/私有Profile.md#L176) 写着 “`add --profile default` 把共享插件写入公开仓库”，但 `default` 现在在私有层，而 [add-cmd.ts#L90](file:///Users/hesphoros/HesObsidianManager/tools/cli/src/add-cmd.ts#L90) 会把新插件写到 Profile 所在的层，也就是私有层。同时 `export` 新建的清单固定写到公开层，同一个插件经由不同命令会落到不同的层 |
| 2.3 | **离开 Profile 的项会被反复强制停用** | [plan.ts#L127-L129](file:///Users/hesphoros/HesObsidianManager/tools/cli/src/plan.ts#L127-L129) 与 [surface.ts#L162-L168](file:///Users/hesphoros/HesObsidianManager/tools/cli/src/surface.ts#L162-L168)：插件或片段离开 Profile 后，只要用户在 Obsidian 里手动重新启用，每次 `apply` 都会再把它关掉，直到 `prune`。这和“不在 Profile 中的插件不动”的精神相悖。建议 `retire` 只执行一次，执行后把它从托管集合里移出（或移到 `retired` 集合） |
| 2.4 | **`restore` 会静默降级** | 用户在 Obsidian 里升级插件后，`apply` 会把它还原到锁里的版本，而新版本可能已经迁移过 `data.json`。建议在计划里区分“本地是更新的版本”（读取本地 manifest 的 version），并提供 `hom update <id> --from-vault` 或 `--adopt`，把本地版本接纳为新的锁 |
| 2.5 | **`.obsidian` 写死** | Obsidian 允许自定义配置目录（“覆盖配置文件夹”）。建议 Vault 绑定时增加可选的 `configDir` |
| 2.6 | `diff`/`check` 会写本机配置 | [cli.ts#L219-L221](file:///Users/hesphoros/HesObsidianManager/tools/cli/src/cli.ts#L219-L221)：检测到新的 Obsidian 版本时，会在只读命令里改写 `config.json`。虽然不碰 Vault，但违背了“diff 只读”的直觉 |
| 2.7 | 没有版本固定 / 回退能力 | `update` 只能前进到 `releases/latest`（如果 latest 比当前版本旧，还会**倒退**，[lock-cmd.ts#L30-L35](file:///Users/hesphoros/HesObsidianManager/tools/cli/src/lock-cmd.ts#L30-L35) 没有比较版本）。建议支持 `update <id>@<tag>`，并阻止非预期的降级 |
| 2.8 | 供应链信任 | 哈希只保证“各设备一致”，属于首次使用即信任（TOFU）。`update --all` 会无审查地接受最新 Release。可以考虑在 `update` 时打印 main.js 的大小变化和 Release 链接，供人工复核 |

---

## 3. 功能缺陷与边界情况

| 级别 | 位置 | 问题 |
| --- | --- | --- |
| 中 | [paths.ts#L44-L48](file:///Users/hesphoros/HesObsidianManager/tools/cli/src/paths.ts#L44-L48)、[store.ts#L94-L97](file:///Users/hesphoros/HesObsidianManager/tools/cli/src/store.ts#L94-L97) | `samePath` 有**两份重复实现**，都不解析符号链接，在 macOS 上也按大小写敏感比较（而 APFS 默认不区分大小写）。`/var` 和 `/private/var`、`~/Notes` 和 `~/notes` 会被当成不同路径，忙碌检测和仓库匹配都会因此失效 |
| 中 | [busy.ts#L40-L46](file:///Users/hesphoros/HesObsidianManager/tools/cli/src/busy.ts#L40-L46)、[paths.ts#L40-L41](file:///Users/hesphoros/HesObsidianManager/tools/cli/src/paths.ts#L40-L41) | Linux 上的 Flatpak / Snap / AppImage 版本，进程名和配置目录都不同（如 `~/.var/app/md.obsidian.Obsidian/config/obsidian`），会**误判为没在运行**，然后直接写启用列表 |
| 中 | [settings-merge.ts#L81-L85](file:///Users/hesphoros/HesObsidianManager/tools/cli/src/settings-merge.ts#L81-L85) | 用户删掉 `data.json`（重置插件）后，所有键都被判为“本地已偏离”，模板永远不会再写回 |
| 中 | [store.ts#L211](file:///Users/hesphoros/HesObsidianManager/tools/cli/src/store.ts#L211) | `state.json` 结构不对时会**静默重置为空**。所有权和快照全部丢失后，下次 `apply` 会按“没有快照”覆盖本地配置。应该报错，而不是悄悄重置 |
| 低 | [json-file.ts#L27-L32](file:///Users/hesphoros/HesObsidianManager/tools/cli/src/json-file.ts#L27-L32) | rename 失败后的退路是“先 rm 再 rename”，已不再原子；`writeFile` 失败时临时文件会残留 |
| 低 | [export-cmd.ts#L134](file:///Users/hesphoros/HesObsidianManager/tools/cli/src/export-cmd.ts#L134) | 写片段时用的是 `fs.writeFile`，其余地方都用原子写入，风格不一致 |
| 低 | [export-cmd.ts#L13](file:///Users/hesphoros/HesObsidianManager/tools/cli/src/export-cmd.ts#L13) | 敏感键正则漏了 `auth`、`cookie`、`session`、`webhook`、`accessKey` 等，而且只检查顶层键名，嵌套对象里的密钥查不到。设计中提到的 `docs/security.md` 并不存在 |
| 低 | [plan.ts#L81-L88](file:///Users/hesphoros/HesObsidianManager/tools/cli/src/plan.ts#L81-L88) | 被 `blocked` 的插件如果当前处于启用状态，不会被停用 |
| 低 | [theme-cmd.ts#L176](file:///Users/hesphoros/HesObsidianManager/tools/cli/src/theme-cmd.ts#L176) | 死代码：前面已经判断过 `current?.version === tag` |
| 低 | `state.json` | 没有文件锁，同时运行两个 `hom` 会互相覆盖 |
| 低 | 未登录 GitHub API | 每小时 60 次的限额，`update --all` 很容易用完；报 403 时可以提示设置 `GITHUB_TOKEN` |

---

## 4. 代码与工程

**做得好的：**
- `strict` + `noUncheckedIndexedAccess`，全程把输入当 `unknown` 处理再收窄；仓库名、tag、文件名、主题名都走白名单，路径穿越防护到位。
- 下载限制大小、设置超时；令牌只发往 `api.github.com`。
- `diff`/`apply`/`check` 共用同一个 `buildPlan`，而且写入是幂等的。
- 写 Vault 的 JSON 时保留未知键，只改点名的键。

**可以改进的：**
- `deployVault` 的入参里，`installedByTool`、`settingsSnapshots`、`vaultState` 三者表达的是同一份信息（[deploy.ts#L19-L30](file:///Users/hesphoros/HesObsidianManager/tools/cli/src/deploy.ts#L19-L30)），返回值同理，导致 `cli.ts` 和 `prune` 里有大量手工拼装 state 的代码。建议统一成一个 `VaultState` 进出。
- `isRecord`、`MODIFIERS`、`ID_PATTERN`、`errno` 提取等工具函数在 4 到 5 个文件里重复定义，可以收进 `util.ts`。
- 错误靠字符串前缀识别（`message.startsWith('找不到文件')`、`'不是有效的 Registry'`），很脆弱，建议换成错误码或子类。
- [tools/cli/package.json](file:///Users/hesphoros/HesObsidianManager/tools/cli/package.json) 依赖了 `"obsidian-plugin-registry": "file:../.."`，形成自引用，源码里却没有任何地方用到。这会让 `npm install -g ./tools/cli` 的行为变得奇怪，建议删除。
- `cli.ts` 有 554 行，命令定义和业务逻辑混在一起，可以把 `upsertVault`、`withVault` 等搬到 `commands/` 下。
- 缺少 CI（`.github/workflows`）、`LICENSE`（公开仓库）、`.gitattributes`。CSS 片段按字节算哈希，Windows 上开启 `autocrlf` 会让不同平台得到不同的哈希，建议加上 `*.css -text` 或 `eol=lf`。
- `TODO.md` 是空文件。

---

## 5. 测试

本机 `npm test` 的结果：**3 failed / 58 passed**。三个都属于“测试只在 Windows 上能过”：

| 用例 | 原因 |
| --- | --- |
| [phase5.test.ts#L288](file:///Users/hesphoros/HesObsidianManager/tools/cli/test/phase5.test.ts#L288) | macOS 的 `tmpdir` 是符号链接（`/var` → `/private/var`），`process.cwd()` 返回的是真实路径 |
| [phase5.test.ts#L325](file:///Users/hesphoros/HesObsidianManager/tools/cli/test/phase5.test.ts#L325) | 同上。说明 `selectRegistry` / `samePath` 在真实环境中也会出问题（§3 第一行） |
| [units.test.ts#L33](file:///Users/hesphoros/HesObsidianManager/tools/cli/test/units.test.ts#L33) | 测试写死了 `D:\\Notes` 这种 Windows 路径，非 Windows 平台上会被解析成相对路径 |

其他：
- 测试按“第 N 期”组织（`phase2..5.test.ts`），更像验收记录，不便于按模块定位，建议逐步改成按模块组织。
- 缺少的用例：真实 `git submodule`、主题 restore 后的所有权、`prune` 遇到被修改的片段、`export` 在仓库较新时的行为、多设备同步同一个 Vault。
- 没装 `@vitest/coverage-v8`，无法统计覆盖率。

---

## 6. 文档

- 设计文档多处引用的 `docs/architecture.md`、`installation.md`、`security.md`、`LICENSE` 都不存在。
- [设计草案.md#L126](file:///Users/hesphoros/HesObsidianManager/design/设计草案.md#L126) 说 `config.json` 由使用者编辑，README 说由 `init` 写入，两处不一致。
- 设计草案 §6 的目录树仍是早期结构（没有 `HesObsidianProfiles/`、`hotkeys/`、`snippets/`）。
- 文档的优点：中文表达精确，每条规则都有对应的“完成标准”，这一点难得。

---

## 7. 建议的修复顺序

1. **修数据安全**：§1.2 主题所有权、§1.3 `prune` 检查本地修改、§3 `state.json` 不再静默重置。
2. **修 `pull`**：§1.1 先定下子模块的同步语义，再用真实子模块补测试。
3. **跨平台**：合并两份 `samePath`，改用 `realpath`；修 3 个失败的测试；加 macOS / Windows / Linux 三平台 CI。
4. **`export` 改为三方判断**（§1.4）。
5. **设计决策**：多设备同一个 Vault（§1.5）、公开层的定位（§2.1）、retire 只执行一次（§2.3）、本地升级的接纳（§2.4）。
6. 工程清理：统一 state 接口、抽出工具函数、删除自引用依赖、补 LICENSE / CI / `.gitattributes`。
