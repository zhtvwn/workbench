'use strict';

/*
 * 工作台轻后台
 * - 单进程、只用 Node 内置模块（仅 vendor/bcryptjs.js 内联一份 MIT 的 bcrypt 校验，用于旧系统密码迁移），Node 20+
 * - 托管 index.html（工作台首页）、admin.html（管理后台）和 /api/*
 * - 站点数据保存在 DATA_DIR/sites.json（数据结构 v2）
 * - 每次写入前会把上一版复制到 DATA_DIR/backups/（保留最近 20 份）
 *
 * 命令行：
 *   node server.js                     启动服务
 *   node server.js hash "你的密码"     生成 ADMIN_PASSWORD_HASH
 *   node server.js import-users        把 legacy-users.json 的旧系统用户合并进 users.json
 *   node server.js sync-users          从各子站账号库读取新用户/改密并合并进 users.json，同时提示需重设统一密码的账号
 *   node server.js sync-check          只读诊断：打印各子站数据文件路径、读到的账号、同步时会被新增/跳过的账号
 *   （后台「用户管理」里新增/修改用户时会自动写回各子站，无需 CLI）
 *
 * 环境变量：
 *   PORT / HOST / DATA_DIR / ADMIN_PASSWORD_HASH / ADMIN_PASSWORD / SESSION_SECRET
 *   TRUST_PROXY=1  部署在可信反向代理之后时开启（才会采信 X-Forwarded-For / X-Forwarded-Proto）
 *   SYNC_SOURCES_DIR  可选，覆盖 sync-users 读取各子站数据的目录（默认 /sources 或 ../apps）
 */

const http = require('node:http');
const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
/* 仅用于校验旧报价系统迁移过来的 bcrypt 密码哈希（MIT，vendor/bcryptjs.js，已内联随镜像打包） */
const bcrypt = require('./vendor/bcryptjs.js');

const ROOT = __dirname;
const PORT = Number(process.env.PORT) || 8090;
const HOST = process.env.HOST || '0.0.0.0';
const DATA_DIR = path.resolve(process.env.DATA_DIR || path.join(ROOT, 'data'));
const DATA_FILE = path.join(DATA_DIR, 'sites.json');
const USERS_FILE = path.join(DATA_DIR, 'users.json');
const BACKUP_DIR = path.join(DATA_DIR, 'backups');
const SEED_FILE = path.join(ROOT, 'seed-sites.json');
const TRUST_PROXY = /^(1|true|yes|on)$/i.test(String(process.env.TRUST_PROXY || '').trim());

const ICON_KEYS = ['book', 'math', 'flask', 'contacts', 'link', 'code', 'chart', 'doc', 'clock', 'gear'];
/* 受统一网关管的 7 个子系统：key 同时是用户授权项与 Caddy X-Auth-Site 传值 */
const MANAGED_SITES = [
  { key: 'quote-system', name: '报价单管理系统', port: 18097 },
  { key: 'danci', name: '初中英语单词背诵', port: 18096 },
  { key: 'gongshi', name: '初中数理化公式手册', port: 18092 },
  { key: 'ssh', name: 'SSH 在线运维平台', port: 18091 },
  { key: 'txl', name: '珠海传媒集团通讯录', port: 18094 },
  { key: 'zuoye', name: '初二暑假打卡', port: 18093 },
  { key: 'vocab', name: '初中考纲词汇', port: 18095 },
];
const MANAGED_SITE_KEYS = MANAGED_SITES.map(function (s) { return s.key; });
const MAX_GROUPS = 8;
const DEFAULT_SETTINGS = {
  title: '工作台',
  subtitle: '学生学习与工作事务，都在这里。',
  groups: [
    { key: 'study', title: '学生学习', hint: '做题 · 复习 · 实验模拟', locked: false },
    { key: 'work', title: '工作事务', hint: '通讯录与日常工具', locked: false },
  ],
};

const COOKIE_NAME = 'wb_admin';
const SESSION_TTL_MS = 7 * 24 * 60 * 60 * 1000;
const BODY_LIMIT = 32 * 1024;
const IMPORT_LIMIT = 512 * 1024;
const LOGIN_MAX_FAILS = 5;
const LOGIN_LOCK_MS = 5 * 60 * 1000;
const TRASH_TTL_MS = 7 * 24 * 60 * 60 * 1000;
const BACKUP_KEEP = 20;
const MAX_SITES = 300;
const CSRF_HEADER = 'x-requested-with';
const CSRF_VALUE = 'workbench';
/* frame-src：门户要内嵌「同一主机、不同端口」的子站（端口不同即跨源，'self' 不覆盖），必须放开 http/https */
const CSP_INDEX = "default-src 'self'; style-src 'self' 'unsafe-inline'; script-src 'self' 'unsafe-inline'; img-src 'self' data:; connect-src 'self'; frame-src 'self' http: https:; base-uri 'none'; form-action 'none'; frame-ancestors 'none'";
const CSP_ADMIN = "default-src 'self'; style-src 'self'; script-src 'self'; img-src 'self' data:; connect-src 'self'; base-uri 'none'; form-action 'none'; frame-ancestors 'none'";
const STATIC_FILES = {
  '/': ['index.html', 'text/html; charset=utf-8', CSP_INDEX],
  '/index.html': ['index.html', 'text/html; charset=utf-8', CSP_INDEX],
  '/admin': ['admin.html', 'text/html; charset=utf-8', CSP_ADMIN],
  '/admin.html': ['admin.html', 'text/html; charset=utf-8', CSP_ADMIN],
  '/admin.css': ['admin.css', 'text/css; charset=utf-8', null],
  '/admin.js': ['admin.js', 'text/javascript; charset=utf-8', null],
  '/favicon.svg': ['favicon.svg', 'image/svg+xml', null],
  '/apple-touch-icon.png': ['apple-touch-icon.png', 'image/png', null],
  '/icon-192.png': ['icon-192.png', 'image/png', null],
  '/icon-512.png': ['icon-512.png', 'image/png', null],
  '/manifest.webmanifest': ['manifest.webmanifest', 'application/manifest+json; charset=utf-8', null],
};

class HttpError extends Error {
  constructor(status, message) {
    super(message);
    this.status = status || 500;
  }
}

/* ---------- 密码哈希（scrypt，Node 内置） ---------- */
const SCRYPT_N = 16384;
const SCRYPT_R = 8;
const SCRYPT_P = 1;
const SCRYPT_MAXMEM = 64 * 1024 * 1024;

/* ---------- 命令行：生成密码哈希 ---------- */
if (process.argv[2] === 'hash') {
  const pwd = process.argv[3];
  if (!pwd) {
    console.error('用法：node server.js hash "你的密码"');
    process.exit(1);
  }
  if (pwd.length < 8) console.error('提示：密码建议至少 8 位。');
  console.log("ADMIN_PASSWORD_HASH='" + hashPassword(pwd) + "'");
  console.error('把上面整行复制进 .env（保留单引号，避免 $ 被 compose 当成变量），然后重新创建容器。');
  process.exit(0);
}

function hashPassword(password) {
  const salt = crypto.randomBytes(16);
  const hash = crypto.scryptSync(String(password), salt, 64, {
    N: SCRYPT_N,
    r: SCRYPT_R,
    p: SCRYPT_P,
    maxmem: SCRYPT_MAXMEM,
  });
  return ['scrypt', SCRYPT_N, SCRYPT_R, SCRYPT_P, salt.toString('base64url'), hash.toString('base64url')].join('$');
}

function verifyPassword(password, stored) {
  try {
    const parts = String(stored).split('$');
    if (parts.length !== 6 || parts[0] !== 'scrypt') return false;
    const N = Number(parts[1]);
    const r = Number(parts[2]);
    const p = Number(parts[3]);
    if (!Number.isInteger(N) || !Number.isInteger(r) || !Number.isInteger(p)) return false;
    if (N < 1024 || N > 65536 || r < 1 || r > 32 || p < 1 || p > 16) return false;
    const salt = Buffer.from(parts[4], 'base64url');
    const expected = Buffer.from(parts[5], 'base64url');
    if (!salt.length || !expected.length) return false;
    const actual = crypto.scryptSync(String(password), salt, expected.length, { N, r, p, maxmem: SCRYPT_MAXMEM });
    return actual.length === expected.length && crypto.timingSafeEqual(actual, expected);
  } catch (err) {
    return false;
  }
}

/* ---------- 旧系统密码哈希校验（迁移账号沿用各站原密码登录） ---------- */
function verifyLegacyPassword(entry, password) {
  if (!entry || typeof entry !== 'object') return false;
  const pwd = String(password);
  try {
    if (entry.algo === 'bcrypt') {
      return bcrypt.compareSync(pwd, entry.hash);
    }
    if (entry.algo === 'werkzeug-scrypt') {
      /* 格式：scrypt:N:r:p$salt$hex（Flask/Werkzeug 默认 generate_password_hash 输出） */
      const parts = String(entry.hash).split('$');
      if (parts.length !== 3) return false;
      const conf = parts[0].split(':');
      if (conf.length !== 4 || conf[0] !== 'scrypt') return false;
      const N = Number(conf[1]);
      const r = Number(conf[2]);
      const p = Number(conf[3]);
      if (![N, r, p].every(Number.isInteger) || N < 1024 || N > 65536 || r < 1 || r > 32 || p < 1 || p > 16) return false;
      const expectedHex = parts[2];
      if (!/^[0-9a-f]{32,256}$/i.test(expectedHex)) return false;
      const expected = Buffer.from(expectedHex, 'hex');
      const actual = crypto.scryptSync(pwd, Buffer.from(parts[1], 'utf8'), expected.length, {
        N: N, r: r, p: p, maxmem: 132 * N * r * p + 1024 * 1024,
      });
      return actual.length === expected.length && crypto.timingSafeEqual(actual, expected);
    }
    if (entry.algo === 'pbkdf2-sha256') {
      const salt = String(entry.salt || '');
      const expectedHex = String(entry.hash);
      if (!salt || !/^[0-9a-f]{32,256}$/i.test(expectedHex)) return false;
      const iterations = Number(entry.iterations) || 200000;
      const actual = crypto.pbkdf2Sync(pwd, Buffer.from(salt, 'utf8'), iterations, expectedHex.length / 2, 'sha256').toString('hex');
      return actual === expectedHex.toLowerCase();
    }
    if (entry.algo === 'scrypt-32') {
      const salt = String(entry.salt || '');
      const expectedHex = String(entry.hash);
      if (!salt || !/^[0-9a-f]{32,256}$/i.test(expectedHex)) return false;
      const actual = crypto.scryptSync(pwd, salt, expectedHex.length / 2).toString('hex');
      return actual === expectedHex.toLowerCase();
    }
  } catch (err) {
    return false;
  }
  return false;
}

/* 登录校验：优先工作台自己的 scrypt 密码；没有或不对时，再逐个试迁移来的原系统哈希。
   返回每个凭证是否匹配，以便判断「各系统密码是否一致」 */
function passwordMatchInfo(user, password) {
  const info = { ok: false, workbench: false, legacy: {} };
  if (!user || !password) return info;
  if (user.passwordHash) {
    info.workbench = verifyPassword(password, user.passwordHash);
    if (info.workbench) info.ok = true;
  }
  if (Array.isArray(user.legacy)) {
    for (const entry of user.legacy) {
      const matched = verifyLegacyPassword(entry, password);
      info.legacy[entry.system] = matched;
      if (matched) info.ok = true;
    }
  }
  return info;
}
function verifyUserPassword(user, password) {
  return passwordMatchInfo(user, password).ok;
}
function legacyEntriesEqual(a, b) {
  if (!a || !b) return false;
  return a.algo === b.algo && a.hash === b.hash
    && (a.salt || '') === (b.salt || '')
    && (a.iterations || 0) === (b.iterations || 0);
}
function credentialCount(u) {
  return (u && u.passwordHash ? 1 : 0) + (u && Array.isArray(u.legacy) ? u.legacy.length : 0);
}
function userNeedsPasswordReset(u) {
  if (Array.isArray(u.pwConflict) && u.pwConflict.length) return true;
  return u.pwChecked === false && credentialCount(u) > 1;
}
/* ---------- 管理员密码配置 ---------- */
let adminHash = null;
{
  let fromEnv = (process.env.ADMIN_PASSWORD_HASH || '').trim();
  if (fromEnv.length > 1 && (fromEnv[0] === "'" || fromEnv[0] === '"') && fromEnv[fromEnv.length - 1] === fromEnv[0]) {
    fromEnv = fromEnv.slice(1, -1).trim();
  }
  if (fromEnv) {
    if (/^scrypt\$/.test(fromEnv)) {
      adminHash = fromEnv;
    } else {
      console.error('[workbench] ADMIN_PASSWORD_HASH 格式不正确（应形如 scrypt$...，用 node server.js hash "密码" 生成），已忽略。');
    }
  }
  if (!adminHash && process.env.ADMIN_PASSWORD) {
    adminHash = hashPassword(process.env.ADMIN_PASSWORD);
    delete process.env.ADMIN_PASSWORD;
    console.warn('[workbench] 正在使用明文 ADMIN_PASSWORD；建议改用 ADMIN_PASSWORD_HASH（见 README）。');
  }
}
/*
 * 用户存储（DATA_DIR/users.json）
 * 首个管理员由环境变量 ADMIN_PASSWORD_HASH / ADMIN_PASSWORD 在首次启动时引导创建；
 * 之后增删改密都在后台「用户管理」里完成（不再受 env 影响）。
 */
/* 用户名规则：2–24 个字符，首字符为字母 / 数字 / 中文，之后可用字母、数字、中文、下划线、点、短横线。
   用 Unicode 属性类（\p{L} 含中文等各类文字），老系统里已有的中文用户名（如「廖斌」）也能同步、登录。 */
