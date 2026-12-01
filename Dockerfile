# better-sqlite3 v13 is N-API, so it ships a prebuilt binary for every platform
# inside the package. Nothing compiles at install time, on any OS.
FROM node:24-bookworm-slim

WORKDIR /app
ENV NODE_ENV=production \
    PORT=3000 \
    DATABASE_PATH=/data/chat.db

COPY package.json package-lock.json .npmrc ./
RUN npm ci --omit=dev

COPY server.js db.js ./
COPY public ./public

# SQLite lives here. Mount a volume at /data or the history is lost on redeploy.
RUN mkdir -p /data
VOLUME ["/data"]

EXPOSE 3000

HEALTHCHECK --interval=30s --timeout=5s --start-period=10s \
  CMD node -e "fetch('http://127.0.0.1:'+(process.env.PORT||3000)+'/healthz').then(r=>process.exit(r.ok?0:1)).catch(()=>process.exit(1))"

CMD ["node", "server.js"]
