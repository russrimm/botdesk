# botdesk:context=.
# BotDesk Linux desktop computer: the computer-server inside an Ubuntu 24.04 desktop (Xvfb, openbox, xdotool, headed Chromium,
# Node 24, Playwright 1.65.1). The same image runs as an ACA Sandbox disk image (aca-sandbox backend) and as an ACA
# dynamic-session custom container (aca-session backend); the WSL2 distro is built with the same scripts/install-desktop.sh.
#
# Build context = repository root (the server is bundled from the npm workspaces). Built remotely with ACR Tasks by the infra
# postprovision hook (`az acr build`, no local Docker needed); the hook reads the EXPOSE line below as the session-pool target port.
#   stage "build":   npm ci, then `node scripts/build-computer-server.mjs` -> dist/computer-server/{main.mjs,package.json}
#   stage "runtime": scripts/install-desktop.sh (single source of truth for apt packages, Node, Playwright + Chromium, the `bot`
#                    user, /workspace), the bundle's runtime dependencies, the bundle; ENTRYPOINT = the supervisor.
#
# Local run (no Docker needed for development: scripts/wsl-setup.ps1 builds the same desktop in a dedicated WSL2 distro):
#   docker run --rm -p 8080:8080 -e COMPUTER_TOKEN=change-me botdesk-computer

FROM node:24-bookworm-slim AS build
WORKDIR /app
ENV CI=true \
    PLAYWRIGHT_SKIP_BROWSER_DOWNLOAD=1
COPY . .
RUN npm ci --no-audit --no-fund
RUN node scripts/build-computer-server.mjs

FROM ubuntu:24.04 AS runtime
ENV DEBIAN_FRONTEND=noninteractive
# The desktop: apt packages, Node.js, Playwright + Chromium with system dependencies, the bot user, /workspace.
# The sed makes the script immune to CRLF line endings from a Windows checkout.
COPY scripts/install-desktop.sh /tmp/install-desktop.sh
RUN sed -i 's/\r$//' /tmp/install-desktop.sh && CLEAN_APT=1 bash /tmp/install-desktop.sh && rm -f /tmp/install-desktop.sh

# The server bundle and its runtime dependencies (Playwright is already installed there by the script).
COPY --from=build /app/dist/computer-server/package.json /opt/botdesk/computer/package.json
RUN cd /opt/botdesk/computer && npm install --omit=dev --no-audit --no-fund && npm cache clean --force && chmod -R a+rX /opt/botdesk/computer
COPY --from=build /app/dist/computer-server/main.mjs /opt/botdesk/computer/main.mjs

# COMPUTER_PORT falls back to PORT (the session pool sets PORT to its target port). Set COMPUTER_TOKEN to require a bearer token;
# without it the platform authenticates (Entra-protected sandbox port, session pool Executor role).
# NODE_EXTRA_CA_CERTS: node and npm do not read the system certificate store, which is where the ACA Sandbox egress proxy installs
# its CA at boot (the file exists in the image; the CA is appended to it when the sandbox starts). Chromium is handled by trust-store.ts.
ENV NODE_ENV=production \
    NODE_EXTRA_CA_CERTS=/etc/ssl/certs/ca-certificates.crt \
    COMPUTER_PORT=8080 \
    COMPUTER_HOST=0.0.0.0 \
    DISPLAY=:99 \
    DATA_DIR=/var/lib/botdesk \
    WORKSPACE_DIR=/workspace \
    PLAYWRIGHT_BROWSERS_PATH=/opt/botdesk/browsers \
    RUN_AS_USER=bot \
    ENABLE_VNC=0
USER bot
WORKDIR /workspace
EXPOSE 8080
HEALTHCHECK --interval=30s --timeout=5s --start-period=45s --retries=3 \
  CMD ["node", "-e", "fetch('http://127.0.0.1:'+(process.env.COMPUTER_PORT||process.env.PORT||8080)+'/health').then(r=>process.exit(r.ok?0:1),()=>process.exit(1))"]
ENTRYPOINT ["/usr/local/bin/node", "/opt/botdesk/computer/main.mjs"]
CMD ["supervise"]
