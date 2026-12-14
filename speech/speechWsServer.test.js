/**
 * Simulates speech sessions with stubbed Deepgram / Gemini / ffmpeg so sentence
 * ends, language choice and fallbacks can be checked without API keys:
 *   npm run test:speech
 */
const assert = require("node:assert/strict");
const test = require("node:test");
const Module = require("module");
const EventEmitter = require("events");

const gemini = { requests: 0, status: 200, text: "রহিমকে কল করো" };
let deepgramAvailable = true;
let streams = [];

const originalLoad = Module._load;
Module._load = function load(request, parent, ...rest) {
  if (request === "jsonwebtoken") return { verify: () => ({}) };
  if (request === "@ffmpeg-installer/ffmpeg") return { path: "ffmpeg" };
  if (request === "ws") {
    return { WebSocketServer: class extends EventEmitter {} };
  }
  if (request === "@deepgram/sdk") {
    return {
      LiveTranscriptionEvents: {},
      createClient: () => ({
        listen: {
          live: (options) => {
            if (!deepgramAvailable) throw new Error("Deepgram unavailable");
            const stream = new EventEmitter();
            stream.language = options.language;
            stream.bytes = 0;
            stream.send = (chunk) => {
              stream.bytes += chunk.length;
            };
            stream.finalize = () => {};
            stream.requestClose = () => {
              stream.closed = true;
            };
            stream.disconnect = stream.requestClose;
            streams.push(stream);
            setImmediate(() => stream.emit("open"));
            return stream;
          },
        },
      }),
    };
  }
  if (request === "axios") {
    return {
      post: async () => {
        gemini.requests += 1;
        return {
          status: gemini.status,
          data:
            gemini.status === 200
              ? { candidates: [{ content: { parts: [{ text: gemini.text }] } }] }
              : { error: { message: "Your prepayment credits are depleted" } },
        };
      },
    };
  }
  if (request.endsWith("aiSettingsStore")) {
    return { getProviderKey: async () => "test-key" };
  }
  return originalLoad.call(this, request, parent, ...rest);
};

delete process.env.JWT_SECRET_KEY;
process.env.DEEPGRAM_API_KEY = "test";
console.log = () => {};
console.warn = () => {};
const { LiveStream } = require("./liveStream");
const { initializeSpeechWebSocketServer } = require("./speechWsServer");
const { looksFinished, looksUnfinished, pickSpoken } = require("./spokenText");
const { VoiceActivity } = require("./voiceActivity");

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const SPEECH = 4000;
const ROOM = 80;

/** 16 kHz mono PCM tone; amplitude 80 ≈ room noise, 4000 ≈ speech. */
const pcm = (amplitude, ms) => {
  const samples = 16 * ms;
  const buffer = Buffer.alloc(samples * 2);
  for (let i = 0; i < samples; i += 1) {
    buffer.writeInt16LE(Math.round(amplitude * Math.sin(i / 3)), i * 2);
  }
  return buffer;
};

const openSession = async (language = "auto", hint = "en") => {
  streams = [];
  gemini.requests = 0;
  const server = initializeSpeechWebSocketServer(new EventEmitter());
  const sent = [];
  const ws = new EventEmitter();
  ws.readyState = 1;
  ws.send = (message) => sent.push(JSON.parse(message));
  ws.close = () => {};
  await sleep(20); // Gemini key cache warm-up.
  server.emit("connection", ws, { url: "/ws/speech", headers: {}, socket: {} });
  const message = (payload) =>
    ws.emit("message", Buffer.from(JSON.stringify(payload)), false);
  const audio = (amplitude, ms) => {
    for (let t = 0; t < ms; t += 64) ws.emit("message", pcm(amplitude, 64), true);
  };
  message({ type: "start", language, hint, mimeType: "audio/l16", encoding: "linear16", sampleRate: 16000 });
  await sleep(10); // The streams open.

  /** The recogniser for `code` ("bn" / "en-US") hears `text` from `start` on. */
  const hear = (code, text, { start = 0, duration = 2, confidence = 0.98, final = true } = {}) => {
    const words = text.split(" ").filter(Boolean);
    streams
      .find((stream) => stream.language === code && !stream.closed)
      .emit("Results", {
        is_final: final,
        start,
        duration,
        channel: {
          alternatives: [
            {
              transcript: text,
              confidence,
              words: words.map((word, i) => ({ word, start: start + 0.1 + i * 0.2 })),
            },
          ],
        },
      });
  };
  const finals = () => sent.filter((item) => item.type === "final");
  return { sent, finals, message, audio, hear, ws };
};

