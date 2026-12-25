# Crema server: the optional AI add-on, on :8787. It also serves the web app.
# Each release publishes this image, for Intel/AMD and ARM, as
# ghcr.io/gauravawadhwal/crema. See docs/install.md.
#
#   docker run -d -p 8787:8787 --env-file .env -v crema-images:/data ghcr.io/gauravawadhwal/crema
#
# Nothing about one home goes in here. Keys, addresses and logins come from the
# environment and the volumes when the container starts.
#
# To use a Claude or ChatGPT subscription instead of an API key, name their CLIs
# in AI_CLIS. The container fetches them into /data when it starts
# (docker/install-clis.mjs). Codex keeps its login in /home/node/.codex; give it a
# volume and log in once from inside the container.
FROM node:22-slim
LABEL org.opencontainers.image.source="https://github.com/gauravawadhwal/crema" \
      org.opencontainers.image.description="Crema server for the Decent DE1" \
      org.opencontainers.image.licenses="MIT"

# The slim image has no CA certificates. Node brings its own, but the CLIs are
# native binaries that use the system's, so without them every HTTPS call fails.
RUN apt-get update && apt-get install -y --no-install-recommends ca-certificates && rm -rf /var/lib/apt/lists/*

WORKDIR /app
COPY package.json package-lock.json ./
RUN npm ci --omit=dev && npm cache clean --force
COPY docker ./docker
COPY server ./server
COPY skin ./skin
# Phones get their page from here, so it has to say which version it is.
RUN node docker/stamp-version.mjs skin/index.html

# /data keeps a cache of roaster product photos and the AI CLIs.
# The Codex login folder is created here so a new named volume mounted on it
# is owned by the node user; otherwise Docker creates it owned by root and
# Codex can't save its login or refreshed tokens.
RUN mkdir -p /data /home/node/.codex && chown node:node /data /home/node/.codex
USER node
# The CLIs come last on the PATH, so nothing in /data can stand in for node or npm.
ENV NODE_ENV=production PORT=8787 HOST=0.0.0.0 CREMA_IMAGES=/data/images PATH=$PATH:/data/cli/current/node_modules/.bin
VOLUME /data
EXPOSE 8787
CMD ["sh", "docker/start.sh"]
