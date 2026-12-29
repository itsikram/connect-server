// Draws the finished pictures of a generated post: the photo or a designed
// background, with the words set in a real font. An image model misspells
// words; here every letter is exactly what the writer wrote and the admin
// approved, in English as well as in Bangla.
const fs = require("fs");
const path = require("path");
const { ASPECT_RATIOS } = require("./options");

const FONT_DIR = path.join(__dirname, "../../assets/fonts");
const FONTS = {
  bold: { file: path.join(FONT_DIR, "HindSiliguri-Bold.ttf"), name: "Hind Siliguri Bold" },
  medium: { file: path.join(FONT_DIR, "HindSiliguri-Medium.ttf"), name: "Hind Siliguri Medium" },
};
const LOGO = path.join(__dirname, "../../assets/brand/logo.svg");

// back: background from top left to bottom right. ink / soft: text and quieter
// text on it. shade: what a photo fades into behind the words.
const THEMES = {
  ocean: { back: ["#057a97", "#075f78", "#0a3d50"], ink: "#ffffff", soft: "#cbf1fa", accent: "#58d8f0", onAccent: "#062d3b", shade: "#062d3b" },
  midnight: { back: ["#26315a", "#161d3a", "#0b0f20"], ink: "#ffffff", soft: "#cdd5ee", accent: "#9db1ff", onAccent: "#0b1024", shade: "#090d1c" },
  sunrise: { back: ["#c2413b", "#a32f45", "#5f1b3b"], ink: "#ffffff", soft: "#ffe3d6", accent: "#ffcf8a", onAccent: "#4a1508", shade: "#3a0f1f" },
  forest: { back: ["#1f7a54", "#14603f", "#0a3827"], ink: "#ffffff", soft: "#d3f1e1", accent: "#9be8b9", onAccent: "#08301f", shade: "#06251a" },
  grape: { back: ["#6f3ab5", "#54278f", "#2c1455"], ink: "#ffffff", soft: "#e8dbff", accent: "#d3b4ff", onAccent: "#2a0f55", shade: "#1c0b38" },
  paper: { back: ["#ffffff", "#f6f3ec", "#ece7db"], ink: "#16242b", soft: "#43545c", accent: "#057a97", onAccent: "#ffffff", shade: "#fbf9f4" },
};

let sharpModule;
/** sharp is an optional package; without it a post keeps its plain photo. */
const loadSharp = () => {
  if (sharpModule === undefined) {
    try {
      sharpModule = require("sharp");
    } catch (error) {
      sharpModule = null;
      console.warn("[social-posts] sharp is missing, pictures get no design:", error?.message || error);
    }
  }
  return sharpModule;
};

/** The bundled font has Latin and Bangla letters. Other scripts would be boxes. */
const canDraw = (text) => !/[^\p{Script=Latin}\p{Script=Bengali}\p{Script=Common}\p{Script=Inherited}]/u.test(String(text || ""));

const escapeMarkup = (text) =>
  String(text).replace(/[\u0000-\u001f]/g, " ").replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");

const drawText = async (text, { size, width, color, weight = "bold", align = "left", lineHeight = 0.78 }) => {
  const font = FONTS[weight];
  const { data, info } = await loadSharp()({
    text: {
      text: `<span foreground="${color}" line_height="${lineHeight}">${escapeMarkup(text)}</span>`,
      font: `${font.name} ${Math.round(size)}`,
      fontfile: font.file,
      rgba: true,
      dpi: 72,
      width: Math.round(width),
      wrap: "word",
      align,
    },
  })
    .png()
    .toBuffer({ resolveWithObject: true });
  return { data, width: info.width, height: info.height, size };
};

/**
 * Adds the room below the last line that its letters did not use. A picture of
 * "win" is cut at the baseline, one of "day" below the y, so without this the
 * next text would stand closer to some lines than to others.
 */
const withDescent = async (text, drawn, style) => {
  const deep = await drawText(`${text}g`, { ...style, size: drawn.size, width: (drawn.wrap || style.width) + drawn.size * 0.6 });
  const missing = deep.height - drawn.height;
  return missing > 0 && missing < drawn.size * 0.4 ? { ...drawn, height: deep.height } : drawn;
};

/** Narrows the lines as far as their number stays the same: no lone last word. */
const balanced = async (text, drawn, style) => {
  let low = style.width * 0.5;
  let high = style.width;
  let best = drawn;
  for (let step = 0; step < 5; step += 1) {
    const wrap = (low + high) / 2;
    const next = await drawText(text, { ...style, size: drawn.size, width: wrap });
    if (next.width <= wrap && next.height <= drawn.height + drawn.size * 0.35) {
      best = { ...next, wrap };
      high = wrap;
    } else {
      low = wrap;
    }
  }
  return best;
};

