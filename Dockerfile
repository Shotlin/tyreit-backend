# One image for both roles: the API (default) and the worker (`node src/worker.ts`). Migrations: `node scripts/migrate.ts`.
FROM node:24-alpine
WORKDIR /app
ENV NODE_ENV=production
COPY package.json package-lock.json ./
RUN npm ci --omit=dev && npm cache clean --force
COPY src ./src
COPY migrations ./migrations
COPY scripts/migrate.ts ./scripts/migrate.ts
RUN mkdir -p var/files && chown -R node:node var
USER node
EXPOSE 4400
HEALTHCHECK --interval=30s --timeout=5s CMD wget -qO- http://127.0.0.1:4400/healthz || exit 1
CMD ["node", "src/main.ts"]
