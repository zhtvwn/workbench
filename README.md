# E:\整合 · 个人工作台统一部署

一个 Caddy 网关 + 工作台 + 7 个站点，全部跑在同一个 Docker 网络里：

```
E:\整合
├─ docker-compose.yml     总编排：网关、工作台、7 个站点（唯一需要执行的 compose）
├─ .env.example           环境变量模板（管理员密码、SSH 密钥等）
├─ gateway/Caddyfile      网关与鉴权配置（forward_auth → 工作台 /api/auth/verify）
├─ workbench/             工作台本体（统一登录页 + 侧边栏门户 + /admin 后台与用户管理）
└─ apps/
   ├─ quote-system/  报价单管理
   ├─ danci/         初中英语单词背诵
   ├─ gongshi/       初中数理化公式手册
   ├─ ssh/           SSH 在线运维平台
   ├─ txl/           通讯录
   ├─ zuoye/         初二暑假打卡（含 uploads 学生照片）
   └─ vocab/         初中考纲词汇
```

> `apps/*/docker-compose.yml` 是各项目原来单独运行用的，统一部署后**不再使用**，以根目录的 `docker-compose.yml` 为准。

> **与旧容器共存**：NAS 上原来单独部署的旧容器（`quote-system / danci / gonshi-formula / ssh-online / tel / zuoye-app / vocab-app`）保持不动也能一起跑——本编排**不设置 `container_name`**，新容器自动命名为 `workbench-<服务>-1`；自定义镜像名统一加 `wb-` 前缀，不会覆盖旧镜像标签；新栈只用宿主机 18090–18097，旧容器继续占 5000/3333/8080/8500/8800/9090。两套实例的数据目录互相独立（新栈用 `apps/*/data`），注意哪套的数据才是最新的。

## 一、部署步骤（在 NAS 上）

```bash
cd /vol1/1000/docker/zhenghe   # NAS 上的整合目录
cp .env.example .env         # 编辑 .env，至少设置管理员密码
docker compose up -d --build
docker compose ps
```

设置管理员密码（只在**首次**启动、数据卷里还没有用户时用来创建初始管理员账号 `admin`）：

```bash
docker compose run --rm workbench node server.js hash "你的管理密码"
# 把输出的 ADMIN_PASSWORD_HASH='scrypt$...' 整行（含单引号）填进 .env，再 docker compose up -d
```

> 之后新增用户、改密码、授权系统都在后台「用户管理」里完成，**不再依赖 `.env`**（即使改了 `.env` 也不会覆盖已有用户）。

### 从旧版（单管理员、站点填完整地址）升级

1. 子站应用打过 SSO 补丁，**必须重建**：`docker compose up -d --build`（旧容器 `tel / quote-system …` 不受影响，仍然跑在旧端口）。
   - **`gateway/Caddyfile` 改过以后一定要重启网关**：`docker compose restart gateway`（或 `docker compose up -d --force-recreate gateway`）。Caddy 只在启动时读配置，`docker compose up -d` 不会因为挂载文件内容变了就重建容器；网关若仍用旧配置，只会传 `X-Auth-User`、不传 `X-Auth-Role`/`X-Auth-Site`，表现就是「管理员进了子站却没有管理员功能」，而且按人授权也拦不住。
2. `workbench-data` 卷里旧的 `sites.json` 仍是以前示例站点（没有「关联系统」）。两种处理任选其一：
   - 在 `http://NAS:18090/admin` 里逐个编辑站点，把「关联系统」选成对应系统（地址可留空）；
   - 或者删掉卷里的站点数据让它按新的 `seed-sites.json` 重新初始化（不影响 `users.json`，但会清掉站点排序/隐藏等旧配置）：
     ```bash
     docker compose run --rm workbench rm -f /app/data/sites.json
     docker compose up -d --force-recreate workbench
     ```
3. 后台登录页现在要**用户名 + 密码**：用户名填 `admin`，密码是原来 `.env` 里的那个。
4. 之前若已登录过，用户名/权限模型变了，旧 Cookie 会失效，重新登录一次即可。

## 二、访问地址（同一台主机，换成 NAS 的 IP）

> 端口之所以用 1809x，是因为 NAS（QNAP）上原方案用的 5000/8080/8500/8800/9090/3333 已被占用。全部 8 个端口只在 `gateway` 一个容器上发布。

