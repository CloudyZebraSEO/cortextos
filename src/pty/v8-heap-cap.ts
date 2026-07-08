const OLD_SPACE_RE = /^--max[-_]old[-_]space[-_]size(?:=.*)?$/;
const MIN_HEAP_MB = 256;
const MAX_HEAP_MB = 4096;

export function isValidV8HeapCap(value: unknown): value is number {
  return typeof value === 'number'
    && Number.isInteger(value)
    && value >= MIN_HEAP_MB
    && value <= MAX_HEAP_MB;
}

export function applyV8HeapCap(
  env: Record<string, string>,
  agentName: string,
  capMb: unknown,
  runtime: string,
): void {
  if (capMb === undefined || capMb === null) return;

  if (!isValidV8HeapCap(capMb)) {
    console.warn(
      `[v8-heap-cap] ${agentName}: ignoring invalid v8_heap_mb=${JSON.stringify(capMb)} ` +
        `(expected integer ${MIN_HEAP_MB}-${MAX_HEAP_MB})`,
    );
    return;
  }

  const existing = splitNodeOptions(env.NODE_OPTIONS || '')
    .filter((token) => !OLD_SPACE_RE.test(token));
  existing.push(`--max-old-space-size=${capMb}`);
  env.NODE_OPTIONS = existing.join(' ');
  console.log(`[v8-heap-cap] ${agentName}: applied ${capMb} MB old-space cap for ${runtime}`);
}

function splitNodeOptions(value: string): string[] {
  return value
    .split(/\s+/)
    .map((token) => token.trim())
    .filter(Boolean);
}
