"""
报价单管理系统 - Flask应用
"""
from flask import Flask, render_template, redirect, url_for, request, flash, jsonify, make_response
from flask_sqlalchemy import SQLAlchemy
from flask_login import LoginManager, UserMixin, login_user, login_required, logout_user, current_user
from flask_bcrypt import Bcrypt
from datetime import datetime
from io import BytesIO
from urllib.parse import quote as url_quote, unquote as url_unquote
from docx import Document
from docx.shared import Pt, Cm, Inches
from docx.enum.text import WD_ALIGN_PARAGRAPH
from docx.enum.table import WD_TABLE_ALIGNMENT
from docx.oxml.ns import qn
from docx.oxml import OxmlElement
import os
import csv
import json
from openpyxl import Workbook
from openpyxl.styles import Font, Alignment, PatternFill, Border, Side

# 数据库路径：Docker 环境下使用 /app/data/，本地开发使用 instance/
import os as _os
_db_dir = _os.environ.get('DB_DIR', _os.path.join(_os.path.dirname(_os.path.abspath(__file__)), 'instance'))
_os.makedirs(_db_dir, exist_ok=True)
_db_path = _os.path.join(_db_dir, 'quote_system.db')

app = Flask(__name__)
app.config['SECRET_KEY'] = 'your-secret-key-change-in-production'
app.config['SQLALCHEMY_DATABASE_URI'] = f'sqlite:///{_db_path}'
app.config['SQLALCHEMY_TRACK_MODIFICATIONS'] = False

db = SQLAlchemy(app)
bcrypt = Bcrypt(app)
login_manager = LoginManager(app)
login_manager.login_view = 'login'

# ============ 权限装饰器 ============
from functools import wraps

def admin_required(f):
    """管理员权限装饰器"""
    @wraps(f)
    def decorated_function(*args, **kwargs):
        if not current_user.is_authenticated:
            return redirect(url_for('login'))
        if current_user.role != 'admin':
            flash('只有管理员才能访问此功能', 'error')
            return redirect(url_for('dashboard'))
        return f(*args, **kwargs)
    return decorated_function

# ============ 数据模型 ============

class User(UserMixin, db.Model):
    id = db.Column(db.Integer, primary_key=True)
    username = db.Column(db.String(80), unique=True, nullable=False)
    password_hash = db.Column(db.String(120), nullable=False)
    role = db.Column(db.String(20), default='user')  # admin, user
    default_template_id = db.Column(db.Integer, nullable=True)  # 个人默认模板ID
    created_at = db.Column(db.DateTime, default=datetime.utcnow)

class UserLoginLog(db.Model):
    """用户登录日志"""
    id = db.Column(db.Integer, primary_key=True)
    user_id = db.Column(db.Integer, db.ForeignKey('user.id'))
    username = db.Column(db.String(80), nullable=False)  # 记录登录时的用户名
    ip_address = db.Column(db.String(50))  # IP地址
    user_agent = db.Column(db.String(500))  # 浏览器信息
    login_time = db.Column(db.DateTime, default=datetime.utcnow)
    status = db.Column(db.String(20), default='success')  # success, failed
    fail_reason = db.Column(db.String(200))  # 失败原因

    user = db.relationship('User', foreign_keys=[user_id])

class Template(db.Model):
    """报价单模板 - 每个用户拥有自己的模板"""
    id = db.Column(db.Integer, primary_key=True)
    name = db.Column(db.String(200), nullable=False)
    company_name = db.Column(db.String(200))
    company_address = db.Column(db.Text)
    company_phone = db.Column(db.String(50))
    company_email = db.Column(db.String(100))
    company_bank = db.Column(db.String(200))
    company_account = db.Column(db.String(100))
    default_salesperson = db.Column(db.String(100))  # 默认报价人
    owner_id = db.Column(db.Integer, db.ForeignKey('user.id'), nullable=True)  # 模板所有者
    created_at = db.Column(db.DateTime, default=datetime.utcnow)
    updated_at = db.Column(db.DateTime, default=datetime.utcnow, onupdate=datetime.utcnow)

    owner = db.relationship('User', foreign_keys=[owner_id])

class Quote(db.Model):
    """报价单"""
    id = db.Column(db.Integer, primary_key=True)
    quote_number = db.Column(db.String(50), unique=True, nullable=False)
    template_id = db.Column(db.Integer, db.ForeignKey('template.id'))
    customer_name = db.Column(db.String(200))
    customer_company = db.Column(db.String(200))
    customer_phone = db.Column(db.String(50))
    customer_email = db.Column(db.String(100))
    customer_address = db.Column(db.Text)

    # 金额相关
    subtotal = db.Column(db.Float, default=0)  # 明细金额合计
    price_includes_tax = db.Column(db.Boolean, default=True)  # 明细价格是否含税
    tax_rate = db.Column(db.Float, default=0)
    tax_amount = db.Column(db.Float, default=0)
    total_amount = db.Column(db.Float, default=0)

    # 备注
    notes = db.Column(db.Text)
    valid_days = db.Column(db.Integer, default=30)

    # 报价人
    salesperson = db.Column(db.String(100))
    salesperson_phone = db.Column(db.String(50))  # 报价人电话
    salesperson_email = db.Column(db.String(100))  # 报价人邮箱

    status = db.Column(db.String(20), default='draft')  # draft, sent, confirmed

    created_by = db.Column(db.Integer, db.ForeignKey('user.id'))
    created_at = db.Column(db.DateTime, default=datetime.utcnow)
    updated_at = db.Column(db.DateTime, default=datetime.utcnow, onupdate=datetime.utcnow)

    # 关系定义
    items = db.relationship('QuoteItem', backref='quote', lazy=True, cascade='all, delete-orphan')
    creator = db.relationship('User', foreign_keys=[created_by])

class QuoteItem(db.Model):
    """报价单项"""
    id = db.Column(db.Integer, primary_key=True)
    quote_id = db.Column(db.Integer, db.ForeignKey('quote.id'), nullable=False)
    item_no = db.Column(db.Integer, nullable=False)
    category = db.Column(db.String(100))  # 产品类别/大类
    product_name = db.Column(db.String(200))  # 产品名称
    product_params = db.Column(db.String(500))  # 产品参数
    description = db.Column(db.String(500), nullable=False)
    specification = db.Column(db.String(500))
    unit = db.Column(db.String(20), default='项')
    quantity = db.Column(db.Float, default=1)
    unit_price = db.Column(db.Float, default=0)
    amount = db.Column(db.Float, default=0)
    
    def calculate_amount(self):
        self.amount = self.quantity * self.unit_price
        return self.amount

@login_manager.user_loader
def load_user(user_id):
    return User.query.get(int(user_id))


# ============ SSO：信任统一网关注入的 X-Auth-User / X-Auth-Role ============
# 仅当环境变量 SSO_HEADER_AUTH=1 时生效；未经网关直接访问时仍可用本地账号密码登录。
@app.before_request
def _sso_header_login():
    if os.environ.get("SSO_HEADER_AUTH") != "1":
        return None
    # 工作台把用户名 percent-encode 后放进请求头（兼容中文用户名），这里还原
    username = url_unquote(request.headers.get("X-Auth-User") or "").strip()
    if not username:
        return None
    # 角色只在网关头明确给了 admin/user 时才同步；缺省不乱改，避免把原管理员误降为普通用户
    role_header = (request.headers.get("X-Auth-Role") or "").strip().lower()
    role = role_header if role_header in ("admin", "user") else None
    # 已用本地会话登录：若就是同一个用户，仍要核对一次角色（网关头为准），不能直接跳过
    if current_user.is_authenticated and current_user.username == username:
        if role is not None and current_user.role != role:
            current_user.role = role
            db.session.commit()
        return None
    user = User.query.filter_by(username=username).first()
    if user is None:
        user = User(
            username=username,
            role=role or "user",
            password_hash=bcrypt.generate_password_hash(os.urandom(24).hex()).decode(),
        )
        db.session.add(user)
        db.session.commit()
    elif role is not None and user.role != role:
        user.role = role
        db.session.commit()
    elif role is None:
        app.logger.warning("SSO 请求缺少 X-Auth-Role（用户 %s），保持原角色 %s", username, user.role)
    login_user(user)
    return None

# ============ 路由 ============

@app.route('/')
def index():
    if current_user.is_authenticated:
        return redirect(url_for('dashboard'))
    return redirect(url_for('login'))

