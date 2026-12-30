"""
初中英语单词背诵系统 - Flask 后端
数据库: SQLite
"""

import os
import sqlite3
import json
from datetime import datetime
from flask import Flask, request, jsonify, g, send_from_directory

app = Flask(__name__, static_folder='static', static_url_path='')

# 数据库路径（通过环境变量配置，Docker 挂载到 /app/data）
DB_DIR = os.environ.get('DB_DIR', os.path.join(os.path.dirname(__file__), 'data'))
DB_PATH = os.path.join(DB_DIR, 'danci.db')


def get_db():
    """获取数据库连接"""
    if 'db' not in g:
        os.makedirs(DB_DIR, exist_ok=True)
        g.db = sqlite3.connect(DB_PATH)
        g.db.row_factory = sqlite3.Row
        g.db.execute("PRAGMA journal_mode=WAL")
        g.db.execute("PRAGMA foreign_keys=ON")
    return g.db


@app.teardown_appcontext
def close_db(exception):
    db = g.pop('db', None)
    if db is not None:
        db.close()


def init_db():
    """初始化数据库表结构"""
    db = get_db()
    db.executescript("""
        CREATE TABLE IF NOT EXISTS words (
            id INTEGER PRIMARY KEY AUTOINCREMENT,
            en TEXT NOT NULL UNIQUE,
            cn TEXT NOT NULL,
            phonetic TEXT DEFAULT '',
            example TEXT DEFAULT '',
            grade TEXT DEFAULT '未分类',
            pos TEXT DEFAULT '',
            created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP
        );
    """)
    # 迁移：旧表可能缺少 pos 列
    try:
        db.execute("ALTER TABLE words ADD COLUMN pos TEXT DEFAULT ''")
    except Exception:
        pass  # 列已存在
    # 迁移：progress 表可能缺少 correct_count 列
    try:
        db.execute("ALTER TABLE progress ADD COLUMN correct_count INTEGER DEFAULT 0")
    except Exception:
        pass  # 列已存在
    db.executescript("""
        CREATE TABLE IF NOT EXISTS progress (
            id INTEGER PRIMARY KEY AUTOINCREMENT,
            word_id INTEGER NOT NULL UNIQUE,
            mastered INTEGER DEFAULT 0,
            correct_count INTEGER DEFAULT 0,
            updated_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
            FOREIGN KEY (word_id) REFERENCES words(id) ON DELETE CASCADE
        );

        CREATE TABLE IF NOT EXISTS errors (
            id INTEGER PRIMARY KEY AUTOINCREMENT,
            word_id INTEGER NOT NULL,
            created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
            FOREIGN KEY (word_id) REFERENCES words(id) ON DELETE CASCADE
        );

        CREATE TABLE IF NOT EXISTS activity_logs (
            id INTEGER PRIMARY KEY AUTOINCREMENT,
            ip_address TEXT DEFAULT '',
            user_agent TEXT DEFAULT '',
            device_info TEXT DEFAULT '',
            action TEXT NOT NULL,
            details TEXT DEFAULT '',
            created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP
        );
    """)
    db.commit()


def log_activity(action, details=''):
    """记录用户操作日志"""
    import re
    db = get_db()
    ip = request.headers.get('X-Forwarded-For', request.remote_addr) or 'unknown'
    # 取第一个IP（X-Forwarded-For 可能包含代理链）
    ip = ip.split(',')[0].strip()
    ua = request.headers.get('User-Agent', '')[:300]
    # 从 User-Agent 提取设备信息
    device = 'Desktop'
    ua_lower = ua.lower()
    if 'mobile' in ua_lower or 'android' in ua_lower or 'iphone' in ua_lower:
        device = 'Mobile'
    elif 'ipad' in ua_lower or 'tablet' in ua_lower:
        device = 'Tablet'
    # 提取浏览器
    browser = ''
    if 'edg/' in ua_lower: browser = 'Edge'
    elif 'chrome/' in ua_lower: browser = 'Chrome'
    elif 'safari/' in ua_lower and 'chrome' not in ua_lower: browser = 'Safari'
    elif 'firefox/' in ua_lower: browser = 'Firefox'
    # 提取操作系统
    os_name = ''
    if 'windows' in ua_lower: os_name = 'Windows'
    elif 'mac os' in ua_lower: os_name = 'macOS'
    elif 'linux' in ua_lower: os_name = 'Linux'
    elif 'android' in ua_lower: os_name = 'Android'
    elif 'iphone' in ua_lower or 'ipad' in ua_lower: os_name = 'iOS'
    device_info = f'{device} / {os_name} / {browser}'.strip(' /').rstrip(' /')
    db.execute(
        "INSERT INTO activity_logs (ip_address, user_agent, device_info, action, details, created_at) VALUES (?, ?, ?, ?, ?, ?)",
        (ip, ua, device_info, action, details, datetime.now().strftime('%Y-%m-%d %H:%M:%S'))
    )
    db.commit()


