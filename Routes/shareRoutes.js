const express = require("express");
const isAuth = require("../middlewares/isAuth");
const share = require("../sockets/shareSocket");

// Connect Share live relay (see sockets/shareSocket.js). The sender PUTs a
// file in numbered chunks of up to 1 MiB; the receiver GETs them in order.
// Both need a transfer the receiver accepted over the socket.
const router = express.Router();

const params = (req) => ({
  tid: String(req.params.tid || ""),
  file: Number(req.params.file),
  seq: Number(req.params.seq),
  profileId: String(req.profile?.id || req.profile?._id || ""),
});

const STATUS_TEXT = {
  400: "Bad chunk",
  403: "Not your transfer",
  409: "Not accepted yet",
  410: "Transfer ended",
  429: "Receiver is behind, send again",
};

router.put(
  "/relay/:tid/:file/:seq",
  isAuth,
  express.raw({ type: () => true, limit: share.CHUNK_MAX + 1024 }),
  async (req, res) => {
    const { tid, file, seq, profileId } = params(req);
    const result = await share.relayPut(tid, profileId, file, seq, req.body);
    if (result.status === 200) return res.json({ ok: true });
    return res.status(result.status).json({ ok: false, message: STATUS_TEXT[result.status] || "Failed" });
  },
);

router.get("/relay/:tid/:file/:seq", isAuth, async (req, res) => {
  const { tid, file, seq, profileId } = params(req);
  const result = await share.relayGet(tid, profileId, file, seq);
  res.set("Cache-Control", "no-store");
  if (result.status === 200) {
    res.set("Content-Type", "application/octet-stream");
    return res.end(result.buf);
  }
  if (result.status === 204) return res.status(204).end();
  return res.status(result.status).json({ ok: false, message: STATUS_TEXT[result.status] || "Failed" });
});

module.exports = router;