| 端口 | 站点 | 登录要求 |
|---|---|---|
| 18090 | **工作台门户**（登录页 + 侧边栏 + 内嵌系统）；`http://NAS:18090/admin` 是管理后台 | 一套账号统一登录 |
| 18097 | 报价单管理系统 | 经门户进入自动识别身份，无需再输密码 |
| 18096 | 初中英语单词背诵 | 同上（本身无登录） |
| 18092 | 初中数理化公式手册 | 同上（本身无登录） |
| 18091 | SSH 在线运维平台 | 同上（自带登录页仅作备用） |
| 18094 | 通讯录 | 同上（自带登录页仅作备用） |
| 18093 | 初二暑假打卡 | 同上（自带登录页仅作备用） |
| 18095 | 初中考纲词汇 | 同上（自带登录页仅作备用） |

## 登录与单点登录

**使用方式**：打开 `http://NAS:18090` → 输入一次用户名和密码 → 左侧栏点任意已授权系统，右侧直接内嵌打开，**不用再输各系统的账号密码**；工具栏上也能点「新窗口打开」。

**原理**（同一主机、不同端口 → 同一个主机名，Cookie 不区分端口）：

1. 在 `18090` 登录后，浏览器拿到主机 `NAS` 的签名 Cookie（7 天有效；改密码/禁用账号会让旧会话立即失效）。
2. 门户里点某个系统，iframe 加载 `http://NAS:<系统端口>/`；Caddy 的 `forward_auth` 把请求连同 `X-Auth-Site=<系统key>` 交给工作台 `/api/auth/verify`：
   - `401` 没登录 → 302 回 `http://NAS:18090/` 登录页；
   - `403` 已登录但**管理员没给这个用户勾选该**系统 → 302 回 `http://NAS:18090/?denied=1`（门户会提示「没有权限」）；
   - `200` 有权限 → 把 `X-Auth-User` / `X-Auth-Role` 传给子站（Caddy 先剥掉客户端伪造的同名头）。
3. 子站（quote-system / ssh / txl / zuoye / vocab）设置了 `SSO_HEADER_AUTH=1`：读到这两个头就按用户名自动创建/匹配本地账号并登录，所以子站内部无需任何操作。`danci` / `gongshi` 本身没有登录。
4. **子站原有登录页保留作备用**：脱离门户直接访问某个端口（或网关关闭时）仍可用该站自己的账号密码登录；正常从门户进入不会再看到它。

## 用户管理（后台）

打开 `http://NAS:18090/admin` → 右上角「用户管理」：

- **新增 / 编辑用户**：用户名（创建后不可改）、显示名、密码、角色（**管理员** / **普通用户**）。
- **按人授权**：普通用户下面会列出 7 个系统，勾选他/她可以访问的系统；未勾选的系统由网关直接拦下，门户里也不显示。
- **管理员**：自动拥有全部系统，且能看到「仅登录可见」的分区。
- **禁用**：禁用后无法登录，已登录的会话立即失效（保留数据，随时可再启用）。
- **删除**：不能删自己；系统始终至少保留一个可用管理员（不能把最后一个管理员降级、禁用或删除）。
- **改密码**：改谁的就让谁已登录的会话失效；改自己的当前会话会自动续签，不会被踢出。
- 用户数据存在 `workbench-data` 卷的 `/app/data/users.json`，建议随卷一起备份。

注意：
- **始终用同一个地址访问**（建议都用 NAS 的 IP，或都用同一个主机名）；IP 和主机名混用会导致 Cookie 不共享、需要重新登录。
- 所有端口都只由 `gateway` 一个容器对外发布，站点容器在内部网络监听，外部无法绕过网关直连站点（不要再去各 `apps/*` 目录单独 `docker compose up`）。
- 如以后改用域名 + HTTPS：Caddyfile 里把 `:端口` 换成 `站点.域名`，`redir` 里的 `http://` 改 `https://` 并去掉 `:18090` 即可，应用不用动；但每个子站会变成不同域名，Cookie 不再共享（SSO 需另配同域 Cookie 或 JWT）。

## 原各系统账号迁移（一一对应）

各子站数据库里原有的用户名和密码已经汇总到 `workbench/legacy-users.json`，用一条命令并入工作台（不存明文，直接按各站原算法校验原哈希）：

```bash
docker compose build workbench && docker compose up -d workbench
docker compose exec workbench node server.js import-users
# 旧版工作台镜像不会自动重载，执行后再重启一次：docker compose restart workbench
```

