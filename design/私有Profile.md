# 私有 Profile

第 5 期的设计。私有检出固定是公开仓库里的 `HesObsidianProfiles/` 子模块。目录不存在时，Profile、片段、快捷键、清单和锁只从 Registry 根目录加载。

公开的 HesObsidianManager 继续是唯一的 Registry：CLI、schema、可公开的插件清单和锁。私有的 HesObsidianProfiles 不是第二份 Registry，存放全部 Profile，以及这些 Profile 点名的片段、快捷键、插件、主题和配置模板。

插件、主题、片段和快捷键的合并规则仍以 [设计草案.md](设计草案.md) 和 [快捷键主题与片段.md](快捷键主题与片段.md) 为准。本篇只规定两层文件如何合成一份解析结果，以及命令写回哪一层。

## 1. 范围

| 项目 | 决策 |
| --- | --- |
| 公开仓库 | 工具、schema、共享清单和锁。不放 Profile |
| 私有仓库 | 全部 Profile，以及它们独占的片段、快捷键、插件、主题和配置模板 |
| 本机配置 | 不记录私有路径。CLI 固定读取 `<Registry>/HesObsidianProfiles` |
| 合成 | 先读公开层，再用私有层覆盖允许覆盖的同名文件 |
| 版本 | 同一个插件或主题的锁只存在于一层。公开层的锁是共享插件的唯一版本依据 |
| 同步 | `pull` 对两个检出分别 `git pull --ff-only`。CLI 仍然不提交、不推送 |

Vault 路径和 `state.json` 继续只留在本机，不进任何一个仓库。

## 2. 不做什么

- 不把私有仓库做成第二份 CLI、第二套 schema，或再克隆一份公开清单。
- 不把同名 Profile、片段或快捷键文档按字段拼在一起。私有层要替换时，整份文件替换。
- 不让两层为同一个插件或同一个主题各写一条锁。
- 不在 `apply` 时把私有文件复制进公开仓库，也不把公开文件复制进私有仓库。
- 不支持另选私有路径。私有检出只有 `HesObsidianProfiles/` 这一个位置。
- 不把公开仓库放进私有检出里面。其他子目录不会被当成私有层。
- CLI 不对任何一个仓库执行 `git commit` 或 `git push`。

## 3. 两个目录

公开仓库的布局不变。私有检出只放需要保密的那些子目录，缺哪一类就省略哪一类。

```text
HesObsidianProfiles/
├── profiles/
│   └── course-ddd.json
├── hotkeys/
│   └── course-ddd.json
├── snippets/
│   └── course-ddd.css
├── registry/
│   ├── plugins/
│   │   └── my-plugin.json
│   ├── plugins.lock.json
│   ├── themes/
│   │   └── my-theme.json
│   └── themes.lock.json
└── settings/
    └── plugins/
        └── dataview.json
```

私有 `plugins.lock.json` 和 `themes.lock.json` 只记录这一层自己的 id。共享插件的版本仍写在公开仓库的锁里。

Profile 都放在私有检出。`default` 也在这里，其他 Profile 用 `extends` 指向它。

```json
{
  "name": "course-ddd",
  "extends": "default",
  "hotkeys": "course-ddd",
  "snippets": {
    "use": {
      "course-ddd": { "enabled": true }
    }
  },
  "use": {
    "my-plugin": { "enabled": true }
  }
}
```

`default`、`writing` 和 `development` 都在私有检出的 `profiles/`。公开仓库不再保留 `profiles/`。

## 4. 本机配置

```json
{
  "registries": [
    { "id": "main", "path": "D:/source/HesObsidianManager" }
  ],
  "obsidianVersion": "1.7.7",
  "vaults": [
    { "id": "notes", "path": "D:/Notes", "profile": "course-ddd", "registry": "main" }
  ]
}
```

`registries[].id` 只指向公开仓库的根目录。`HesObsidianProfiles/` 不是另一条绑定。选中某一份仓库之后，私有层仍是该根目录下的这个子模块。`config.json` 不写私有路径。CLI 在 Registry 下查找 `HesObsidianProfiles/`：

- 这个目录存在时，它就是私有层。
- 目录不存在时，只读公开仓库。
- 私有检出不必包含 schema，也不必包含 `tools/`。校验始终使用公开仓库的 schema。私有检出里如果有 `schemas/` 或 `tools/`，CLI 不读取。

## 5. 同名时听谁的

加载时先建立公开层的映射，再放入私有层。

| 对象 | 只有公开层 | 只有私有层 | 两层都有 |
| --- | --- | --- | --- |
| Profile 名 | 用公开文件 | 用私有文件 | 私有文件整份替代。不合并 `use`、`exclude`、`theme`、`hotkeys`、`snippets` |
| 片段名 | 用公开 CSS | 用私有 CSS | 私有 CSS 整份替代 |
| 快捷键文档名 | 用公开文档 | 用私有文档 | 私有文档整份替代 |
| 插件 id | 用公开清单和锁 | 用私有清单和锁 | 加载失败 |
| 主题 id | 用公开清单和锁 | 用私有清单和锁 | 加载失败 |
| 配置模板 | 用公开模板 | 用私有模板 | 只用私有模板。公开模板的键值不参与这次合并 |

插件或主题的清单与锁必须在同一层。公开清单配私有锁，或私有清单配公开锁，都算加载失败。

同一层内部的规则不变：Profile 名必须和文件名一致，插件 id 必须和文件名一致，锁里的仓库必须和清单一致。

配置模板仍服从清单上的 `settings`。清单写着 `off` 时，另一层出现模板也是加载失败。公开插件要使用私有模板时，公开清单把 `settings` 写成 `seed` 或 `managed`，模板文件只放在私有检出。这样公开仓库能看到「这个插件的配置被托管」，看不到键值。连托管这件事也不想公开时，保持 `off`，不要同步这份 `data.json`。

