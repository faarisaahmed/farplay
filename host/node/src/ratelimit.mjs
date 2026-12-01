// A token bucket: `rate` messages a second on average, bursts of up to `burst`. Excess messages are dropped, so a
// runaway or hostile page can't flood the host (or the Pad) with events.
export class RateLimiter {
  constructor({ rate, burst = rate, now = () => performance.now() }) {
    this.rate = rate;
    this.burst = burst;
    this.now = now;
    this.tokens = burst;
    this.last = now();
  }
  take() {
    const t = this.now();
    this.tokens = Math.min(this.burst, this.tokens + (t - this.last) * this.rate / 1000);
    this.last = t;
    if (this.tokens < 1) return false;
    this.tokens -= 1;
    return true;
  }
}

// Limits per viewer. Controller states come on every change and every 50 ms while something is held (sticks move at
// the screen's refresh rate, up to 120 Hz).
export const PAD_RATE = { rate: 250, burst: 60 };
export const CONTROL_RATE = { rate: 20, burst: 40 };
