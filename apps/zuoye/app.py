import os
import sys
import time
import uuid
import json
import shutil
import tempfile
import zipfile
from datetime import date, datetime
from functools import wraps
from urllib.parse import unquote

from flask import Flask, request, jsonify, send_from_directory, Response, stream_with_context, render_template, session
from werkzeug.utils import secure_filename
from werkzeug.security import generate_password_hash, check_password_hash
import sqlite3

app = Flask(__name__)
app.secret_key = os.environ.get("SECRET_KEY", "zuoye-secret-key-change-in-production")

BASE_DIR = os.path.dirname(os.path.abspath(__file__))
UPLOAD_DIR = os.path.join(BASE_DIR, "uploads")
DB_PATH = os.path.join(BASE_DIR, "data", "tasks.db")
ALLOWED_EXTENSIONS = {"png", "jpg", "jpeg", "gif", "webp"}

# 启动时确保目录存在（带容错）
for _d in [UPLOAD_DIR, os.path.dirname(DB_PATH)]:
    try:
        os.makedirs(_d, exist_ok=True)
    except OSError as e:
        print(f"WARNING: Cannot create directory {_d}: {e}", file=sys.stderr)
        print("         Please ensure volume mounts have correct permissions.", file=sys.stderr)

# ==================== 默认学科配置 ====================
DEFAULT_SUBJECTS = [
    {"id": "chinese",    "name": "语文",   "icon": "📖", "color": "#e74c3c"},
    {"id": "math",       "name": "数学",   "icon": "📐", "color": "#3498db"},
    {"id": "english",    "name": "英语",   "icon": "🌍", "color": "#2ecc71"},
    {"id": "physics",    "name": "物理",   "icon": "⚛️", "color": "#9b59b6"},
    {"id": "chemistry",  "name": "化学",   "icon": "🧪", "color": "#e91e63"},
    {"id": "politics",   "name": "道法",   "icon": "⚖️", "color": "#1abc9c"},
]


def get_db():
    conn = sqlite3.connect(DB_PATH)
    conn.row_factory = sqlite3.Row
    try:
        conn.execute("PRAGMA journal_mode=WAL")
    except sqlite3.OperationalError:
        pass  # WAL 不可用时回退到默认模式
    conn.execute("PRAGMA busy_timeout=5000")
    return conn


def init_db():
    conn = get_db()
    conn.execute("""
        CREATE TABLE IF NOT EXISTS tasks (
            id          TEXT PRIMARY KEY,
            subject_id  TEXT NOT NULL,
            task_name   TEXT NOT NULL,
            task_date   TEXT NOT NULL,
            completed   INTEGER DEFAULT 0,
            image_path  TEXT,
            created_at  TEXT DEFAULT (datetime('now','localtime'))
        )
    """)
    conn.execute("""
        CREATE TABLE IF NOT EXISTS custom_subjects (
            id      TEXT PRIMARY KEY,
            name    TEXT NOT NULL,
            icon    TEXT DEFAULT '📝',
            color   TEXT DEFAULT '#7f8c8d',
            sort_order INTEGER DEFAULT 99
        )
    """)
    conn.execute("""
        CREATE TABLE IF NOT EXISTS task_images (
            id          INTEGER PRIMARY KEY AUTOINCREMENT,
            task_id     TEXT NOT NULL,
            image_path  TEXT NOT NULL,
            created_at  TEXT DEFAULT (datetime('now','localtime')),
            FOREIGN KEY (task_id) REFERENCES tasks(id)
        )
    """)
    conn.execute("""
        CREATE TABLE IF NOT EXISTS task_templates (
            subject_id  TEXT NOT NULL,
            task_name   TEXT NOT NULL,
            sort_order  INTEGER DEFAULT 0,
            PRIMARY KEY (subject_id, task_name)
        )
    """)
    conn.execute("""
        CREATE TABLE IF NOT EXISTS users (
            id           INTEGER PRIMARY KEY AUTOINCREMENT,
            username     TEXT NOT NULL UNIQUE,
            password     TEXT NOT NULL,
            display_name TEXT DEFAULT '',
            role         TEXT DEFAULT 'student',
            created_at   TEXT DEFAULT (datetime('now','localtime'))
        )
    """)
    # 操作日志表
    conn.execute("""
        CREATE TABLE IF NOT EXISTS activity_logs (
            id          INTEGER PRIMARY KEY AUTOINCREMENT,
            username    TEXT DEFAULT '',
            action      TEXT NOT NULL,
            detail      TEXT DEFAULT '',
            ip          TEXT DEFAULT '',
            user_agent  TEXT DEFAULT '',
            created_at  TEXT DEFAULT (datetime('now','localtime'))
        )
    """)
    # 清理超过90天的旧日志
    conn.execute("DELETE FROM activity_logs WHERE created_at < datetime('now','localtime','-90 days')")
    # 创建默认管理员（若不存在）
    existing_admin = conn.execute(
        "SELECT id FROM users WHERE username='admin'"
    ).fetchone()
    if not existing_admin:
        conn.execute(
            "INSERT INTO users (username, password, display_name, role) VALUES (?,?,?,?)",
            ("admin", generate_password_hash("admin123"), "管理员", "admin"),
        )
    # 插入默认任务模板（根据实际暑假作业）
    default_templates = [
        ("chinese",   "九上古诗词背诵+默写（共5篇，每日轮换）"),
        ("chinese",   "文言文每日一篇"),
        ("chinese",   "唐诗三百首每日练习"),
        ("math",      "载望新初三预习课（按书上每日一课）"),
        ("math",      "复习八年级概念/公式/定义/性质（参考核心公式、满分笔记、五三习题）"),
        ("english",   "背单词（两天一单元，英汉互译）"),
        ("english",   "时文阅读每日一篇"),
        ("english",   "载望新初三预习课（按书上每日一课）"),
        ("physics",   "载望新初三预习课（按书上每日一课）"),
        ("physics",   "背核心公式（参考核心公式、初中物理考点速记）"),
        ("physics",   "五三习题练习"),
        ("chemistry", "背元素周期表（一周内背会）"),
        ("chemistry", "背初中化学考点速记"),
        ("chemistry", "载望新初三预习课（按书上每日一课）"),
        ("politics",  "完成学校下发暑假专项作业"),
    ]
    for sid, tname in default_templates:
        conn.execute(
            "INSERT OR IGNORE INTO task_templates (subject_id, task_name) VALUES (?, ?)",
            (sid, tname),
        )
    conn.commit()
    conn.close()


