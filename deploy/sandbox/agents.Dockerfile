# Sandbox profile "agents": the external agent runtimes Avraxe orchestrates, run under
# the same isolation as every sandbox (no network interface, read-only root, uid 10002;
# outbound only through the egress proxy when the tenant's policy grants it).
#   claude  — Claude Code CLI      (credential: ANTHROPIC_API_KEY tool secret)
#   codex   — OpenAI Codex CLI     (credential: OPENAI_API_KEY tool secret)
#   hermes  — Nous Research Hermes (credential: OPENROUTER_API_KEY / OPENAI_API_KEY tool secret);
#             extras mcp + acp for `hermes mcp serve` and `hermes acp` (both stdio JSON-RPC)
# Versions are pinned; Dependabot does not track npm/pip pins inside a Dockerfile, so
# bump them deliberately (docs/EXECUTION_INFRA_API.md, "Agent runtimes").
FROM node:22-bookworm-slim@sha256:be979e5523c76fa4d5ca4ebd3099078f220aa47ec39c48ad5b5df9314debd6eb
ARG CLAUDE_CODE_VERSION=2.1.337
ARG CODEX_VERSION=0.174.0
ARG HERMES_VERSION=0.19.0
RUN apt-get update \
 && apt-get upgrade -y \
 && apt-get install -y --no-install-recommends bash ca-certificates coreutils curl git jq procps python3 python3-venv ripgrep socat \
 && npm install -g --omit=dev "@anthropic-ai/claude-code@${CLAUDE_CODE_VERSION}" "@openai/codex@${CODEX_VERSION}" \
 && python3 -m venv /opt/hermes \
 && /opt/hermes/bin/pip install --no-cache-dir "hermes-agent[mcp,acp]==${HERMES_VERSION}" \
 && ln -s /opt/hermes/bin/hermes /usr/local/bin/hermes \
 && npm cache clean --force \
 && rm -rf /usr/local/lib/node_modules/npm /usr/local/lib/node_modules/corepack /usr/local/bin/npm /usr/local/bin/npx /usr/local/bin/corepack \
    /var/lib/apt/lists/* /root/.npm /root/.cache \
 && groupadd -g 10002 agent && useradd -u 10002 -g 10002 -d /workspace -M -s /bin/bash agent \
 && mkdir -p /workspace && chown 10002:10002 /workspace && chmod 0750 /workspace
COPY --chmod=0755 sandbox-init /usr/local/bin/sandbox-init
COPY --chmod=0755 agentd.py /opt/avraxe/agentd.py
COPY --chmod=0755 agent-runtimes /usr/local/bin/agent-runtimes
ENV HOME=/workspace LANG=C.UTF-8 DISABLE_AUTOUPDATER=1 CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC=1
USER 10002:10002
WORKDIR /workspace
CMD ["/usr/local/bin/sandbox-init"]
