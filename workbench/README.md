# 个人工作台 · 统一登录门户 + 轻后台

一个 Apple 毛玻璃风格的门户：**一套用户名和密码登录全部系统**，左侧边栏点系统就右侧内嵌打开（不再二次输入子站密码）；`/admin` 后台可以管理站点、设置和用户。

服务端**单容器、几乎零第三方依赖**（只用 Node 内置模块；仅内联了 1 个 MIT 的 `vendor/bcryptjs.js`，用于校验旧系统迁移来的 bcrypt 密码哈希，并在写回报价系统时生成 bcrypt 哈希），数据存 JSON 文件。

## 核心能力

- **统一登录（SSO）**：在门户登录一次，浏览器拿到主机级签名 Cookie（Cookie 不区分端口），同一主机下所有子站端口共享登录态。
- **登录页**：毛玻璃主视觉卡片（流动光晕背景 + 细颗粒、卡片顶部高光、指针跟随的柔光、输入框图标与焦点光环、按钮扫光与加载态），支持密码显隐、大写锁定提示、错误气泡提示；浅色/深色自动适配，`prefers-reduced-motion` 下关闭动效。
- **门户沿用同一套视觉**：登录页的极光光晕背景（三颗缓慢流动的光球 + 颗粒 + 暗角）在登录后继续作为门户背景；侧边栏与主区是 30px 大圆角玻璃面板（顶部细高光线、深投影、30px 毛玻璃），侧栏另有跟随指针的柔光；品牌标与头像用同一组发光渐变蓝，搜索框、顶栏圆钮、悬浮菜单、折叠条、空状态「单点通行已就绪」都沿用登录页的胶囊与玻璃材质。
- **侧边栏 + 内嵌门户**：左侧分组列出当前用户有权限的系统，点击即在右侧 iframe 打开；支持搜索、新窗口打开、刷新、移动端抽屉；刷新后记住上次所在系统。
- **侧边栏六种交互**（都内置在 `index.html`，不依赖外部库）：
  1. **滑动选中指示器**：高亮药丸形背景跟着当前系统平滑滑动；
  2. **平滑折叠**：顶栏左侧按钮 / `Ctrl+B` 收起为 78px 图标栏（文字淡出、图标居中），右侧内容同步变宽；`/` 或放大镜按钮可展开并聚焦搜索；
  3. **手风琴分组**：分组标题点击展开/收起，箭头旋转、子项依次展开，同一时间只开一个分组；
  4. **悬浮二级菜单**：收起状态下点击分组图标，在右侧弹出该分组的系统浮层（Esc、点外部、滚动自动关闭）；
  5. **拖右缘调宽**：侧边栏右侧边缘拖动可在 200–380px 之间调整，双击恢复 268px；
  6. **拖拽排序**：悬停菜单项/分组标题后按住右侧六点把手拖动，其余项平滑让位、松手归位；分组内系统顺序与分组顺序都可调。
  上述宽度、收起状态、展开的分组与拖拽顺序按登录账号保存在本机 `localStorage`（键 `wb.portal.v1:<用户名>`），不影响其他用户与服务器数据。
- **按人授权**：管理员可为每个普通用户勾选可访问的系统；未授权的系统请求由网关直接拦下（302 回门户并提示无权限），门户里也不显示。
- **子站免密进入**：网关校验通过后把 `X-Auth-User` / `X-Auth-Role` 传给子站，子站（已打 SSO 补丁的）按用户名自动建/匹配本地账号并登录。子站自己的登录页保留作备用。
- **后台用户管理**：新增 / 编辑 / 改密 / 禁用 / 删除用户、切换管理员与普通用户、按人勾选系统；保护规则：至少保留一个可用管理员，不能降级/禁用/删除自己。
- **站点与设置**：增删改站点、开关显示、行内排序、关联统一系统（key）、自定义标题/分区与「仅登录可见」、导入导出备份、回收站保留 7 天。

## 目录

