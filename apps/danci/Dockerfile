FROM python:3.11-slim

WORKDIR /app

# 设置时区为中国标准时间
ENV TZ=Asia/Shanghai
RUN ln -snf /usr/share/zoneinfo/$TZ /etc/localtime && echo $TZ > /etc/timezone

# 安装依赖
COPY requirements.txt .
RUN pip install --no-cache-dir -r requirements.txt -i https://pypi.tuna.tsinghua.edu.cn/simple

# 创建数据目录
RUN mkdir -p /app/data

# 复制应用文件
COPY app.py seed_data.py ./
COPY static/ ./static/

# 暴露端口
EXPOSE 5000

# 启动
CMD ["python", "app.py"]
