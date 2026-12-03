FROM node:22-bookworm-slim

WORKDIR /app
COPY package.json package-lock.json ./
RUN npm ci --omit=dev

COPY index.html styles.css app.js catalog.js mobile-tracks.js practice-sync.js recorder.js sharing.js storage.js ./
COPY cloud/ ./cloud/
RUN npm run build

ENV NODE_ENV=production VOCAL_STORAGE=postgres VOCAL_LISTEN_PORT=8787
EXPOSE 8787
USER node
CMD ["node", "cloud/node-server.mjs"]
