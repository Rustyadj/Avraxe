# Base images are pinned by digest for reproducible builds; Dependabot (docker) proposes updates.
# Avraxe OS — one image: serve / worker / migrate (src/cli.ts) and the sandbox
# broker / egress proxy (src/sandbox/main.ts), chosen by command.
FROM node:22-bookworm-slim@sha256:be979e5523c76fa4d5ca4ebd3099078f220aa47ec39c48ad5b5df9314debd6eb AS deps
WORKDIR /app
COPY package.json package-lock.json ./
RUN npm ci --omit=dev --ignore-scripts && npm cache clean --force

FROM node:22-bookworm-slim@sha256:be979e5523c76fa4d5ca4ebd3099078f220aa47ec39c48ad5b5df9314debd6eb
ENV NODE_ENV=production
# The runtime needs only node. npm and corepack (and their bundled dependencies,
# where image scanners find most CVEs) are removed; Debian security updates are
# applied at build time.
RUN apt-get update \
 && apt-get upgrade -y --no-install-recommends \
 && rm -rf /var/lib/apt/lists/* \
 && rm -rf /usr/local/lib/node_modules/npm /usr/local/lib/node_modules/corepack \
           /usr/local/bin/npm /usr/local/bin/npx /usr/local/bin/corepack
WORKDIR /app
COPY --from=deps /app/node_modules ./node_modules
COPY package.json ./
COPY src ./src
COPY public ./public
COPY connector ./connector
# A dedicated uid/gid that matches no account on the host, so the secret files
# deploy.sh gives this uid can be read by the containers and by no host user.
# Application files stay root-owned and the container filesystem is read-only.
ARG AVRAXE_UID=10001
RUN groupadd --system --gid "$AVRAXE_UID" avraxe \
 && useradd --system --uid "$AVRAXE_UID" --gid "$AVRAXE_UID" --no-create-home --home-dir /nonexistent --shell /usr/sbin/nologin avraxe \
 && mkdir -p /run/egress /audit && chown "$AVRAXE_UID:$AVRAXE_UID" /run/egress /audit && chmod 0755 /run/egress && chmod 0700 /audit
# /run/egress and /audit seed the sandbox volumes with this ownership on first use.
USER ${AVRAXE_UID}:${AVRAXE_UID}
EXPOSE 3000
ENTRYPOINT ["node", "--experimental-strip-types", "--disable-warning=ExperimentalWarning", "src/cli.ts"]
CMD ["serve"]
