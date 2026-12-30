# -*- coding: utf-8 -*-
"""珠海传媒集团通讯录 - Flask 后端"""
import os
import re
import csv
import io
import time
import uuid
import hashlib
import secrets
import sqlite3
import mimetypes
from datetime import timedelta
from functools import wraps
from urllib.parse import unquote

from flask import (Flask, g, jsonify, render_template, request, send_file,
                   session)
from openpyxl import Workbook, load_workbook
from PIL import Image

# ---------------------------------------------------------------------------
# 基础配置
# ---------------------------------------------------------------------------
BASE_DIR = os.path.dirname(os.path.abspath(__file__))
DATA_DIR = os.environ.get("DATA_DIR", os.path.join(BASE_DIR, "..", "data"))
os.makedirs(DATA_DIR, exist_ok=True)
PHOTO_DIR = os.path.join(DATA_DIR, "photos")
os.makedirs(PHOTO_DIR, exist_ok=True)
DB_PATH = os.path.join(DATA_DIR, "txl.db")
KEY_PATH = os.path.join(DATA_DIR, "secret_key")

app = Flask(__name__)

# ---- 登录有效期配置（docker 环境变量可覆盖，无需改代码） ----
SESSION_DAYS = float(os.environ.get("SESSION_DAYS", "1"))            # 「记住我」有效天数
SESSION_IDLE_MINUTES = float(os.environ.get("SESSION_IDLE_MINUTES", "30"))  # 无操作登出分钟数，0=关闭

# ---- 真实客户端 IP 配置 ----
# 访问链路通常是：浏览器 → NAS 反向代理 → Docker 容器。
# 容器内看到的 request.remote_addr 只能是 Docker 虚拟网段（如 172.17.0.1），
# 真实 IP 由反向代理通过 X-Forwarded-For / X-Real-IP 等请求头传递。
TRUST_PROXY = int(os.environ.get("TRUST_PROXY", "1") or 0)   # 信任的代理层数，0=不信任任何代理头

app.config.update(
    SESSION_COOKIE_HTTPONLY=True,
    SESSION_COOKIE_SAMESITE="Lax",
    PERMANENT_SESSION_LIFETIME=timedelta(days=SESSION_DAYS),
)

# 持久化 secret key，重启后登录态不失效
if os.path.exists(KEY_PATH):
    with open(KEY_PATH, "rb") as f:
        app.secret_key = f.read()
else:
    _key = secrets.token_bytes(32)
    with open(KEY_PATH, "wb") as f:
        f.write(_key)
    app.secret_key = _key

# 导入文件表头别名（自动识别列）
HEADER_ALIASES = {
    "department": ["归属部门或公司", "归属部门/公司", "归属部门", "各部门/各下属公司",
                   "各部门/各子公司", "部门", "公司", "单位", "组织", "所属部门", "所属公司"],
    "name": ["姓名", "名字", "名称"],
    "position": ["岗位", "职位", "职务"],
    "mobile": ["移动电话", "手机号码", "手机号", "手机", "移动号码"],
    "office": ["办公室电话", "办公室", "办公电话", "座机", "座机号码", "固定电话", "办公座机"],
}

# 启动时自动导入的初始文件名（仅当通讯录为空时）
INITIAL_FILES = ["通讯录.xlsx", "通讯录.csv", "initial.xlsx", "initial.csv",
                 "contacts.xlsx", "contacts.csv"]

# 部门/单位显示顺序（排在最前的优先；未列出的排在最后，按名称排序）
DEPT_ORDER = [
    "集团领导", "集团首席技术官",
    "综合事务部（审计室）",
    "编辑委员会", "外部董事", "财务总监",
    "纪检监察部", "人力资源部", "财务管理部", "经营管理部",
    "技术保障部", "广播电视发射台",
    "新闻宣传管理中心", "时政新闻与评论中心", "财经新闻与区域运营中心",
    "民生新闻与服务运营中心", "对外传播与视觉运营中心",
    "珠海传媒全媒体运营有限公司", "珠海传媒产业运营有限公司",
    "广东横琴珠传文化策划有限公司", "珠海传媒融创科技有限公司",
    "珠海文广传媒有限公司", "珠海传媒印务发行有限责任公司",
    "珠海传媒产业投资有限公司",
]


def sort_contacts(rows):
    """按 DEPT_ORDER 排部门；同部门内保持名单原顺序（id 即导入顺序）"""
    rank = {d: i for i, d in enumerate(DEPT_ORDER)}
    n = len(DEPT_ORDER)
    rows.sort(key=lambda r: (rank.get(r["department"], n), r["department"], r["id"]))
    return rows


