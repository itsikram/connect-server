// People in the chat list because of a pending connect request, in either
// direction. They look like the list's other rows, plus
//   request: { kind: "received" | "sent", at }
// so the website and the app can say why someone is there.
const { prisma, populated } = require("./db");

// Like the connects of the chat list; when they were last online stays private
// until they are connected.
const PERSON_SELECT = {
  id: true, _id: true, fullName: true, displayName: true, username: true, nickname: true,
  profilePic: true, user: true,
  userDoc: { select: { id: true, _id: true, firstName: true, surname: true } },
};

const contactOf = (person, kind, at, lastMessage) => ({
  person: { ...populated(person, "user"), isActive: false },
  messages: lastMessage ? [lastMessage] : [],
  isOnline: false,
  lastSeen: null,
  request: { kind, at },
});

/** Rows for everyone with a pending request from or to `me`, newest first. */
async function requestContacts(me, { connected = new Set(), lastMessages = new Map() } = {}) {
  const [received, sent, blocks] = await Promise.all([
    prisma.connectRequest.findMany({ where: { profile: me }, select: { requester: true, createdAt: true } }),
    prisma.connectRequest.findMany({ where: { requester: me }, select: { profile: true, createdAt: true } }),
    prisma.block.findMany({
      where: { OR: [{ profile: me }, { blocked: me }] },
      select: { profile: true, blocked: true },
    }),
  ]);
  const hidden = new Set(blocks.map((row) => String(row.profile === me ? row.blocked : row.profile)));
  const pending = new Map();
  // Both asked each other: the one to answer matters more.
  sent.forEach((row) => pending.set(String(row.profile), { kind: "sent", at: row.createdAt }));
  received.forEach((row) => pending.set(String(row.requester), { kind: "received", at: row.createdAt }));
  const ids = [...pending.keys()].filter((id) => id !== me && !connected.has(id) && !hidden.has(id));
  if (!ids.length) return [];
  const people = await prisma.profile.findMany({ where: { id: { in: ids } }, select: PERSON_SELECT });
  return people
    .map((person) => {
      const { kind, at } = pending.get(String(person.id));
      return contactOf(person, kind, at, lastMessages.get(String(person.id)));
    })
    .sort((a, b) => new Date(b.request.at || 0) - new Date(a.request.at || 0));
}

/** The row `viewer` gets about `other` the moment a request is made. */
async function requestContact(other, kind) {
  const person = await prisma.profile.findUnique({ where: { id: String(other) }, select: PERSON_SELECT });
  return person ? contactOf(person, kind, new Date()) : null;
}

module.exports = { requestContacts, requestContact };
