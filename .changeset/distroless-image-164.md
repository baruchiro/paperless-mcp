---
"@baruchiro/paperless-mcp": patch
---

Build the Docker production image on the distroless Node.js 24 nonroot base. The image drops the Debian userland and bundled npm, shrinks, and runs as UID 65532 instead of root. It no longer contains a shell, so `docker exec` into the container needs a debug variant.