# ---------------------------------------------------------------------------
# 数据库
# ---------------------------------------------------------------------------
def get_db():
    if "db" not in g:
        g.db = sqlite3.connect(DB_PATH)
        g.db.row_factory = sqlite3.Row
        g.db.execute("PRAGMA journal_mode=WAL")
    return g.db


@app.teardown_appcontext
def close_db(exc):
    db = g.pop("db", None)
    if db is not None:
        db.close()


def hash_password(password, salt=None):
    salt = salt or secrets.token_hex(16)
    digest = hashlib.pbkdf2_hmac("sha256", password.encode("utf-8"),
                                 salt.encode("utf-8"), 200_000)
    return salt, digest.hex()


def verify_password(password, salt, expected):
    digest = hashlib.pbkdf2_hmac("sha256", password.encode("utf-8"),
                                 salt.encode("utf-8"), 200_000)
    return secrets.compare_digest(digest.hex(), expected)


def init_db():
    db = sqlite3.connect(DB_PATH)
    db.executescript("""
    CREATE TABLE IF NOT EXISTS users (
        id            INTEGER PRIMARY KEY AUTOINCREMENT,
        username      TEXT UNIQUE NOT NULL,
        password_hash TEXT NOT NULL,
        salt          TEXT NOT NULL,
        is_admin      INTEGER NOT NULL DEFAULT 0,
        created_at    TEXT NOT NULL DEFAULT (datetime('now','localtime'))
    );
    CREATE TABLE IF NOT EXISTS contacts (
        id           INTEGER PRIMARY KEY AUTOINCREMENT,
        department   TEXT NOT NULL DEFAULT '',
        name         TEXT NOT NULL,
        position     TEXT NOT NULL DEFAULT '',
        mobile       TEXT NOT NULL DEFAULT '',
        office_phone TEXT NOT NULL DEFAULT '',
        photo        TEXT,
        created_at   TEXT NOT NULL DEFAULT (datetime('now','localtime')),
        updated_at   TEXT NOT NULL DEFAULT (datetime('now','localtime'))
    );
    CREATE INDEX IF NOT EXISTS idx_contacts_name ON contacts(name);
    CREATE TABLE IF NOT EXISTS login_logs (
        id         INTEGER PRIMARY KEY AUTOINCREMENT,
        username   TEXT NOT NULL,
        ip         TEXT NOT NULL DEFAULT '',
        success    INTEGER NOT NULL DEFAULT 1,
        detail     TEXT NOT NULL DEFAULT '',
        created_at TEXT NOT NULL DEFAULT (datetime('now','localtime'))
    );
    """)
    # 旧库迁移：为 contacts 增加 photo 列
    cols = [r[1] for r in db.execute("PRAGMA table_info(contacts)")]
    if "photo" not in cols:
        db.execute("ALTER TABLE contacts ADD COLUMN photo TEXT")
    # 默认管理员 admin / admin123
    if db.execute("SELECT COUNT(*) FROM users").fetchone()[0] == 0:
        salt, ph = hash_password("admin123")
        db.execute("INSERT INTO users (username, password_hash, salt, is_admin) "
                   "VALUES (?,?,?,1)", ("admin", ph, salt))
    db.commit()
    db.close()


# ---------------------------------------------------------------------------
# 权限装饰器
# ---------------------------------------------------------------------------
def _session_valid():
    """会话有效性：未登录 / 无操作超时 / 密码已变更（强制下线）"""
    if "uid" not in session:
        return False
    if SESSION_IDLE_MINUTES > 0:
        now = time.time()
        if now - session.get("last_seen", 0) > SESSION_IDLE_MINUTES * 60:
            session.clear()
            return False
        session["last_seen"] = now  # 滑动续期
    row = get_db().execute("SELECT password_hash FROM users WHERE id=?",
                           (session["uid"],)).fetchone()
    if not row or session.get("pv") != row["password_hash"][:12]:
        session.clear()
        return False
    return True


def login_required(f):
    @wraps(f)
    def wrapper(*args, **kwargs):
        if not _session_valid():
            return jsonify({"error": "未登录或登录已过期"}), 401
        return f(*args, **kwargs)
    return wrapper


def admin_required(f):
    @wraps(f)
    def wrapper(*args, **kwargs):
        if not _session_valid():
            return jsonify({"error": "未登录或登录已过期"}), 401
        if not session.get("is_admin"):
            return jsonify({"error": "需要管理员权限"}), 403
        return f(*args, **kwargs)
    return wrapper