执行后**不需要重启**：`import-users` 写入的是卷里的 `/app/data/users.json`，工作台检测到文件变化会在下一次请求时自动重载，刷新后台「用户管理」即可看到 7 个账号。若仍只看到 `admin`，先确认文件确实写进去了：

```bash
docker compose exec workbench node -e "const u=require('/app/data/users.json').users; console.log(u.map(x=>x.username).join(', '))"
```

导入后工作台账号（**密码就是它原来那个系统的密码**）：

| 账号 | 可进系统 | 角色说明 |
| --- | --- | --- |
| `admin` | 全部 | 工作台管理员；`.env` 里的密码仍有效，原 5 个子站 admin 的密码也都能登录 |
| `123`、`testuser456`、`testuser` | 仅报价单管理系统 | 普通用户（与报价系统原角色一致） |
| `111` | 仅报价单管理系统 | 工作台普通用户；进报价系统时仍是其**管理员**（站内管理员） |
| `user` | 仅珠海传媒集团通讯录 | 普通用户 |
| `wcf` | 仅初中考纲词汇 | 普通用户 |

规则与注意：
- **导入阶段不改原站数据库**：`import-users` 只读取各站库、把原密码哈希记进工作台；之后在后台改密/改角色会写回对应子站（见下一节）。
- **权限一一对应**：只能进自己有账号的系统，门户侧边栏也只显示这些系统；未勾选的系统由网关 403 拦下。
- **站内管理员**：`111` 这类在原系统是管理员、在其它系统没有身份的用户，工作台里是普通用户（进不了 `/admin`），但访问报价系统时网关仍以 `admin` 角色传给子站，报价系统里权限不变。
- 在后台给某个迁移用户**填写新密码并保存**后，新密码会写回各已授权系统，原系统旧密码随之失效。
- `import-users` 可重复执行：只补缺的系统授权和旧密码哈希，不会覆盖已有账号的密码与角色。
- `danci`（单词背诵）和 `gongshi`（公式手册）没有用户体系，不涉及迁移。

## 用户管理双向同步（各系统 ⇄ 工作台）

后台「用户管理」与 5 个有账号体系的子站（报价单、SSH 运维、通讯录、暑假打卡、考纲词汇；单词背诵、公式手册无账号）双向同步。

**工作台 → 各系统（保存即写回，不用手动点）**

| 在后台做的操作 | 写回各系统的效果 |
|---|---|
| 新增用户 | 按统一密码在所勾选的系统里建账号（管理员为全部 5 个）；某系统里已有同名账号时合并，并把它的密码改成这次设置的密码 |
| 修改密码 | 新密码写回所有已授权系统（缺账号就补建），子系统旧密码随之失效，各系统密码恢复一致 |
| 改角色 / 显示名 / 禁用 / 新增授权系统 | 更新各系统里已有的同名账号（角色、打卡显示名、SSH 启停）；新授权但还没有账号的系统会用随机密码补建一条（可用 SSO 进入，不能用该随机密码本地登录），并提示「重设统一密码」 |
| 删除用户 | **不删除**子站里的账号与业务数据（只收回登录与访问权）；需要的话到对应子站单独删除 |

- 保存后用户管理面板顶部会显示写回结果（新建/更新了哪些系统）；若某系统未挂载或写入失败，会列出原因。
- 仅授权了单词背诵、公式手册的用户不涉及写回（这两个站没有账号体系）。

**各系统 → 工作台（后台「同步各系统用户」按钮，或 `docker compose exec workbench node server.js sync-users`）**

- 子站里新建、改密、改角色的账号都会合并进工作台：并集授权、同步站内管理员标记（子站取消管理员也会同步取消）、刷新该系统的密码哈希。
- 多个系统里的同名账号自动合并成一条工作台用户；后台手动收回的系统授权（`revoked`）不会被重新补回。
- 重复执行无副作用；子站里停用的 SSH 账号（`active=0`）不同步；用户名不符合规则的跳过并列出。用户名规则：**2–24 个字符，字母、数字或中文开头，可用字母、数字、中文、下划线、点、短横线**（如 `廖斌`、`zhangsan` 均可；带 `@`、空格、单字符的不行）。中文用户名通过网关注入 `X-Auth-User` 时会 percent-encode，各子站读取时解码还原（quote / ssh / txl / zuoye / vocab 均已适配，需连同最新镜像一起重建）。
- 同步后提示里会显示「读取：报价单管理系统 N 个账号、SSH N 个…」，可据此确认每个系统实际读到了多少账号；某系统显示「未读到」说明挂载或数据文件路径不对。
- 排查「子站里明明有某用户却同步不到」：在 NAS 上执行只读诊断 `docker compose exec workbench node server.js sync-check`，会列出每个系统实际找到的数据文件路径、读到的账号名单、以及会被新增/跳过的账号。若名单里没有刚建的用户，通常是在**另一套实例**（如旧的独立容器、旧端口）里建的账号，数据写进了另一个库。

