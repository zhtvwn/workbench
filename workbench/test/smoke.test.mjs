import test, { before, after } from 'node:test';
import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import net from 'node:net';
import crypto from 'node:crypto';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';

const require = createRequire(import.meta.url);
const bcrypt = require(path.join(path.dirname(fileURLToPath(import.meta.url)), '..', 'vendor', 'bcryptjs.js'));

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const SERVER = path.join(ROOT, 'server.js');
const PASSWORD = 'test-pass-123';
const H = { 'X-Requested-With': 'workbench' };

function freePort() {
  return new Promise((resolve, reject) => {
    const s = net.createServer();
    s.unref();
    s.on('error', reject);
    s.listen(0, '127.0.0.1', () => {
      const p = s.address().port;
      s.close(() => resolve(p));
    });
  });
}

async function waitHealth(base, ms = 8000) {
  const end = Date.now() + ms;
  while (Date.now() < end) {
    try {
      const r = await fetch(base + '/api/health');
      if (r.ok) return;
    } catch (e) { /* 还没起来 */ }
    await new Promise((r) => setTimeout(r, 100));
  }
  throw new Error('服务未能在限定时间内启动');
}

async function startServer(opts = {}) {
  const port = await freePort();
  const dataDir = opts.dataDir || fs.mkdtempSync(path.join(os.tmpdir(), 'wb-test-'));
  const child = spawn(process.execPath, [SERVER], {
    cwd: ROOT,
    env: {
      ...process.env,
      PORT: String(port),
      HOST: '127.0.0.1',
      DATA_DIR: dataDir,
      ADMIN_PASSWORD: opts.password || PASSWORD,
      ADMIN_PASSWORD_HASH: '',
      SESSION_SECRET: '',
      TRUST_PROXY: opts.trustProxy ? '1' : '0',
      /* 默认指向不存在的目录，避免测试误读写仓库里真实的 apps 下各站数据；需要子站数据的用例自己传 SYNC_SOURCES_DIR */
      SYNC_SOURCES_DIR: path.join(os.tmpdir(), 'wb-test-no-sources'),
      ...(opts.env || {}),
    },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  let logs = '';
  child.stdout.on('data', (d) => { logs += d; });
  child.stderr.on('data', (d) => { logs += d; });
  const base = 'http://127.0.0.1:' + port;
  try {
    await waitHealth(base);
  } catch (err) {
    child.kill();
    throw new Error(err.message + '\n' + logs);
  }
  return { child, base, dataDir, logs: () => logs };
}

async function stopServer(s) {
  if (!s || !s.child || s.child.exitCode !== null) return;
  s.child.kill();
  await new Promise((resolve) => {
    s.child.once('exit', resolve);
    setTimeout(resolve, 1500);
  });
}

async function req(base, p, opts = {}) {
  const headers = { ...(opts.cookie ? { Cookie: opts.cookie } : {}), ...(opts.headers || {}) };
  if (opts.body !== undefined) headers['Content-Type'] = 'application/json';
  const res = await fetch(base + p, {
    method: opts.method || 'GET',
    headers,
    body: opts.body !== undefined ? JSON.stringify(opts.body) : undefined,
    redirect: 'manual',
  });
  const text = await res.text();
  let data = null;
  try { data = JSON.parse(text); } catch (e) { data = null; }
  return { res, data, text };
}

function pickCookie(res) {
  const cookies = typeof res.headers.getSetCookie === 'function'
    ? res.headers.getSetCookie()
    : [res.headers.get('set-cookie') || ''];
  return (cookies[0] || '').split(';')[0];
}

async function login(base, password = PASSWORD, extraHeaders = {}, username = 'admin') {
  const r = await req(base, '/api/admin/login', {
    method: 'POST',
    headers: { ...H, ...extraHeaders },
    body: { username, password },
  });
  return { ...r, cookie: pickCookie(r.res) };
}

let srv = null;
let cookie = '';

const auth = () => ({ cookie, headers: H });

async function adminSites(base) {
  const r = await req(base, '/api/admin/sites', auth());
  assert.equal(r.res.status, 200);
  return r.data;
}

async function createSite(base, site, ck = cookie) {
  return req(base, '/api/admin/sites', {
    method: 'POST',
    cookie: ck,
    headers: H,
    body: site,
  });
}

before(async () => {
  srv = await startServer();
  const l = await login(srv.base);
  assert.equal(l.res.status, 200, l.text);
  cookie = l.cookie;
});

after(async () => {
  await stopServer(srv);
  if (srv && srv.dataDir.startsWith(os.tmpdir())) fs.rmSync(srv.dataDir, { recursive: true, force: true });
});

test('hash 命令输出带单引号的 scrypt 哈希', () => {
  const r = spawnSync(process.execPath, [SERVER, 'hash', 'demo-pass-888'], { encoding: 'utf8' });
  assert.equal(r.status, 0);
  assert.match(r.stdout.trim(), /^ADMIN_PASSWORD_HASH='scrypt\$16384\$8\$1\$[^']+'$/);
});

test('页面与 PWA 静态资源可访问', async () => {
  const index = await req(srv.base, '/');
  assert.equal(index.res.status, 200);
  assert.match(index.text, /manifest\.webmanifest/);
  assert.match(index.text, /apple-touch-icon\.png/);
  assert.ok(index.res.headers.get('content-security-policy'));

  const admin = await req(srv.base, '/admin');
  assert.equal(admin.res.status, 200);
  assert.match(admin.text, /admin\.css/);

  const redirect = await req(srv.base, '/admin/');
  assert.equal(redirect.res.status, 308);
  assert.equal(redirect.res.headers.get('location'), '/admin');

  const fav = await req(srv.base, '/favicon.svg');
  assert.equal(fav.res.status, 200);
  assert.match(fav.res.headers.get('content-type'), /image\/svg\+xml/);

  const manifest = await req(srv.base, '/manifest.webmanifest');
  assert.equal(manifest.res.status, 200);
  assert.match(manifest.res.headers.get('content-type'), /manifest\+json/);
  assert.equal(manifest.data.short_name, '工作台');

  for (const p of ['/apple-touch-icon.png', '/icon-192.png', '/icon-512.png']) {
    const r = await req(srv.base, p);
    assert.equal(r.res.status, 200, p);
    assert.match(r.res.headers.get('content-type'), /image\/png/);
  }

  const ico = await req(srv.base, '/favicon.ico');
  assert.equal(ico.res.status, 204);
});

test('站点接口需要登录，登录后返回设置、分区、可见站点与系统列表', async () => {
  const anon = await req(srv.base, '/api/sites');
  assert.equal(anon.res.status, 401);

  const r = await req(srv.base, '/api/sites', { cookie });
  assert.equal(r.res.status, 200);
  assert.equal(r.data.settings.title, '工作台');
  assert.deepEqual(r.data.groups.map((g) => g.key), ['study', 'work']);
  assert.ok(r.data.groups.every((g) => g.locked === false));
  assert.equal(r.data.sites.length, 7);
  for (const s of r.data.sites) {
    assert.deepEqual(Object.keys(s).sort(), ['desc', 'group', 'icon', 'id', 'key', 'name', 'url']);
    assert.ok(s.key, '示例站点都应关联统一系统');
  }
  assert.equal(r.data.user.username, 'admin');
  assert.equal(r.data.user.role, 'admin');
  assert.deepEqual(r.data.systems.map((s) => s.key).sort(), ['danci', 'gongshi', 'quote-system', 'ssh', 'txl', 'vocab', 'zuoye']);
});

test('管理接口需要登录与 CSRF 请求头', async () => {
  const noCookie = await req(srv.base, '/api/admin/sites', { headers: H });
  assert.equal(noCookie.res.status, 401);

  const noHeader = await req(srv.base, '/api/admin/sites', { cookie });
  assert.equal(noHeader.res.status, 403);

  const ok = await req(srv.base, '/api/admin/sites', auth());
  assert.equal(ok.res.status, 200);
  assert.ok(Array.isArray(ok.data.sites));
  assert.ok(Array.isArray(ok.data.trash));
  assert.equal(ok.data.systems.length, 7);
  assert.equal(ok.data.settings.title, '工作台');

  const sess = await req(srv.base, '/api/admin/session');
  assert.equal(sess.data.configured, true);
  assert.equal(sess.data.authenticated, false);
  assert.equal(sess.data.user, null);
  assert.equal(sess.data.systems.length, 7);
  const sess2 = await req(srv.base, '/api/admin/session', { cookie });
  assert.equal(sess2.data.configured, true);
  assert.equal(sess2.data.authenticated, true);
  assert.equal(sess2.data.user.username, 'admin');
  assert.equal(sess2.data.user.role, 'admin');

  const wrong = await login(srv.base, 'not-the-password');
  assert.equal(wrong.res.status, 401);
  assert.equal(wrong.cookie, '');
});

test('网关校验接口：未登录 401，已登录 200 且带身份头；管理员可访问任意系统', async () => {
  const anon = await req(srv.base, '/api/auth/verify');
  assert.equal(anon.res.status, 401);
  assert.deepEqual(anon.data, { authenticated: false });
  assert.equal(anon.res.headers.get('x-auth-user'), null);
  assert.equal(anon.res.headers.get('cache-control'), 'no-store');

  const ok = await req(srv.base, '/api/auth/verify', { cookie });
  assert.equal(ok.res.status, 200);
  assert.deepEqual(ok.data, { authenticated: true, user: 'admin', role: 'admin' });
  assert.equal(ok.res.headers.get('x-auth-user'), 'admin');
  assert.equal(ok.res.headers.get('x-auth-role'), 'admin');

  const withSite = await req(srv.base, '/api/auth/verify', { cookie, headers: { 'x-auth-site': 'quote-system' } });
  assert.equal(withSite.res.status, 200);

  const post = await req(srv.base, '/api/auth/verify', { method: 'POST', cookie, headers: H });
  assert.equal(post.res.status, 405);
});

test('用户管理：新增、权限勾选、改密、禁用与管理员保护', async () => {
  const list0 = await req(srv.base, '/api/admin/users', auth());
  assert.equal(list0.res.status, 200);
  assert.equal(list0.data.users.length, 1);
  assert.equal(list0.data.users[0].username, 'admin');
  assert.equal(list0.data.users[0].role, 'admin');
  assert.deepEqual(list0.data.users[0].sites, ['*']);
  assert.equal(list0.data.systems.length, 7);
  assert.equal(JSON.stringify(list0.data).includes('passwordHash'), false, '不应泄露密码哈希');
  const me = list0.data.users[0].id;

  const mk = (body) => req(srv.base, '/api/admin/users', { method: 'POST', ...auth(), body });

  const teacher = await mk({ username: 'teacher', displayName: '王老师', password: 'pass-1234', role: 'user', sites: ['quote-system', 'txl', 'bogus'] });
  assert.equal(teacher.res.status, 201, teacher.text);
  assert.equal(teacher.data.user.username, 'teacher');
  assert.equal(teacher.data.user.displayName, '王老师');
  assert.equal(teacher.data.user.role, 'user');
  assert.deepEqual(teacher.data.user.sites, ['quote-system', 'txl'], '未知系统会被忽略');
  assert.equal(teacher.data.users.length, 2);
  const teacherId = teacher.data.user.id;

  const admin2 = await mk({ username: 'admin2', password: 'pass-admin2', role: 'admin', sites: ['danci'] });
  assert.equal(admin2.res.status, 201);
  assert.deepEqual(admin2.data.user.sites, ['*'], '管理员自动拥有全部系统');
  const admin2Id = admin2.data.user.id;

  const dup = await mk({ username: 'Teacher', password: 'pass-1234', role: 'user', sites: [] });
  assert.equal(dup.res.status, 409);

  for (const body of [
    { username: 'a', password: 'pass-1234', role: 'user', sites: [] },
    { username: '-bad', password: 'pass-1234', role: 'user', sites: [] },
    { username: 'has space', password: 'pass-1234', role: 'user', sites: [] },
    { username: 'x'.repeat(25), password: 'pass-1234', role: 'user', sites: [] },
    { username: 'shortpw', password: '123', role: 'user', sites: [] },
    { username: 'nopw', role: 'user', sites: [] },
  ]) {
    const r = await mk(body);
    assert.equal(r.res.status, 400, JSON.stringify(body));
  }

  // 普通用户登录：按授权过滤站点，访问管理接口被拒
  const tl = await login(srv.base, 'pass-1234', {}, 'teacher');
  assert.equal(tl.res.status, 200, tl.text);
  assert.equal(tl.data.user.role, 'user');
  const tc = tl.cookie;

  const ts = await req(srv.base, '/api/sites', { cookie: tc });
  assert.equal(ts.res.status, 200);
  assert.deepEqual(ts.data.groups.map((g) => g.key), ['study', 'work']);
  assert.deepEqual(ts.data.sites.map((s) => s.key).sort(), ['quote-system', 'txl']);
  assert.equal(ts.data.user.username, 'teacher');

  assert.equal((await req(srv.base, '/api/admin/sites', { cookie: tc, headers: H })).res.status, 403);
  assert.equal((await req(srv.base, '/api/admin/users', { cookie: tc, headers: H })).res.status, 403);

  // 网关校验：授权系统放行，未授权系统 403 且不带身份头
  const vOk = await req(srv.base, '/api/auth/verify', { cookie: tc, headers: { 'x-auth-site': 'txl' } });
  assert.equal(vOk.res.status, 200);
  assert.equal(vOk.res.headers.get('x-auth-user'), 'teacher');
  assert.equal(vOk.res.headers.get('x-auth-role'), 'user');
  const vNo = await req(srv.base, '/api/auth/verify', { cookie: tc, headers: { 'x-auth-site': 'danci' } });
  assert.equal(vNo.res.status, 403);
  assert.deepEqual(vNo.data, { authenticated: true, forbidden: true });
  assert.equal(vNo.res.headers.get('x-auth-user'), null);

  // 改密后旧会话立即失效
  const pw = await req(srv.base, '/api/admin/users/' + teacherId, { method: 'PUT', ...auth(), body: { password: 'newpass-99' } });
  assert.equal(pw.res.status, 200, pw.text);
  assert.equal((await req(srv.base, '/api/sites', { cookie: tc })).res.status, 401, '改密后旧会话应失效');
  assert.equal((await login(srv.base, 'pass-1234', {}, 'teacher')).res.status, 401);
  const tl2 = await login(srv.base, 'newpass-99', {}, 'teacher');
  assert.equal(tl2.res.status, 200);
  const tc2 = tl2.cookie;

  // 调整权限：只保留 txl
  const perm = await req(srv.base, '/api/admin/users/' + teacherId, { method: 'PUT', ...auth(), body: { sites: ['txl'] } });
  assert.equal(perm.res.status, 200);
  assert.deepEqual(perm.data.user.sites, ['txl']);
  const ts2 = await req(srv.base, '/api/sites', { cookie: tc2 });
  assert.deepEqual(ts2.data.sites.map((s) => s.key), ['txl']);
  assert.equal((await req(srv.base, '/api/auth/verify', { cookie: tc2, headers: { 'x-auth-site': 'quote-system' } })).res.status, 403);

  // 禁用后：已登录会话立即失效，也无法再次登录
  const dis = await req(srv.base, '/api/admin/users/' + teacherId, { method: 'PUT', ...auth(), body: { disabled: true } });
  assert.equal(dis.res.status, 200);
  assert.equal(dis.data.user.disabled, true);
  assert.equal((await req(srv.base, '/api/sites', { cookie: tc2 })).res.status, 401);
  assert.equal((await login(srv.base, 'newpass-99', {}, 'teacher')).res.status, 401);

  // 重新启用，恢复两个系统的授权，供后续用例使用
  const en = await req(srv.base, '/api/admin/users/' + teacherId, { method: 'PUT', ...auth(), body: { disabled: false, sites: ['quote-system', 'txl'] } });
  assert.equal(en.res.status, 200);
  assert.equal(en.data.user.disabled, false);
  assert.deepEqual(en.data.user.sites, ['quote-system', 'txl']);

  // 管理员保护：不能降级 / 禁用 / 删除自己
  assert.equal((await req(srv.base, '/api/admin/users/' + me, { method: 'PUT', ...auth(), body: { role: 'user' } })).res.status, 400);
  assert.equal((await req(srv.base, '/api/admin/users/' + me, { method: 'PUT', ...auth(), body: { disabled: true } })).res.status, 400);
  assert.equal((await req(srv.base, '/api/admin/users/' + me, { method: 'DELETE', ...auth() })).res.status, 400);

  // 管理员修改自己的密码（同值）后服务端会重签 Cookie，当前会话应继续有效
  const selfPw = await req(srv.base, '/api/admin/users/' + me, { method: 'PUT', ...auth(), body: { password: PASSWORD } });
  assert.equal(selfPw.res.status, 200, selfPw.text);
  const reissued = pickCookie(selfPw.res);
  assert.ok(reissued.startsWith('wb_admin='), '修改自己密码时应重签会话 Cookie');
  cookie = reissued;
  assert.equal((await req(srv.base, '/api/admin/sites', auth())).res.status, 200);

  // 删除另一个管理员
  const delAdmin2 = await req(srv.base, '/api/admin/users/' + admin2Id, { method: 'DELETE', ...auth() });
  assert.equal(delAdmin2.res.status, 200);
  assert.equal(delAdmin2.data.users.some((u) => u.username === 'admin2'), false);

  // 把其他管理员降级为普通用户：降级成功，且其旧会话立即失去管理权限
  const admin3 = await mk({ username: 'admin3', password: 'pass-admin3', role: 'admin' });
  assert.equal(admin3.res.status, 201);
  const a3 = await login(srv.base, 'pass-admin3', {}, 'admin3');
  assert.equal(a3.res.status, 200);
  const demote = await req(srv.base, '/api/admin/users/' + admin3.data.user.id, { method: 'PUT', ...auth(), body: { role: 'user' } });
  assert.equal(demote.res.status, 200, demote.text);
  assert.equal(demote.data.user.role, 'user');
  assert.deepEqual(demote.data.user.sites, []);
  assert.equal((await req(srv.base, '/api/admin/users', { cookie: a3.cookie, headers: H })).res.status, 403, '降级后旧会话应立即失去管理权限');
  assert.equal((await req(srv.base, '/api/admin/users/' + admin3.data.user.id, { method: 'DELETE', ...auth() })).res.status, 200);
});

test('新增站点：地址自动补全、关联系统与字段校验', async () => {
  const quote = await createSite(srv.base, {
    name: '报价系统', url: '192.168.1.20:8080', group: 'work', desc: '报价单、模板与客户管理', icon: 'code',
  });
  assert.equal(quote.res.status, 201, quote.text);
  assert.equal(quote.data.site.url, 'http://192.168.1.20:8080/');
  assert.equal(quote.data.site.visible, true);
  assert.equal(quote.data.site.icon, 'code');
  assert.equal(quote.data.site.key, null);
  assert.equal(quote.data.sites.length, 8);

  const exam = await createSite(srv.base, {
    name: '组卷系统', url: 'exam.example.org/app', group: 'study', icon: 'doc',
  });
  assert.equal(exam.res.status, 201);
  assert.equal(exam.data.site.url, 'https://exam.example.org/app');

  // 关联统一系统：合法 key 保留且地址可留空，未知 key 归为 null
  const linked = await createSite(srv.base, { name: '单词背诵（关联）', url: '', group: 'study', key: 'danci' });
  assert.equal(linked.res.status, 201, linked.text);
  assert.equal(linked.data.site.key, 'danci');
  assert.equal(linked.data.site.url, '');
  const unlinked = await createSite(srv.base, { name: '未知系统', url: 'https://u.example.org', group: 'study', key: 'not-a-system' });
  assert.equal(unlinked.res.status, 201);
  assert.equal(unlinked.data.site.key, null);
  for (const s of [linked.data.site, unlinked.data.site]) {
    assert.equal((await req(srv.base, '/api/admin/sites/' + s.id, { method: 'DELETE', ...auth() })).res.status, 200);
    assert.equal((await req(srv.base, '/api/admin/trash/' + s.id, { method: 'DELETE', ...auth() })).res.status, 200);
  }

  const cases = [
    [{ name: '', url: 'https://a.com', group: 'study' }, 400],
    [{ name: 'X', url: 'javascript:alert(1)', group: 'study' }, 400],
    [{ name: 'X', url: 'ftp://x.com', group: 'study' }, 400],
    [{ name: 'X', url: 'https://a.com', group: 'nope' }, 400],
    [{ name: 'X', url: 'http://u:p@a.com', group: 'study' }, 400],
    [{ name: 'X', url: 'https://a.com', group: 'study', visible: 'yes' }, 400],
    [{ name: 'X', url: 'https://a.com', group: 'study', icon: 'not-an-icon' }, 201],
  ];
  for (const [body, status] of cases) {
    const r = await createSite(srv.base, body);
    assert.equal(r.res.status, status, JSON.stringify(body));
    if (status === 201) {
      assert.equal(r.data.site.icon, 'link', '未知图标回退为通用图标');
      // 清理这条探测数据
      const del = await req(srv.base, '/api/admin/sites/' + r.data.site.id, { method: 'DELETE', ...auth() });
      assert.equal(del.res.status, 200);
      const purge = await req(srv.base, '/api/admin/trash/' + r.data.site.id, { method: 'DELETE', ...auth() });
      assert.equal(purge.res.status, 200);
    }
  }

  const tooLongName = await createSite(srv.base, { name: 'a'.repeat(41), url: 'https://a.com', group: 'study' });
  assert.equal(tooLongName.res.status, 400);

  const huge = await createSite(srv.base, { name: 'a'.repeat(40000), url: 'https://a.com', group: 'study' });
  assert.equal(huge.res.status, 413);
});

test('隐藏站点不出现在站点列表，后台仍保留', async () => {
  const list = await adminSites(srv.base);
  const quote = list.sites.find((s) => s.name === '报价系统');
  assert.ok(quote);

  const hide = await req(srv.base, '/api/admin/sites/' + quote.id, { method: 'PUT', ...auth(), body: { visible: false } });
  assert.equal(hide.res.status, 200);
  assert.equal(hide.data.site.visible, false);
  assert.equal(hide.data.site.name, '报价系统');
  assert.equal(hide.data.site.url, 'http://192.168.1.20:8080/');

  const pub = await req(srv.base, '/api/sites', { cookie });
  assert.ok(!pub.data.sites.some((s) => s.id === quote.id));

  const show = await req(srv.base, '/api/admin/sites/' + quote.id, { method: 'PUT', ...auth(), body: { visible: true } });
  assert.equal(show.res.status, 200);
  assert.equal(show.data.site.visible, true);
  const pub2 = await req(srv.base, '/api/sites', { cookie });
  assert.ok(pub2.data.sites.some((s) => s.id === quote.id));
});

test('分区内排序：行内上移/下移，且不越过分区', async () => {
  const a = await createSite(srv.base, { name: '排序 A', url: 'https://a.example.org', group: 'study' });
  const b = await createSite(srv.base, { name: '排序 B', url: 'https://b.example.org', group: 'study' });
  assert.equal(a.res.status, 201);
  assert.equal(b.res.status, 201);
  const idA = a.data.site.id, idB = b.data.site.id;

  const studyOrder = async () => (await adminSites(srv.base)).sites.filter((s) => s.group === 'study').map((s) => s.id);
  let order = await studyOrder();
  assert.equal(order[order.length - 2], idA);
  assert.equal(order[order.length - 1], idB);

  const up = await req(srv.base, '/api/admin/sites/' + idB + '/move', { method: 'POST', ...auth(), body: { direction: 'up' } });
  assert.equal(up.res.status, 200);
  order = up.data.sites.filter((s) => s.group === 'study').map((s) => s.id);
  assert.deepEqual(order.slice(-2), [idB, idA]);

  const down = await req(srv.base, '/api/admin/sites/' + idB + '/move', { method: 'POST', ...auth(), body: { direction: 'down' } });
  order = down.data.sites.filter((s) => s.group === 'study').map((s) => s.id);
  assert.deepEqual(order.slice(-2), [idA, idB]);

  const badDir = await req(srv.base, '/api/admin/sites/' + idB + '/move', { method: 'POST', ...auth(), body: { direction: 'left' } });
  assert.equal(badDir.res.status, 400);

  const missing = await req(srv.base, '/api/admin/sites/not-found-id/move', { method: 'POST', ...auth(), body: { direction: 'up' } });
  assert.equal(missing.res.status, 404);
});

test('修改分区后自动排到目标分区末尾', async () => {
  const list = await adminSites(srv.base);
  const target = list.sites.find((s) => s.name === '排序 A');
  assert.ok(target);

  const moved = await req(srv.base, '/api/admin/sites/' + target.id, { method: 'PUT', ...auth(), body: { group: 'work' } });
  assert.equal(moved.res.status, 200);
  assert.equal(moved.data.site.group, 'work');
  const workSites = moved.data.sites.filter((s) => s.group === 'work');
  assert.equal(workSites[workSites.length - 1].id, target.id);

  const back = await req(srv.base, '/api/admin/sites/' + target.id, { method: 'PUT', ...auth(), body: { group: 'study' } });
  assert.equal(back.res.status, 200);
  const studySites = back.data.sites.filter((s) => s.group === 'study');
  assert.equal(studySites[studySites.length - 1].id, target.id);
});

test('删除进入回收站，可恢复，也可彻底删除', async () => {
  const created = await createSite(srv.base, { name: '待删除站点', url: 'https://del.example.org', group: 'study', icon: 'clock' });
  const id = created.data.site.id;

  const del = await req(srv.base, '/api/admin/sites/' + id, { method: 'DELETE', ...auth() });
  assert.equal(del.res.status, 200);
  assert.ok(!del.data.sites.some((s) => s.id === id));
  const trashed = del.data.trash.find((s) => s.id === id);
  assert.ok(trashed);
  assert.ok(!Number.isNaN(Date.parse(trashed.deletedAt)));
  assert.equal(trashed.icon, 'clock');

  const pub = await req(srv.base, '/api/sites', { cookie });
  assert.ok(!pub.data.sites.some((s) => s.id === id));

  const restore = await req(srv.base, '/api/admin/trash/' + id + '/restore', { method: 'POST', ...auth() });
  assert.equal(restore.res.status, 200);
  assert.ok(restore.data.sites.some((s) => s.id === id));
  assert.ok(!restore.data.trash.some((s) => s.id === id));

  const del2 = await req(srv.base, '/api/admin/sites/' + id, { method: 'DELETE', ...auth() });
  assert.equal(del2.res.status, 200);
  const purge = await req(srv.base, '/api/admin/trash/' + id, { method: 'DELETE', ...auth() });
  assert.equal(purge.res.status, 200);
  assert.ok(!purge.data.trash.some((s) => s.id === id));

  const again = await req(srv.base, '/api/admin/trash/' + id + '/restore', { method: 'POST', ...auth() });
  assert.equal(again.res.status, 404);
});

test('导出与导入备份，导入前自动生成快照', async () => {
  const exp = await req(srv.base, '/api/admin/export', auth());
  assert.equal(exp.res.status, 200);
  assert.match(exp.res.headers.get('content-disposition'), /attachment; filename="workbench-sites-\d{8}\.json"/);
  assert.equal(exp.data.version, 2);
  assert.ok(exp.data.settings.groups.length >= 2);
  assert.ok(Array.isArray(exp.data.sites));

  const before = (await adminSites(srv.base)).sites.length;
  const doc = JSON.parse(exp.text);
  doc.sites.push({
    group: 'work', name: '导入站点', desc: '从备份恢复的站点', url: 'https://import.example.com', icon: 'chart', visible: true,
  });
  const imp = await req(srv.base, '/api/admin/import', { method: 'POST', ...auth(), body: doc });
  assert.equal(imp.res.status, 200, imp.text);
  assert.equal(imp.data.imported, before + 1);
  assert.ok(imp.data.sites.some((s) => s.name === '导入站点' && s.icon === 'chart'));

  const pub = await req(srv.base, '/api/sites', { cookie });
  assert.ok(pub.data.sites.some((s) => s.name === '导入站点'));

  const backups = fs.readdirSync(path.join(srv.dataDir, 'backups')).filter((f) => /^sites-.*\.json$/.test(f));
  assert.ok(backups.length >= 1, '导入前应留有历史快照');

  const bad = await req(srv.base, '/api/admin/import', { method: 'POST', ...auth(), body: { foo: 'bar' } });
  assert.equal(bad.res.status, 400);
  const bad2 = await req(srv.base, '/api/admin/import', { method: 'POST', ...auth(), body: { sites: 'nope' } });
  assert.equal(bad2.res.status, 400);
});

test('设置：标题、自定义分区、受限分区与校验', async () => {
  const baseGroups = [
    { key: 'study', title: '学习', hint: '课本与练习', locked: false },
    { key: 'work', title: '工作', hint: '内部工具', locked: false },
  ];
  const save1 = await req(srv.base, '/api/admin/settings', {
    method: 'PUT', ...auth(), body: { title: '我的工作台', subtitle: '学习与工作', groups: baseGroups },
  });
  assert.equal(save1.res.status, 200, save1.text);
  assert.equal(save1.data.settings.title, '我的工作台');
  assert.equal(save1.data.settings.groups[0].title, '学习');

  const pub1 = await req(srv.base, '/api/sites', { cookie });
  assert.equal(pub1.data.settings.title, '我的工作台');
  assert.equal(pub1.data.settings.subtitle, '学习与工作');
  assert.deepEqual(pub1.data.groups.map((g) => g.title), ['学习', '工作']);

  // 新增分区并放入一个站点
  const save2 = await req(srv.base, '/api/admin/settings', {
    method: 'PUT', ...auth(),
    body: { title: '我的工作台', subtitle: '学习与工作', groups: [...baseGroups, { title: '其他工具', hint: '临时分区', locked: false }] },
  });
  assert.equal(save2.res.status, 200, save2.text);
  const newGroup = save2.data.settings.groups[2];
  assert.match(newGroup.key, /^g-[0-9a-f]{6}$/);
  assert.equal(save2.data.settings.groups.length, 3);

  const inNew = await createSite(srv.base, { name: '日志系统', url: 'http://192.168.1.30:9000', group: newGroup.key, icon: 'code' });
  assert.equal(inNew.res.status, 201);

  // 有站点的分区不能直接删除
  const blocked = await req(srv.base, '/api/admin/settings', {
    method: 'PUT', ...auth(), body: { title: '我的工作台', subtitle: '', groups: baseGroups },
  });
  assert.equal(blocked.res.status, 400);
  assert.match(blocked.data.error, /还有站点/);

  // 移走站点后可以删除该分区
  const moved = await req(srv.base, '/api/admin/sites/' + inNew.data.site.id, { method: 'PUT', ...auth(), body: { group: 'work' } });
  assert.equal(moved.res.status, 200);
  const save3 = await req(srv.base, '/api/admin/settings', {
    method: 'PUT', ...auth(), body: { title: '我的工作台', subtitle: '', groups: baseGroups },
  });
  assert.equal(save3.res.status, 200);
  assert.equal(save3.data.settings.groups.length, 2);

  // 受限分区：管理员始终可见；普通用户看不到受限分区及其中的站点
  const lockBody = {
    title: '我的工作台', subtitle: '学习与工作',
    groups: [{ ...baseGroups[0] }, { ...baseGroups[1], locked: true }],
  };
  const locked = await req(srv.base, '/api/admin/settings', { method: 'PUT', ...auth(), body: lockBody });
  assert.equal(locked.res.status, 200, locked.text);

  const adminView = await req(srv.base, '/api/sites', { cookie });
  assert.deepEqual(adminView.data.groups.map((g) => g.key), ['study', 'work']);
  assert.ok(adminView.data.sites.some((s) => s.group === 'work'), '管理员应可见受限分区');

  const tl = await login(srv.base, 'newpass-99', {}, 'teacher');
  assert.equal(tl.res.status, 200, tl.text);
  const tv = await req(srv.base, '/api/sites', { cookie: tl.cookie });
  assert.equal(tv.res.status, 200);
  assert.deepEqual(tv.data.groups.map((g) => g.key), ['study'], '普通用户看不到受限分区');
  assert.ok(tv.data.sites.every((s) => s.group !== 'work'), '受限分区里的站点不应返回');
  assert.ok(!tv.data.sites.some((s) => s.key === 'txl' || s.key === 'quote-system'));

  // 解锁后恢复：普通用户只看到被授权的系统，未授权系统不返回
  const unlock = await req(srv.base, '/api/admin/settings', {
    method: 'PUT', ...auth(), body: { title: '我的工作台', subtitle: '学习与工作', groups: baseGroups },
  });
  assert.equal(unlock.res.status, 200);
  const tv2 = await req(srv.base, '/api/sites', { cookie: tl.cookie });
  assert.deepEqual(tv2.data.groups.map((g) => g.key), ['study', 'work']);
  assert.ok(tv2.data.sites.some((s) => s.key === 'txl'));
  assert.ok(tv2.data.sites.some((s) => s.key === 'quote-system'));
  assert.ok(!tv2.data.sites.some((s) => s.key === 'danci'), '未授权系统不返回');
  const denied = await req(srv.base, '/api/auth/verify', { cookie: tl.cookie, headers: { 'x-auth-site': 'danci' } });
  assert.equal(denied.res.status, 403);

  // 校验
  const bads = [
    { title: '', subtitle: '', groups: baseGroups },
    { title: '工作台', subtitle: '', groups: [] },
    { title: '工作台', subtitle: '', groups: [{ key: 'study', title: '', hint: '', locked: false }] },
    { title: '工作台', subtitle: '', groups: [baseGroups[0], { key: 'study', title: '重复', hint: '', locked: false }] },
    { title: '工作台', subtitle: '', groups: Array.from({ length: 9 }, (_, i) => ({ title: '分区' + i, hint: '', locked: false })) },
    { title: '工作台', subtitle: 'x'.repeat(41), groups: baseGroups },
  ];
  for (const body of bads) {
    const r = await req(srv.base, '/api/admin/settings', { method: 'PUT', ...auth(), body });
    assert.equal(r.res.status, 400, JSON.stringify(body).slice(0, 80));
  }
});

test('旧版 v1 数据可以无损升级读取，并自动创建初始管理员', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'wb-v1-'));
  fs.writeFileSync(path.join(dir, 'sites.json'), JSON.stringify({
    version: 1,
    sites: [
      { id: 'legacy-1', group: 'unknown-group', name: '旧站', desc: '旧数据', url: 'https://old.example.com', icon: 'book', visible: true },
    ],
  }), 'utf8');
  const legacy = await startServer({ dataDir: dir });
  try {
    const l = await login(legacy.base);
    assert.equal(l.res.status, 200);
    assert.ok(fs.existsSync(path.join(dir, 'users.json')), '首次启动应生成 users.json');

    const pub = await req(legacy.base, '/api/sites', { cookie: l.cookie });
    assert.equal(pub.res.status, 200);
    assert.equal(pub.data.settings.title, '工作台');
    assert.deepEqual(pub.data.groups.map((g) => g.key), ['study', 'work']);
    assert.equal(pub.data.sites.length, 1);
    assert.equal(pub.data.sites[0].group, 'study', '未知分区回退到第一个分区');
    assert.equal(pub.data.sites[0].id, 'legacy-1');
    assert.equal(pub.data.sites[0].key, null);

    const adm = await req(legacy.base, '/api/admin/sites', { cookie: l.cookie, headers: H });
    assert.deepEqual(adm.data.trash, []);
  } finally {
    await stopServer(legacy);
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('历史站点缺 key 时启动后按名称/端口自动关联统一系统，外站保持原样', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'wb-mig-'));
  fs.writeFileSync(path.join(dir, 'sites.json'), JSON.stringify({
    version: 2,
    settings: { title: '工作台', subtitle: '', groups: [{ key: 'work', title: '工作事务', hint: '', locked: false }] },
    sites: [
      { id: 's1', group: 'work', name: '报价单管理系统', desc: '', url: 'http://192.168.1.10:9100/', icon: 'doc', visible: true },
      { id: 's2', group: 'work', name: '自定义名字', desc: '', url: 'http://192.168.1.10:18094/', icon: 'link', visible: true },
      { id: 's3', group: 'work', name: '我的外部博客', desc: '', url: 'https://blog.example.com/', icon: 'link', visible: true },
    ],
  }), 'utf8');
  const srv = await startServer({ dataDir: dir });
  try {
    const l = await login(srv.base);
    assert.equal(l.res.status, 200);
    const pub = await req(srv.base, '/api/sites', { cookie: l.cookie });
    assert.equal(pub.res.status, 200);
    const byId = {};
    pub.data.sites.forEach((s) => { byId[s.id] = s; });
    assert.equal(byId.s1.key, 'quote-system');
    assert.equal(byId.s1.url, '');
    assert.equal(byId.s2.key, 'txl');
    assert.equal(byId.s2.url, '');
    assert.equal(byId.s3.key, null);
    assert.equal(byId.s3.url, 'https://blog.example.com/');
    const saved = JSON.parse(fs.readFileSync(path.join(dir, 'sites.json'), 'utf8'));
    assert.equal(saved.sites.find((s) => s.id === 's1').key, 'quote-system');
  } finally {
    await stopServer(srv);
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

/* ---------- 旧系统密码哈希生成器（与各子站原算法一致，用于迁移登录测试） ---------- */
function makeWerkzeugScrypt(password, salt = 'TestSalt12345678', N = 1024, r = 8, p = 1) {
  const hex = crypto.scryptSync(password, Buffer.from(salt, 'utf8'), 64, { N, r, p, maxmem: 132 * N * r * p + 1024 * 1024 }).toString('hex');
  return `scrypt:${N}:${r}:${p}$${salt}$${hex}`;
}
function makePbkdf2(password, salt, iterations = 1000) {
  return crypto.pbkdf2Sync(password, salt, iterations, 32, 'sha256').toString('hex');
}
function makeScrypt32(password, salt) {
  return crypto.scryptSync(password, salt, 32).toString('hex');
}
function hashWithCli(pwd) {
  const r = spawnSync(process.execPath, [SERVER, 'hash', pwd], { encoding: 'utf8' });
  const m = /ADMIN_PASSWORD_HASH='([^']+)'/.exec(r.stdout);
  if (!m) throw new Error('hash 命令输出异常：' + r.stdout + r.stderr);
  return m[1];
}