@app.route('/login', methods=['GET', 'POST'])
def login():
    if current_user.is_authenticated:
        return redirect(url_for('dashboard'))

    if request.method == 'POST':
        username = request.form.get('username')
        password = request.form.get('password')
        ip_address = request.remote_addr
        user_agent = request.headers.get('User-Agent', '')[:500]

        user = User.query.filter_by(username=username).first()

        if user and bcrypt.check_password_hash(user.password_hash, password):
            # 记录成功登录日志
            login_log = UserLoginLog(
                user_id=user.id,
                username=user.username,
                ip_address=ip_address,
                user_agent=user_agent,
                status='success'
            )
            db.session.add(login_log)
            db.session.commit()

            login_user(user)
            next_page = request.args.get('next')
            return redirect(next_page or url_for('dashboard'))
        else:
            # 记录失败登录日志
            login_log = UserLoginLog(
                username=username,
                ip_address=ip_address,
                user_agent=user_agent,
                status='failed',
                fail_reason='用户名或密码错误'
            )
            db.session.add(login_log)
            db.session.commit()

            flash('用户名或密码错误', 'error')

    return render_template('login.html')

@app.route('/logout')
@login_required
def logout():
    logout_user()
    return redirect(url_for('login'))

@app.route('/login-logs')
@login_required
def login_logs():
    """登录日志页面"""
    page = request.args.get('page', 1, type=int)
    per_page = 20
    status_filter = request.args.get('status', '')

    query = UserLoginLog.query

    # 普通用户只能看自己的登录日志，管理员可以看全部
    if current_user.role != 'admin':
        query = query.filter_by(user_id=current_user.id)

    if status_filter in ['success', 'failed']:
        query = query.filter_by(status=status_filter)

    query = query.order_by(UserLoginLog.login_time.desc())
    pagination = query.paginate(page=page, per_page=per_page, error_out=False)
    logs = pagination.items

    return render_template('login-logs.html', logs=logs,
                          pagination=pagination, status_filter=status_filter)

@app.route('/dashboard')
@login_required
def dashboard():
    # 普通用户只能看到自己创建的报价单和模板，管理员可以看到全部
    if current_user.role == 'admin':
        quote_count = Quote.query.count()
        recent_quotes = Quote.query.order_by(Quote.created_at.desc()).limit(10).all()
    else:
        quote_count = Quote.query.filter_by(created_by=current_user.id).count()
        recent_quotes = Quote.query.filter_by(created_by=current_user.id).order_by(Quote.created_at.desc()).limit(10).all()
    template_count = Template.query.filter_by(owner_id=current_user.id).count()
    return render_template('dashboard.html', 
                           quote_count=quote_count,
                           template_count=template_count,
                           recent_quotes=recent_quotes)

# ============ 模板管理 ============

@app.route('/templates')
@login_required
def template_list():
    """模板列表 - 管理员看所有模板，普通用户只看自己的"""
    if current_user.role == 'admin':
        templates = Template.query.order_by(Template.created_at.desc()).all()
    else:
        templates = Template.query.filter_by(owner_id=current_user.id).order_by(Template.created_at.desc()).all()
    return render_template('template-list.html', templates=templates)

@app.route('/templates/create', methods=['GET', 'POST'])
@login_required
def template_create():
    """创建模板 - 管理员可为任意用户创建"""
    if request.method == 'POST':
        # 管理员可以指定所有者，普通用户只能创建自己的
        if current_user.role == 'admin':
            owner_id = request.form.get('owner_id', type=int) or current_user.id
        else:
            owner_id = current_user.id

        template = Template(
            name=request.form.get('name'),
            company_name=request.form.get('company_name'),
            company_address=request.form.get('company_address'),
            company_phone=request.form.get('company_phone'),
            company_email=request.form.get('company_email'),
            company_bank=request.form.get('company_bank'),
            company_account=request.form.get('company_account'),
            default_salesperson=request.form.get('default_salesperson'),
            owner_id=owner_id
        )
        
        db.session.add(template)
        db.session.flush()  # 获取 template.id

        # 如果勾选了"设为默认模板"，更新模板所有者的默认模板
        if request.form.get('is_default') == 'on':
            owner_user = db.session.get(User, owner_id) if owner_id else current_user
            if owner_user:
                owner_user.default_template_id = template.id

        db.session.commit()
        flash('模板创建成功', 'success')
        return redirect(url_for('template_list'))
    
    # GET 请求时，管理员需要用户列表
    users = User.query.order_by(User.username).all() if current_user.role == 'admin' else None
    return render_template('template-edit.html', template=None, users=users)

@app.route('/templates/<int:id>/edit', methods=['GET', 'POST'])
@login_required
def template_edit(id):
    """编辑模板 - 管理员可编辑所有模板，普通用户只能编辑自己的"""
    if current_user.role == 'admin':
        template = Template.query.get_or_404(id)
    else:
        template = Template.query.filter_by(id=id, owner_id=current_user.id).first_or_404()
    
    if request.method == 'POST':
        template.name = request.form.get('name')
        template.company_name = request.form.get('company_name')
        template.company_address = request.form.get('company_address')
        template.company_phone = request.form.get('company_phone')
        template.company_email = request.form.get('company_email')
        template.company_bank = request.form.get('company_bank')
        template.company_account = request.form.get('company_account')
        template.default_salesperson = request.form.get('default_salesperson')

        # 管理员可以修改模板所有者
        if current_user.role == 'admin':
            new_owner_id = request.form.get('owner_id', type=int)
            if new_owner_id and new_owner_id != template.owner_id:
                template.owner_id = new_owner_id

        # 如果勾选了"设为默认模板"，更新模板所有者的默认模板
        if request.form.get('is_default') == 'on':
            owner_user = db.session.get(User, template.owner_id) if template.owner_id else current_user
            if owner_user:
                owner_user.default_template_id = template.id
        
        db.session.commit()
        flash('模板更新成功', 'success')
        return redirect(url_for('template_list'))
    
    users = User.query.order_by(User.username).all() if current_user.role == 'admin' else None
    return render_template('template-edit.html', template=template, users=users)

@app.route('/templates/<int:id>/set-default', methods=['POST'])
@login_required
def template_set_default(id):
    """设置用户的默认模板"""
    template = Template.query.filter_by(id=id, owner_id=current_user.id).first_or_404()
    current_user.default_template_id = template.id
    db.session.commit()
    flash(f'已将「{template.name}」设为默认模板', 'success')
    return redirect(url_for('template_list'))

@app.route('/templates/<int:id>/delete', methods=['POST'])
@login_required
def template_delete(id):
    """删除模板 - 管理员可删除所有模板，普通用户只能删除自己的"""
    if current_user.role == 'admin':
        template = Template.query.get_or_404(id)
    else:
        template = Template.query.filter_by(id=id, owner_id=current_user.id).first_or_404()
    
    # 检查是否有报价单使用此模板
    if Quote.query.filter_by(template_id=id).first():
        flash('有报价单正在使用此模板，无法删除', 'error')
        return redirect(url_for('template_list'))

    # 清除所有将此模板设为默认的用户设置
    users_with_default = User.query.filter_by(default_template_id=id).all()
    for u in users_with_default:
        u.default_template_id = None
    
    db.session.delete(template)
    db.session.commit()
    flash('模板已删除', 'success')
    return redirect(url_for('template_list'))

# ============ 报价单管理 ============

@app.route('/quotes')
@login_required
def quote_list():
    page = request.args.get('page', 1, type=int)
    per_page = 20
    status = request.args.get('status', '')
    
    query = Quote.query
    # 普通用户只能查看自己创建的报价单，管理员可以查看全部
    if current_user.role != 'admin':
        query = query.filter_by(created_by=current_user.id)
    if status:
        query = query.filter_by(status=status)
    
    pagination = query.order_by(Quote.created_at.desc()).paginate(
        page=page, per_page=per_page, error_out=False
    )
    quotes = pagination.items
    
    return render_template('quote-list.html', 
                           quotes=quotes,
                           pagination=pagination,
                           status=status)