const USERNAME_RE = /^[\p{L}\p{N}][\p{L}\p{N}_.-]{1,23}$/u;
/* 旧系统迁移过来的密码哈希：只用于校验，不改原站数据库；algo 与各站原算法一一对应 */
const LEGACY_ALGOS = ['bcrypt', 'werkzeug-scrypt', 'pbkdf2-sha256', 'scrypt-32'];
function normalizeLegacyEntry(raw) {
  if (!raw || typeof raw !== 'object') return null;
  const system = typeof raw.system === 'string' && MANAGED_SITE_KEYS.includes(raw.system) ? raw.system : null;
  const algo = typeof raw.algo === 'string' && LEGACY_ALGOS.includes(raw.algo) ? raw.algo : null;
  const hash = typeof raw.hash === 'string' ? raw.hash.trim() : '';
  if (!system || !algo || !hash || hash.length > 512) return null;
  const entry = { system: system, algo: algo, hash: hash };
  if (typeof raw.salt === 'string' && raw.salt) entry.salt = raw.salt.slice(0, 128);
  if (Number.isInteger(raw.iterations) && raw.iterations > 0 && raw.iterations <= 5000000) entry.iterations = raw.iterations;
  return entry;
}

function normalizeUserItem(raw, now) {
  if (!raw || typeof raw !== 'object') return null;
  const username = typeof raw.username === 'string' ? raw.username.trim() : '';
  if (!USERNAME_RE.test(username)) return null;
  const role = raw.role === 'admin' ? 'admin' : 'user';
  let sites = [];
  if (role === 'admin') {
    sites = ['*'];
  } else if (Array.isArray(raw.sites)) {
    for (const k of raw.sites) {
      if (MANAGED_SITE_KEYS.includes(k) && !sites.includes(k)) sites.push(k);
    }
  }
  /* 站内管理员：保留「在某个子系统里原本就是管理员」的身份（只对该系统发 X-Auth-Role: admin） */
  const siteRoles = {};
  if (raw.siteRoles && typeof raw.siteRoles === 'object') {
    for (const k of MANAGED_SITE_KEYS) {
      if (raw.siteRoles[k] === 'admin' && (role === 'admin' || sites.includes(k))) siteRoles[k] = 'admin';
    }
  }
  /* 旧系统密码哈希（bcrypt / werkzeug scrypt / pbkdf2 / vocab scrypt），登录时逐个校验 */
  const legacy = [];
  if (Array.isArray(raw.legacy)) {
    for (const item of raw.legacy) {
      const e = normalizeLegacyEntry(item);
      if (!e) continue;
      if (legacy.some(function (x) { return x.system === e.system && x.hash === e.hash; })) continue;
      legacy.push(e);
      if (legacy.length >= 24) break;
    }
  }
  /* 后台手动取消授权的系统：同步子站用户时不再自动补回（重新在后台勾选即解除） */
  const revoked = [];
  if (Array.isArray(raw.revoked)) {
    for (const k of raw.revoked) {
      if (MANAGED_SITE_KEYS.includes(k) && !revoked.includes(k)) revoked.push(k);
    }
  }
  const passwordHash = typeof raw.passwordHash === 'string' && raw.passwordHash ? raw.passwordHash : '';
  /* 各系统密码一致性状态：pwConflict 是确认不一致的系统（含伪 key 'workbench' 表示工作台密码），
     pwChecked=false 表示「多系统合并但还没能校验是否一致」，两者都会提示管理员重设统一密码 */
  const pwConflict = [];
  if (Array.isArray(raw.pwConflict)) {
    for (const k of raw.pwConflict) {
      if ((MANAGED_SITE_KEYS.includes(k) || k === 'workbench') && !pwConflict.includes(k)) pwConflict.push(k);
    }
  }
  const credCount = (passwordHash ? 1 : 0) + legacy.length;
  const pwChecked = pwConflict.length
    ? false
    : (typeof raw.pwChecked === 'boolean' ? raw.pwChecked : credCount <= 1);
  return {
    id: typeof raw.id === 'string' && /^[A-Za-z0-9-]{1,64}$/.test(raw.id) ? raw.id : crypto.randomUUID(),
    username: username,
    displayName: typeof raw.displayName === 'string' && raw.displayName.trim() ? clip(raw.displayName.trim(), 20) : username,
    role: role,
    passwordHash: passwordHash,
    sites: sites,
    siteRoles: siteRoles,
    revoked: revoked,
    legacy: legacy,
    pwConflict: pwConflict,
    pwChecked: pwChecked,
    disabled: raw.disabled === true,
    createdAt: typeof raw.createdAt === 'string' && raw.createdAt ? raw.createdAt : now,
    updatedAt: typeof raw.updatedAt === 'string' && raw.updatedAt ? raw.updatedAt : now,
    lastLoginAt: typeof raw.lastLoginAt === 'string' && raw.lastLoginAt ? raw.lastLoginAt : null,
  };
}

function loadUsersStore() {
  const now = new Date().toISOString();
  let src = { users: [] };
  if (fs.existsSync(USERS_FILE)) {
    try {
      const parsed = JSON.parse(fs.readFileSync(USERS_FILE, 'utf8'));
      if (parsed && Array.isArray(parsed.users)) src = parsed;
    } catch (err) {
      const bad = USERS_FILE + '.corrupt-' + Date.now();
      try { fs.copyFileSync(USERS_FILE, bad); } catch (e) { /* 忽略 */ }
      console.error('[workbench] 用户文件损坏，已另存为 ' + bad + '：' + err.message);
    }
  }
  const users = [];
  const seenNames = new Set();
  const seenIds = new Set();
  for (const item of Array.isArray(src.users) ? src.users : []) {
    const u = normalizeUserItem(item, now);
    if (!u || (!u.passwordHash && !u.legacy.length)) continue;
    if (seenNames.has(u.username.toLowerCase())) continue;
    while (seenIds.has(u.id)) u.id = crypto.randomUUID();
    seenNames.add(u.username.toLowerCase());
    seenIds.add(u.id);
    users.push(u);
  }
  return { version: 1, users: users };
}

function persistUsers(next) {
  fs.mkdirSync(DATA_DIR, { recursive: true });
  if (fs.existsSync(USERS_FILE)) {
    try { fs.copyFileSync(USERS_FILE, USERS_FILE + '.bak'); } catch (e) { /* 忽略 */ }
  }
  const tmp = USERS_FILE + '.tmp';
  fs.writeFileSync(tmp, JSON.stringify(next, null, 2) + '\n', 'utf8');
  fs.renameSync(tmp, USERS_FILE);
  usersStore = next;
  usersFileStamp = usersFileSignature();
}

/* users.json 的「修改时间 + 大小」指纹：用于感知外部进程（如 CLI import-users）写入 */
function usersFileSignature() {
  try {
    const st = fs.statSync(USERS_FILE);
    return st.mtimeMs + ':' + st.size;
  } catch (err) {
    return '';
  }
}

/* 外部改了 users.json 就重新加载，避免服务进程一直用启动时的旧内存数据 */
function reloadUsersIfChanged() {
  const sig = usersFileSignature();
  if (!sig || sig === usersFileStamp) return false;
  const next = loadUsersStore();
  usersFileStamp = sig;
  if (!next.users.length && usersStore.users.length) return false;
  const before = usersStore.users.length;
  usersStore = next;
  if (next.users.length !== before) {
    console.log('[workbench] 检测到用户数据文件变化，已重新加载（' + before + ' → ' + next.users.length + ' 个用户）');
  }
  return true;
}

let usersStore = loadUsersStore();
let usersFileStamp = usersFileSignature();

/* 首次启动：用 env 里的管理员密码引导创建 admin 账号 */
if (!usersStore.users.length && adminHash) {
  const nowIso = new Date().toISOString();
  try {
    persistUsers({
      version: 1,
      users: [{
        id: crypto.randomUUID(),
        username: 'admin',
        displayName: '管理员',
        role: 'admin',
        passwordHash: adminHash,
        sites: ['*'],
        siteRoles: {},
        revoked: [],
        legacy: [],
        pwConflict: [],
        pwChecked: true,
        disabled: false,
        createdAt: nowIso,
        updatedAt: nowIso,
        lastLoginAt: null,
      }],
    });
    console.log('[workbench] 已用环境变量密码创建初始管理员账号 admin（之后可在后台「用户管理」中修改）');
  } catch (err) {
    console.error('[workbench] 无法写入用户数据 ' + USERS_FILE + '：' + err.message);
  }
}

/*
 * 命令行：导入各旧系统的用户（合并进 DATA_DIR/users.json，可重复执行）
 *   node server.js import-users [legacy-users.json]
 * 规则：已有账号只合并授权系统 / 站内管理员身份 / 旧密码哈希，不动已有密码和角色；
 *       没有的账号新建为普通用户（密码哈希留空，只能用原系统密码登录）。
 */
if (process.argv[2] === 'import-users') {
  const file = path.resolve(process.argv[3] || path.join(ROOT, 'legacy-users.json'));
  let raw;
  try {
    raw = JSON.parse(fs.readFileSync(file, 'utf8'));
  } catch (err) {
    console.error('[import-users] 读取 ' + file + ' 失败：' + err.message);
    process.exit(1);
  }
  const list = Array.isArray(raw) ? raw : (raw && Array.isArray(raw.users) ? raw.users : []);
  const nowIso = new Date().toISOString();
  const next = JSON.parse(JSON.stringify(usersStore));
  let added = 0;
  let updated = 0;
  let skipped = 0;
  for (const item of list) {
    if (!item || typeof item !== 'object') { skipped++; continue; }
    const username = typeof item.username === 'string' ? item.username.trim() : '';
    if (!USERNAME_RE.test(username)) { skipped++; continue; }
    const legacy = (Array.isArray(item.legacy) ? item.legacy : []).map(normalizeLegacyEntry).filter(Boolean);
    const sites = normalizeSitesInput(item.sites);
    const inRoles = item.siteRoles && typeof item.siteRoles === 'object' ? item.siteRoles : {};
    const findUser = function (list2) {
      return list2.find(function (x) { return x.username.toLowerCase() === username.toLowerCase(); });
    };
    let u = findUser(next.users);
    if (!u) {
      const siteRoles = {};
      for (const k of sites) if (inRoles[k] === 'admin') siteRoles[k] = 'admin';
      u = {
        id: crypto.randomUUID(),
        username: username,
        displayName: typeof item.displayName === 'string' && item.displayName.trim() ? clip(item.displayName.trim(), 20) : username,
        role: 'user',
        passwordHash: '',
        sites: sites,
        siteRoles: siteRoles,
        revoked: [],
        legacy: legacy,
        pwConflict: [],
        pwChecked: legacy.length <= 1,
        disabled: false,
        createdAt: nowIso,
        updatedAt: nowIso,
        lastLoginAt: null,
      };
      next.users.push(u);
      added++;
    } else {
      if (u.role !== 'admin') {
        for (const k of sites) if (!u.sites.includes(k)) u.sites.push(k);
        u.siteRoles = u.siteRoles || {};
        for (const k of sites) if (inRoles[k] === 'admin') u.siteRoles[k] = 'admin';
      }
      u.legacy = Array.isArray(u.legacy) ? u.legacy : [];
      for (const e of legacy) {
        /* 同一系统只保留一份（以本次导入的来源为准），其它系统累加 */
        u.legacy = u.legacy.filter(function (x) { return x.system !== e.system; });
        u.legacy.push(e);
      }
      u.updatedAt = nowIso;
      updated++;
    }
  }
  try {
    persistUsers(next);
  } catch (err) {
    console.error('[import-users] 写入 ' + USERS_FILE + ' 失败：' + err.message);
    process.exit(1);
  }
  console.log('[import-users] 完成：新增 ' + added + ' 个，更新 ' + updated + ' 个，跳过 ' + skipped + ' 个；当前共 ' + usersStore.users.length + ' 个用户');
  console.log('[import-users] 若工作台服务正在运行：新版会在下次请求时自动读取新文件；旧版请执行 docker compose restart workbench');
  for (const u of usersStore.users) {
    const src = (u.legacy || []).map(function (x) {
      return x.system + (u.siteRoles && u.siteRoles[x.system] === 'admin' ? '(管理员)' : '');
    }).join('、') || '—';
    console.log('  - ' + u.username + '  role=' + u.role + '  sites=' + (u.sites.includes('*') ? '全部' : (u.sites.join(',') || '无')) + '  原系统密码来源=' + src);
  }
  process.exit(0);
}

/* ---------------------------------------------------------------------------
 * 从各子站同步用户到工作台（工作台「用户管理」→「同步各系统用户」，或 CLI：node server.js sync-users）
 * - 只读各子站自己的库：quote/ssh/txl/zuoye 的 SQLite + vocab 的 users.json（Docker 中挂到 /sources/<key>，本地读 ../apps/<key>/data）
 * - 新用户：建为工作台普通用户，授权该站，沿用该站原密码（存 legacy 哈希校验，不存明文）；
 *   在子站原本是管理员的，记为「站内管理员」（siteRoles）
 * - 已有用户：并集补上缺少的系统授权/站内管理员，并刷新该系统的密码哈希；
 *   后台手动收回的系统（revoked）不会被补回；绝不动工作台角色与工作台密码
 * --------------------------------------------------------------------------- */
const SYNC_USERNAME_RE = USERNAME_RE;

function syncSourceRoots() {
  const custom = (process.env.SYNC_SOURCES_DIR || '').trim();
  /* 显式指定了目录就只用它；否则按容器挂载 /sources → 本地 ../apps 的顺序找 */
  if (custom) return custom.split(path.delimiter).map(function (x) { return path.resolve(x.trim()); }).filter(Boolean);
  return ['/sources', path.join(ROOT, '..', 'apps')];
}

function resolveSyncFile(key, filename) {
  for (const root of syncSourceRoots()) {
    const candidates = [path.join(root, key, filename), path.join(root, key, 'data', filename)];
    for (const p of candidates) {
      try { if (fs.statSync(p).isFile()) return p; } catch (err) { /* 继续找下一个 */ }
    }
  }
  return null;
}

