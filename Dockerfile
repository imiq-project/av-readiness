FROM node:22
WORKDIR /app
COPY ./ /app
VOLUME [ "/data" ]
CMD [ "node", "server.js" ]
