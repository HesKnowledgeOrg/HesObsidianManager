# HesObsidianManager

HesObsidianManager 用一份 Git 仓库描述 Obsidian 桌面端的期望状态，再用命令行 `hom` 将其部署到各个 Vault。

仓库保存插件清单、版本锁、主题、CSS 片段与快捷键。Profile 存放在私有子模块 [HesObsidianProfiles](https://github.com/HesKnowledgeOrg/HesObsidianProfiles)。本机配置只记录仓库路径和 Vault，不进入 Git。此处的 Profile 指一套插件与外观组合，不是 Obsidian 应用自身的配置档案。

操作步骤见 [使用说明](docs/使用说明.md)。

## 功能

- 校验清单、锁、Profile 与配置模板。Profile 可继承：子项覆盖同名插件，`exclude` 再从结果中移除。
- `diff` 与 `apply` 使用同一份计划。`apply` 只安装锁中记录的文件，并更新启用列表。`check` 核对哈希与启用状态。无新差异时，重复执行 `apply` 不改写 Vault 与本机状态。
- 不在 Profile 中、且非 CLI 安装的本地插件保持不变。CLI 安装的插件或片段离开 Profile 后，`apply` 仅在首次同步时将其移出启用列表（不会反复强制停用用户手动重新启用的项）；`prune` 才删除对应文件，且会保留本地改过的片段、备份插件 `data.json`、跳过当前正在使用的主题，并支持 `--dry-run` 预览。
- `add` 按插件 ID 或 GitHub 地址写入清单、Profile 并补记锁。`lock` 只补缺失记录。`update` 将锁推进到最新 Release（默认阻止意外降级），并支持 `id@tag` 锁定指定版本或 `--from-vault` 核对 GitHub Release 哈希后接纳 Vault 中已升级的本地版本（本地版本高于锁时，`apply` 默认跳过还原）。
- `export` 将 Vault 中可识别的官方插件写回清单；对已管理的片段、快捷键与 `seed`/`managed` 配置使用三方快照判断，仓库较新时不回退，两边都改时报冲突，且自动过滤敏感键。
- `pull` 对公开仓库执行 `git pull --ff-only`；当 `HesObsidianProfiles/` 为已初始化的 Git 子模块时，按父仓库指针执行 `git submodule update --init -- HesObsidianProfiles`（未初始化时自动跳过）。
- `settings` 为 `seed` 或 `managed` 时，`apply` 按 `settings/plugins/<id>.json` 写入 `data.json`。`managed` 在仓库与 Vault 同时修改同一键时，保持该插件的 `data.json` 不变。
- CSS 片段按文件同步，并只修改 `appearance.json` 的 `enabledCssSnippets`。快捷键按命令 ID 写入 `hotkeys.json`。社区主题从 GitHub Release 安装 `manifest.json` 与 `theme.css`，并只修改 `cssTheme`。
- 本机可用名字绑定多份检出。每个 Vault 记录所属仓库与 Profile。仅有一份仓库时，命令可省略名字。

CLI 不执行 `git commit` 或 `git push`。不提供移动端导出，也不在移动设备上运行。

## 要求

- Node.js 20 或更高版本
- Git
- 桌面端 Obsidian

## 安装

```text
git clone --recurse-submodules https://github.com/HesKnowledgeOrg/HesObsidianManager.git
cd HesObsidianManager
npm run setup
npm run link
```

`--recurse-submodules` 用于检出 Profile 子模块。未检出该目录时，CLI 只读取公开仓库（公开层提供最小示例 Profile `example`，可直接用于 `init` 验证）。

`npm run link` 会构建并将 `hom` 链接到本机的全局命令目录。也可以直接安装 CLI：

```text
npm install -g ./tools/cli
```

安装完成后可用下面的命令检查：

```text
hom --version
hom --help
```

## 快速开始

在仓库目录中将本机 Vault 绑定到 Profile，再按锁安装：

```text
hom init notes D:\Notes --profile default
hom profile list --vault notes
hom profile use blog --vault notes
hom diff --vault notes
hom apply --vault notes
hom check --vault notes
```

`default` 启用 Dataview、Templater 与 Tasks。这三份清单和锁在 `HesObsidianProfiles/registry/`。

`hom init` 的基本语法是 `hom init <vault> <vaultPath> --profile <name>`。`--profile` 省略时使用 `default`。
切换时运行 `hom profile use <name> --vault <id>`，然后用 `diff` 预览、`apply` 同步。

## 命令

| 命令 | 作用 |
| --- | --- |
| `init` | 将仓库与 Vault 写入本机配置 |
| `list` | 列出已绑定的 Vault |
| `profile list` / `profile use` | 查看或切换 Vault 使用的 Profile |
| `add` / `lock` / `update` | 登记插件、补锁或推进版本 |
| `pull` | 快进公开仓库，并按父仓库指针更新已初始化的 `HesObsidianProfiles/` 子模块 |
| `diff` / `apply` / `check` | 查看计划、写入 Vault、核对结果 |
| `export` | 按三方快照将 Vault 中的官方插件及已管理的片段、快捷键、配置写回仓库 |
| `prune` | 删除由 CLI 安装且已离开 Profile 的插件、主题和片段（支持 `--dry-run`） |
| `theme` / `snippet` | 登记社区主题或 CSS 片段 |

仅有一个 Vault 时可省略 `--vault`。多份检出时的选择规则见 [使用说明](docs/使用说明.md#多份仓库)。

插件、主题文件只从对应 GitHub Release 下载：

```text
https://github.com/<repo>/releases/download/<version>/<file>
```

插件允许 `manifest.json`、`main.js` 与可选的 `styles.css`。主题要求 `manifest.json` 与 `theme.css`。`apply` 核对哈希；不一致时跳过该项。设置 `GITHUB_TOKEN` 或 `GH_TOKEN` 后，该令牌只发送到 `api.github.com`。

| 退出码 | 含义 |
| --- | --- |
| 0 | 命令完成。对 `diff` 与 `check`，表示没有待写入项 |
| 1 | `diff` 或 `check` 发现差异，或某项写入失败 |
| 2 | 参数、Registry 或 Vault 无法使用 |

`apply` 的退出码 0 表示命令已按规则执行。Vault 是否与 Profile 一致，以 `check` 为准。Obsidian 正在打开该 Vault 时，程序文件仍可写入；启用列表、`data.json`、`hotkeys.json`，以及 `appearance.json` 中的 `cssTheme` 和 `enabledCssSnippets` 会延后。

## 仓库结构

```text
.
├── profiles/                 公开示例 Profile（如 example.json）
├── registry/                 插件与主题清单、版本锁
├── schemas/                  JSON Schema
├── settings/                 可同步的插件配置模板
├── HesObsidianProfiles/      Profile 子模块
├── design/                   设计文档
├── docs/                     使用说明
└── tools/cli/                hom
```

## 本机配置

| 系统 | 目录 |
| --- | --- |
| Windows | `%APPDATA%\hes-obsidian-manager\` |
| macOS | `~/Library/Application Support/hes-obsidian-manager/` |
| Linux | `$XDG_CONFIG_HOME/hes-obsidian-manager/`，未设置时为 `~/.config/hes-obsidian-manager/` |

`config.json` 由 `init` 写入，记录本机仓库名字、路径，以及每个 Vault 所属的仓库和 Profile。`HesObsidianProfiles/` 跟随所选仓库，不单独占用名字。

每个 Vault 的安装所有权与三方合并快照保存在 Vault 内的 `.obsidian/hom-state.json`，随 Vault 同步到多台设备（旧本机 `state.json` 仍作为回退兼容；状态文件损坏时会直接报错，不会静默重置）。`prune` 删除插件前会将 `data.json` 备份到本机配置目录的 `backups/` 下。

测试或指定其他目录时使用 `--config-dir`，或设置 `HES_OBSIDIAN_MANAGER_CONFIG_DIR`。`obsidianVersion` 用于比较锁中的 `minAppVersion`。省略 `--obsidian-version` 时，CLI 读取 Obsidian 配置目录里的 `obsidian-<版本>.asar`；检测不到时才跳过这项检查，并在计划中提示一次。各计算机的路径只对本机有效，不得复制 `config.json`。

## 开发

```text
npm test
npm run build
```

`npm test` 运行 Vitest，并执行 TypeScript 类型检查。CLI 源码位于 `tools/cli`。

## 文档

| 文档 | 内容 |
| --- | --- |
| [使用说明](docs/使用说明.md) | 按场景列出的命令与约束 |
| [设计草案](design/设计草案.md) | 数据模型、部署规则与命令 |
| [快捷键、主题与片段](design/快捷键主题与片段.md) | 三类条目的合并与安装规则 |
| [私有 Profile](design/私有Profile.md) | 公开仓库与子模块的合成规则 |
