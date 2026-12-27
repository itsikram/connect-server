const { prisma } = require('../utils/db');
const { isText, isRealDate, badRequest } = require('../utils/toolInput');

const MAX_EVENTS = 5000; // normal use is a few a week

/** What is wrong with the fields from a client, or null. */
const inputError = ({ title, date, time }) => {
    if (title !== undefined && !isText(title, 200)) return 'The event title can have at most 200 characters';
    if (date !== undefined && !isRealDate(new Date(date))) return 'The event date is not valid';
    if (time && !isText(time, 32)) return 'The event time is not valid';
    return null;
};

const findOwnEvent = (id, profileId) =>
    prisma.calendarEvent.findFirst({ where: { id: String(id), user: String(profileId) } });

// Get all events for authenticated user
exports.getAllEvents = async (req, res, next) => {
    try {
        const profileId = req.profile?._id;
        if (!profileId) {
            return res.status(401).json({
                success: false,
                message: 'Authentication required'
            });
        }

        const events = await prisma.calendarEvent.findMany({
            where: { user: String(profileId) },
            orderBy: [{ date: 'asc' }, { time: 'asc' }],
            take: MAX_EVENTS
        });

        return res.status(200).json({
            success: true,
            events
        });
    } catch (error) {
        console.error('Error getting calendar events:', error);
        return res.status(500).json({
            success: false,
            message: 'Internal server error'
        });
    }
};

// Get events for a specific date
exports.getEventsByDate = async (req, res, next) => {
    try {
        const { date } = req.query;
        const profileId = req.profile?._id;

        if (!profileId) {
            return res.status(401).json({
                success: false,
                message: 'Authentication required'
            });
        }

        if (!date) {
            return res.status(400).json({
                success: false,
                message: 'Date is required'
            });
        }

        if (!isRealDate(new Date(date))) return badRequest(res, 'The date is not valid');
        const startDate = new Date(date);
        startDate.setHours(0, 0, 0, 0);
        const endDate = new Date(date);
        endDate.setHours(23, 59, 59, 999);

        const events = await prisma.calendarEvent.findMany({
            where: {
                user: String(profileId),
                date: { gte: startDate, lte: endDate }
            },
            orderBy: { time: 'asc' }
        });

        return res.status(200).json({
            success: true,
            events
        });
    } catch (error) {
        console.error('Error getting events by date:', error);
        return res.status(500).json({
            success: false,
            message: 'Internal server error'
        });
    }
};

// Create event
exports.createEvent = async (req, res, next) => {
    try {
        const { title, date, time } = req.body;
        const profileId = req.profile?._id;

        if (!profileId) {
            return res.status(401).json({
                success: false,
                message: 'Authentication required'
            });
        }

        if (typeof title !== 'string' || !title.trim()) {
            return res.status(400).json({
                success: false,
                message: 'Event title is required'
            });
        }

        if (!date) {
            return res.status(400).json({
                success: false,
                message: 'Event date is required'
            });
        }

        const wrong = inputError({ title, date, time });
        if (wrong) return badRequest(res, wrong);
        if (await prisma.calendarEvent.count({ where: { user: String(profileId) } }) >= MAX_EVENTS) {
            return badRequest(res, 'Your calendar is full. Please delete some old events first');
        }

        const savedEvent = await prisma.calendarEvent.create({
            data: {
                user: String(profileId),
                title: title.trim(),
                date: new Date(date),
                time: time || ''
            }
        });

        return res.status(201).json({
            success: true,
            message: 'Event created successfully',
            event: savedEvent
        });
    } catch (error) {
        console.error('Error creating event:', error);
        return res.status(500).json({
            success: false,
            message: 'Internal server error'
        });
    }
};

// Update event
exports.updateEvent = async (req, res, next) => {
    try {
        const { id } = req.params;
        const { title, date, time } = req.body;
        const profileId = req.profile?._id;

        if (!profileId) {
            return res.status(401).json({
                success: false,
                message: 'Authentication required'
            });
        }

        const wrong = inputError({ title, date, time });
        if (wrong) return badRequest(res, wrong);

        const event = await findOwnEvent(id, profileId);

        if (!event) {
            return res.status(404).json({
                success: false,
                message: 'Event not found'
            });
        }

        if (title !== undefined) {
            event.title = title.trim();
        }
        if (date !== undefined) {
            event.date = new Date(date);
        }
        if (time !== undefined) {
            event.time = time;
        }

        const updatedEvent = await prisma.calendarEvent.update({
            where: { id: event.id },
            data: { title: event.title, date: event.date, time: event.time }
        });

        return res.status(200).json({
            success: true,
            message: 'Event updated successfully',
            event: updatedEvent
        });
    } catch (error) {
        console.error('Error updating event:', error);
        return res.status(500).json({
            success: false,
            message: 'Internal server error'
        });
    }
};

// Delete event
exports.deleteEvent = async (req, res, next) => {
    try {
        const { id } = req.params;
        const profileId = req.profile?._id;

        if (!profileId) {
            return res.status(401).json({
                success: false,
                message: 'Authentication required'
            });
        }

        const event = await findOwnEvent(id, profileId);

        if (!event) {
            return res.status(404).json({
                success: false,
                message: 'Event not found'
            });
        }

        await prisma.calendarEvent.delete({ where: { id: event.id } });

        return res.status(200).json({
            success: true,
            message: 'Event deleted successfully'
        });
    } catch (error) {
        console.error('Error deleting event:', error);
        return res.status(500).json({
            success: false,
            message: 'Internal server error'
        });
    }
};