def seed_default_words():
    """导入默认词库"""
    from seed_data import DEFAULT_WORDS
    db = get_db()
    existing = db.execute("SELECT COUNT(*) FROM words").fetchone()[0]
    if existing > 0:
        return  # 已有数据，跳过

    for w in DEFAULT_WORDS:
        try:
            db.execute(
                "INSERT OR IGNORE INTO words (en, cn, phonetic, example, grade, pos) VALUES (?, ?, ?, ?, ?, ?)",
                (w['en'], w['cn'], w.get('phonetic', ''), w.get('example', ''), w.get('grade', ''), w.get('pos', ''))
            )
        except Exception:
            pass
    db.commit()


# ==================== API 路由 ====================

@app.route('/api/stats')
def get_stats():
    """获取统计信息"""
    db = get_db()
    total = db.execute("SELECT COUNT(*) FROM words").fetchone()[0]
    mastered = db.execute("SELECT COUNT(*) FROM progress WHERE mastered=1").fetchone()[0]
    error_count = db.execute("SELECT COUNT(*) FROM errors").fetchone()[0]
    total_correct = db.execute("SELECT COALESCE(SUM(correct_count),0) FROM progress").fetchone()[0]
    grades = db.execute("SELECT DISTINCT grade FROM words ORDER BY grade").fetchall()
    log_activity('查看统计')
    return jsonify({
        'total': total,
        'mastered': mastered,
        'errors': error_count,
        'total_correct': total_correct,
        'grades': [g['grade'] for g in grades]
    })


@app.route('/api/words')
def get_words():
    """获取单词列表，支持搜索和筛选"""
    db = get_db()
    search = request.args.get('search', '').strip()
    grade = request.args.get('grade', '').strip()
    page = int(request.args.get('page', 1))
    per_page = int(request.args.get('per_page', 500))

    query = """
        SELECT w.*, 
               COALESCE(p.mastered, 0) as mastered,
               COALESCE(p.correct_count, 0) as correct_count,
               CASE WHEN e.id IS NOT NULL THEN 1 ELSE 0 END as in_errors
        FROM words w
        LEFT JOIN progress p ON w.id = p.word_id
        LEFT JOIN errors e ON w.id = e.word_id
        WHERE 1=1
    """
    params = []

    if search:
        query += " AND (w.en LIKE ? OR w.cn LIKE ?)"
        like = f"%{search}%"
        params.extend([like, like])

    if grade:
        query += " AND w.grade = ?"
        params.append(grade)

    query += " ORDER BY w.grade, w.id"

    # 分页
    total = db.execute(f"SELECT COUNT(*) FROM ({query})", params).fetchone()[0]
    offset = (page - 1) * per_page
    query += " LIMIT ? OFFSET ?"
    params.extend([per_page, offset])

    words = db.execute(query, params).fetchall()
    return jsonify({
        'words': [dict(w) for w in words],
        'total': total,
        'page': page,
        'per_page': per_page,
        'total_pages': (total + per_page - 1) // per_page if total > 0 else 1
    })


@app.route('/api/words', methods=['POST'])
def add_word():
    """添加新单词"""
    db = get_db()
    data = request.get_json()
    if not data:
        return jsonify({'error': '无效的JSON数据'}), 400

    en = data.get('en', '').strip()
    cn = data.get('cn', '').strip()
    if not en or not cn:
        return jsonify({'error': '英文单词和中文释义不能为空'}), 400

    # 检查重复
    existing = db.execute("SELECT id FROM words WHERE LOWER(en) = ?", (en.lower(),)).fetchone()
    if existing:
        return jsonify({'error': f'单词 "{en}" 已存在'}), 409

    cursor = db.execute(
        "INSERT INTO words (en, cn, phonetic, example, grade, pos) VALUES (?, ?, ?, ?, ?, ?)",
        (en, cn, data.get('phonetic', '').strip(), data.get('example', '').strip(), data.get('grade', '未分类'), data.get('pos', '').strip())
    )
    db.commit()
    new_id = cursor.lastrowid

    log_activity('添加单词', f'{en} ({cn})')
    return jsonify({
        'id': new_id,
        'en': en,
        'cn': cn,
        'phonetic': data.get('phonetic', '').strip(),
        'example': data.get('example', '').strip(),
        'grade': data.get('grade', '未分类'),
        'pos': data.get('pos', '').strip(),
        'mastered': 0,
        'in_errors': 0
    }), 201


