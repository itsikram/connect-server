// People in the chat list because `me` wrote to them, although they are not
// connected and no connect request is pending. Anyone may be written to, so
// without these rows such a conversation could never be found again: the list
// was built from connects (and requests) only.
//
// They are plain rows, like a connect's, so every app version shows them.
// Someone who only wrote to `me` is not added: a stranger's message does not
// put them among my contacts until I answer.
const { prisma, populated } = require("./db");

// Like the connects of the chat list; when they were last online stays private
// until they are connected.
const PERSON_SELECT = {
  id: true, _id: true, fullName: true, displayName: true, username: true, nickname: true,
  profilePic: true, user: true,
  userDoc: { select: { id: true, _id: true, firstName: true, surname: true } },
};

/**
 * Rows for the `peers` (ids `me` sent a message to) that are not `shown`
 * already, with the conversation's last message.
 */
async function messagedContacts(me, { peers = [], shown = new Set(), lastMessages = new Map() } = {}) {
  const candidates = [...new Set(peers.map(String))].filter((id) => id !== String(me) && !shown.has(id));
  if (!candidates.length) return [];
  const blocks = await prisma.block.findMany({
    where: { OR: [{ profile: me }, { blocked: me }] },
    select: { profile: true, blocked: true },
  });
  const hidden = new Set(blocks.map((row) => String(row.profile === me ? row.blocked : row.profile)));
  const ids = candidates.filter((id) => !hidden.has(id));
  if (!ids.length) return [];
  const people = await prisma.profile.findMany({ where: { id: { in: ids } }, select: PERSON_SELECT });
  return people.map((person) => {
    const lastMessage = lastMessages.get(String(person.id));
    return {
      person: { ...populated(person, "user"), isActive: false },
      messages: lastMessage ? [lastMessage] : [],
      isOnline: false,
      lastSeen: null,
    };
  });
}

module.exports = { messagedContacts };
