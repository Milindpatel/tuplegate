FROM node:22-alpine AS build
WORKDIR /app
COPY package.json tsconfig.base.json ./
COPY packages/core/package.json packages/core/
COPY packages/cli/package.json packages/cli/
COPY apps/server/package.json apps/server/
COPY apps/console/package.json apps/console/
RUN npm install --no-audit --no-fund
COPY . .
RUN npm run build && rm -rf node_modules \
  && npm install --omit=dev --workspace @tuplegate/server --workspace @tuplegate/cli --no-audit --no-fund

FROM node:22-alpine
WORKDIR /app
ENV NODE_ENV=production TUPLEGATE_CONSOLE_DIR=/app/apps/console/dist
COPY --from=build /app/node_modules node_modules
COPY --from=build /app/package.json .
COPY --from=build /app/packages packages
COPY --from=build /app/apps apps
COPY --from=build /app/examples examples
USER node
EXPOSE 8080
CMD ["node", "apps/server/dist/main.js"]
