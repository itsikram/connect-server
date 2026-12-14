/**
 * Decisions about recognised text that need no network: which language was
 * spoken, and whether a sentence sounds finished.
 */

const normalizeText = (text = "") => String(text || "").replace(/\s+/g, " ").trim();

const countWords = (text = "") => normalizeText(text).split(" ").filter(Boolean).length;

// Bangla, English, digits and punctuation. Anything mostly written in another
// script is a wrong guess about the language, not something the user said.
const EXPECTED_CHARS = /[ঀ-৿a-zA-Z0-9\s।‌‍.,!?;:'"’“”()\-_/&@#+%৳$]/g;

const isUnexpectedScript = (text = "") => {
  const value = normalizeText(text);
  if (!value) return false;
  return (value.match(EXPECTED_CHARS) || []).length / value.length < 0.65;
};

/**
 * Auto mode hears every sentence with the Bangla and the English recogniser.
 * For Bangla speech the English one returns nothing or only the English words
 * in it ("Video call"); for English speech the Bangla one spells the sounds in
 * Bengali script with a lower confidence. Both show in the word count and the
 * confidence. `hint` is the app language and only breaks near ties.
 */
const pickSpoken = (bangla, english, hint = "bn") => {
  if (!english?.text) return bangla?.text ? bangla : english || bangla || null;
  if (!bangla?.text) return english;
  const margin = hint === "en" ? -0.02 : 0.05;
  const isEnglish =
    english.confidence >= 0.8 &&
    english.confidence > bangla.confidence + margin &&
    countWords(english.text) >= countWords(bangla.text) * 0.7;
  return isEnglish ? english : bangla;
};

const lastWordOf = (text) =>
  normalizeText(text)
    .replace(/[\s.,!?;:।'"’“”]+$/g, "")
    .split(" ")
    .pop()
    .toLowerCase();

// Nobody ends a sentence on these: the speaker is thinking of the next word.
const OPEN_WORDS = new Set([
  ..."আর এবং যে কিন্তু তবে তারপর তাহলে যদি কারণ যাতে থেকে সাথে সঙ্গে দিয়ে নিয়ে জন্য আমার আমাদের তোমার আপনার তার ওর একটা একটি একটু এই ওই সেই যেন মানে".split(" "),
  ..."and or but to the a an my your his her with for that of because if then is are".split(" "),
]);
// A one-word command that needs to be told who or what.
const OPEN_COMMANDS = new Set(
  "call message text tell send open play search ask remind turn set show".split(" "),
);

/** "রহিমকে…", "send a message to…": more is coming. */
const looksUnfinished = (text) => {
  const last = lastWordOf(text);
  if (!last) return false;
  if (OPEN_WORDS.has(last)) return true;
  // Bangla puts the verb last, so a sentence does not end on "to someone".
  if (/[ঀ-৿]{2,}কে$/.test(last) && last !== "ওকে") return true;
  return countWords(text) === 1 && OPEN_COMMANDS.has(last);
};

// Verb endings that close a Bangla sentence: করো, দাও, খুলুন, আসছি, খেয়েছি,
// হবে, যাবো, দিও, আছেন …
const BANGLA_CLOSING =
  /(াও|িও|ুন|িন|চ্ছি|ছি|চ্ছে|েছে|ছেন|ছো|ছিলাম|বেন|বে|বো|লাম|লেন|েন|রো|লো|মো|নো)$/;
const BANGLA_CLOSING_WORDS = new Set(
  "না নাই নেই কি কী চাই চান পারি পারো পারেন আছে আছি আছো হয় যায় হ্যাঁ ঠিক আচ্ছা ওকে ধন্যবাদ".split(" "),
);

/** The last word closes the sentence, so a short pause is enough. */
const looksFinished = (text) => {
  const value = normalizeText(text);
  if (!value || looksUnfinished(value)) return false;
  const last = lastWordOf(value);
  if (/[ঀ-৿]/.test(last)) {
    return BANGLA_CLOSING_WORDS.has(last) || BANGLA_CLOSING.test(last);
  }
  // The English recogniser adds the full stop itself.
  return /[.!?]$/.test(value) && countWords(value) >= 2;
};

module.exports = {
  countWords,
  isUnexpectedScript,
  looksFinished,
  looksUnfinished,
  normalizeText,
  pickSpoken,
};
