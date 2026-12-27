// The video a YouTube link is about. What people send ends up on the command
// line of yt-dlp, where text that starts with a dash is an option, so only an
// address built here from the id goes on.
const VIDEO_ID = /^[A-Za-z0-9_-]{11}$/;
const YOUTUBE = /^(?:[a-z0-9-]+\.)*(?:youtube|youtube-nocookie)\.com$/;

/** The id (11 characters), or null when this is no link to one YouTube video. */
const youtubeVideoId = (link) => {
  if (typeof link !== "string") return null;
  const text = link.trim();
  let url;
  try {
    url = new URL(/^https?:\/\//i.test(text) ? text : `https://${text}`);
  } catch (_) {
    return null;
  }
  const [, first = "", second = ""] = url.pathname.split("/");
  let id = "";
  if (/^(?:www\.)?youtu\.be$/.test(url.hostname)) id = first;
  else if (YOUTUBE.test(url.hostname)) id = url.searchParams.get("v") || (/^(?:shorts|embed|live|v)$/.test(first) ? second : "");
  return VIDEO_ID.test(id) ? id : null;
};

const youtubeWatchUrl = (id) => `https://www.youtube.com/watch?v=${id}`;

module.exports = { youtubeVideoId, youtubeWatchUrl };
