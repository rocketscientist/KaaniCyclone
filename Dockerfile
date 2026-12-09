# Node major matches .nvmrc.
FROM node:26-alpine AS build
WORKDIR /app
COPY package.json package-lock.json ./
# --ignore-scripts: no dependency gets to run install scripts during the build.
RUN npm ci --ignore-scripts
COPY tsconfig.json ./
COPY server ./server
COPY web ./web
RUN npm run build && npm prune --omit=dev --ignore-scripts

FROM node:26-alpine
ENV NODE_ENV=production DATA_DIR=/data HOST=0.0.0.0 PORT=8080
WORKDIR /app
COPY --from=build /app/package.json ./
COPY --from=build /app/node_modules ./node_modules
COPY --from=build /app/server/src ./server/src
COPY --from=build /app/server/seed ./server/seed
COPY --from=build /app/web/public ./web/public
COPY --from=build /app/web/dist ./web/dist
RUN mkdir /data && chown node:node /data
USER node
VOLUME /data
EXPOSE 8080
HEALTHCHECK --interval=30s --timeout=5s --start-period=20s CMD wget -qO- http://127.0.0.1:8080/healthz >/dev/null || exit 1
# node:sqlite still prints an experimental warning on every start; it is expected.
CMD ["node", "--disable-warning=ExperimentalWarning", "server/src/main.ts"]