## 6. 继承

Profile、片段表和快捷键文档的继承算法不变，只是按名字取值时先看私有层。

- 私有 `course-ddd` 的 `extends` 为 `default`：先找私有层的 `default`。私有层没有这个名字时，再用公开层。
- 父名字在私有层也有一份：用私有层那份，不再读公开层的同名文件。
- 快捷键文档同样可以 `extends` 到另一层的文档名。
- 继承链跨两层成环时，仍在写入 Vault 之前失败。错误沿用现在的成环说明。
- 片段没有继承文件。Profile 解析出的片段名先取私有 CSS，没有再取公开 CSS。两处都没有时，`apply` 在写入 Vault 之前停止。

私有 Profile 整份替代公开的 `writing` 时，公开 `writing` 里的插件列表不会再参加解析。要在公开组合上追加插件，应新建 Profile 并 `extends` 那个名字，而不是放一个同名文件。

## 7. 命令写到哪一层

解析完成后，每个 Profile、片段、快捷键文档、插件和主题都有一个所属层，即实际提供该文件的那一层。命令只改所属层里的文件，不把内容抄到另一层。

| 命令 | 写入位置 |
| --- | --- |
| `add --profile <名称>` | 插件 id 已有所属层：锁更新写回那一层。id 是新的：清单和锁写到该 Profile 的所属层。Profile 成员关系写回该 Profile 的所属层 |
| `theme add --profile <名称>` | 与 `add` 相同。主题 id 已存在则锁写回所属层；新主题写到 Profile 所属层 |
| `snippet add --profile <名称>` | 片段名已有所属层，且目标 Profile 也在该层：按现在的规则决定是否覆盖 CSS。目标 Profile 在另一层，或片段名是新的：CSS 写到 Profile 所属层，不改另一层的同名文件。两层内容不同时不覆盖，Profile 也不改 |
| `lock` | 只给所属层里尚未入锁的清单补锁 |
| `update <id>`、`update --all` | 每个 id 的锁写回它的所属层 |
| `export` | 官方插件的新清单仍写入公开层。配置模板、片段正文和快捷键命令写回各自所属层。不把私有 Profile 的成员列表写进公开仓库 |
| `pull` | 先快进公开仓库，再按父仓库指针更新已初始化的私有子模块（`git submodule update --init`）。公开层失败时不更新私有层 |

`add`、`theme add` 和 `snippet add` 仍不创建 Profile。`--profile` 必须是合成结果里已有的名字。私人 Profile 的 JSON 由使用者在私有检出里新增，再提交该私有仓库。

把私人片段加进公开 Profile，CSS 会进入公开仓库。私人内容使用私有 Profile。

`diff`、`apply`、`check` 和 `prune` 只使用合成后的结果。Vault 里的三方合并、占用时延后写入、以及 `prune` 只删除 CLI 安装过的文件，这些规则都不因层而改变。

## 8. 拉取

`HesObsidianProfiles/` 不存在或尚未初始化为 Git 工作区时，`pull` 只快进公开仓库。

公开仓库执行 `git pull --ff-only` 成功后：若 `HesObsidianProfiles/` 是父仓库登记的 Git 子模块，执行 `git submodule update --init -- HesObsidianProfiles`，按父仓库指针检出（兼容 detached HEAD）；若为独立嵌套检出，则执行 `git pull --ff-only`。私有层失败时，公开层可能已经快进；CLI 停在这里，不自动回退公开层，也不改 Vault。错误信息要写明是哪一个目录失败。

克隆公开仓库时带上 `--recurse-submodules`。公开仓库的提交不要包含 `profiles/course-*.json`、私人片段和私人快捷键。私有仓库的提交不要包含 CLI 和公开锁的副本。

## 9. 失败

下列情况退出码为 2，并且不修改 Vault，也不修改两层里的文件：

- 同一个插件 id 或主题 id 在两层都有清单或锁。
- 插件或主题的清单和锁不在同一层。
- `settings` 为 `off` 的插件出现配置模板。
- Profile、片段、快捷键文档或锁无法通过公开仓库的 schema。
- 合成后的 Profile 指向不存在的父 Profile、片段、快捷键文档、主题清单或锁。

某一条下载或哈希校验失败时，退出码仍为 1，并且只跳过那一条。这与现在的 `apply` 相同。

## 10. 完成标准

- 没有 `HesObsidianProfiles/` 时，`diff`、`apply`、`pull` 和 `add` 只使用公开仓库。
- 私有 Profile `extends` 同一检出里的 `default`。`default` 新增插件后，继承它的 Profile 下一次 `apply` 会带上它。
- 私有层放了同名 `writing.json` 时，解析使用私有文件，公开的 `writing.json` 不被修改。
- 同一个插件 id 出现在两层时，命令在读 Vault 之前失败。
- `snippet add --profile course-ddd` 把新 CSS 写入私有检出，不写入公开仓库。
- `add --profile <name>` 将新插件的清单和锁写入该 Profile 所在的层（公开 Profile 写公开层，私有 Profile 写私有层）。
- `pull` 在公开层不能快进时，不拉取私有层，也不改 Vault。
- 重复执行没有新差异的 `apply`，不改 Vault、`state.json` 和两层中的文件。

## 11. 实现顺序

1. 加载两层、按第 5 节合成，并使 `diff`、`apply`、`check`、`prune` 使用合成结果。这一阶段命令仍只写公开仓库。
2. `add`、`theme add`、`snippet add`、`lock`、`update`、`export` 按第 7 节写回所属层。
3. `pull` 先快进公开仓库，再快进 `HesObsidianProfiles/`。
  