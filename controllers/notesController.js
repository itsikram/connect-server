const { prisma } = require('../utils/db');
const { isText, badRequest, storedSize } = require('../utils/toolInput');

// Normal use is some dozens of notes of a page or two.
const MAX_NOTES = 5000;
const MAX_TITLE = 200;
const MAX_NOTE_BYTES = 65535; // the column; about 20,000 Bangla or 65,000 English letters
const MAX_TOTAL_BYTES = 10 * 1024 * 1024; // the notes page loads all of them at once

/** What is wrong with a title or content from a client, or null. */
const inputError = ({ title, content }) => {
    if (title !== undefined && !isText(title, MAX_TITLE)) return `The title can have at most ${MAX_TITLE} characters`;
    if (content != null && typeof content !== 'string') return 'The note must be a text';
    if (content && Buffer.byteLength(content) > MAX_NOTE_BYTES) return 'This note is too long. Please split it into two notes';
    return null;
};

const findOwnNote = (id, profileId) =>
    prisma.note.findFirst({ where: { id: String(id), user: String(profileId) } });

// Get all notes for authenticated user
exports.getAllNotes = async (req, res, next) => {
    try {
        const profileId = req.profile?._id;
        if (!profileId) {
            return res.status(401).json({
                success: false,
                message: 'Authentication required'
            });
        }

        const notes = await prisma.note.findMany({
            where: { user: String(profileId) },
            orderBy: { updatedAt: 'desc' },
            take: MAX_NOTES
        });

        return res.status(200).json({
            success: true,
            notes
        });
    } catch (error) {
        console.error('Error getting notes:', error);
        return res.status(500).json({
            success: false,
            message: 'Internal server error'
        });
    }
};

// Get single note
exports.getNote = async (req, res, next) => {
    try {
        const { id } = req.params;
        const profileId = req.profile?._id;

        if (!profileId) {
            return res.status(401).json({
                success: false,
                message: 'Authentication required'
            });
        }

        const note = await findOwnNote(id, profileId);

        if (!note) {
            return res.status(404).json({
                success: false,
                message: 'Note not found'
            });
        }

        return res.status(200).json({
            success: true,
            note
        });
    } catch (error) {
        console.error('Error getting note:', error);
        return res.status(500).json({
            success: false,
            message: 'Internal server error'
        });
    }
};

// Create note
exports.createNote = async (req, res, next) => {
    try {
        const { title, content } = req.body;
        const profileId = req.profile?._id;

        if (!profileId) {
            return res.status(401).json({
                success: false,
                message: 'Authentication required'
            });
        }

        const wrong = inputError({ title, content });
        if (wrong) return badRequest(res, wrong);
        if (!title || !title.trim()) {
            return res.status(400).json({
                success: false,
                message: 'Title is required'
            });
        }
        const stored = await storedSize('notes', 'content', profileId);
        if (stored.rows >= MAX_NOTES || stored.bytes + Buffer.byteLength(content || '') > MAX_TOTAL_BYTES) {
            return badRequest(res, 'Your notes are full. Please delete some old notes first');
        }

        const savedNote = await prisma.note.create({
            data: {
                user: String(profileId),
                title: title.trim(),
                content: content || ''
            }
        });

        return res.status(201).json({
            success: true,
            message: 'Note created successfully',
            note: savedNote
        });
    } catch (error) {
        console.error('Error creating note:', error);
        return res.status(500).json({
            success: false,
            message: 'Internal server error'
        });
    }
};

// Update note
exports.updateNote = async (req, res, next) => {
    try {
        const { id } = req.params;
        const { title, content } = req.body;
        const profileId = req.profile?._id;

        if (!profileId) {
            return res.status(401).json({
                success: false,
                message: 'Authentication required'
            });
        }

        const wrong = inputError({ title, content });
        if (wrong) return badRequest(res, wrong);

        const note = await findOwnNote(id, profileId);

        if (!note) {
            return res.status(404).json({
                success: false,
                message: 'Note not found'
            });
        }

        if (title !== undefined) {
            // Mirror createNote validation: title must be a non-empty string when provided
            if (!title.trim()) {
                return res.status(400).json({
                    success: false,
                    message: 'Title is required'
                });
            }
            note.title = title.trim();
        }
        if (content != null) {
            const growth = Buffer.byteLength(content) - Buffer.byteLength(note.content);
            if (growth > 0 && (await storedSize('notes', 'content', profileId)).bytes + growth > MAX_TOTAL_BYTES) {
                return badRequest(res, 'Your notes are full. Please delete some old notes first');
            }
            note.content = content;
        }

        const updatedNote = await prisma.note.update({
            where: { id: note.id },
            data: { title: note.title, content: note.content }
        });

        return res.status(200).json({
            success: true,
            message: 'Note updated successfully',
            note: updatedNote
        });
    } catch (error) {
        console.error('Error updating note:', error);
        return res.status(500).json({
            success: false,
            message: 'Internal server error'
        });
    }
};

// Delete note
exports.deleteNote = async (req, res, next) => {
    try {
        const { id } = req.params;
        const profileId = req.profile?._id;

        if (!profileId) {
            return res.status(401).json({
                success: false,
                message: 'Authentication required'
            });
        }

        const note = await findOwnNote(id, profileId);

        if (!note) {
            return res.status(404).json({
                success: false,
                message: 'Note not found'
            });
        }

        await prisma.note.delete({ where: { id: note.id } });

        return res.status(200).json({
            success: true,
            message: 'Note deleted successfully'
        });
    } catch (error) {
        console.error('Error deleting note:', error);
        return res.status(500).json({
            success: false,
            message: 'Internal server error'
        });
    }
};
