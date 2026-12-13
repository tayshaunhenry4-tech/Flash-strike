import pino from 'pino';

export function createLogger(level = process.env.LOG_LEVEL ?? 'info') {
  const pretty = process.env.NODE_ENV !== 'production';
  return pino({
    level,
    redact: ['*.token', '*.METAAPI_TOKEN', 'token', 'req.headers["x-admin-key"]'],
    ...(pretty
      ? { transport: { target: 'pino-pretty', options: { colorize: true, translateTime: 'HH:MM:ss' } } }
      : {}),
  });
}

export type Logger = ReturnType<typeof createLogger>;