**合并时的密码一致性提示**

- 不同系统的密码哈希算法不同，无法直接比对两条哈希是否同一密码，所以合并后的账号会先标为 **「密码待统一」**（黄色徽章），同步结果里列出「需重设密码」。
- 当有人用该账号成功登录一次后，工作台会逐个核对其余系统的哈希：全部匹配 → 提示清除；有的不匹配 → 标为 **「密码不一致」** 并列出是哪些系统（含「工作台」）。
- 同步/写回时若发现某系统的密码哈希在别处被单独改过（与工作台记录的不同），也会标为「密码不一致」。
- 处理方式：在后台点开该用户，**填写新密码保存**，就会写回所有已授权系统，密码统一、提示清除。
- 各系统合并进一个工作台账号的授权与数据不受影响（各站进度、报价单、通讯录等仍在各自库里）。

**实现说明**

- workbench 容器以 **root** 运行，并把 5 个子站数据目录**可写**挂载到 `/sources/<key>`（`docker-compose.yml`）；后台保存时直接写入各站自己的 SQLite / `users.json`，各站用户管理页面立即可见。明文密码只在保存请求中使用，不落盘。
- 写入的密码哈希按各站原算法生成：报价 `bcrypt`、SSH/打卡 `werkzeug-scrypt`、通讯录 `pbkdf2-sha256`、考纲词汇 `scrypt-32`。
- 考纲词汇 `apps/vocab/server.js` 已支持在 `users.json` 被外部修改后自动重读，无需重启 vocab。
- 写回 SQLite 时会尽量保持原数据文件属主（`uid/gid` 不变，连同 `-wal/-shm`），避免打卡等以非 root 身份运行的容器写不了自己的库；属主保持失败也不影响写入本身。

> 升级提示：本次改了 `workbench/Dockerfile`（root 运行）、`docker-compose.yml`（`/sources` 可写）和 `apps/vocab/server.js`，需要重建 **workbench 与 vocab** 两个镜像并重建容器：
> ```bash
> cd /vol1/1000/docker/zhenghe
> docker compose build workbench vocab
> docker compose up -d --force-recreate workbench vocab
> docker compose exec workbench ls /sources    # 应列出 5 个目录
> ```
> 升级后已有的多系统账号（如 `admin`）可能会显示「密码待统一 / 密码不一致」，属正常提示：点开它重设一次密码即可统一各系统。

## 新增一个系统（接入网关 + 用户互通清单）

新系统放 `apps/<key>/`，`<key>` 用小写英文，需与 `MANAGED_SITES`、`Caddyfile`、`SITE_PORTS`、`/sources/<key>` 中的写法完全一致。按需要的「用户互通」程度选档：

| 档位 | 适用 | 要做的事 |
|---|---|---|
| A 纯 SSO（无本地账号） | 像公式手册、单词背诵：不需要自己的用户表，只认网关头 | 第 1–3 步 |
| B SSO + 只读同步 | 新系统有本地账号库，工作台后台要能看到这些账号 | A + 第 4 步「读取」 |
| C SSO + 双向同步 | 与报价/SSH/通讯录/打卡/考纲词汇同等：后台建号/改密写回，子站建号可回读 | A + 第 4 步「读取 + 写入」 |

**1. 网关与编排（所有档位）**

