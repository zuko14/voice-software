// Local energy voice activity detector over 20 ms s16le 8 kHz windows (05 §4.2).
// Time advances strictly by samples received so frame boundaries and CPU load never drift it.
const WINDOW_MS = 20;
const WINDOW_SAMPLES = 160;
const WINDOW_BYTES = WINDOW_SAMPLES * 2;
const NOISE_EMA = 0.02;
const SPEECH_START_DB = 9;
const SPEECH_HOLD_DB = 5;
const ONSET_WINDOWS = 4; // > 3 windows (80 ms) so a 60 ms click is not treated as speech
const STEADY_WINDOWS = 60; // 1.2 s of flat energy re-anchors the noise floor (< 2 s for a steady fan)
const STEADY_TOLERANCE_DB = 3;

export class EnergyVad {
  speaking = false;
  silenceMs = 0;
  speechMs = 0;

  #window = Buffer.allocUnsafe(WINDOW_BYTES);
  #pos = 0;
  #noise = -60;
  #speechWindows = 0;
  #flatWindows = 0;
  #flatMean = -60;

  push(pcm: Buffer): void {
    let offset = 0;
    while (offset < pcm.length) {
      const take = Math.min(WINDOW_BYTES - this.#pos, pcm.length - offset);
      pcm.copy(this.#window, this.#pos, offset, offset + take);
      this.#pos += take;
      offset += take;
      if (this.#pos === WINDOW_BYTES) {
        this.#processWindow();
        this.#pos = 0;
      }
    }
  }

  #processWindow(): void {
    let sumSq = 0;
    for (let i = 0; i < WINDOW_BYTES; i += 2) {
      const s = this.#window.readInt16LE(i);
      sumSq += s * s;
    }
    const rms = Math.sqrt(sumSq / WINDOW_SAMPLES) / 32768;
    const db = rms > 1e-5 ? 20 * Math.log10(rms) : -100;

    if (!this.speaking) {
      this.#noise = (1 - NOISE_EMA) * this.#noise + NOISE_EMA * db;
      this.silenceMs += WINDOW_MS;
      if (db > this.#noise + SPEECH_START_DB) {
        this.#speechWindows++;
        if (this.#speechWindows >= ONSET_WINDOWS) {
          this.speaking = true;
          this.silenceMs = 0;
          this.speechMs = this.#speechWindows * WINDOW_MS;
          this.#flatWindows = 1;
          this.#flatMean = db;
        }
      } else {
        this.#speechWindows = 0;
      }
      return;
    }

    if (db < this.#noise + SPEECH_HOLD_DB) {
      this.speaking = false;
      this.speechMs = 0;
      this.silenceMs = WINDOW_MS;
      this.#speechWindows = 0;
      this.#flatWindows = 0;
      return;
    }

    this.speechMs += WINDOW_MS;
    this.silenceMs = 0;

    if (Math.abs(db - this.#flatMean) <= STEADY_TOLERANCE_DB) {
      this.#flatWindows++;
      this.#flatMean = 0.9 * this.#flatMean + 0.1 * db;
      if (this.#flatWindows >= STEADY_WINDOWS) {
        this.#noise = this.#flatMean;
        this.speaking = false;
        this.speechMs = 0;
        this.silenceMs = WINDOW_MS;
        this.#speechWindows = 0;
        this.#flatWindows = 0;
      }
    } else {
      this.#flatWindows = 1;
      this.#flatMean = db;
    }
  }
}
