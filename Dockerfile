# Avraxe OS — one image, three roles (serve / worker / migrate), chosen by command.
FROM node:22-bookworm-slim AS deps
WORKDIR /app
COPY package.json package-lock.json ./
RUN npm ci --omit=dev --ignore-scripts && npm cache clean --force

FROM node:22-bookworm-slim
ENV NODE_ENV=production
WORKDIR /app
COPY --from=deps /app/node_modules ./node_modules
COPY package.json ./
COPY src ./src
COPY public ./public
# A dedicated uid/gid that matches no account on the host, so the secret files
# deploy.sh gives this uid can be read by the containers and by no host user.
# Application files stay root-owned and the container filesystem is read-only.
ARG AVRAXE_UID=10001
RUN groupadd --system --gid "$AVRAXE_UID" avraxe \
 && useradd --system --uid "$AVRAXE_UID" --gid "$AVRAXE_UID" --no-create-home --home-dir /nonexistent --shell /usr/sbin/nologin avraxe
USER ${AVRAXE_UID}:${AVRAXE_UID}
EXPOSE 3000
ENTRYPOINT ["node", "--experimental-strip-types", "--disable-warning=ExperimentalWarning", "src/cli.ts"]
CMD ["serve"]
