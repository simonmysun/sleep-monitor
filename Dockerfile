FROM node:24.22.1-alpine

WORKDIR /app

COPY package.json package-lock.json ./
RUN npm ci --omit=dev

COPY tsconfig.json ./
COPY src ./src

ENV DATA_DIR=/data
ENV PORT=3000
ENV HOST=0.0.0.0

VOLUME ["/data"]
EXPOSE 3000

ENTRYPOINT ["node", "src/cli.ts"]
CMD ["serve"]
