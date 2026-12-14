FROM node:22-bookworm-slim
WORKDIR /app
COPY --chown=node:node package.json server.mjs operations.mjs ./
COPY --chown=node:node lib ./lib
COPY --chown=node:node public ./public
RUN mkdir /data && chown node:node /data
USER node
ENV HOST=0.0.0.0 PORT=8080 SECURE_COOKIES=1 TOZAPULSE_DB=/data/tozapulse.sqlite TOZAPULSE_SCOPE=region
EXPOSE 8080
HEALTHCHECK --interval=30s --timeout=5s --start-period=10s --retries=3 \
  CMD node -e "fetch('http://127.0.0.1:'+(process.env.PORT||8080)+'/healthz').then(r=>process.exit(r.ok?0:1)).catch(()=>process.exit(1))"
CMD ["node", "server.mjs"]