test('迁移用户：沿用原系统密码登录，站内管理员只对原系统发 admin 角色，重置密码后旧密码失效', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'wb-legacy-'));
  const now = new Date().toISOString();
  const mk = (username, extra) => ({
    id: crypto.randomUUID(), username, displayName: username, role: 'user', passwordHash: '',
    sites: [], siteRoles: {}, legacy: [], disabled: false, createdAt: now, updatedAt: now, lastLoginAt: null, ...extra,
  });
  fs.writeFileSync(path.join(dir, 'users.json'), JSON.stringify({
    version: 1,
    users: [
      { id: crypto.randomUUID(), username: 'admin', displayName: '管理员', role: 'admin', passwordHash: hashWithCli(PASSWORD), sites: ['*'], siteRoles: {}, legacy: [], disabled: false, createdAt: now, updatedAt: now, lastLoginAt: null },
      mk('li123', { sites: ['quote-system'], legacy: [{ system: 'quote-system', algo: 'bcrypt', hash: bcrypt.hashSync('quote-pass-123', 4) }] }),
      mk('siteadmin', { sites: ['quote-system'], siteRoles: { 'quote-system': 'admin' }, legacy: [{ system: 'quote-system', algo: 'bcrypt', hash: bcrypt.hashSync('quote-admin-9', 4) }] }),
      mk('wzuser', { sites: ['zuoye'], legacy: [{ system: 'zuoye', algo: 'werkzeug-scrypt', hash: makeWerkzeugScrypt('zuoye-pass-1') }] }),
      mk('txluser', { sites: ['txl'], legacy: [{ system: 'txl', algo: 'pbkdf2-sha256', hash: makePbkdf2('txl-pass-1', 'saltsaltsaltsalt'), salt: 'saltsaltsaltsalt', iterations: 1000 }] }),
      mk('wcf', { sites: ['vocab'], legacy: [{ system: 'vocab', algo: 'scrypt-32', hash: makeScrypt32('vocab-pass-1', '0011223344556677'), salt: '0011223344556677' }] }),
    ],
  }), 'utf8');
  const s = await startServer({ dataDir: dir });
  try {
    for (const [un, pw] of [['li123', 'quote-pass-123'], ['wzuser', 'zuoye-pass-1'], ['txluser', 'txl-pass-1'], ['wcf', 'vocab-pass-1']]) {
      const r = await login(s.base, pw, {}, un);
      assert.equal(r.res.status, 200, un + ' 应能用原系统密码登录：' + r.text);
      assert.ok(r.cookie.startsWith('wb_admin='));
    }
    const bad = await login(s.base, 'wrong-password', {}, 'li123');
    assert.equal(bad.res.status, 401);

    /* 站内管理员：仅访问 quote-system 时才是 admin，其它系统无权访问 */
    const sa = await login(s.base, 'quote-admin-9', {}, 'siteadmin');
    assert.equal(sa.res.status, 200, sa.text);
    const v1 = await req(s.base, '/api/auth/verify', { cookie: sa.cookie, headers: { 'X-Auth-Site': 'quote-system' } });
    assert.equal(v1.res.status, 200);
    assert.equal(v1.res.headers.get('x-auth-role'), 'admin');
    assert.equal(v1.res.headers.get('x-auth-user'), 'siteadmin');
    const v2 = await req(s.base, '/api/auth/verify', { cookie: sa.cookie, headers: { 'X-Auth-Site': 'txl' } });
    assert.equal(v2.res.status, 403);

    /* 管理员在后台重置密码后：原系统密码立即失效，新密码可登录 */
    const adm = await login(s.base, PASSWORD);
    const list = await req(s.base, '/api/admin/users', { cookie: adm.cookie, headers: H });
    const wz = list.data.users.find((u) => u.username === 'wzuser');
    assert.deepEqual(wz.sources, ['zuoye']);
    const put = await req(s.base, '/api/admin/users/' + wz.id, { method: 'PUT', cookie: adm.cookie, headers: H, body: { password: 'new-pass-654321' } });
    assert.equal(put.res.status, 200, put.text);
    assert.deepEqual(put.data.user.sources, []);
    const oldTry = await login(s.base, 'zuoye-pass-1', {}, 'wzuser');
    assert.equal(oldTry.res.status, 401);
    const newTry = await login(s.base, 'new-pass-654321', {}, 'wzuser');
    assert.equal(newTry.res.status, 200, newTry.text);
  } finally {
    await stopServer(s);
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('import-users 命令：合并旧系统用户，可重复执行，不动已有管理员密码', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'wb-imp-'));
  const legacyFile = path.join(dir, 'legacy.json');
  fs.writeFileSync(legacyFile, JSON.stringify([
    { username: 'admin', sites: ['quote-system', 'txl'], siteRoles: { 'quote-system': 'admin', txl: 'admin' }, legacy: [{ system: 'quote-system', algo: 'bcrypt', hash: bcrypt.hashSync('old-quote-admin-pass', 4) }] },
    { username: '111', sites: ['quote-system'], siteRoles: { 'quote-system': 'admin' }, legacy: [{ system: 'quote-system', algo: 'bcrypt', hash: bcrypt.hashSync('p111', 4) }] },
    { username: 'wcf', sites: ['vocab'], siteRoles: {}, legacy: [{ system: 'vocab', algo: 'scrypt-32', hash: makeScrypt32('wcf-pass', 'aabbccddeeff0011'), salt: 'aabbccddeeff0011' }] },
  ]), 'utf8');
  const env = { ...process.env, DATA_DIR: dir, ADMIN_PASSWORD: PASSWORD, ADMIN_PASSWORD_HASH: '', PORT: '0' };
  const run = () => spawnSync(process.execPath, [SERVER, 'import-users', legacyFile], { cwd: ROOT, env, encoding: 'utf8' });
  const r1 = run();
  assert.equal(r1.status, 0, r1.stdout + r1.stderr);
  const r2 = run();
  assert.equal(r2.status, 0, r2.stdout + r2.stderr);
  const saved = JSON.parse(fs.readFileSync(path.join(dir, 'users.json'), 'utf8'));
  assert.equal(saved.users.length, 3);
  const admin = saved.users.find((u) => u.username === 'admin');
  assert.ok(admin.passwordHash.startsWith('scrypt$'), '已有 admin 的密码哈希应保持不变');
  assert.deepEqual(admin.sites, ['*']);
  assert.equal(admin.legacy.length, 1, '重复导入同一系统不会叠加旧哈希');
  const u111 = saved.users.find((u) => u.username === '111');
  assert.equal(u111.role, 'user');
  assert.equal(u111.siteRoles['quote-system'], 'admin');
  assert.deepEqual(u111.sites, ['quote-system']);
  assert.equal(u111.passwordHash, '', '新导入用户不设置工作台密码，只用原系统密码');

  const s = await startServer({ dataDir: dir });
  try {
    const a = await login(s.base, 'old-quote-admin-pass');
    assert.equal(a.res.status, 200, a.text);
    const a2 = await login(s.base, PASSWORD);
    assert.equal(a2.res.status, 200, 'env 里的管理员密码仍可用');
    const w = await login(s.base, 'wcf-pass', {}, 'wcf');
    assert.equal(w.res.status, 200, w.text);
    assert.deepEqual(w.data.user.sites, ['vocab']);
    const u111Login = await login(s.base, 'p111', {}, '111');
    assert.equal(u111Login.res.status, 200, u111Login.text);
    assert.equal(u111Login.data.user.siteRoles['quote-system'], 'admin');
  } finally {
    await stopServer(s);
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('服务运行中执行 import-users：无需重启，后台立即能看到并登录新导入用户', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'wb-imp-live-'));
  const legacyFile = path.join(dir, 'legacy.json');
  fs.writeFileSync(legacyFile, JSON.stringify([
    { username: 'wcf', sites: ['vocab'], siteRoles: {}, legacy: [{ system: 'vocab', algo: 'scrypt-32', hash: makeScrypt32('live-pass', '1122334455667788'), salt: '1122334455667788' }] },
  ]), 'utf8');
  const s = await startServer({ dataDir: dir });
  try {
    const l = await login(s.base);
    assert.equal(l.res.status, 200, l.text);
    const before = await req(s.base, '/api/admin/users', { cookie: l.cookie, headers: H });
    assert.ok(!before.data.users.some((u) => u.username === 'wcf'), '导入前后台只有初始管理员');
    const env = { ...process.env, DATA_DIR: dir, ADMIN_PASSWORD: PASSWORD, ADMIN_PASSWORD_HASH: '', PORT: '0' };
    const r = spawnSync(process.execPath, [SERVER, 'import-users', legacyFile], { cwd: ROOT, env, encoding: 'utf8' });
    assert.equal(r.status, 0, r.stdout + r.stderr);
    const after = await req(s.base, '/api/admin/users', { cookie: l.cookie, headers: H });
    assert.equal(after.res.status, 200, after.text);
    assert.ok(after.data.users.some((u) => u.username === 'wcf'), '后台应直接看到新导入的用户（自动重载 users.json）');
    const adminRow = after.data.users.find((u) => u.username === 'admin');
    assert.equal(adminRow.role, 'admin');
    assert.equal(adminRow.passwordHash, undefined, '接口不暴露密码哈希');
    const w = await login(s.base, 'live-pass', {}, 'wcf');
    assert.equal(w.res.status, 200, '新导入用户直接用原系统密码登录');
    assert.deepEqual(w.data.user.sites, ['vocab']);
  } finally {
    await stopServer(s);
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('同步各系统用户：新建账号可用原子站密码登录、站内管理员角色正确、后台收回的授权不被补回', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'wb-sync-data-'));
  const fx = fs.mkdtempSync(path.join(os.tmpdir(), 'wb-sync-fx-'));
  fs.mkdirSync(path.join(fx, 'quote-system'), { recursive: true });
  fs.mkdirSync(path.join(fx, 'vocab'), { recursive: true });
  const { DatabaseSync } = require('node:sqlite');
  const db = new DatabaseSync(path.join(fx, 'quote-system', 'quote_system.db'));
  db.exec('CREATE TABLE user (id INTEGER PRIMARY KEY, username TEXT, password_hash TEXT, role TEXT)');
  const ins = db.prepare('INSERT INTO user (username, password_hash, role) VALUES (?,?,?)');
  ins.run('newbie', bcrypt.hashSync('quote-pass-1', 4), 'user');
  ins.run('boss', bcrypt.hashSync('boss-pass-1', 4), 'admin');
  ins.run('中文名', bcrypt.hashSync('whatever-1', 4), 'user');
  ins.run('bad@name', bcrypt.hashSync('whatever-1', 4), 'user');
  db.close();
  fs.writeFileSync(path.join(fx, 'vocab', 'users.json'), JSON.stringify([
    { user: 'wcf2', role: 'user', salt: 'aabbccddeeff0011', hash: makeScrypt32('vocab-pass-1', 'aabbccddeeff0011') },
  ]), 'utf8');

  const s = await startServer({ dataDir: dir, env: { SYNC_SOURCES_DIR: fx } });
  try {
    const l = await login(s.base);
    assert.equal(l.res.status, 200, l.text);
    const sync = async () => req(s.base, '/api/admin/users/sync', { method: 'POST', cookie: l.cookie, headers: H });

    const r1 = await sync();
    assert.equal(r1.res.status, 200, r1.text);
    assert.deepEqual(r1.data.added, ['中文名', 'boss', 'newbie', 'wcf2'], '中文用户名也能同步');
    assert.deepEqual(r1.data.updated, []);
    assert.equal(r1.data.unchanged, 0);
    assert.deepEqual(r1.data.skipped.map((x) => x.username), ['bad@name']);
    const srcQuote = r1.data.sources.find((x) => x.key === 'quote-system');
    assert.equal(srcQuote.ok, true);
    assert.equal(srcQuote.total, 4);
    const srcTxl = r1.data.sources.find((x) => x.key === 'txl');
    assert.equal(srcTxl.ok, false, '未挂载的子站应报告读取失败');
    const byName = Object.fromEntries(r1.data.users.map((u) => [u.username, u]));
    assert.deepEqual(byName.newbie.sites, ['quote-system']);
    assert.equal(byName.newbie.role, 'user');
    assert.deepEqual(byName.newbie.sources, ['quote-system']);
    assert.equal(byName.boss.siteRoles['quote-system'], 'admin');
    assert.equal(byName.boss.role, 'user', '子站管理员在工作台只是普通用户');
    assert.deepEqual(byName.wcf2.sites, ['vocab']);

    const n = await login(s.base, 'quote-pass-1', {}, 'newbie');
    assert.equal(n.res.status, 200, '新同步用户用原子站密码登录');
    assert.deepEqual(n.data.user.sites, ['quote-system']);
    const okVerify = await req(s.base, '/api/auth/verify', { cookie: n.cookie, headers: { 'X-Auth-Site': 'quote-system' } });
    assert.equal(okVerify.res.status, 200);
    assert.equal(okVerify.res.headers.get('x-auth-role'), 'user');
    assert.equal(okVerify.res.headers.get('x-auth-user'), 'newbie', '英文用户名原样传出');

    // 中文用户名：用报价系统原密码登录，认证校验头 percent-encode（子站 unquote / decodeURIComponent 还原）
    const zh = await login(s.base, 'whatever-1', {}, '中文名');
    assert.equal(zh.res.status, 200, '中文用户名可直接登录');
    assert.deepEqual(Array.from(zh.data.user.sites), ['quote-system']);
    assert.equal(zh.data.user.username, '中文名');
    const zhVerify = await req(s.base, '/api/auth/verify', { cookie: zh.cookie, headers: { 'X-Auth-Site': 'quote-system' } });
    assert.equal(zhVerify.res.status, 200);
    assert.equal(zhVerify.res.headers.get('x-auth-user'), encodeURIComponent('中文名'));
    assert.equal(decodeURIComponent(zhVerify.res.headers.get('x-auth-user')), '中文名');
    assert.equal(zhVerify.res.headers.get('x-auth-role'), 'user');
    const denyVerify = await req(s.base, '/api/auth/verify', { cookie: n.cookie, headers: { 'X-Auth-Site': 'txl' } });
    assert.equal(denyVerify.res.status, 403);
    const b = await login(s.base, 'boss-pass-1', {}, 'boss');
    assert.equal(b.res.status, 200);
    const bossVerify = await req(s.base, '/api/auth/verify', { cookie: b.cookie, headers: { 'X-Auth-Site': 'quote-system' } });
    assert.equal(bossVerify.res.headers.get('x-auth-role'), 'admin', '子站管理员进该站仍是管理员');

    const r2 = await sync();
    assert.deepEqual(r2.data.added, []);
    assert.deepEqual(r2.data.updated, []);
    assert.equal(r2.data.unchanged, 4, '重复同步不应有变化');

    // 后台收回 newbie 的报价系统授权后，再同步不应被自动补回
    const revoke = await req(s.base, '/api/admin/users/' + byName.newbie.id, {
      method: 'PUT', cookie: l.cookie, headers: H, body: { sites: [] },
    });
    assert.equal(revoke.res.status, 200, revoke.text);
    assert.deepEqual(revoke.data.user.sites, []);
    const r3 = await sync();
    assert.deepEqual(r3.data.added, []);
    assert.deepEqual(r3.data.updated, []);
    const afterRevoke = r3.data.users.find((u) => u.username === 'newbie');
    assert.deepEqual(afterRevoke.sites, [], '后台手动收回的授权不应被同步补回');
  } finally {
    await stopServer(s);
    fs.rmSync(dir, { recursive: true, force: true });
    fs.rmSync(fx, { recursive: true, force: true });
  }
});

