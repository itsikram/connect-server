// The privacy choices in Setting are stored as public / fof / om. The AI
// assistant in app versions before December 2026 saved its own words instead,
// which nothing here understood, so those are read as what the person meant.
const MEANING = new Map([
    ['public', 'public'],
    ['everyone', 'public'],
    ['fof', 'fof'],
    ['friends', 'fof'],
    ['connects', 'fof'],
    ['om', 'om'],
    ['private', 'om'],
    ['only-me', 'om'],
])

/** public, fof or om; undefined for anything else. */
const normalizeVisibility = (value) => MEANING.get(value)

/** Every stored value that means something narrower than everyone. */
const RESTRICTED_VALUES = [...MEANING.keys()].filter((key) => MEANING.get(key) !== 'public')

module.exports = { normalizeVisibility, RESTRICTED_VALUES }
