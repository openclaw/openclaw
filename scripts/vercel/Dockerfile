# Vercel Container Runtime image for OpenClaw.
# Vercel builds this Dockerfile when the project root is scripts/vercel and
# routes HTTP and WebSocket traffic to PORT (port 80 by default).
#
# Pin a released image by replacing :latest with a digest from
# https://github.com/openclaw/openclaw/pkgs/container/openclaw
ARG OPENCLAW_IMAGE=ghcr.io/openclaw/openclaw:latest
FROM ${OPENCLAW_IMAGE}

USER root
COPY entrypoint.sh /usr/local/bin/vercel-entrypoint.sh
RUN chmod 0755 /usr/local/bin/vercel-entrypoint.sh
USER node

# Keep state on the instance's writable filesystem, not the 512 MiB /tmp
# mount. Files stay instance-local and disappear when the instance stops.
ENV HOME=/home/node \
    OPENCLAW_STATE_DIR=/home/node/.openclaw \
    OPENCLAW_CONFIG_PATH=/home/node/.openclaw/openclaw.json \
    OPENCLAW_CONFIG_DIR=/home/node/.openclaw \
    OPENCLAW_WORKSPACE_DIR=/home/node/.openclaw/workspace \
    OPENCLAW_GATEWAY_PORT=80 \
    OPENCLAW_DISABLE_BONJOUR=1 \
    PORT=80

EXPOSE 80

ENTRYPOINT ["tini", "-s", "--", "/usr/local/bin/vercel-entrypoint.sh"]
CMD ["node", "openclaw.mjs", "gateway"]
