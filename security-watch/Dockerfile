# security-watch（設計書.md）。npm の依存は持たない。版は Dependabot（docker）が上げる。
FROM node:24.23.0-alpine3.25@sha256:c20202e30389495313c0525dea9595a486ff2b09dda6bdf40bf95706e2498a54
ENV NODE_ENV=production DATA_DIR=/data PORT=8080
WORKDIR /app
COPY package.json ./
COPY src ./src
COPY public ./public
# 名前付きボリュームは初回にこのディレクトリの持ち主を写すので、node の利用者で書ける。
RUN mkdir -p /data && chown node:node /data
USER node
VOLUME /data
EXPOSE 8080
CMD ["node", "src/main.js"]