test('双向同步：工作台新增/改密/改角色写回各系统，同名账号合并与密码冲突提示', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'wb-bisync-data-'));
  const fx = fs.mkdtempSync(path.join(os.tmpdir(), 'wb-bisync-fx-'));
  const { DatabaseSync } = require('node:sqlite');
  for (const d of ['quote-system', 'ssh', 'txl', 'zuoye', 'vocab']) fs.mkdirSync(path.join(fx, d), { recursive: true });
  let db = new DatabaseSync(path.join(fx, 'quote-system', 'quote_system.db'));
  db.exec('CREATE TABLE user (id INTEGER PRIMARY KEY AUTOINCREMENT, username VARCHAR(80) NOT NULL UNIQUE, password_hash VARCHAR(120) NOT NULL, role VARCHAR(20), created_at DATETIME, default_template_id INTEGER)');
  db.close();
  db = new DatabaseSync(path.join(fx, 'ssh', 'ssh_web.db'));
  db.exec('CREATE TABLE users (id INTEGER PRIMARY KEY AUTOINCREMENT, username VARCHAR(64) NOT NULL UNIQUE, password_hash VARCHAR(255) NOT NULL, role VARCHAR(16) NOT NULL, active BOOLEAN NOT NULL, remark VARCHAR(255), created_at DATETIME, last_login_at DATETIME, last_login_ip VARCHAR(64))');
  db.close();
  db = new DatabaseSync(path.join(fx, 'txl', 'txl.db'));
  db.exec("CREATE TABLE users (id INTEGER PRIMARY KEY AUTOINCREMENT, username TEXT UNIQUE NOT NULL, password_hash TEXT NOT NULL, salt TEXT NOT NULL, is_admin INTEGER NOT NULL DEFAULT 0, created_at TEXT NOT NULL DEFAULT (datetime('now','localtime')))");
  db.close();
  db = new DatabaseSync(path.join(fx, 'zuoye', 'tasks.db'));
  db.exec("CREATE TABLE users (id INTEGER PRIMARY KEY AUTOINCREMENT, username TEXT NOT NULL UNIQUE, password TEXT NOT NULL, display_name TEXT DEFAULT '', role TEXT DEFAULT 'student', created_at TEXT DEFAULT (datetime('now','localtime')))");
  db.close();
  fs.writeFileSync(path.join(fx, 'vocab', 'users.json'), JSON.stringify([
    { user: 'admin', salt: 'aabbccddeeff0011', hash: makeScrypt32('admin123', 'aabbccddeeff0011'), role: 'admin', created: 1700000000000 },
  ], null, 1), 'utf8');

  const s = await startServer({ dataDir: dir, env: { SYNC_SOURCES_DIR: fx } });
  const readQuote = (name) => {
    const d = new DatabaseSync(path.join(fx, 'quote-system', 'quote_system.db'));
    try { return d.prepare('SELECT username, password_hash, role FROM user WHERE username = ?').get(name); } finally { d.close(); }
  };
  const readTxl = (name) => {
    const d = new DatabaseSync(path.join(fx, 'txl', 'txl.db'));
    try { return d.prepare('SELECT username, password_hash, salt, is_admin FROM users WHERE username = ?').get(name); } finally { d.close(); }
  };
  try {
    const l = await login(s.base);
    assert.equal(l.res.status, 200, l.text);

    // 1) 工作台新建普通用户 → 写入报价 + 通讯录，其他系统不动
    const created = await req(s.base, '/api/admin/users', {
      method: 'POST', cookie: l.cookie, headers: H,
      body: { username: 'zhangsan', displayName: '张三', password: 'zs-pass-1', role: 'user', sites: ['quote-system', 'txl'] },
    });
    assert.equal(created.res.status, 201, created.text);
    const zs = created.data.user;
    assert.deepEqual(created.data.push.map((r) => r.key).sort(), ['quote-system', 'txl']);
    assert.ok(created.data.push.every((r) => r.ok && r.created), JSON.stringify(created.data.push));
    assert.equal(zs.pwChecked, true);
    assert.deepEqual(zs.pwConflict, []);
    let row = readQuote('zhangsan');
    assert.ok(row, '报价系统应已创建 zhangsan');
    assert.equal(row.role, 'user');
    assert.equal(bcrypt.compareSync('zs-pass-1', row.password_hash), true);
    let trow = readTxl('zhangsan');
    assert.ok(trow, '通讯录应已创建 zhangsan');
    assert.equal(trow.is_admin, 0);
    assert.equal(crypto.pbkdf2Sync('zs-pass-1', trow.salt, 200000, 32, 'sha256').toString('hex'), trow.password_hash);
    db = new DatabaseSync(path.join(fx, 'ssh', 'ssh_web.db'));
    assert.equal(db.prepare('SELECT COUNT(*) AS n FROM users').get().n, 0, '未授权的系统不应创建账号');
    db.close();
    const vocabBefore = JSON.parse(fs.readFileSync(path.join(fx, 'vocab', 'users.json'), 'utf8'));
    assert.equal(vocabBefore.length, 1, '未授权的词汇系统不应变动');

    // 1b) 工作台新建中文用户名 → 同样写回报价系统，并能用中文名登录工作台
    const zhUser = await req(s.base, '/api/admin/users', {
      method: 'POST', cookie: l.cookie, headers: H,
      body: { username: '李雷', displayName: '李雷', password: 'lilei-pass-1', role: 'user', sites: ['quote-system'] },
    });
    assert.equal(zhUser.res.status, 201, zhUser.text);
    assert.equal(zhUser.data.user.username, '李雷');
    assert.ok(zhUser.data.push.length === 1 && zhUser.data.push[0].ok && zhUser.data.push[0].created, JSON.stringify(zhUser.data.push));
    const lileiRow = readQuote('李雷');
    assert.ok(lileiRow, '中文用户名应写回报价系统');
    assert.equal(bcrypt.compareSync('lilei-pass-1', lileiRow.password_hash), true);
    const lileiLogin = await login(s.base, 'lilei-pass-1', {}, '李雷');
    assert.equal(lileiLogin.res.status, 200, '中文用户名可直接登录工作台');

    // 2) 工作台改密 → 写回已授权系统，旧密码失效
    const upd = await req(s.base, '/api/admin/users/' + zs.id, {
      method: 'PUT', cookie: l.cookie, headers: H, body: { password: 'zs-pass-2' },
    });
    assert.equal(upd.res.status, 200, upd.text);
    assert.equal(upd.data.push.length, 2);
    assert.ok(upd.data.push.every((r) => r.ok && r.updated), JSON.stringify(upd.data.push));
    assert.equal(upd.data.user.pwChecked, true);
    row = readQuote('zhangsan');
    assert.equal(bcrypt.compareSync('zs-pass-2', row.password_hash), true);
    assert.equal(bcrypt.compareSync('zs-pass-1', row.password_hash), false);
    trow = readTxl('zhangsan');
    assert.equal(crypto.pbkdf2Sync('zs-pass-2', trow.salt, 200000, 32, 'sha256').toString('hex'), trow.password_hash);
    assert.equal((await login(s.base, 'zs-pass-1', {}, 'zhangsan')).res.status, 401);
    assert.equal((await login(s.base, 'zs-pass-2', {}, 'zhangsan')).res.status, 200);

    // 3) 提升为管理员 → 写回全部 5 个系统；缺的用随机密码建号并标记密码不一致
    const promote = await req(s.base, '/api/admin/users/' + zs.id, {
      method: 'PUT', cookie: l.cookie, headers: H, body: { role: 'admin' },
    });
    assert.equal(promote.res.status, 200, promote.text);
    const pushMap = Object.fromEntries(promote.data.push.map((r) => [r.key, r]));
    assert.ok(pushMap['quote-system'].ok && pushMap['quote-system'].updated);
    assert.ok(pushMap['txl'].ok && pushMap['txl'].updated);
    for (const k of ['ssh', 'zuoye', 'vocab']) {
      assert.ok(pushMap[k] && pushMap[k].ok && pushMap[k].created, k + ' 应自动建号：' + JSON.stringify(pushMap[k]));
    }
    db = new DatabaseSync(path.join(fx, 'ssh', 'ssh_web.db'));
    let srow = db.prepare('SELECT role, active, remark, password_hash FROM users WHERE username = ?').get('zhangsan');
    db.close();
    assert.equal(srow.role, 'admin');
    assert.equal(srow.active, 1);
    db = new DatabaseSync(path.join(fx, 'zuoye', 'tasks.db'));
    let zrow = db.prepare('SELECT role, display_name FROM users WHERE username = ?').get('zhangsan');
    db.close();
    assert.equal(zrow.role, 'admin');
    assert.equal(zrow.display_name, '张三');
    let vocab = JSON.parse(fs.readFileSync(path.join(fx, 'vocab', 'users.json'), 'utf8'));
    assert.equal(vocab.find((x) => x.user === 'zhangsan').role, 'admin');
    assert.deepEqual(promote.data.user.pwConflict.slice().sort(), ['ssh', 'vocab', 'zuoye']);
    assert.equal(promote.data.user.pwChecked, false);
    const sync1 = await req(s.base, '/api/admin/users/sync', { method: 'POST', cookie: l.cookie, headers: H });
    assert.equal(sync1.res.status, 200, sync1.text);
    assert.ok(sync1.data.needReset.some((x) => x.username === 'zhangsan' && x.conflict.includes('ssh')),
      '同步结果应提示 zhangsan 各系统密码不一致');

    // 4) 重设统一密码 → 写回 5 个系统并清除冲突
    const uni = await req(s.base, '/api/admin/users/' + zs.id, {
      method: 'PUT', cookie: l.cookie, headers: H, body: { password: 'zs-pass-3' },
    });
    assert.equal(uni.res.status, 200, uni.text);
    assert.equal(uni.data.push.length, 5);
    assert.ok(uni.data.push.every((r) => r.ok), JSON.stringify(uni.data.push));
    assert.equal(uni.data.user.pwChecked, true);
    assert.deepEqual(uni.data.user.pwConflict, []);
    assert.equal(bcrypt.compareSync('zs-pass-3', readQuote('zhangsan').password_hash), true);
    trow = readTxl('zhangsan');
    assert.equal(crypto.pbkdf2Sync('zs-pass-3', trow.salt, 200000, 32, 'sha256').toString('hex'), trow.password_hash);
    const sync2 = await req(s.base, '/api/admin/users/sync', { method: 'POST', cookie: l.cookie, headers: H });
    assert.equal(sync2.data.updated.includes('zhangsan'), false, '推送后立即拉取不应再有变化');
    assert.equal(sync2.data.needReset.some((x) => x.username === 'zhangsan'), false);

    // 5) 各系统同名合并：quote 与 txl 里已有密码不同的 dup → 合并为一个工作台用户并提示重设
    db = new DatabaseSync(path.join(fx, 'quote-system', 'quote_system.db'));
    db.prepare('INSERT INTO user (username, password_hash, role) VALUES (?,?,?)').run('dup', bcrypt.hashSync('dup-A', 4), 'user');
    db.close();
    db = new DatabaseSync(path.join(fx, 'txl', 'txl.db'));
    const dupSalt = '00112233445566778899aabbccddeeff';
    db.prepare('INSERT INTO users (username, password_hash, salt, is_admin) VALUES (?,?,?,?)')
      .run('dup', crypto.pbkdf2Sync('dup-B', dupSalt, 200000, 32, 'sha256').toString('hex'), dupSalt, 0);
    db.close();
    const sync3 = await req(s.base, '/api/admin/users/sync', { method: 'POST', cookie: l.cookie, headers: H });
    assert.equal(sync3.res.status, 200, sync3.text);
    assert.ok(sync3.data.added.includes('dup'));
    const dupUser = sync3.data.users.find((u) => u.username === 'dup');
    assert.deepEqual(dupUser.sites.slice().sort(), ['quote-system', 'txl'], '同名账号应合并授权');
    assert.equal(dupUser.pwChecked, false, '合并的多系统账号密码尚未校验');
    assert.deepEqual(dupUser.pwConflict, []);
    assert.ok(sync3.data.needReset.some((x) => x.username === 'dup'), '合并时应提示重设统一密码');

    // 用其中一个系统的密码登录 → 检出另一个系统密码不一致
    const dupLogin = await login(s.base, 'dup-A', {}, 'dup');
    assert.equal(dupLogin.res.status, 200, dupLogin.text);
    assert.equal(dupLogin.data.user.pwChecked, false);
    assert.ok(dupLogin.data.user.pwConflict.includes('txl'), '用 dup-A 登录应发现通讯录密码不同');
    assert.deepEqual((await req(s.base, '/api/admin/users', { cookie: l.cookie, headers: H })).data.users
      .find((u) => u.username === 'dup').pwConflict, ['txl']);

    // 后台重设统一密码 → 写回两个系统并清除冲突
    const dupFix = await req(s.base, '/api/admin/users/' + dupUser.id, {
      method: 'PUT', cookie: l.cookie, headers: H, body: { password: 'dup-unified' },
    });
    assert.equal(dupFix.res.status, 200, dupFix.text);
    assert.equal(dupFix.data.push.length, 2);
    assert.ok(dupFix.data.push.every((r) => r.ok));
    assert.equal(dupFix.data.user.pwChecked, true);
    assert.deepEqual(dupFix.data.user.pwConflict, []);
    assert.equal(bcrypt.compareSync('dup-unified', readQuote('dup').password_hash), true);
    trow = readTxl('dup');
    assert.equal(crypto.pbkdf2Sync('dup-unified', trow.salt, 200000, 32, 'sha256').toString('hex'), trow.password_hash);
    assert.equal((await login(s.base, 'dup-unified', {}, 'dup')).res.status, 200);

    // 6) 有人在通讯录里改了 dup 的密码 → 拉取同步时发现并提示不一致
    const newSalt = 'ffeeddccbbaa99887766554433221100';
    db = new DatabaseSync(path.join(fx, 'txl', 'txl.db'));
    db.prepare('UPDATE users SET password_hash = ?, salt = ? WHERE username = ?')
      .run(crypto.pbkdf2Sync('dup-txl-only', newSalt, 200000, 32, 'sha256').toString('hex'), newSalt, 'dup');
    db.close();
    const sync4 = await req(s.base, '/api/admin/users/sync', { method: 'POST', cookie: l.cookie, headers: H });
    assert.equal(sync4.res.status, 200, sync4.text);
    assert.ok(sync4.data.updated.includes('dup'), '子站改密应被拉取识别');
    const dupAfter = sync4.data.users.find((u) => u.username === 'dup');
    assert.ok(dupAfter.pwConflict.includes('txl'), '子站改密后应标记通讯录密码不一致');
    assert.ok(sync4.data.needReset.some((x) => x.username === 'dup' && x.conflict.includes('txl')));
    assert.equal((await login(s.base, 'dup-unified', {}, 'dup')).data.user.pwConflict.includes('txl'), true);

    // 7) 删除工作台账号不会删子站账号（保留子站数据）
    const del = await req(s.base, '/api/admin/users/' + zs.id, { method: 'DELETE', cookie: l.cookie, headers: H });
    assert.equal(del.res.status, 200, del.text);
    assert.ok(readQuote('zhangsan'), '删除工作台用户不应删除报价系统账号与数据');
  } finally {
    await stopServer(s);
    fs.rmSync(dir, { recursive: true, force: true });
    fs.rmSync(fx, { recursive: true, force: true });
  }
});