def allowed_file(filename):
    return "." in filename and filename.rsplit(".", 1)[1].lower() in ALLOWED_EXTENSIONS


def get_task_images(conn, task_id):
    """获取某个任务的所有图片路径"""
    rows = conn.execute(
        "SELECT id, image_path FROM task_images WHERE task_id=? ORDER BY id", (task_id,)
    ).fetchall()
    return [dict(r) for r in rows]


def get_subjects():
    """返回所有学科（自定义 + 默认）"""
    conn = get_db()
    custom = conn.execute("SELECT * FROM custom_subjects ORDER BY sort_order").fetchall()
    conn.close()
    # 合并默认学科和自定义学科
    subjects = list(DEFAULT_SUBJECTS)
    for row in custom:
        subjects.append({
            "id": row["id"],
            "name": row["name"],
            "icon": row["icon"],
            "color": row["color"],
        })
    return subjects


# ==================== 认证装饰器 ====================
def login_required(f):
    @wraps(f)
    def decorated(*args, **kwargs):
        if not session.get("user_id"):
            return jsonify({"error": "未登录"}), 401
        return f(*args, **kwargs)
    return decorated


def admin_required(f):
    @wraps(f)
    def decorated(*args, **kwargs):
        if not session.get("user_id"):
            return jsonify({"error": "未登录"}), 401
        if session.get("role") != "admin":
            return jsonify({"error": "需要管理员权限"}), 403
        return f(*args, **kwargs)
    return decorated


# ==================== SSO：信任统一网关注入的 X-Auth-User / X-Auth-Role ====================
# 仅当环境变量 SSO_HEADER_AUTH=1 时生效；未经网关直接访问时仍可用本地账号密码登录。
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
    role = "admin" if role_header == "admin" else ("student" if role_header == "user" else None)
    if (role is not None and session.get("user_id") and session.get("username") == username
            and session.get("role") == role):
        return None
    conn = get_db()
    try:
        user = conn.execute(
            "SELECT id, username, display_name, role FROM users WHERE username=?", (username,)
        ).fetchone()
        if user is None:
            conn.execute(
                "INSERT INTO users (username, password, display_name, role) VALUES (?,?,?,?)",
                (username, generate_password_hash(os.urandom(24).hex()), username, role or "student"),
            )
            conn.commit()
            user = conn.execute(
                "SELECT id, username, display_name, role FROM users WHERE username=?", (username,)
            ).fetchone()
        elif role is not None and user["role"] != role:
            conn.execute("UPDATE users SET role=? WHERE id=?", (role, user["id"]))
            conn.commit()
            user = conn.execute(
                "SELECT id, username, display_name, role FROM users WHERE id=?", (user["id"],)
            ).fetchone()
    finally:
        conn.close()
    if user is not None:
        session["user_id"] = user["id"]
        session["username"] = user["username"]
        session["display_name"] = user["display_name"]
        session["role"] = user["role"]
    return None


# ==================== API: 认证 ====================
@app.route("/api/auth/login", methods=["POST"])
def api_login():
    data = request.get_json()
    username = (data.get("username") or "").strip()
    password = data.get("password") or ""
    if not username or not password:
        return jsonify({"error": "用户名和密码不能为空"}), 400

    conn = get_db()
    user = conn.execute(
        "SELECT id, username, password, display_name, role FROM users WHERE username=?",
        (username,),
    ).fetchone()
    conn.close()

    if not user or not check_password_hash(user["password"], password):
        return jsonify({"error": "用户名或密码错误"}), 401

    session["user_id"] = user["id"]
    session["username"] = user["username"]
    session["display_name"] = user["display_name"]
    session["role"] = user["role"]
    write_log("登录", f"用户 {username} 登录后台", username)
    return jsonify({
        "id": user["id"],
        "username": user["username"],
        "display_name": user["display_name"],
        "role": user["role"],
    })


@app.route("/api/auth/logout", methods=["POST"])
def api_logout():
    username = session.get("username", "")
    write_log("退出", f"用户 {username} 退出登录", username)
    session.clear()
    return jsonify({"ok": True})


@app.route("/api/auth/me", methods=["GET"])
def api_me():
    if not session.get("user_id"):
        return jsonify({"logged_in": False})
    return jsonify({
        "logged_in": True,
        "id": session.get("user_id"),
        "username": session.get("username"),
        "display_name": session.get("display_name"),
        "role": session.get("role"),
    })


# ==================== API: 用户管理（仅管理员） ====================
@app.route("/api/users", methods=["GET"])
@admin_required
def api_get_users():
    conn = get_db()
    rows = conn.execute(
        "SELECT id, username, display_name, role, created_at FROM users ORDER BY id"
    ).fetchall()
    conn.close()
    return jsonify([dict(r) for r in rows])


