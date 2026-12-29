const { spawn } = require("child_process");
const ffmpegInstaller = require("@ffmpeg-installer/ffmpeg");
const { createClient } = require("@deepgram/sdk");
const { WebSocketServer } = require("ws");
const isAuth = require("../middlewares/isAuth");
const { createLimit } = require("../utils/limits");
const {
  transcribeWithGemini,
  isGeminiRefineReady,
  shouldRefine,
} = require("./geminiTranscriber");
const { LiveStream } = require("./liveStream");
const { looksFinished, looksUnfinished, normalizeText, pickSpoken } = require("./spokenText");
const { VoiceActivity } = require("./voiceActivity");

const DEEPGRAM_API_KEY = process.env.DEEPGRAM_API_KEY;

// The pause that ends a sentence depends on how the sentence sounds so far:
// "রহিমকে কল করো" is complete, after "রহিমকে" more is coming.
const PAUSE_FINISHED_MS = Number(process.env.SPEECH_PAUSE_FINISHED_MS || 600);
const PAUSE_MS = Number(process.env.SPEECH_VAD_END_SILENCE_MS || 850);
const PAUSE_UNFINISHED_MS = Number(process.env.SPEECH_PAUSE_UNFINISHED_MS || 1500);
const MAX_SENTENCE_MS = 25000;
// The last words of a sentence are given up when Deepgram is silent this long.
const SETTLE_MS = 2500;
// Below this Deepgram is guessing, so Gemini is asked as well.
const SURE_CONFIDENCE = 0.6;
// Audio kept from before the speech, so the first syllable is not cut off.
const PREROLL_SECONDS = 0.5;
const MAX_RECONNECTS = 3;

// Live transcription is paid by the minute. These limits count per person; the
// usual is one connection at a time, for a voice message of a few seconds or
// for the captions of a call.
const DAY_MS = 24 * 60 * 60 * 1000;
const MAX_CONNECTIONS = 3;
const mayStart = createLimit({ windowMs: 60 * 1000, max: 30 });
const mayListen = createLimit({ windowMs: DAY_MS, max: 120 * 60 }); // seconds of sound
const mayAskGeminiNow = createLimit({ windowMs: 60 * 1000, max: 30 });
const mayAskGeminiToday = createLimit({ windowMs: DAY_MS, max: 1000 });
// A connection without sound for this long is closed. The apps send sound all
// the time, silence as well.
const IDLE_MS = 60 * 1000;
// One that was silent this long makes room for a new one of the same person: it
// is usually left over from a phone that changed its network.
const QUIET_MS = 10 * 1000;
// Sound comes as fast as it is spoken, except what was recorded while the
// connection was being made: a few seconds, up to 15.
const MAX_AHEAD_SECONDS = 120;
// The same sound, waiting here until the token is checked: 0.5 MB at most.
const MAX_EARLY_BYTES = 2 * 1024 * 1024;
const MAX_MESSAGE_BYTES = 4 * 1024 * 1024;

const toWsUrl = (reqUrl = "") => {
  try {
    return new URL(reqUrl, "http://localhost");
  } catch {
    return null;
  }
};

// Browsers cannot send headers with a WebSocket, so the website puts the token
// in the list of protocols, next to the real one: "connect-speech, token.<jwt>".
// The app sends the header. Versions from before 2026-12 have it in the address,
// where it ends up in log files.
const PROTOCOL = "connect-speech";
const TOKEN_PROTOCOL = "token.";

const tokenFromRequest = (req) => {
  const offered = String(req.headers["sec-websocket-protocol"] || "")
    .split(",")
    .map((item) => item.trim())
    .find((item) => item.startsWith(TOKEN_PROTOCOL));
  if (offered) return offered.slice(TOKEN_PROTOCOL.length);
  return (
    toWsUrl(req.url || "")?.searchParams.get("token") ||
    String(req.headers.authorization || "").replace(/^Bearer\s+/i, "")
  );
};

/** The profile the token belongs to, null when it is not valid (any more). */
const profileFromToken = async (token) => {
  try {
    return await isAuth.profileForToken(token);
  } catch (error) {
    if (/^(JsonWebToken|TokenExpired|NotBefore)Error$/.test(error?.name)) return null;
    throw error;
  }
};

