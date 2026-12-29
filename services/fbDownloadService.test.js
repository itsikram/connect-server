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

const { parseFacebookPage } = require("./facebookPage");
const { linuxBuild } = require("../scripts/install-yt-dlp");

const cdn = (name) => `https://video.xx.fbcdn.net/o1/${name}.mp4?oe=1&tag=x`;
const json = (url) => (url ? JSON.stringify(url).replace(/\//g, "\\/") : "null");
const block = (id, hd, sd) =>
  `{"id":"${id}","manifest":"${" ".repeat(6000)}","dash_manifest_url":"https:\\/\\/www.facebook.com\\/dash_mpd_debug.mpd?v=${id}&dummy=.mpd","browser_native_sd_url":${json(sd)},"browser_native_hd_url":${json(hd)}}`;
const page = (...blocks) =>
  `<meta property="og:description" content="Caf&#xe9; &amp; &quot;tea&quot; &#x1f60d;" /><meta property="og:title" content="9K views | T | Page" />` +
  `<meta property="og:url" content="https://www.facebook.com/x/videos/title/1111111111/" /><meta property="og:image" content="https://scontent.xx.fbcdn.net/a.jpg?a=1&amp;b=2" />${blocks.join(",")}`;

test("the page of a post gives the best file of that video, its caption and picture", () => {
  const html = page(block("2222222222", cdn("other-hd"), cdn("other-sd")), block("1111111111", cdn("hd"), cdn("sd")));
  assert.deepEqual(parseFacebookPage(html, { videoId: "1111111111" }), {
    id: "1111111111",
    videoUrl: cdn("hd"),
    title: "9K views | T | Page",
    description: 'Café & "tea" 😍',
    thumbnail: "https://scontent.xx.fbcdn.net/a.jpg?a=1&b=2",
  });
  assert.equal(parseFacebookPage(html).videoUrl, cdn("hd"), "the number comes from the page when the link has none");
  assert.equal(parseFacebookPage(page(block("1111111111", null, cdn("sd"))), { videoId: "1111111111" }).videoUrl, cdn("sd"));
});

test("H.264 is taken before VP9, which iPhones can't keep", () => {
  const tagged = (name, tag) => `${cdn(name)}&efg=${encodeURIComponent(Buffer.from(JSON.stringify({ vencode_tag: tag })).toString("base64"))}`;
  const vp9 = tagged("hd", "xpv_progressive.FACEBOOK..C3.576.compressed_source");
  const h264 = tagged("sd", "xpv_progressive.FACEBOOK..C3.360.dash_baseline_3_v1");
  const read = (hd, sd) => parseFacebookPage(page(block("1111111111", hd, sd)), { videoId: "1111111111" }).videoUrl;
  assert.equal(read(vp9, h264), h264);
  assert.equal(read(vp9, null), vp9);
});

test("a post without a file never gives the next reel, or a file from elsewhere", () => {
  const next = block("2222222222", cdn("other-hd"), cdn("other-sd"));
  assert.equal(parseFacebookPage(page(block("1111111111", null, null), next), { videoId: "1111111111" }).videoUrl, "");
  assert.equal(parseFacebookPage(page(block("1111111111", "https://evil.example/v.mp4", null)), { videoId: "1111111111" }).videoUrl, "");
  assert.equal(parseFacebookPage("", {}).videoUrl, "");
});

test("a musl system gets the yt-dlp build that starts there", () => {
  assert.equal(linuxBuild(true, "x64"), "yt-dlp_musllinux");
  assert.equal(linuxBuild(true, "arm64"), "yt-dlp_musllinux_aarch64");
  assert.equal(linuxBuild(false, "x64"), "yt-dlp_linux");
});