@app.route("/api/users", methods=["POST"])
@admin_required
def api_create_user():
    data = request.get_json()
    username = (data.get("username") or "").strip()
    password = data.get("password") or ""
    display_name = (data.get("display_name") or "").strip() or username
    role = data.get("role", "student")

    if not username or not password:
        return jsonify({"error": "用户名和密码不能为空"}), 400
    if len(username) < 2:
        return jsonify({"error": "用户名至少2个字符"}), 400
    if len(password) < 4:
        return jsonify({"error": "密码至少4个字符"}), 400
    if role not in ("admin", "student"):
        return jsonify({"error": "角色无效"}), 400

    conn = get_db()
    existing = conn.execute(
        "SELECT id FROM users WHERE username=?", (username,)
    ).fetchone()
    if existing:
        conn.close()
        return jsonify({"error": "用户名已存在"}), 409

    conn.execute(
        "INSERT INTO users (username, password, display_name, role) VALUES (?,?,?,?)",
        (username, generate_password_hash(password), display_name, role),
    )
    conn.commit()
    user_id = conn.execute("SELECT last_insert_rowid()").fetchone()[0]
    conn.close()
    write_log("创建用户", f"创建用户 {username} (角色:{role})")
    return jsonify({
        "id": user_id,
        "username": username,
        "display_name": display_name,
        "role": role,
    }), 201


@app.route("/api/users/<int:user_id>", methods=["PUT"])
@admin_required
def api_update_user(user_id):
    data = request.get_json()
    conn = get_db()
    user = conn.execute("SELECT id FROM users WHERE id=?", (user_id,)).fetchone()
    if not user:
        conn.close()
        return jsonify({"error": "用户不存在"}), 404

    # 不允许修改自己的角色（防止把自己降权）
    if user_id == session.get("user_id") and "role" in data:
        if data["role"] != session.get("role"):
            conn.close()
            return jsonify({"error": "不能修改自己的角色"}), 400

    updates = []
    params = []

    if "display_name" in data:
        updates.append("display_name=?")
        params.append(data["display_name"].strip())
    if "role" in data:
        if data["role"] not in ("admin", "student"):
            conn.close()
            return jsonify({"error": "角色无效"}), 400
        updates.append("role=?")
        params.append(data["role"])
    if "password" in data and data["password"]:
        if len(data["password"]) < 4:
            conn.close()
            return jsonify({"error": "密码至少4个字符"}), 400
        updates.append("password=?")
        params.append(generate_password_hash(data["password"]))

    if updates:
        params.append(user_id)
        conn.execute(f"UPDATE users SET {', '.join(updates)} WHERE id=?", params)

    conn.commit()
    conn.close()
    write_log("更新用户", f"更新用户 ID={user_id}")
    return jsonify({"ok": True})


@app.route("/api/users/<int:user_id>", methods=["DELETE"])
@admin_required
def api_delete_user(user_id):
    # 不允许删除自己
    if user_id == session.get("user_id"):
        return jsonify({"error": "不能删除自己"}), 400

    conn = get_db()
    user = conn.execute("SELECT id, username FROM users WHERE id=?", (user_id,)).fetchone()
    if not user:
        conn.close()
        return jsonify({"error": "用户不存在"}), 404
    del_username = user["username"]
    conn.execute("DELETE FROM users WHERE id=?", (user_id,))
    conn.commit()
    conn.close()
    write_log("删除用户", f"删除用户 {del_username} (ID={user_id})")
    return jsonify({"ok": True})


# ==================== 页面 ====================
@app.route("/")
def index():
    return render_template("index.html")


@app.route("/admin")
def admin():
    return render_template("admin.html")


# ==================== API: 学科 ====================
@app.route("/api/subjects", methods=["GET"])
def api_subjects():
    return jsonify(get_subjects())


@app.route("/api/subjects", methods=["POST"])
def api_add_subject():
    data = request.get_json()
    sid = data.get("id") or f"custom_{uuid.uuid4().hex[:8]}"
    name = data.get("name", "").strip()
    if not name:
        return jsonify({"error": "学科名称不能为空"}), 400
    icon = data.get("icon", "📝")
    color = data.get("color", "#7f8c8d")
    conn = get_db()
    conn.execute(
        "INSERT OR REPLACE INTO custom_subjects (id, name, icon, color) VALUES (?,?,?,?)",
        (sid, name, icon, color),
    )
    conn.commit()
    conn.close()
    write_log("添加学科", f"添加学科 {name} (ID:{sid})")
    return jsonify({"id": sid, "name": name, "icon": icon, "color": color})


@app.route("/api/subjects/<sid>", methods=["DELETE"])
def api_delete_subject(sid):
    conn = get_db()
    conn.execute("DELETE FROM custom_subjects WHERE id=?", (sid,))
    conn.commit()
    conn.close()
    write_log("删除学科", f"删除学科 ID={sid}")
    return jsonify({"ok": True})


# ==================== API: 任务模板 ====================
@app.route("/api/templates/<subject_id>", methods=["GET"])
def api_templates(subject_id):
    conn = get_db()
    rows = conn.execute(
        "SELECT task_name FROM task_templates WHERE subject_id=? ORDER BY sort_order",
        (subject_id,),
    ).fetchall()
    conn.close()
    return jsonify([r["task_name"] for r in rows])


def verify_admin_password(password):
    """验证管理员密码"""
    conn = get_db()
    user = conn.execute(
        "SELECT password FROM users WHERE username='admin'"
    ).fetchone()
    conn.close()
    if not user:
        return False
    return check_password_hash(user["password"], password)


def get_client_ip():
    """获取客户端真实 IP（优先取 X-Forwarded-For）"""
    xff = request.headers.get("X-Forwarded-For", "")
    if xff:
        return xff.split(",")[0].strip()
    xri = request.headers.get("X-Real-IP", "")
    if xri:
        return xri.strip()
    return request.remote_addr or ""


@app.route("/debug-hdrs")
def debug_headers():
    """临时调试：查看请求头"""
    return jsonify(dict(request.headers))