const resolveInputFormatFromMimeType = (mimeType = "") => {
  const value = String(mimeType || "").toLowerCase();
  if (value.includes("webm")) return "webm";
  if (value.includes("ogg")) return "ogg";
  if (value.includes("adts") || (value.includes("aac") && !value.includes("mp4"))) {
    return "aac";
  }
  if (value.includes("mp4") || value.includes("m4a")) return "mp4";
  return null;
};

const isLinear16Audio = (mimeType = "", encoding = "") => {
  const mime = String(mimeType || "").toLowerCase();
  const enc = String(encoding || "").toLowerCase();
  return (
    enc === "linear16" ||
    enc === "pcm" ||
    mime.includes("l16") ||
    mime.includes("pcm") ||
    mime.includes("wav")
  );
};

const createFfmpegArgs = (mimeType = "audio/webm") => {
  const inputFormat = resolveInputFormatFromMimeType(mimeType);
  const args = [
    "-loglevel",
    "error",
    // Not "nobuffer": it throws away the sound read while the format is
    // probed, which was the first 0.8 s of every recording from the app.
    "-fflags",
    "+genpts+discardcorrupt",
    "-flags",
    "low_delay",
    "-probesize",
    inputFormat === "aac" ? "512" : "16384",
    "-analyzeduration",
    "0",
    // The sound may not name other files or addresses to read.
    "-protocol_whitelist",
    "pipe",
  ];

  if (inputFormat) {
    args.push("-f", inputFormat);
  }

  args.push(
    "-i",
    "pipe:0",
    "-vn",
    "-ac",
    "1",
    "-ar",
    "16000",
    "-acodec",
    "pcm_s16le",
    "-f",
    "s16le",
    // Hand over every packet at once instead of collecting a second of sound.
    "-flush_packets",
    "1",
    "pipe:1",
  );

  return args;
};

/** Which recognisers listen, from the language the client asked for. */
const languagesFor = (requested) => {
  const value = String(requested || "bn").toLowerCase();
  if (value === "auto" || value === "multi") return ["bn", "en"];
  return value.startsWith("en") ? ["en"] : ["bn"];
};

const createDeepgramClient = () => {
  if (!DEEPGRAM_API_KEY) {
    console.error("[speech] DEEPGRAM_API_KEY is missing; only Gemini can transcribe");
    return null;
  }
  try {
    return createClient(DEEPGRAM_API_KEY);
  } catch (error) {
    console.error("[speech] Failed to initialize Deepgram client:", error.message);
    return null;
  }
};

const TOO_LONG_TODAY = "You have used live transcription for 2 hours today. Try again tomorrow.";

