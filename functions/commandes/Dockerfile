FROM node:22-alpine
WORKDIR /function
COPY package.json package-lock.json ./
RUN npm ci --omit=dev
COPY actions.mjs logic.mjs index.mjs ./
USER node
EXPOSE 8080
CMD ["node", "index.mjs"]
