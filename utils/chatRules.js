// What one person may do to another in a chat, the same for the socket
// (sockets/messageSocket.js) and for HTTP (controllers/messageController.js).
// Everything in these events comes from a client, so ids, texts and values are
// checked here before they are stored or passed on.
const { prisma, isValidId } = require("./db");
const cache = require("./cache");
const { blockedAround } = require("./blocks");
const { createLimit } = require("./limits");

const MINUTE = 60 * 1000;
const HOUR = 60 * MINUTE;
const DAY = 24 * HOUR;
// Typing and moods ask several times a second. A block or a new connect still
// counts at once: every write to its table drops the remembered answer.
const REMEMBER_MS = 10 * 1000;

const isShort = (value, max) => typeof value === "string" && value.length <= max;

/**
 * An id from a client in the way it is stored, or "". MySQL finds a row for an
 * id written in capitals as well, but comparing the two here does not: a
 * blocked person got past the block that way.
 */
const personId = (value) => (isValidId(value) ? value : "");

// Notes of the reminder mails on a message (utils/unseenMessageReminderWorker.js).
// They never leave the server: a mail error can name the address of the receiver.
const REMINDER_OMIT = {
  unseenReminderEmailSentAt: true,
  unseenReminderEmailProcessingKey: true,
  unseenReminderEmailProcessingAt: true,
  unseenReminderEmailLastError: true,
};

// ── blocks ────────────────────────────────────────────────────────────────

/**
 * Why nothing may go from one to the other, or "". The clients show this text.
 * Throws when the database cannot answer: callers must refuse then.
 */
const blockReason = async (from, to) => {
  if (from === to) return "";
  const blocks = await prisma.block.findMany({
    where: { OR: [{ profile: from, blocked: to }, { profile: to, blocked: from }] },
    select: { profile: true },
  });
  if (!blocks.length) return "";
  return blocks.some((row) => String(row.profile) === from)
    ? "You blocked this user"
    : "You are blocked by this user";
};

/** Everyone this person has blocked or was blocked by, as a Set. */
const blockedIds = (id) =>
  cache.wrap(`chat-blocked:${id}`, REMEMBER_MS, ["Block"], async () => new Set(await blockedAround(id)));

/** No block between the two. For what is not answered: typing, moods, "seen". */
const mayReach = async (from, to) => from === to || !(await blockedIds(from)).has(to);

// ── who knows whom ────────────────────────────────────────────────────────

// Everybody is connected with the official account by default. That does not
// allow them to make its phone speak (the same rule as in locationPrivacy.js).
const PEOPLE_ONLY = { profileDoc: { isOfficial: false }, connectDoc: { isOfficial: false } };

/** Connected with each other: each of the two is in the other's list. */
const areConnected = (a, b, { peopleOnly = false } = {}) =>
  cache.wrap(`chat-connected:${peopleOnly}:${[a, b].sort().join(":")}`, REMEMBER_MS, ["ProfileConnect"], async () =>
    (await prisma.profileConnect.count({
      where: { ...(peopleOnly ? PEOPLE_ONLY : {}), OR: [{ profile: a, connect: b }, { profile: b, connect: a }] },
    })) === 2);

/** Connected, or one of the two has written to the other before. */
const knowEachOther = async (a, b) =>
  a === b ||
  (await areConnected(a, b)) ||
  Boolean(
    await prisma.message.findFirst({
      where: { OR: [{ senderId: a, receiverId: b }, { senderId: b, receiverId: a }] },
      select: { id: true },
    }),
  );

// ── limits ────────────────────────────────────────────────────────────────

// Normal use: somebody who types fast sends about twenty messages a minute.
// Sharing from the phone's gallery sends one per photo and person, up to
// twenty people one after the other, so a few a second for a minute or so.
const messagesPerMinute = createLimit({ windowMs: MINUTE, max: 240 });
const messagesToOnePerMinute = createLimit({ windowMs: MINUTE, max: 100 });
// Anybody can be written to without being connected. Normal use: a few new
// people a day. This stops one account from writing to everybody.
const newPeoplePerHour = createLimit({ windowMs: HOUR, max: 30 });
const newPeoplePerDay = createLimit({ windowMs: DAY, max: 100 });
// Every answer of the AI costs the site money. Normal use: a few a minute.
const aiPerMinute = createLimit({ windowMs: MINUTE, max: 20 });
const aiPerDay = createLimit({ windowMs: DAY, max: 300 });
// Normal use: a tap on a message now and then.
const spokenPerMinute = createLimit({ windowMs: MINUTE, max: 20 });

/**
 * Counts one more message and returns "", or why it has to wait. Ask only when
 * the message is about to be saved: a repeated one must not count again.
 * `known`: knowEachOther() of the two.
 */
const sendLimitReason = (from, to, known) => {
  if (!messagesPerMinute(from) || !messagesToOnePerMinute(`${from}:${to}`)) {
    return "You are sending messages too fast. Please wait a moment.";
  }
  if (!known && (!newPeoplePerHour(from) || !newPeoplePerDay(from))) {
    return "You have written to many new people. Please try again later.";
  }
  return "";
};

