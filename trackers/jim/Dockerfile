FROM node:22-alpine

# pdftotext reads the course programme PDF
RUN apk add --no-cache poppler-utils

WORKDIR /app
COPY package.json tracker.mjs ./
# config.json and state.json come in via a mounted volume (see docker-compose.yml)

# One check, then exit: ../run-loop.sh repeats it on the schedule in data/next-run.
CMD ["node", "tracker.mjs", "--once"]