```text
workbench/
├─ index.html              门户（登录页 + 侧边栏 + iframe 内嵌系统；从 /api/sites 读数据）
├─ admin.html              管理后台页面（站点 / 设置 / 回收站 / 用户管理）
├─ admin.css               后台样式
├─ admin.js                后台交互逻辑
├─ server.js               零依赖 Node 服务：静态托管 + JSON 接口 + 登录/会话 + 用户与权限校验
├─ seed-sites.json         首次启动的初始数据（2 个分区 + 7 个关联统一系统的站点）
├─ legacy-users.json       从各子站数据库汇总的旧用户清单（用户名 / 原密码哈希 / 所在系统 / 站内管理员），供 import-users 合并
├─ vendor/bcryptjs.js      内联的 bcrypt 校验实现（MIT，仅用于校验旧报价系统的 $2b$ 密码哈希）
├─ favicon.svg             SVG 站点图标
├─ manifest.webmanifest    PWA 清单（添加到主屏幕）
├─ apple-touch-icon.png    180×180 iOS 主屏幕图标
├─ icon-192.png / icon-512.png
├─ test/smoke.test.mjs     自动化冒烟测试（node:test，无依赖）
├─ package.json            仅提供 npm start / npm run hash / npm test，无需安装依赖
├─ Dockerfile
├─ docker-compose.yml      单独启动，宿主机端口 8090（统一部署请用仓库根目录的 compose）
├─ .dockerignore
├─ .env.example            管理员引导密码、端口、代理信任等配置模板
└─ README.md
```

## 快速开始

统一部署请直接看仓库根目录的 `README.md`（`docker compose up -d --build` 一次起网关 + 工作台 + 7 个站点）。只跑工作台本体：

```bash
cd workbench
cp .env.example .env
docker compose build
docker compose run --rm workbench node server.js hash "你的管理密码"
# 把输出的 ADMIN_PASSWORD_HASH='scrypt$...' 整行（含单引号）填进 .env
docker compose up -d
```

- 门户：`http://服务器IP:8090`
- 管理后台：`http://服务器IP:8090/admin`

> `ADMIN_PASSWORD_HASH` / `ADMIN_PASSWORD` **只在首次启动、`/app/data/users.json` 还不存在时**用来创建初始管理员 `admin`。之后改密码、加用户都在后台「用户管理」里完成，改 `.env` 不会覆盖已有用户。
>
> **单引号不要省**：哈希值里带 `$`，`.env` 里不加引号会被 Docker Compose 当成变量替换。密码里带 `$` 时，明文 `ADMIN_PASSWORD` 也请用单引号包住。

### 放在反向代理后面（HTTPS / 公网访问）

在 Nginx、Caddy、1Panel 后面时，把 `.env` 里的 `TRUST_PROXY` 改成 `1` 并重建容器：

- 登录失败锁定会按 `X-Forwarded-For` 的第一个地址（真实客户端 IP）计数；
- 代理传 `X-Forwarded-Proto: https` 时，登录 Cookie 自动带 `Secure`。

没有反向代理、直接暴露端口时请保持 `TRUST_PROXY=0`，否则客户端可以伪造 `X-Forwarded-For` 绕过锁定。

```nginx
location / {
    proxy_pass http://127.0.0.1:8090;
    proxy_set_header Host $host;
    proxy_set_header X-Forwarded-For $remote_addr;
    proxy_set_header X-Forwarded-Proto $scheme;
}
```

## 单点登录原理（与网关配合）

工作台是「统一登录 + 会话校验中心」，子站只需信任网关注入的身份头：

