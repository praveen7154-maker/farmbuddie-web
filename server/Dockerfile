FROM node:20-alpine

WORKDIR /app

# pg_dump for the admin panel's "Back up server data" (src/bridge/backup.js) -
# the same major version as the postgres:17 container (or newer).
RUN apk add --no-cache postgresql17-client || apk add --no-cache postgresql-client

COPY package.json ./
RUN npm install --omit=dev

COPY src ./src
COPY scripts ./scripts

RUN addgroup -S app && adduser -S app -G app
USER app

EXPOSE 4000

CMD ["node", "src/index.js"]