/* 把数据库（含 -wal/-shm）复制到临时目录再读，避免只读挂载 / 运行中写入导致的锁与权限问题 */
function querySqliteSnapshot(file, sql) {
  const os = require('node:os');
  let DatabaseSync;
  try {
    DatabaseSync = require('node:sqlite').DatabaseSync;
  } catch (err) {
    throw new Error('当前 Node 不支持 node:sqlite（需 Node 22.13+），请执行 docker compose build --pull workbench 重建镜像');
  }
  const snap = fs.mkdtempSync(path.join(os.tmpdir(), 'wb-sync-'));
  try {
    const base = path.basename(file);
    fs.copyFileSync(file, path.join(snap, base));
    for (const suffix of ['-wal', '-shm']) {
      if (fs.existsSync(file + suffix)) {
        try { fs.copyFileSync(file + suffix, path.join(snap, base + suffix)); } catch (e) { /* 忽略 */ }
      }
    }
    const db = new DatabaseSync(path.join(snap, base));
    try {
      return db.prepare(sql).all().map(function (row) { return Object.assign({}, row); });
    } finally {
      db.close();
    }
  } finally {
    try { fs.rmSync(snap, { recursive: true, force: true }); } catch (e) { /* 忽略 */ }
  }
}

const SSO_SYNC_SOURCES = [
  {
    key: 'quote-system',
    read: function () {
      const file = resolveSyncFile('quote-system', 'quote_system.db');
      if (!file) return null;
      return querySqliteSnapshot(file, 'SELECT username, password_hash AS hash, role FROM user').map(function (r) {
        return { username: r.username, admin: r.role === 'admin', legacy: { system: 'quote-system', algo: 'bcrypt', hash: r.hash } };
      });
    },
  },
  {
    key: 'ssh',
    read: function () {
      const file = resolveSyncFile('ssh', 'ssh_web.db');
      if (!file) return null;
      return querySqliteSnapshot(file, 'SELECT username, password_hash AS hash, role, active FROM users').map(function (r) {
        return {
          username: r.username,
          admin: r.role === 'admin',
          active: r.active !== 0,
          legacy: { system: 'ssh', algo: 'werkzeug-scrypt', hash: r.hash },
        };
      });
    },
  },
  {
    key: 'txl',
    read: function () {
      const file = resolveSyncFile('txl', 'txl.db');
      if (!file) return null;
      return querySqliteSnapshot(file, 'SELECT username, password_hash AS hash, salt, is_admin FROM users').map(function (r) {
        return {
          username: r.username,
          admin: !!r.is_admin,
          legacy: { system: 'txl', algo: 'pbkdf2-sha256', hash: r.hash, salt: r.salt, iterations: 200000 },
        };
      });
    },
  },
  {
    key: 'zuoye',
    read: function () {
      const file = resolveSyncFile('zuoye', 'tasks.db');
      if (!file) return null;
      return querySqliteSnapshot(file, 'SELECT username, password AS hash, role FROM users').map(function (r) {
        return { username: r.username, admin: r.role === 'admin', legacy: { system: 'zuoye', algo: 'werkzeug-scrypt', hash: r.hash } };
      });
    },
  },
  {
    key: 'vocab',
    read: function () {
      const file = resolveSyncFile('vocab', 'users.json');
      if (!file) return null;
      const arr = JSON.parse(fs.readFileSync(file, 'utf8'));
      return (Array.isArray(arr) ? arr : []).map(function (r) {
        return { username: r.user, admin: r.role === 'admin', legacy: { system: 'vocab', algo: 'scrypt-32', hash: r.hash, salt: r.salt } };
      });
    },
  },
];

/* 各系统账号库文件名（sync-check 诊断输出用） */
const SYNC_SOURCE_FILES = {
  'quote-system': 'quote_system.db',
  ssh: 'ssh_web.db',
  txl: 'txl.db',
  zuoye: 'tasks.db',
  vocab: 'users.json',
};

function collectSubsystemAccounts() {
  const accounts = new Map();
  const sources = [];  for (const src of SSO_SYNC_SOURCES) {
    const sys = MANAGED_SITES.find(function (s) { return s.key === src.key; });
    const info = { key: src.key, name: sys ? sys.name : src.key, ok: false, total: 0, error: '', usernames: [] };
    try {
      const rows = src.read();
      if (rows === null) {
        info.error = '未找到子站数据文件（未挂载或目录不对）';
        sources.push(info);
        continue;
      }
      info.ok = true;
      for (const row of rows) {
        const name = typeof row.username === 'string' ? row.username.trim() : '';
        const legacy = normalizeLegacyEntry(row.legacy);
        if (!name || !legacy) continue;
        if (row.active === false) continue; // 子站里已停用的账号不同步
        info.total++;
        info.usernames.push(name);
        const k = name.toLowerCase();
        let acc = accounts.get(k);
        if (!acc) { acc = { username: name, entries: [] }; accounts.set(k, acc); }
        acc.entries = acc.entries.filter(function (e) { return e.system !== legacy.system; });
        acc.entries.push({ system: legacy.system, admin: !!row.admin, legacy: legacy });
      }
    } catch (err) {
      info.error = err.message || String(err);
    }
    sources.push(info);
  }
  return { accounts: Array.from(accounts.values()), sources: sources };
}

/* ---------------------------------------------------------------------------
 * 把工作台里的用户新增 / 修改写回各子站（双向同步）
 * 支持写回 5 个有账号体系的系统：报价(quote-system)、SSH、通讯录(txl)、打卡(zuoye)、考纲词汇(vocab)
 * - 明文密码只用于即时生成各站各自的密码哈希并写入各自数据库，不会保存；
 * - 每个写入器返回实际写入/读到的密码哈希（legacy 记录），供工作台跟踪「各系统密码是否一致」。
 * 注意：Docker 中工作台需要可写挂载 /sources/*（compose 已去掉 :ro），并以 root 运行才能写各站数据。
 * --------------------------------------------------------------------------- */
const SYNC_WRITABLE_KEYS = ['quote-system', 'ssh', 'txl', 'zuoye', 'vocab'];

function systemNameOf(key) {
  const sys = MANAGED_SITES.find(function (s) { return s.key === key; });
  return sys ? sys.name : key;
}

/* SQLAlchemy DateTime 写入用的 "YYYY-MM-DD HH:MM:SS.ffffff"（UTC） */
function sqlDateTime(d) {
  const dt = d || new Date();
  const p = function (n, w) { return String(n).padStart(w || 2, '0'); };
  return dt.getUTCFullYear() + '-' + p(dt.getUTCMonth() + 1) + '-' + p(dt.getUTCDate()) + ' ' +
    p(dt.getUTCHours()) + ':' + p(dt.getUTCMinutes()) + ':' + p(dt.getUTCSeconds()) + '.' +
    p(dt.getUTCMilliseconds(), 3) + '000';
}

function randomSaltChars(n) {
  const chars = 'abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789';
  const bytes = crypto.randomBytes(n);
  let out = '';
  for (let i = 0; i < n; i++) out += chars[bytes[i] % chars.length];
  return out;
}

/* Flask/Werkzeug generate_password_hash 的默认 scrypt 格式：scrypt:32768:8:1$salt$hex(dklen 64) */
function makeWerkzeugScryptHash(password) {
  const salt = randomSaltChars(16);
  const dk = crypto.scryptSync(String(password), Buffer.from(salt, 'utf8'), 64, {
    N: 32768, r: 8, p: 1, maxmem: 132 * 1024 * 1024,
  });
  return 'scrypt:32768:8:1$' + salt + '$' + dk.toString('hex');
}

/* 按各站原算法生成一条密码哈希记录（写入子站的同时也存进工作台 legacy，用于校验与一致性比较） */
function makeLegacyCredential(key, password) {
  const pwd = String(password);
  let entry = null;
  if (key === 'quote-system') {
    entry = { system: key, algo: 'bcrypt', hash: bcrypt.hashSync(pwd, 12) };
  } else if (key === 'ssh' || key === 'zuoye') {
    entry = { system: key, algo: 'werkzeug-scrypt', hash: makeWerkzeugScryptHash(pwd) };
  } else if (key === 'txl') {
    const salt = crypto.randomBytes(16).toString('hex');
    const hash = crypto.pbkdf2Sync(pwd, salt, 200000, 32, 'sha256').toString('hex');
    entry = { system: key, algo: 'pbkdf2-sha256', hash: hash, salt: salt, iterations: 200000 };
  } else if (key === 'vocab') {
    const salt = crypto.randomBytes(8).toString('hex');
    const hash = crypto.scryptSync(pwd, salt, 32).toString('hex');
    entry = { system: key, algo: 'scrypt-32', hash: hash, salt: salt };
  }
  return entry ? normalizeLegacyEntry(entry) : null;
}

/* 写入子站文件时保持原属主（如打卡容器以 uid 1000 运行，避免工作台 root 写入后它无法再写 WAL/数据文件） */
function rememberOwner(file) {
  try { const st = fs.statSync(file); return { uid: st.uid, gid: st.gid }; } catch (e) { return null; }
}
function restoreOwner(file, owner) {
  if (!owner) return;
  for (const f of [file, file + '-wal', file + '-shm', file + '-journal']) {
    try { if (fs.existsSync(f)) fs.chownSync(f, owner.uid, owner.gid); } catch (e) { /* 非 root 或平台不支持时忽略 */ }
  }
}

function openSqliteWrite(file) {
  let DatabaseSync;
  try {
    DatabaseSync = require('node:sqlite').DatabaseSync;
  } catch (err) {
    throw new Error('当前 Node 不支持 node:sqlite（需 Node 22.13+），请执行 docker compose build --pull workbench 重建镜像');
  }
  const db = new DatabaseSync(file);
  try { db.exec('PRAGMA busy_timeout = 5000'); } catch (e) { /* 忽略 */ }
  return db;
}

/* 每个写入器接收 spec = { username, displayName, role:'admin'|'user', disabled, password|null, passwordOnlyOnCreate }
 * 返回 { missing:true } 或 { created, updated, absent, passwordSet, legacy } */
const SYNC_WRITERS = {
  'quote-system': function (spec) {
    const file = resolveSyncFile('quote-system', 'quote_system.db');
    if (!file) return { missing: true };
    const owner = rememberOwner(file);
    const db = openSqliteWrite(file);
    try {
      const role = spec.role === 'admin' ? 'admin' : 'user';
      const row = db.prepare('SELECT id, password_hash FROM user WHERE username = ?').get(spec.username);
      if (!row) {
        if (!spec.password) return { created: false, updated: false, absent: true, passwordSet: false, legacy: null };
        const entry = makeLegacyCredential('quote-system', spec.password);
        db.prepare('INSERT INTO user (username, password_hash, role, created_at) VALUES (?,?,?,?)')
          .run(spec.username, entry.hash, role, sqlDateTime());
        return { created: true, updated: false, passwordSet: true, legacy: entry };
      }
      if (spec.password && !spec.passwordOnlyOnCreate) {
        const entry = makeLegacyCredential('quote-system', spec.password);
        db.prepare('UPDATE user SET password_hash = ?, role = ? WHERE id = ?').run(entry.hash, role, row.id);
        return { created: false, updated: true, passwordSet: true, legacy: entry };
      }
      db.prepare('UPDATE user SET role = ? WHERE id = ?').run(role, row.id);
      return {
        created: false, updated: true, passwordSet: false,
        legacy: normalizeLegacyEntry({ system: 'quote-system', algo: 'bcrypt', hash: row.password_hash }),
      };
    } finally {
      db.close();
      restoreOwner(file, owner);
    }
  },
  'ssh': function (spec) {
    const file = resolveSyncFile('ssh', 'ssh_web.db');
    if (!file) return { missing: true };
    const owner = rememberOwner(file);
    const db = openSqliteWrite(file);
    try {
      const role = spec.role === 'admin' ? 'admin' : 'user';
      const active = spec.disabled ? 0 : 1;
      const row = db.prepare('SELECT id, password_hash FROM users WHERE username = ?').get(spec.username);
      if (!row) {
        if (!spec.password) return { created: false, updated: false, absent: true, passwordSet: false, legacy: null };
        const entry = makeLegacyCredential('ssh', spec.password);
        db.prepare('INSERT INTO users (username, password_hash, role, active, remark, created_at) VALUES (?,?,?,?,?,?)')
          .run(spec.username, entry.hash, role, active, '工作台同步创建', sqlDateTime());
        return { created: true, updated: false, passwordSet: true, legacy: entry };
      }
      if (spec.password && !spec.passwordOnlyOnCreate) {
        const entry = makeLegacyCredential('ssh', spec.password);
        db.prepare('UPDATE users SET password_hash = ?, role = ?, active = ? WHERE id = ?').run(entry.hash, role, active, row.id);
        return { created: false, updated: true, passwordSet: true, legacy: entry };
      }
      db.prepare('UPDATE users SET role = ?, active = ? WHERE id = ?').run(role, active, row.id);
      return {
        created: false, updated: true, passwordSet: false,
        legacy: normalizeLegacyEntry({ system: 'ssh', algo: 'werkzeug-scrypt', hash: row.password_hash }),
      };
    } finally {
      db.close();
      restoreOwner(file, owner);
    }
  },
  'txl': function (spec) {
    const file = resolveSyncFile('txl', 'txl.db');
    if (!file) return { missing: true };
    const owner = rememberOwner(file);
    const db = openSqliteWrite(file);
    try {
      const isAdmin = spec.role === 'admin' ? 1 : 0;
      const row = db.prepare('SELECT id, password_hash, salt FROM users WHERE username = ?').get(spec.username);
      if (!row) {
        if (!spec.password) return { created: false, updated: false, absent: true, passwordSet: false, legacy: null };
        const entry = makeLegacyCredential('txl', spec.password);
        db.prepare('INSERT INTO users (username, password_hash, salt, is_admin) VALUES (?,?,?,?)')
          .run(spec.username, entry.hash, entry.salt, isAdmin);
        return { created: true, updated: false, passwordSet: true, legacy: entry };
      }
      if (spec.password && !spec.passwordOnlyOnCreate) {
        const entry = makeLegacyCredential('txl', spec.password);
        db.prepare('UPDATE users SET password_hash = ?, salt = ?, is_admin = ? WHERE id = ?')
          .run(entry.hash, entry.salt, isAdmin, row.id);
        return { created: false, updated: true, passwordSet: true, legacy: entry };
      }
      db.prepare('UPDATE users SET is_admin = ? WHERE id = ?').run(isAdmin, row.id);
      return {
        created: false, updated: true, passwordSet: false,
        legacy: normalizeLegacyEntry({ system: 'txl', algo: 'pbkdf2-sha256', hash: row.password_hash, salt: row.salt, iterations: 200000 }),
      };
    } finally {
      db.close();
      restoreOwner(file, owner);
    }
  },
  'zuoye': function (spec) {
    const file = resolveSyncFile('zuoye', 'tasks.db');
    if (!file) return { missing: true };
    const owner = rememberOwner(file);
    const db = openSqliteWrite(file);
    try {
      const role = spec.role === 'admin' ? 'admin' : 'student';
      const displayName = spec.displayName || spec.username;
      const row = db.prepare('SELECT id, password FROM users WHERE username = ?').get(spec.username);
      if (!row) {
        if (!spec.password) return { created: false, updated: false, absent: true, passwordSet: false, legacy: null };
        const entry = makeLegacyCredential('zuoye', spec.password);
        db.prepare('INSERT INTO users (username, password, display_name, role) VALUES (?,?,?,?)')
          .run(spec.username, entry.hash, displayName, role);
        return { created: true, updated: false, passwordSet: true, legacy: entry };
      }
      if (spec.password && !spec.passwordOnlyOnCreate) {
        const entry = makeLegacyCredential('zuoye', spec.password);
        db.prepare('UPDATE users SET password = ?, display_name = ?, role = ? WHERE id = ?')
          .run(entry.hash, displayName, role, row.id);
        return { created: false, updated: true, passwordSet: true, legacy: entry };
      }
      db.prepare('UPDATE users SET display_name = ?, role = ? WHERE id = ?').run(displayName, role, row.id);
      return {
        created: false, updated: true, passwordSet: false,
        legacy: normalizeLegacyEntry({ system: 'zuoye', algo: 'werkzeug-scrypt', hash: row.password }),
      };
    } finally {
      db.close();
      restoreOwner(file, owner);
    }
  },
  'vocab': function (spec) {
    const file = resolveSyncFile('vocab', 'users.json');
    if (!file) return { missing: true };
    let list;
    try {
      list = JSON.parse(fs.readFileSync(file, 'utf8'));
    } catch (err) {
      throw new Error('读取词汇用户文件失败：' + err.message);
    }
    if (!Array.isArray(list)) throw new Error('词汇用户文件格式不正确');
    const role = spec.role === 'admin' ? 'admin' : 'user';
    const idx = list.findIndex(function (x) { return x && x.user === spec.username; });
    if (idx < 0) {
      if (!spec.password) return { created: false, updated: false, absent: true, passwordSet: false, legacy: null };
      const entry = makeLegacyCredential('vocab', spec.password);
      list.push({ user: spec.username, salt: entry.salt, hash: entry.hash, role: role, created: Date.now() });
      writeVocabUsers(file, list);
      return { created: true, updated: false, passwordSet: true, legacy: entry };
    }
    const cur = list[idx];
    if (spec.password && !spec.passwordOnlyOnCreate) {
      const entry = makeLegacyCredential('vocab', spec.password);
      list[idx] = Object.assign({}, cur, { salt: entry.salt, hash: entry.hash, role: role });
      writeVocabUsers(file, list);
      return { created: false, updated: true, passwordSet: true, legacy: entry };
    }
    list[idx] = Object.assign({}, cur, { role: role });
    writeVocabUsers(file, list);
    return {
      created: false, updated: true, passwordSet: false,
      legacy: normalizeLegacyEntry({ system: 'vocab', algo: 'scrypt-32', hash: cur.hash, salt: cur.salt }),
    };
  },
};