@app.route('/quotes/create', methods=['GET', 'POST'])
@login_required
def quote_create():
    templates = Template.query.filter_by(owner_id=current_user.id).all()
    if not templates:
        flash('请先创建报价单模板', 'warning')
        return redirect(url_for('template_create'))
    
    # 生成报价单号
    today = datetime.now()
    count = Quote.query.filter(
        db.func.date(Quote.created_at) == today.date()
    ).count()
    quote_number = f"CMRC{today.strftime('%Y%m%d')}{str(count + 1).zfill(3)}"
    
    if request.method == 'POST':
        quote = Quote(
            quote_number=request.form.get('quote_number') or quote_number,
            template_id=request.form.get('template_id', type=int),
            customer_name=request.form.get('customer_name'),
            customer_company=request.form.get('customer_company'),
            customer_phone=request.form.get('customer_phone'),
            customer_email=request.form.get('customer_email'),
            customer_address=request.form.get('customer_address'),
            tax_rate=request.form.get('tax_rate', type=float, default=0),
            price_includes_tax=request.form.get('price_includes_tax') == 'on',
            notes=request.form.get('notes'),
            valid_days=request.form.get('valid_days', type=int, default=30),
            salesperson=request.form.get('salesperson'),
            salesperson_phone=request.form.get('salesperson_phone'),
            salesperson_email=request.form.get('salesperson_email'),
            status='draft',
            created_by=current_user.id
        )
        db.session.add(quote)
        db.session.flush()
        
        # 保存报价单项
        items = request.form.getlist('item_description')
        item_categories = request.form.getlist('item_category')
        item_product_names = request.form.getlist('item_product_name')
        item_product_params = request.form.getlist('item_product_params')
        specs = request.form.getlist('item_specification')
        units = request.form.getlist('item_unit')
        quantities = request.form.getlist('item_quantity')
        prices = request.form.getlist('item_price')
        
        subtotal = 0
        for i, desc in enumerate(items):
            if desc:
                item = QuoteItem(
                    quote_id=quote.id,
                    item_no=i + 1,
                    category=item_categories[i].strip() if i < len(item_categories) and item_categories[i].strip() else None,
                    product_name=item_product_names[i] if i < len(item_product_names) else '',
                    product_params=item_product_params[i] if i < len(item_product_params) else '',
                    description=desc,
                    specification=specs[i] if i < len(specs) else '',
                    unit=units[i] if i < len(units) else '项',
                    quantity=float(quantities[i]) if i < len(quantities) and quantities[i] else 1,
                    unit_price=float(prices[i]) if i < len(prices) and prices[i] else 0
                )
                item.calculate_amount()
                db.session.add(item)
                subtotal += item.amount
        
        quote.subtotal = subtotal
        # 根据是否含税计算税额和总价
        if quote.price_includes_tax:
            # 含税模式：明细价格是含税价，倒推税前金额
            if quote.tax_rate > 0:
                pretax_amount = subtotal / (1 + quote.tax_rate / 100)
                quote.tax_amount = subtotal - pretax_amount
            else:
                quote.tax_amount = 0
            quote.total_amount = subtotal
        else:
            # 不含税模式：明细价格是税前价，计算税额和含税总价
            quote.tax_amount = subtotal * (quote.tax_rate / 100)
            quote.total_amount = subtotal + quote.tax_amount
        
        db.session.commit()
        flash('报价单创建成功', 'success')
        return redirect(url_for('quote_edit', id=quote.id))
    
    return render_template('quote-edit.html', 
                           quote=None, 
                           templates=templates,
                           quote_number=quote_number)

@app.route('/quotes/<int:id>')
@login_required
def quote_detail(id):
    quote = Quote.query.get_or_404(id)
    template = Template.query.get(quote.template_id) if quote.template_id else None
    grouped_items = _group_items_by_category(quote.items)
    return render_template('quote-detail.html', quote=quote, template=template, grouped_items=grouped_items)

@app.route('/quotes/<int:id>/edit', methods=['GET', 'POST'])
@login_required
def quote_edit(id):
    quote = Quote.query.get_or_404(id)
    templates = Template.query.filter_by(owner_id=current_user.id).all()
    
    if request.method == 'POST':
        quote.template_id = request.form.get('template_id', type=int)
        quote.customer_name = request.form.get('customer_name')
        quote.customer_company = request.form.get('customer_company')
        quote.customer_phone = request.form.get('customer_phone')
        quote.customer_email = request.form.get('customer_email')
        quote.customer_address = request.form.get('customer_address')
        quote.tax_rate = request.form.get('tax_rate', type=float, default=0)
        quote.price_includes_tax = request.form.get('price_includes_tax') == 'on'
        quote.notes = request.form.get('notes')
        quote.valid_days = request.form.get('valid_days', type=int, default=30)
        quote.salesperson = request.form.get('salesperson')
        quote.salesperson_phone = request.form.get('salesperson_phone')
        quote.salesperson_email = request.form.get('salesperson_email')
        
        # 删除旧项目
        QuoteItem.query.filter_by(quote_id=quote.id).delete()
        
        # 保存新项目
        items = request.form.getlist('item_description')
        item_categories = request.form.getlist('item_category')
        item_product_names = request.form.getlist('item_product_name')
        item_product_params = request.form.getlist('item_product_params')
        specs = request.form.getlist('item_specification')
        units = request.form.getlist('item_unit')
        quantities = request.form.getlist('item_quantity')
        prices = request.form.getlist('item_price')
        
        subtotal = 0
        for i, desc in enumerate(items):
            if desc:
                item = QuoteItem(
                    quote_id=quote.id,
                    item_no=i + 1,
                    category=item_categories[i].strip() if i < len(item_categories) and item_categories[i].strip() else None,
                    product_name=item_product_names[i] if i < len(item_product_names) else '',
                    product_params=item_product_params[i] if i < len(item_product_params) else '',
                    description=desc,
                    specification=specs[i] if i < len(specs) else '',
                    unit=units[i] if i < len(units) else '项',
                    quantity=float(quantities[i]) if i < len(quantities) and quantities[i] else 1,
                    unit_price=float(prices[i]) if i < len(prices) and prices[i] else 0
                )
                item.calculate_amount()
                db.session.add(item)
                subtotal += item.amount
        
        quote.subtotal = subtotal
        # 根据是否含税计算税额和总价
        if quote.price_includes_tax:
            # 含税模式：明细价格是含税价，倒推税前金额
            if quote.tax_rate > 0:
                pretax_amount = subtotal / (1 + quote.tax_rate / 100)
                quote.tax_amount = subtotal - pretax_amount
            else:
                quote.tax_amount = 0
            quote.total_amount = subtotal
        else:
            # 不含税模式：明细价格是税前价，计算税额和含税总价
            quote.tax_amount = subtotal * (quote.tax_rate / 100)
            quote.total_amount = subtotal + quote.tax_amount
        
        db.session.commit()
        flash('报价单更新成功', 'success')
        return redirect(url_for('quote_detail', id=quote.id))
    
    return render_template('quote-edit.html', 
                           quote=quote, 
                           templates=templates)

@app.route('/quotes/<int:id>/delete', methods=['POST'])
@login_required
def quote_delete(id):
    quote = Quote.query.get_or_404(id)
    QuoteItem.query.filter_by(quote_id=id).delete()
    db.session.delete(quote)
    db.session.commit()
    flash('报价单已删除', 'success')
    return redirect(url_for('quote_list'))

@app.route('/quotes/<int:id>/print')
@login_required
def quote_print(id):
    quote = Quote.query.get_or_404(id)
    template = Template.query.get(quote.template_id) if quote.template_id else None
    grouped_items = _group_items_by_category(quote.items)
    return render_template('quote-print.html', quote=quote, template=template, grouped_items=grouped_items)

@app.route('/quotes/<int:id>/status', methods=['POST'])
@login_required
def quote_status(id):
    quote = Quote.query.get_or_404(id)
    new_status = request.json.get('status')
    if new_status in ['draft', 'sent', 'confirmed']:
        quote.status = new_status
        db.session.commit()
        return jsonify({'success': True})
    return jsonify({'success': False, 'error': '无效状态'})

def _group_items_by_category(items):
    """将明细项按类别分组，返回分组列表 [{category, item_list, subtotal}]"""
    if not items:
        return []
    groups = []
    current_category = None
    current_items = []
    for item in items:
        cat = item.category.strip() if item.category and item.category.strip() else ''
        if cat != current_category:
            if current_items:
                groups.append({'category': current_category if current_category else None, 'item_list': current_items})
            current_category = cat
            current_items = [item]
        else:
            current_items.append(item)
    if current_items:
        groups.append({'category': current_category if current_category else None, 'item_list': current_items})
    return groups