test("auto mode hears Bangla even when the app language is English", async () => {
  deepgramAvailable = true;
  const { sent, finals, audio, hear } = await openSession("multi", "en");
  assert.deepEqual(streams.map((stream) => stream.language).sort(), ["bn", "en-US"]);
  assert.equal(sent[0].refine, true);

  audio(SPEECH, 1280);
  hear("bn", "রহিমকে কল করো", { final: false, duration: 1.2 });
  assert.equal(sent.at(-1).type, "partial");
  hear("en-US", "Call", { duration: 1.6 });
  hear("bn", "রহিমকে কল করো", { duration: 1.6 });
  audio(ROOM, 640);
  await sleep(20);

  assert.deepEqual(finals().map((item) => item.text), ["রহিমকে কল করো"]);
  assert.equal(gemini.requests, 0);
});

test("English speech in auto mode is not spelled in Bengali script", async () => {
  const { finals, audio, hear } = await openSession("auto", "bn");
  audio(SPEECH, 1280);
  hear("bn", "ওপেন মাই মেসেজেস", { confidence: 0.84 });
  hear("en-US", "Open my messages.", { confidence: 1 });
  audio(ROOM, 640);
  await sleep(20);
  assert.equal(finals()[0].text, "Open my messages.");
});

test("a pause after an unfinished sentence does not cut it", async () => {
  const { finals, audio, hear } = await openSession("bn");
  audio(SPEECH, 640);
  hear("bn", "রহিমকে", { duration: 0.6 });
  audio(ROOM, 1000);
  await sleep(20);
  assert.equal(finals().length, 0);

  audio(SPEECH, 640);
  hear("bn", "কল করো", { start: 1.6, duration: 0.9 });
  audio(ROOM, 640);
  await sleep(20);
  assert.deepEqual(finals().map((item) => item.text), ["রহিমকে কল করো"]);
});

test("late words of a sentence never start the next one", async () => {
  const { finals, audio, hear, message } = await openSession("bn");
  audio(SPEECH, 1280);
  hear("bn", "ডার্ক মোড চালু করো", { final: false, duration: 1.6 });
  audio(ROOM, 640);
  await sleep(20);
  assert.equal(finals().length, 1);

  hear("bn", "ডার্ক মোড চালু করো", { duration: 1.9 });
  message({ type: "stop" });
  await sleep(20);
  assert.equal(finals().length, 2);
  assert.equal(finals()[1].text, "");
  assert.equal(finals()[1].done, true);
});

test("stop sends the last words as soon as they arrive", async () => {
  const { finals, audio, hear, message } = await openSession("bn");
  audio(SPEECH, 960);
  hear("bn", "আম্মুকে ভিডিও", { final: false, duration: 0.5 });
  message({ type: "stop" });
  await sleep(50);
  assert.equal(finals().length, 0);
  hear("bn", "আম্মুকে ভিডিও কল দাও", { duration: 1.4 });
  await sleep(20);
  assert.equal(finals()[0].text, "আম্মুকে ভিডিও কল দাও");
  assert.equal(finals()[0].done, true);
  assert.ok(streams.every((stream) => stream.closed));
});

test("an unsure sentence gets a second opinion; a failing one costs nothing", async () => {
  const session = await openSession("bn");
  session.audio(SPEECH, 1280);
  session.hear("bn", "হিম কোল", { confidence: 0.4 });
  session.audio(ROOM, 1000);
  await sleep(30);
  assert.equal(gemini.requests, 1);
  assert.equal(session.finals()[0].text, "রহিমকে কল করো");

  // No credit: the live words are used and Gemini is left alone for a while.
  gemini.status = 402;
  const broke = await openSession("bn");
  for (const start of [0, 2.28]) {
    broke.audio(SPEECH, 1280);
    broke.hear("bn", "হিম কোল", { start, duration: 1.6, confidence: 0.4 });
    broke.audio(ROOM, 1000);
    await sleep(30);
  }
  assert.deepEqual(broke.finals().map((item) => item.text), ["হিম কোল", "হিম কোল"]);
  assert.equal(gemini.requests, 1);
});