1. **登录一次**：浏览器在 `http://NAS:18090`（工作台）登录，拿到主机 `NAS` 的签名 Cookie（`HttpOnly`、`SameSite=Lax`，7 天）。
2. **网关校验**：每个子站端口由 Caddy 先 `forward_auth` 调 `GET /api/auth/verify`，并在请求里带 `X-Auth-Site: <系统 key>`（同时先剥掉客户端伪造的 `X-Auth-User` / `X-Auth-Role`）：
   - `401` 未登录 → 302 回门户登录页；
   - `403` 已登录但该用户没被授权这个系统 → 302 回门户 `?denied=1`（门户提示无权限）；
   - `200` 有权限 → 响应头带 `X-Auth-User`、`X-Auth-Role`，网关用 `copy_headers` 把它们传给子站。`X-Auth-User` 是 `encodeURIComponent(用户名)`：纯英文用户名不变，中文用户名（如「廖斌」）以 `%E5%BB%96%E6%96%8C` 形式传递，原子站读取该头后需 `urllib.parse.unquote` / `decodeURIComponent` 还原。
3. **子站自动登录**：子站开启环境变量 `SSO_HEADER_AUTH=1` 后，看到这两个头就按用户名自动创建/匹配本地账号并建立本子站会话；无这两个头时（直连子站）走子站原有的本地登录。
4. **门户内嵌**：门户按「当前主机 + 系统端口」拼出 `http://当前主机:端口/` 放进 iframe，因此 Cookie 天然带上、无需再登录。

```caddy
:18097 {
    route {
        request_header -X-Auth-User
        request_header -X-Auth-Role
        forward_auth workbench:8090 {
            uri /api/auth/verify
            header_up X-Auth-Site quote-system
            copy_headers X-Auth-User X-Auth-Role
            @unauth status 401
            handle_response @unauth { redir http://{http.request.host}:18090/ 302 }
            @forbidden status 403
            handle_response @forbidden { redir http://{http.request.host}:18090/?denied=1 302 }
        }
        reverse_proxy quote-system:5000
    }
}
```

注意：

- 统一系统清单（key、名称、端口）定义在 `server.js` 的 `MANAGED_SITES`；新增子站时同步改 `MANAGED_SITES`、门户 `index.html` 的 `SITE_PORTS`、`gateway/Caddyfile` 与 `docker-compose.yml`。
- Cookie 只在**同一主机名**下共享（IP 与主机名混用、或改成不同子域名都不共享）。
- `X-Auth-*` 头必须只在网关内网出现，且由网关先删除客户端伪造值再注入；子站不要直接暴露到公网。

## 后台能做什么

| 功能 | 位置 | 说明 |
| --- | --- | --- |
| 用户管理 | 顶部「用户管理」 | 用户列表（头像、角色、已授权系统、最近登录）；新增/编辑：用户名、显示名、密码、角色（管理员/普通用户）、按人勾选可访问系统、禁用；删除（不能删自己） |
| 站点管理 | 首页主体列表 | 增删改、显示开关、行内上移/下移；可「关联系统」把站点绑定到统一网关里的系统（地址可留空，门户用当前主机+端口内嵌） |
| 图标 | 编辑面板 | 10 个图标：书本 / 数学 / 实验 / 通讯录 / 通用 / 开发 / 数据 / 文档 / 日程 / 工具，配色跟随图标 |
| 工作台设置 | 顶部「设置」 | 标题（≤20 字）、副标题（≤40 字）、自定义分区（最多 8 个，名称 ≤12 字、提示 ≤24 字） |
| 仅登录可见 | 设置 → 分区开关 | 开启后该分区仅管理员可见；普通用户看不到该分区及其中的站点 |
| 导入 / 导出备份 | 顶部按钮 | 导出下载 `workbench-sites-日期.json`；导入会校验格式并**先自动备份当前数据**再替换 |
| 回收站 | 底部按钮 | 删除的站点先进入回收站，保留 7 天后自动清理，可随时恢复或彻底删除 |

### 角色与权限

| 能力 | 管理员 `admin` | 普通用户 `user` |
| --- | --- | --- |
| 访问全部 7 个系统 | ✅ | 仅被勾选的系统 |
| 进入 `/admin` 管理站点与用户 | ✅ | ❌（403） |
| 看到「仅登录可见」分区 | ✅ | ❌ |
| 被降级 / 禁用 / 删除 | 需保留至少一个可用管理员；不能操作自己 | 可被管理员操作 |