function writeVocabUsers(file, list) {
  const owner = rememberOwner(file);
  const tmp = file + '.sync.tmp';
  fs.writeFileSync(tmp, JSON.stringify(list, null, 1), 'utf8');
  fs.renameSync(tmp, file);
  restoreOwner(file, owner);
}

function setLegacyEntry(user, entry) {
  if (!entry) return;
  user.legacy = Array.isArray(user.legacy) ? user.legacy : [];
  const i = user.legacy.findIndex(function (x) { return x.system === entry.system; });
  if (i >= 0) user.legacy[i] = entry; else user.legacy.push(entry);
}
function markPwConflict(user, key, on) {
  const list = Array.isArray(user.pwConflict) ? user.pwConflict.slice() : [];
  const i = list.indexOf(key);
  if (on && i < 0) list.push(key);
  if (!on && i >= 0) list.splice(i, 1);
  user.pwConflict = list;
}

/* 把一个工作台用户的变更推送到各子站，并维护 user.legacy / pwConflict / pwChecked
 * - opts.password 有值（新增用户 / 重设密码）：所有已授权系统统一改成该密码（缺账号就新建）
 * - 没有明文：只更新已有账号的角色/显示名/停用状态；已授权但还没账号的用随机密码新建，
 *   并标记该站密码不一致（提示管理员重设一次统一密码） */
function pushUserChange(user, opts) {
  opts = opts || {};
  const password = typeof opts.password === 'string' && opts.password ? opts.password : null;
  const passwordMode = Boolean(password);
  const authorizedKeys = function () {
    if (user.role === 'admin') return SYNC_WRITABLE_KEYS.slice();
    return (Array.isArray(user.sites) ? user.sites : []).filter(function (k) {
      return SYNC_WRITABLE_KEYS.includes(k);
    });
  };
  const authorized = authorizedKeys();
  const legacyBefore = {};
  for (const e of Array.isArray(user.legacy) ? user.legacy : []) legacyBefore[e.system] = e;
  const targetSet = new Set(authorized);
  if (!passwordMode) {
    for (const k of Object.keys(legacyBefore)) if (SYNC_WRITABLE_KEYS.includes(k)) targetSet.add(k);
  }
  const targets = Array.from(targetSet);
  if (passwordMode) {
    user.legacy = [];
    user.pwConflict = [];
  }
  const results = [];
  for (const key of targets) {
    const name = systemNameOf(key);
    const isAuthorized = authorized.includes(key);
    const knownBefore = Boolean(legacyBefore[key]);
    let plain = password;
    let passwordOnlyOnCreate = false;
    if (!plain && isAuthorized) {
      plain = crypto.randomBytes(18).toString('hex');
      passwordOnlyOnCreate = true;
    }
    const spec = {
      username: user.username,
      displayName: user.displayName || user.username,
      role: roleForSite(user, key),
      disabled: user.disabled === true,
      password: plain,
      passwordOnlyOnCreate: passwordOnlyOnCreate,
    };
    let res;
    try {
      res = SYNC_WRITERS[key](spec);
    } catch (err) {
      res = { error: err && err.message ? err.message : String(err) };
    }
    if (res && res.missing) {
      results.push({ key: key, name: name, ok: false, missing: true, action: 'missing', error: '数据目录未挂载或文件不存在' });
      continue;
    }
    if (!res || res.error) {
      results.push({ key: key, name: name, ok: false, missing: false, action: 'failed', error: (res && res.error) || '写入失败' });
      continue;
    }
    const created = !!res.created;
    const absent = !!res.absent;
    results.push({
      key: key, name: name, ok: true, missing: false,
      created: created, updated: !created && !absent, absent: absent,
      action: created ? 'created' : (absent ? 'absent' : 'updated'),
      passwordSet: !!res.passwordSet,
    });
    if (absent || !res.legacy) continue;
    if (passwordMode) {
      setLegacyEntry(user, res.legacy);
      continue;
    }
    if (created && res.passwordSet) {
      /* 随机密码新建的账号，与工作台密码不一致：重设一次密码即可统一 */
      setLegacyEntry(user, res.legacy);
      markPwConflict(user, key, true);
      user.pwChecked = false;
    } else if (!knownBefore) {
      /* 合并进一个此前没同步过的系统账号；它的密码是否与现有凭证一致无法直接比对 */
      setLegacyEntry(user, res.legacy);
      if (credentialCount(user) > 1) user.pwChecked = false;
    } else if (!legacyEntriesEqual(legacyBefore[key], res.legacy)) {
      /* 该系统里的密码在别处被改过 → 与工作台 / 其他系统不一致 */
      setLegacyEntry(user, res.legacy);
      if (credentialCount(user) > 1) { markPwConflict(user, key, true); user.pwChecked = false; }
    }
  }
  if (passwordMode) {
    for (const r of results) {
      if (!r.ok && !r.missing) markPwConflict(user, r.key, true);
    }
    user.pwConflict = (user.pwConflict || []).filter(function (k) { return k !== 'workbench'; });
    user.pwChecked = results.every(function (r) { return r.ok; }) && !user.pwConflict.length;
  }
  return { results: results };
}

function summarizePush(results) {
  return (results || []).map(function (r) {
    return {
      key: r.key, name: r.name, ok: r.ok, created: !!r.created, updated: !!r.updated,
      action: r.action || '', missing: !!r.missing, error: r.error || '',
    };
  });
}

function needResetList(users) {
  return (users || []).filter(userNeedsPasswordReset).map(function (u) {
    return {
      username: u.username,
      displayName: u.displayName,
      conflict: Array.isArray(u.pwConflict) ? u.pwConflict.slice() : [],
      unverified: !(Array.isArray(u.pwConflict) && u.pwConflict.length),
    };
  });
}

function mergeSubsystemUsers() {
  const collected = collectSubsystemAccounts();
  const nowIso = new Date().toISOString();
  const next = JSON.parse(JSON.stringify(usersStore));
  const added = [];
  const updated = [];
  const unchanged = [];
  const skipped = [];
  collected.accounts
    .sort(function (a, b) { return a.username.localeCompare(b.username); })
    .forEach(function (acc) {
      if (!SYNC_USERNAME_RE.test(acc.username)) {
        skipped.push({ username: acc.username, reason: '用户名不符合工作台规则（2–24 个字符，字母、数字或中文开头）' });
        return;
      }
      let u = next.users.find(function (x) { return x.username.toLowerCase() === acc.username.toLowerCase(); });
      if (!u) {
        const sites = [];
        const siteRoles = {};
        const legacy = [];
        acc.entries.forEach(function (e) {
          if (!sites.includes(e.system)) sites.push(e.system);
          if (e.admin) siteRoles[e.system] = 'admin';
          legacy.push(e.legacy);
        });
        u = {
          id: crypto.randomUUID(),
          username: acc.username,
          displayName: acc.username,
          role: 'user',
          passwordHash: '',
          sites: sites,
          siteRoles: siteRoles,
          revoked: [],
          legacy: legacy,
          pwConflict: [],
          pwChecked: legacy.length <= 1,
          disabled: false,
          createdAt: nowIso,
          updatedAt: nowIso,
          lastLoginAt: null,
        };
        next.users.push(u);
        added.push(u.username);
        return;
      }
      let changed = false;
      u.legacy = Array.isArray(u.legacy) ? u.legacy : [];
      u.siteRoles = u.siteRoles || {};
      u.revoked = Array.isArray(u.revoked) ? u.revoked : [];
      u.pwConflict = Array.isArray(u.pwConflict) ? u.pwConflict : [];
      const newSystems = [];
      const changedSystems = [];
      acc.entries.forEach(function (e) {
        if (u.role !== 'admin' && !u.revoked.includes(e.system)) {
          if (!u.sites.includes(e.system)) { u.sites.push(e.system); changed = true; }
          if (e.admin) {
            if (u.siteRoles[e.system] !== 'admin') { u.siteRoles[e.system] = 'admin'; changed = true; }
          } else if (u.siteRoles[e.system] === 'admin') {
            /* 子站里被取消了管理员 → 工作台也不再按站内管理员对待 */
            delete u.siteRoles[e.system];
            changed = true;
          }
        }
        const idx = u.legacy.findIndex(function (x) { return x.system === e.system; });
        const prev = idx >= 0 ? u.legacy[idx] : null;
        if (!prev) {
          u.legacy.push(e.legacy);
          newSystems.push(e.system);
          changed = true;
        } else if (!legacyEntriesEqual(prev, e.legacy)) {
          u.legacy.splice(idx, 1, e.legacy);
          changedSystems.push(e.system);
          changed = true;
        }
      });
      const creds = credentialCount(u);
      if (changedSystems.length && creds > 1) {
        /* 同一系统里的密码哈希变了：说明有人在子站改了密码，与工作台/其他系统已不一致 */
        changedSystems.forEach(function (k) { markPwConflict(u, k, true); });
        u.pwChecked = false;
      }
      if (newSystems.length && creds > 1 && u.pwChecked !== false) {
        /* 合并进新系统的同名账号：其原密码是否与其他凭证一致无法直接比对 → 标记待统一 */
        u.pwChecked = false;
      }
      if (u.pwConflict.length && u.pwChecked !== false) u.pwChecked = false;
      if (changed) {
        u.updatedAt = nowIso;
        updated.push(u.username);
      } else {
        unchanged.push(u.username);
      }
    });
  if (added.length || updated.length) persistUsers(next);
  return {
    added: added,
    updated: updated,
    unchanged: unchanged,
    skipped: skipped,
    sources: collected.sources,
    needReset: needResetList(usersStore.users),
    users: usersStore.users.map(publicUser),
  };
}

/* 只读诊断：node server.js sync-check
 * 打印工作台进程实际找到的各系统数据文件、读到的账号，以及同步时会被新增 / 跳过的账号。
 * 用来排查「子站里明明有某个用户，工作台同步不到」：先看这里对应系统有没有读到它。 */