test("a word imagined in a silent room is neither shown nor sent", async () => {
  const { sent, audio, hear, message } = await openSession("auto", "en");
  audio(ROOM, 2000);
  hear("en-US", "Call.", { confidence: 0.42, duration: 1.8 });
  audio(ROOM, 2000);
  message({ type: "stop" });
  await sleep(20);
  assert.equal(sent.some((item) => item.type === "partial"), false);
  assert.deepEqual(sent.filter((item) => item.type === "final").map((item) => item.text), [""]);
});

test("the recogniser is not believed when there was no sound at all", async () => {
  const { sent, audio, hear, message } = await openSession("auto", "en");
  audio(ROOM, 2000);
  hear("en-US", "YouTube", { confidence: 0.84, duration: 1.8 });
  audio(ROOM, 2000);
  message({ type: "stop" });
  await sleep(20);
  assert.equal(sent.some((item) => item.type === "partial"), false);
  assert.deepEqual(sent.filter((item) => item.type === "final").map((item) => item.text), [""]);
});

test("a voice too soft for the loudness check is still heard", async () => {
  const { finals, audio, hear } = await openSession("auto", "bn");
  audio(ROOM, 500);
  audio(250, 1000);
  hear("bn", "থামো", { confidence: 0.9, duration: 1.4 });
  audio(ROOM, 1700);
  await sleep(50);
  assert.deepEqual(finals().map((item) => item.text), ["থামো"]);
});

test("English that is ready first does not win while Bangla is catching up", async () => {
  const { finals, audio, hear } = await openSession("auto", "en");
  audio(SPEECH, 1280);
  audio(ROOM, 1000);
  hear("en-US", "Video call", { confidence: 0.99, duration: 2 });
  await sleep(30);
  assert.equal(finals().length, 0);
  hear("bn", "আম্মুকে ভিডিও", { final: false, duration: 1 });
  // Slower than the time a silent recogniser gets, but it keeps answering.
  await sleep(1500);
  hear("bn", "আম্মুকে ভিডিও কল", { final: false, duration: 1.1 });
  await sleep(1500);
  assert.equal(finals().length, 0);
  hear("bn", "আম্মুকে ভিডিও কল দাও", { duration: 2 });
  await sleep(30);
  assert.deepEqual(finals().map((item) => item.text), ["আম্মুকে ভিডিও কল দাও"]);
});

test("a dropped recogniser connection continues the same sentence", async () => {
  const { finals, audio, hear } = await openSession("bn");
  audio(SPEECH, 640);
  streams[0].emit("close");
  await sleep(10);
  assert.equal(streams.length, 2);
  // The new connection gets the sentence from its first word.
  assert.equal(streams[1].bytes, 640 * 32);
  audio(SPEECH, 640);
  hear("bn", "রহিমকে কল করো", { duration: 1.6 });
  audio(ROOM, 640);
  await sleep(20);
  assert.equal(finals()[0].text, "রহিমকে কল করো");
});

test("without any recogniser the client is told, so it can use its own", async () => {
  deepgramAvailable = false; // and Gemini is still paused from the test above
  const { sent } = await openSession("bn");
  assert.equal(sent[0].type, "error");
  deepgramAvailable = true;
});

test("a broken message from a stranger does not stop the server", () => {
  const file = require.resolve("./speechWsServer");
  const usual = require.cache[file];
  delete require.cache[file];
  process.env.JWT_SECRET_KEY = "test-only";
  try {
    const server = require(file).initializeSpeechWebSocketServer(new EventEmitter());
    const ws = new EventEmitter();
    const sent = [];
    let closedWith = null;
    ws.readyState = 1;
    ws.send = (message) => sent.push(JSON.parse(message));
    ws.close = (code) => (closedWith = code);
    server.emit("connection", ws, { url: "/ws/speech", headers: {}, socket: {} });
    assert.equal(sent[0].message, "Missing auth token");
    assert.equal(closedWith, 1008);
    // Without a handler this throws, which ends the process.
    assert.doesNotThrow(() => ws.emit("error", new Error("Invalid WebSocket frame")));
  } finally {
    delete process.env.JWT_SECRET_KEY;
    require.cache[file] = usual;
  }
});