@app.route('/quotes/<int:id>/docx')
@login_required
def quote_docx(id):
    """导出报价单为Word文档"""
    quote = Quote.query.get_or_404(id)
    template = Template.query.get(quote.template_id) if quote.template_id else None

    # 创建Word文档
    doc = Document()

    # 设置页面边距
    sections = doc.sections
    for section in sections:
        section.top_margin = Cm(2)
        section.bottom_margin = Cm(2)
        section.left_margin = Cm(2)
        section.right_margin = Cm(2)

    # 公司信息标题
    company_name = template.company_name if template else '报价单'
    title_para = doc.add_paragraph()
    title_run = title_para.add_run(company_name)
    title_run.bold = True
    title_run.font.size = Pt(18)
    title_para.alignment = WD_ALIGN_PARAGRAPH.CENTER

    # 公司联系信息
    if template:
        contact_info = []
        if template.company_address:
            contact_info.append(f"地址: {template.company_address}")
        if template.company_phone:
            contact_info.append(f"电话: {template.company_phone}")
        if template.company_email:
            contact_info.append(f"邮箱: {template.company_email}")
        if contact_info:
            contact_para = doc.add_paragraph()
            contact_para.alignment = WD_ALIGN_PARAGRAPH.CENTER
            contact_run = contact_para.add_run('\n'.join(contact_info))
            contact_run.font.size = Pt(9)

    # 报价单标题
    doc.add_paragraph()
    header_para = doc.add_paragraph()
    header_run = header_para.add_run(f'报价单  {quote.quote_number}')
    header_run.bold = True
    header_run.font.size = Pt(14)

    # 基本信息
    salesperson = quote.salesperson or (template.default_salesperson if template else '')
    salesperson_phone = quote.salesperson_phone or ''
    salesperson_email = quote.salesperson_email or ''
    date_str = quote.created_at.strftime('%Y年%m月%d日') if quote.created_at else ''

    info_table = doc.add_table(rows=2, cols=4)
    info_table.style = 'Table Grid'
    info_table.alignment = WD_TABLE_ALIGNMENT.CENTER

    # 第一行
    info_table.cell(0, 0).text = '报价人'
    info_table.cell(0, 1).text = salesperson or '-'
    info_table.cell(0, 2).text = '日期'
    info_table.cell(0, 3).text = date_str

    # 第二行
    info_table.cell(1, 0).text = '客户'
    info_table.cell(1, 1).text = quote.customer_name or '-'
    info_table.cell(1, 2).text = '公司'
    info_table.cell(1, 3).text = quote.customer_company or '-'

    doc.add_paragraph()

    # 报价人联系信息
    if salesperson_phone or salesperson_email:
        sp_para = doc.add_paragraph()
        sp_para.add_run('报价人联系方式: ')
        if salesperson_phone:
            sp_para.add_run(f'电话: {salesperson_phone}  ')
        if salesperson_email:
            sp_para.add_run(f'邮箱: {salesperson_email}')

    doc.add_paragraph()

    # 报价明细表 - 按类别分组
    grouped = _group_items_by_category(quote.items)
    total_rows = 1  # 表头
    for group in grouped:
        total_rows += 1  # 类别标题行
        total_rows += len(group['item_list'])
        total_rows += 1  # 类别小计行
    
    item_table = doc.add_table(rows=total_rows, cols=9)
    item_table.style = 'Table Grid'

    # 表头
    headers = ['序号', '产品名称', '产品描述', '规格型号', '产品参数', '单位', '数量', '单价', '金额']
    header_row = item_table.rows[0]
    for i, header in enumerate(headers):
        cell = header_row.cells[i]
        cell.text = header
        cell.paragraphs[0].runs[0].bold = True
        cell.paragraphs[0].alignment = WD_ALIGN_PARAGRAPH.CENTER

    current_row = 1
    for group in grouped:
        # 类别标题行
        row = item_table.rows[current_row]
        cat_label = group['category'] or '未分类'
        row.cells[0].merge(row.cells[8])
        row.cells[0].text = f'▍ {cat_label}'
        for paragraph in row.cells[0].paragraphs:
            for run in paragraph.runs:
                run.bold = True
        current_row += 1
        
        cat_subtotal = 0
        for idx, item in enumerate(group['item_list']):
            row = item_table.rows[current_row]
            row.cells[0].text = str(item.item_no)
            row.cells[1].text = item.product_name or ''
            row.cells[2].text = item.description or ''
            row.cells[3].text = item.specification or ''
            row.cells[4].text = item.product_params or ''
            row.cells[5].text = item.unit or ''
            row.cells[6].text = f'{item.quantity:.2f}'
            row.cells[7].text = f'¥{item.unit_price:.2f}'
            row.cells[8].text = f'¥{item.amount:.2f}'
            cat_subtotal += item.amount
            for j in [6, 7, 8]:
                row.cells[j].paragraphs[0].alignment = WD_ALIGN_PARAGRAPH.RIGHT
            current_row += 1
        
        # 类别小计行
        row = item_table.rows[current_row]
        row.cells[0].merge(row.cells[5])
        row.cells[0].text = f'{cat_label} 小计'
        row.cells[0].paragraphs[0].runs[0].bold = True
        row.cells[6].text = ''
        row.cells[7].text = ''
        row.cells[8].text = f'¥{cat_subtotal:.2f}'
        row.cells[8].paragraphs[0].runs[0].bold = True
        row.cells[8].paragraphs[0].alignment = WD_ALIGN_PARAGRAPH.RIGHT
        current_row += 1

    doc.add_paragraph()

    # 金额汇总
    total_para = doc.add_paragraph()
    if quote.price_includes_tax:
        # 含税模式
        pretax = quote.total_amount / (1 + quote.tax_rate / 100) if quote.tax_rate > 0 else quote.total_amount
        total_para.add_run(f'合计金额（税前）: ¥{pretax:.2f}')
    else:
        # 不含税模式
        total_para.add_run(f'合计金额: ¥{quote.total_amount - quote.tax_amount:.2f}')
    if quote.tax_rate > 0:
        total_para.add_run(f'    税率: {quote.tax_rate}%    税额: ¥{quote.tax_amount:.2f}')
    total_para.add_run(f'    总计（含税）: ¥{quote.total_amount:.2f}')

    total_run = total_para.runs[-1]
    total_run.bold = True

    doc.add_paragraph()

    # 备注
    if quote.notes:
        notes_para = doc.add_paragraph()
        notes_para.add_run(f'备注: {quote.notes}')

    if quote.valid_days:
        valid_para = doc.add_paragraph()
        valid_para.add_run(f'有效期: {quote.valid_days}天')

    # 银行信息
    if template and (template.company_bank or template.company_account):
        doc.add_paragraph()
        bank_para = doc.add_paragraph()
        bank_para.add_run('收款账户信息:\n')
        if template.company_bank:
            bank_para.add_run(f'开户行: {template.company_bank}\n')
        if template.company_account:
            bank_para.add_run(f'账号: {template.company_account}')

    # 保存到BytesIO
    buffer = BytesIO()
    doc.save(buffer)
    buffer.seek(0)

    response = make_response(buffer.read())
    response.headers['Content-Type'] = 'application/vnd.openxmlformats-officedocument.wordprocessingml.document'
    filename = f'Quote_{quote.quote_number}.docx'
    response.headers['Content-Disposition'] = f'attachment; filename*=UTF-8\'\'{url_quote(filename)}'

    return response

# ============ 用户管理 ============

@app.route('/users')
@login_required
def user_list():
    """用户列表"""
    if current_user.role != 'admin':
        flash('只有管理员可以访问用户管理', 'error')
        return redirect(url_for('dashboard'))

    users = User.query.order_by(User.created_at.desc()).all()
    return render_template('user-list.html', users=users)

@app.route('/users/create', methods=['GET', 'POST'])
@login_required
def user_create():
    """创建用户"""
    if current_user.role != 'admin':
        flash('只有管理员可以创建用户', 'error')
        return redirect(url_for('dashboard'))

    if request.method == 'POST':
        username = request.form.get('username')
        password = request.form.get('password')
        role = request.form.get('role', 'user')

        if User.query.filter_by(username=username).first():
            flash('用户名已存在', 'error')
            return redirect(url_for('user_create'))

        user = User(
            username=username,
            password_hash=bcrypt.generate_password_hash(password).decode('utf-8'),
            role=role
        )
        db.session.add(user)
        db.session.commit()
        flash(f'用户 {username} 创建成功', 'success')
        return redirect(url_for('user_list'))

    return render_template('user-edit.html', user=None)

@app.route('/users/<int:id>/edit', methods=['GET', 'POST'])
@login_required
def user_edit(id):
    """编辑用户"""
    if current_user.role != 'admin':
        flash('只有管理员可以编辑用户', 'error')
        return redirect(url_for('dashboard'))

    user = User.query.get_or_404(id)

    if request.method == 'POST':
        user.role = request.form.get('role', 'user')

        new_password = request.form.get('password')
        if new_password:
            user.password_hash = bcrypt.generate_password_hash(new_password).decode('utf-8')

        db.session.commit()
        flash(f'用户 {user.username} 更新成功', 'success')
        return redirect(url_for('user_list'))

    return render_template('user-edit.html', user=user)

@app.route('/users/<int:id>/delete', methods=['POST'])
@login_required
def user_delete(id):
    """删除用户"""
    if current_user.role != 'admin':
        flash('只有管理员可以删除用户', 'error')
        return redirect(url_for('dashboard'))

    user = User.query.get_or_404(id)

    if user.id == current_user.id:
        flash('不能删除当前登录用户', 'error')
        return redirect(url_for('user_list'))

    if user.username == 'admin':
        flash('不能删除默认管理员', 'error')
        return redirect(url_for('user_list'))

    db.session.delete(user)
    db.session.commit()
    flash(f'用户 {user.username} 已删除', 'success')
    return redirect(url_for('user_list'))

@app.route('/change-password', methods=['GET', 'POST'])
@login_required
def change_password():
    """修改当前用户密码"""
    if request.method == 'POST':
        old_password = request.form.get('old_password')
        new_password = request.form.get('new_password')
        confirm_password = request.form.get('confirm_password')

        if not old_password or not new_password:
            flash('请填写所有密码字段', 'error')
            return redirect(url_for('change_password'))

        if not bcrypt.check_password_hash(current_user.password_hash, old_password):
            flash('原密码错误', 'error')
            return redirect(url_for('change_password'))

        if new_password != confirm_password:
            flash('新密码与确认密码不一致', 'error')
            return redirect(url_for('change_password'))

        if len(new_password) < 6:
            flash('新密码长度不能少于6位', 'error')
            return redirect(url_for('change_password'))

        current_user.password_hash = bcrypt.generate_password_hash(new_password).decode('utf-8')
        db.session.commit()
        flash('密码修改成功', 'success')
        return redirect(url_for('dashboard'))

    return render_template('change-password.html')

