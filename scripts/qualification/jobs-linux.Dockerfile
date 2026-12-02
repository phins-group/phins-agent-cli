# Local qualification only. Build using an allowlisted source export as context.
FROM oven/bun:1.3.12 AS bun
FROM node:24-bookworm-slim
COPY --from=bun /usr/local/bin/bun /usr/local/bin/bun
RUN apt-get update && apt-get install --no-install-recommends -y \
    bubblewrap socat ripgrep git curl libseccomp2 ca-certificates \
    && rm -rf /var/lib/apt/lists/*
RUN npm install --global pnpm@10.26.0 --ignore-scripts
WORKDIR /work
COPY package.json pnpm-workspace.yaml pnpm-lock.yaml ./
COPY packages/engine/package.json packages/engine/package.json
COPY packages/terminal/package.json packages/terminal/package.json
RUN pnpm install --frozen-lockfile --ignore-scripts
COPY . .
RUN pnpm build && chmod -R a+rX /work
USER nobody
ENV PHINS_TEST_HOME=/tmp/phins-linux-fixture \
    PHINS_TEST_MANAGED_CONFIG_DIR=/tmp/phins-linux-fixture/managed \
    PHINS_DISABLE_MODELS_FETCH=true \
    PHINS_DISABLE_AUTOUPDATE=true
WORKDIR /work/packages/engine
CMD ["bun", "test", "test/job-http.test.ts", "test/job-http-private.test.ts", "test/job-http-ipv6.test.ts", "test/job-sandbox-linux.test.ts", "test/job-sandbox-temp.test.ts", "test/job-sandbox-files.test.ts", "test/job-process.test.ts", "test/job-execution.test.ts", "test/job-instructions.test.ts", "test/job-artifacts.test.ts", "test/job-artifact-store.test.ts", "test/job-build-profile.test.ts", "test/job-build-tree.test.ts", "test/profiles.test.ts", "test/job-search.test.ts", "test/session-coding-workflow.test.ts"]
