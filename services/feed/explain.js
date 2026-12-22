// Words for a post's place in the feed: the short line on the card of a
// suggested post, and the list behind "Why am I seeing this post?".
//
// Only things the viewer may know are said. A shared workplace, school or
// area is never named: the author may not show those to everyone.
const { topicAbout } = require('./topics');

const firstName = (name) => String(name || '').trim().split(/\s+/)[0] || '';

const others = (count) => `${count} other ${count === 1 ? 'connect' : 'connects'}`;

const VERB = { react: 'reacted to this', comment: 'commented on this', both: 'responded to this' };

const socialLine = ({ social, how }, whoName) => {
    const verb = VERB[how] || VERB.both;
    if (!whoName) return social === 1 ? `One of your connects ${verb}` : `${social} of your connects ${verb}`;
    return social === 1 ? `${whoName} ${verb}` : `${whoName} and ${others(social - 1)} ${verb}`;
};

const relationLine = (context, author, noun) => {
    const name = author || 'the author';
    switch (context.relation) {
        case 'self':
            return `This is your own ${noun}.`;
        case 'close':
            return `You and ${name} are close connects.`;
        case 'connect':
            return `You and ${name} are connects.`;
        case 'following':
            return `You follow ${name}.`;
        case 'mutual':
            return `You and ${name} have ${context.mutual} mutual ${context.mutual === 1 ? 'connect' : 'connects'}.`;
        default:
            return context.official ? `${name} is an official Connect account.` : '';
    }
};

const WHY_TEXT = {
    relation: (context, names, noun) => relationLine(context, names.author, noun),
    // In the video feed, watching someone's videos to the end counts here too.
    interact: (context, names, noun) =>
        noun === 'video'
            ? `You often watch or respond to videos from ${names.author || 'the author'}, or chat with them.`
            : `You often react to, comment on or chat with ${names.author || 'the author'}, or watch their videos.`,
    topic: (context, names, noun) =>
        context.picked
            ? `You chose ${topicAbout(context.topic)} in your feed topics.`
            : `You like ${noun}s about ${topicAbout(context.topic)}.`,
    social: (context, names) => `${socialLine(context, names.who)}.`,
    popular: (context, names, noun) => `Many people reacted to this ${noun}.`,
    new: () => 'It was posted recently.',
    profile: (context, names) => `You and ${names.author || 'the author'} share a workplace, school or area.`,
};

const HEADLINE_TEXT = {
    social: (context, names) => socialLine(context, firstName(names.who)),
    topic: (context, names, noun) => `Because you like ${noun}s about ${topicAbout(context.topic)}`,
    know: (context, names) => (names.author ? `You may know ${firstName(names.author)}` : 'People you may know'),
    popular: () => 'Popular on Connect',
    suggested: () => 'Suggested for you',
};

/**
 * { reason, why } for a ranked post. `context` comes from ranker.contextOf;
 * `names` holds the author's name and the name of one connect who reacted.
 * `noun` is what the thing is called: "post", or "video" in the video feed.
 */
const explain = (context, names = {}, noun = 'post') => {
    if (!context) return null;
    const headline = HEADLINE_TEXT[context.headline];
    const why = (context.why || [])
        .map((kind) => ({ kind, text: WHY_TEXT[kind] ? WHY_TEXT[kind](context, names, noun) : '' }))
        .filter((line) => line.text);
    if (context.resurfaced) {
        why.unshift({ kind: 'resurfaced', text: 'Your connects commented on it after you last saw it.' });
    }
    // Nothing ties the viewer to it: say plainly that it is a suggestion.
    if (!why.length && context.relation !== 'self') {
        why.push({ kind: 'suggested', text: `This is a public ${noun}. Connect shows some to help you find new people and topics.` });
    }
    return {
        reason: headline ? { kind: context.headline, label: headline(context, names, noun) } : null,
        why,
    };
};

module.exports = { explain, firstName };