/** The text as large as it fits the box; never smaller than `min`. */
const fitText = async (text, { max, min, maxHeight, balance = false, ...style }) => {
  let size = max;
  let drawn;
  for (;;) {
    drawn = await drawText(text, { ...style, size });
    if ((drawn.width <= style.width && drawn.height <= maxHeight) || size <= min) break;
    size = Math.max(min, size * 0.92);
  }
  const oneLine = drawn.height < size * 1.25;
  if (balance && !oneLine) drawn = await balanced(text, drawn, style);
  return withDescent(text, drawn, style);
};

const svg = (width, height, body) =>
  Buffer.from(`<svg xmlns="http://www.w3.org/2000/svg" width="${width}" height="${height}" viewBox="0 0 ${width} ${height}">${body}</svg>`);

/** Background without a photo: a deep gradient with two linked rings, after the logo. */
const plainBack = (width, height, theme, seed = 0) => {
  const [from, middle, to] = theme.back;
  const unit = Math.min(width, height);
  const spots = [
    [0.92, 0.12, 0.62, 0.2],
    [0.86, 0.9, 0.2, 0.86],
    [0.95, 0.42, 0.72, 0.04],
  ][seed % 3];
  const ring = (x, y, r) =>
    `<circle cx="${x * width}" cy="${y * height}" r="${r * unit}" fill="none" stroke="${theme.accent}" stroke-width="${unit * 0.055}" stroke-opacity="0.13"/>`;
  return svg(
    width,
    height,
    `<defs><linearGradient id="g" x1="0" y1="0" x2="0.75" y2="1"><stop offset="0" stop-color="${from}"/><stop offset="0.5" stop-color="${middle}"/><stop offset="1" stop-color="${to}"/></linearGradient></defs>
    <rect width="${width}" height="${height}" fill="url(#g)"/>${ring(spots[0], spots[1], 0.3)}${ring(spots[2], spots[3], 0.17)}`,
  );
};

// In a narrow strip "attention" likes to pick legs or shoes, so those take the
// middle, where the photo prompt asks for the subject.
const cropPhoto = (photo, width, height) =>
  loadSharp()(photo).rotate().resize(width, height, { fit: "cover", position: width > height * 2 ? "centre" : "attention" }).removeAlpha();

const finish = (image, layers) =>
  image
    .composite(layers.filter(Boolean).map(({ data, left, top }) => ({ input: data, left: Math.round(left), top: Math.round(top) })))
    .jpeg({ quality: 90, chromaSubsampling: "4:4:4" })
    .toBuffer();

/** Places text pictures under each other. Returns the layers and their height. */
const stack = (parts, left, top) => {
  let y = top;
  const layers = [];
  for (const part of parts.filter(Boolean)) {
    y += part.gap || 0;
    layers.push({ data: part.data, left, top: y });
    y += part.height;
  }
  return { layers, height: y - top };
};

const makeKit = (post, brief) => {
  const { width, height } = ASPECT_RATIOS[brief.aspectRatio] || ASPECT_RATIOS["4:5"];
  const theme = THEMES[brief.theme] || THEMES.ocean;
  const wide = width > height;
  // Sizes are for a 1080 picture; a wide one is viewed smaller, so it scales up.
  const u = Math.min(width, height) / 1080;
  const tall = height / width > 1.5;
  return {
    post,
    brief,
    theme,
    width,
    height,
    wide,
    u,
    side: Math.round(84 * u),
    // Story pictures keep clear of the bars at the top and bottom of the screen.
    edge: Math.round((tall ? 190 : 84) * u),
  };
};

const brandMark = async ({ brief, theme, u }, { color = theme.ink, size = 58 } = {}) => {
  if (!brief.showBrand || !brief.brandName) return null;
  const isConnect = brief.brandName.trim().toLowerCase() === "connect";
  const name = canDraw(brief.brandName)
    ? await drawText(brief.brandName, { size: size * 0.62 * u, width: 700 * u, color })
    : null;
  if (!isConnect && !name) return null;
  const mark = Math.round(size * u);
  const logo = isConnect ? await loadSharp()(LOGO, { density: 300 }).resize(mark, mark).png().toBuffer() : null;
  const gap = logo ? Math.round(16 * u) : 0;
  const height = Math.max(logo ? mark : 0, name?.height || 0);
  return {
    width: (logo ? mark : 0) + gap + (name?.width || 0),
    height,
    at: (left, top) => [
      logo && { data: logo, left, top: top + (height - mark) / 2 },
      name && { data: name.data, left: left + (logo ? mark + gap : 0), top: top + (height - name.height) / 2 },
    ],
  };
};

