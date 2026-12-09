FROM node:24-bookworm-slim
WORKDIR /app
COPY package.json ./
COPY services/api ./services/api
COPY apps/web ./apps/web
RUN mkdir -p /var/lib/operator && chown node:node /var/lib/operator
USER node
ENV OPERATOR_HOST=0.0.0.0 OPERATOR_DB=/var/lib/operator/operator.db
EXPOSE 8787
HEALTHCHECK --interval=30s --timeout=5s CMD node -e "fetch('http://127.0.0.1:8787/health').then(r=>process.exit(r.ok?0:1)).catch(()=>process.exit(1))"
CMD ["node","services/api/server.js"]