const createSpeechSession = (ws, deepgram, personId) => {
  const label = `${Date.now()}-${Math.random().toString(36).slice(2, 6)}`;
  const log = (message) => console.log(`[speech] session=${label} ${message}`);

  // One recording, from "start" to "stop". Everything asynchronous holds on
  // to the recording it belongs to, so a new start never gets old answers.
  let recording = null;

  const send = (payload) => {
    if (ws.readyState === 1) ws.send(JSON.stringify(payload));
  };

  /** Ends the recording and tells the person why. */
  const fail = (rec, message) => {
    send({ type: "error", message });
    release(rec);
  };

  const release = (rec) => {
    rec.ended = true;
    clearTimeout(rec.stopTimer);
    rec.streams.forEach((stream) => stream.close());
    const { ffmpeg } = rec;
    rec.ffmpeg = null;
    if (!ffmpeg) return;
    try {
      ffmpeg.stdin?.destroy();
      ffmpeg.kill("SIGKILL");
    } catch {
      // Already gone.
    }
  };

  const spokenBetween = (rec, from, to) => {
    const heard = Object.fromEntries(
      rec.streams.map((stream) => [stream.language, stream.textBetween(from, to)]),
    );
    return pickSpoken(heard.bn, heard.en, rec.hint) || { text: "", confidence: 0 };
  };

  /** Live text while the user speaks; held back while a final is pending. */
  const showPreview = (rec) => {
    if (rec.ended || rec.pendingFinals) return;
    const { text, confidence } = spokenBetween(rec, rec.sentenceStart);
    if (!text || text === rec.preview) return;
    // Nobody is speaking: a word without any sound, or a doubtful one, is
    // imagined (Deepgram can be 84% sure of "YouTube" in a silent room).
    const { speaking, heardSound } = rec.voice;
    if (!speaking && (!heardSound || confidence < SURE_CONFIDENCE)) return;
    rec.preview = text;
    rec.previewAt = rec.voice.clock;
    send({ type: "partial", text, confidence, isFinal: false });
  };

  const openStream = (rec, language, startAt = 0, audio = []) => {
    const stream = new LiveStream(deepgram, {
      language,
      sampleRate: rec.sampleRate,
      startAt,
      onText: () => showPreview(rec),
      onFail: (failed, error) => {
        console.warn(`[speech] session=${label} ${language} stream: ${error.message}`);
        rec.streams = rec.streams.filter((item) => item !== failed);
        if (rec.ended || rec.stopping) return;
        if (rec.reconnects < MAX_RECONNECTS) {
          // Continue with the sentence being spoken, from its first word.
          rec.reconnects += 1;
          tryOpenStream(rec, language, rec.audioStart, rec.audio);
        }
        if (!rec.streams.length && !isGeminiRefineReady()) {
          fail(rec, "Speech recognition is not available right now.");
        }
      },
    });
    audio.forEach((chunk) => stream.send(chunk));
    rec.streams.push(stream);
  };
  const tryOpenStream = (rec, ...args) => {
    try {
      openStream(rec, ...args);
    } catch (error) {
      console.warn(`[speech] session=${label} Deepgram: ${error.message}`);
    }
  };

  /**
   * Waits for the sentence's last words in every language. A sure answer in one
   * language is not enough: while Bangla is still catching up, the English
   * stream is already sure of the "video call" in "আম্মুকে ভিডিও কল দাও".
   */
  const settleStreams = (rec, { speechEnd }) =>
    Promise.all(rec.streams.map((stream) => stream.settle(speechEnd, SETTLE_MS)));

  /** The words of one finished sentence. */
  const transcribeSentence = async (rec, sentence) => {
    await settleStreams(rec, sentence);
    const live = spokenBetween(rec, sentence.from, sentence.to);
    rec.streams.forEach((stream) => stream.forgetBefore(sentence.to));
    if (!sentence.heardSound) return "";
    if (live.text && live.confidence >= SURE_CONFIDENCE) return live.text;
    // Nobody spoke: a doubtful word in a quiet room is only noise.
    if (!sentence.heardSpeech) return "";
    if (rec.ended || !isGeminiRefineReady() || !shouldRefine(sentence.pcm, rec.sampleRate)) {
      return live.text;
    }
    if (!mayAskGeminiNow(personId) || !mayAskGeminiToday(personId)) return live.text;
    send({ type: "status", message: "refining" });
    const second = await transcribeWithGemini(sentence.pcm, {
      sampleRate: rec.sampleRate,
      language: rec.languages.length > 1 ? "auto" : rec.languages[0],
      draft: live.text,
    });
    // "" means Gemini heard no speech in it, null that it could not answer.
    return normalizeText(second ?? live.text);
  };

  /** Ends the current sentence and sends its text, in the order spoken. */
  const finishSentence = (rec, { done = false } = {}) => {
    const { voice } = rec;
    const pcm = Buffer.concat(rec.audio);
    const sentence = {
      from: rec.sentenceStart,
      to: voice.clock,
      speechEnd: voice.lastSpeechAt,
      heardSpeech: voice.speaking,
      heardSound: voice.heardSound,
      pcm: pcm.subarray(0, pcm.length - (pcm.length % 2)),
    };
    const pausedMs = Math.round(voice.silenceMs);
    voice.reset();
    rec.sentenceStart = sentence.to;
    rec.audio = [];
    rec.audioBytes = 0;
    rec.audioStart = sentence.to;
    rec.preview = "";
    rec.pendingFinals += 1;
    const askedAt = Date.now();

    const run = async () => {
      const text = await transcribeSentence(rec, sentence).catch((error) => {
        console.warn(`[speech] session=${label} sentence failed: ${error.message}`);
        return "";
      });
      rec.pendingFinals -= 1;
      if (rec.ended) return;
      log(`final chars=${text.length} pause=${pausedMs}ms took=${Date.now() - askedAt}ms`);
      // `done` marks the last final of a stopped recording, so a client that
      // waits for it can close the socket. `empty` means nothing was said: the
      // client must not use the live preview instead.
      const last = done ? { done: true } : {};
      if (text) send({ type: "final", text, confidence: 1, isFinal: true, ...last });
      else send({ type: "final", text: "", isFinal: true, empty: true, ...last });
      if (done) release(rec);
      else showPreview(rec);
    };
    rec.finals = rec.finals.then(run);
  };

  const pauseThatEnds = (text) => {
    if (looksUnfinished(text)) return PAUSE_UNFINISHED_MS;
    return looksFinished(text) ? PAUSE_FINISHED_MS : PAUSE_MS;
  };

  const handlePcm = (rec, chunk) => {
    if (rec.ended || !chunk.length) return;
    const seconds = chunk.length / (rec.sampleRate * 2);
    if (rec.voice.clock + seconds > (Date.now() - rec.startedAt) / 1000 + MAX_AHEAD_SECONDS) {
      fail(rec, "The sound arrived too fast. Please try again.");
      return;
    }
    if (!mayListen(personId, seconds)) {
      fail(rec, TOO_LONG_TODAY);
      return;
    }
    rec.streams.forEach((stream) => stream.send(chunk));
    rec.audio.push(chunk);
    rec.audioBytes += chunk.length;
    const { voice } = rec;
    if (voice.push(chunk)) send({ type: "status", message: "speech-start" });

    // Between sentences only the last moment is kept.
    const keep = PREROLL_SECONDS * rec.sampleRate * 2;
    while (
      !voice.speechMs &&
      rec.audio.length > 1 &&
      rec.audioBytes - rec.audio[0].length >= keep
    ) {
      const dropped = rec.audio.shift().length;
      rec.audioBytes -= dropped;
      rec.audioStart += dropped / (rec.sampleRate * 2);
    }

    if (rec.stopping) return;
    if (!voice.speaking) {
      // Too soft for the loudness check, but the recogniser heard words.
      const quietFor = (voice.clock - rec.previewAt) * 1000;
      if (rec.preview && quietFor >= PAUSE_UNFINISHED_MS) finishSentence(rec);
      return;
    }
    if (voice.sentenceMs >= MAX_SENTENCE_MS) {
      finishSentence(rec);
    } else if (voice.silenceMs >= Math.min(PAUSE_FINISHED_MS, PAUSE_MS)) {
      const { text } = spokenBetween(rec, rec.sentenceStart);
      if (voice.silenceMs >= pauseThatEnds(text)) finishSentence(rec);
    }
  };

  const startTranscoder = (rec, mimeType) => {
    const ffmpeg = spawn(ffmpegInstaller.path, createFfmpegArgs(mimeType), {
      stdio: ["pipe", "pipe", "pipe"],
    });
    rec.ffmpeg = ffmpeg;
    ffmpeg.stdout.on("data", (chunk) => handlePcm(rec, chunk));
    let complaints = 0;
    ffmpeg.stderr.on("data", (chunk) => {
      const message = chunk.toString().trim().slice(0, 300);
      // Broken sound gives a line for every packet.
      if (message && (complaints += 1) <= 5) console.warn(`[speech] session=${label} ffmpeg: ${message}`);
    });
    ffmpeg.stdin.on("error", () => {});
    ffmpeg.on("error", (error) => {
      console.error(`[speech] session=${label} ffmpeg error:`, error.message);
      if (rec.ended) return;
      fail(rec, "Speech audio conversion failed on the server.");
    });
    ffmpeg.on("close", () => {
      if (rec.ffmpeg !== ffmpeg) return;
      rec.ffmpeg = null;
      if (rec.stopping) endRecording(rec);
    });
  };

  const startRecording = (payload = {}) => {
    if (recording && !recording.ended) release(recording);
    if (!mayStart(personId)) {
      send({ type: "error", message: "You started the microphone very often. Try again in a minute." });
      return;
    }
    // At least a second must be left, or every try would open a paid connection.
    if (!mayListen(personId, 1)) {
      send({ type: "error", message: TOO_LONG_TODAY });
      return;
    }

    const mimeType = String(payload.mimeType || "audio/webm").slice(0, 100);
    const isPcm = isLinear16Audio(mimeType, payload.encoding);
    // ffmpeg always emits 16 kHz; raw PCM clients declare their own rate.
    const asked = isPcm ? Math.round(Number(payload.sampleRate)) : 16000;
    const sampleRate = asked >= 8000 && asked <= 48000 ? asked : 16000;
    const rec = {
      startedAt: Date.now(),
      languages: languagesFor(payload.language),
      hint: String(payload.hint || "").toLowerCase().startsWith("en") ? "en" : "bn",
      sampleRate,
      isPcm,
      ffmpeg: null,
      streams: [],
      reconnects: 0,
      voice: new VoiceActivity(sampleRate),
      // Audio of the current sentence and the session time it starts at.
      audio: [],
      audioBytes: 0,
      audioStart: 0,
      sentenceStart: 0,
      preview: "",
      previewAt: 0,
      finals: Promise.resolve(),
      pendingFinals: 0,
      stopping: false,
      ended: false,
      stopTimer: null,
    };
    recording = rec;

    if (deepgram) rec.languages.forEach((language) => tryOpenStream(rec, language));
    const live = rec.streams.length > 0;
    if (!live && !isGeminiRefineReady()) {
      rec.ended = true;
      send({ type: "error", message: "Speech recognition is not configured on the server." });
      return;
    }
    if (!isPcm) startTranscoder(rec, mimeType);

    log(`start languages=${rec.languages.join("+")} live=${live} format=${isPcm ? "pcm" : resolveInputFormatFromMimeType(mimeType) || "unknown"}`);
    // refine: finals are checked sentences, so clients wait for them instead
    // of using the live preview.
    send({
      type: "ready",
      message: "Speech stream started",
      refine: true,
      mode: live ? "deepgram" : "gemini",
    });
  };

  const endRecording = (rec) => {
    if (rec.ended || rec.lastSentenceAsked) return;
    rec.lastSentenceAsked = true;
    clearTimeout(rec.stopTimer);
    rec.streams.forEach((stream) => stream.sendSilence(0.6));
    finishSentence(rec, { done: true });
  };

  const stopRecording = () => {
    const rec = recording;
    if (!rec || rec.ended || rec.stopping) return;
    rec.stopping = true;
    if (!rec.ffmpeg) {
      endRecording(rec);
      return;
    }
    // The converter still holds the last moment of sound.
    rec.ffmpeg.stdin.end();
    rec.stopTimer = setTimeout(() => endRecording(rec), 800);
  };

  const pushChunk = (buffer) => {
    const rec = recording;
    if (!rec || rec.ended || rec.lastSentenceAsked || !buffer?.length) return;
    if (rec.isPcm) {
      handlePcm(rec, buffer);
    } else if (rec.ffmpeg?.stdin.writable) {
      if (rec.ffmpeg.stdin.writableLength > MAX_MESSAGE_BYTES) {
        fail(rec, "The sound arrived too fast. Please try again.");
        return;
      }
      rec.ffmpeg.stdin.write(buffer);
    }
  };

  return {
    label,
    send,
    startRecording,
    stopRecording,
    pushChunk,
    cleanup: () => recording && release(recording),
  };
};

