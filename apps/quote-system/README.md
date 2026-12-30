# 报价单管理系统

一个功能完整的BS架构报价单管理系统，支持用户登录、模板管理、报价单编辑、打印等功能。

## 功能特性

- ✅ 用户登录认证
- ✅ 报价单模板管理（后台）
- ✅ 报价单编辑（可动态增减列表项）
- ✅ 报价单保存与历史查阅
- ✅ 打印功能
- ✅ 数据库存储

## 技术栈

- 后端: Python Flask
- 前端: HTML5 + JavaScript + TailwindCSS
- 数据库: SQLite
- 认证: Flask-Login
- 部署: Docker / Docker Compose

## 快速部署 (Docker)

### 1. 启动服务

```bash
docker-compose up -d
```

### 2. 初始化数据库（首次）

```bash
docker exec -it quote-system flask init-db
```

### 3. 访问系统

打开浏览器访问: http://localhost:9100

## 本地开发

### 1. 安装依赖

```bash
pip install -r requirements.txt
```

### 2. 初始化数据库

```bash
flask init-db
```

### 3. 运行服务器

```bash
python app.py
# 或
flask run --host=0.0.0.0 --port=5000
```

### 4. 访问系统

打开浏览器访问: http://localhost:5000

## 默认账户

- 用户名: admin
- 密码: admin123

## Docker 命令

```bash
# 启动
docker-compose up -d

# 停止
docker-compose down

# 查看日志
docker-compose logs -f

# 重新构建
docker-compose up -d --build
```

## 目录结构

```
├── app.py              # 主应用
├── templates/          # HTML模板
│   ├── login.html
│   ├── dashboard.html
│   ├── template-edit.html
│   ├── template-list.html
│   ├── quote-list.html
│   ├── quote-edit.html
│   ├── quote-detail.html
│   └── quote-print.html
├── Dockerfile          # Docker配置
├── docker-compose.yml # Docker Compose配置
└── requirements.txt   # Python依赖
```

## 打印说明

点击报价单详情页的"打印"按钮，可以直接打印报价单，支持浏览器打印对话框选择打印机。
