# dsh-share 0.16.0 安装说明

多 DSH 账号协作：交接计划、共享文件、同步工作区、写入租约。

## 一、安装（两个目录都要，缺一个不生效）

解压后，把 `dsh-share` 整个文件夹复制到下面两个位置（`<profile>` 通常是 `desktop` 或 `web`）：

```
%USERPROFILE%\.dsh\profiles\<profile>\plugins\dsh-share
%USERPROFILE%\.dsh\profiles\<profile>\node_modules\@local\dsh-share
```

然后重启 DSH。侧栏出现「账号协作」按钮 = 装好了。

## 二、连接（两种方式）

### 方式 A：同一网络（或同一台电脑）

1. 双方都点开「账号协作」面板，切到「同一网络连接」标签；
2. 一方点「邀请」，另一方面板下方会出现「邀请通知」；
3. 点同意即可。

同一台电脑跑两个 DSH 时，会自动通过临时目录会合，不需要广播。

### 方式 B：配对码

1. 一方切到「配对码连接」，点「生成配对码」，得到 8 位码（10 分钟有效）；
2. 另一方把码输进输入框，点「加入」。

**跨网络（不在同一网段）**：只有 8 位码不够，因为不知道对方地址。让对方点「生成跨网络邀请串」，把整串 `配对码@公网地址` 发过来，整串粘贴进输入框再点加入。

> 0.16.0 起输入框不再限制 8 个字符，可以粘贴整串。

## 三、连不上怎么办：点「连接自检」

输入码之后，先点旁边的「连接自检」。它会逐项告诉你卡在哪一步：

| 步骤 | 看什么 |
|---|---|
| 本机服务 | HTTP / LAN 端口有没有监听，版本号 |
| 配对码解析 | 是不是 8 位；有没有误填成自己的码；有没有带地址 |
| 同机会合目录 | 本机还有没有别的实例在跑，端口和它的当前码 |
| 局域网广播 | 广播有没有起来，能看见几台 |
| 对端可达性 | 逐个探测对方 /status，返回耗时或错误码 |
| 远端配对码比对 | 对方当前的码是多少，跟你的输入是不是同一个 |

常见结论对照：

- `这是你自己面板上的码` → 码要输在对方账号那边；
- `对端可达性 x ECONNREFUSED` → 地址/端口不对，或对方 DSH 没开；
- `可达但码不匹配` → 码过期了（10 分钟），让对方重新生成；
- `没有可探测目标` → 跨网络却没带地址，或双方都没打开面板。

## 四、连上之后能做什么

- 共享工作区：一方发起，另一方同意后，对方工作区出现在你的侧栏里（本地不预先占位）；
- 写入租约：同一时刻只有一个账号能写，抢不到会返回 lease-held；
- 同步：点「立即同步」，双向合并，冲突按修改时间取新；
- 计划包：collab_export_plan / collab_import_plan 打包「计划 + 交接说明 + 会话记录 + 文件」交接给另一个账号。

## 五、可选：全局唯一 UID

默认 UID 是本机随机 8 位，6 人以内基本不会撞（撞了会自动重抽并提示）。

要全局严格唯一，就把 relay-node.mjs 或 relay-worker.mjs 部署到一个免费服务上，然后把地址填进面板「全局 UID 发号器」，点「绑定并领取」。详见 发号服务说明.md。

## 六、文件与数据

```
%USERPROFILE%\.dsh\dsh-share\
  identity.json          本机身份（peerId / 名称 / 头像 / UID）
  settings.json          relay 等设置
  inbox\                 收到的邀请
  workspaces\            收到的共享工作区
  uids\                  发号器本地数据（仅 node 版）
```

清空身份重来：删掉 identity.json 再重启。

---

## 0.19.0 · 安全加固（重要）

这一版修掉了几个真正的漏洞，代价是**老版本对端会连不上**，两边必须同时升级。

- 所有接口都要带密钥：密钥在 `%DSH_HOME%\dsh-share\secret.json`，配对成功时自动交换。
- 只有本机直连（127.0.0.1，且没有 `cf-connecting-ip` / `x-forwarded-for`）才免密钥；经隧道进来的请求一律要密钥。
- 文件接口只能访问「已共享/已登记」的目录，`dir=C:\Windows` 这类请求返回 403。
- 更新接口只接受已入组或已配置来源的地址，并且校验 tar 条目、包名与版本。
- 工作区打包会排除 `.git`、`node_modules`、`.env`、`*.pem`、`*.key`、`id_rsa*`。

升级步骤：两边都把新版解压覆盖 `plugins/dsh-share` 与 `node_modules/@local/dsh-share`，然后各自重启 DSH，再重新配对一次（旧组的密钥不会自动同步）。

## 0.20.1 · 局域网邀请真正打通

**根因**：DSH 自带的 Web GUI 只监听 `127.0.0.1`（实测 `netstat` 确认），跨机器根本访问不到插件路由，所以"发起邀请 → 对方弹窗"在双机环境下必然失败。之前单机双实例能用，是因为走的是回环。

**改法**：插件自己开一个协作监听 `0.0.0.0:48900`（被占用就 48901…48919）。广播里带 `peerPort`，邀请和配对都打这个端口；这个端口来的请求**不享受**"本机来源免 token"的旁路，必须带 token。

**防火墙**：Windows 默认会拦入站。管理员 PowerShell 执行一次（端口段按你实际用的加）：

```powershell
netsh advfirewall firewall add rule name="DSH Share Peer" dir=in action=allow protocol=TCP localport=48900-48920
```

**验证**：插件面板「建立连接」标题下会显示 `协作端口 489xx`。对方机器访问 `http://<你的局域网IP>:489xx/dsh-share/api/health` 应返回 `{"ok":true}`。

**测试**：`test-invite-lan.mjs` 6/6（发现 → 邀请 → 待同意 → 接受成组）、`test-peerport.mjs` 8/8（端口独立、无 token 403、带 token 200、邀请投递）。

## 0.20.3 · 共享工作区送达修复（对方不可达）

**现象**：组里有成员，但点「共享我的工作区」报 `发送失败：对方不可达`。

**根因**：`/workspace/send` 只查 `state.lanPeers`（UDP 广播表）。通过配对码加入的成员如果不在同一广播域，或者广播过期，就查不到地址；另外对端 `/workspace/offer` 不是公开路由，跨端口投递时又没带 token，于是先 404 再 403。

**改法**：
1. 新增可达地址表 `state.reach`（内存 + `dsh-share/reach.json` 落盘，最多 80 条）：
   - 收到 presence 广播 → 记 `http://源IP:peerPort`
   - 配对成功（`/pair/redeem`）→ 记下请求来源 `remoteAddress:from.peerPort`，同时写进 `group.members[].endpoint`
   - 一切成功往返过的 `recordPeer` 都会写入
2. `resolvePeerBase(state, peerId)` 统一解析顺序：局域网广播 → 可达表 → peerEndpoints → 组成员 endpoint
3. `/workspace/send`、`/invite`、任务派发全部改用它；错误文案改成 `peer-unreachable（让对方点一次发起邀请或重新配对）`
4. 所有点对点 POST 补上 `x-dsh-share-token`：workspace/offer（广播+单人）、invite/incoming、invite/ack、lease/update、task/receive、files/put、plugin/export 下载
5. `/status` 增加 `reach` 字段，可直接看到"我记得对方在哪个地址"

**测试**：`test-m15-reach.mjs` 6/6 —— B 用「配对码@地址」跨网络加入 → A 记录 B 可达地址 → A 共享工作区送达 → B 收件箱出现工作区邀请。