const pill = async (text, { theme, u }) => {
  const label = await drawText(text, { size: 30 * u, width: 700 * u, color: theme.onAccent });
  const padX = Math.round(24 * u);
  const width = label.width + padX * 2;
  const height = Math.round(56 * u);
  const data = await loadSharp()(svg(width, height, `<rect width="${width}" height="${height}" rx="${height / 2}" fill="${theme.accent}"/>`))
    .composite([{ input: label.data, left: padX, top: Math.max(0, Math.round((height - label.height) / 2)) }])
    .png()
    .toBuffer();
  return { data, width, height };
};

const pageCount = async (kit, page) => {
  if (!page) return null;
  const text = await drawText(`${page.number}/${page.total}`, { size: 34 * kit.u, width: 300 * kit.u, color: kit.theme.ink });
  return { data: text.data, left: kit.width - kit.side - text.width, top: kit.edge + (58 * kit.u - text.height) / 2 };
};

/** Label, headline and supporting line, sized for `width` by `height`. */
const headlineBlock = async (kit, { width, height, max = 118 }) => {
  const { post, theme, u } = kit;
  const label = post.eyebrow && canDraw(post.eyebrow) ? await pill(post.eyebrow, kit) : null;
  const subline = post.subline
    ? await fitText(post.subline, { max: 42 * u, min: 28 * u, maxHeight: height * 0.3, width, color: theme.soft, weight: "medium", lineHeight: 0.85 })
    : null;
  const used = (label ? label.height + 34 * u : 0) + (subline ? subline.height + 34 * u : 0);
  const headline = await fitText(post.headline, { max: max * u, min: 40 * u, maxHeight: height - used, width, color: theme.ink, balance: true });
  return [label, { ...headline, gap: label ? 34 * u : 0 }, subline && { ...subline, gap: 26 * u }];
};

const poster = async (kit, photo, page) => {
  const { theme, width, height, wide, u, side, edge } = kit;
  const textWidth = (wide ? width * 0.62 : width) - side * 2;
  const parts = await headlineBlock(kit, { width: textWidth, height: height * (wide ? 0.62 : 0.5), max: photo ? 112 : 132 });
  const blockHeight = stack(parts, 0, 0).height;
  const brand = await brandMark(kit);
  const count = await pageCount(kit, page);
  if (!photo) {
    // No photo: the words are the picture, so they stand in the middle.
    const top = Math.max(edge + 110 * u, (height - blockHeight) / 2);
    return finish(loadSharp()(plainBack(width, height, theme)), [...stack(parts, side, top).layers, ...(brand ? brand.at(side, edge) : []), count]);
  }
  const top = height - edge - blockHeight;
  // The photo is fully covered enough behind the first line, whatever is on it.
  const solid = Math.max(0.05, (top - 10 * u) / height);
  const start = Math.max(0, solid - 0.26);
  const crown = Math.min(0.24, (edge + 130 * u) / height);
  // Behind the logo a photo that is dark (or, on light paper, bright) needs little help
  const { channels } = await loadSharp()(photo).resize(32, 32, { fit: "cover" }).extract({ left: 0, top: 0, width: 32, height: 9 }).removeAlpha().toColourspace("srgb").stats();
  const light = channels.reduce((sum, { mean }) => sum + mean, 0) / channels.length / 255;
  const onPaper = theme.ink !== "#ffffff";
  const help = 0.2 + 0.58 * Math.min(1, (onPaper ? 1 - light : light) * 1.5);
  const fade = svg(
    width,
    height,
    `<defs><linearGradient id="f" x1="0" y1="0" x2="0" y2="1"><stop offset="${start}" stop-color="${theme.shade}" stop-opacity="0"/><stop offset="${solid}" stop-color="${theme.shade}" stop-opacity="0.8"/><stop offset="1" stop-color="${theme.shade}" stop-opacity="0.97"/></linearGradient>
    <linearGradient id="c" x1="0" y1="0" x2="0" y2="1"><stop offset="0" stop-color="${theme.shade}" stop-opacity="${help.toFixed(2)}"/><stop offset="1" stop-color="${theme.shade}" stop-opacity="0"/></linearGradient></defs>
    ${brand || count ? `<rect width="${width}" height="${height * crown * 1.6}" fill="url(#c)"/>` : ""}<rect width="${width}" height="${height}" fill="url(#f)"/>`,
  );
  return finish(cropPhoto(photo, width, height), [
    { data: fade, left: 0, top: 0 },
    ...stack(parts, side, top).layers,
    ...(brand ? brand.at(side, edge) : []),
    count,
  ]);
};

