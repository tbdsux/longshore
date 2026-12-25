# Build from the repo root: docker build -f examples/hono-ecs/Dockerfile .
FROM node:24-slim AS build
WORKDIR /repo
COPY package.json package-lock.json ./
COPY js/package.json js/
COPY spec/conformance/package.json spec/conformance/
COPY examples/hono-ecs/package.json examples/hono-ecs/
COPY examples/next-app/package.json examples/next-app/
COPY examples/vue-app/package.json examples/vue-app/
COPY examples/svelte-app/package.json examples/svelte-app/
COPY examples/solid-app/package.json examples/solid-app/
COPY docs/package.json docs/
RUN npm ci --ignore-scripts -w longshore -w longshore-example-hono
COPY js js
RUN npm run build -w longshore

FROM node:24-slim
WORKDIR /repo
ENV NODE_ENV=production
COPY package.json package-lock.json ./
COPY js/package.json js/
COPY spec/conformance/package.json spec/conformance/
COPY examples/hono-ecs/package.json examples/hono-ecs/
COPY examples/next-app/package.json examples/next-app/
COPY examples/vue-app/package.json examples/vue-app/
COPY examples/svelte-app/package.json examples/svelte-app/
COPY examples/solid-app/package.json examples/solid-app/
COPY docs/package.json docs/
RUN npm ci --ignore-scripts --omit=dev -w longshore-example-hono
COPY --from=build /repo/js/dist js/dist
COPY examples/hono-ecs/server.ts examples/hono-ecs/
USER node
EXPOSE 8080
CMD ["node", "examples/hono-ecs/server.ts"]
