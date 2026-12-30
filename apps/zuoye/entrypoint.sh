#!/bin/sh
set -e

# 确保 uploads 和 data 目录存在且可写
for d in /app/uploads /app/data; do
    mkdir -p "$d" 2>/dev/null || true
    # 如果是 root 运行，把目录给指定的用户
    if [ "$(id -u)" = "0" ] && [ -n "${RUN_UID}" ]; then
        chown -R "${RUN_UID}:${RUN_GID:-${RUN_UID}}" "$d"
    fi
    touch "$d/.write_test" 2>/dev/null && rm -f "$d/.write_test" || {
        echo "ERROR: Cannot write to $d — check volume permissions"
        echo "       On NAS: chown -R \$(id -u):\$(id -g) ./uploads ./data"
        exit 1
    }
done

echo "Data directories OK → starting app..."
exec python app.py