### 地址填写规则

| 你填的 | 实际跳转到 | 说明 |
| --- | --- | --- |
| 关联了系统（key），地址留空 | `http://当前主机:系统端口/` | 门户内嵌打开，自动免密 |
| `study.example.com` | `https://study.example.com/` | 普通外链：公网域名补 `https://` |
| `192.168.1.20:8088` | `http://192.168.1.20:8088/` | 局域网地址自动补 `http://` |
| 留空且未关联系统 | 不跳转 | 卡片显示「地址待填」 |
| `javascript:...`、`ftp://...`、带用户名密码的地址 | 拒绝保存 | 只接受 `http` / `https` |

## 登录与安全

- 多用户账号存 `users.json`；密码用 Node 内置 `scrypt` 加盐哈希；接口只返回公开字段，不含密码哈希。
- **迁移账号的原系统密码**存在用户记录的 `legacy[]` 里（原样保存各站的哈希，不存明文）：登录时先按工作台 scrypt 校验，不匹配再逐个用原算法校验（`bcrypt` / `werkzeug-scrypt` / `pbkdf2-sha256` / `scrypt-32`）。管理员在后台给该用户**重置密码后 `legacy` 清空**，旧系统密码随即失效。
- **站内管理员**（`siteRoles`）：迁移来的普通用户如果在某个原系统里是管理员（如报价系统的 `111`），访问该系统时 `/api/auth/verify` 才发 `X-Auth-Role: admin`；它在工作台里仍是普通用户、进不了 `/admin`，其它系统也按普通用户处理。
- 会话是 `HttpOnly` + `SameSite=Lax` 的 HMAC 签名 Cookie（payload：用户 id、用户名、密码指纹、过期时间）。每次请求实时查 `users.json`：**禁用、改密码、删除用户都会让该用户已登录的会话立即失效**；改自己密码时服务端自动重签 Cookie。
- 所有写操作要求 `X-Requested-With: workbench` 请求头，跨站表单无法伪造。
- 同一 IP 连续 5 次输错密码锁定 5 分钟；用户名不存在与密码错误返回同一提示。
- 保护规则：始终至少保留一个可用管理员；不能把自己降级为普通用户、不能禁用自己、不能删除自己。
- 未配置任何管理员时，`/api/admin/*` 返回 503，`/admin` 提示配置；门户 `/api/sites` 也需要登录（401）。
- `/api/auth/verify` 不信任请求自带的 `X-Auth-*` 头，只接受方法 GET/HEAD，响应 `Cache-Control: no-store`。

## 数据、备份与恢复

- 站点与设置：`sites.json`（`version: 2`）；用户：`users.json`。都在容器内 `/app/data/`，由命名卷 `workbench-data` 持久化。
- 写入采用「内存副本 → 写盘 → 替换」的事务式保存；写盘前自动快照 `backups/sites-时间戳.json`（保留 20 份）与 `sites.json.bak`；`users.json` 写入前保留 `users.json.bak`。
- 恢复：后台「导入备份」；或把 `backups/` 下的快照拷回 `sites.json` 后重启；`users.json` 可直接替换（重启生效）。
- 首次启动用 `seed-sites.json` 生成 `sites.json`，并在有 `ADMIN_PASSWORD(_HASH)` 时创建初始 `admin`；之后不再读取 seed。
- 文件损坏时会另存为 `*.corrupt-时间戳` 并用默认值重建，日志有提示。
- 旧版 v1 `sites.json` 可直接启动，自动补齐默认设置并把未知分区归到第一个分区。

## 本地预览（不用 Docker）

```bash
cd workbench
ADMIN_PASSWORD="你的密码" DATA_DIR=./data PORT=8090 node server.js
```

打开 `http://localhost:8090`（门户）和 `http://localhost:8090/admin`（后台，用户名 `admin`）。