# ============ 数据导入导出 ============

@app.route('/data-management')
@login_required
def data_management():
    """数据导入导出页面"""
    templates = Template.query.filter_by(owner_id=current_user.id).order_by(Template.name).all()

    # 生成报价单导入模板Excel的base64
    wb_template = Workbook()
    ws = wb_template.active
    ws.title = "报价单"
    headers = ['报价单号', '客户名称', '客户公司', '联系电话', '邮箱', '报价人', '报价人电话', '报价人邮箱',
               '税率(%)', '是否含税', '状态', '备注', '有效期(天)']
    ws.append(headers)
    # 添加示例数据
    ws.append(['QT202601001', '张三', 'XX公司', '13800138000', 'zhangsan@company.com', '李四', '13900139000', 'lisi@company.com', '13', '是', '草稿', '示例备注', '30'])
    buffer1 = BytesIO()
    wb_template.save(buffer1)
    buffer1.seek(0)
    import base64
    quote_template_base64 = base64.b64encode(buffer1.read()).decode()

    # 生成模板导入模板Excel的base64
    wb_template2 = Workbook()
    ws2 = wb_template2.active
    ws2.title = "模板"
    headers2 = ['模板名称', '公司名称', '公司地址', '联系电话', '邮箱', '开户行', '银行账号', '默认报价人']
    ws2.append(headers2)
    ws2.append(['示例模板', '示例科技有限公司', '北京市朝阳区某某路123号', '010-12345678', 'contact@example.com', '中国工商银行', '6222 1234 5678 9012 345', '张三'])
    buffer2 = BytesIO()
    wb_template2.save(buffer2)
    buffer2.seek(0)
    template_import_base64 = base64.b64encode(buffer2.read()).decode()

    # 生成用户导入模板Excel的base64
    wb_template3 = Workbook()
    ws3 = wb_template3.active
    ws3.title = "用户"
    headers3 = ['用户名', '角色']
    ws3.append(headers3)
    ws3.append(['zhangsan', '普通用户'])
    ws3.append(['lisi', '管理员'])
    buffer3 = BytesIO()
    wb_template3.save(buffer3)
    buffer3.seek(0)
    user_import_base64 = base64.b64encode(buffer3.read()).decode()

    return render_template('data-management.html', templates=templates,
                          quote_template_base64=quote_template_base64,
                          template_import_base64=template_import_base64,
                          user_import_base64=user_import_base64)

@app.route('/export/quotes')
@login_required
def export_quotes():
    """导出所有报价单为Excel"""
    # 获取数据（管理员看全部，普通用户只看自己的）
    if current_user.role == 'admin':
        quotes = Quote.query.order_by(Quote.created_at.desc()).all()
    else:
        quotes = Quote.query.filter_by(created_by=current_user.id).order_by(Quote.created_at.desc()).all()

    wb = Workbook()
    ws = wb.active
    ws.title = "报价单"

    # 表头样式
    header_font = Font(bold=True, color="FFFFFF")
    header_fill = PatternFill(start_color="4472C4", end_color="4472C4", fill_type="solid")
    header_alignment = Alignment(horizontal="center", vertical="center")
    thin_border = Border(
        left=Side(style='thin'),
        right=Side(style='thin'),
        top=Side(style='thin'),
        bottom=Side(style='thin')
    )

    # 写入表头
    headers = ['报价单号', '客户名称', '客户公司', '联系电话', '邮箱', '报价人', '报价人电话', '报价人邮箱',
               '税率(%)', '税额', '总计金额', '是否含税', '状态', '备注', '有效期(天)', '创建日期', '创建人']
    for col, header in enumerate(headers, 1):
        cell = ws.cell(row=1, column=col, value=header)
        cell.font = header_font
        cell.fill = header_fill
        cell.alignment = header_alignment
        cell.border = thin_border

    # 写入数据
    for row, quote in enumerate(quotes, 2):
        row_data = [
            quote.quote_number,
            quote.customer_name or '',
            quote.customer_company or '',
            quote.customer_phone or '',
            quote.customer_email or '',
            quote.salesperson or '',
            quote.salesperson_phone or '',
            quote.salesperson_email or '',
            quote.tax_rate,
            quote.tax_amount,
            quote.total_amount,
            '是' if quote.price_includes_tax else '否',
            {'draft': '草稿', 'sent': '已发送', 'confirmed': '已确认'}.get(quote.status, ''),
            quote.notes or '',
            quote.valid_days,
            quote.created_at.strftime('%Y-%m-%d') if quote.created_at else '',
            quote.creator.username if quote.creator else ''
        ]
        for col, value in enumerate(row_data, 1):
            cell = ws.cell(row=row, column=col, value=value)
            cell.border = thin_border
            if col in [9, 10, 11]:  # 金额列右对齐
                cell.alignment = Alignment(horizontal="right")

    # 调整列宽
    column_widths = [15, 12, 15, 12, 20, 10, 12, 15, 10, 12, 12, 8, 8, 20, 8, 12, 10]
    for i, width in enumerate(column_widths, 1):
        ws.column_dimensions[ws.cell(row=1, column=i).column_letter].width = width

    # 创建明细表
    ws2 = wb.create_sheet("报价明细")
    ws2.append(['报价单号', '序号', '类别', '产品名称', '产品描述', '规格型号', '产品参数', '单位', '数量', '单价', '金额'])

    for col, header in enumerate(['报价单号', '序号', '类别', '产品名称', '产品描述', '规格型号', '产品参数', '单位', '数量', '单价', '金额'], 1):
        cell = ws2.cell(row=1, column=col, value=header)
        cell.font = header_font
        cell.fill = header_fill
        cell.alignment = header_alignment
        cell.border = thin_border

    for quote in quotes:
        for item in quote.items:
            ws2.append([
                quote.quote_number,
                item.item_no,
                item.category or '',
                item.product_name or '',
                item.description,
                item.specification or '',
                item.product_params or '',
                item.unit,
                item.quantity,
                item.unit_price,
                item.amount
            ])

    for i, width in enumerate([15, 8, 12, 15, 25, 20, 15, 8, 10, 12, 12], 1):
        ws2.column_dimensions[ws2.cell(row=1, column=i).column_letter].width = width

    buffer = BytesIO()
    wb.save(buffer)
    buffer.seek(0)

    response = make_response(buffer.read())
    response.headers['Content-Type'] = 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet'
    filename = f'quotes_export_{datetime.now().strftime("%Y%m%d_%H%M%S")}.xlsx'
    response.headers['Content-Disposition'] = f'attachment; filename*=UTF-8\'\'{url_quote(filename)}'
    return response

@app.route('/export/templates')
@login_required
def export_templates():
    """导出用户的模板为Excel"""
    templates = Template.query.filter_by(owner_id=current_user.id).order_by(Template.created_at.desc()).all()

    wb = Workbook()
    ws = wb.active
    ws.title = "模板"

    header_font = Font(bold=True, color="FFFFFF")
    header_fill = PatternFill(start_color="4472C4", end_color="4472C4", fill_type="solid")

    headers = ['模板名称', '公司名称', '公司地址', '联系电话', '邮箱', '开户行', '银行账号', '默认报价人', '创建日期']
    for col, header in enumerate(headers, 1):
        cell = ws.cell(row=1, column=col, value=header)
        cell.font = header_font
        cell.fill = header_fill
        cell.alignment = Alignment(horizontal="center", vertical="center")

    for row, template in enumerate(templates, 2):
        ws.append([
            template.name,
            template.company_name or '',
            template.company_address or '',
            template.company_phone or '',
            template.company_email or '',
            template.company_bank or '',
            template.company_account or '',
            template.default_salesperson or '',
            template.created_at.strftime('%Y-%m-%d') if template.created_at else ''
        ])

    column_widths = [15, 20, 25, 15, 20, 20, 20, 12, 12]
    for i, width in enumerate(column_widths, 1):
        ws.column_dimensions[ws.cell(row=1, column=i).column_letter].width = width

    buffer = BytesIO()
    wb.save(buffer)
    buffer.seek(0)

    response = make_response(buffer.read())
    response.headers['Content-Type'] = 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet'
    filename = f'templates_export_{datetime.now().strftime("%Y%m%d_%H%M%S")}.xlsx'
    response.headers['Content-Disposition'] = f'attachment; filename*=UTF-8\'\'{url_quote(filename)}'
    return response