# ---------------------------------------------------------------------------
# SSO：信任统一网关注入的 X-Auth-User / X-Auth-Role（仅 SSO_HEADER_AUTH=1 时生效）
# ---------------------------------------------------------------------------
@app.before_request
def _sso_header_login():
    if os.environ.get("SSO_HEADER_AUTH") != "1":
        return None
    # 工作台把用户名 percent-encode 后放进请求头（兼容中文用户名），这里还原
    username = unquote(request.headers.get("X-Auth-User") or "").strip()
    if not username:
        return None
    # 角色只在网关头明确给了 admin/user 时才同步；缺省时保持原角色，避免误降权
    role_header = (request.headers.get("X-Auth-Role") or "").strip().lower()
    role_known = role_header in ("admin", "user")
    want_admin = role_header == "admin"
    if (role_known and session.get("uid") and session.get("username") == username
            and bool(session.get("is_admin")) == want_admin):
        return None
    db = get_db()
    row = db.execute("SELECT * FROM users WHERE username=?", (username,)).fetchone()
    if row is None:
        salt, ph = hash_password(secrets.token_hex(24))
        db.execute("INSERT INTO users (username, password_hash, salt, is_admin) VALUES (?,?,?,?)",
                   (username, ph, salt, 1 if (role_known and want_admin) else 0))
        db.commit()
        row = db.execute("SELECT * FROM users WHERE username=?", (username,)).fetchone()
    elif role_known and bool(row["is_admin"]) != want_admin:
        db.execute("UPDATE users SET is_admin=? WHERE id=?", (1 if want_admin else 0, row["id"]))
        db.commit()
        row = db.execute("SELECT * FROM users WHERE id=?", (row["id"],)).fetchone()
    if row is not None:
        session["uid"] = row["id"]
        session["username"] = row["username"]
        session["is_admin"] = bool(row["is_admin"])
        session["pv"] = row["password_hash"][:12]
        session["last_seen"] = time.time()
    return None


# ---------------------------------------------------------------------------
# 页面路由
# ---------------------------------------------------------------------------
@app.route("/")
def index_page():
    if not _session_valid():
        return render_template("login.html", session_days=SESSION_DAYS)
    return render_template("index.html")


@app.route("/login")
def login_page():
    if _session_valid():
        return render_template("index.html")
    return render_template("login.html", session_days=SESSION_DAYS)


# ---------------------------------------------------------------------------
# 认证 API
# ---------------------------------------------------------------------------
def _clean_ip(value):
    """规整 IP 字面量：去空白、去端口、还原 IPv4 映射的 IPv6（::ffff:1.2.3.4）"""
    v = (value or "").strip()
    if not v:
        return ""
    if v.startswith("["):                      # [::1]:1234
        end = v.find("]")
        return v[1:end] if end > 0 else v
    if v.count(":") == 1 and "." in v:         # 1.2.3.4:5678
        v = v.split(":")[0]
    if v.lower().startswith("::ffff:"):        # ::ffff:1.2.3.4
        v = v[7:]
    return v


def _client_ip():
    """客户端真实 IP。

    NAS 上通常是：浏览器 → 反向代理 → Docker 容器，容器里的 remote_addr
    只会是 Docker 虚拟网段（172.17.0.1 这类），真实 IP 只能从代理请求头取：

    1. CF-Connecting-IP / True-Client-IP / X-Real-IP：单个 IP，直接可用
    2. X-Forwarded-For："客户端, 代理1, 代理2" 形式，代理会把「上一跳来源」
       追加在列表右侧，所以从右往左数第 TRUST_PROXY 个才是真实客户端
       （这样即便访客自己伪造了 XFF，也会被代理追加的真实 IP 覆盖）

    TRUST_PROXY=0 时完全不信任代理头，直接用 remote_addr。
    """
    direct = _clean_ip(request.remote_addr)
    if TRUST_PROXY <= 0:
        return direct

    for header in ("CF-Connecting-IP", "True-Client-IP", "X-Real-IP"):
        ip = _clean_ip(request.headers.get(header))
        if ip:
            return ip

    chain = [_clean_ip(p) for p in (request.headers.get("X-Forwarded-For") or "").split(",")]
    chain = [ip for ip in chain if ip]
    if chain:
        idx = len(chain) - TRUST_PROXY
        return chain[idx] if idx >= 0 else chain[0]

    return direct


