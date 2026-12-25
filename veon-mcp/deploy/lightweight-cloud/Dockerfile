FROM node:22-alpine

ENV NODE_ENV=production \
    VEON_HOST=0.0.0.0 \
    VEON_PORT=8787 \
    VEON_DATA_DIR=/data \
    VEON_TTL_HOURS=24 \
    VEON_RATE_LIMIT=240

WORKDIR /app

COPY --chown=node:node package.json ./
COPY --chown=node:node bin/ ./bin/
COPY --chown=node:node src/ ./src/

RUN mkdir -p /data && chown node:node /data && chmod 700 /data

USER node

EXPOSE 8787

HEALTHCHECK --interval=30s --timeout=5s --start-period=5s --retries=3 \
  CMD node -e "fetch('http://127.0.0.1:' + (process.env.VEON_PORT || 8787) + '/healthz').then(r=>process.exit(r.ok?0:1)).catch(()=>process.exit(1))"

CMD ["sh", "-c", "exec node bin/veon.js relay --host \"${VEON_HOST}\" --port \"${VEON_PORT}\" --data-dir \"${VEON_DATA_DIR}\" --ttl-hours \"${VEON_TTL_HOURS}\" --rate-limit \"${VEON_RATE_LIMIT}\""]