if (process.argv[2] === 'sync-check') {
  const collected = collectSubsystemAccounts();
  console.log('[sync-check] 工作台用户数据：' + USERS_FILE + '（' + usersStore.users.length + ' 个用户）');
  console.log('[sync-check] 查找子站数据的目录：' + syncSourceRoots().join('  |  '));
  for (const s of collected.sources) {
    const f = resolveSyncFile(s.key, SYNC_SOURCE_FILES[s.key] || '');
    console.log('');
    console.log('■ ' + s.name + '（' + s.key + '）');
    console.log('  数据文件：' + (f || '未找到（应位于 /sources/' + s.key + '/' + SYNC_SOURCE_FILES[s.key] + '，检查 docker-compose.yml 挂载）'));
    if (s.ok) {
      console.log('  读到 ' + s.total + ' 个账号：' + (s.usernames.length ? s.usernames.sort().join('、') : '（空）'));
    } else {
      console.log('  读取失败：' + s.error);
    }
  }
  const wbNames = new Set(usersStore.users.map(function (u) { return u.username.toLowerCase(); }));
  const wouldAdd = [];
  const wouldSkip = [];
  for (const acc of collected.accounts) {
    if (!SYNC_USERNAME_RE.test(acc.username)) wouldSkip.push(acc.username);
    else if (!wbNames.has(acc.username.toLowerCase())) wouldAdd.push(acc.username);
  }
  console.log('');
  console.log('[sync-check] 若此时点「同步各系统用户」：将新增 ' + wouldAdd.length + ' 个' + (wouldAdd.length ? '（' + wouldAdd.sort().join('、') + '）' : ''));
  if (wouldSkip.length) {
    console.log('[sync-check] 以下账号用户名不符合工作台规则（2–24 个字符，字母、数字或中文开头，可用字母、数字、中文、下划线、点、短横线），同步时会被跳过：' + wouldSkip.sort().join('、'));
  }
  process.exit(0);
}

if (process.argv[2] === 'sync-users') {
  let result;
  try {
    result = mergeSubsystemUsers();
  } catch (err) {
    console.error('[sync-users] 失败：' + err.message);
    process.exit(1);
  }
  console.log('[sync-users] 各子站读取情况：');
  for (const s of result.sources) {
    console.log('  - ' + s.name + '（' + s.key + '）：' + (s.ok ? s.total + ' 个账号' : '未读取 — ' + s.error));
  }
  console.log('[sync-users] 完成：新增 ' + result.added.length + ' 个' + (result.added.length ? '（' + result.added.join('、') + '）' : '')
    + '，更新 ' + result.updated.length + ' 个' + (result.updated.length ? '（' + result.updated.join('、') + '）' : '')
    + '，无变化 ' + result.unchanged.length + ' 个，跳过 ' + result.skipped.length + ' 个；当前共 ' + usersStore.users.length + ' 个用户');
  for (const sk of result.skipped) console.log('  - 跳过 ' + sk.username + '：' + sk.reason);
  if (result.needReset && result.needReset.length) {
    console.log('[sync-users] 以下账号各系统密码不一致或未校验，建议在后台重设一次统一密码：');
    for (const x of result.needReset) {
      const tag = x.conflict.length
        ? '密码不一致：' + x.conflict.map(systemNameOf).join('、')
        : '多系统合并，密码待统一';
      console.log('  - ' + x.username + '（' + tag + '）');
    }
  }
  process.exit(0);
}

function hasAdmin() {
  return usersStore.users.some(function (u) { return u.role === 'admin'; });
}
function publicUser(u) {
  return {
    id: u.id,
    username: u.username,
    displayName: u.displayName,
    role: u.role,
    sites: u.sites,
    siteRoles: u.siteRoles || {},
    sources: Array.isArray(u.legacy) ? u.legacy.map(function (x) { return x.system; }) : [],
    hasPassword: Boolean(u.passwordHash),
    pwConflict: Array.isArray(u.pwConflict) ? u.pwConflict : [],
    pwChecked: u.pwChecked !== false,
    disabled: u.disabled,
    createdAt: u.createdAt,
    updatedAt: u.updatedAt,
    lastLoginAt: u.lastLoginAt,
  };
}
function userCanAccess(u, siteKey) {
  if (!siteKey) return true;
  if (u.role === 'admin') return true;
  return Array.isArray(u.sites) && u.sites.includes(siteKey);
}
/* 传给子系统的角色：工作台管理员恒为 admin；普通用户在某系统里原本是管理员（迁移而来）也只对那个系统发 admin */
function roleForSite(u, siteKey) {
  if (u.role === 'admin') return 'admin';
  if (siteKey && u.siteRoles && u.siteRoles[siteKey] === 'admin') return 'admin';
  return 'user';
}

/* 会话签名密钥：不单独配置时由密码哈希派生，改密码即会让旧登录态失效 */
const SESSION_SECRET = (() => {
  const fromEnv = (process.env.SESSION_SECRET || '').trim();
  if (fromEnv) return fromEnv;
  return crypto.createHash('sha256').update('workbench-session-v1:' + (adminHash || 'users')).digest();
})();

/* ---------- 数据规范化（sites.json v2） ---------- */
function clip(s, max) {
  return Array.from(String(s == null ? '' : s)).slice(0, max).join('');
}

function normalizeSettings(raw) {
  const src = raw && typeof raw === 'object' && !Array.isArray(raw) ? raw : {};
  const title = typeof src.title === 'string' && src.title.trim() ? clip(src.title.trim(), 20) : DEFAULT_SETTINGS.title;
  const subtitle = typeof src.subtitle === 'string' ? clip(src.subtitle.trim(), 40) : DEFAULT_SETTINGS.subtitle;

  const groups = [];
  const seen = new Set();
  const list = Array.isArray(src.groups) ? src.groups : [];
  for (const item of list) {
    if (!item || typeof item !== 'object') continue;
    if (typeof item.key !== 'string' || !/^[A-Za-z0-9-]{1,32}$/.test(item.key) || seen.has(item.key)) continue;
    const gTitle = typeof item.title === 'string' ? clip(item.title.trim(), 12) : '';
    if (!gTitle) continue;
    seen.add(item.key);
    groups.push({
      key: item.key,
      title: gTitle,
      hint: typeof item.hint === 'string' ? clip(item.hint.trim(), 24) : '',
      locked: item.locked === true,
    });
    if (groups.length >= MAX_GROUPS) break;
  }
  return {
    title,
    subtitle,
    groups: groups.length ? groups : DEFAULT_SETTINGS.groups.map(function (g) { return Object.assign({}, g); }),
  };
}

function normalizeSiteItem(item, groupKeys, now) {
  if (!item || typeof item !== 'object') return null;
  if (typeof item.name !== 'string' || !item.name.trim()) return null;
  return {
    id: typeof item.id === 'string' && /^[A-Za-z0-9-]{1,64}$/.test(item.id) ? item.id : crypto.randomUUID(),
    group: groupKeys.includes(item.group) ? item.group : groupKeys[0],
    name: clip(item.name.trim(), 40),
    desc: typeof item.desc === 'string' ? clip(item.desc.trim(), 80) : '',
    url: typeof item.url === 'string' ? clip(item.url.trim(), 500) : '',
    icon: ICON_KEYS.includes(item.icon) ? item.icon : 'link',
    // 关联的统一系统（决定 SSO 权限与门户内嵌地址；null 表示普通外链）
    key: typeof item.key === 'string' && MANAGED_SITE_KEYS.includes(item.key) ? item.key : null,
    visible: item.visible !== false,
    createdAt: typeof item.createdAt === 'string' && item.createdAt ? item.createdAt : now,
    updatedAt: typeof item.updatedAt === 'string' && item.updatedAt ? item.updatedAt : now,
  };
}

function normalizeStore(raw) {
  const now = new Date().toISOString();
  const src = raw && typeof raw === 'object' && !Array.isArray(raw) ? raw : {};
  const settings = normalizeSettings(src.settings);
  const groupKeys = settings.groups.map(function (g) { return g.key; });

  const sites = [];
  const siteIds = new Set();
  const list = Array.isArray(src.sites) ? src.sites : [];
  for (const item of list) {
    const site = normalizeSiteItem(item, groupKeys, now);
    if (!site) continue;
    while (siteIds.has(site.id)) site.id = crypto.randomUUID();
    siteIds.add(site.id);
    sites.push(site);
    if (sites.length >= MAX_SITES) break;
  }

  const trash = [];
  const trashIds = new Set(siteIds);
  const trashList = Array.isArray(src.trash) ? src.trash : [];
  for (const item of trashList) {
    const site = normalizeSiteItem(item, groupKeys, now);
    if (!site) continue;
    while (trashIds.has(site.id)) site.id = crypto.randomUUID();
    trashIds.add(site.id);
    site.deletedAt = typeof item.deletedAt === 'string' && !Number.isNaN(Date.parse(item.deletedAt)) ? item.deletedAt : now;
    trash.push(site);
  }

  return { version: 2, settings: settings, sites: sites, trash: trash };
}

function pruneTrash(list) {
  const cutoff = Date.now() - TRASH_TTL_MS;
  return (Array.isArray(list) ? list : []).filter(function (item) {
    const t = Date.parse(item && item.deletedAt);
    return !Number.isNaN(t) && t >= cutoff;
  });
}

function loadStore() {
  if (fs.existsSync(DATA_FILE)) {
    try {
      const parsed = normalizeStore(JSON.parse(fs.readFileSync(DATA_FILE, 'utf8')));
      parsed.trash = pruneTrash(parsed.trash);
      return parsed;
    } catch (err) {
      const badCopy = DATA_FILE + '.corrupt-' + Date.now();
      try {
        fs.copyFileSync(DATA_FILE, badCopy);
      } catch (e) {
        /* 忽略备份失败 */
      }
      console.error('[workbench] 数据文件损坏，已另存为 ' + badCopy + '，将从种子数据重建：' + err.message);
    }
  }
  let seedRaw = null;
  try {
    seedRaw = JSON.parse(fs.readFileSync(SEED_FILE, 'utf8'));
  } catch (err) {
    if (err.code !== 'ENOENT') console.error('[workbench] 读取 seed-sites.json 失败：' + err.message);
  }
  const seed = normalizeStore(Array.isArray(seedRaw) ? { sites: seedRaw } : seedRaw);
  seed.sites.forEach(function (s) { s.id = crypto.randomUUID(); });
  seed.trash = [];
  return seed;
}

/*
 * 旧数据自愈：改造前的站点没有 key（没关联统一系统），门户会把它们当普通外链新开窗口。
 * 启动时按站点名称（或地址端口）把这类历史站点认领到对应系统上，并清空 url 改走网关地址。
 */
const KEY_NAME_HINTS = [
  ['quote-system', /报价|quote/i],
  ['danci', /单词|背单词|背诵/],
  ['vocab', /考纲|词汇|vocab/i],
  ['gongshi', /公式|数理化|元素周期|gongshi/i],
  ['ssh', /ssh|运维|终端/i],
  ['txl', /通讯录|联系|电话|tel/i],
  ['zuoye', /打卡|作业|暑假|zuoye/i],
];
// 仅收录不冲突的端口（5000/8080/8500/3333 在历史上被多个站点共用，不做端口推断）
const KEY_URL_PORTS = {
  18091: 'ssh', 18092: 'gongshi', 18093: 'zuoye', 18094: 'txl', 18095: 'vocab', 18096: 'danci', 18097: 'quote-system',
  9100: 'quote-system', 9090: 'danci', 8800: 'vocab', 8000: 'txl',
};

function inferManagedKey(site) {
  if (!site || site.key) return null;
  const name = String(site.name || '');
  for (const pair of KEY_NAME_HINTS) {
    if (pair[1].test(name)) return pair[0];
  }
  const url = String(site.url || '');
  if (url) {
    try {
      const port = new URL(url).port;
      if (port && KEY_URL_PORTS[port]) return KEY_URL_PORTS[port];
    } catch (e) { /* 地址不合法就忽略 */ }
  }
  return null;
}

let store = loadStore();

function migrateLegacySiteKeys() {
  let changed = 0;
  store.sites.forEach(function (s) {
    const key = inferManagedKey(s);
    if (!key) return;
    s.key = key;
    s.url = '';
    s.updatedAt = new Date().toISOString();
    changed++;
  });
  if (!changed) return;
  try {
    persist(store);
    console.log('[workbench] 已自动把 ' + changed + ' 个历史站点关联到统一系统');
  } catch (err) {
    console.error('[workbench] 自动关联历史站点失败：' + err.message);
  }
}
migrateLegacySiteKeys();

function pruneBackups() {
  try {
    const files = fs.readdirSync(BACKUP_DIR).filter(function (f) { return /^sites-.*\.json$/.test(f); }).sort();
    while (files.length > BACKUP_KEEP) {
      try { fs.unlinkSync(path.join(BACKUP_DIR, files.shift())); } catch (e) { /* 忽略 */ }
    }
  } catch (e) {
    /* 忽略清理失败 */
  }
}

/*
 * 持久化：先备份旧文件，再写临时文件并原子替换；任何一步抛错都不会改动内存里的 store。
 */
function persist(next) {
  fs.mkdirSync(DATA_DIR, { recursive: true });
  fs.mkdirSync(BACKUP_DIR, { recursive: true });
  if (fs.existsSync(DATA_FILE)) {
    try { fs.copyFileSync(DATA_FILE, DATA_FILE + '.bak'); } catch (e) { /* 备份失败不影响本次保存 */ }
    try {
      const stamp = new Date().toISOString().replace(/[-:T]/g, '').slice(0, 14) + '-' + String(Date.now() % 1000).padStart(3, '0');
      fs.copyFileSync(DATA_FILE, path.join(BACKUP_DIR, 'sites-' + stamp + '.json'));
      pruneBackups();
    } catch (e) { /* 忽略快照失败 */ }
  }
  const tmp = DATA_FILE + '.tmp';
  fs.writeFileSync(tmp, JSON.stringify(next, null, 2) + '\n', 'utf8');
  fs.renameSync(tmp, DATA_FILE);
  store = next;
}

/* 事务式修改：在副本上改，落盘成功后才替换内存数据；落盘失败内存保持原样 */
function commit(mutator) {
  const next = JSON.parse(JSON.stringify(store));
  mutator(next);
  next.trash = pruneTrash(next.trash);
  persist(next);
  return next;
}