@app.post("/api/login")
def api_login():
    data = request.get_json(silent=True) or {}
    username = (data.get("username") or "").strip()
    password = data.get("password") or ""
    if not username or not password:
        return jsonify({"error": "请输入用户名和密码"}), 400

    def _log_login(name, success, detail=""):
        try:
            get_db().execute(
                "INSERT INTO login_logs (username, ip, success, detail) VALUES (?,?,?,?)",
                (name, _client_ip(), 1 if success else 0, detail))
            get_db().commit()
        except Exception:
            pass  # 日志失败不影响登录

    row = get_db().execute("SELECT * FROM users WHERE username=?", (username,)).fetchone()
    if not row or not verify_password(password, row["salt"], row["password_hash"]):
        _log_login(username, False, "用户名或密码错误")
        return jsonify({"error": "用户名或密码错误"}), 401

    session.clear()
    session.permanent = bool(data.get("remember"))  # 勾选=长效cookie，否则关浏览器即失效
    session["uid"] = row["id"]
    session["username"] = row["username"]
    session["is_admin"] = bool(row["is_admin"])
    session["pv"] = row["password_hash"][:12]  # 密码指纹：改密后旧会话自动失效
    session["last_seen"] = time.time()
    _log_login(username, True)
    return jsonify({"username": row["username"], "is_admin": bool(row["is_admin"])})


@app.post("/api/logout")
def api_logout():
    session.clear()
    return jsonify({"ok": True})


@app.get("/api/me")
def api_me():
    if not _session_valid():
        return jsonify({"error": "未登录或登录已过期"}), 401
    return jsonify({"username": session["username"], "is_admin": session.get("is_admin", False)})


@app.post("/api/change-password")
@login_required
def api_change_password():
    data = request.get_json(silent=True) or {}
    old = data.get("old_password") or ""
    new = data.get("new_password") or ""
    if len(new) < 6:
        return jsonify({"error": "新密码至少 6 位"}), 400

    db = get_db()
    row = db.execute("SELECT * FROM users WHERE id=?", (session["uid"],)).fetchone()
    if not row or not verify_password(old, row["salt"], row["password_hash"]):
        return jsonify({"error": "原密码错误"}), 400
    salt, ph = hash_password(new)
    db.execute("UPDATE users SET password_hash=?, salt=? WHERE id=?", (ph, salt, session["uid"]))
    db.commit()
    session["pv"] = ph[:12]  # 更新密码指纹，保持当前会话有效
    return jsonify({"ok": True})


# ---------------------------------------------------------------------------
# 登录日志 API（管理员）
# ---------------------------------------------------------------------------
@app.get("/api/login-logs")
@admin_required
def api_login_logs():
    try:
        limit = min(int(request.args.get("limit", 200) or 200), 1000)
    except ValueError:
        limit = 200
    rows = get_db().execute(
        "SELECT id, username, ip, success, detail, created_at FROM login_logs "
        "ORDER BY id DESC LIMIT ?", (limit,)).fetchall()
    return jsonify([dict(r) for r in rows])


@app.delete("/api/login-logs")
@admin_required
def api_clear_login_logs():
    db = get_db()
    db.execute("DELETE FROM login_logs")
    db.commit()
    return jsonify({"ok": True})


@app.get("/api/ip-debug")
@admin_required
def api_ip_debug():
    """IP 诊断：判断登录日志里的 IP 从哪来，排查反向代理是否传递真实 IP"""
    watch = ("host", "x-forwarded-for", "x-real-ip", "cf-connecting-ip",
             "true-client-ip", "forwarded", "x-forwarded-proto")
    headers = {}
    for k, v in request.headers.items():
        if k.lower() in watch:
            headers[k] = v

    has_proxy_header = bool(headers.get("X-Forwarded-For")
                            or headers.get("X-Real-IP")
                            or headers.get("CF-Connecting-IP")
                            or headers.get("True-Client-IP"))
    ip = _client_ip()
    if TRUST_PROXY <= 0:
        tip = "当前 TRUST_PROXY=0，不信任任何代理头，记录的是容器直连地址。"
    elif has_proxy_header:
        tip = f"反向代理已把访客真实 IP 传进来，日志将记录 {ip}。"
    else:
        tip = ("反向代理没有传递真实 IP（X-Forwarded-For / X-Real-IP 均为空），"
               "所以只能记录到 Docker 虚拟网段地址。请在 NAS 的反向代理配置中加上："
               "proxy_set_header X-Real-IP $remote_addr; "
               "proxy_set_header X-Forwarded-For $proxy_add_x_forwarded_for;")

    return jsonify({
        "真实IP": ip,
        "服务器看到的来源地址": _clean_ip(request.remote_addr),
        "信任代理层数(TRUST_PROXY)": TRUST_PROXY,
        "代理请求头": headers,
        "说明": tip,
    })


