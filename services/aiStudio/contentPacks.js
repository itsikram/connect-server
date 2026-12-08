// Ready-made sets of content briefs for Admin → AI Content Studio. Each brief
// becomes one library item (written by Claude / Gemini, images by Gemini).
// Videos use the "make it in the HeyGen app" flow, so rendering them spends
// HeyGen plan credits instead of API credits.

const PACKS = [
  {
    id: "starter-v1",
    title: "Professional starter pack",
    description:
      "12 polished posts on work, careers, AI, money and wellbeing: 7 image posts, 3 text posts and 2 presenter-video scripts to record in HeyGen.",
    briefs: [
      {
        kind: "image",
        idea: "The 2-minute rule: if a task takes less than two minutes, do it now. Explain why small tasks pile up into mental clutter and how this one rule clears it.",
        format: "quick tip",
        tone: "friendly",
        imageStyle: "bold minimal poster",
        aspectRatio: "4:5",
        headlineText: true,
        variants: 2,
      },
      {
        kind: "image",
        idea: "Five underrated ways professionals use AI assistants at work: turning messy notes into clear emails, summarising long documents, rehearsing a difficult conversation, learning a new tool faster, and getting a second opinion on a plan. Remind people to double-check facts.",
        format: "top list",
        tone: "professional",
        imageStyle: "glossy 3D render",
        aspectRatio: "4:5",
        variants: 2,
      },
      {
        kind: "image",
        idea: "Myth vs fact: 'multitasking makes me faster'. In reality, switching between tasks costs focus and time; batching similar work and single-tasking gets more done.",
        format: "myth vs fact",
        tone: "engaging",
        imageStyle: "clean infographic",
        aspectRatio: "4:5",
        headlineText: true,
        variants: 1,
      },
      {
        kind: "image",
        idea: "A calm deep-work setup: natural light, one task written on paper, phone in another room, a glass of water, noise-cancelling headphones. Invite people to share their focus ritual.",
        format: "behind the scenes",
        tone: "calm",
        imageStyle: "cinematic photo",
        aspectRatio: "4:5",
        variants: 2,
      },
      {
        kind: "image",
        idea: "The quiet power of small, regular saving: putting aside a little every week and letting it grow over years beats waiting to save a big amount later. Keep it general and practical, no specific returns or financial advice.",
        format: "did you know",
        tone: "inspiring",
        imageStyle: "flat vector illustration",
        aspectRatio: "1:1",
        variants: 1,
      },
      {
        kind: "image",
        idea: "Three small habits that make a strong first impression in a job interview: arrive a little early, prepare two thoughtful questions about the role, and send a short thank-you message the same day.",
        format: "top 3 list",
        tone: "professional",
        imageStyle: "cinematic photo",
        aspectRatio: "4:5",
        variants: 1,
      },
      {
        kind: "image",
        idea: "Sleep is a productivity tool, not a reward: a consistent bedtime, dimmer screens in the evening and a short wind-down routine help people think more clearly the next day.",
        format: "quick tip",
        tone: "calm",
        imageStyle: "soft watercolor painting",
        aspectRatio: "4:5",
        variants: 1,
      },
      {
        kind: "text",
        idea: "Ask the community: what is one skill you taught yourself online that changed your career or studies? Share a short example to get the conversation going.",
        format: "poll question",
        tone: "friendly",
      },
      {
        kind: "text",
        idea: "A short story about a junior team member who kept asking 'why?' in meetings, felt awkward about it, and later realised those questions were what made the project succeed. End with a lesson about curiosity at work.",
        format: "mini story",
        tone: "storytelling",
      },
      {
        kind: "text",
        idea: "A simple 5-line message template for asking your manager or teacher for honest feedback, with a one-sentence tip on how to respond when the feedback stings.",
        format: "quick tip",
        tone: "professional",
      },
      {
        kind: "video",
        presenter: "heygen-app",
        idea: "60-second guide: how to write an AI prompt that gets a much better answer — give context, say who the answer is for, show an example of what good looks like, and ask it to check its work.",
        format: "quick tip",
        tone: "engaging",
        durationSec: 60,
        aspectRatio: "9:16",
      },
      {
        kind: "video",
        presenter: "heygen-app",
        idea: "Three habits of people who rarely miss deadlines: they break work into the next small step, they plan a buffer before the real deadline, and they say early when something is at risk.",
        format: "top 3 list",
        tone: "inspiring",
        durationSec: 45,
        aspectRatio: "9:16",
      },
    ],
  },
];

const listPacks = () =>
  PACKS.map((pack) => ({
    id: pack.id,
    title: pack.title,
    description: pack.description,
    counts: pack.briefs.reduce((acc, brief) => ({ ...acc, [brief.kind]: (acc[brief.kind] || 0) + 1 }), {}),
    total: pack.briefs.length,
  }));

const getPack = (id) => PACKS.find((pack) => pack.id === id) || null;

module.exports = { PACKS, listPacks, getPack, STARTER_PACK_ID: "starter-v1" };
