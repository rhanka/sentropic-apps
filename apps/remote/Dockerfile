FROM node:22.22.1-alpine3.23@sha256:8094c002d08262dba12645a3b4a15cd6cd627d30bc782f53229a2ec13ee22a00
WORKDIR /home/node
COPY --chown=node:node apps/remote/package.json apps/remote/package-lock.json ./
USER node
RUN npm ci --omit=dev --ignore-scripts --no-audit --no-fund
COPY apps/remote/src ./src
EXPOSE 8080
# RM-L5 stages the image before the HTTP bootstrap lands.
CMD ["node", "-e", "throw new Error('Remote HTTP bootstrap is pending')"]