# ---------------------------------------------------------------------------
# 通讯录 API
# ---------------------------------------------------------------------------
@app.get("/api/contacts")
@login_required
def api_list_contacts():
    q = (request.args.get("q") or "").strip()
    dept = (request.args.get("dept") or "").strip()
    sql = "SELECT id, department, name, position, mobile, office_phone, photo FROM contacts"
    conditions, params = [], []
    if q:
        like = f"%{q}%"
        conditions.append("(name LIKE ? OR department LIKE ? OR position LIKE ? "
                          "OR mobile LIKE ? OR office_phone LIKE ?)")
        params += [like] * 5
    if dept:
        conditions.append("department = ?")
        params.append(dept)
    if conditions:
        sql += " WHERE " + " AND ".join(conditions)
    rows = [dict(r) for r in get_db().execute(sql, params).fetchall()]
    for r in rows:
        r["has_photo"] = _photo_exists(r.pop("photo"), r["name"])
    return jsonify(sort_contacts(rows))


@app.get("/api/contacts/departments")
@login_required
def api_list_departments():
    rows = [r["department"] for r in get_db().execute(
        "SELECT DISTINCT department FROM contacts WHERE department != ''").fetchall()]
    rank = {d: i for i, d in enumerate(DEPT_ORDER)}
    n = len(DEPT_ORDER)
    rows.sort(key=lambda d: (rank.get(d, n), d))
    return jsonify(rows)


def _clean_contact(data):
    return {
        "department": (data.get("department") or "").strip(),
        "name": (data.get("name") or "").strip(),
        "position": (data.get("position") or "").strip(),
        "mobile": (data.get("mobile") or "").strip(),
        "office_phone": (data.get("office_phone") or "").strip(),
    }


@app.post("/api/contacts")
@admin_required
def api_add_contact():
    c = _clean_contact(request.get_json(silent=True) or {})
    if not c["name"]:
        return jsonify({"error": "姓名不能为空"}), 400
    db = get_db()
    cur = db.execute(
        "INSERT INTO contacts (department, name, position, mobile, office_phone) "
        "VALUES (?,?,?,?,?)",
        (c["department"], c["name"], c["position"], c["mobile"], c["office_phone"]))
    db.commit()
    return jsonify({"id": cur.lastrowid}), 201


@app.put("/api/contacts/<int:cid>")
@admin_required
def api_update_contact(cid):
    c = _clean_contact(request.get_json(silent=True) or {})
    if not c["name"]:
        return jsonify({"error": "姓名不能为空"}), 400
    db = get_db()
    cur = db.execute(
        "UPDATE contacts SET department=?, name=?, position=?, mobile=?, office_phone=?, "
        "updated_at=datetime('now','localtime') WHERE id=?",
        (c["department"], c["name"], c["position"], c["mobile"], c["office_phone"], cid))
    db.commit()
    if cur.rowcount == 0:
        return jsonify({"error": "联系人不存在"}), 404
    return jsonify({"ok": True})


@app.delete("/api/contacts/<int:cid>")
@admin_required
def api_delete_contact(cid):
    db = get_db()
    row = db.execute("SELECT photo FROM contacts WHERE id=?", (cid,)).fetchone()
    if row and row["photo"]:
        try:
            os.remove(os.path.join(PHOTO_DIR, row["photo"]))
        except OSError:
            pass
    cur = db.execute("DELETE FROM contacts WHERE id=?", (cid,))
    db.commit()
    if cur.rowcount == 0:
        return jsonify({"error": "联系人不存在"}), 404
    return jsonify({"ok": True})


# ---------------------------------------------------------------------------
# 照片
# ---------------------------------------------------------------------------
ALLOWED_PHOTO_EXT = {".jpg", ".jpeg", ".png", ".webp", ".gif"}
MAX_PHOTO_SIZE = 5 * 1024 * 1024  # 5MB


def _name_photo_candidates(name):
    """按姓名自动匹配 photos/ 目录下的照片文件名"""
    base = re.sub(r'[\\/:*?"<>|\r\n\s]', "", name or "")
    if not base:
        return []
    return [base + ext for ext in (".jpg", ".jpeg", ".png", ".webp")]


def _photo_exists(photo, name):
    """该联系人是否有照片（上传的或按姓名自动匹配的）"""
    if photo and os.path.isfile(os.path.join(PHOTO_DIR, photo)):
        return True
    for fn in _name_photo_candidates(name):
        if os.path.isfile(os.path.join(PHOTO_DIR, fn)):
            return True
    return False


@app.get("/api/contacts/<int:cid>/photo")
@login_required
def api_contact_photo(cid):
    row = get_db().execute("SELECT name, photo FROM contacts WHERE id=?", (cid,)).fetchone()
    if not row:
        return jsonify({"error": "联系人不存在"}), 404
    candidates = ([row["photo"]] if row["photo"] else []) + _name_photo_candidates(row["name"])
    for fn in candidates:
        path = os.path.join(PHOTO_DIR, fn)
        if os.path.isfile(path):
            mimetype = ("image/webp" if fn.lower().endswith(".webp")
                        else mimetypes.guess_type(fn)[0] or "image/jpeg")
            return send_file(path, mimetype=mimetype, conditional=True, max_age=300)
    return jsonify({"error": "无照片"}), 404


