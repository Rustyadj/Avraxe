# Avraxe sandbox profile "shell". Runs as uid 10002 (no host account), read-only
# root filesystem; /workspace is a per-tenant volume seeded from this image.
FROM debian:bookworm-slim@sha256:e67eeead736ff7bbe258ef088bff683635c561b1fcfefad0806c1df4ab49ce0e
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
