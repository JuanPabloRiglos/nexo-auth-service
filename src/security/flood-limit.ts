// D5 de AUT-8: freno grueso por IP, anti-flood (no anti-fuerza bruta). Ventana fija de 60 s en
// memoria por proceso; que se multiplique por procesos no importa y no vale un write por
// request. El mapa está acotado: al llegar al tope expulsa la clave más vieja (rechazar al
// saturarse dejaría sin servicio a todos).
const WINDOW_MS = 60_000;
const MAX_KEYS = 10_000;

export type FloodDecision = { allowed: true } | { allowed: false; retryAfterS: number };

export const createFloodLimiter = (limitPerWindow: number, maxKeys: number = MAX_KEYS) => {
  const windows = new Map<string, { start: number; count: number }>();

  return (key: string, now: number = Date.now()): FloodDecision => {
    let entry = windows.get(key);
    if (entry !== undefined && now - entry.start >= WINDOW_MS) {
      windows.delete(key); // se reinserta al final: el orden del Map es el orden de antigüedad
      entry = undefined;
    }
    if (entry === undefined) {
      if (windows.size >= maxKeys) {
        const oldest = windows.keys().next();
        if (!oldest.done) windows.delete(oldest.value);
      }
      entry = { start: now, count: 0 };
      windows.set(key, entry);
    }
    if (entry.count >= limitPerWindow) {
      const retryAfterS = Math.ceil((entry.start + WINDOW_MS - now) / 1000);
      return { allowed: false, retryAfterS: Math.min(60, Math.max(1, retryAfterS)) };
    }
    entry.count++;
    return { allowed: true };
  };
};
