const test = require("node:test");
const assert = require("node:assert/strict");

const {
  isFacebookPageUrl,
  isFacebookMediaUrl,
  normalizeFacebookUrl,
  extractFacebookVideoId,
  captionFromYtDlpInfo,
  cleanCaption,
} = require("./fbDownloadService");
const isAuth = require("../middlewares/isAuth");

test("only Facebook pages are accepted as post links", () => {
  assert.ok(isFacebookPageUrl("https://m.facebook.com/reel/1462737531346417/"));
  assert.ok(isFacebookPageUrl("https://web.facebook.com/NASA/videos/2948042888853925/"));
  assert.ok(isFacebookPageUrl("https://fb.watch/abc123/"));
  assert.ok(!isFacebookPageUrl("https://facebook.com.evil.example/reel/1/"));
  assert.ok(!isFacebookPageUrl("https://evil.example/?u=facebook.com"));
  assert.ok(!isFacebookPageUrl("javascript:alert(1)"));
});

test("direct media must be https on Facebook's CDN (no server-side fetch of other hosts)", () => {
  assert.ok(isFacebookMediaUrl("https://video.fdac41-2.fna.fbcdn.net/o1/v/t2/f2/m266/AQOy.mp4?oe=1"));
  assert.ok(!isFacebookMediaUrl("http://video.xx.fbcdn.net/v.mp4"));
  assert.ok(!isFacebookMediaUrl("https://fbcdn.net.evil.example/v.mp4"));
  assert.ok(!isFacebookMediaUrl("https://169.254.169.254/latest/meta-data"));
  assert.ok(!isFacebookMediaUrl("https://localhost/v.mp4"));
});

test("links are normalised for yt-dlp and keep the video id", () => {
  assert.equal(
    normalizeFacebookUrl("http://m.facebook.com/reel/1462737531346417/?mibextid=xyz&s=abc#top"),
    "https://www.facebook.com/reel/1462737531346417/",
  );
  assert.equal(
    normalizeFacebookUrl("https://m.facebook.com/watch/?v=2948042888853925&ref=sharing"),
    "https://www.facebook.com/watch/?v=2948042888853925",
  );
  assert.equal(extractFacebookVideoId("https://m.facebook.com/reel/1462737531346417/"), "1462737531346417");
  assert.equal(extractFacebookVideoId("https://www.facebook.com/NASA/videos/some-title/2948042888853925/"), "2948042888853925");
  assert.equal(extractFacebookVideoId("https://www.facebook.com/watch/?v=2948042888853925"), "2948042888853925");
  assert.equal(extractFacebookVideoId("https://www.facebook.com/groups/1/"), null);
});

test("caption comes from the description, else the title without counts and page name", () => {
  assert.equal(captionFromYtDlpInfo({ description: "  Hello\r\n\n\n\nworld  ", title: "x" }), "Hello\n\nworld");
  assert.equal(
    captionFromYtDlpInfo({ title: "1.6M views · 32K reactions | Where were you? | NASA" }),
    "Where were you?",
  );
  assert.equal(captionFromYtDlpInfo({ title: "Facebook" }), "");
  assert.equal(captionFromYtDlpInfo(null), "");
  assert.equal(cleanCaption("a".repeat(6000)).length, 5000);
});

test("starting a download or reading a post needs a Connect login", () => {
  const router = require("../Routes/fbDownloadRoutes");
  const route = (method, path) =>
    router.stack.find((l) => l.route && l.route.path === path && l.route.methods[method.toLowerCase()]);
  for (const path of ["/start", "/info"]) {
    const r = route("POST", path);
    assert.ok(r, `POST ${path} exists`);
    assert.ok(r.route.stack.some((l) => l.handle === isAuth), `POST /api/fb-download${path} uses isAuth`);
  }
});