### 运行测试

```bash
npm test        # 等价于 node --test test/smoke.test.mjs，需要 Node 20+
```

覆盖：静态资源、站点接口需登录、鉴权与 CSRF、网关校验（含 `X-Auth-Site` 授权与 403）、用户管理（新增/权限/改密/禁用/管理员保护）、迁移用户原密码登录与站内管理员角色、`import-users` 导入合并、历史站点自动关联系统、地址补全与字段校验、隐藏开关、分区内排序、回收站、导出导入与快照、自定义分区与受限分区、v1 升级、重启持久化、`TRUST_PROXY` 与 `Secure` Cookie、连续输错锁定。

## 接口一览

| 方法 | 路径 | 说明 |
| --- | --- | --- |
| GET | `/api/health` | 健康检查 |
| GET | `/api/auth/verify` | 供统一网关调用：需登录 Cookie；可按 `X-Auth-Site` 校验系统权限；成功 `200` + 响应头 `X-Auth-User` / `X-Auth-Role`；未登录 `401`；无权限 `403 {authenticated:true,forbidden:true}` |
| GET | `/api/sites` | 需登录：返回 `{ settings:{title,subtitle}, groups:[{key,title,hint,locked}], sites:[{id,group,name,desc,url,icon,key}], user, systems }`，只含当前用户可见的分区与已授权站点 |
| GET | `/api/admin/session` | `{ configured, authenticated, user|null, systems }` |
| POST | `/api/admin/login` | `{ "username": "...", "password": "..." }`（`username` 省略时默认 `admin`） |
| POST | `/api/admin/logout` | 退出登录（清除 Cookie） |
| GET | `/api/admin/users` | 用户列表与系统清单（仅管理员） |
| POST | `/api/admin/users` | 新增用户 `{ username, displayName?, password, role, sites }`（仅管理员） |
| PUT | `/api/admin/users/:id` | 改显示名/密码/角色/授权系统/禁用（仅管理员） |
| DELETE | `/api/admin/users/:id` | 删除用户（仅管理员；不能删自己） |
| GET | `/api/admin/sites` | 全部站点（含已隐藏）、回收站、设置、系统清单（需管理员） |
| POST | `/api/admin/sites` | 新增站点（可带 `key` 关联系统） |
| PUT | `/api/admin/sites/:id` | 修改站点；可只传部分字段，如 `{ "visible": false }` |
| DELETE | `/api/admin/sites/:id` | 删除站点（移入回收站） |
| POST | `/api/admin/sites/:id/move` | `{ "direction": "up" }` 或 `"down"`，在同分区内移动 |
| GET | `/api/admin/export` | 下载完整备份 JSON（设置 + 全部站点，不含回收站与用户） |
| POST | `/api/admin/import` | 用备份 JSON 整份替换（先自动备份当前数据） |
| PUT | `/api/admin/settings` | 保存 `{ title, subtitle, groups: [{key?, title, hint, locked}] }` |
| POST | `/api/admin/trash/:id/restore` | 从回收站恢复站点 |
| DELETE | `/api/admin/trash/:id` | 彻底删除回收站里的站点 |

除 `/api/health`、`/api/auth/verify`、登录与静态页面外，接口都需要登录 Cookie；`/api/admin/*` 还需管理员角色与 `X-Requested-With: workbench` 请求头。

## 从旧版升级

- 旧 `sites.json` 会自动升级为 v2，但里面的示例站点**没有 `key`**，进 `/admin` 给每个站点选上「关联系统」（或删除 `sites.json` 让 seed 重建）。
- 首次启动会按 `.env` 密码创建初始 `admin`；之后的密码与用户都在后台管理。
- 后端下发的 `/api/sites` 结构改为顶层 `groups`（不再嵌在 `settings` 里）且需要登录，旧的门户页不兼容，升级时请把 `index.html` 一并更新。
- 之前用旧 compose 起过的容器：`docker compose up -d --build --force-recreate` 换成新镜像。

