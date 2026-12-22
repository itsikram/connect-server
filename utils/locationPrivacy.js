// Who may see a person's stored position (Profile.lastLocation).
//
// The rule, kept in this one file:
//
//   A viewer gets a person's position only when
//     1. it is the viewer's own, or
//     2. all of these hold:
//        - the two are connects (each is in the other's list; being connected
//          with the official account, everyone's default connect, does not count),
//        - the person has "share my location" on (Setting.isShareLocation, on
//          until they turn it off),
//        - neither has blocked the other.
//
//   Anyone else gets nothing that comes from the position: no coordinates, no
//   distance, and no "is within X km of this point" answer. (A distance or a
//   yes/no for a point the asker picks gives the position away after a few
//   questions, however much it is rounded.)
//
// config/prisma.js leaves lastLocation out of every Profile read that does not
// select it by name, so a payload carries a position only where code put it
// there on purpose. Code that sends a position to someone else asks this file.
const { prisma, toId } = require("./db");

const idList = (ids) => [...new Set((ids || []).map(toId).filter(Boolean))];

// Connect rows between two people; rows of the official account are left out.
const PEOPLE_ONLY = { profileDoc: { isOfficial: false }, connectDoc: { isOfficial: false } };

/**
 * Ids (from `profileIds`) of profiles that turned off "share my location".
 * A profile without a settings row shares, as the setting defaults to on.
 */
async function locationHiddenIds(profileIds) {
  const ids = idList(profileIds);
  if (!ids.length) return new Set();
  const rows = await prisma.setting.findMany({
    where: { profile: { in: ids }, isShareLocation: false },
    select: { profile: true },
  });
  return new Set(rows.map((row) => String(row.profile)));
}

/** Of `others`, the ids connected with `id` in both lists. */
async function mutualConnectIds(id, others) {
  const rows = await prisma.profileConnect.findMany({
    where: {
      ...PEOPLE_ONLY,
      OR: [
        { profile: id, connect: { in: others } },
        { profile: { in: others }, connect: id },
      ],
    },
    select: { profile: true, connect: true },
  });
  const mine = new Set();
  const theirs = new Set();
  for (const row of rows) {
    if (String(row.profile) === id) mine.add(String(row.connect));
    else theirs.add(String(row.profile));
  }
  return others.filter((other) => mine.has(other) && theirs.has(other));
}

/** Of `others`, the ids with a block between them and `id`, in either direction. */
async function blockedEitherWay(id, others) {
  const rows = await prisma.block.findMany({
    where: {
      OR: [
        { profile: id, blocked: { in: others } },
        { profile: { in: others }, blocked: id },
      ],
    },
    select: { profile: true, blocked: true },
  });
  return new Set(rows.map((row) => (String(row.profile) === id ? String(row.blocked) : String(row.profile))));
}

/**
 * Of `ownerIds`, the profiles whose position `viewerId` may see (see the rule
 * at the top). Returns a Set of id strings; empty without a viewer.
 */
async function viewableLocationIds(viewerId, ownerIds) {
  const viewer = toId(viewerId);
  const owners = idList(ownerIds);
  const allowed = new Set();
  if (!viewer || !owners.length) return allowed;
  if (owners.includes(viewer)) allowed.add(viewer);

  const others = owners.filter((id) => id !== viewer);
  if (!others.length) return allowed;
  const connected = await mutualConnectIds(viewer, others);
  if (!connected.length) return allowed;

  const [hidden, apart] = await Promise.all([
    locationHiddenIds(connected),
    blockedEitherWay(viewer, connected),
  ]);
  for (const id of connected) {
    if (!hidden.has(id) && !apart.has(id)) allowed.add(id);
  }
  return allowed;
}

/**
 * Of `viewerIds`, the profiles that may be sent `ownerId`'s position (the same
 * rule, asked from the owner's side: used before a live position is pushed out).
 */
async function locationAudienceIds(ownerId, viewerIds) {
  const owner = toId(ownerId);
  const viewers = idList(viewerIds).filter((id) => id !== owner);
  const audience = new Set();
  if (!owner || !viewers.length) return audience;
  if ((await locationHiddenIds([owner])).has(owner)) return audience;

  const connected = await mutualConnectIds(owner, viewers);
  if (!connected.length) return audience;
  const apart = await blockedEitherWay(owner, connected);
  for (const id of connected) {
    if (!apart.has(id)) audience.add(id);
  }
  return audience;
}

/** Positions of `ownerIds` that `viewerId` may see: Map(profile id -> stored lastLocation). */
async function visibleLocations(viewerId, ownerIds) {
  const allowed = await viewableLocationIds(viewerId, ownerIds);
  const locations = new Map();
  if (!allowed.size) return locations;
  const rows = await prisma.profile.findMany({
    where: { id: { in: [...allowed] } },
    select: { id: true, lastLocation: true },
  });
  for (const row of rows) {
    if (row.lastLocation) locations.set(String(row.id), row.lastLocation);
  }
  return locations;
}

/**
 * Makes profile rows safe to send to `viewerId`: `lastLocation` is set on the
 * rows whose position the viewer may see and removed from every other row.
 * Takes one row or an array of rows (objects with `id` or `_id`) and returns it.
 */
async function attachVisibleLocations(viewerId, rows) {
  const list = (Array.isArray(rows) ? rows : [rows]).filter((row) => row && typeof row === "object");
  if (!list.length) return rows;
  const locations = await visibleLocations(viewerId, list.map(toId));
  for (const row of list) {
    const location = locations.get(toId(row));
    if (location) row.lastLocation = location;
    else delete row.lastLocation;
  }
  return rows;
}

module.exports = {
  locationHiddenIds,
  viewableLocationIds,
  locationAudienceIds,
  visibleLocations,
  attachVisibleLocations,
};