// The open connections of each person: profile id -> Set of { lastSoundAt, end }.
const connections = new Map();

/** Is there room for one more connection of this person? */
const makeRoom = (personId) => {
  const open = [...(connections.get(personId) || [])];
  if (open.length < MAX_CONNECTIONS) return true;
  const quietest = open.sort((a, b) => a.lastSoundAt - b.lastSoundAt)[0];
  if (Date.now() - quietest.lastSoundAt < QUIET_MS) return false;
  quietest.end("Replaced by a newer one");
  return true;
};

const initializeSpeechWebSocketServer = (httpServer) => {
  const deepgram = createDeepgramClient();

  const speechWss = new WebSocketServer({
    noServer: true,
    maxPayload: MAX_MESSAGE_BYTES,
    // Never the token: the answer is only the name of the protocol.
    handleProtocols: (offered) => (offered.has(PROTOCOL) ? PROTOCOL : false),
  });

  speechWss.on("connection", (ws, req) => {
    let session = null;
    let personId = "";
    // Refused, closed or about to be: nothing that still arrives counts.
    let ended = false;
    // What arrives while the token is being checked, in order.
    let early = [];
    let earlyBytes = 0;
    let idleTimer = null;
    let unreadable = 0;
    // First of all, also for strangers: one broken message from a socket that
    // has no error handler stops the whole server.
    ws.on("error", (error) => {
      console.error(`[speech] session=${session?.label || "none"} socket error:`, error.message);
      session?.cleanup();
    });

    const refuse = (message, code = 1008, reason = "Unauthorized") => {
      if (ended) return;
      ended = true;
      early = [];
      ws.send(JSON.stringify({ type: "error", message }));
      ws.close(code, reason);
    };

    const connection = {
      lastSoundAt: Date.now(),
      end: (reason) => {
        leave();
        ws.close(1000, reason);
      },
    };
    const join = () => {
      if (!connections.has(personId)) connections.set(personId, new Set());
      connections.get(personId).add(connection);
      idleTimer = setTimeout(() => connection.end("No sound"), IDLE_MS);
      idleTimer.unref();
    };
    const leave = () => {
      ended = true;
      early = [];
      clearTimeout(idleTimer);
      session?.cleanup();
      const mine = connections.get(personId);
      mine?.delete(connection);
      if (mine && !mine.size) connections.delete(personId);
    };
    const pushSound = (sound) => {
      if (!sound.length) return;
      connection.lastSoundAt = Date.now();
      idleTimer.refresh();
      session.pushChunk(sound);
    };

    const handleMessage = (raw, isBinary) => {
      try {
        if (isBinary) {
          pushSound(Buffer.from(raw));
          return;
        }

        const payload = JSON.parse(raw.toString());
        if (payload.type === "start") {
          session.startRecording(payload);
        } else if (payload.type === "stop") {
          session.stopRecording();
        } else if (payload.type === "audio") {
          // Only text: from a number or a list this would reserve memory.
          if (typeof payload.data === "string") pushSound(Buffer.from(payload.data, "base64"));
        } else if (payload.type === "ping") {
          session.send({ type: "pong" });
        }
      } catch (error) {
        // Not the text of the error: it can quote the message.
        console.error(`[speech] session=${session.label} message error:`, error.name);
        session.send({
          type: "error",
          message: "This message could not be read.",
        });
        // The apps never send one.
        if ((unreadable += 1) >= 10) connection.end("Unreadable messages");
      }
    };

    ws.on("message", (raw, isBinary) => {
      if (ended) return;
      if (session) {
        handleMessage(raw, isBinary);
        return;
      }
      earlyBytes += raw.length + 100; // A message costs memory of its own.
      if (earlyBytes > MAX_EARLY_BYTES) refuse("The sound arrived too fast. Please try again.");
      else early.push([raw, isBinary]);
    });
    ws.on("close", leave);

    const token = tokenFromRequest(req);
    if (!token) {
      refuse("Missing auth token");
      return;
    }
    profileFromToken(token)
      .then((profile) => {
        if (ended) return;
        if (!profile) {
          refuse("Invalid or expired token");
          return;
        }
        personId = String(profile._id);
        if (!makeRoom(personId)) {
          refuse("Live transcription is already running on your other devices.", 1008, "Too many connections");
          return;
        }
        session = createSpeechSession(ws, deepgram, personId);
        join();
        early.splice(0).forEach(([raw, isBinary]) => handleMessage(raw, isBinary));
      })
      .catch((error) => {
        console.error("[speech] sign-in check failed:", error?.message || error);
        refuse("Live transcription is not available right now.", 1011, "Unavailable");
      });
  });

  httpServer.on("upgrade", (request, socket, head) => {
    let pathname = "";
    try {
      pathname = new URL(request.url || "", "http://localhost").pathname;
    } catch {
      pathname = "";
    }

    if (pathname !== "/ws/speech") {
      return;
    }

    speechWss.handleUpgrade(request, socket, head, (ws) => {
      speechWss.emit("connection", ws, request);
    });
  });

  console.log("[speech] WebSocket endpoint ready at /ws/speech");
  return speechWss;
};

module.exports = {
  initializeSpeechWebSocketServer,
};
