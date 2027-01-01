# One image for every role: the API (default), the worker (`node src/worker.ts`), migrations (`node scripts/migrate.ts`)
# and the test server's data (`node scripts/seed-test-server.ts`). docs/DEPLOY.md says how to run it.
FROM node:24-alpine
WORKDIR /app
ENV NODE_ENV=production
COPY package.json package-lock.json ./
RUN npm ci --omit=dev && npm cache clean --force
COPY src ./src
COPY migrations ./migrations
COPY scripts ./scripts
RUN mkdir -p var/files && chown -R node:node var
USER node
EXPOSE 4400
HEALTHCHECK --interval=30s --timeout=5s CMD wget -qO- http://127.0.0.1:4400/healthz || exit 1
CMD ["node", "src/main.ts"]
