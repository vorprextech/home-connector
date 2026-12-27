FROM node:24-alpine
LABEL io.hass.version="1.1.0" io.hass.type="app" io.hass.arch="aarch64|amd64"
COPY connector.ts package.json /app/
CMD ["node", "/app/connector.ts"]