/** One connection on its own, which opens only when the test says so. */
const slowStream = () => {
  const connection = new EventEmitter();
  connection.finalized = 0;
  connection.send = () => {};
  connection.finalize = () => (connection.finalized += 1);
  connection.requestClose = () => {};
  const stream = new LiveStream(
    { listen: { live: () => connection } },
    { language: "bn", sampleRate: 16000, onText() {}, onFail() {} },
  );
  const hear = (text, duration, final) =>
    connection.emit("Results", {
      is_final: final,
      start: 0,
      duration,
      channel: { alternatives: [{ transcript: text, confidence: 0.98, words: [] }] },
    });
  return { stream, connection, hear };
};

test("a connection that opens late still gets the time to answer", async () => {
  const { stream, connection, hear } = slowStream();
  const settled = stream.settle(1, 200).then(() => stream.textBetween(0).text);
  setTimeout(() => connection.emit("open"), 150);
  // Later than the limit counted from the question, but soon after opening.
  setTimeout(() => hear("থামো", 1, true), 280);
  assert.equal(await settled, "থামো");
  stream.close();
});

test("the recogniser is not hurried while it is still catching up", async () => {
  const { stream, connection, hear } = slowStream();
  connection.emit("open");
  const settled = stream.settle(3, 2500);
  for (const heard of [0.5, 1, 1.5]) {
    await sleep(500);
    hear("আমি দুই গ্লাস", heard, false);
  }
  assert.equal(connection.finalized, 0);
  await sleep(1000); // Nothing new for a while: now it may be asked.
  assert.equal(connection.finalized, 1);
  hear("আমি দুই গ্লাস পানি খেয়েছি", 3, true);
  await settled;
  assert.equal(stream.textBetween(0).text, "আমি দুই গ্লাস পানি খেয়েছি");
  stream.close();
});

test("sentence endings", () => {
  for (const text of [
    "রহিমকে কল করো", "আম্মুকে ভিডিও কল দাও", "সেটিংস খুলুন", "আমি দুই গ্লাস পানি খেয়েছি",
    "আজ রাতে দেরি হবে", "মনে করিয়ে দিও", "আমি কী করতে পারি", "থামো", "Open my messages.",
  ]) {
    assert.equal(looksFinished(text), true, text);
  }
  for (const text of ["রহিমকে", "তানভীরকে বলো যে", "আমার", "Call", "Send a message to", "Open my"]) {
    assert.equal(looksUnfinished(text), true, text);
  }
  for (const text of ["আজ রাতে", "ওকে", "কাল সকাল নয়টায়"]) {
    assert.equal(looksUnfinished(text), false, text);
  }
  assert.equal(looksFinished("আজ রাতে"), false);
});

test("language choice from real recogniser answers", () => {
  const bn = (text, confidence) => ({ language: "bn", text, confidence });
  const en = (text, confidence) => ({ language: "en", text, confidence });
  const pick = (a, b, hint = "en") => pickSpoken(a, b, hint)?.language;
  assert.equal(pick(bn("আম্মুকে ভিডিও কল দাও", 0.99), en("Video call", 1)), "bn");
  assert.equal(pick(bn("রহিমকে কল করো", 0.96), en("Rohim Kal Kodo", 0.65)), "bn");
  assert.equal(pick(bn("থামো", 0.71), en("Hummel.", 0.69)), "bn");
  assert.equal(pick(bn("ছ্যান অন ডাক ম্যার্ড", 0.56), en("Turn on dark mode.", 1), "bn"), "en");
  assert.equal(pick(bn("", 0), en("Hello.", 0.9), "bn"), "en");
  assert.equal(pick(bn("হ্যালো", 0.9), en("", 0)), "bn");
});

test("soft speech is heard, steady noise and single clicks are not speech", () => {
  const soft = new VoiceActivity();
  soft.push(pcm(ROOM, 1000));
  assert.equal(soft.push(pcm(400, 400)), true);
  soft.push(pcm(ROOM, 500));
  assert.ok(soft.silenceMs >= 480);
  soft.push(pcm(SPEECH, 20));
  soft.push(pcm(ROOM, 100));
  assert.ok(soft.silenceMs >= 580, "a click does not continue the sentence");

  const noisy = new VoiceActivity();
  noisy.push(pcm(500, 1000));
  noisy.reset();
  noisy.push(pcm(500, 20000));
  assert.ok(noisy.noiseFloor * 2.8 > 354, "steady noise becomes the room level");
});