const photoOnly = async (kit, photo) => finish(cropPhoto(photo, kit.width, kit.height), []);

/** Headline and numbered points; the photo is a band on top, or on the right of a wide picture. */
const tips = async (kit, photo) => {
  const { post, theme, width, height, wide, u, side, edge } = kit;
  const brand = await brandMark(kit, { size: 50 });
  const band = photo ? (wide ? { left: Math.round(width * 0.62), top: 0, width: width - Math.round(width * 0.62), height } : { left: 0, top: 0, width, height: Math.round(height * (height <= width && post.points.length > 3 ? 0.2 : 0.3)) }) : null;
  const top = band && !wide ? band.height + 52 * u : edge;
  const textWidth = (band && wide ? band.left : width) - side * 2;
  const bottom = height - (band && !wide && edge > 100 * u ? edge : side * 0.8) - (brand ? brand.height + 36 * u : 0);
  const headline = await fitText(post.headline, { max: (photo ? 76 : 96) * u, min: 38 * u, maxHeight: (bottom - top) * 0.28, width: textWidth, color: theme.ink, balance: true });
  const listTop = top + headline.height + 44 * u;
  const badge = Math.round(62 * u);
  const itemWidth = textWidth - badge - 28 * u;

  let items;
  let used;
  // One size for all points, as large as the free height allows.
  for (let size = photo ? 46 : 58; size >= 24; size -= 3) {
    items = [];
    used = 0;
    for (const point of post.points) {
      const large = { width: itemWidth, color: theme.ink };
      const title = point.title ? await withDescent(point.title, await drawText(point.title, { ...large, size: size * u }), large) : null;
      const text = point.text
        ? await drawText(point.text, { size: size * 0.8 * u, width: itemWidth, color: theme.soft, weight: "medium", lineHeight: 0.84 })
        : null;
      const parts = [title, text && { ...text, gap: title ? 12 * u : 0 }];
      const itemHeight = Math.max(badge, stack(parts, 0, 0).height);
      items.push({ parts, height: itemHeight });
      used += itemHeight;
    }
    if (used + (items.length - 1) * 22 * u <= bottom - listTop) break;
  }
  const gap = Math.max(14 * u, Math.min(58 * u, (bottom - listTop - used) / Math.max(1, items.length - 1)));
  // Free height goes above and below, so a short list does not hang at the top.
  const spare = Math.max(0, bottom - listTop - used - gap * (items.length - 1));
  const layers = [];
  let y = listTop + spare / 2;
  layers.push({ data: headline.data, left: side, top: top + spare / 2 });
  for (let index = 0; index < items.length; index += 1) {
    const number = await drawText(String(index + 1), { size: 34 * u, width: badge, color: theme.onAccent });
    layers.push({ data: svg(badge, badge, `<circle cx="${badge / 2}" cy="${badge / 2}" r="${badge / 2}" fill="${theme.accent}"/>`), left: side, top: y });
    layers.push({ data: number.data, left: side + (badge - number.width) / 2, top: y + (badge - number.height) / 2 });
    const blockHeight = stack(items[index].parts, 0, 0).height;
    layers.push(...stack(items[index].parts, side + badge + 28 * u, y + Math.max(0, (badge - blockHeight) / 2)).layers);
    y += items[index].height + gap;
  }
  if (brand) layers.push(...brand.at(side, bottom + 36 * u));
  if (band) layers.unshift({ data: await cropPhoto(photo, band.width, band.height).jpeg({ quality: 95 }).toBuffer(), left: band.left, top: band.top });
  return finish(loadSharp()(plainBack(width, height, theme, 1)), layers);
};

