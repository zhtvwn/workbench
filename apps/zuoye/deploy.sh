#!/bin/bash
# =================================================
# 暑假学习打卡 — 飞牛 NAS Docker 一键部署
# 用法：chmod +x deploy.sh && ./deploy.sh
# =================================================
set -e

echo "====================================="
echo "  暑假学习打卡系统 - NAS 部署脚本"
echo "====================================="

# 检测 docker compose 或 docker-compose
if docker compose version >/dev/null 2>&1; then
    DC="docker compose"
elif docker-compose version >/dev/null 2>&1; then
    DC="docker-compose"
else
    echo "ERROR: 未找到 docker compose 或 docker-compose"
    echo "       请确保飞牛 NAS 已安装 Docker"
    exit 1
fi
echo "  使用: $DC"

# 1. 创建持久化目录
echo ""
echo "[1/4] 创建数据目录..."
mkdir -p ./uploads ./data
echo "  ✓ uploads/  data/"

# 2. 获取当前用户 UID/GID 并修正权限
echo ""
echo "[2/4] 设置目录权限..."
CURRENT_UID=$(id -u)
CURRENT_GID=$(id -g)
chown -R "${CURRENT_UID}:${CURRENT_GID}" ./uploads ./data
echo "  ✓ UID=${CURRENT_UID} GID=${CURRENT_GID}"

# 自动更新 compose 文件里的 user 值
sed -i "s/user: \"1000:1000\"/user: \"${CURRENT_UID}:${CURRENT_GID}\"/" docker-compose.yml
echo "  ✓ docker-compose.yml user 已更新为 ${CURRENT_UID}:${CURRENT_GID}"

# 3. 构建并启动
echo ""
echo "[3/4] 构建并启动容器..."
$DC up -d --build
echo "  ✓ 容器已启动"

# 4. 等待服务就绪
echo ""
echo "[4/4] 等待服务就绪..."
for i in $(seq 1 15); do
    if curl -s -o /dev/null -w "%{http_code}" http://127.0.0.1:8080 2>/dev/null | grep -q "200\|302"; then
        echo "  ✓ 服务已就绪"
        break
    fi
    if [ "$i" -eq 15 ]; then
        echo "  ⚠ 服务启动超时，请手动检查: $DC logs -f"
    fi
    sleep 2
done

echo ""
echo "====================================="
echo "  部署完成！"
echo ""
echo "  打卡页：  http://$(hostname -I 2>/dev/null | awk '{print $1}' || echo 'NAS_IP'):8080"
echo "  后台管理：http://$(hostname -I 2>/dev/null | awk '{print $1}' || echo 'NAS_IP'):8080/admin"
echo ""
echo "  常用命令："
echo "    查看日志:   $DC logs -f"
echo "    重启服务:   $DC restart"
echo "    停止服务:   $DC down"
echo "    重新构建:   $DC up -d --build"
echo "====================================="