def write_log(action, detail="", username=""):
    """写入操作日志"""
    ip = get_client_ip()
    user_agent = request.headers.get("User-Agent", "")[:300]
    if not username:
        username = session.get("username", "")
    conn = get_db()
    conn.execute(
        "INSERT INTO activity_logs (username, action, detail, ip, user_agent) VALUES (?,?,?,?,?)",
        (username, action, detail, ip, user_agent),
    )
    conn.commit()
    conn.close()


@app.route("/api/templates/<subject_id>", methods=["POST"])
def api_add_template(subject_id):
    data = request.get_json()
    password = data.get("password", "")
    if not password or not verify_admin_password(password):
        return jsonify({"error": "密码错误"}), 401
    task_name = data.get("task_name", "").strip()
    if not task_name:
        return jsonify({"error": "任务名不能为空"}), 400
    conn = get_db()
    try:
        conn.execute(
            "INSERT INTO task_templates (subject_id, task_name) VALUES (?,?)",
            (subject_id, task_name),
        )
        conn.commit()
    except sqlite3.IntegrityError:
        pass
    conn.close()
    write_log("添加模板", f"学科 {subject_id} 添加模板: {task_name}")
    return jsonify({"ok": True})


@app.route("/api/templates/<subject_id>", methods=["DELETE"])
def api_delete_template(subject_id):
    data = request.get_json()
    password = data.get("password", "")
    if not password or not verify_admin_password(password):
        return jsonify({"error": "密码错误"}), 401
    task_name = data.get("task_name", "")
    conn = get_db()
    conn.execute(
        "DELETE FROM task_templates WHERE subject_id=? AND task_name=?",
        (subject_id, task_name),
    )
    conn.commit()
    conn.close()
    write_log("删除模板", f"学科 {subject_id} 删除模板: {task_name}")
    return jsonify({"ok": True})


# ==================== API: 每日任务 ====================
@app.route("/api/tasks", methods=["GET"])
def api_get_tasks():
    """获取某一天的所有任务（含图片列表）"""
    task_date = request.args.get("date", str(date.today()))
    conn = get_db()
    rows = conn.execute(
        "SELECT * FROM tasks WHERE task_date=? ORDER BY created_at",
        (task_date,),
    ).fetchall()
    tasks = [dict(r) for r in rows]

    # 批量获取所有任务的图片
    if tasks:
        task_ids = [t["id"] for t in tasks]
        ph = ",".join("?" * len(task_ids))
        img_rows = conn.execute(
            f"SELECT task_id, image_path FROM task_images WHERE task_id IN ({ph}) ORDER BY id",
            task_ids,
        ).fetchall()
        img_map = {}
        for r in img_rows:
            img_map.setdefault(r["task_id"], []).append(r["image_path"])
        for t in tasks:
            t["images"] = img_map.get(t["id"], [])

    conn.close()
    return jsonify(tasks)


@app.route("/api/tasks/generate", methods=["POST"])
def api_generate_tasks():
    """根据模板为某一天生成任务"""
    data = request.get_json()
    task_date = data.get("date", str(date.today()))
    regenerate = data.get("regenerate", False)

    conn = get_db()
    existing = conn.execute(
        "SELECT COUNT(*) as cnt FROM tasks WHERE task_date=?", (task_date,)
    ).fetchone()

    if existing["cnt"] > 0:
        if not regenerate:
            conn.close()
            return jsonify({"error": "该日期已有任务，请勿重复生成"}), 400
        # 重新生成：先验证密码
        password = data.get("password", "")
        if not password or not verify_admin_password(password):
            conn.close()
            return jsonify({"error": "密码错误"}), 401
        # 删除旧任务及其关联图片
        old_tasks = conn.execute(
            "SELECT id FROM tasks WHERE task_date=?", (task_date,)
        ).fetchall()
        for t in old_tasks:
            imgs = conn.execute(
                "SELECT image_path FROM task_images WHERE task_id=?", (t["id"],)
            ).fetchall()
            for img in imgs:
                filepath = os.path.join(UPLOAD_DIR, img["image_path"])
                if os.path.exists(filepath):
                    os.remove(filepath)
            conn.execute("DELETE FROM task_images WHERE task_id=?", (t["id"],))
        conn.execute("DELETE FROM tasks WHERE task_date=?", (task_date,))
        conn.commit()

    templates = conn.execute("SELECT * FROM task_templates ORDER BY subject_id, sort_order").fetchall()
    for t in templates:
        task_id = uuid.uuid4().hex
        conn.execute(
            "INSERT INTO tasks (id, subject_id, task_name, task_date) VALUES (?,?,?,?)",
            (task_id, t["subject_id"], t["task_name"], task_date),
        )
    conn.commit()
    # 返回刚创建的任务
    rows = conn.execute(
        "SELECT * FROM tasks WHERE task_date=? ORDER BY created_at", (task_date,)
    ).fetchall()
    conn.close()
    tasks = [dict(r) for r in rows]
    for t in tasks:
        t["images"] = []
    write_log("生成任务", f"为 {task_date} 生成了 {len(tasks)} 个任务")
    return jsonify(tasks)


@app.route("/api/tasks/<task_id>/complete", methods=["PATCH"])
def api_toggle_complete(task_id):
    data = request.get_json()
    completed = 1 if data.get("completed") else 0
    conn = get_db()
    task = conn.execute("SELECT task_name, subject_id FROM tasks WHERE id=?", (task_id,)).fetchone()
    conn.execute("UPDATE tasks SET completed=? WHERE id=?", (completed, task_id))
    conn.commit()
    conn.close()
    tname = task["task_name"] if task else task_id
    action_desc = "完成" if completed else "取消完成"
    write_log(action_desc, f"任务: {tname}")
    return jsonify({"ok": True})