@app.route('/export/users')
@admin_required
def export_users():
    """导出所有用户为Excel"""
    users = User.query.order_by(User.created_at.desc()).all()

    wb = Workbook()
    ws = wb.active
    ws.title = "用户"

    header_font = Font(bold=True, color="FFFFFF")
    header_fill = PatternFill(start_color="4472C4", end_color="4472C4", fill_type="solid")

    headers = ['用户名', '角色', '创建日期']
    for col, header in enumerate(headers, 1):
        cell = ws.cell(row=1, column=col, value=header)
        cell.font = header_font
        cell.fill = header_fill
        cell.alignment = Alignment(horizontal="center", vertical="center")

    for row, user in enumerate(users, 2):
        ws.append([
            user.username,
            {'admin': '管理员', 'user': '普通用户'}.get(user.role, user.role),
            user.created_at.strftime('%Y-%m-%d') if user.created_at else ''
        ])

    column_widths = [20, 12, 15]
    for i, width in enumerate(column_widths, 1):
        ws.column_dimensions[ws.cell(row=1, column=i).column_letter].width = width

    buffer = BytesIO()
    wb.save(buffer)
    buffer.seek(0)

    response = make_response(buffer.read())
    response.headers['Content-Type'] = 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet'
    filename = f'users_export_{datetime.now().strftime("%Y%m%d_%H%M%S")}.xlsx'
    response.headers['Content-Disposition'] = f'attachment; filename*=UTF-8\'\'{url_quote(filename)}'
    return response

@app.route('/import/quotes', methods=['GET', 'POST'])
@login_required
def import_quotes():
    """从Excel导入报价单"""
    if request.method == 'POST':
        if 'file' not in request.files:
            flash('请选择要导入的文件', 'error')
            return redirect(url_for('data_management'))

        file = request.files['file']
        if file.filename == '':
            flash('请选择要导入的文件', 'error')
            return redirect(url_for('data_management'))

        if not file.filename.endswith(('.xlsx', '.xls')):
            flash('请上传Excel文件(.xlsx或.xls)', 'error')
            return redirect(url_for('data_management'))

        try:
            from openpyxl import load_workbook
            wb = load_workbook(file)

            # 获取主表和明细表
            ws = wb.active
            ws_name = ws.title

            # 检查表头
            headers = [cell.value for cell in ws[1]]
            required_headers = ['报价单号', '客户名称']
            for req in required_headers:
                if req not in headers:
                    flash(f'缺少必需列: {req}', 'error')
                    return redirect(url_for('data_management'))

            # 获取明细表（如果存在）
            items_dict = {}  # {报价单号: [items]}
            if len(wb.sheetnames) > 1:
                ws_items = wb[wb.sheetnames[1]]
                item_headers = [cell.value for cell in ws_items[1]]
                for row in ws_items.iter_rows(min_row=2, values_only=True):
                    if not row[0]:
                        continue
                    quote_number = str(row[0])
                    if quote_number not in items_dict:
                        items_dict[quote_number] = []
                    items_dict[quote_number].append({
                        'item_no': row[1] if len(row) > 1 else 1,
                        'category': row[2] if len(row) > 2 else '',
                        'product_name': row[3] if len(row) > 3 else '',
                        'description': row[4] if len(row) > 4 else '',
                        'specification': row[5] if len(row) > 5 else '',
                        'product_params': row[6] if len(row) > 6 else '',
                        'unit': row[7] if len(row) > 7 else '',
                        'quantity': float(row[8]) if len(row) > 8 and row[8] else 0,
                        'unit_price': float(row[9]) if len(row) > 9 and row[9] else 0,
                        'amount': float(row[10]) if len(row) > 10 and row[10] else 0
                    })

            imported_count = 0
            error_count = 0
            errors = []

            for row_num, row in enumerate(ws.iter_rows(min_row=2, values_only=True), start=2):
                if not row[0]:  # 报价单号为空跳过
                    continue

                try:
                    row_len = len(row)
                    # 安全获取列值，超出范围返回空字符串
                    def safe_str(idx, default=''):
                        return str(row[idx]).strip() if row_len > idx and row[idx] else default

                    # 检查报价单号是否已存在
                    qn = safe_str(0)
                    existing = Quote.query.filter_by(quote_number=qn).first()
                    if existing:
                        errors.append(f'第{row_num}行: 报价单号 {qn} 已存在，已跳过')
                        error_count += 1
                        continue

                    # 获取模板ID（如果指定了模板名，只查当前用户的模板）
                    template_id = None
                    template_name = request.form.get('template_name')
                    if template_name:
                        template = Template.query.filter_by(name=template_name, owner_id=current_user.id).first()
                        if template:
                            template_id = template.id

                    # 根据报价人查找用户作为创建者
                    salesperson_name = safe_str(5)
                    creator = None
                    if salesperson_name:
                        creator = User.query.filter_by(username=salesperson_name).first()
                    if not creator:
                        creator = User.query.filter_by(username=current_user.username).first()
                    if not creator:
                        creator = User.query.first()

                    # 解析税率和是否含税
                    price_includes_tax = safe_str(11, '是') == '是'

                    tax_rate = 0
                    if row_len > 8 and row[8]:
                        try:
                            tax_rate = float(row[8])
                        except (ValueError, TypeError):
                            tax_rate = 0

                    status_str = safe_str(12, '草稿')
                    status_map = {'草稿': 'draft', '已发送': 'sent', '已确认': 'confirmed'}

                    valid_days = 30
                    if row_len > 14 and row[14]:
                        try:
                            valid_days = int(row[14])
                        except (ValueError, TypeError):
                            valid_days = 30

                    quote = Quote(
                        quote_number=qn,
                        template_id=template_id,
                        customer_name=safe_str(1),
                        customer_company=safe_str(2),
                        customer_phone=safe_str(3),
                        customer_email=safe_str(4),
                        salesperson=salesperson_name,
                        salesperson_phone=safe_str(6),
                        salesperson_email=safe_str(7),
                        tax_rate=tax_rate,
                        price_includes_tax=price_includes_tax,
                        status=status_map.get(status_str, 'draft'),
                        notes=safe_str(13),
                        valid_days=valid_days,
                        created_by=creator.id if creator else current_user.id
                    )
                    db.session.add(quote)
                    db.session.flush()  # 获取 quote.id

                    # 添加明细项
                    if qn in items_dict:
                        subtotal = 0
                        for idx, item_data in enumerate(items_dict[qn], 1):
                            item = QuoteItem(
                                quote_id=quote.id,
                                item_no=item_data['item_no'] if item_data['item_no'] else idx,
                                category=item_data.get('category', '').strip() if item_data.get('category', '').strip() else None,
                                product_name=item_data.get('product_name', ''),
                                product_params=item_data.get('product_params', ''),
                                description=item_data['description'],
                                specification=item_data.get('specification', ''),
                                unit=item_data.get('unit', ''),
                                quantity=item_data['quantity'],
                                unit_price=item_data['unit_price'],
                                amount=item_data['amount']
                            )
                            db.session.add(item)
                            subtotal += item_data['amount']

                        # 计算税额和总计
                        if quote.price_includes_tax:
                            quote.total_amount = subtotal
                            quote.tax_amount = subtotal * tax_rate / (100 + tax_rate) if tax_rate else 0
                        else:
                            quote.total_amount = subtotal * (1 + tax_rate / 100) if tax_rate else subtotal
                            quote.tax_amount = quote.total_amount - subtotal

                    imported_count += 1

                except Exception as e:
                    errors.append(f'第{row_num}行: {str(e)}')
                    error_count += 1

            db.session.commit()

            if imported_count > 0:
                flash(f'成功导入 {imported_count} 条报价单', 'success')
            if error_count > 0:
                flash(f'导入过程中有 {error_count} 条数据跳过或出错', 'warning')

            return redirect(url_for('quote_list'))

        except Exception as e:
            flash(f'导入失败: {str(e)}', 'error')
            return redirect(url_for('data_management'))

    return redirect(url_for('data_management'))

@app.route('/import/templates', methods=['GET', 'POST'])
@login_required
def import_templates():
    """从Excel导入模板"""
    if request.method == 'POST':
        if 'file' not in request.files:
            flash('请选择要导入的文件', 'error')
            return redirect(url_for('data_management'))

        file = request.files['file']
        if file.filename == '':
            flash('请选择要导入的文件', 'error')
            return redirect(url_for('data_management'))

        if not file.filename.endswith(('.xlsx', '.xls')):
            flash('请上传Excel文件(.xlsx或.xls)', 'error')
            return redirect(url_for('data_management'))

        try:
            from openpyxl import load_workbook
            wb = load_workbook(file)
            ws = wb.active

            imported_count = 0
            error_count = 0

            for row_num, row in enumerate(ws.iter_rows(min_row=2, values_only=True), start=2):
                if not row[0]:
                    continue

                try:
                    # 检查模板名是否已存在（只查当前用户的模板）
                    existing = Template.query.filter_by(name=str(row[0]), owner_id=current_user.id).first()
                    if existing:
                        error_count += 1
                        continue

                    template = Template(
                        name=str(row[0]),
                        company_name=str(row[1]) if row[1] else '',
                        company_address=str(row[2]) if row[2] else '',
                        company_phone=str(row[3]) if row[3] else '',
                        company_email=str(row[4]) if row[4] else '',
                        company_bank=str(row[5]) if row[5] else '',
                        company_account=str(row[6]) if row[6] else '',
                        default_salesperson=str(row[7]) if row[7] else '',
                        owner_id=current_user.id
                    )
                    db.session.add(template)
                    imported_count += 1

                except Exception as e:
                    error_count += 1

            db.session.commit()

            if imported_count > 0:
                flash(f'成功导入 {imported_count} 个模板', 'success')
            if error_count > 0:
                flash(f'{error_count} 个模板导入失败或已存在', 'warning')

            return redirect(url_for('template_list'))

        except Exception as e:
            flash(f'导入失败: {str(e)}', 'error')
            return redirect(url_for('data_management'))

    return redirect(url_for('data_management'))