if (!fs.existsSync(DATA_FILE)) {
  try {
    persist(store);
  } catch (err) {
    console.error('[workbench] 无法写入数据目录 ' + DATA_DIR + '：' + err.message);
    process.exit(1);
  }
}

function adminPayload(s) {
  const src = s || store;
  return { settings: src.settings, sites: src.sites, trash: src.trash, systems: MANAGED_SITES };
}

/* ---------- 会话（签名 Cookie，无服务端存储；用户信息每次请求实时查 users.json） ---------- */
function pwFingerprint(passwordHash) {
  return crypto.createHash('sha256').update(String(passwordHash)).digest('hex').slice(0, 16);
}

function signSession(user) {
  const payload = Buffer.from(JSON.stringify({
    uid: user.id,
    un: user.username,
    pw: pwFingerprint(user.passwordHash),
    exp: Date.now() + SESSION_TTL_MS,
  })).toString('base64url');
  const mac = crypto.createHmac('sha256', SESSION_SECRET).update(payload).digest('base64url');
  return payload + '.' + mac;
}

function verifySession(token) {
  if (typeof token !== 'string' || !token || token.length > 1024) return null;
  const dot = token.lastIndexOf('.');
  if (dot <= 0) return null;
  const payload = token.slice(0, dot);
  const mac = token.slice(dot + 1);
  const expected = crypto.createHmac('sha256', SESSION_SECRET).update(payload).digest('base64url');
  const a = Buffer.from(mac);
  const b = Buffer.from(expected);
  if (a.length !== b.length || !crypto.timingSafeEqual(a, b)) return null;
  try {
    const data = JSON.parse(Buffer.from(payload, 'base64url').toString('utf8'));
    if (!data || typeof data.exp !== 'number' || data.exp <= Date.now()) return null;
    if (typeof data.uid !== 'string' || typeof data.un !== 'string' || typeof data.pw !== 'string') return null;
    return data;
  } catch (err) {
    return null;
  }
}

function parseCookies(req) {
  const out = {};
  const raw = req.headers.cookie;
  if (!raw) return out;
  for (const part of raw.split(';')) {
    const i = part.indexOf('=');
    if (i < 0) continue;
    const key = part.slice(0, i).trim();
    if (!key) continue;
    try {
      out[key] = decodeURIComponent(part.slice(i + 1).trim());
    } catch (err) {
      out[key] = part.slice(i + 1).trim();
    }
  }
  return out;
}

/* 当前登录用户（无效/被禁用/改过密码的旧会话都返回 null） */
function sessionUser(req) {
  const data = verifySession(parseCookies(req)[COOKIE_NAME]);
  if (!data) return null;
  const user = usersStore.users.find(function (u) { return u.id === data.uid; });
  if (!user || user.disabled || user.username !== data.un) return null;
  if (pwFingerprint(user.passwordHash) !== data.pw) return null;
  return user;
}

function isSecureRequest(req) {
  if (req.socket.encrypted) return true;
  if (!TRUST_PROXY) return false;
  const proto = String(req.headers['x-forwarded-proto'] || '').split(',')[0].trim().toLowerCase();
  return proto === 'https';
}

function clientIp(req) {
  if (TRUST_PROXY) {
    const xff = String(req.headers['x-forwarded-for'] || '');
    const first = xff.split(',')[0].trim();
    if (first) return first;
  }
  return req.socket.remoteAddress || 'unknown';
}

function sessionCookie(req, token, maxAgeSec) {
  const parts = [COOKIE_NAME + '=' + token, 'Path=/', 'HttpOnly', 'SameSite=Lax', 'Max-Age=' + maxAgeSec];
  if (isSecureRequest(req)) parts.push('Secure');
  return parts.join('; ');
}

/* ---------- 请求 / 响应工具 ---------- */
function sendJson(res, status, obj, extra) {
  const body = JSON.stringify(obj);
  res.writeHead(
    status,
    Object.assign(
      {
        'Content-Type': 'application/json; charset=utf-8',
        'Cache-Control': 'no-store',
        'Content-Length': Buffer.byteLength(body),
      },
      extra || {}
    )
  );
  res.end(body);
}

function sendText(res, status, body, extra) {
  res.writeHead(
    status,
    Object.assign(
      {
        'Content-Type': 'text/plain; charset=utf-8',
        'Cache-Control': 'no-store',
        'Content-Length': Buffer.byteLength(body),
      },
      extra || {}
    )
  );
  res.end(body);
}

function sendAsset(req, res, entry) {
  const filename = entry[0];
  const headers = {
    'Content-Type': entry[1],
    'Cache-Control': 'no-cache',
  };
  if (entry[2]) headers['Content-Security-Policy'] = entry[2];
  fs.readFile(path.join(ROOT, filename), function (err, buf) {
    if (err) {
      console.error('[workbench] 读取静态文件失败 ' + filename + '：' + err.message);
      sendText(res, 500, '页面文件缺失');
      return;
    }
    headers['Content-Length'] = buf.length;
    res.writeHead(200, headers);
    res.end(req.method === 'HEAD' ? undefined : buf);
  });
}

function readJsonBody(req, limit) {
  const max = limit || BODY_LIMIT;
  return new Promise(function (resolve, reject) {
    let size = 0;
    let tooLarge = false;
    const chunks = [];
    req.on('data', function (chunk) {
      if (tooLarge) return;
      size += chunk.length;
      if (size > max) {
        tooLarge = true;
        chunks.length = 0;
        return;
      }
      chunks.push(chunk);
    });
    req.on('end', function () {
      if (tooLarge) {
        reject(new HttpError(413, '请求内容过大'));
        return;
      }
      if (!chunks.length) {
        resolve({});
        return;
      }
      try {
        const data = JSON.parse(Buffer.concat(chunks).toString('utf8'));
        if (!data || typeof data !== 'object' || Array.isArray(data)) {
          reject(new HttpError(400, '请求格式不正确'));
          return;
        }
        resolve(data);
      } catch (err) {
        reject(new HttpError(400, '请求格式不正确'));
      }
    });
    req.on('error', function () {
      reject(new HttpError(400, '请求读取失败'));
    });
  });
}

function guard(req, res, opts) {
  opts = opts || {};
  if (!hasAdmin()) {
    sendJson(res, 503, {
      error: '管理后台未启用：请在服务端设置管理员密码（ADMIN_PASSWORD_HASH 或 ADMIN_PASSWORD）后重启',
      code: 'not_configured',
    });
    return false;
  }
  if (opts.header && req.headers[CSRF_HEADER] !== CSRF_VALUE) {
    sendJson(res, 403, { error: '请求被拒绝' });
    return false;
  }
  if (opts.auth) {
    const user = sessionUser(req);
    if (!user) {
      sendJson(res, 401, { error: '未登录或登录已过期', code: 'unauthorized' });
      return false;
    }
    if (opts.admin !== false && user.role !== 'admin') {
      sendJson(res, 403, { error: '需要管理员权限', code: 'forbidden' });
      return false;
    }
    req._user = user;
  }
  return true;
}

/* ---------- 分区 key 生成 ---------- */
function newGroupKey(existing) {
  for (let i = 0; i < 50; i++) {
    const key = 'g-' + crypto.randomBytes(3).toString('hex');
    if (!existing.includes(key)) return key;
  }
  return 'g-' + Date.now().toString(36);
}

/* ---------- 站点字段校验 ---------- */
function isLocalHost(host) {
  const h = String(host || '').toLowerCase().replace(/^\[|\]$/g, '');
  if (!h) return false;
  if (h === 'localhost' || h === '::1') return true;
  if (/(\.local|\.lan)$/.test(h)) return true;
  const m = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/.exec(h);
  if (!m) return false;
  const a = Number(m[1]);
  const b = Number(m[2]);
  if (a === 127 || a === 10) return true;
  if (a === 192 && b === 168) return true;
  if (a === 172 && b >= 16 && b <= 31) return true;
  return false;
}

function normalizeSiteUrl(input) {
  let u = String(input == null ? '' : input).trim();
  if (!u) return '';
  if (u.length > 500) throw new HttpError(400, '地址太长了');
  if (/\s/.test(u)) throw new HttpError(400, '地址不能包含空格');
  if (!/^[a-z][a-z0-9+.-]*:\/\//i.test(u)) {
    if (/^(javascript|vbscript|data|file|blob|about|mailto|tel|ftp):/i.test(u)) {
      throw new HttpError(400, '只支持 http:// 或 https:// 地址');
    }
    const host = u.split('/')[0].replace(/:\d+$/, '');
    u = (isLocalHost(host) ? 'http://' : 'https://') + u;
  }
  let parsed;
  try {
    parsed = new URL(u);
  } catch (err) {
    throw new HttpError(400, '地址格式不正确，例如 https://example.com 或 http://192.168.1.20:8080');
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    throw new HttpError(400, '只支持 http:// 或 https:// 地址');
  }
  if (!parsed.hostname) throw new HttpError(400, '地址缺少域名或 IP');
  if (parsed.username || parsed.password) throw new HttpError(400, '地址里请不要包含用户名或密码');
  return parsed.href;
}

function validateSite(body, base, groupKeys) {
  const has = function (k) {
    return Object.prototype.hasOwnProperty.call(body, k);
  };
  const src = base || { name: '', desc: '', url: '', group: groupKeys[0], icon: 'link', key: null, visible: true };
  const pick = function (k) {
    return has(k) ? body[k] : src[k];
  };

  const rawName = pick('name');
  const rawDesc = pick('desc');
  const rawUrl = pick('url');
  const rawGroup = pick('group');
  const rawIcon = pick('icon');
  const rawKey = pick('key');
  const rawVisible = pick('visible');

  if (typeof rawName !== 'string') throw new HttpError(400, '名称格式不正确');
  const name = rawName.trim();
  if (!name) throw new HttpError(400, '名称不能为空');
  if (Array.from(name).length > 40) throw new HttpError(400, '名称不能超过 40 个字');

  if (rawDesc != null && typeof rawDesc !== 'string') throw new HttpError(400, '说明格式不正确');
  const desc = String(rawDesc || '').trim();
  if (Array.from(desc).length > 80) throw new HttpError(400, '说明不能超过 80 个字');

  if (typeof rawGroup !== 'string' || !groupKeys.includes(rawGroup)) throw new HttpError(400, '分区无效');

  if (rawUrl != null && typeof rawUrl !== 'string') throw new HttpError(400, '地址格式不正确');
  const url = normalizeSiteUrl(rawUrl || '');

  const icon = typeof rawIcon === 'string' && ICON_KEYS.includes(rawIcon) ? rawIcon : 'link';
  const key = typeof rawKey === 'string' && MANAGED_SITE_KEYS.includes(rawKey) ? rawKey : null;

  if (typeof rawVisible !== 'boolean') throw new HttpError(400, '显示状态格式不正确');

  return { name: name, desc: desc, url: url, group: rawGroup, icon: icon, key: key, visible: rawVisible };
}

/* ---------- 设置（标题、副标题、分区）校验 ---------- */
function validateSettings(body, current) {
  if (typeof body.title !== 'string' || !body.title.trim()) throw new HttpError(400, '工作台标题不能为空');
  const title = body.title.trim();
  if (Array.from(title).length > 20) throw new HttpError(400, '工作台标题不能超过 20 个字');

  if (body.subtitle != null && typeof body.subtitle !== 'string') throw new HttpError(400, '副标题格式不正确');
  const subtitle = String(body.subtitle || '').trim();
  if (Array.from(subtitle).length > 40) throw new HttpError(400, '副标题不能超过 40 个字');

  if (!Array.isArray(body.groups)) throw new HttpError(400, '分区列表格式不正确');
  if (body.groups.length < 1) throw new HttpError(400, '至少需要保留一个分区');
  if (body.groups.length > MAX_GROUPS) throw new HttpError(400, '分区最多 ' + MAX_GROUPS + ' 个');

  const currentByKey = {};
  (current && current.groups ? current.groups : []).forEach(function (g) { currentByKey[g.key] = g; });
  const oldGroups = current && current.groups ? current.groups : [];

  const usedKeys = [];
  const groups = [];
  for (const raw of body.groups) {
    if (!raw || typeof raw !== 'object') throw new HttpError(400, '分区格式不正确');
    let key = null;
    if (raw.key != null && raw.key !== '') {
      if (typeof raw.key !== 'string' || !/^[A-Za-z0-9-]{1,32}$/.test(raw.key)) throw new HttpError(400, '分区标识格式不正确');
      if (usedKeys.includes(raw.key)) throw new HttpError(400, '分区标识重复');
      if (!currentByKey[raw.key]) throw new HttpError(400, '分区不存在，请刷新后重试');
      key = raw.key;
    }
    if (typeof raw.title !== 'string' || !raw.title.trim()) throw new HttpError(400, '分区名称不能为空');
    const gTitle = raw.title.trim();
    if (Array.from(gTitle).length > 12) throw new HttpError(400, '分区名称不能超过 12 个字');
    if (raw.hint != null && typeof raw.hint !== 'string') throw new HttpError(400, '分区提示格式不正确');
    const hint = String(raw.hint || '').trim();
    if (Array.from(hint).length > 24) throw new HttpError(400, '分区提示不能超过 24 个字');
    const locked = raw.locked === true;
    if (key) usedKeys.push(key);
    groups.push({ key: key, title: gTitle, hint: hint, locked: locked });
  }

  const taken = usedKeys.slice();
  groups.forEach(function (g) {
    if (!g.key) {
      g.key = newGroupKey(taken);
      taken.push(g.key);
    }
  });

  const missing = store.sites.find(function (s) { return !taken.includes(s.group); });
  if (missing) {
    const old = oldGroups.find(function (g) { return g.key === missing.group; });
    throw new HttpError(400, '分区「' + (old ? old.title : missing.group) + '」里还有站点，请先移走或删除其中的站点');
  }

  return { title: title, subtitle: subtitle, groups: groups };
}

