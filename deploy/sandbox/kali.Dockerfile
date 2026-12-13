# Avraxe sandbox profile "kali": web application assessment tools for AUTHORIZED, SCOPED
# engagements only. Same isolation as every profile: uid 10002 (no host account), read-only
# root filesystem, all capabilities dropped, no network interface. HTTP(S) reaches only the
# engagement's scope through the egress proxy credential the broker binds to the session.
# Raw-socket tools (nmap SYN scans, etc.) cannot work here by design; see docs/SECURITY_ASSESSMENTS.md.
FROM kalilinux/kali-rolling@sha256:a79b63a1439fb97f56f1029996d85769660f739127ea1137e7f633b95aed9b93
RUN apt-get update \
 && DEBIAN_FRONTEND=noninteractive apt-get install -y --no-install-recommends \
      bash coreutils ca-certificates curl git jq python3 procps less socat \
      nikto whatweb sqlmap ffuf testssl.sh wafw00f \
 && rm -rf /var/lib/apt/lists/* \
 && groupadd --gid 10002 agent \
 && useradd --uid 10002 --gid 10002 --home-dir /workspace --no-create-home --shell /bin/bash agent \
 && mkdir -p /workspace && chown 10002:10002 /workspace && chmod 0750 /workspace
COPY --chmod=0755 sandbox-init /usr/local/bin/sandbox-init
COPY --chmod=0755 agentd.py /opt/avraxe/agentd.py
USER 10002:10002
WORKDIR /workspace
CMD ["/usr/local/bin/sandbox-init"]
