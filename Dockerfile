FROM node:22.18.0-alpine3.22 AS build
WORKDIR /app
COPY package.json package-lock.json ./
RUN npm ci
COPY tsconfig.json ./
COPY backend ./backend
RUN ./node_modules/.bin/esbuild backend/src/server.ts --bundle --platform=node --target=node22 --format=cjs --outfile=/app/server.cjs

FROM node:22.18.0-alpine3.22 AS runtime
ENV NODE_ENV=development
ENV FIBER_RPC_URL=https://vouch-fiber.onrender.com
WORKDIR /app
COPY --from=build /app/server.cjs ./server.cjs
USER node
EXPOSE 3000
CMD ["node", "server.cjs"]