@app.route('/import/users', methods=['GET', 'POST'])
@admin_required
def import_users():
    """从Excel导入用户"""
    if request.method == 'POST':
        if 'file' not in request.files:
            flash('请选择要导入的文件', 'error')
            return redirect(url_for('data_management'))

        file = request.files['file']
        if file.filename == '':
            flash('请选择要导入的文件', 'error')
            return redirect(url_for('data_management'))

        if not file.filename.endswith(('.xlsx', '.xls')):
            flash('请上传Excel文件(.xlsx或.xls)', 'error')
            return redirect(url_for('data_management'))

        try:
            from openpyxl import load_workbook
            wb = load_workbook(file)
            ws = wb.active

            # 检查表头
            headers = [cell.value for cell in ws[1]]
            if '用户名' not in headers:
                flash('缺少必需列: 用户名', 'error')
                return redirect(url_for('data_management'))

            imported_count = 0
            error_count = 0
            errors = []
            default_password = request.form.get('default_password', '123456')

            for row_num, row in enumerate(ws.iter_rows(min_row=2, values_only=True), start=2):
                if not row[0]:
                    continue

                try:
                    username = str(row[0]).strip()
                    if not username:
                        errors.append(f'第{row_num}行: 用户名为空，已跳过')
                        error_count += 1
                        continue

                    # 检查用户名是否已存在
                    existing = User.query.filter_by(username=username).first()
                    if existing:
                        errors.append(f'第{row_num}行: 用户名 {username} 已存在，已跳过')
                        error_count += 1
                        continue

                    # 获取角色（默认为普通用户）
                    role_str = str(row[1]).strip() if row[1] else ''
                    role = 'admin' if role_str in ['管理员', 'admin'] else 'user'

                    user = User(
                        username=username,
                        password_hash=bcrypt.generate_password_hash(default_password).decode('utf-8'),
                        role=role
                    )
                    db.session.add(user)
                    imported_count += 1

                except Exception as e:
                    errors.append(f'第{row_num}行: {str(e)}')
                    error_count += 1

            db.session.commit()

            msg = f'成功导入 {imported_count} 个用户'
            if error_count > 0:
                msg += f'，{error_count} 个失败'
            flash(msg, 'success' if imported_count > 0 else 'warning')

            if errors:
                for err in errors[:10]:
                    flash(err, 'warning')

            return redirect(url_for('user_list'))

        except Exception as e:
            flash(f'导入失败: {str(e)}', 'error')
            return redirect(url_for('data_management'))

    return redirect(url_for('data_management'))

# ============ 全量系统备份 ============

@app.route('/export/full-backup')
@admin_required
def export_full_backup():
    """导出全量系统备份（JSON格式，包含所有数据）"""
    # 收集所有数据
    users = User.query.order_by(User.id).all()
    templates = Template.query.order_by(Template.id).all()
    login_logs = UserLoginLog.query.order_by(UserLoginLog.id).all()
    quotes = Quote.query.order_by(Quote.id).all()

    # 构建用户数据
    users_data = []
    for u in users:
        users_data.append({
            'id': u.id,
            'username': u.username,
            'password_hash': u.password_hash,
            'role': u.role,
            'default_template_id': u.default_template_id,
            'created_at': u.created_at.isoformat() if u.created_at else None
        })

    # 构建模板数据
    templates_data = []
    for t in templates:
        templates_data.append({
            'id': t.id,
            'name': t.name,
            'company_name': t.company_name,
            'company_address': t.company_address,
            'company_phone': t.company_phone,
            'company_email': t.company_email,
            'company_bank': t.company_bank,
            'company_account': t.company_account,
            'default_salesperson': t.default_salesperson,
            'owner_id': t.owner_id,
            'created_at': t.created_at.isoformat() if t.created_at else None,
            'updated_at': t.updated_at.isoformat() if t.updated_at else None
        })

    # 构建登录日志数据
    logs_data = []
    for log in login_logs:
        logs_data.append({
            'id': log.id,
            'user_id': log.user_id,
            'username': log.username,
            'ip_address': log.ip_address,
            'user_agent': log.user_agent,
            'login_time': log.login_time.isoformat() if log.login_time else None,
            'status': log.status,
            'fail_reason': log.fail_reason
        })

    # 构建报价单数据（含明细）
    quotes_data = []
    for q in quotes:
        items = []
        for item in q.items:
            items.append({
                'id': item.id,
                'item_no': item.item_no,
                'product_name': item.product_name,
                'product_params': item.product_params,
                'description': item.description,
                'specification': item.specification,
                'unit': item.unit,
                'quantity': item.quantity,
                'unit_price': item.unit_price,
                'amount': item.amount
            })

        quotes_data.append({
            'id': q.id,
            'quote_number': q.quote_number,
            'template_id': q.template_id,
            'customer_name': q.customer_name,
            'customer_company': q.customer_company,
            'customer_phone': q.customer_phone,
            'customer_email': q.customer_email,
            'customer_address': q.customer_address,
            'subtotal': q.subtotal,
            'price_includes_tax': q.price_includes_tax,
            'tax_rate': q.tax_rate,
            'tax_amount': q.tax_amount,
            'total_amount': q.total_amount,
            'notes': q.notes,
            'valid_days': q.valid_days,
            'salesperson': q.salesperson,
            'salesperson_phone': q.salesperson_phone,
            'salesperson_email': q.salesperson_email,
            'status': q.status,
            'created_by': q.created_by,
            'created_at': q.created_at.isoformat() if q.created_at else None,
            'updated_at': q.updated_at.isoformat() if q.updated_at else None,
            'items': items
        })

    backup_data = {
        'version': '1.0',
        'system': 'quote-system',
        'export_time': datetime.utcnow().isoformat(),
        'record_counts': {
            'users': len(users_data),
            'templates': len(templates_data),
            'quotes': len(quotes_data),
            'login_logs': len(logs_data)
        },
        'data': {
            'users': users_data,
            'templates': templates_data,
            'quotes': quotes_data,
            'login_logs': logs_data
        }
    }

    json_str = json.dumps(backup_data, ensure_ascii=False, indent=2)
    buffer = BytesIO()
    buffer.write(json_str.encode('utf-8'))
    buffer.seek(0)

    response = make_response(buffer.read())
    response.headers['Content-Type'] = 'application/json; charset=utf-8'
    timestamp = datetime.now().strftime('%Y%m%d_%H%M%S')
    filename = f'quote_system_full_backup_{timestamp}.json'
    response.headers['Content-Disposition'] = f'attachment; filename*=UTF-8\'\'{url_quote(filename)}'
    return response


