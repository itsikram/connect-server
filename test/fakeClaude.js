// A stand-in for Anthropic's API, for tests: the real SDK talks to it, so what
// is checked is what would really be sent.
const http = require("node:http");

const message = (content, extra = {}) => ({
  id: "msg_1",
  type: "message",
  role: "assistant",
  model: "claude-opus-5-6",
  content: typeof content === "string" ? [{ type: "text", text: content }] : content,
  stop_reason: "end_turn",
  stop_sequence: null,
  usage: { input_tokens: 5, output_tokens: 5 },
  ...extra,
});
const failure = (type, text) => ({ type: "error", error: { type, message: text } });
const json = (res, status, body) => {
  res.writeHead(status, { "content-type": "application/json" });
  res.end(JSON.stringify(body));
};
/** The events of a streamed answer; `content` are text pieces or one tool call. */
const streamed = (content, stopReason = "end_turn") => {
  const tool = Array.isArray(content) ? null : content;
  const block = tool ? { type: "tool_use", id: "t1", name: tool.name, input: {} } : { type: "text", text: "" };
  const deltas = tool
    ? [{ type: "input_json_delta", partial_json: JSON.stringify(tool.input) }]
    : content.map((text) => ({ type: "text_delta", text }));
  return [
    { type: "message_start", message: message([], { stop_reason: null }) },
    { type: "content_block_start", index: 0, content_block: block },
    ...deltas.map((delta) => ({ type: "content_block_delta", index: 0, delta })),
    { type: "content_block_stop", index: 0 },
    { type: "message_delta", delta: { stop_reason: tool ? "tool_use" : stopReason, stop_sequence: null }, usage: { output_tokens: 9 } },
    { type: "message_stop" },
  ];
};
const writeEvents = (res, events) => {
  if (!res.headersSent) res.writeHead(200, { "content-type": "text/event-stream" });
  for (const event of events) res.write(`event: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`);
};
const sse = (res, events) => {
  writeEvents(res, events);
  res.end();
};

/** `{ calls, answer(handler), close }`; the SDK finds it through ANTHROPIC_BASE_URL. */
const startFakeClaude = async () => {
  const calls = [];
  let handler = (call, res) => json(res, 200, message("ok"));
  const server = http.createServer((req, res) => {
    const chunks = [];
    req.on("data", (chunk) => chunks.push(chunk));
    req.on("end", () => {
      const raw = Buffer.concat(chunks).toString("utf8");
      const call = { url: req.url, headers: req.headers, body: raw ? JSON.parse(raw) : null };
      calls.push(call);
      handler(call, res);
    });
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  process.env.ANTHROPIC_BASE_URL = `http://127.0.0.1:${server.address().port}`;
  return {
    calls,
    answer: (next) => {
      calls.length = 0;
      handler = typeof next === "function" ? next : (call, res) => json(res, 200, next);
    },
    close: () => {
      server.closeAllConnections?.();
      server.close();
    },
  };
};

module.exports = { startFakeClaude, message, failure, json, streamed, sse, writeEvents };