/* ---------- 登录（带简单的失败锁定，支持反向代理后按真实 IP 计数） ---------- */
const loginFails = new Map();

async function handleLogin(req, res) {
  if (!hasAdmin()) {
    return sendJson(res, 503, {
      error: '管理后台未启用：请在服务端设置管理员密码后重启',
      code: 'not_configured',
    });
  }
  if (req.headers[CSRF_HEADER] !== CSRF_VALUE) {
    return sendJson(res, 403, { error: '请求被拒绝' });
  }

  const ip = clientIp(req);
  const now = Date.now();
  if (loginFails.size > 1000) {
    for (const entry of loginFails) {
      if (entry[1].lockedUntil <= now && entry[1].count === 0) loginFails.delete(entry[0]);
    }
  }
  let rec = loginFails.get(ip);
  if (!rec) rec = { count: 0, lockedUntil: 0 };

  if (rec.lockedUntil > now) {
    const mins = Math.max(1, Math.ceil((rec.lockedUntil - now) / 60000));
    return sendJson(res, 429, { error: '尝试次数过多，请 ' + mins + ' 分钟后再试' });
  }

  const body = await readJsonBody(req);
  const username = typeof body.username === 'string' && body.username.trim() ? body.username.trim().slice(0, 64) : 'admin';
  const password = typeof body.password === 'string' ? body.password : '';
  const user = usersStore.users.find(function (u) { return u.username === username; });
  const match = Boolean(user) && !user.disabled && password.length > 0 && password.length <= 200
    ? passwordMatchInfo(user, password)
    : { ok: false, workbench: false, legacy: {} };
  const ok = Boolean(user) && !user.disabled && password.length > 0 && password.length <= 200 && match.ok;

  if (!ok) {
    rec.count += 1;
    if (rec.count >= LOGIN_MAX_FAILS) {
      rec.count = 0;
      rec.lockedUntil = now + LOGIN_LOCK_MS;
    }
    loginFails.set(ip, rec);
    await new Promise(function (resolve) {
      setTimeout(resolve, 400);
    });
    const locked = rec.lockedUntil > now;
    return sendJson(res, 401, { error: locked ? '密码不正确，已暂时锁定 5 分钟' : '用户名或密码不正确' });
  }

  loginFails.delete(ip);
  try {
    const next = JSON.parse(JSON.stringify(usersStore));
    const cur = next.users.find(function (u) { return u.id === user.id; });
    cur.lastLoginAt = new Date().toISOString();
    /* 每次成功登录都核对：同一用户名在工作台与各系统的密码是否一致 */
    const conflicts = [];
    if (cur.passwordHash && !match.workbench) conflicts.push('workbench');
    for (const e of Array.isArray(cur.legacy) ? cur.legacy : []) {
      if (!match.legacy[e.system]) conflicts.push(e.system);
    }
    cur.pwConflict = conflicts;
    cur.pwChecked = conflicts.length === 0;
    persistUsers(next);
  } catch (e) {
    /* 记录登录时间失败不影响登录 */
  }
  const fresh = usersStore.users.find(function (u) { return u.id === user.id; }) || user;
  res.setHeader('Set-Cookie', sessionCookie(req, signSession(fresh), Math.floor(SESSION_TTL_MS / 1000)));
  return sendJson(res, 200, { ok: true, user: publicUser(fresh) });
}

/* ---------- 用户管理字段校验 ---------- */
function normalizeSitesInput(raw) {
  const out = [];
  if (!Array.isArray(raw)) return out;
  for (const k of raw) {
    if (MANAGED_SITE_KEYS.includes(k) && !out.includes(k)) out.push(k);
  }
  return out;
}

function validatePasswordInput(raw) {
  if (typeof raw !== 'string') throw new HttpError(400, '密码格式不正确');
  if (raw.length < 6) throw new HttpError(400, '密码至少 6 位');
  if (raw.length > 128) throw new HttpError(400, '密码不能超过 128 位');
  return raw;
}

/* 最后一个「可用管理员」保护：把 target 移出管理员/禁用/删除后，是否至少还剩一个能用的管理员 */
function hasOtherActiveAdmin(list, targetId) {
  return list.some(function (u) { return u.id !== targetId && u.role === 'admin' && !u.disabled; });
}

