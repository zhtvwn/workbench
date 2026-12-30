FROM node:22-alpine

ENV NODE_ENV=production \
    PORT=8090 \
    DATA_DIR=/app/data

WORKDIR /app

COPY package.json server.js seed-sites.json legacy-users.json index.html admin.html admin.css admin.js \
     favicon.svg manifest.webmanifest apple-touch-icon.png icon-192.png icon-512.png ./
COPY vendor/bcryptjs.js vendor/bcryptjs.LICENSE.txt ./vendor/

RUN mkdir -p /app/data && chown -R node:node /app

# 以 root 运行：后台「新建/修改用户」需要写回各子站挂载进来的数据目录（/sources/*，宿主上多为 root 所有）
USER root
EXPOSE 8090
VOLUME ["/app/data"]

CMD ["node", "server.js"]
