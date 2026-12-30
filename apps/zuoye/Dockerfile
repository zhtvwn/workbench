FROM python:3.11-slim

WORKDIR /app

# 安装 waitress 等依赖
COPY requirements.txt .
RUN pip install --no-cache-dir -r requirements.txt

# 复制源码
COPY app.py .
COPY templates/ ./templates/

# 创建数据目录（构建时先建好，运行时入口脚本会兜底权限）
RUN mkdir -p uploads data

# 确保所有应用文件可读
RUN chmod -R a+r /app/

EXPOSE 5000

# 入口脚本：修复挂载目录权限、初始化数据库，然后启动
COPY entrypoint.sh /entrypoint.sh
RUN chmod 755 /entrypoint.sh

ENTRYPOINT ["/entrypoint.sh"]
