# BotDesk hub image: API + realtime + orchestrator + scheduler, serving the built PWA on PORT (default 8787).
# Built remotely with ACR Tasks by `azd deploy` (azure.yaml: docker.remoteBuild). Build context = repo root.
#   stage "build":   npm ci for every workspace, then `npm run build:web` (Vite -> src/web/dist)
#                    and `npm run build:hub` (esbuild -> src/hub/dist/main.mjs, browser engines and the page extractor kept external)
#   stage "runtime": slim Node, non-root user, bundle + PWA + only the production externals

FROM node:24-bookworm-slim AS build
WORKDIR /app
ENV CI=true \
    PLAYWRIGHT_SKIP_BROWSER_DOWNLOAD=1
COPY . .
RUN npm ci --no-audit --no-fund
RUN npm run build:web && npm run build:hub
# The bundle keeps these packages external: the Playwright packages are loaded lazily by local backends only, and the page
# extractor (jsdom, Readability, Turndown) is required at runtime, with a plain-text fallback when it is missing. Pin them to
# the versions the workspaces use so the runtime stage installs exactly these and nothing else.
RUN mkdir -p /out && node -e "const d=require('./src/computer-core/package.json').dependencies;const pick=(n)=>[n,d[n]];require('node:fs').writeFileSync('/out/package.json',JSON.stringify({name:'botdesk-hub-runtime',private:true,type:'module',dependencies:{playwright:d.playwright,'playwright-core':d.playwright,...Object.fromEntries(['jsdom','@mozilla/readability','turndown'].map(pick))}}))"

FROM node:24-bookworm-slim AS runtime
WORKDIR /app
# AUTH_MODE defaults to entra so a container started without explicit config fails closed; the Container App also sets it.
ENV NODE_ENV=production \
    AUTH_MODE=entra \
    PORT=8787 \
    HOST=0.0.0.0 \
    BOTDESK_HOME=/data \
    WEB_DIST=/app/src/web/dist \
    PLAYWRIGHT_SKIP_BROWSER_DOWNLOAD=1
COPY --from=build /out/package.json ./package.json
RUN npm install --omit=dev --ignore-scripts --no-audit --no-fund && npm cache clean --force \
    && mkdir -p /data && chown node:node /data
COPY --from=build --chown=node:node /app/src/hub/dist/main.mjs ./src/hub/dist/main.mjs
COPY --from=build --chown=node:node /app/src/web/dist ./src/web/dist
USER node
EXPOSE 8787
HEALTHCHECK --interval=30s --timeout=5s --start-period=20s --retries=3 \
  CMD ["node", "-e", "fetch('http://127.0.0.1:'+(process.env.PORT||8787)+'/api/health').then(r=>process.exit(r.ok?0:1),()=>process.exit(1))"]
CMD ["node", "src/hub/dist/main.mjs"]