@app.post("/api/contacts/<int:cid>/photo")
@admin_required
def api_upload_photo(cid):
    file = request.files.get("file")
    if not file or not file.filename:
        return jsonify({"error": "请选择照片文件"}), 400
    ext = os.path.splitext(file.filename)[1].lower()
    if ext not in ALLOWED_PHOTO_EXT:
        return jsonify({"error": "仅支持 jpg / png / webp / gif 格式"}), 400
    data = file.read()
    if len(data) > MAX_PHOTO_SIZE:
        return jsonify({"error": "照片不能超过 5MB"}), 400
    if not data:
        return jsonify({"error": "文件为空"}), 400

    # 服务端压缩：居中裁正方形 -> 256x256 -> WebP（单张约 10-20KB）
    try:
        img = Image.open(io.BytesIO(data))
        img.load()
        side = min(img.size)
        left, top = (img.width - side) // 2, (img.height - side) // 2
        img = img.convert("RGB").crop((left, top, left + side, top + side))
        img = img.resize((256, 256), Image.LANCZOS)
        buf = io.BytesIO()
        img.save(buf, "WEBP", quality=82)
        data = buf.getvalue()
    except Exception:
        return jsonify({"error": "无法识别的图片文件"}), 400

    db = get_db()
    row = db.execute("SELECT photo FROM contacts WHERE id=?", (cid,)).fetchone()
    if not row:
        return jsonify({"error": "联系人不存在"}), 404
    # 移除旧的上传照片
    if row["photo"]:
        try:
            os.remove(os.path.join(PHOTO_DIR, row["photo"]))
        except OSError:
            pass
    fn = uuid.uuid4().hex + ".webp"
    with open(os.path.join(PHOTO_DIR, fn), "wb") as f:
        f.write(data)
    db.execute("UPDATE contacts SET photo=?, updated_at=datetime('now','localtime') "
               "WHERE id=?", (fn, cid))
    db.commit()
    return jsonify({"ok": True})


@app.delete("/api/contacts/<int:cid>/photo")
@admin_required
def api_delete_photo(cid):
    db = get_db()
    row = db.execute("SELECT name, photo FROM contacts WHERE id=?", (cid,)).fetchone()
    if not row:
        return jsonify({"error": "联系人不存在"}), 404
    # 同时移除上传照片与按姓名自动匹配的照片
    for fn in ([row["photo"]] if row["photo"] else []) + _name_photo_candidates(row["name"]):
        try:
            os.remove(os.path.join(PHOTO_DIR, fn))
        except OSError:
            pass
    db.execute("UPDATE contacts SET photo=NULL, updated_at=datetime('now','localtime') "
               "WHERE id=?", (cid,))
    db.commit()
    return jsonify({"ok": True})


# ---------------------------------------------------------------------------
# 导入 / 导出
# ---------------------------------------------------------------------------
def _match_headers(headers):
    """把文件表头映射到标准字段名"""
    mapping = {}
    for idx, raw in enumerate(headers):
        if raw is None:
            continue
        text = str(raw).strip()
        for field, aliases in HEADER_ALIASES.items():
            if field in mapping:
                continue
            if text in aliases or text.lower() == field:
                mapping[field] = idx
                break
    return mapping


def _norm_cell(v):
    """单元格 -> 干净字符串（数字去掉 .0，空白折叠）"""
    if v is None:
        return ""
    if isinstance(v, float) and v.is_integer():
        v = int(v)
    s = str(v).replace("\u3000", " ")
    return re.sub(r"\s+", " ", s).strip()


def _clean_cjk(s):
    """中文文本去掉对齐用的空格（如 '尚  涛' -> '尚涛'）"""
    compact = re.sub(r"\s+", "", s)
    if compact and all(("\u4e00" <= c <= "\u9fff") or c in "·（）()" for c in compact):
        return compact
    return s


def _clean_phone(s):
    """多个号码用 / 分隔"""
    return re.sub(r"\s+", "/", s)


def _find_header(rows):
    """在前 10 行内寻找表头行（含姓名列），返回 (行号, 映射)"""
    for i, r in enumerate(rows[:10]):
        m = _match_headers(r)
        if "name" in m:
            return i, m
    return -1, None


