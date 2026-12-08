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

把本目录放到下面任一位置，然后在 DSH 的插件设置里启用 `@local/dsh-share`：

```
<DSH_HOME>/plugins/dsh-share
<DSH_HOME>/node_modules/@local/dsh-share
```

两个位置同时存在时，更新会同时写入两处。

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
