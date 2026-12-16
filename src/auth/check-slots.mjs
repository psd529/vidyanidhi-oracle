// Bounded waiting room for CPU-heavy password checks.
// A short burst of valid sign-ins waits for a free slot instead of being refused.
export function createCheckSlots({ max = 2, queueLimit = 24, waitMs = 4000 } = {}) {
  let active = 0;
  const waiting = [];
  function grant() {
    let done = false;
    return () => {
      if (done) return;
      done = true;
      const next = waiting.shift();
      if (next) {
        clearTimeout(next.timer);
        next.resolve(grant());
      } else {
        active--;
      }
    };
  }
  return {
    acquire() {
      if (active < max) {
        active++;
        return Promise.resolve(grant());
      }
      if (waiting.length >= queueLimit) return Promise.resolve(null);
      return new Promise(resolve => {
        const entry = { resolve, timer: null };
        entry.timer = setTimeout(() => {
          const index = waiting.indexOf(entry);
          if (index >= 0) waiting.splice(index, 1);
          resolve(null);
        }, waitMs);
        entry.timer.unref?.();
        waiting.push(entry);
      });
    },
    get active() { return active; },
    get waiting() { return waiting.length; },
  };
}