@app.route("/api/tasks/<task_id>/image", methods=["POST"])
def api_upload_image(task_id):
    """上传一张或多张图片到指定任务"""
    if "file" not in request.files:
        return jsonify({"error": "未选择文件"}), 400

    files = request.files.getlist("file")
    if not files or all(f.filename == "" for f in files):
        return jsonify({"error": "文件名为空"}), 400

    conn = get_db()

    # 验证任务存在
    task = conn.execute("SELECT id, task_name FROM tasks WHERE id=?", (task_id,)).fetchone()
    if not task:
        conn.close()
        return jsonify({"error": "任务不存在"}), 404

    saved = []
    for file in files:
        if file.filename == "":
            continue
        if not allowed_file(file.filename):
            continue
        ext = file.filename.rsplit(".", 1)[1].lower()
        filename = f"{task_id}_{uuid.uuid4().hex[:6]}.{ext}"
        file.save(os.path.join(UPLOAD_DIR, filename))
        conn.execute(
            "INSERT INTO task_images (task_id, image_path) VALUES (?,?)",
            (task_id, filename),
        )
        saved.append(filename)

    conn.commit()

    if not saved:
        conn.close()
        return jsonify({"error": "未保存任何有效图片"}), 400

    # 同步第一张图片路径到 tasks 表（兼容旧逻辑）
    first_img = conn.execute(
        "SELECT image_path FROM task_images WHERE task_id=? ORDER BY id LIMIT 1",
        (task_id,),
    ).fetchone()
    if first_img:
        conn.execute(
            "UPDATE tasks SET image_path=? WHERE id=?",
            (first_img["image_path"], task_id),
        )

    conn.commit()
    conn.close()
    write_log("上传图片", f"任务「{task['task_name']}」上传了 {len(saved)} 张图片")
    return jsonify({"images": saved, "image_path": first_img["image_path"] if first_img else None})


@app.route("/api/tasks/<task_id>/image", methods=["DELETE"])
def api_delete_image(task_id):
    """删除任务的图片：传 image_path 删除指定图片，否则删除全部"""
    image_path = request.args.get("image_path", "")
    conn = get_db()

    # 获取任务信息用于日志
    task_info = conn.execute("SELECT task_name FROM tasks WHERE id=?", (task_id,)).fetchone()
    tname = task_info["task_name"] if task_info else task_id

    if image_path:
        # 删除指定图片
        conn.execute(
            "DELETE FROM task_images WHERE task_id=? AND image_path=?",
            (task_id, image_path),
        )
        old_path = os.path.join(UPLOAD_DIR, image_path)
        if os.path.exists(old_path):
            os.remove(old_path)
    else:
        # 删除全部图片
        rows = conn.execute(
            "SELECT image_path FROM task_images WHERE task_id=?", (task_id,)
        ).fetchall()
        for r in rows:
            p = os.path.join(UPLOAD_DIR, r["image_path"])
            if os.path.exists(p):
                os.remove(p)
        conn.execute("DELETE FROM task_images WHERE task_id=?", (task_id,))

    # 同步第一张剩余图片到 tasks 表
    first = conn.execute(
        "SELECT image_path FROM task_images WHERE task_id=? ORDER BY id LIMIT 1",
        (task_id,),
    ).fetchone()
    conn.execute(
        "UPDATE tasks SET image_path=? WHERE id=?",
        (first["image_path"] if first else None, task_id),
    )

    conn.commit()
    conn.close()
    write_log("删除图片", f"任务「{tname}」删除了图片")
    return jsonify({"ok": True})


@app.route("/uploads/<filename>")
def uploaded_file(filename):
    return send_from_directory(UPLOAD_DIR, filename)


# ==================== API: 数据备份与恢复 ====================
def db_snapshot_to(target_path):
    """把当前数据库做一致性快照（包含 WAL 中尚未合并的数据）"""
    src = sqlite3.connect(DB_PATH)
    dst = sqlite3.connect(target_path)
    try:
        src.backup(dst)
    finally:
        dst.close()
        src.close()


@app.route("/api/admin/backup-stats", methods=["GET"])
@admin_required
def api_admin_backup_stats():
    """备份页面数据统计"""
    conn = get_db()
    tasks = conn.execute("SELECT COUNT(*) c FROM tasks").fetchone()["c"]
    photos = conn.execute("SELECT COUNT(*) c FROM task_images").fetchone()["c"]
    logs = conn.execute("SELECT COUNT(*) c FROM activity_logs").fetchone()["c"]
    conn.close()
    return jsonify({"tasks": tasks, "photos": photos, "logs": logs})


