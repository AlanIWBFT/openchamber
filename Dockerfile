# syntax=docker/dockerfile:1
FROM node:26-slim AS node-runtime

FROM oven/bun:1.5.0 AS runtime
WORKDIR /home/openchamber

COPY --from=node-runtime /usr/local/bin/node /usr/local/bin/node
COPY --from=node-runtime /usr/local/lib/node_modules /usr/local/lib/node_modules
RUN ln -s /usr/local/lib/node_modules/npm/bin/npm-cli.js /usr/local/bin/npm \
  && ln -s /usr/local/lib/node_modules/npm/bin/npx-cli.js /usr/local/bin/npx

RUN apt-get update && apt-get install -y --no-install-recommends \
  bash \
  bzip2 \
  ca-certificates \
  git \
  less \
  libatomic1 \
  openssh-client \
  python3 \
  && rm -rf /var/lib/apt/lists/*

# Replace the base image's 'bun' user (UID 1000) with 'openchamber'
# so mounted volumes with 1000:1000 ownership work correctly.
RUN userdel bun \
  && groupadd -g 1000 openchamber \
  && useradd -u 1000 -g 1000 -m -s /bin/bash openchamber \
  && chown -R openchamber:openchamber /home/openchamber

# Switch to openchamber user
USER openchamber

ENV NPM_CONFIG_PREFIX=/home/openchamber/.npm-global
ENV PATH=${NPM_CONFIG_PREFIX}/bin:${PATH}

RUN npm config set prefix /home/openchamber/.npm-global && mkdir -p /home/openchamber/.npm-global && \
  mkdir -p /home/openchamber/.local /home/openchamber/.config /home/openchamber/.ssh /home/openchamber/workspaces

# cloudflared 2026.3.0 - update digest explicitly when upgrading
COPY --from=cloudflare/cloudflared@sha256:6d91c121b803126f7a5344005d17a9324788fc09d305b6e2560ec6040a7ae283 /usr/local/bin/cloudflared /usr/local/bin/cloudflared

ENV NODE_ENV=production
# The base image ships with the POSIX locale, which makes bash readline treat
# every byte of a multibyte character separately in the built-in terminal.
ENV LANG=C.UTF-8

COPY scripts/docker-entrypoint.sh /home/openchamber/openchamber-entrypoint.sh
COPY scripts/docker-healthcheck.sh /home/openchamber/openchamber-healthcheck.sh

# Build from a prepared fork Web tarball supplied in the build context.
ARG WEB_PACKAGE
COPY --chown=openchamber:openchamber ${WEB_PACKAGE} /home/openchamber/web.tgz
COPY package.json /home/openchamber/source-package.json
RUN test "$(uname -m)" = x86_64 \
  && npm install --global --no-audit --no-fund ./web.tgz \
  && node --input-type=module -e 'import fs from "node:fs"; import {execFileSync} from "node:child_process"; const web=JSON.parse(execFileSync("openchamber",["--version","--json"],{encoding:"utf8"})); const source=JSON.parse(fs.readFileSync("source-package.json")); if(web.distribution!=="openchamber" || web.version!==source.version) throw Error("Wrong fork Web package"); const backend=JSON.parse(execFileSync(process.execPath,[`${process.env.NPM_CONFIG_PREFIX}/lib/node_modules/@openchamber/web/build/opencode-server/serve.mjs`,"--openchamber-info"],{encoding:"utf8"})); if(backend.distribution!=="openchamber" || backend.version!==source.dependencies["@opencode/client"]) throw Error("Wrong bundled OpenCode service");'

EXPOSE 3000

HEALTHCHECK --interval=30s --timeout=10s --start-period=45s --retries=3 \
  CMD ["sh", "/home/openchamber/openchamber-healthcheck.sh"]

ENTRYPOINT ["sh", "/home/openchamber/openchamber-entrypoint.sh"]
