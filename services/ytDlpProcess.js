// Starts yt-dlp for the YouTube and Facebook downloads. It reads pages of
// strangers, so it knows none of the server's keys, and it is ended with
// everything it started when it takes too long.
const path = require("path");
const { execFile, spawn } = require("child_process");

const NEEDED = new Set([
  "HOME", "USERPROFILE", "HOMEDRIVE", "HOMEPATH", "APPDATA", "LOCALAPPDATA", "XDG_CACHE_HOME", "XDG_CONFIG_HOME",
  "TEMP", "TMP", "TMPDIR", "SYSTEMROOT", "WINDIR", "COMSPEC", "PATHEXT", "LANG", "LC_ALL", "LC_CTYPE", "TZ",
  "LD_LIBRARY_PATH", "SSL_CERT_FILE", "SSL_CERT_DIR", "HTTP_PROXY", "HTTPS_PROXY", "ALL_PROXY", "NO_PROXY",
]);

const environment = () => ({
  ...Object.fromEntries(Object.entries(process.env).filter(([name]) => NEEDED.has(name.toUpperCase()))),
  PATH: `${path.dirname(process.execPath)}${path.delimiter}${process.env.PATH || ""}`, // yt-dlp looks for node there
});

const endAll = (child) => {
  if (process.platform === "win32") {
    execFile("taskkill", ["/pid", String(child.pid), "/T", "/F"], () => {});
    return;
  }
  try {
    process.kill(-child.pid, "SIGKILL"); // the whole group: yt-dlp, and ffmpeg under it
  } catch (_) {
    child.kill("SIGKILL");
  }
};

/** The running process; `child.timedOut` is true when it was ended here. */
const startYtDlp = (bin, args, { timeoutMs }) => {
  const child = spawn(bin, args, {
    stdio: ["ignore", "pipe", "pipe"],
    windowsHide: true,
    detached: process.platform !== "win32",
    env: environment(),
  });
  const timer = setTimeout(() => {
    child.timedOut = true;
    endAll(child);
  }, timeoutMs);
  child.once("close", () => clearTimeout(timer));
  child.once("error", () => clearTimeout(timer));
  return child;
};

module.exports = { startYtDlp };