@app.route("/api/admin/backup", methods=["GET"])
@admin_required
def api_admin_backup():
    """打包数据库和全部照片为 zip 下载"""
    timestamp = datetime.now().strftime("%Y%m%d-%H%M%S")

    # 临时目录放在 data/ 下（挂载卷空间充足），不要用容器 /tmp，照片多时空间不够会失败。
    # 每个请求独立子目录，避免并发备份互相干扰，也保证清理时只删自己的文件。
    tmp_base = os.path.join(os.path.dirname(DB_PATH), "tmp_backup")
    try:
        os.makedirs(tmp_base, exist_ok=True)
        # 清理超过 1 小时的旧临时目录，防止异常残留占满磁盘
        cutoff = time.time() - 3600
        try:
            for _name in os.listdir(tmp_base):
                _p = os.path.join(tmp_base, _name)
                if os.path.isdir(_p) and os.path.getmtime(_p) < cutoff:
                    shutil.rmtree(_p, ignore_errors=True)
        except OSError:
            pass
        tmp_dir = tempfile.mkdtemp(prefix="bk-", dir=tmp_base)
    except OSError:
        tmp_dir = tempfile.mkdtemp(prefix="zuoye-backup-")

    tmp_db = os.path.join(tmp_dir, f"tasks-{timestamp}.db")
    zip_path = os.path.join(tmp_dir, f"zuoye-backup-{timestamp}.zip")
    try:
        db_snapshot_to(tmp_db)

        conn = get_db()
        task_cnt = conn.execute("SELECT COUNT(*) c FROM tasks").fetchone()["c"]
        photo_cnt = conn.execute("SELECT COUNT(*) c FROM task_images").fetchone()["c"]
        log_cnt = conn.execute("SELECT COUNT(*) c FROM activity_logs").fetchone()["c"]
        conn.close()

        info = {
            "app": "summer-vacation-checkin",
            "version": 1,
            "created_at": datetime.now().strftime("%Y-%m-%d %H:%M:%S"),
            "stats": {"tasks": task_cnt, "photos": photo_cnt, "logs": log_cnt},
        }

        added = 0
        # 数据库用压缩；照片(jpg等)本身已压缩，用 ZIP_STORED 直接存储，避免白耗 CPU 拖慢打包
        with zipfile.ZipFile(zip_path, "w") as zf:
            zf.write(tmp_db, "data/tasks.db", compress_type=zipfile.ZIP_DEFLATED)
            zf.writestr("backup-info.json", json.dumps(info, ensure_ascii=False, indent=2))
            if os.path.isdir(UPLOAD_DIR):
                for fname in sorted(os.listdir(UPLOAD_DIR)):
                    fpath = os.path.join(UPLOAD_DIR, fname)
                    if os.path.isfile(fpath):
                        try:
                            zf.write(fpath, f"uploads/{fname}", compress_type=zipfile.ZIP_STORED)
                            added += 1
                        except (OSError, zipfile.BadZipFile):
                            pass  # 打包过程中文件被删除等，跳过

        write_log("数据备份", f"打包 {task_cnt} 个任务 / {added} 张照片")

        # 生成器流式发送：waitress 走 file_wrapper 不会调用 close()，
        # 用生成器的 finally 保证 zip 发送/中断后临时目录一定会被清理
        def _generate():
            try:
                with open(zip_path, "rb") as f:
                    while True:
                        chunk = f.read(1024 * 1024)
                        if not chunk:
                            break
                        yield chunk
            finally:
                shutil.rmtree(tmp_dir, ignore_errors=True)

        resp = Response(
            stream_with_context(_generate()),
            mimetype="application/zip",
            headers={
                "Content-Disposition": f'attachment; filename="zuoye-backup-{timestamp}.zip"',
                "Content-Length": str(os.path.getsize(zip_path)),
            },
        )
        return resp
    except Exception as e:
        try:
            os.remove(tmp_db)
        except OSError:
            pass
        try:
            os.remove(zip_path)
        except OSError:
            pass
        return jsonify({"error": f"打包失败：{e}"}), 500


@app.route("/api/admin/restore", methods=["POST"])
@admin_required
def api_admin_restore():
    """从上传的备份 zip 恢复数据（需管理员密码确认）"""
    if "file" not in request.files:
        return jsonify({"error": "未选择文件"}), 400
    file = request.files["file"]
    if not file.filename or not file.filename.lower().endswith(".zip"):
        return jsonify({"error": "请上传 .zip 备份文件"}), 400

    password = request.form.get("password", "")
    if not password or not verify_admin_password(password):
        return jsonify({"error": "密码错误"}), 401

    tmp_dir = tempfile.mkdtemp(prefix="zuoye-restore-")
    try:
        zip_path = os.path.join(tmp_dir, "backup.zip")
        file.save(zip_path)

        with zipfile.ZipFile(zip_path, "r") as zf:
            # 校验路径安全（防 zip slip）
            for name in zf.namelist():
                norm = os.path.normpath(name)
                if norm.startswith("..") or os.path.isabs(norm):
                    return jsonify({"error": "备份文件包含非法路径"}), 400
            if "backup-info.json" not in zf.namelist():
                return jsonify({"error": "不是有效的备份文件（缺少 backup-info.json）"}), 400
            info = json.loads(zf.read("backup-info.json"))
            extract_dir = os.path.join(tmp_dir, "extract")
            zf.extractall(extract_dir)

        new_db = os.path.join(extract_dir, "data", "tasks.db")
        if not os.path.exists(new_db):
            return jsonify({"error": "备份文件中缺少数据库文件"}), 400

        # 自动保留当前数据（保险）
        auto_backup_dir = os.path.join(os.path.dirname(DB_PATH), "backups")
        ts = datetime.now().strftime("%Y%m%d-%H%M%S")
        os.makedirs(auto_backup_dir, exist_ok=True)
        if os.path.exists(DB_PATH):
            shutil.copy2(DB_PATH, os.path.join(auto_backup_dir, f"pre-restore-{ts}.db"))
        if os.path.isdir(UPLOAD_DIR):
            dest_uploads = os.path.join(auto_backup_dir, f"pre-restore-{ts}-uploads")
            shutil.copytree(UPLOAD_DIR, dest_uploads)

        # 清空并恢复上传目录
        if os.path.isdir(UPLOAD_DIR):
            for f in os.listdir(UPLOAD_DIR):
                fp = os.path.join(UPLOAD_DIR, f)
                if os.path.isfile(fp):
                    os.remove(fp)
        else:
            os.makedirs(UPLOAD_DIR, exist_ok=True)
        src_uploads = os.path.join(extract_dir, "uploads")
        if os.path.isdir(src_uploads):
            for f in os.listdir(src_uploads):
                shutil.copy2(os.path.join(src_uploads, f), os.path.join(UPLOAD_DIR, f))

        # 替换数据库（含 WAL/SHM 残留一并清理）
        for suffix in ("", "-wal", "-shm"):
            p = DB_PATH + suffix
            if os.path.exists(p):
                os.remove(p)
        shutil.copy2(new_db, DB_PATH)

        stats = info.get("stats", {})
        write_log("数据恢复", f"恢复自 {info.get('created_at', '')} 的备份（任务 {stats.get('tasks', '?')} 个）")
        return jsonify({"ok": True, "info": info})
    except Exception as e:
        return jsonify({"error": f"恢复失败: {e}"}), 500
    finally:
        shutil.rmtree(tmp_dir, ignore_errors=True)