@app.route('/api/words/<int:word_id>', methods=['DELETE'])
def delete_word(word_id):
    """删除单词"""
    db = get_db()
    word = db.execute("SELECT en FROM words WHERE id=?", (word_id,)).fetchone()
    if not word:
        return jsonify({'error': '单词不存在'}), 404

    db.execute("DELETE FROM words WHERE id=?", (word_id,))
    db.commit()
    log_activity('删除单词', word['en'])
    return jsonify({'message': f'已删除 "{word["en"]}"'})


@app.route('/api/words/<int:word_id>/progress', methods=['POST'])
def toggle_progress(word_id):
    """切换单词掌握状态"""
    db = get_db()
    word = db.execute("SELECT id, en FROM words WHERE id=?", (word_id,)).fetchone()
    if not word:
        return jsonify({'error': '单词不存在'}), 404

    progress = db.execute("SELECT mastered FROM progress WHERE word_id=?", (word_id,)).fetchone()

    if progress and progress['mastered']:
        db.execute("UPDATE progress SET mastered=0, updated_at=CURRENT_TIMESTAMP WHERE word_id=?", (word_id,))
        mastered = False
    else:
        db.execute(
            "INSERT INTO progress (word_id, mastered, updated_at) VALUES (?, 1, CURRENT_TIMESTAMP) "
            "ON CONFLICT(word_id) DO UPDATE SET mastered=1, updated_at=CURRENT_TIMESTAMP",
            (word_id,)
        )
        mastered = True

    db.commit()
    action = '标记掌握' if mastered else '取消掌握'
    log_activity(action, word['en'])
    return jsonify({'word_id': word_id, 'mastered': mastered, 'en': word['en']})


@app.route('/api/words/<int:word_id>/correct', methods=['POST'])
def record_correct(word_id):
    """记录单词答对，累积掌握次数"""
    db = get_db()
    word = db.execute("SELECT id, en FROM words WHERE id=?", (word_id,)).fetchone()
    if not word:
        return jsonify({'error': '单词不存在'}), 404

    db.execute("""
        INSERT INTO progress (word_id, mastered, correct_count, updated_at)
        VALUES (?, 1, 1, CURRENT_TIMESTAMP)
        ON CONFLICT(word_id) DO UPDATE SET
            mastered = 1,
            correct_count = correct_count + 1,
            updated_at = CURRENT_TIMESTAMP
    """, (word_id,))
    db.commit()

    row = db.execute("SELECT correct_count FROM progress WHERE word_id=?", (word_id,)).fetchone()
    log_activity('答对单词', word['en'])
    return jsonify({
        'word_id': word_id,
        'en': word['en'],
        'mastered': True,
        'correct_count': row['correct_count'] if row else 1
    })


# ==================== 错题本 API ====================

@app.route('/api/errors')
def get_errors():
    """获取错题列表"""
    db = get_db()
    errors = db.execute("""
        SELECT e.id as error_id, w.* 
        FROM errors e 
        JOIN words w ON e.word_id = w.id 
        ORDER BY w.grade, w.id
    """).fetchall()
    return jsonify({'errors': [dict(e) for e in errors]})


@app.route('/api/errors', methods=['POST'])
def add_error():
    """添加错题"""
    db = get_db()
    data = request.get_json()
    word_id = data.get('word_id')

    if not word_id:
        return jsonify({'error': '缺少word_id'}), 400

    existing = db.execute("SELECT id FROM errors WHERE word_id=?", (word_id,)).fetchone()
    if existing:
        return jsonify({'error': '该单词已在错题本中'}), 409

    db.execute("INSERT INTO errors (word_id) VALUES (?)", (word_id,))
    db.commit()
    word = db.execute("SELECT en FROM words WHERE id=?", (word_id,)).fetchone()
    log_activity('添加错题', word['en'] if word else f'ID:{word_id}')
    return jsonify({'message': '已添加到错题本'}), 201


@app.route('/api/errors', methods=['DELETE'])
def clear_errors():
    """清空错题本"""
    db = get_db()
    db.execute("DELETE FROM errors")
    db.commit()
    log_activity('清空错题本', '已清空所有错题')
    return jsonify({'message': '错题本已清空'})