def _import_sheet(rows, existing):
    """导入单个工作表；rows 为原始行列表。返回 (inserted, skipped)"""
    db = get_db()
    header_i, mapping = _find_header(rows)
    if header_i >= 0:
        data = rows[header_i + 1:]
    else:
        # 无表头：按固定顺序 部门/姓名/岗位/移动电话/办公室电话
        mapping = {"department": 0, "name": 1, "position": 2, "mobile": 3, "office_phone": 4}
        data = rows

    def norm_rows():
        for r in data:
            yield [_norm_cell(v) for v in r]

    def get(cells, field, order):
        if field in mapping:
            idx = mapping[field]
            return cells[idx] if idx < len(cells) else ""
        return cells[order] if order < len(cells) else ""

    inserted = skipped = 0
    last_dept = ""
    for cells in norm_rows():
        if not any(cells):
            continue
        dept = get(cells, "department", 0)
        dept = re.sub(r"\s+", "", dept)
        if dept:
            last_dept = dept  # 部门列合并单元格：向下填充
        else:
            dept = last_dept
        name = _clean_cjk(get(cells, "name", 1))
        position = _clean_cjk(get(cells, "position", 2))
        mobile = _clean_phone(get(cells, "mobile", 3))
        office = _clean_phone(get(cells, "office", 4))
        if not name:
            skipped += 1
            continue
        # 按姓名+手机号去重
        if (name, mobile) in existing:
            skipped += 1
            continue
        db.execute("INSERT INTO contacts (department, name, position, mobile, office_phone) "
                   "VALUES (?,?,?,?,?)",
                   (dept, name, position, mobile, office))
        existing.add((name, mobile))
        inserted += 1
    return inserted, skipped


def _import_rows(sheets):
    """sheets: 可迭代对象，每个元素是一个工作表的原始行列表"""
    db = get_db()
    existing = {(r["name"], r["mobile"]) for r in
                db.execute("SELECT name, mobile FROM contacts").fetchall()}
    inserted = skipped = 0
    for rows in sheets:
        i, s = _import_sheet(rows, existing)
        inserted += i
        skipped += s
    db.commit()
    return inserted, skipped


def _sheets_from_xlsx(stream):
    """读取 xlsx 的所有工作表"""
    wb = load_workbook(stream, read_only=True, data_only=True)
    for ws in wb.worksheets:
        yield [list(r) for r in ws.iter_rows(values_only=True)]
    wb.close()


def _sheets_from_csv(stream):
    """CSV 视为单个工作表"""
    raw = stream.read()
    for encoding in ("utf-8-sig", "utf-8", "gbk"):
        try:
            text = raw.decode(encoding)
            break
        except UnicodeDecodeError:
            continue
    else:
        text = raw.decode("utf-8", errors="replace")
    yield [row for row in csv.reader(io.StringIO(text))]


@app.post("/api/contacts/import")
@admin_required
def api_import_contacts():
    file = request.files.get("file")
    if not file or not file.filename:
        return jsonify({"error": "请选择文件"}), 400
    ext = file.filename.rsplit(".", 1)[-1].lower()
    try:
        if ext == "xlsx":
            inserted, skipped = _import_rows(_sheets_from_xlsx(file.stream))
        elif ext == "csv":
            inserted, skipped = _import_rows(_sheets_from_csv(file.stream))
        else:
            return jsonify({"error": "仅支持 .xlsx 或 .csv 文件"}), 400
    except Exception as e:
        return jsonify({"error": f"解析失败：{e}"}), 400
    return jsonify({"inserted": inserted, "skipped": skipped})


@app.get("/api/contacts/export")
@admin_required
def api_export_contacts():
    wb = Workbook()
    ws = wb.active
    ws.title = "通讯录"
    ws.append(["归属部门或公司", "姓名", "岗位", "移动电话", "办公室电话"])
    rows = [dict(r) for r in get_db().execute(
        "SELECT id, department, name, position, mobile, office_phone FROM contacts").fetchall()]
    for r in sort_contacts(rows):
        ws.append([r["department"], r["name"], r["position"], r["mobile"], r["office_phone"]])
    for col, width in zip("ABCDE", (24, 12, 16, 16, 18)):
        ws.column_dimensions[col].width = width
    buf = io.BytesIO()
    wb.save(buf)
    buf.seek(0)
    return send_file(buf, as_attachment=True, download_name="通讯录.xlsx",
                     mimetype="application/vnd.openxmlformats-officedocument.spreadsheetml.sheet")


# ---------------------------------------------------------------------------
# 用户管理 API（管理员）
# ---------------------------------------------------------------------------
@app.get("/api/users")
@admin_required
def api_list_users():
    rows = get_db().execute(
        "SELECT id, username, is_admin, created_at FROM users ORDER BY id").fetchall()
    return jsonify([dict(r) for r in rows])


