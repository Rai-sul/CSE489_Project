/**
 * Calls `send` at most once per `intervalMs`.
 *
 * The first value goes out at once. Values that arrive inside the window
 * replace each other, and the newest is sent when the window ends, so the
 * last one is never lost (a car that stops still reports where it stopped).
 */
export function throttleLatest<T>(send: (value: T) => void, intervalMs: number) {
  let lastSentAt = -Infinity;
  let held: { value: T } | null = null;
  let timer: ReturnType<typeof setTimeout> | null = null;

  const sendNow = (value: T) => {
    lastSentAt = Date.now();
    send(value);
  };

  const sendHeld = () => {
    timer = null;
    if (!held) return;
    const { value } = held;
    held = null;
    sendNow(value);
  };

  return {
    push(value: T) {
      // Capped at one window: a phone clock set back mid-trip must not hold
      // positions for as long as the jump.
      const wait = Math.min(intervalMs, lastSentAt + intervalMs - Date.now());
      if (wait <= 0) {
        // Android stops JS timers while the app is in the background, so a
        // delayed send may still be waiting; this newer value replaces it.
        if (timer) clearTimeout(timer);
        timer = null;
        held = null;
        sendNow(value);
        return;
      }
      held = { value };
      if (!timer) timer = setTimeout(sendHeld, wait);
    },
    cancel() {
      if (timer) clearTimeout(timer);
      timer = null;
      held = null;
    },
  };
}
