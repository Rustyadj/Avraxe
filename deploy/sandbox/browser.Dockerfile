# Avraxe sandbox profile "browser": headless Chromium driven by Playwright for
# Node. Same isolation as "shell"; network only through the egress proxy.
# /node_modules links the global packages so ES modules can `import "playwright"`.
ARG PLAYWRIGHT_VERSION=1.65.2
FROM mcr.microsoft.com/playwright:v${PLAYWRIGHT_VERSION}-noble
ARG PLAYWRIGHT_VERSION
ENV NODE_PATH=/usr/lib/node_modules PLAYWRIGHT_BROWSERS_PATH=/ms-playwright
RUN apt-get update \
 && apt-get install -y --no-install-recommends socat \
 && rm -rf /var/lib/apt/lists/* \
 && npm install -g --omit=dev "playwright@${PLAYWRIGHT_VERSION}" && npm cache clean --force \
 && ln -s /usr/lib/node_modules /node_modules \
 && groupadd --gid 10002 agent \
 && useradd --uid 10002 --gid 10002 --home-dir /workspace --no-create-home --shell /bin/bash agent \
 && mkdir -p /workspace && chown 10002:10002 /workspace && chmod 0750 /workspace
COPY --chmod=0755 sandbox-init /usr/local/bin/sandbox-init
USER 10002:10002
WORKDIR /workspace
CMD ["/usr/local/bin/sandbox-init"]
