FROM node:24-alpine
WORKDIR /app
COPY server.js ./
ENV PORT=4010
USER node
EXPOSE 4010
HEALTHCHECK --interval=10s --timeout=3s --retries=3 \
  CMD wget -qO- http://127.0.0.1:4010/health || exit 1
CMD ["node", "server.js"]
