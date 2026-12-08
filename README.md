# dsh-share

DSH（DeepSeek Harness）多账号协同插件。最多 6 个账号组成一个协作组，在组内交接上下文、文件与计划，同步同一个工作区，并且支持从 GitHub Release 一键自更新（带国内镜像回退）。

## 功能

| 能力 | 说明 | 工具 / 接口 |
| --- | --- | --- |
| 群组 | 同组账号自动发现，可手动填 peer 地址 | `share_status`、`/dsh-share/api/status` |
| 任务派发 | 把任务投到对方收件箱，落地为 `.dsh-share/tasks/*.md` | `collab_dispatch`、`collab_tasks` |
| 计划交接 | 导出计划包（plan + context + transcript + 文件 + sha256 清单），对方导入即继承 | `collab_export_plan`、`collab_import_plan` |
| 共享工作区 | 双向同步（新的 mtime 胜出，同 mtime 不同 hash 报冲突） | `collab_sync`、`collab_lease` |
| 自更新 | 检查同组 / GitHub 新版本，一键拉取并替换插件目录 | `/dsh-share/api/update/check`、`/dsh-share/api/update/pull` |

## 安装

### 一键装（推荐）

Windows，PowerShell 5.1 及以上，在任意目录打开 PowerShell：

```powershell
irm https://github.com/1973795553-art/dsh-share/releases/latest/download/install.ps1 | iex
```

国内网络连不上 GitHub 时，走镜像（两种都行）：

```powershell
irm https://gh-proxy.com/https://github.com/1973795553-art/dsh-share/releases/latest/download/install.ps1 | iex
```

```powershell
irm https://ghfast.top/https://github.com/1973795553-art/dsh-share/releases/latest/download/install.ps1 | iex
```

脚本会做四件事：找到 DSH 的 profile 目录 → 从 Releases 下最新包（直连失败自动切 `gh-proxy → ghfast → ghproxy → gitmirror`）→ 解包并写入两个插件目录 → 修正 `node_modules` 那份的包名。跑完退出 DSH 再打开，侧栏出现「账号协作」就是装好了。脚本提示是英文的（故意全 ASCII，避免中文脚本在 PowerShell 5.1 下报 `Unexpected token`）。

可选参数：

```powershell
.\install.ps1 -Tag v0.22.4      # 装指定版本
.\install.ps1 -Profile web      # 装到别的 profile
.\install.ps1 -KeepBackup       # 覆盖前把旧目录改名备份
```

### 手动装

1. 打开 [Releases](https://github.com/1973795553-art/dsh-share/releases/latest)，下载 `dsh-share.tar.gz`；
2. 解压，得到一个平铺的目录（`index.js`、`client.js`、`package.json`、`icon.svg`、`cordis.patch.yml`、`locale/`、`assets/`…）；
3. 把它复制到下面两个位置（`<profile>` 通常是 `desktop`）：

```
%USERPROFILE%\.dsh\profiles\<profile>\plugins\dsh-share
%USERPROFILE%\.dsh\profiles\<profile>\node_modules\@local\dsh-share
```

4. 把 `node_modules\@local\dsh-share\package.json` 里的 `"name"` 改成 `"@local/dsh-share"`（这一份必须是带 scope 的名字，否则 DSH 会报 `icon must remain inside its package directory`）；
5. 重启 DSH，在插件设置里启用 `@local/dsh-share`。

两个位置同时存在时，自更新会同时写入两处。

## 更新机制

网页端「检查更新」会并行探测：

1. **同组 peer**：请求每个 peer 的 `/dsh-share/api/status`，比较版本号；
2. **GitHub Release**：读 `repos/<repo>/releases/latest`（依次尝试 `api.github.com`、`api.kkgithub.com` 与 `gh-proxy` / `ghfast` 反代），拿到 tag 后与本地 `VERSION` 比较。

发现更高版本后点按钮即可拉取：

- 「从同组拉取」→ 走 peer 的 `/dsh-share/api/plugin/export`
- 「从 GitHub 更新」→ 下载 Release 资产 `dsh-share.tar.gz`，**直连失败自动按顺序切国内镜像**

```
https://github.com/<repo>/releases/latest/download/dsh-share.tar.gz   # 直连
https://ghfast.top/https://github.com/<repo>/releases/latest/download/dsh-share.tar.gz
https://gh-proxy.com/https://github.com/<repo>/releases/latest/download/dsh-share.tar.gz
https://ghproxy.net/https://github.com/<repo>/releases/latest/download/dsh-share.tar.gz
https://hub.gitmirror.com/https://github.com/<repo>/releases/latest/download/dsh-share.tar.gz
```

包内校验：路径不得越界、`package.json` 的 `name` 必须是 `dsh-share`、版本必须高于本机，全部通过才写入插件目录，并标记「需要重启 DSH」。

### 换成自己的仓库 / 镜像

界面上的更新源默认取 `src` 里的常量。也可以在运行时改：

```bash
curl -X POST http://127.0.0.1:<port>/dsh-share/api/update/source   -H 'content-type: application/json'   -d '{"kind":"github","repo":"owner/dsh-share","asset":"dsh-share.tar.gz",
       "mirrors":["","https://ghfast.top/","https://gh-proxy.com/"],
       "apiMirrors":["https://api.github.com/","https://api.kkgithub.com/"]}'
```

配置写在 `~/.dsh/dsh-share/settings.json` 的 `updateSource` 字段。

## 开发

```bash
# 打发布包（tar 根目录即插件文件，与 /plugin/export 的输出格式一致）
tar -czf dsh-share.tar.gz -C . index.js client.js package.json icon.svg cordis.patch.yml locale assets README.md
```

## 许可

MIT
