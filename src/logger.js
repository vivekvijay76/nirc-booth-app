'use strict';
// App logger (pino). Writes JSON lines to stdout (systemd journal) and to rotating files
// in LOG_DIR (default: <DATA_DIR>/logs/app.N.log, new file daily or at 10 MB, last 14 kept).
const path = require('path');
const pino = require('pino');

const DATA_DIR = process.env.DATA_DIR || path.join(__dirname, '..', 'data');
const LOG_DIR = process.env.LOG_DIR || path.join(DATA_DIR, 'logs');
const LOG_LEVEL = process.env.LOG_LEVEL || 'info';

const logger = pino({
  level: LOG_LEVEL,
  base: undefined, // drop pid/hostname from every line
  timestamp: pino.stdTimeFunctions.isoTime,
  // Never write secrets to the logs, even if a request or error object carries them.
  redact: {
    paths: ['password', '*.password', 'pass', '*.pass', 'req.headers.cookie', 'req.headers.authorization', 'headers.cookie'],
    censor: '[redacted]',
  },
  transport: {
    targets: [
      { target: 'pino/file', level: LOG_LEVEL, options: { destination: 1 } },
      {
        target: 'pino-roll',
        level: LOG_LEVEL,
        options: {
          file: path.join(LOG_DIR, 'app'),
          extension: '.log',
          frequency: 'daily',
          size: '10m',
          mkdir: true,
          limit: { count: 14 },
        },
      },
    ],
  },
});

module.exports = { logger, LOG_DIR };