@app.route('/api/errors/<int:error_id>', methods=['DELETE'])
def delete_error(error_id):
    """从错题本移除"""
    db = get_db()
    db.execute("DELETE FROM errors WHERE id=?", (error_id,))
    db.commit()
    return jsonify({'message': '已从错题本移除'})


# ==================== 批量导入 ====================

@app.route('/api/words/batch', methods=['POST'])
def batch_import():
    """批量导入单词"""
    db = get_db()
    data = request.get_json()
    words_list = data.get('words', [])

    if not words_list:
        return jsonify({'error': '单词列表为空'}), 400

    added = 0
    skipped = 0
    for w in words_list:
        en = w.get('en', '').strip()
        cn = w.get('cn', '').strip()
        if not en or not cn:
            continue
        try:
            db.execute(
                "INSERT OR IGNORE INTO words (en, cn, phonetic, example, grade, pos) VALUES (?, ?, ?, ?, ?, ?)",
                (en, cn, w.get('phonetic', ''), w.get('example', ''), w.get('grade', '未分类'), w.get('pos', ''))
            )
            if db.total_changes > 0:
                added += 1
            else:
                skipped += 1
        except Exception:
            skipped += 1

    db.commit()
    return jsonify({'added': added, 'skipped': skipped})


# ==================== 前端页面 ====================

@app.route('/')
def index():
    return send_from_directory(app.static_folder, 'index.html')


@app.route('/health')
def health():
    """健康检查"""
    return jsonify({'status': 'ok', 'time': datetime.now().isoformat()})


# ==================== 系统重置 ====================

RESET_PASSWORD = '24752475'


@app.route('/api/reset', methods=['POST'])
def reset_system():
    """重置所有学习进度：清空掌握记录、累计答对、错题本"""
    data = request.get_json()
    pwd = data.get('password', '')
    if pwd != RESET_PASSWORD:
        return jsonify({'error': '密码错误'}), 403

    db = get_db()
    db.execute("DELETE FROM progress")
    db.execute("DELETE FROM errors")
    db.commit()
    log_activity('系统重置', '重置所有学习进度和错题')
    return jsonify({'message': '系统已重置，所有学习进度已清零'})


# ==================== 活动日志 API ====================

@app.route('/api/logs')
def get_logs():
    """获取操作日志，支持分页和筛选"""
    db = get_db()
    page = int(request.args.get('page', 1))
    per_page = int(request.args.get('per_page', 50))
    action = request.args.get('action', '').strip()
    ip = request.args.get('ip', '').strip()

    query = "SELECT * FROM activity_logs WHERE 1=1"
    count_query = "SELECT COUNT(*) FROM activity_logs WHERE 1=1"
    params = []

    if action:
        query += " AND action = ?"
        count_query += " AND action = ?"
        params.append(action)

    if ip:
        query += " AND ip_address LIKE ?"
        count_query += " AND ip_address LIKE ?"
        params.append(f"%{ip}%")

    total = db.execute(count_query, params).fetchone()[0]
    offset = (page - 1) * per_page
    query += " ORDER BY id DESC LIMIT ? OFFSET ?"
    params.extend([per_page, offset])

    logs = db.execute(query, params).fetchall()
    return jsonify({
        'logs': [dict(l) for l in logs],
        'total': total,
        'page': page,
        'per_page': per_page,
        'total_pages': (total + per_page - 1) // per_page if total > 0 else 1
    })


@app.route('/api/logs/actions')
def get_log_actions():
    """获取所有操作类型，用于筛选下拉"""
    db = get_db()
    actions = db.execute("SELECT DISTINCT action FROM activity_logs ORDER BY action").fetchall()
    return jsonify({'actions': [a['action'] for a in actions]})


@app.route('/api/logs', methods=['DELETE'])
def clear_logs():
    """清空日志（需要管理员密码）"""
    data = request.get_json()
    pwd = data.get('password', '')
    if pwd != RESET_PASSWORD:
        return jsonify({'error': '密码错误'}), 403
    db = get_db()
    db.execute("DELETE FROM activity_logs")
    db.commit()
    return jsonify({'message': '日志已清空'})


# ==================== 启动 ====================

if __name__ == '__main__':
    with app.app_context():
        # 导入词库数据
        import sys
        sys.path.insert(0, os.path.dirname(__file__))
        import seed_data
        init_db()
        seed_default_words()
    port = int(os.environ.get('PORT', 5000))
    app.run(host='0.0.0.0', port=port, debug=False)
