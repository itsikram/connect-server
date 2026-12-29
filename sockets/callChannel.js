// A call's channel is named after its two people: `<caller>-<callee>`, and since
// October 31 `-<start time>` behind it. So the name itself says who may take
// part, also on a server that does not know the call (it was restarted, or
// another server holds it).
const { isValidId } = require('../utils/db');

// Names are about 60 characters long.
const MAX_LENGTH = 64;

const isId = (value) => typeof value === 'string' && isValidId(value);
const isName = (value) => typeof value === 'string' && value.length <= MAX_LENGTH;

/** Is this the channel of a call between these two, whoever called? */
const isChannelOf = (channelName, one, other) =>
    isName(channelName) && isId(one) && isId(other)
    && [`${one}-${other}`, `${other}-${one}`].some((pair) => channelName === pair || channelName.startsWith(`${pair}-`));

/** Is this person one of the two the channel is named after? */
const isInChannel = (channelName, me) => {
    // `_` instead of `-`: live voice chat in apps from before December 21.
    const people = isName(channelName) ? channelName.split(/[-_]/).slice(0, 2) : [];
    return people.length === 2 && people.every(isId) && people.includes(String(me));
};

module.exports = { isChannelOf, isInChannel };