- `docker-compose.yml`：新增服务 `<key>:`（若走 SSO 需 `environment: SSO_HEADER_AUTH=1`，数据卷挂载见下）；`gateway.ports` 增加 `18098:18098`（现有已占 18090–18097，依次往后排）；`workbench.volumes` 增加 `./apps/<key>/data:/sources/<key>`（**不要加 `:ro`**，写回账号需要可写；workbench 容器已是 root，会自动保持原数据文件属主）。
- `gateway/Caddyfile`：新增端口块 `:18098 { import app_sso <服务名>:<容器内端口> <key> }`。`app_sso` 模板会自动剥离客户端伪造的 `X-Auth-*` 头、带 `X-Auth-Site: <key>` 调 `workbench:8090/api/auth/verify`、放行时回填 `X-Auth-User` / `X-Auth-Role`，401/403 跳回 `18090`。
- 改完 `docker compose up -d`，再 `docker compose restart gateway`（Caddyfile 是挂载进去的，需要重启网关才生效）。

**2. 新系统自身读 SSO 头（所有档位）**

- 读 `X-Auth-User` 时**必须解码**：网关传的是 percent-encode 值（兼容中文用户名），Python 用 `urllib.parse.unquote`，Node 用 `decodeURIComponent`。
- 读 `X-Auth-Role`（`admin` / `user`，缺失按普通用户处理），用于同步站内管理员。
- 看见头就按该用户名自动登录（子站没有同名账号时自动建一条随机密码本地账号，保留本地登录作备用）；没带头时走原子站自己的登录页。用环境变量（如 `SSO_HEADER_AUTH=1`）做开关。
- 本地已有账号时直接沿用并同步角色，不覆盖其密码。

**3. 工作台登记（所有档位）**

- `workbench/server.js` 的 `MANAGED_SITES` 增加 `{ key: '<key>', name: '显示名', port: 18098 }`。加完后：后台「用户管理」的授权勾选、站内管理员、站点管理的「关联系统」下拉自动出现；`/api/auth/verify` 才会认可 `X-Auth-Site: <key>`（未登记的 key 普通用户会 403）。
- `workbench/index.html` 的 `SITE_PORTS` 增加 `<key>: 18098`。加完后门户按「当前主机名 + 端口」内嵌该站，无需在站点里填 URL；不改它则只能当普通外链按 `url` 新窗口打开。
- 门户卡片：已部署环境在后台「站点管理 → 新建站点」添加（名称、描述、分区、图标，地址留空，**关联系统**选新 key）。`seed-sites.json` 只用于全新初始化，可顺手补一条保持一致。
- 重建 `workbench` 镜像后生效（`docker compose build workbench && docker compose up -d --force-recreate workbench`）。

**4. 账号数据互通（B / C 档，均在 `workbench/server.js`）**

- **读取（B 起）**：`SSO_SYNC_SOURCES` 加一项 `{ key: '<key>', read() { ... } }`，返回数组 `[{ username, admin, active?, legacy }]`；`legacy = { system: '<key>', algo, hash[, salt][, iterations] }`。SQLite 用 `querySqliteSnapshot(file, 'SELECT ...')`（先做快照再读，兼容 WAL、不会锁住子站库），文件路径用 `resolveSyncFile('<key>', '<库文件名>')`（认 `/sources/<key>/<文件>` 与 `/sources/<key>/data/<文件>`）。同时把库文件名加进 `SYNC_SOURCE_FILES`，供 `sync-check` 诊断输出。
- **写入（C 档）**：`SYNC_WRITABLE_KEYS` 加 `'<key>'`；`SYNC_WRITERS` 加 `<key>(spec)`。`spec = { username, displayName, role: 'admin'|'user', disabled, password|null, passwordOnlyOnCreate }`；SQLite 用 `openSqliteWrite(file)`，并在 `finally` 里 `db.close()` + `restoreOwner(file, owner)`（配 `rememberOwner(file)`）；JSON 库仿 `writeVocabUsers`（写临时文件后 rename + `restoreOwner`）。必须返回 `{ created, updated, absent, passwordSet, legacy }`，其中 `legacy` 是本次写入或读回的该站哈希记录（用于跟踪密码一致性）。授权联动是自动的：管理员对所有 `SYNC_WRITABLE_KEYS` 生效，普通用户按后台勾选的 `sites` 写回。
- **新哈希算法**：现有只支持 `bcrypt` / `werkzeug-scrypt` / `pbkdf2-sha256` / `scrypt-32`。若新系统算法不同，要在 `LEGACY_ALGOS` 加名字、`verifyLegacyPassword()`（约 148 行起）加校验分支、`makeLegacyCredential()` 加生成分支；否则 `normalizeLegacyEntry` 会丢弃该记录，表现为「同步读不到 / 写回不生效」。

**5. 验证**