## 迁移旧系统用户（legacy-users.json）

把各子站数据库里已有的用户（用户名、原密码、所属系统）搬进工作台，做到「每个账号用原来那个系统的密码就能在工作台登录，且只能进自己有账号的系统」：

```bash
# 合并进 DATA_DIR/users.json（可重复执行；不覆盖已存在账号的密码和角色）
node server.js import-users                    # 默认读同目录 legacy-users.json
node server.js import-users ./legacy-users.json
```

服务运行期间执行也可以：服务端每个请求会比对 `users.json` 的修改时间与大小，文件被外部进程改写后自动重新加载（不用重启容器）；此后在后台改用户也基于最新数据，不会把刚导入的账号冲掉。

合并规则：
- 用户名已存在：只并集授权系统、并集站内管理员标记、按系统替换旧密码哈希；**已有 `passwordHash` 与 `role` 不动**（所以 `.env` 里的 admin 密码继续有效）。
- 不存在：新建为普通用户，`passwordHash` 留空，仅能用原系统密码登录；`sites` / `siteRoles` 对应它原来所在的系统与是否管理员。
- 导出结果里每个用户的 `legacy[]` 是 `{ system, algo, hash[, salt][, iterations] }`；`algo` 取值：`bcrypt`（报价系统）、`werkzeug-scrypt`（SSH / 打卡）、`pbkdf2-sha256`（通讯录，20 万次）、`scrypt-32`（考纲词汇）。

## 与各子站双向同步（sync-users / 后台按钮 / 保存即写回）

5 个有账号体系的子站（报价单 `quote-system`、SSH、通讯录 `txl`、暑假打卡 `zuoye`、考纲词汇 `vocab`）与工作台用户管理双向同步；单词背诵、公式手册没有账号体系，不参与。

**拉取：各系统 → 工作台**（后台「用户管理」→ **同步各系统用户** = `POST /api/admin/users/sync`，或 CLI `node server.js sync-users`）

- 数据目录：`/sources/<key>/`（容器内挂载，见根目录 `docker-compose.yml`，**可写**）或本地 `../apps/<key>/data/`；可用环境变量 `SYNC_SOURCES_DIR` 覆盖（多个目录用系统路径分隔符隔开，设了它就只看这些目录；拉取和写回都走这套路径）。
- 来源与密码算法：报价 `quote_system.db`（`user` 表，bcrypt）、SSH `ssh_web.db`（`users` 表，werkzeug-scrypt；`active=0` 不同步）、通讯录 `txl.db`（`users` 表 + salt，pbkdf2-sha256 20 万次）、打卡 `tasks.db`（`users` 表 `password` 列，werkzeug-scrypt）、考纲词汇 `users.json`（scrypt-32）。拉取时 SQLite 会先复制到临时目录再读，兼容 WAL；依赖 Node 22.13+ 内置的 `node:sqlite`。
- 新用户名：建为普通用户、`sites=[该站]`、`passwordHash` 留空、`legacy` 存该站原哈希；子站里是管理员的写入 `siteRoles[该站]='admin'`（进该站仍是管理员，工作台本身仍是普通用户）。同名账号跨多个系统时合并成一条用户。
- 已有用户名：并集补授权/站内管理员（子站取消管理员也会同步取消）并刷新该站旧哈希；不改工作台 `role` 与 `passwordHash`。后台手动收回的授权记在 `revoked[]`，同步时不会被加回（重新勾选即从 `revoked` 移除）。
- 用户名不符合 `^[\p{L}\p{N}][\p{L}\p{N}_.-]{1,23}$`（2–24 个字符，字母、数字或中文开头，可用字母、数字、中文、下划线、点、短横线；中文如 `廖斌` 也可用）的账号会跳过并在结果中说明。
- 中文用户名的 SSO：`/api/auth/verify` 把 `X-Auth-User` 做 `encodeURIComponent`（HTTP 头只能传 ASCII），子站读取时用 `urllib.parse.unquote`（Python）/ `decodeURIComponent`（vocab）还原；纯英文用户名编码后不变，旧子站不受影响。
- 只读诊断：`node server.js sync-check`（或 `docker compose exec workbench node server.js sync-check`）会列出每个系统实际找到的数据文件路径、读到的账号名单、以及同步时会被新增 / 跳过的账号，用于排查「子站里有账号但同步不到」（多数是数据文件路径不对，或账号建在另一套实例里）。后台同步结果提示也会显示「读取：报价单管理系统 N 个账号…」。