# ==================== API: 操作日志 ====================
@app.route("/api/admin/logs", methods=["GET"])
@login_required
def api_admin_logs():
    """查询操作日志，支持分页和筛选"""
    page = request.args.get("page", 1, type=int)
    per_page = request.args.get("per_page", 50, type=int)
    action = request.args.get("action", "")
    date_from = request.args.get("from", "")
    date_to = request.args.get("to", "")

    query = "SELECT id, username, action, detail, ip, user_agent, created_at FROM activity_logs WHERE 1=1"
    params = []

    if action:
        query += " AND action = ?"
        params.append(action)
    if date_from:
        query += " AND created_at >= ?"
        params.append(date_from)
    if date_to:
        query += " AND created_at <= ?"
        params.append(date_to + " 23:59:59")

    conn = get_db()
    # 总数
    count = conn.execute(
        f"SELECT COUNT(*) as cnt FROM activity_logs WHERE 1=1" +
        (f" AND action = ?" if action else "") +
        (f" AND created_at >= ?" if date_from else "") +
        (f" AND created_at <= ?" if date_to else ""),
        params,
    ).fetchone()["cnt"]

    # 分页
    offset = (page - 1) * per_page
    rows = conn.execute(
        query + " ORDER BY id DESC LIMIT ? OFFSET ?",
        params + [per_page, offset],
    ).fetchall()
    conn.close()

    # 获取所有不重复的操作类型（用于筛选下拉）
    conn2 = get_db()
    actions = conn2.execute(
        "SELECT DISTINCT action FROM activity_logs ORDER BY action"
    ).fetchall()
    conn2.close()

    # 解析设备类型
    logs = []
    for r in rows:
        ua = r["user_agent"] or ""
        device = "未知"
        if "Mobile" in ua or "Android" in ua:
            device = "手机"
        elif "iPad" in ua or "Tablet" in ua:
            device = "平板"
        elif "Windows" in ua:
            device = "电脑"
        elif "Mac" in ua:
            device = "电脑"
        elif "Linux" in ua:
            device = "电脑"

        # 提取浏览器
        browser = ""
        if "Chrome" in ua and "Edg" not in ua:
            browser = "Chrome"
        elif "Edg" in ua:
            browser = "Edge"
        elif "Firefox" in ua:
            browser = "Firefox"
        elif "Safari" in ua and "Chrome" not in ua:
            browser = "Safari"

        logs.append({
            "id": r["id"],
            "username": r["username"],
            "action": r["action"],
            "detail": r["detail"],
            "ip": r["ip"],
            "device": f"{device}{'/'+browser if browser else ''}",
            "created_at": r["created_at"],
        })

    return jsonify({
        "logs": logs,
        "total": count,
        "page": page,
        "per_page": per_page,
        "total_pages": max(1, -(-count // per_page)),
        "actions": [a["action"] for a in actions],
    })
@app.route("/api/admin/records", methods=["GET"])
@login_required
def api_admin_records():
    """按学科+日期汇总：返回每天每科的完成情况"""
    date_from = request.args.get("from", "2026-07-01")
    date_to = request.args.get("to", "2026-08-31")
    subject_id = request.args.get("subject", "")

    conn = get_db()
    query = """
        SELECT task_date, subject_id,
               COUNT(*) as total,
               SUM(completed) as done
        FROM tasks
        WHERE task_date BETWEEN ? AND ?
    """
    params = [date_from, date_to]

    if subject_id:
        query += " AND subject_id = ?"
        params.append(subject_id)

    query += " GROUP BY task_date, subject_id ORDER BY task_date, subject_id"
    rows = conn.execute(query, params).fetchall()

    result = {}
    for r in rows:
        d = r["task_date"]
        if d not in result:
            result[d] = {}
        result[d][r["subject_id"]] = {
            "total": r["total"],
            "done": r["done"],
            "rate": round(r["done"] / r["total"] * 100) if r["total"] > 0 else 0
        }
    conn.close()

    output = [{"date": d, "subjects": subs} for d, subs in sorted(result.items())]
    return jsonify({"records": output, "subjects": get_subjects()})


@app.route("/api/admin/subject-detail", methods=["GET"])
@login_required
def api_admin_subject_detail():
    """获取某学科的每日任务详情（含照片），用于学科筛选后的详细视图"""
    date_from = request.args.get("from", "2026-07-01")
    date_to = request.args.get("to", "2026-08-31")
    subject_id = request.args.get("subject", "")

    if not subject_id:
        return jsonify({"error": "缺少学科参数"}), 400

    conn = get_db()
    rows = conn.execute(
        """SELECT id, subject_id, task_name, task_date,
                  completed, image_path, created_at
           FROM tasks
           WHERE task_date BETWEEN ? AND ?
             AND subject_id = ?
           ORDER BY task_date, created_at""",
        [date_from, date_to, subject_id],
    ).fetchall()

    # 按日期分组
    result = {}
    for t in rows:
        d = t["task_date"]
        if d not in result:
            result[d] = {"date": d, "total": 0, "done": 0, "tasks": [], "photos": []}
        result[d]["total"] += 1
        if t["completed"]:
            result[d]["done"] += 1
        result[d]["tasks"].append({
            "id": t["id"],
            "name": t["task_name"],
            "completed": bool(t["completed"]),
            "image_path": t["image_path"],
        })

    # 批量获取图片（用于 photos 汇总和 task.images）
    all_task_ids = [t["id"] for t in rows]
    if all_task_ids:
        ph = ",".join("?" * len(all_task_ids))
        img_rows = conn.execute(
            f"SELECT task_id, image_path "
            f"FROM task_images WHERE task_id IN ({ph}) ORDER BY task_id, id",
            all_task_ids,
        ).fetchall()

        img_map = {}
        for r in img_rows:
            img_map.setdefault(r["task_id"], []).append(r["image_path"])
        for d in result.values():
            for task in d["tasks"]:
                task["images"] = img_map.get(task["id"], [])

        # photos 汇总
        for r in img_rows:
            for d in result.values():
                if any(t["id"] == r["task_id"] for t in d["tasks"]):
                    # find task name
                    tname = next((t["name"] for t in d["tasks"] if t["id"] == r["task_id"]), "")
                    d["photos"].append({
                        "task_id": r["task_id"],
                        "task_name": tname,
                        "image_path": r["image_path"],
                    })
                    break
    else:
        for d in result.values():
            for task in d["tasks"]:
                task["images"] = []
    conn.close()

    # 按日期排序输出
    output = []
    for d in sorted(result.keys()):
        day = result[d]
        day["rate"] = round(day["done"] / day["total"] * 100) if day["total"] > 0 else 0
        output.append(day)

    # 整体统计
    total_tasks = sum(d["total"] for d in output)
    total_done = sum(d["done"] for d in output)
    total_days = len(output)
    overall_rate = round(total_done / total_tasks * 100) if total_tasks > 0 else 0

    return jsonify({
        "subject_id": subject_id,
        "days": output,
        "summary": {
            "total_tasks": total_tasks,
            "total_done": total_done,
            "total_days": total_days,
            "overall_rate": overall_rate,
        },
    })


@app.route("/api/admin/date-detail", methods=["GET"])
@login_required
def api_admin_date_detail():
    """获取某天某学科的任务详情（含照片）"""
    task_date = request.args.get("date", "")
    subject_id = request.args.get("subject", "")
    if not task_date:
        return jsonify({"error": "缺少日期参数"}), 400

    conn = get_db()
    query = "SELECT * FROM tasks WHERE task_date = ?"
    params = [task_date]
    if subject_id:
        query += " AND subject_id = ?"
        params.append(subject_id)
    query += " ORDER BY subject_id, created_at"

    rows = conn.execute(query, params).fetchall()
    tasks = [dict(r) for r in rows]

    # 批量获取图片
    if tasks:
        task_ids = [t["id"] for t in tasks]
        ph = ",".join("?" * len(task_ids))
        img_rows = conn.execute(
            f"SELECT task_id, image_path FROM task_images WHERE task_id IN ({ph}) ORDER BY id",
            task_ids,
        ).fetchall()
        img_map = {}
        for r in img_rows:
            img_map.setdefault(r["task_id"], []).append(r["image_path"])
        for t in tasks:
            t["images"] = img_map.get(t["id"], [])

    conn.close()
    return jsonify(tasks)


@app.route("/api/admin/subject-stats", methods=["GET"])
@login_required
def api_admin_subject_stats():
    """各学科整体统计"""
    date_from = request.args.get("from", "2026-07-01")
    date_to = request.args.get("to", "2026-08-31")

    conn = get_db()
    rows = conn.execute("""
        SELECT subject_id,
               COUNT(*) as total,
               SUM(completed) as done,
               COUNT(DISTINCT task_date) as days
        FROM tasks
        WHERE task_date BETWEEN ? AND ?
        GROUP BY subject_id
        ORDER BY subject_id
    """, [date_from, date_to]).fetchall()
    conn.close()

    subjects = get_subjects()
    subj_map = {s["id"]: s for s in subjects}

    result = []
    for r in rows:
        sid = r["subject_id"]
        info = subj_map.get(sid, {"name": sid, "icon": "📝", "color": "#999"})
        result.append({
            "subject_id": sid,
            "name": info["name"],
            "icon": info["icon"],
            "color": info["color"],
            "total": r["total"],
            "done": r["done"],
            "days": r["days"],
            "rate": round(r["done"] / r["total"] * 100) if r["total"] > 0 else 0
        })
    return jsonify(result)


# ==================== API: 照片相册 ====================
@app.route("/api/photos", methods=["GET"])
@login_required
def api_photos():
    """返回所有带照片的任务，可按月份筛选"""
    month = request.args.get("month", "")
    conn = get_db()

    base_query = """
        SELECT ti.id, ti.task_id, ti.image_path,
               t.subject_id, t.task_name, t.task_date, t.completed
        FROM task_images ti
        JOIN tasks t ON t.id = ti.task_id
    """
    if month:
        rows = conn.execute(
            base_query + " WHERE t.task_date LIKE ? ORDER BY t.task_date DESC, t.subject_id, ti.id",
            (month + "%",),
        ).fetchall()
    else:
        rows = conn.execute(
            base_query + " ORDER BY t.task_date DESC, t.subject_id, ti.id",
        ).fetchall()
    conn.close()
    return jsonify([dict(r) for r in rows])


# ==================== API: 统计 ====================
@app.route("/api/stats", methods=["GET"])
def api_stats():
    """返回某月或某周的统计数据"""
    month = request.args.get("month", datetime.now().strftime("%Y-%m"))
    conn = get_db()
    rows = conn.execute(
        "SELECT task_date, SUM(completed) as done, COUNT(*) as total "
        "FROM tasks WHERE task_date LIKE ? GROUP BY task_date ORDER BY task_date",
        (month + "%",),
    ).fetchall()
    conn.close()
    return jsonify([dict(r) for r in rows])


if __name__ == "__main__":
    init_db()
    import os
    debug_mode = os.environ.get("FLASK_DEBUG", "0") == "1"
    if debug_mode:
        app.run(host="0.0.0.0", port=5000, debug=True)
    else:
        from waitress import serve
        print("Server started: http://localhost:5000")
        serve(app, host="0.0.0.0", port=5000)
