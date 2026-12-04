# Build stage: compile TypeScript, then drop dev dependencies.
FROM node:24-alpine AS build
WORKDIR /app
COPY package.json package-lock.json ./
RUN npm ci
COPY tsconfig.json tsconfig.build.json nest-cli.json ./
COPY src ./src
RUN npm run build && npm prune --omit=dev

# Runtime stage: compiled code and prod dependencies only. Mount the registry at /app/config.
FROM node:24-alpine
WORKDIR /app
ENV NODE_ENV=production PORT=4100 EGRESS_CONFIG=/app/config/providers.yaml
COPY --from=build /app/package.json ./
COPY --from=build /app/node_modules ./node_modules
COPY --from=build /app/dist ./dist
USER node
EXPOSE 4100
HEALTHCHECK --interval=10s --timeout=3s --retries=3 \
  CMD wget -qO- http://127.0.0.1:4100/healthz || exit 1
CMD ["node", "dist/main.js"]
