# Avraxe sandbox profile "shell". Runs as uid 10002 (no host account), read-only
# root filesystem; /workspace is a per-tenant volume seeded from this image.
FROM debian:bookworm-slim@sha256:8fc23199a66929a35c183c2592c022cd5a99f07fd512fc0e1b9cee4b7329fe2c
RUN apt-get update \
 && apt-get upgrade -y --no-install-recommends \
 && apt-get install -y --no-install-recommends bash coreutils ca-certificates curl git jq python3 socat procps less \
 && rm -rf /var/lib/apt/lists/* \
 && groupadd --gid 10002 agent \
 && useradd --uid 10002 --gid 10002 --home-dir /workspace --no-create-home --shell /bin/bash agent \
 && mkdir -p /workspace && chown 10002:10002 /workspace && chmod 0750 /workspace
COPY --chmod=0755 sandbox-init /usr/local/bin/sandbox-init
COPY --chmod=0755 agentd.py /opt/avraxe/agentd.py
USER 10002:10002
WORKDIR /workspace
CMD ["/usr/local/bin/sandbox-init"]
