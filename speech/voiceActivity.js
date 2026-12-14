/**
 * Finds speech and pauses in 16-bit mono PCM by loudness, 20 ms at a time.
 */
const FRAME_MS = 20;
const MIN_SPEECH_MS = Number(process.env.SPEECH_VAD_MIN_SPEECH_MS || 160);
// Soft speakers reach only about 250 RMS; the measured background noise keeps
// this low floor from turning a noisy room into speech.
const MIN_RMS = Number(process.env.SPEECH_VAD_MIN_RMS || 220);
const NOISE_FACTOR = 2.8;
const START_NOISE = 150;
// Too soft to be taken for speech, but clearly more than the silent room.
const SOFT_RMS = 90;
const SOFT_FACTOR = 2;
const SOFT_RUN_MS = 60;
const FORGET_SOFT_MS = 5000;
// One loud frame in a pause (a click, a cough) does not continue the sentence.
const RESUME_MS = 40;

class VoiceActivity {
  constructor(sampleRate = 16000) {
    this.sampleRate = sampleRate;
    this.frameBytes = Math.max(160, Math.round((sampleRate * FRAME_MS) / 1000)) * 2;
    this.noiseFloor = START_NOISE;
    this.carry = Buffer.alloc(0);
    /** Seconds of audio heard since the session started. */
    this.clock = 0;
    this.reset();
  }

  /** A sentence was taken: listen for the next one. */
  reset() {
    this.speaking = false;
    this.speechMs = 0;
    this.silenceMs = 0;
    this.sentenceMs = 0;
    this.loudRunMs = 0;
    this.softMs = 0;
    this.softRunMs = 0;
    this.sinceSoftMs = 0;
    /** Clock time when the last speech was heard (0 = none yet). */
    this.lastSpeechAt = 0;
  }

  /**
   * Whether there was any sound that could be a soft voice. A recogniser may
   * imagine a word in a silent room; without this it is not believed.
   */
  get heardSound() {
    return this.speaking || this.softMs >= MIN_SPEECH_MS;
  }

  /** Returns true when this audio started a new sentence. */
  push(chunk) {
    let started = false;
    const pcm = this.carry.length ? Buffer.concat([this.carry, chunk]) : chunk;
    let offset = 0;
    for (; offset + this.frameBytes <= pcm.length; offset += this.frameBytes) {
      if (this.pushFrame(pcm, offset)) started = true;
    }
    this.carry = Buffer.from(pcm.subarray(offset));
    return started;
  }

  pushFrame(pcm, offset) {
    let sum = 0;
    for (let i = offset; i < offset + this.frameBytes; i += 2) {
      const sample = pcm.readInt16LE(i);
      sum += sample * sample;
    }
    const rms = Math.sqrt(sum / (this.frameBytes / 2));
    const loud = rms >= Math.max(MIN_RMS, this.noiseFloor * NOISE_FACTOR);
    if (rms >= Math.max(SOFT_RMS, this.noiseFloor * SOFT_FACTOR)) {
      this.softRunMs += FRAME_MS;
      if (this.softRunMs >= SOFT_RUN_MS) {
        this.softMs += this.softRunMs === SOFT_RUN_MS ? SOFT_RUN_MS : FRAME_MS;
        this.sinceSoftMs = 0;
      }
    } else {
      this.softRunMs = 0;
      this.sinceSoftMs += FRAME_MS;
      if (this.sinceSoftMs > FORGET_SOFT_MS) this.softMs = 0;
    }
    this.clock += FRAME_MS / 1000;

    // Follows the room down quickly and up slowly, so steady noise (a fan,
    // traffic) stops counting as speech. Slower still during a sentence: a
    // long one must not raise the floor until its own words count as noise.
    const rise = this.speaking ? 0.0005 : 0.002;
    this.noiseFloor =
      rms < this.noiseFloor
        ? this.noiseFloor * 0.9 + rms * 0.1
        : this.noiseFloor * (1 - rise) + rms * rise;

    let started = false;
    if (loud) {
      this.loudRunMs += FRAME_MS;
      this.speechMs += FRAME_MS;
      if (!this.speaking && this.speechMs >= MIN_SPEECH_MS) {
        this.speaking = true;
        started = true;
      }
    } else {
      this.loudRunMs = 0;
    }
    if (loud && (this.loudRunMs >= RESUME_MS || !this.speaking)) {
      this.silenceMs = 0;
      this.lastSpeechAt = this.clock;
    } else {
      this.silenceMs += FRAME_MS;
      // Short sounds that never became speech are forgotten.
      if (!this.speaking && this.silenceMs > 300) this.speechMs = 0;
    }
    if (this.speaking) this.sentenceMs += FRAME_MS;
    return started;
  }
}

module.exports = { VoiceActivity };