**写回：工作台 → 各系统**（新建 / 编辑用户保存时自动执行，写 `SYNC_WRITERS` 中对应站点的库）

- 新增用户 / 重设密码：按各站原算法生成新哈希并更新（缺账号就 `INSERT`/写入），已有同名则合并并改成新密码；`legacy` 记录每次写入的哈希。
- 改角色 / 显示名 / 禁用 / 新增授权系统：更新已有账号的角色、打卡显示名 `display_name`、SSH `active`；新授权但系统里还没有账号的用随机密码补建一条并标记该站密码不一致。
- 删除工作台用户不会删除子站账号与数据。
- 写入需要 workbench 容器能以 root 写宿主上的子站数据目录：`Dockerfile` 已改为 `USER root`（原为 `node`），根 `docker-compose.yml` 的 `/sources/*` 挂载去掉了 `:ro`。`vocab` 的 `server.js` 已支持在 `users.json` 被外部修改后自动重读。

**密码一致性状态（`users.json` 字段）**

- `pwConflict: string[]`：确认密码不一致的系统 key（含伪 key `'workbench'` 表示工作台自己的密码）。来源：登录时逐个校验哈希发现不匹配、同步时发现某站哈希被单独改过、写回失败等。
- `pwChecked: boolean`：`false` 表示合并自多系统但还没能确认密码一致（或写回未全部完成）；`true` 表示已确认一致（含只有一个凭证）。
- 登录成功时按本次输入的密码核对所有凭证并更新这两个字段；`publicUser` 输出 `pwConflict`、`pwChecked`、`hasPassword`、`sources`，后台据此显示「密码不一致 / 密码待统一」徽章并在同步结果中提示「需重设密码」。
- 后台把密码重设为统一值并写回全部已授权系统后，冲突清除。

## 常见问题

- **后台提示「管理后台还没有启用」**：`users.json` 不存在且 `.env` 没填 `ADMIN_PASSWORD_HASH` / `ADMIN_PASSWORD`。
- **管理员密码忘了**：停容器后删除数据卷里的 `/app/data/users.json`（会连同其他用户一起清空），确认 `.env` 里有 `ADMIN_PASSWORD` 或哈希，再启动即按 `.env` 重建 `admin`。
- **普通用户看不到某个系统**：让管理员在「用户管理」里勾选该系统；同时确认该站点已关联系统（`key`）。
- **点系统提示「没有权限」**：网关校验返回 403，对应用户没有被授权该系统，或站点关联的 key 与网关 `X-Auth-Site` 不一致。
- **门户白屏 / 空白框**：先用「新窗口打开」确认子站本身能起来（`docker compose ps` / 日志）；地址栏主机名需与登录时一致。
- **首页看不到刚加的站点**：确认站点显示开关打开、所在分区未被设为「仅登录可见」（普通用户）且已授权该系统。
- **容器里写数据失败 / 提示 500**：检查卷权限；改成绑定宿主机目录 `./data:/app/data` 时要保证对 uid 1000 可写。写回子站失败（用户管理面板显示「未写回：xx 系统（数据目录未挂载/写入失败）」）时，确认根 compose 把 5 个子站 `data/` 挂到了 `/sources/<key>` 且 workbench 以 root 运行（`docker compose exec workbench ls -la /sources` 应能看到各站文件并可写）。
