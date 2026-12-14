const jwt = require("jsonwebtoken");
const { spawn } = require("child_process");
const ffmpegInstaller = require("@ffmpeg-installer/ffmpeg");
const { createClient } = require("@deepgram/sdk");
const { WebSocketServer } = require("ws");
const {
  transcribeWithGemini,
  isGeminiRefineReady,
  shouldRefine,
} = require("./geminiTranscriber");
const { LiveStream } = require("./liveStream");
const { looksFinished, looksUnfinished, normalizeText, pickSpoken } = require("./spokenText");
const { VoiceActivity } = require("./voiceActivity");

const JWT_SECRET = process.env.JWT_SECRET_KEY;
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

const toWsUrl = (reqUrl = "") => {
  try {
    return new URL(reqUrl, "http://localhost");
  } catch {
    return null;
  }
};

const verifyTokenFromRequest = (req) => {
  if (!JWT_SECRET) {
    return { ok: true, reason: "JWT secret not configured; auth bypassed" };
  }

  const parsed = toWsUrl(req.url || "");
  const tokenFromQuery = parsed?.searchParams?.get("token");
  const authHeader = req.headers.authorization;
  const tokenFromHeader =
    typeof authHeader === "string"
      ? authHeader.replace(/^Bearer\s+/i, "")
      : null;
  const token = tokenFromQuery || tokenFromHeader;

  if (!token) {
    return { ok: false, message: "Missing auth token" };
  }

  try {
    const decoded = jwt.verify(token, JWT_SECRET);
    return { ok: true, decoded };
  } catch {
    return { ok: false, message: "Invalid or expired token" };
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

const createSpeechSession = (ws, deepgram) => {
  const label = `${Date.now()}-${Math.random().toString(36).slice(2, 6)}`;
  const log = (message) => console.log(`[speech] session=${label} ${message}`);

  // One recording, from "start" to "stop". Everything asynchronous holds on
  // to the recording it belongs to, so a new start never gets old answers.
  let recording = null;

  const send = (payload) => {
    if (ws.readyState === 1) ws.send(JSON.stringify(payload));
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
          send({ type: "error", message: "Speech recognition is not available right now." });
          release(rec);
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
    if (!isGeminiRefineReady() || !shouldRefine(sentence.pcm, rec.sampleRate)) {
      return live.text;
    }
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
    ffmpeg.stderr.on("data", (chunk) => {
      const message = chunk.toString().trim();
      if (message) console.warn(`[speech] session=${label} ffmpeg: ${message}`);
    });
    ffmpeg.stdin.on("error", () => {});
    ffmpeg.on("error", (error) => {
      console.error(`[speech] session=${label} ffmpeg error:`, error.message);
      if (rec.ended) return;
      send({ type: "error", message: "Speech audio conversion failed on the server." });
      release(rec);
    });
    ffmpeg.on("close", () => {
      if (rec.ffmpeg !== ffmpeg) return;
      rec.ffmpeg = null;
      if (rec.stopping) endRecording(rec);
    });
  };

  const startRecording = (payload = {}) => {
    if (recording && !recording.ended) release(recording);

    const mimeType = payload.mimeType || "audio/webm";
    const isPcm = isLinear16Audio(mimeType, payload.encoding);
    // ffmpeg always emits 16 kHz; raw PCM clients declare their own rate.
    const sampleRate = isPcm ? Number(payload.sampleRate) || 16000 : 16000;
    const rec = {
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

    log(`start languages=${rec.languages.join("+")} live=${live} mimeType=${mimeType}`);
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
    if (rec.isPcm) handlePcm(rec, buffer);
    else if (rec.ffmpeg?.stdin.writable) rec.ffmpeg.stdin.write(buffer);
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

const initializeSpeechWebSocketServer = (httpServer) => {
  const deepgram = createDeepgramClient();

  const speechWss = new WebSocketServer({
    noServer: true,
    maxPayload: 8 * 1024 * 1024,
  });

  speechWss.on("connection", (ws, req) => {
    let session = null;
    // First of all, also for strangers: one broken message from a socket that
    // has no error handler stops the whole server.
    ws.on("error", (error) => {
      console.error(`[speech] session=${session?.label || "none"} socket error:`, error.message);
      session?.cleanup();
    });

    const auth = verifyTokenFromRequest(req);
    if (!auth.ok) {
      ws.send(
        JSON.stringify({
          type: "error",
          message: auth.message || "Unauthorized",
        }),
      );
      ws.close(1008, "Unauthorized");
      return;
    }

    session = createSpeechSession(ws, deepgram);

    ws.on("message", (raw, isBinary) => {
      try {
        if (isBinary) {
          session.pushChunk(Buffer.from(raw));
          return;
        }

        const payload = JSON.parse(raw.toString());
        if (payload.type === "start") {
          session.startRecording(payload);
        } else if (payload.type === "stop") {
          session.stopRecording();
        } else if (payload.type === "audio") {
          if (payload.data) session.pushChunk(Buffer.from(payload.data, "base64"));
        } else if (payload.type === "ping") {
          session.send({ type: "pong" });
        }
      } catch (error) {
        console.error(`[speech] session=${session.label} message error:`, error.message);
        session.send({
          type: "error",
          message: `Malformed speech message: ${error.message}`,
        });
      }
    });

    ws.on("close", () => session.cleanup());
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