/* ---------- 路由 ---------- */
async function handler(req, res) {
  res.setHeader('X-Content-Type-Options', 'nosniff');
  res.setHeader('X-Frame-Options', 'DENY');
  res.setHeader('Referrer-Policy', 'no-referrer');
  res.setHeader('Permissions-Policy', 'camera=(), microphone=(), geolocation=()');

  try {
    const url = new URL(req.url, 'http://workbench.local');
    const p = url.pathname.replace(/\/+$/, '') || '/';
    const method = req.method || 'GET';

    /* 有外部进程（CLI 导入 / 手工编辑）改过 users.json 时，先同步到内存再处理请求 */
    reloadUsersIfChanged();

    /* 统一 /admin/ 到 /admin，保证页面里相对路径的资源能正确解析 */
    if (url.pathname === '/admin/') {
      res.writeHead(308, { Location: '/admin', 'Content-Length': 0 });
      return res.end();
    }

    /* ----- 公开接口 ----- */
    if (p === '/api/health') {
      if (method !== 'GET' && method !== 'HEAD') {
        return sendJson(res, 405, { error: '方法不支持' }, { Allow: 'GET, HEAD' });
      }
      return sendJson(res, 200, { ok: true });
    }

    /* ----- 供统一网关（Caddy forward_auth / Nginx auth_request）调用的会话校验 -----
       有效：200 + X-Auth-User；未登录：401。网关只转发请求头里的 Cookie，不信任外部传入的 X-Auth-User */
    if (p === '/api/auth/verify') {
      if (method !== 'GET' && method !== 'HEAD') {
        return sendJson(res, 405, { error: '方法不支持' }, { Allow: 'GET, HEAD' });
      }
      const user = sessionUser(req);
      if (!user) {
        return sendJson(res, 401, { authenticated: false });
      }
      /* 网关会带上 X-Auth-Site（由 Caddy header_up 注入，客户端伪造的已在网关剥离） */
      const site = String(req.headers['x-auth-site'] || '').trim();
      if (site && !userCanAccess(user, site)) {
        return sendJson(res, 403, { authenticated: true, forbidden: true });
      }
      const siteRole = roleForSite(user, site);
      return sendJson(res, 200, { authenticated: true, user: user.username, role: siteRole }, {
        /* HTTP 头只能安全传 ASCII：用户名可能含中文（如「廖斌」），统一 percent-encode，
           各子站读取 X-Auth-User 时 decodeURIComponent / urllib.parse.unquote 还原；纯英文用户名编码后不变 */
        'X-Auth-User': encodeURIComponent(user.username),
        'X-Auth-Role': siteRole,
      });
    }

    if (p === '/api/sites') {
      if (method !== 'GET') {
        return sendJson(res, 405, { error: '方法不支持' }, { Allow: 'GET' });
      }
      const user = sessionUser(req);
      if (!user) {
        return sendJson(res, 401, { error: '未登录或登录已过期', code: 'unauthorized' });
      }
      const isAdmin = user.role === 'admin';
      const groups = store.settings.groups
        .filter(function (g) { return isAdmin || !g.locked; })
        .map(function (g) { return { key: g.key, title: g.title, hint: g.hint, locked: false }; });
      const allowedGroups = groups.map(function (g) { return g.key; });
      const sites = store.sites
        .filter(function (s) {
          return s.visible !== false && allowedGroups.includes(s.group) && (isAdmin || !s.key || userCanAccess(user, s.key));
        })
        .map(function (s) {
          return { id: s.id, group: s.group, name: s.name, desc: s.desc, url: s.url, icon: s.icon, key: s.key || null };
        });
      return sendJson(res, 200, {
        settings: { title: store.settings.title, subtitle: store.settings.subtitle },
        groups: groups,
        sites: sites,
        user: { username: user.username, displayName: user.displayName, role: user.role, sites: user.sites },
        systems: MANAGED_SITES,
      });
    }

    /* ----- 登录态 ----- */
    if (p === '/api/admin/session') {
      if (method !== 'GET') {
        return sendJson(res, 405, { error: '方法不支持' }, { Allow: 'GET' });
      }
      const user = sessionUser(req);
      return sendJson(res, 200, {
        configured: hasAdmin(),
        authenticated: Boolean(user),
        user: user ? publicUser(user) : null,
        systems: MANAGED_SITES,
      });
    }

    if (p === '/api/admin/login') {
      if (method !== 'POST') {
        return sendJson(res, 405, { error: '方法不支持' }, { Allow: 'POST' });
      }
      return await handleLogin(req, res);
    }

    if (p === '/api/admin/logout') {
      if (method !== 'POST') {
        return sendJson(res, 405, { error: '方法不支持' }, { Allow: 'POST' });
      }
      if (req.headers[CSRF_HEADER] !== CSRF_VALUE) {
        return sendJson(res, 403, { error: '请求被拒绝' });
      }
      res.setHeader('Set-Cookie', sessionCookie(req, '', 0));
      return sendJson(res, 200, { ok: true });
    }

    /* ----- 管理接口：用户管理（仅管理员） ----- */
    if (p === '/api/admin/users') {
      if (method === 'GET') {
        if (!guard(req, res, { auth: true, header: true })) return;
        return sendJson(res, 200, { users: usersStore.users.map(publicUser), systems: MANAGED_SITES });
      }
      if (method === 'POST') {
        if (!guard(req, res, { auth: true, header: true })) return;
        const body = await readJsonBody(req);
        if (typeof body.username !== 'string') throw new HttpError(400, '用户名格式不正确');
        const username = body.username.trim();
        if (!USERNAME_RE.test(username)) {
          throw new HttpError(400, '用户名需为 2–24 个字符，以字母、数字或中文开头，可用字母、数字、中文、下划线、点、短横线');
        }
        if (usersStore.users.some(function (u) { return u.username.toLowerCase() === username.toLowerCase(); })) {
          throw new HttpError(409, '用户名已存在');
        }
        let displayName = username;
        if (body.displayName != null) {
          if (typeof body.displayName !== 'string') throw new HttpError(400, '显示名格式不正确');
          displayName = clip(body.displayName.trim(), 20) || username;
        }
        const password = validatePasswordInput(body.password);
        const role = body.role === 'admin' ? 'admin' : 'user';
        const sites = role === 'admin' ? ['*'] : normalizeSitesInput(body.sites);
        const nowIso = new Date().toISOString();
        const user = {
          id: crypto.randomUUID(),
          username: username,
          displayName: displayName,
          role: role,
          passwordHash: hashPassword(password),
          sites: sites,
          siteRoles: {},
          revoked: [],
          legacy: [],
          pwConflict: [],
          pwChecked: true,
          disabled: false,
          createdAt: nowIso,
          updatedAt: nowIso,
          lastLoginAt: null,
        };
        /* 写回各已授权系统（统一密码）；系统里已有同名账号则合并并改成这个密码 */
        const pushResult = pushUserChange(user, { password: password });
        const next = JSON.parse(JSON.stringify(usersStore));
        next.users.push(user);
        persistUsers(next);
        return sendJson(res, 201, {
          user: publicUser(user),
          users: usersStore.users.map(publicUser),
          systems: MANAGED_SITES,
          push: summarizePush(pushResult.results),
        });
      }
      return sendJson(res, 405, { error: '方法不支持' }, { Allow: 'GET, POST' });
    }

    /* 从各子站（报价/SSH/通讯录/打卡/词汇）的账号库同步用户到工作台 */
    if (p === '/api/admin/users/sync') {
      if (method !== 'POST') return sendJson(res, 405, { error: '方法不支持' }, { Allow: 'POST' });
      if (!guard(req, res, { auth: true, header: true })) return;
      const result = mergeSubsystemUsers();
      return sendJson(res, 200, {
        ok: true,
        added: result.added,
        updated: result.updated,
        unchanged: result.unchanged.length,
        skipped: result.skipped,
        sources: result.sources,
        needReset: result.needReset,
        users: result.users,
        systems: MANAGED_SITES,
      });
    }

    const um = /^\/api\/admin\/users\/([A-Za-z0-9-]{1,64})$/.exec(p);
    if (um) {
      const uid = um[1];
      const target = usersStore.users.find(function (u) { return u.id === uid; });
      if (method === 'PUT') {
        if (!guard(req, res, { auth: true, header: true })) return;
        if (!target) return sendJson(res, 404, { error: '用户不存在' });
        const body = await readJsonBody(req);
        const next = JSON.parse(JSON.stringify(usersStore));
        const u = next.users.find(function (x) { return x.id === uid; });
        const isSelf = u.id === req._user.id;
        const prevSites = Array.isArray(u.sites) ? u.sites.slice() : [];
        const prevRole = u.role;
        const prevDisplayName = u.displayName;
        const prevDisabled = u.disabled === true;
        let passwordChanged = false;
        let newPassword = null;

        if (body.displayName !== undefined) {
          if (typeof body.displayName !== 'string') throw new HttpError(400, '显示名格式不正确');
          u.displayName = clip(body.displayName.trim(), 20) || u.username;
        }
        let reissued = false;
        if (body.password !== undefined) {
          newPassword = validatePasswordInput(body.password);
          u.passwordHash = hashPassword(newPassword);
          /* 后台显式重置密码后，旧系统沿用过来的密码哈希随之作废（随后按推送结果重建） */
          u.legacy = [];
          passwordChanged = true;
          reissued = isSelf; // 改自己的密码后重签当前会话，避免自己被踢下线
        }
        if (body.role !== undefined) {
          if (body.role !== 'admin' && body.role !== 'user') throw new HttpError(400, '角色无效');
          if (isSelf && body.role !== 'admin') throw new HttpError(400, '不能把当前登录的管理员降为普通用户');
          if (u.role === 'admin' && body.role !== 'admin' && !hasOtherActiveAdmin(next.users, u.id)) {
            throw new HttpError(400, '至少需要保留一个可用的管理员');
          }
          u.role = body.role;
        }
        if (body.sites !== undefined) {
          if (!Array.isArray(body.sites)) throw new HttpError(400, '可访问系统格式不正确');
          u.sites = normalizeSitesInput(body.sites);
        } else if (body.role === 'user') {
          /* 管理员降级为普通用户且未指定 sites 时，清掉 ['*']，避免继承全部系统权限 */
          u.sites = normalizeSitesInput(u.sites);
        }
        if (body.disabled !== undefined) {
          if (typeof body.disabled !== 'boolean') throw new HttpError(400, '禁用状态格式不正确');
          if (isSelf && body.disabled) throw new HttpError(400, '不能禁用当前登录的账号');
          if (u.role === 'admin' && body.disabled && !hasOtherActiveAdmin(next.users, u.id)) {
            throw new HttpError(400, '至少需要保留一个可用的管理员');
          }
          u.disabled = body.disabled;
        }
        if (u.role === 'admin') {
          u.sites = ['*'];
          u.siteRoles = {};
        } else {
          /* 只保留仍在授权列表里的「站内管理员」标记 */
          const keptRoles = {};
          for (const k of Object.keys(u.siteRoles || {})) {
            if (u.sites.includes(k)) keptRoles[k] = 'admin';
          }
          u.siteRoles = keptRoles;
        }
        /* 记住后台手动收回的系统：以后同步子站用户时不会把它自动加回来 */
        if (body.sites !== undefined || body.role !== undefined) {
          const revoked = new Set(u.revoked || []);
          if (u.role === 'admin') {
            revoked.clear();
          } else {
            for (const k of prevSites) {
              if (k !== '*' && !u.sites.includes(k)) revoked.add(k);
            }
            for (const k of u.sites) revoked.delete(k);
          }
          u.revoked = Array.from(revoked).filter(function (k) { return MANAGED_SITE_KEYS.includes(k); });
        }
        /* 写回各子站：改密则所有已授权系统统一改成新密码；否则同步角色/显示名/停用等资料变更，
           新增授权的系统会补建账号（无明文密码时用随机密码并提示重设统一密码） */
        let pushResults = null;
        if (passwordChanged) {
          pushResults = pushUserChange(u, { password: newPassword }).results;
        } else {
          const prevSet = new Set(prevSites.includes('*') ? SYNC_WRITABLE_KEYS : prevSites);
          const newSet = new Set(u.role === 'admin' ? SYNC_WRITABLE_KEYS : u.sites);
          const sitesAdded = Array.from(newSet).some(function (k) { return !prevSet.has(k); });
          const roleChanged = u.role !== prevRole;
          const displayNameChanged = u.displayName !== prevDisplayName;
          const disabledChanged = (u.disabled === true) !== prevDisabled;
          if (roleChanged || sitesAdded || displayNameChanged || disabledChanged) {
            pushResults = pushUserChange(u, {}).results;
          }
        }
        u.updatedAt = new Date().toISOString();
        persistUsers(next);
        if (reissued) res.setHeader('Set-Cookie', sessionCookie(req, signSession(u), Math.floor(SESSION_TTL_MS / 1000)));
        return sendJson(res, 200, {
          user: publicUser(u),
          users: usersStore.users.map(publicUser),
          systems: MANAGED_SITES,
          push: summarizePush(pushResults || []),
        });
      }
      if (method === 'DELETE') {
        if (!guard(req, res, { auth: true, header: true })) return;
        if (!target) return sendJson(res, 404, { error: '用户不存在' });
        if (target.id === req._user.id) return sendJson(res, 400, { error: '不能删除当前登录的账号' });
        if (target.role === 'admin' && !hasOtherActiveAdmin(usersStore.users, target.id)) {
          return sendJson(res, 400, { error: '至少需要保留一个可用的管理员' });
        }
        const next = JSON.parse(JSON.stringify(usersStore));
        next.users = next.users.filter(function (x) { return x.id !== target.id; });
        persistUsers(next);
        return sendJson(res, 200, { ok: true, users: usersStore.users.map(publicUser), systems: MANAGED_SITES });
      }
      return sendJson(res, 405, { error: '方法不支持' }, { Allow: 'PUT, DELETE' });
    }

    /* ----- 管理接口：站点列表 / 新增 ----- */
    if (p === '/api/admin/sites') {
      if (method === 'GET') {
        if (!guard(req, res, { auth: true, header: true })) return;
        return sendJson(res, 200, adminPayload());
      }
      if (method === 'POST') {
        if (!guard(req, res, { auth: true, header: true })) return;
        if (store.sites.length >= MAX_SITES) return sendJson(res, 400, { error: '站点数量已达上限（' + MAX_SITES + ' 个）' });
        const body = await readJsonBody(req);
        const groupKeys = store.settings.groups.map(function (g) { return g.key; });
        const fields = validateSite(body, null, groupKeys);
        const now = new Date().toISOString();
        const site = Object.assign({ id: crypto.randomUUID() }, fields, { createdAt: now, updatedAt: now });
        const next = commit(function (n) { n.sites.push(site); });
        return sendJson(res, 201, Object.assign({ site: site }, adminPayload(next)));
      }
      return sendJson(res, 405, { error: '方法不支持' }, { Allow: 'GET, POST' });
    }

    /* ----- 管理接口：导出 / 导入 / 设置 ----- */
    if (p === '/api/admin/export') {
      if (method !== 'GET') {
        return sendJson(res, 405, { error: '方法不支持' }, { Allow: 'GET' });
      }
      if (!guard(req, res, { auth: true, header: true })) return;
      const stamp = new Date().toISOString().slice(0, 10).replace(/-/g, '');
      const payload = JSON.stringify(
        { version: 2, exportedAt: new Date().toISOString(), settings: store.settings, sites: store.sites },
        null,
        2
      );
      res.writeHead(200, {
        'Content-Type': 'application/json; charset=utf-8',
        'Content-Disposition': 'attachment; filename="workbench-sites-' + stamp + '.json"',
        'Cache-Control': 'no-store',
        'Content-Length': Buffer.byteLength(payload),
      });
      return res.end(payload);
    }

    if (p === '/api/admin/import') {
      if (method !== 'POST') {
        return sendJson(res, 405, { error: '方法不支持' }, { Allow: 'POST' });
      }
      if (!guard(req, res, { auth: true, header: true })) return;
      const body = await readJsonBody(req, IMPORT_LIMIT);
      if (!Array.isArray(body.sites)) return sendJson(res, 400, { error: '备份文件格式不正确：缺少 sites 列表' });
      const normalized = normalizeStore(body);
      normalized.trash = [];
      persist(normalized);
      return sendJson(res, 200, Object.assign({ ok: true, imported: normalized.sites.length }, adminPayload()));
    }

    if (p === '/api/admin/settings') {
      if (method !== 'PUT') {
        return sendJson(res, 405, { error: '方法不支持' }, { Allow: 'PUT' });
      }
      if (!guard(req, res, { auth: true, header: true })) return;
      const body = await readJsonBody(req);
      const settings = validateSettings(body, store.settings);
      const next = commit(function (n) { n.settings = settings; });
      return sendJson(res, 200, Object.assign({ settings: settings }, adminPayload(next)));
    }

    /* ----- 管理接口：回收站 ----- */
    const trashMatch = /^\/api\/admin\/trash\/([A-Za-z0-9-]{1,64})(\/restore)?$/.exec(p);
    if (trashMatch) {
      const tid = trashMatch[1];
      const isRestore = Boolean(trashMatch[2]);
      if (isRestore) {
        if (method !== 'POST') return sendJson(res, 405, { error: '方法不支持' }, { Allow: 'POST' });
        if (!guard(req, res, { auth: true, header: true })) return;
        if (!store.trash.some(function (s) { return s.id === tid; })) return sendJson(res, 404, { error: '回收站里没有这个站点' });
        const groupKeys = store.settings.groups.map(function (g) { return g.key; });
        let restored = null;
        const next = commit(function (n) {
          const i = n.trash.findIndex(function (s) { return s.id === tid; });
          if (i < 0) return;
          restored = Object.assign({}, n.trash[i]);
          delete restored.deletedAt;
          if (!groupKeys.includes(restored.group)) restored.group = groupKeys[0];
          restored.updatedAt = new Date().toISOString();
          n.trash.splice(i, 1);
          n.sites.push(restored);
        });
        if (!restored) return sendJson(res, 404, { error: '回收站里没有这个站点' });
        return sendJson(res, 200, Object.assign({ site: restored }, adminPayload(next)));
      }
      if (method !== 'DELETE') return sendJson(res, 405, { error: '方法不支持' }, { Allow: 'DELETE' });
      if (!guard(req, res, { auth: true, header: true })) return;
      if (!store.trash.some(function (s) { return s.id === tid; })) return sendJson(res, 404, { error: '回收站里没有这个站点' });
      const next = commit(function (n) {
        n.trash = n.trash.filter(function (s) { return s.id !== tid; });
      });
      return sendJson(res, 200, Object.assign({ ok: true }, adminPayload(next)));
    }

    /* ----- 管理接口：单个站点 修改 / 删除 / 排序 ----- */
    const m = /^\/api\/admin\/sites\/([A-Za-z0-9-]{1,64})(\/move)?$/.exec(p);
    if (m) {
      const id = m[1];
      const isMove = Boolean(m[2]);

      if (isMove) {
        if (method !== 'POST') {
          return sendJson(res, 405, { error: '方法不支持' }, { Allow: 'POST' });
        }
        if (!guard(req, res, { auth: true, header: true })) return;
        const body = await readJsonBody(req);
        const direction = body.direction;
        if (direction !== 'up' && direction !== 'down') {
          return sendJson(res, 400, { error: 'direction 只能是 up 或 down' });
        }
        if (!store.sites.some(function (s) { return s.id === id; })) return sendJson(res, 404, { error: '站点不存在' });
        const next = commit(function (n) {
          const idx = n.sites.findIndex(function (s) { return s.id === id; });
          const step = direction === 'up' ? -1 : 1;
          const group = n.sites[idx].group;
          let j = idx + step;
          while (j >= 0 && j < n.sites.length && n.sites[j].group !== group) j += step;
          if (j >= 0 && j < n.sites.length) {
            const tmp = n.sites[idx];
            n.sites[idx] = n.sites[j];
            n.sites[j] = tmp;
          }
        });
        return sendJson(res, 200, Object.assign({ ok: true }, adminPayload(next)));
      }

      if (method === 'PUT') {
        if (!guard(req, res, { auth: true, header: true })) return;
        const cur = store.sites.find(function (s) { return s.id === id; });
        if (!cur) return sendJson(res, 404, { error: '站点不存在' });
        const body = await readJsonBody(req);
        const groupKeys = store.settings.groups.map(function (g) { return g.key; });
        const fields = validateSite(body, cur, groupKeys);
        const site = Object.assign({}, cur, fields, { updatedAt: new Date().toISOString() });
        const next = commit(function (n) {
          const i = n.sites.findIndex(function (s) { return s.id === id; });
          const groupChanged = n.sites[i].group !== site.group;
          n.sites.splice(i, 1);
          if (groupChanged) {
            let last = -1;
            n.sites.forEach(function (s, k) { if (s.group === site.group) last = k; });
            if (last >= 0) n.sites.splice(last + 1, 0, site);
            else n.sites.push(site);
          } else {
            n.sites.splice(i, 0, site);
          }
        });
        return sendJson(res, 200, Object.assign({ site: site }, adminPayload(next)));
      }

      if (method === 'DELETE') {
        if (!guard(req, res, { auth: true, header: true })) return;
        const cur = store.sites.find(function (s) { return s.id === id; });
        if (!cur) return sendJson(res, 404, { error: '站点不存在' });
        const trashed = Object.assign({}, cur, { deletedAt: new Date().toISOString() });
        const next = commit(function (n) {
          n.sites = n.sites.filter(function (s) { return s.id !== id; });
          n.trash.push(trashed);
        });
        return sendJson(res, 200, Object.assign({ ok: true }, adminPayload(next)));
      }

      return sendJson(res, 405, { error: '方法不支持' }, { Allow: 'PUT, DELETE' });
    }

    if (p.startsWith('/api/')) {
      return sendJson(res, 404, { error: '接口不存在' });
    }

    /* ----- 静态页面 ----- */
    if (method !== 'GET' && method !== 'HEAD') {
      return sendJson(res, 405, { error: '方法不支持' }, { Allow: 'GET, HEAD' });
    }
    const asset = STATIC_FILES[p];
    if (asset) return sendAsset(req, res, asset);
    if (p === '/favicon.ico') {
      res.writeHead(204);
      return res.end();
    }
    return sendText(res, 404, '404 Not Found');
  } catch (err) {
    if (err instanceof HttpError) {
      if (!res.headersSent) return sendJson(res, err.status, { error: err.message });
      res.end();
      return;
    }
    console.error('[workbench] 未处理的错误：', err);
    if (!res.headersSent) sendJson(res, 500, { error: '服务器内部错误' });
    else res.end();
  }
}

const server = http.createServer(handler);

server.on('error', function (err) {
  console.error('[workbench] 启动失败：' + err.message);
  process.exit(1);
});

server.listen(PORT, HOST, function () {
  console.log('[workbench] 已启动 http://' + HOST + ':' + PORT);
  console.log('[workbench] 管理后台 ' + (hasAdmin() ? '已启用（/admin，' + usersStore.users.length + ' 个用户）' : '未启用（未设置管理员密码）'));
  console.log('[workbench] 数据文件 ' + DATA_FILE);
  if (TRUST_PROXY) console.log('[workbench] 已开启 TRUST_PROXY：采信代理的 X-Forwarded-For / X-Forwarded-Proto');
});

function shutdown(signal) {
  console.log('[workbench] 收到 ' + signal + '，正在停止…');
  server.close(function () {
    process.exit(0);
  });
  setTimeout(function () {
    process.exit(0);
  }, 3000).unref();
}
process.on('SIGTERM', function () {
  shutdown('SIGTERM');
});
process.on('SIGINT', function () {
  shutdown('SIGINT');
});
