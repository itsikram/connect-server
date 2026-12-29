/**
 * One Deepgram live connection for one language. Results are kept with their
 * position in the audio, so a sentence is cut out by time: words that arrive
 * late can neither get lost nor show up twice in the next sentence.
 */
const { LiveTranscriptionEvents } = require("@deepgram/sdk");
const { countWords, isUnexpectedScript, normalizeText } = require("./spokenText");

const EVENTS = {
  Open: LiveTranscriptionEvents?.Open || "open",
  Close: LiveTranscriptionEvents?.Close || "close",
  Error: LiveTranscriptionEvents?.Error || "error",
  Transcript: LiveTranscriptionEvents?.Transcript || "Results",
};

// Nova-3 is the Deepgram model that knows Bangla; nova-2 does not.
const MODEL = /^nova-2/i.test(process.env.DEEPGRAM_MODEL || "")
  ? process.env.DEEPGRAM_BANGLA_MODEL || "nova-3"
  : process.env.DEEPGRAM_MODEL || "nova-3";
// Words of the app itself. They keep commands right in a noisy room, where
// "ডার্ক মোড" otherwise becomes "ডার্ক মোট" and "খোলো" becomes "হল".
const KEYTERMS = {
  bn: [
    "কল করো", "কল দাও", "ভিডিও কল", "অডিও কল", "মেসেজ", "মেসেজ পাঠাও", "পাঠান",
    "ডার্ক মোড", "নোটিফিকেশন", "প্রোফাইল", "সেটিংস", "ইউটিউব", "ফেসবুক", "পোস্ট",
    "স্টোরি", "রিলস", "লুডো", "দাবা", "ক্যারম", "চোর পুলিশ", "কল ব্রেক", "পুল", "নোট", "টাস্ক", "ক্যালেন্ডার", "ওয়াকি টকি",
    "ফ্রেন্ড", "কানেক্ট", "খোলো", "খুলুন", "চালু করো", "বন্ধ করো", "থামো",
  ],
  en: [
    "call", "video call", "message", "dark mode", "notifications", "profile",
    "settings", "YouTube", "ludo", "chess", "carrom", "chor police", "call break", "8 ball pool", "walkie-talkie", "Connect",
  ],
};
// Pause after which Deepgram settles its words. Short, because the session
// itself decides where a sentence ends.
const ENDPOINTING_MS = Number(process.env.SPEECH_ENDPOINTING_MS || 250);
const OPEN_TIMEOUT_MS = 6000;
// Deepgram settles its words by itself in the pause after them. In a noisy room
// it may miss the pause, so it is asked after this long without any progress.
// Asking while it is still catching up cuts a word in two, and its first answer
// takes longer than the next ones.
const NUDGE_MS = 900;
const FIRST_NUDGE_MS = 1800;
// A settled result may end this much before the last sound and still cover it.
const TIME_SLACK_S = 0.15;
// A live result that already includes this much silence after the last sound
// has all its words; settling it would only take another second.
const HEARD_SILENCE_S = 0.2;
// However long Deepgram keeps catching up, the user gets an answer after this.
const MAX_SETTLE_MS = 8000;

class LiveStream {
  /**
   * @param {object} client Deepgram client
   * @param {{language: "bn"|"en", sampleRate: number, startAt?: number,
   *   onText: () => void, onFail: (stream: LiveStream, error: Error) => void}} options
   */
  constructor(client, { language, sampleRate, startAt = 0, onText, onFail }) {
    this.language = language;
    this.bytesPerSecond = sampleRate * 2;
    /** Session time at which this connection's audio begins. */
    this.startAt = startAt;
    this.onText = onText;
    this.onFail = onFail;
    this.open = false;
    this.closed = false;
    this.queue = [];
    this.results = [];
    this.interim = null;
    this.settledUntil = startAt;
    this.heardUntil = startAt;
    this.waiters = new Set();

    this.connection = client.listen.live({
      model: MODEL,
      language: language === "bn" ? "bn" : "en-US",
      encoding: "linear16",
      sample_rate: sampleRate,
      channels: 1,
      interim_results: true,
      punctuate: true,
      smart_format: true,
      endpointing: ENDPOINTING_MS,
      keyterm: KEYTERMS[language],
    });
    this.openTimer = setTimeout(
      () => this.fail(new Error("Deepgram did not answer")),
      OPEN_TIMEOUT_MS,
    );
    this.connection.on(EVENTS.Open, () => this.handleOpen());
    this.connection.on(EVENTS.Transcript, (payload) => this.handleResult(payload));
    this.connection.on(EVENTS.Error, (error) =>
      this.fail(error instanceof Error ? error : new Error(error?.message || "Deepgram error")),
    );
    this.connection.on(EVENTS.Close, () => this.fail(new Error("Deepgram closed the stream")));
  }