const quote = async (kit) => {
  const { post, theme, width, height, wide, u, side, edge } = kit;
  const textWidth = width - side * 2 - (wide ? width * 0.12 : 0);
  const mark = await drawText("“", { size: 300 * u, width: 400 * u, color: theme.accent });
  const line = await fitText(post.quote || post.headline, { max: 104 * u, min: 38 * u, maxHeight: height * 0.52, width: textWidth, color: theme.ink, lineHeight: 0.82, balance: true });
  const parts = [mark, { ...line, gap: 44 * u }];
  const brand = await brandMark(kit);
  const block = stack(parts, 0, 0).height;
  return finish(loadSharp()(plainBack(width, height, theme, 2)), [
    ...stack(parts, side, Math.max(edge, (height - block) / 2 - 30 * u)).layers,
    ...(brand ? brand.at(side, height - edge - brand.height) : []),
  ]);
};

const pointSlide = async (kit, point, page) => {
  const { theme, width, height, wide, u, side, edge } = kit;
  const textWidth = width - side * 2 - (wide ? width * 0.2 : 0);
  const number = await drawText(String(page.number - 1), { size: 210 * u, width: 500 * u, color: theme.accent });
  const title = point.title ? await fitText(point.title, { max: 100 * u, min: 44 * u, maxHeight: height * 0.3, width: textWidth, color: theme.ink, balance: true }) : null;
  const text = point.text
    ? await fitText(point.text, { max: 54 * u, min: 32 * u, maxHeight: height * 0.3, width: textWidth, color: theme.soft, weight: "medium", lineHeight: 0.86 })
    : null;
  const parts = [number, title && { ...title, gap: 56 * u }, text && { ...text, gap: 28 * u }];
  const brand = await brandMark(kit);
  const block = stack(parts, 0, 0).height;
  return finish(loadSharp()(plainBack(width, height, theme, page.number)), [
    ...stack(parts, side, Math.max(edge + 100 * u, (height - block) / 2)).layers,
    ...(brand ? brand.at(side, edge) : []),
    await pageCount(kit, page),
  ]);
};

const closingSlide = async (kit, page) => {
  const { post, theme, width, height, u, side, edge } = kit;
  const line = await fitText(post.closing || post.headline, { max: 112 * u, min: 44 * u, maxHeight: height * 0.5, width: width - side * 2, color: theme.ink, balance: true });
  const brand = await brandMark(kit, { size: 92 });
  const parts = [line];
  const block = line.height + (brand ? brand.height + 80 * u : 0);
  const top = (height - block) / 2;
  return finish(loadSharp()(plainBack(width, height, theme, 0)), [
    ...stack(parts, side, Math.max(edge, top)).layers,
    ...(brand ? brand.at(side, top + line.height + 80 * u) : []),
    await pageCount(kit, page),
  ]);
};

/** Every word that would be drawn for this design. */
const designWords = (post) =>
  ({
    poster: [post.headline, post.subline],
    tips: [post.headline, ...post.points.flatMap((point) => [point.title, point.text])],
    quote: [post.quote || post.headline],
    carousel: [post.headline, post.subline, post.closing, ...post.points.flatMap((point) => [point.title, point.text])],
  })[post.format] || [];

/**
 * The pictures of a post, first one first: `{ pictures: [Buffer], warning }`.
 * `photo` is the AI photo (Buffer) or null for a designed background.
 */
const renderPost = async (post, brief, photo = null) => {
  if (post.format === "text") return { pictures: [], warning: "" };
  if (!loadSharp() || !fs.existsSync(FONTS.bold.file)) {
    return { pictures: photo ? [photo] : [], warning: "This server cannot draw designs, so the post has the plain photo." };
  }
  const kit = makeKit(post, brief);
  if (post.format === "photo") {
    return photo ? { pictures: [await photoOnly(kit, photo)], warning: "" } : { pictures: [], warning: "" };
  }
  if (!designWords(post).every(canDraw)) {
    return {
      pictures: photo ? [await photoOnly(kit, photo)] : [],
      warning: "Words can be drawn in Bangla and Latin letters only, so the picture has no text on it.",
    };
  }
  if (post.format === "tips") return { pictures: [await tips(kit, photo)], warning: "" };
  if (post.format === "quote") return { pictures: [await quote(kit)], warning: "" };
  if (post.format === "carousel") {
    const total = post.points.length + 1 + (post.closing ? 1 : 0);
    const pictures = [await poster(kit, photo, { number: 1, total })];
    for (let index = 0; index < post.points.length; index += 1) {
      pictures.push(await pointSlide(kit, post.points[index], { number: index + 2, total }));
    }
    if (post.closing) pictures.push(await closingSlide(kit, { number: total, total }));
    return { pictures, warning: "" };
  }
  return { pictures: [await poster(kit, photo)], warning: "" };
};

module.exports = { THEMES, canDraw, renderPost };
