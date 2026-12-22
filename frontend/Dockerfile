# Build context: repository root.
FROM node:26-slim AS build
WORKDIR /app
COPY package.json package-lock.json ./
COPY backend/package.json backend/
COPY frontend/package.json frontend/
RUN npm ci -w frontend --include-workspace-root=false
COPY frontend frontend
# No .git in the build context: the version is passed in (see docker-compose.yml).
ARG APP_VERSION=unknown
ENV APP_VERSION=$APP_VERSION
RUN npm run build -w frontend

FROM nginx:1-alpine
COPY frontend/nginx.conf /etc/nginx/conf.d/default.conf
COPY --from=build /app/frontend/dist /usr/share/nginx/html