  handleOpen() {
    if (this.closed) return;
    clearTimeout(this.openTimer);
    this.open = true;
    this.queue.splice(0).forEach((chunk) => this.transmit(chunk));
    this.waiters.forEach((check) => check());
  }

  send(chunk) {
    if (this.closed) return;
    if (this.open) this.transmit(chunk);
    else this.queue.push(chunk);
  }

  transmit(chunk) {
    try {
      this.connection.send(chunk);
    } catch (error) {
      this.fail(error);
    }
  }

  handleResult(payload) {
    if (this.closed) return;
    const alternative = payload?.channel?.alternatives?.[0] || {};
    const start = this.startAt + (Number(payload?.start) || 0);
    const end = start + (Number(payload?.duration) || 0);
    const text = normalizeText(alternative.transcript);
    const entry =
      text && !isUnexpectedScript(text)
        ? {
            start,
            end,
            text,
            confidence: Number(alternative.confidence) || 0,
            words: (alternative.words || []).map((word) => ({
              at: this.startAt + (Number(word.start) || 0),
              text: word.punctuated_word || word.word || "",
            })),
          }
        : null;
    this.heardUntil = Math.max(this.heardUntil, end);
    if (payload?.is_final) {
      this.interim = null;
      if (entry) this.results.push(entry);
      this.settledUntil = Math.max(this.settledUntil, end);
    } else {
      this.interim = entry;
    }
    this.waiters.forEach((check) => check());
    this.onText?.();
  }

  /** What was said between two moments, with Deepgram's confidence in it. */
  textBetween(from, to = Infinity) {
    const parts = [];
    let weight = 0;
    let score = 0;
    for (const entry of [...this.results, this.interim]) {
      if (!entry || entry.start >= to || entry.end <= from) continue;
      const inside = entry.start >= from - 0.05 && entry.end <= to + 0.05;
      const text = inside
        ? entry.text
        : entry.words
            .filter((word) => word.at >= from && word.at < to)
            .map((word) => word.text)
            .join(" ");
      if (!text) continue;
      const words = countWords(text);
      parts.push(text);
      weight += words;
      score += entry.confidence * words;
    }
    return {
      language: this.language,
      text: normalizeText(parts.join(" ")),
      confidence: weight ? score / weight : 0,
    };
  }

  /** Forgets everything said before this moment. */
  forgetBefore(time) {
    this.results = this.results.filter((entry) => entry.end > time + 0.05);
  }

  /** Silence after the last word lets Deepgram settle it at once. */
  sendSilence(seconds) {
    this.send(Buffer.alloc(Math.round(this.bytesPerSecond * seconds)));
  }

  /**
   * Resolves once all words up to `time` arrived. Sound held back by a slow
   * phone or network comes in one burst, and Deepgram needs a while for it: give
   * up only after `quietMs` without any progress. Getting connected is progress
   * too, as Deepgram hears the sound only from then on.
   */
  settle(time, quietMs) {
    const settled = () =>
      this.closed ||
      this.settledUntil >= time - TIME_SLACK_S ||
      this.heardUntil >= time + HEARD_SILENCE_S;
    if (settled()) return Promise.resolve();
    const askedAt = Date.now();
    return new Promise((resolve) => {
      let nudge;
      let timer;
      let heard = this.heardUntil;
      let connected = this.open;
      const done = () => {
        clearTimeout(nudge);
        clearTimeout(timer);
        this.waiters.delete(check);
        resolve();
      };
      const giveUp = () => {
        // Not connected yet: the connection has its own time limit.
        if (this.open || this.closed) done();
        else timer = setTimeout(giveUp, quietMs);
      };
      const waitAgain = () => {
        clearTimeout(nudge);
        clearTimeout(timer);
        timer = setTimeout(giveUp, quietMs);
        if (!this.open) return;
        const answered = this.heardUntil > this.startAt;
        nudge = setTimeout(
          () => this.open && this.connection.finalize?.(),
          answered ? NUDGE_MS : FIRST_NUDGE_MS,
        );
      };
      const check = () => {
        if (settled()) {
          done();
          return;
        }
        const progress = this.heardUntil > heard || (this.open && !connected);
        if (!progress || Date.now() - askedAt >= MAX_SETTLE_MS) return;
        heard = this.heardUntil;
        connected = this.open;
        waitAgain();
      };
      this.waiters.add(check);
      waitAgain();
    });
  }

  fail(error) {
    if (this.closed) return;
    this.close();
    this.onFail?.(this, error);
  }

  close() {
    if (this.closed) return;
    const wasOpen = this.open;
    this.closed = true;
    this.open = false;
    clearTimeout(this.openTimer);
    this.queue = [];
    this.waiters.forEach((check) => check());
    try {
      if (wasOpen) this.connection.requestClose?.();
      else this.connection.disconnect?.();
    } catch {
      // Already closed.
    }
  }
}

module.exports = { LiveStream };
