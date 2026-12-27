# Live speech to text (Bangla and English)

WebSocket endpoint `/ws/speech`, used by the AI agent, voice typing and call captions on web and in the app.

| File | What it does |
| --- | --- |
| `speechWsServer.js` | The endpoint and one recording from `start` to `stop` |
| `liveStream.js` | One Deepgram live connection for one language; keeps words with their time |
| `voiceActivity.js` | Finds speech and pauses by loudness |
| `spokenText.js` | Which language was spoken, and whether a sentence sounds finished |
| `geminiTranscriber.js` | Second opinion on a sentence Deepgram is unsure of |

## How a sentence is recognised

1. Audio arrives as 16 kHz PCM, or as AAC/WebM that one `ffmpeg` process converts.
2. `language: "bn"` or `"en"` opens one Deepgram `nova-3` stream. `"auto"` / `"multi"` opens **both**, and `pickSpoken` keeps the one that fits the speech. Deepgram's own `multi` mode and language detection are not used: they take Bangla for Hindi. Opening only the app language is not enough either: an English stream hears nothing when the user speaks Bangla.
3. The live words are sent as `partial`.
4. A pause ends the sentence: 600 ms after "রহিমকে কল করো", 1500 ms after "রহিমকে", 850 ms when it could be either.
5. The sentence is sent as `final` as soon as **both** languages have covered the speech. A sure answer in one language is not enough: English is already sure of "video call" while Bangla is still working on "আম্মুকে ভিডিও কল দাও". After a burst of late sound Deepgram is waited for as long as it makes progress (8 s at most).
6. Only below 60% confidence is Gemini asked, and not while its key has no credit.
7. Words without any sound behind them are dropped. Deepgram imagines its key terms in silence ("YouTube", 84% sure), and the agent would act on them.

`ffmpeg` must not get `-fflags nobuffer`: it throws away the first 0.8 s of every recording from the app.

Transcripts are never written to the log.

## Settings

```bash
DEEPGRAM_API_KEY=...                  # needed for live text
GEMINI_API_KEY=...                    # optional second opinion (or Connect Admin > Settings > AI)

DEEPGRAM_MODEL=nova-3                 # nova-2 does not know Bangla
SPEECH_ENDPOINTING_MS=250             # pause after which Deepgram settles its words
SPEECH_PAUSE_FINISHED_MS=600          # pause that ends a finished-sounding sentence
SPEECH_VAD_END_SILENCE_MS=850         # ... a sentence that could go on
SPEECH_PAUSE_UNFINISHED_MS=1500       # ... a sentence that clearly goes on
SPEECH_VAD_MIN_SPEECH_MS=160          # sound needed before it counts as speech
SPEECH_VAD_MIN_RMS=220                # loudness floor for speech (16-bit RMS)
SPEECH_GEMINI_MODEL=gemini-flash-latest
SPEECH_GEMINI_TIMEOUT_MS=6500
SPEECH_GEMINI_REFINE=false            # never ask Gemini
```

## Protocol

Signing in: the login token, in one of three ways. The website offers two WebSocket protocols, `connect-speech` and `token.<jwt>`, and the server answers with `connect-speech` only. The app sends it as the `Authorization` header. `?token=` still works for installed versions from before 2026-12; do not use it in new code, because addresses end up in log files. Without a valid token: an `error` message, then close code 1008.

Client to server: `start`, then audio as binary messages or `{ "type": "audio", "data": "<base64>" }`, then `{ "type": "stop" }`.

```json
{ "type": "start", "language": "auto", "hint": "bn", "mimeType": "audio/l16", "encoding": "linear16", "sampleRate": 16000 }
```

`hint` is the app language; it only decides near ties in auto mode.

Server to client:

```json
{ "type": "ready", "refine": true, "mode": "deepgram" }
{ "type": "status", "message": "speech-start" }
{ "type": "partial", "text": "আমি এখন কথা" }
{ "type": "status", "message": "refining" }
{ "type": "final", "text": "আমি এখন কথা বলছি" }
{ "type": "final", "text": "", "empty": true, "done": true }
{ "type": "error", "message": "..." }
```

- `empty: true`: nothing was said; do not use the live text instead.
- `done: true`: the last final after a `stop`; the socket can be closed.
- `mode: "gemini"`: Deepgram is not available, so there is no live text, only finals.

## Limits per person

Normal use is one connection at a time, with sound that comes as fast as it is spoken.

| What | Limit |
| --- | --- |
| Connections at once | 3; one without sound for 10 s makes room for a new one |
| `start` | 30 a minute |
| Sound | 120 minutes a day, and never more than 2 minutes ahead of the clock |
| Second opinions from Gemini | 30 a minute, 1000 a day; after that the live text counts |
| A connection without sound | closed after 60 s (`ping` does not count) |

Over a limit the client gets an `error` message in plain words.

Tests: `npm run test:speech`.
