FROM oven/bun:latest
WORKDIR /app
COPY . .
RUN bun install
RUN bun build src/client/main.ts --outfile public/bundle.js
CMD ["bun", "run", "src/server/index.ts"]