const aiLimitReason = (from) => {
  if (!aiPerMinute(from)) return "You are asking very fast. Please wait a moment.";
  if (!aiPerDay(from)) return "You have reached today's limit for AI answers. Please try again tomorrow.";
  return "";
};

const maySpeak = (from, to) => spokenPerMinute(`${from}:${to}`);

// ── values ────────────────────────────────────────────────────────────────

// What the text columns of `messages` hold.
const MAX_TEXT_BYTES = 65535;
// Addresses carry the encoded file name: a long Bangla name takes over 2000.
const MAX_ADDRESS = 8000;
const NO_FILE = new Set(["", "false", "null", "undefined"]);

/**
 * The parts of a new message as they are saved, or { error, tempId } with a
 * text for the sender. Entries about calls and invitations to games are written
 * by the server alone (sockets/callingSocket.js, sockets/rooms/invitation.js),
 * or anyone could put a "missed call" in a chat.
 */
const readMessage = ({ message, attachment, messageType, duration, tempId: givenId } = {}) => {
  // The client finds its own bubble again by this one.
  const tempId = isShort(givenId, 191) || Number.isFinite(givenId) ? givenId : undefined;
  const text = typeof message === "string" || typeof message === "number" ? String(message) : undefined;
  if (text && Buffer.byteLength(text) > MAX_TEXT_BYTES) return { error: "This message is too long.", tempId };

  let file;
  if (attachment && !NO_FILE.has(attachment)) {
    if (!isShort(attachment, MAX_ADDRESS) || !/^(https?:\/\/|drive-chat:)/i.test(attachment)) {
      return { error: "This file cannot be sent.", tempId };
    }
    file = attachment;
  }

  const type = messageType || "text";
  if (!isShort(type, 16) || !/^[a-z][a-z0-9_-]*$/i.test(type) || /^(call|game)$/i.test(type)) {
    return { error: "This message cannot be sent.", tempId };
  }

  const seconds = duration == null ? NaN : Number(duration);
  return {
    message: text,
    attachment: file,
    messageType: type,
    duration: Number.isFinite(seconds) && seconds >= 0 ? seconds : undefined,
    tempId,
  };
};

// Two phones on one Wi-Fi without internet send each other messages themselves;
// the server gets them when one of the two is online again.
const LATE_MAX_MS = 14 * DAY;
/**
 * What a phone says about such a message: `timestamp`, when it was written, and
 * `received`, that the other phone has it. {} for every other message, and for
 * a time that cannot be right.
 */
const readLate = ({ sentAt, received } = {}) => {
  if (typeof sentAt !== "string" || sentAt.length > 40) return {};
  const at = new Date(sentAt);
  const age = Date.now() - at.getTime();
  if (!(age >= 0 && age <= LATE_MAX_MS)) return {};
  return { timestamp: at, received: received === true };
};

// A reaction is one emoji (those of the chat, and the ones the app puts on from
// a face), or one of the words that older versions used.
const ONE_EMOJI =
  /^(?:\p{Regional_Indicator}{2}|\p{Extended_Pictographic}[\p{Emoji_Modifier}\uFE0F]*(?:\u200D\p{Extended_Pictographic}[\p{Emoji_Modifier}\uFE0F]*)*)$/u;
const REACTION_WORDS = new Set([
  "like", "love", "adore", "inlove", "kissing", "haha", "wow", "sad", "angry", "fire", "lips",
]);
const isReaction = (value) => isShort(value, 32) && (REACTION_WORDS.has(value) || ONE_EMOJI.test(value));

const MAX_MOOD_DETAILS = 4000;
const details = (value, empty) => {
  if (!value || typeof value !== "object" || Array.isArray(value) !== Array.isArray(empty)) return empty;
  return JSON.stringify(value).length <= MAX_MOOD_DETAILS ? value : empty;
};
const finite = (value) => (value == null || value === "" || !Number.isFinite(Number(value)) ? undefined : Number(value));

/**
 * A live mood as it is passed on to friends, or {} when it is not one. The
 * clients send an emoji and a word ("😊 Maybe happy"), the two apart, the name
 * of an expression ("eyebrow_raise", or "none") and how sure they are; the
 * face service adds its scores, about 1000 characters.
 */
const readMood = (payload) => {
  const { emotion, emotionText, emoji, confidence, quality, expression, expressionData, detectedExpressions, emotionScores } =
    payload || {};
  if (!emotion || !isShort(emotion, 64)) return {};
  return {
    emotion,
    emotionText: emotionText && isShort(emotionText, 64) ? emotionText : emotion,
    emoji: isShort(emoji, 32) ? emoji : undefined,
    confidence: finite(confidence),
    quality: finite(quality),
    expression: expression && isShort(expression, 64) ? expression : "none",
    expressionData: details(expressionData, {}),
    detectedExpressions: details(detectedExpressions, []),
    emotionScores: details(emotionScores, {}),
  };
};

module.exports = {
  REMINDER_OMIT,
  personId,
  blockReason,
  blockedIds,
  mayReach,
  areConnected,
  knowEachOther,
  sendLimitReason,
  aiLimitReason,
  maySpeak,
  readMessage,
  readLate,
  isReaction,
  readMood,
};
