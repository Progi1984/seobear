FROM node:24-alpine AS build
WORKDIR /app
COPY package.json package-lock.json ./
RUN npm ci --no-audit --no-fund
COPY tsconfig.json tsconfig.build.json index.ts ./
COPY src ./src
RUN npm run build && chmod +x dist/index.js && npm prune --omit=dev --omit=peer --no-audit --no-fund

FROM node:24-alpine
ENV NODE_ENV=production
# Node.js ignores stop signals when it is the first process of a container.
RUN apk add --no-cache tini && ln -s /app/dist/index.js /usr/local/bin/seobear
COPY --from=build /app/package.json /app/
COPY --from=build /app/node_modules /app/node_modules
COPY --from=build /app/dist /app/dist
USER node
WORKDIR /work
ENTRYPOINT ["/sbin/tini", "--", "seobear"]
