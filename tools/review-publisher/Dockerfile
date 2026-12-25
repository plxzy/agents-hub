FROM node:26.15.1-trixie-slim@sha256:a74d637856659a6f5bb7e8e815a0c9c0be1901711ae0d0279c1e8a53e8d0c27e
RUN apt-get update && apt-get install -y --no-install-recommends git ca-certificates tini && rm -rf /var/lib/apt/lists/*
WORKDIR /opt/workflow
COPY agent-workflow/run-artifact-contract.mjs agent-workflow/run-artifact-contract.mjs
COPY agent-workflow/run-continuation.mjs agent-workflow/run-continuation.mjs
COPY tools/review-publisher tools/review-publisher
# Public application files must be readable even when the build context uses a private umask.
RUN chmod -R a+rX /opt/workflow
USER node
ENTRYPOINT ["/usr/bin/tini", "--"]
CMD ["node", "tools/review-publisher/server.mjs", "/config/publisher.json"]