```bash
docker compose build <key> workbench && docker compose up -d --force-recreate <key> workbench
docker compose restart gateway
docker compose exec gateway caddy validate --config /etc/caddy/Caddyfile
docker compose exec gateway grep -c X-Auth-Role /etc/caddy/Caddyfile   # 每多接一个站应 +1
docker compose exec workbench node server.js sync-check                # B/C 档：应列出新系统的数据文件与账号名单
```

后台验证顺序：给测试用户勾上新系统 → 从门户点进去应免登录（管理员账号要带出管理功能）；C 档再反过来测两条：在新系统本地建一个账号 → 后台点「同步各系统用户」应能读出；后台新建用户并勾选新系统 → 新系统用户管理里应出现该账号。

> 说明：只需要`登录互通`、不需要同步账号库的系统（类似 gongshi、danci）做到第 3 步即可，**不要**加入 `SYNC_WRITABLE_KEYS`；后台授权列表里勾选它就能控制谁能访问。数据目录只读挂载（`:ro`）不影响 SSO，只有需要写回账号的系统才必须可写。

## 三、改端口

整个网关的端口都定义在两处：`docker-compose.yml` 的 `gateway.ports`，以及 `gateway/Caddyfile` 里每个块头的 `:端口` 和 `redir` 里的 `18090`。换段时这三处同步改（左侧宿主机端口、右侧容器内监听端口、重定向端口）；各站点**容器内**端口（workbench:8090、ssh:5000 等）不用动。

## 四、排查

```bash
docker compose ps                     # 看各容器状态（quote-system/workbench 有健康检查）
docker compose logs -f gateway        # 网关日志
docker compose logs -f workbench      # 登录/校验日志
docker compose exec gateway cat /etc/caddy/Caddyfile | head   # 确认配置挂进去了
docker compose exec gateway caddy validate --config /etc/caddy/Caddyfile   # 校验 Caddyfile
```

- 访问站点一直跳 18090 登录页：说明未登录或 Cookie 不在——先确认浏览器当前地址的**主机名**与登录时完全一致。
- **工作台管理员进入子站后没有管理员功能**：先确认网关是不是还在用旧配置（旧版只 `copy_headers X-Auth-User`，不传 `X-Auth-Role`）：`docker compose exec gateway grep -c X-Auth-Role /etc/caddy/Caddyfile` 应输出 ≥ 7，然后 `docker compose restart gateway`；刷新子站即可恢复（子站补丁已做防降权：缺角色头时不会再把原管理员改成普通用户，且同一会话内也会按网关角色同步）。若子站日志出现 `SSO 请求缺少 X-Auth-Role`，说明网关配置仍不对。
- 跳回 18090 且地址带 `?denied=1`：已登录但这个账号没被授权该系统 → 让管理员在后台「用户管理」里勾选。
- 门户里某个系统一直转圈/白屏：先用「新窗口打开」试；若是新版升级后首次使用，注意 `X-Frame-Options` 之类的限制只对直连有效，经网关的同源端口内嵌正常。
- 后台登录提示用户名或密码不对：用户名是 `admin`（或你新建的管理员），忘记密码可停服后编辑卷里 `users.json`……更简单的是删掉 `/app/data/users.json` 再重启（会按 `.env` 的 `ADMIN_PASSWORD`/`ADMIN_PASSWORD_HASH` 重建初始 `admin`，其他用户需重加）。
- 访问返回 502：对应站点容器没起来或构建失败，`docker compose ps` + `docker compose logs <服务>` 看原因。
- 静态站点（vocab/gongshi）数据目录只读挂载，改数据后重启即可；上传类（zuoye）确认 uid 1000 对 `uploads/ data/` 有写权限。

## 五、常见默认账号（仅直连子站或子站登录页备用时用，正常经门户不需要）

- 报价系统：admin / admin123（见 `apps/quote-system/README.md`）
- SSH 平台：admin / admin123（或 `.env` 里的 `SSH_ADMIN_USERNAME/SSH_ADMIN_PASSWORD`）
- 初中单词：admin / admin123（`http://NAS:18095/admin.html`）
- 通讯录：见 `apps/txl/README.md`
- 其他见各自 README。

> 经网关 SSO 登录时，子站会自动为工作台里的同名用户建本地账号（随机密码、不可本地登录）；管理员角色按工作台的 `X-Auth-Role` 同步。若子站里原本已有同名本地账号，会直接沿用并同步角色。
