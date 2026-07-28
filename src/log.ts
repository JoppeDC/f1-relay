type Level = 'debug' | 'info' | 'warn' | 'error';

const ORDER: Level[] = ['debug', 'info', 'warn', 'error'];
const envLevel = ORDER.indexOf((process.env.LOG_LEVEL as Level) ?? 'info');
const threshold = envLevel === -1 ? 1 : envLevel;

function emit(level: Level, msg: string): void {
  if (ORDER.indexOf(level) < threshold) return;
  const line = `${new Date().toISOString()} [${level}] ${msg}`;
  if (level === 'warn' || level === 'error') console.error(line);
  else console.log(line);
}

export const log = {
  debug: (m: string) => emit('debug', m),
  info: (m: string) => emit('info', m),
  warn: (m: string) => emit('warn', m),
  error: (m: string) => emit('error', m),
};
