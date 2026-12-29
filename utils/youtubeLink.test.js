// Run: node --test utils/youtubeLink.test.js
const test = require("node:test");
const assert = require("node:assert/strict");
const { youtubeVideoId } = require("./youtubeLink");
const { normalizeYouTubeUrl } = require("../services/ytDlpRunner");

const ID = "dQw4w9WgXcQ";
const WATCH = `https://www.youtube.com/watch?v=${ID}`;

test("every usual link to a video becomes the same plain address", () => {
  for (const link of [
    WATCH, `http://youtube.com/watch?v=${ID}&list=PL1&t=42s`, `https://m.youtube.com/watch?app=desktop&v=${ID}`,
    `https://music.youtube.com/watch?v=${ID}&si=x`, `https://youtu.be/${ID}?si=abc`, `https://www.youtube.com/shorts/${ID}`,
    `https://www.youtube.com/live/${ID}?feature=share`, `https://www.youtube.com/embed/${ID}`, `https://www.youtube-nocookie.com/embed/${ID}`,
    `  youtu.be/${ID} `, `youtube.com/watch?v=${ID}`, `HTTPS://WWW.YOUTUBE.COM/watch?v=${ID}`,
  ]) assert.equal(normalizeYouTubeUrl(link), WATCH, link);
});

test("anything else is refused before a program sees it", () => {
  for (const link of [
    "", null, undefined, 7, {}, [WATCH], { toString: () => WATCH },
    "--version youtube.com", "--version", `-v ${WATCH}`, "--option=https://youtube.com/", "--youtube.com",
    "youtube.com", "https://www.youtube.com/", "https://www.youtube.com/@channel", "https://www.youtube.com/playlist?list=PL123",
    `https://www.youtube.com/watch?v=${ID}extra`, "https://www.youtube.com/watch?v=--version", `file:///youtube.com/watch?v=${ID}`,
    `https://example.com/watch?v=${ID}&x=youtube.com`, `https://youtube.com.example.com/watch?v=${ID}`, `https://notyoutube.com/watch?v=${ID}`,
    `http://127.0.0.1/youtube.com/watch?v=${ID}`, `https://youtu.be.example.com/${ID}`, `ytsearch:youtube.com`, `javascript:youtube.com/${ID}`,
  ]) {
    assert.equal(youtubeVideoId(link), null, String(link));
    assert.throws(() => normalizeYouTubeUrl(link), /not a link to a YouTube video/);
  }
});
