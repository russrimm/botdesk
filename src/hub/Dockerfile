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
# The bundle keeps these packages external: the Playwright packages are loaded lazily by local backends only, the page
# extractor (jsdom, Readability, Turndown) is required at runtime with a plain-text fallback when it is missing, and the
# Azure Monitor OpenTelemetry packages are imported by name only when APPLICATIONINSIGHTS_CONNECTION_STRING is set. Pin them
# to the versions the workspaces declare so the runtime stage installs exactly these (plus their dependencies) and nothing else.
# A package missing from its workspace manifest fails the build instead of silently dropping out of the image.
RUN mkdir -p /out && node -e "const core=require('./src/computer-core/package.json').dependencies;const hub=require('./src/hub/package.json').optionalDependencies;const pick=(deps,n)=>{if(!deps[n])throw new Error(n+' is not declared in its workspace package.json');return [n,deps[n]]};require('node:fs').writeFileSync('/out/package.json',JSON.stringify({name:'botdesk-hub-runtime',private:true,type:'module',dependencies:{playwright:core.playwright,'playwright-core':core.playwright,...Object.fromEntries(['jsdom','@mozilla/readability','turndown'].map((n)=>pick(core,n))),...Object.fromEntries(['@azure/monitor-opentelemetry','@opentelemetry/api'].map((n)=>pick(hub,n)))}}))"

FROM node:24-bookworm-slim AS runtime
WORKDIR /app
# AUTH_MODE defaults to entra so a container started without explicit config fails closed; the Container App also sets it.
# OTEL_SERVICE_NAME is the role name Application Insights shows (it would otherwise be "unknown_service:node").
ENV NODE_ENV=production \
    AUTH_MODE=entra \
    PORT=8787 \
    HOST=0.0.0.0 \
    BOTDESK_HOME=/data \
    WEB_DIST=/app/src/web/dist \
    OTEL_SERVICE_NAME=botdesk-hub \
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
# The loader registers the import hooks Azure Monitor needs to instrument node:http/https (the bundle is one ESM file, so those
# modules load before any application code runs). It does nothing else; telemetry itself starts only when
# APPLICATIONINSIGHTS_CONNECTION_STRING is set (src/hub/src/telemetry).
CMD ["node", "--import", "@azure/monitor-opentelemetry/loader", "src/hub/dist/main.mjs"]
