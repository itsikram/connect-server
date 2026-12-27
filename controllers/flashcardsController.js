const { prisma, newId, isValidId, jsonArray } = require('../utils/db');
const { isText, isRealDate, badRequest, storedSize } = require('../utils/toolInput');

// Normal use is a few decks of 20 to 200 cards with a sentence on each side.
const MAX_DECKS = 200;
const MAX_CARDS = 2000;
const MAX_SIDE = 2000;
const MAX_TOTAL_BYTES = 10 * 1024 * 1024; // the list of decks loads all of them at once

const isSide = (value) => value == null || isText(value, MAX_SIDE);
/** What is wrong with the fields from a client, or null. */
const inputError = ({ deckName, cards }) => {
    if (deckName !== undefined && !isText(deckName, 100)) return 'The deck name can have at most 100 characters';
    if (cards === undefined) return null;
    if (!Array.isArray(cards)) return 'The cards are not valid';
    if (cards.length > MAX_CARDS) return `A deck can have at most ${MAX_CARDS} cards`;
    if (!cards.every((card) => card && typeof card === 'object' && isSide(card.front) && isSide(card.back))) {
        return `Each side of a card must be a text of at most ${MAX_SIDE} characters`;
    }
    return null;
};

const findOwnDeck = (id, profileId) =>
    prisma.flashcard.findFirst({ where: { id: String(id), user: String(profileId) } });

// Cards were Mongoose subdocuments: each gets its own _id and a createdAt.
const normalizeCards = (cards) =>
    cards.map((card) => {
        const createdAt = new Date(card.createdAt || Date.now());
        return {
            _id: isValidId(card._id) ? card._id : newId(),
            front: card.front ?? undefined,
            back: card.back ?? undefined,
            createdAt: isRealDate(createdAt) ? createdAt : new Date()
        };
    });

const shapeDeck = (deck) => (deck ? { ...deck, cards: jsonArray(deck.cards) } : deck);

// Get all flashcard decks for authenticated user
exports.getAllDecks = async (req, res, next) => {
    try {
        const profileId = req.profile?._id;
        if (!profileId) {
            return res.status(401).json({
                success: false,
                message: 'Authentication required'
            });
        }

        const decks = (await prisma.flashcard.findMany({
            where: { user: String(profileId) },
            orderBy: { updatedAt: 'desc' },
            take: MAX_DECKS
        })).map(shapeDeck);

        return res.status(200).json({
            success: true,
            decks
        });
    } catch (error) {
        console.error('Error getting flashcard decks:', error);
        return res.status(500).json({
            success: false,
            message: 'Internal server error'
        });
    }
};

// Get single deck
exports.getDeck = async (req, res, next) => {
    try {
        const { id } = req.params;
        const profileId = req.profile?._id;

        if (!profileId) {
            return res.status(401).json({
                success: false,
                message: 'Authentication required'
            });
        }

        const deck = await findOwnDeck(id, profileId);

        if (!deck) {
            return res.status(404).json({
                success: false,
                message: 'Deck not found'
            });
        }

        return res.status(200).json({
            success: true,
            deck: shapeDeck(deck)
        });
    } catch (error) {
        console.error('Error getting deck:', error);
        return res.status(500).json({
            success: false,
            message: 'Internal server error'
        });
    }
};

// Create deck
exports.createDeck = async (req, res, next) => {
    try {
        const { deckName } = req.body;
        const profileId = req.profile?._id;

        if (!profileId) {
            return res.status(401).json({
                success: false,
                message: 'Authentication required'
            });
        }

        const wrong = inputError({ deckName });
        if (wrong) return badRequest(res, wrong);
        if (!deckName || !deckName.trim()) {
            return res.status(400).json({
                success: false,
                message: 'Deck name is required'
            });
        }
        if (await prisma.flashcard.count({ where: { user: String(profileId) } }) >= MAX_DECKS) {
            return badRequest(res, `You can have at most ${MAX_DECKS} decks`);
        }

        const savedDeck = shapeDeck(await prisma.flashcard.create({
            data: {
                user: String(profileId),
                deckName: deckName.trim(),
                cards: []
            }
        }));

        return res.status(201).json({
            success: true,
            message: 'Deck created successfully',
            deck: savedDeck
        });
    } catch (error) {
        console.error('Error creating deck:', error);
        return res.status(500).json({
            success: false,
            message: 'Internal server error'
        });
    }
};

// Update deck (add/update cards)
exports.updateDeck = async (req, res, next) => {
    try {
        const { id } = req.params;
        const { deckName, cards } = req.body;
        const profileId = req.profile?._id;

        if (!profileId) {
            return res.status(401).json({
                success: false,
                message: 'Authentication required'
            });
        }

        const wrong = inputError({ deckName, cards });
        if (wrong) return badRequest(res, wrong);

        const deck = await findOwnDeck(id, profileId);

        if (!deck) {
            return res.status(404).json({
                success: false,
                message: 'Deck not found'
            });
        }

        if (deckName !== undefined) {
            deck.deckName = deckName.trim();
        }
        if (cards !== undefined) {
            const next = normalizeCards(cards);
            const growth = Buffer.byteLength(JSON.stringify(next)) - Buffer.byteLength(JSON.stringify(jsonArray(deck.cards)));
            if (growth > 0 && (await storedSize('flashcards', 'cards', profileId)).bytes + growth > MAX_TOTAL_BYTES) {
                return badRequest(res, 'Your decks are full. Please delete some old cards first');
            }
            deck.cards = next;
        }

        const updatedDeck = shapeDeck(await prisma.flashcard.update({
            where: { id: deck.id },
            data: { deckName: deck.deckName, cards: deck.cards ?? [] }
        }));

        return res.status(200).json({
            success: true,
            message: 'Deck updated successfully',
            deck: updatedDeck
        });
    } catch (error) {
        console.error('Error updating deck:', error);
        return res.status(500).json({
            success: false,
            message: 'Internal server error'
        });
    }
};

// Delete deck
exports.deleteDeck = async (req, res, next) => {
    try {
        const { id } = req.params;
        const profileId = req.profile?._id;

        if (!profileId) {
            return res.status(401).json({
                success: false,
                message: 'Authentication required'
            });
        }

        const deck = await findOwnDeck(id, profileId);

        if (!deck) {
            return res.status(404).json({
                success: false,
                message: 'Deck not found'
            });
        }

        await prisma.flashcard.delete({ where: { id: deck.id } });

        return res.status(200).json({
            success: true,
            message: 'Deck deleted successfully'
        });
    } catch (error) {
        console.error('Error deleting deck:', error);
        return res.status(500).json({
            success: false,
            message: 'Internal server error'
        });
    }
};