test('重启后数据、用户、分区设置与备份快照仍在', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'wb-persist-'));
  const first = await startServer({ dataDir: dir });
  let firstId = '';
  try {
    const l = await login(first.base);
    const c = await createSite(first.base, { name: '重启测试', url: 'https://persist.example.com', group: 'work', icon: 'chart' }, l.cookie);
    assert.equal(c.res.status, 201);
    firstId = c.data.site.id;
    const u = await req(first.base, '/api/admin/users', {
      method: 'POST', cookie: l.cookie, headers: H,
      body: { username: 'kid', displayName: '小明', password: 'kid-pass-1', role: 'user', sites: ['danci'] },
    });
    assert.equal(u.res.status, 201, u.text);
    const s = await req(first.base, '/api/admin/settings', {
      method: 'PUT', cookie: l.cookie, headers: H,
      body: {
        title: '持久化工作台', subtitle: '重启后还在',
        groups: [
          { key: 'study', title: '学习', hint: '', locked: false },
          { key: 'work', title: '工作', hint: '', locked: true },
        ],
      },
    });
    assert.equal(s.res.status, 200);
  } finally {
    await stopServer(first);
  }

  const second = await startServer({ dataDir: dir });
  try {
    const l = await login(second.base);
    assert.equal(l.res.status, 200, '重启后管理员账号仍在');

    const sv = await req(second.base, '/api/sites', { cookie: l.cookie });
    assert.equal(sv.data.settings.title, '持久化工作台');
    assert.ok(sv.data.sites.some((s) => s.id === firstId));

    const adm = await req(second.base, '/api/admin/sites', { cookie: l.cookie, headers: H });
    assert.equal(adm.data.settings.title, '持久化工作台');
    const restored = adm.data.sites.find((s) => s.id === firstId);
    assert.ok(restored);
    assert.equal(restored.name, '重启测试');
    assert.equal(restored.icon, 'chart');

    const kl = await login(second.base, 'kid-pass-1', {}, 'kid');
    assert.equal(kl.res.status, 200, '重启后普通用户仍可登录');
    const kv = await req(second.base, '/api/sites', { cookie: kl.cookie });
    assert.deepEqual(kv.data.groups.map((g) => g.key), ['study'], '受限分区对普通用户仍生效');
    assert.ok(!kv.data.sites.some((s) => s.id === firstId && s.group === 'work'));

    const backups = fs.readdirSync(path.join(dir, 'backups')).filter((f) => /^sites-.*\.json$/.test(f));
    assert.ok(backups.length >= 1);
  } finally {
    await stopServer(second);
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('TRUST_PROXY=1 时按 X-Forwarded-For 识别客户端 IP，并给 HTTPS 请求加 Secure', async () => {
  const proxied = await startServer({ trustProxy: true });
  try {
    const spoof = '203.0.113.9';
    for (let i = 0; i < 5; i++) {
      const r = await login(proxied.base, 'wrong', { 'X-Forwarded-For': spoof });
      assert.equal(r.res.status, 401);
    }
    const blocked = await login(proxied.base, PASSWORD, { 'X-Forwarded-For': spoof });
    assert.equal(blocked.res.status, 429);

    const otherIp = await login(proxied.base, PASSWORD, { 'X-Forwarded-For': '198.51.100.7', 'X-Forwarded-Proto': 'https' });
    assert.equal(otherIp.res.status, 200, otherIp.text);
    const setCookie = otherIp.res.headers.getSetCookie()[0];
    assert.match(setCookie, /;\s*Secure/i);
    assert.match(setCookie, /HttpOnly/i);
  } finally {
    await stopServer(proxied);
    if (proxied.dataDir.startsWith(os.tmpdir())) fs.rmSync(proxied.dataDir, { recursive: true, force: true });
  }
});

test('连续输错密码会锁定来源 IP，且已有登录态不受影响', async () => {
  // 先成功登录一次，清零前面用例留下的失败计数
  const reset = await login(srv.base);
  assert.equal(reset.res.status, 200);
  const fakeIp = { 'X-Forwarded-For': '192.0.2.55' };
  for (let i = 0; i < 5; i++) {
    const r = await login(srv.base, 'wrong-' + i, fakeIp);
    assert.equal(r.res.status, 401);
  }
  const locked = await login(srv.base, PASSWORD, fakeIp);
  assert.equal(locked.res.status, 429);
  assert.match(locked.data.error, /尝试次数过多/);

  // 未开启 TRUST_PROXY 时 X-Forwarded-For 被忽略，换头也绕不过锁定
  const stillLocked = await login(srv.base, PASSWORD, { 'X-Forwarded-For': '192.0.2.99' });
  assert.equal(stillLocked.res.status, 429);

  // 已登录的管理员操作不受登录锁定影响
  const adm = await req(srv.base, '/api/admin/sites', auth());
  assert.equal(adm.res.status, 200);

  const out = await req(srv.base, '/api/admin/logout', { method: 'POST', ...auth() });
  assert.equal(out.res.status, 200);
  const cleared = out.res.headers.getSetCookie()[0];
  assert.match(cleared, /Max-Age=0/);
});