@app.post("/api/users")
@admin_required
def api_add_user():
    data = request.get_json(silent=True) or {}
    username = (data.get("username") or "").strip()
    password = data.get("password") or ""
    is_admin = 1 if data.get("is_admin") else 0
    if not username or len(password) < 6:
        return jsonify({"error": "用户名必填，密码至少 6 位"}), 400
    db = get_db()
    if db.execute("SELECT 1 FROM users WHERE username=?", (username,)).fetchone():
        return jsonify({"error": "用户名已存在"}), 400
    salt, ph = hash_password(password)
    db.execute("INSERT INTO users (username, password_hash, salt, is_admin) VALUES (?,?,?,?)",
               (username, ph, salt, is_admin))
    db.commit()
    return jsonify({"ok": True}), 201


def _admin_count(db):
    return db.execute("SELECT COUNT(*) FROM users WHERE is_admin=1").fetchone()[0]


@app.put("/api/users/<int:uid>")
@admin_required
def api_update_user(uid):
    data = request.get_json(silent=True) or {}
    db = get_db()
    row = db.execute("SELECT * FROM users WHERE id=?", (uid,)).fetchone()
    if not row:
        return jsonify({"error": "用户不存在"}), 404

    new_admin = row["is_admin"]
    if "is_admin" in data:
        new_admin = 1 if data["is_admin"] else 0
        if row["is_admin"] == 1 and new_admin == 0 and _admin_count(db) <= 1:
            return jsonify({"error": "不能取消最后一个管理员"}), 400
    if "password" in data and (data["password"] or ""):
        if len(data["password"]) < 6:
            return jsonify({"error": "密码至少 6 位"}), 400
        salt, ph = hash_password(data["password"])
        db.execute("UPDATE users SET password_hash=?, salt=?, is_admin=? WHERE id=?",
                   (ph, salt, new_admin, uid))
    else:
        db.execute("UPDATE users SET is_admin=? WHERE id=?", (new_admin, uid))
    db.commit()
    # 如果修改的是自己且降权，同步会话
    if uid == session.get("uid"):
        session["is_admin"] = bool(new_admin)
    return jsonify({"ok": True})


@app.delete("/api/users/<int:uid>")
@admin_required
def api_delete_user(uid):
    if uid == session.get("uid"):
        return jsonify({"error": "不能删除当前登录用户"}), 400
    db = get_db()
    row = db.execute("SELECT * FROM users WHERE id=?", (uid,)).fetchone()
    if not row:
        return jsonify({"error": "用户不存在"}), 404
    if row["is_admin"] and _admin_count(db) <= 1:
        return jsonify({"error": "不能删除最后一个管理员"}), 400
    db.execute("DELETE FROM users WHERE id=?", (uid,))
    db.commit()
    return jsonify({"ok": True})


# ---------------------------------------------------------------------------
# 启动
# ---------------------------------------------------------------------------
def _auto_import_initial():
    """首次启动时，若通讯录为空且 data 目录有初始文件则自动导入"""
    db = sqlite3.connect(DB_PATH)
    empty = db.execute("SELECT COUNT(*) FROM contacts").fetchone()[0] == 0
    db.close()
    if not empty:
        return
    with app.app_context():
        for name in INITIAL_FILES:
            path = os.path.join(DATA_DIR, name)
            if not os.path.exists(path):
                continue
            ext = name.rsplit(".", 1)[-1].lower()
            try:
                with open(path, "rb") as f:
                    if ext == "xlsx":
                        inserted, _ = _import_rows(_sheets_from_xlsx(f))
                    else:
                        inserted, _ = _import_rows(_sheets_from_csv(f))
                print(f"[初始导入] {name}: 成功导入 {inserted} 条记录")
            except Exception as e:
                print(f"[初始导入] {name} 导入失败: {e}")
            break


init_db()
_auto_import_initial()

if __name__ == "__main__":
    from waitress import serve
    port = int(os.environ.get("PORT", 8000))

    # waitress 3.x 默认会丢弃「不可信来源」的 X-Forwarded-* 请求头，
    # 这样反向代理传来的访客真实 IP 会到不了应用（只剩 Docker 虚拟网段地址）。
    # TRUST_PROXY>0 时显式声明信任代理，由代理层数决定信任几跳。
    serve_kwargs = {}
    if TRUST_PROXY > 0:
        serve_kwargs = dict(
            trusted_proxy="*",               # 代理地址（Docker 网关/回环）不固定，改由层数控制
            trusted_proxy_count=TRUST_PROXY,  # 与 _client_ip() 用同一配置，保证取值一致
            trusted_proxy_headers={"x-forwarded-for", "x-forwarded-proto", "x-forwarded-host"},
        )

    print(f"珠海传媒集团通讯录启动: http://0.0.0.0:{port}"
          f"（信任代理层数 TRUST_PROXY={TRUST_PROXY}）")
    serve(app, host="0.0.0.0", port=port, **serve_kwargs)
