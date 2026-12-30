import os
import threading
import time
from urllib.parse import unquote

from flask import Flask, jsonify
from flask_login import LoginManager
from flask_socketio import SocketIO
from flask_sqlalchemy import SQLAlchemy

db = SQLAlchemy()
login_manager = LoginManager()
login_manager.login_view = "auth.login"
login_manager.login_message = "请先登录后再访问该页面"
login_manager.session_protection = "basic"

socketio = SocketIO(
    async_mode="threading",
    cors_allowed_origins="*",
    logger=False,
    engineio_logger=False,
    ping_interval=25,
    ping_timeout=60,
    max_http_buffer_size=1_000_000,
)


def _background_sweeper(app):
    """定期回收超时会话（含长期脱离页面的孤立会话）。"""
    from .ssh_service import session_manager

    def loop():
        while True:
            time.sleep(30)
            try:
                with app.app_context():
                    session_manager.sweep(
                        app.config.get("SSH_MAX_SESSION_SECONDS", 0),
                        app.config.get("SSH_DETACH_TIMEOUT", 0),
                    )
            except Exception:  # noqa: BLE001
                pass

    threading.Thread(target=loop, daemon=True).start()


def create_app():
    from .config import DATA_DIR, Config

    os.makedirs(DATA_DIR, exist_ok=True)
    os.environ.setdefault("KNOWN_HOSTS_PATH", Config.KNOWN_HOSTS_PATH)

    app = Flask(__name__)
    app.config.from_object(Config)
    app.jinja_env.globals.update(app_name="SSH 在线运维平台")

    db.init_app(app)
    login_manager.init_app(app)
    socketio.init_app(app)

    @login_manager.user_loader
    def load_user(user_id):  # pragma: no cover - 延迟导入避免循环依赖
        from .models import User

        return db.session.get(User, int(user_id))

    from . import sockets  # noqa: F401  注册 socketio 事件
    from .auth import auth_bp
    from .files import files_bp
    from .views import main_bp
    from .models import ensure_default_admin, ensure_schema_patches, seed_builtin_commands

    # 限制单次上传体积（拖拽上传多个文件时受此约束）
    app.config["MAX_CONTENT_LENGTH"] = Config.FILE_MAX_UPLOAD_MB * 1024 * 1024

    app.register_blueprint(auth_bp)
    app.register_blueprint(main_bp)
    app.register_blueprint(files_bp)

    @app.errorhandler(413)
    def _upload_too_large(error):  # pragma: no cover - 仅上传超限触发
        return jsonify({"ok": False,
                        "message": f"上传内容超过限制（{Config.FILE_MAX_UPLOAD_MB}MB），请分批上传"}), 413

    with app.app_context():
        db.create_all()
        ensure_schema_patches()
        ensure_default_admin()
        seed_builtin_commands()

    # ---------- SSO：信任统一网关注入的 X-Auth-User / X-Auth-Role ----------
    # 仅当 SSO_HEADER_AUTH=1 时生效；网关头由 Caddy forward_auth 校验后复制过来。
    from flask import request as _req
    from flask_login import current_user as _cu, login_user as _login_user

    @app.before_request
    def _sso_header_login():
        if os.environ.get("SSO_HEADER_AUTH") != "1":
            return None
        # 工作台把用户名 percent-encode 后放进请求头（兼容中文用户名），这里还原
        username = unquote(_req.headers.get("X-Auth-User") or "").strip()
        if not username:
            return None
        from .models import User, ROLE_ADMIN, ROLE_USER

        # 角色只在网关头明确给了 admin/user 时才同步；缺省时保持原角色，避免误降权
        role_header = (_req.headers.get("X-Auth-Role") or "").strip().lower()
        role = ROLE_ADMIN if role_header == "admin" else (ROLE_USER if role_header == "user" else None)
        # 已登录且就是同一用户：仍要按网关角色核对一次，避免改角色后一直沿用旧权限
        if _cu.is_authenticated and _cu.username == username:
            if role is not None and _cu.role != role:
                _cu.role = role
                db.session.commit()
            return None
        user = User.query.filter_by(username=username).first()
        if user is None:
            user = User(username=username, role=role or ROLE_USER, active=True, remark="SSO 网关自动创建")
            user.set_password(os.urandom(24).hex())
            db.session.add(user)
            db.session.commit()
        elif (role is not None and user.role != role) or not user.active:
            if role is not None:
                user.role = role
            user.active = True
            db.session.commit()
        _login_user(user)
        return None

    _background_sweeper(app)
    return app
