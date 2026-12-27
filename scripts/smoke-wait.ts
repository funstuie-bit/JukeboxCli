import { setTimeout as sleep } from "node:timers/promises";

export function polling(timeoutMs: number, intervalMs: number, message: () => string) {
  return async (ready: () => boolean, timeout = timeoutMs) => {
    const deadline = Date.now() + timeout;
    while (!ready()) {
      if (Date.now() >= deadline) throw new Error(message());
      await sleep(intervalMs);
    }
  };
}
