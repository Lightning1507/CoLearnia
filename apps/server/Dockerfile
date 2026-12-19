FROM node:26.15.1-bookworm-slim AS build
RUN apt-get update && apt-get install -y --no-install-recommends python3 python3-pip build-essential ca-certificates && rm -rf /var/lib/apt/lists/*
RUN npm install --global pnpm@11.5.2
WORKDIR /repo
COPY package.json pnpm-workspace.yaml pnpm-lock.yaml ./
COPY patches ./patches
COPY apps/server/package.json apps/server/package.json
COPY apps/web/package.json apps/web/package.json
COPY packages/contracts/package.json packages/contracts/package.json
COPY scripts/prepare.mjs scripts/prepare.mjs
COPY patches/ patches/
RUN pnpm install --frozen-lockfile
COPY . .
RUN pnpm --filter @colearnia/contracts build && pnpm --filter @colearnia/server build
RUN pnpm --filter @colearnia/server deploy --legacy --prod /out/server

FROM node:26.15.1-bookworm-slim AS runtime
RUN apt-get update && apt-get install -y --no-install-recommends \
    ca-certificates python3 python3-gi python3-cairo python3-gi-cairo gir1.2-pango-1.0 gir1.2-gstreamer-1.0 \
    gstreamer1.0-tools gstreamer1.0-plugins-base gstreamer1.0-plugins-good \
    gstreamer1.0-plugins-bad gstreamer1.0-plugins-ugly gstreamer1.0-libav ffmpeg \
    gstreamer1.0-x fonts-dejavu-core \
    && rm -rf /var/lib/apt/lists/*
ENV NODE_ENV=production HOST=0.0.0.0 PORT=3001
WORKDIR /app
COPY --from=build --chown=node:node /out/server ./
COPY --chown=node:node scripts/recording-helper.py scripts/recording_capture.py scripts/recording_stage.py /app/recording/
RUN mkdir -p /app/storage && chown node:node /app/storage
RUN install -d -m 0700 -o node -g node /app/storage/recordings
USER node
EXPOSE 3001 40000/udp 40000/tcp
CMD ["node", "dist/main.js"]