@app.route('/import/full-backup', methods=['GET', 'POST'])
@admin_required
def import_full_backup():
    """从JSON备份文件恢复全量数据"""
    if request.method == 'POST':
        confirm = request.form.get('confirm', '')
        if confirm != 'RESTORE':
            flash('请输入正确的确认短语 "RESTORE" 来确认恢复操作', 'error')
            return redirect(url_for('data_management'))

        if 'file' not in request.files:
            flash('请选择要导入的备份文件', 'error')
            return redirect(url_for('data_management'))

        file = request.files['file']
        if file.filename == '':
            flash('请选择要导入的备份文件', 'error')
            return redirect(url_for('data_management'))

        if not file.filename.endswith('.json'):
            flash('请上传JSON格式的备份文件', 'error')
            return redirect(url_for('data_management'))

        try:
            backup_data = json.loads(file.read().decode('utf-8'))

            # 验证备份文件格式
            if 'version' not in backup_data or 'data' not in backup_data:
                flash('备份文件格式不正确', 'error')
                return redirect(url_for('data_management'))

            data = backup_data['data']

            # 记录统计信息
            stats = {
                'users': len(data.get('users', [])),
                'templates': len(data.get('templates', [])),
                'quotes': len(data.get('quotes', [])),
                'login_logs': len(data.get('login_logs', []))
            }

            # 按依赖顺序清除并导入数据
            # 1. 清除报价明细
            QuoteItem.query.delete()
            # 2. 清除报价单
            Quote.query.delete()
            # 3. 清除登录日志
            UserLoginLog.query.delete()
            # 4. 清除模板
            Template.query.delete()
            # 5. 清除用户（注意：保留当前管理员用户，稍后重新导入）
            # 获取当前管理员ID，确保不会被清除后无法继续
            current_admin_id = current_user.id
            User.query.filter(User.id != current_admin_id).delete()

            # 重新导入用户
            user_id_map = {}  # 旧ID -> 新ID映射
            for u_data in data.get('users', []):
                # 检查当前管理员对应用户
                old_id = u_data.get('id')
                if old_id == current_admin_id:
                    # 更新当前管理员的信息
                    current_user.username = u_data.get('username', current_user.username)
                    current_user.password_hash = u_data.get('password_hash', current_user.password_hash)
                    current_user.role = u_data.get('role', current_user.role)
                    user_id_map[old_id] = current_admin_id
                    continue

                existing = User.query.filter_by(username=u_data.get('username')).first()
                if existing:
                    existing.password_hash = u_data.get('password_hash', '')
                    existing.role = u_data.get('role', 'user')
                    user_id_map[old_id] = existing.id
                else:
                    user = User(
                        username=u_data.get('username'),
                        password_hash=u_data.get('password_hash', ''),
                        role=u_data.get('role', 'user')
                    )
                    db.session.add(user)
                    db.session.flush()
                    user_id_map[old_id] = user.id

            db.session.flush()

            # 重新导入模板
            template_id_map = {}  # 旧ID -> 新ID映射
            for t_data in data.get('templates', []):
                old_owner_id = t_data.get('owner_id')
                new_owner_id = user_id_map.get(old_owner_id) if old_owner_id else current_admin_id
                template = Template(
                    name=t_data.get('name'),
                    company_name=t_data.get('company_name'),
                    company_address=t_data.get('company_address'),
                    company_phone=t_data.get('company_phone'),
                    company_email=t_data.get('company_email'),
                    company_bank=t_data.get('company_bank'),
                    company_account=t_data.get('company_account'),
                    default_salesperson=t_data.get('default_salesperson'),
                    owner_id=new_owner_id
                )
                db.session.add(template)
                db.session.flush()
                template_id_map[t_data.get('id')] = template.id

            # 恢复用户的默认模板映射
            for u_data in data.get('users', []):
                old_id = u_data.get('id')
                new_id = user_id_map.get(old_id)
                old_default_tid = u_data.get('default_template_id')
                if old_default_tid and new_id:
                    new_default_tid = template_id_map.get(old_default_tid)
                    if new_default_tid:
                        user = User.query.get(new_id)
                        if user:
                            user.default_template_id = new_default_tid

            # 重新导入报价单及明细
            for q_data in data.get('quotes', []):
                old_created_by = q_data.get('created_by')
                new_created_by = user_id_map.get(old_created_by, current_admin_id)

                old_template_id = q_data.get('template_id')
                new_template_id = template_id_map.get(old_template_id) if old_template_id else None

                quote = Quote(
                    quote_number=q_data.get('quote_number'),
                    template_id=new_template_id,
                    customer_name=q_data.get('customer_name'),
                    customer_company=q_data.get('customer_company'),
                    customer_phone=q_data.get('customer_phone'),
                    customer_email=q_data.get('customer_email'),
                    customer_address=q_data.get('customer_address'),
                    subtotal=q_data.get('subtotal', 0),
                    price_includes_tax=q_data.get('price_includes_tax', True),
                    tax_rate=q_data.get('tax_rate', 0),
                    tax_amount=q_data.get('tax_amount', 0),
                    total_amount=q_data.get('total_amount', 0),
                    notes=q_data.get('notes'),
                    valid_days=q_data.get('valid_days', 30),
                    salesperson=q_data.get('salesperson'),
                    salesperson_phone=q_data.get('salesperson_phone'),
                    salesperson_email=q_data.get('salesperson_email'),
                    status=q_data.get('status', 'draft'),
                    created_by=new_created_by
                )
                db.session.add(quote)
                db.session.flush()

                # 导入明细项
                for item_data in q_data.get('items', []):
                    item = QuoteItem(
                        quote_id=quote.id,
                        item_no=item_data.get('item_no', 1),
                        product_name=item_data.get('product_name', ''),
                        product_params=item_data.get('product_params', ''),
                        description=item_data.get('description', ''),
                        specification=item_data.get('specification', ''),
                        unit=item_data.get('unit', '项'),
                        quantity=item_data.get('quantity', 0),
                        unit_price=item_data.get('unit_price', 0),
                        amount=item_data.get('amount', 0)
                    )
                    db.session.add(item)

            # 重新导入登录日志
            for log_data in data.get('login_logs', []):
                old_user_id = log_data.get('user_id')
                new_user_id = user_id_map.get(old_user_id, current_admin_id) if old_user_id else None

                login_log = UserLoginLog(
                    user_id=new_user_id,
                    username=log_data.get('username'),
                    ip_address=log_data.get('ip_address'),
                    user_agent=log_data.get('user_agent'),
                    status=log_data.get('status', 'success'),
                    fail_reason=log_data.get('fail_reason')
                )
                if log_data.get('login_time'):
                    try:
                        login_log.login_time = datetime.fromisoformat(log_data['login_time'])
                    except Exception:
                        pass
                db.session.add(login_log)

            db.session.commit()

            flash(
                f'备份恢复成功！用户: {stats["users"]}个, 模板: {stats["templates"]}个, '
                f'报价单: {stats["quotes"]}个, 登录日志: {stats["login_logs"]}条',
                'success'
            )
            return redirect(url_for('dashboard'))

        except json.JSONDecodeError:
            flash('备份文件格式错误，无法解析JSON', 'error')
            return redirect(url_for('data_management'))
        except Exception as e:
            db.session.rollback()
            flash(f'恢复失败: {str(e)}', 'error')
            return redirect(url_for('data_management'))

    return redirect(url_for('data_management'))

# ============ 初始化命令 ============

@app.cli.command('init-db')
def init_db_command():
    """初始化数据库"""
    with app.app_context():
        db.create_all()
        
        # 数据库迁移：为 quote_item 表添加 category 列（如果不存在）
        try:
            db.session.execute(db.text("ALTER TABLE quote_item ADD COLUMN category VARCHAR(100)"))
            db.session.commit()
            print('数据库迁移: 已添加 category 列')
        except Exception:
            db.session.rollback()
            pass  # 列已存在则跳过
        
        # 数据库迁移：为 template 表添加 owner_id 列（如果不存在）
        try:
            db.session.execute(db.text("ALTER TABLE template ADD COLUMN owner_id INTEGER REFERENCES user(id)"))
            db.session.commit()
            print('数据库迁移: 已添加 template.owner_id 列')
        except Exception:
            db.session.rollback()
            pass
        
        # 数据库迁移：为 user 表添加 default_template_id 列（如果不存在）
        try:
            db.session.execute(db.text("ALTER TABLE user ADD COLUMN default_template_id INTEGER"))
            db.session.commit()
            print('数据库迁移: 已添加 user.default_template_id 列')
        except Exception:
            db.session.rollback()
            pass
        
        # 创建默认管理员
        admin_user = User.query.filter_by(username='admin').first()
        if not admin_user:
            admin_user = User(
                username='admin',
                password_hash=bcrypt.generate_password_hash('admin123').decode('utf-8'),
                role='admin'
            )
            db.session.add(admin_user)
            db.session.flush()
        
        # 将现有模板（owner_id为空）分配给admin用户
        orphan_templates = Template.query.filter_by(owner_id=None).all()
        if orphan_templates:
            for t in orphan_templates:
                t.owner_id = admin_user.id
            db.session.commit()
            print(f'数据迁移: 已将 {len(orphan_templates)} 个模板分配给 admin 用户')
        
        # 如果用户还没有设置默认模板，且用户有模板，则自动设置第一个为默认
        if not admin_user.default_template_id:
            first_template = Template.query.filter_by(owner_id=admin_user.id).first()
            if first_template:
                admin_user.default_template_id = first_template.id
                db.session.commit()
                print('已自动设置默认模板')
        
        # 创建默认模板（仅当该用户没有模板时）
        if not Template.query.filter_by(owner_id=admin_user.id).first():
            default_template = Template(
                name='默认模板',
                company_name='示例科技有限公司',
                company_address='北京市朝阳区某某路123号',
                company_phone='010-12345678',
                company_email='contact@example.com',
                company_bank='中国工商银行北京分行',
                company_account='6222 1234 5678 9012 345',
                owner_id=admin_user.id
            )
            db.session.add(default_template)
            db.session.flush()
            # 默认模板设置为管理员的默认模板
            admin_user.default_template_id = default_template.id
        
        db.session.commit()
        print('数据库初始化完成！')
        print('默认管理员: admin / admin123')

if __name__ == '__main__':
    app.run(debug=True, host='0.0.0.0', port=5000)
