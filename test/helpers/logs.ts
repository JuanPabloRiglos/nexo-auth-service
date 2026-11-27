// Captura en memoria lo que escribe el logger de la app (pasa como `deps.logStream`).
// pino escribe una línea JSON por llamada a `write`; se separa por `\n` por las dudas.
export type CapturedLogs = {
  stream: { write(line: string): void };
  raw(): string[];
  lines(): Record<string, unknown>[];
};

export function captureLogs(): CapturedLogs {
  const chunks: string[] = [];
  const raw = (): string[] =>
    chunks.flatMap((chunk) => chunk.split('\n')).filter((line) => line.trim() !== '');
  return {
    stream: { write: (line: string) => void chunks.push(line) },
    raw,
    lines: () => raw().map((line) => JSON.parse(line) as Record<string, unknown>),
  };
}
