# Imagen inmutable de nexo-auth-service (AUT-30). Cambia solo por configuración de entorno: sin secretos, sin .env y sin
# herramientas de desarrollo. Node 24 ejecuta los .ts por type stripping (igual que `pnpm start`), así que no hay build.
# Base fijada por digest (la misma que el Portal, AUP-25); coincide con .node-version y "engines".
ARG NODE_IMAGE=node:24.22.2-bookworm-slim@sha256:01d566e8d94d8c619591d78652babfccd3c6992a3dffa9ed5ab39e11cf6c70e9

# bookworm-slim y no alpine: @node-rs/argon2 trae binario precompilado para glibc.
FROM ${NODE_IMAGE} AS deps
RUN npm install -g pnpm@12.11.2
WORKDIR /app
COPY package.json pnpm-lock.yaml pnpm-workspace.yaml ./
RUN pnpm install --prod --frozen-lockfile

FROM ${NODE_IMAGE}
ARG GIT_SHA=desconocido
LABEL org.opencontainers.image.revision=${GIT_SHA}
ENV NODE_ENV=production
WORKDIR /app
COPY --from=deps /app/node_modules ./node_modules
COPY package.json ./
COPY src ./src
COPY migrations ./migrations
USER node
EXPOSE 3100
HEALTHCHECK --interval=10s --timeout=3s CMD ["node", "src/cli/healthcheck.ts"]
CMD ["node", "src/server.ts"]
