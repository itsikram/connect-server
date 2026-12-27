const { prisma } = require('../utils/db');
const { isText, isRealDate, badRequest } = require('../utils/toolInput');

const MAX_TASKS = 5000; // normal use is some dozens
const MAX_TEXT = 500; // the column

const DEFAULT_NOTIFICATION_SENT = { before30: false, before15: false, atTime: false };
const shapeTask = (task) => (task ? {
    ...task,
    notificationSent: { ...DEFAULT_NOTIFICATION_SENT, ...(task.notificationSent || {}) }
} : task);

const isValidReminderTime = (value) => typeof value === 'string' && /^([01]\d|2[0-3]):[0-5]\d$/.test(value);
const isValidTimezone = (value) => {
    if (typeof value !== 'string' || !value.trim()) return false;
    try {
        new Intl.DateTimeFormat('en-US', { timeZone: value }).format();
        return true;
    } catch {
        return false;
    }
};

// Get all tasks for authenticated user
exports.getAllTasks = async (req, res, next) => {
    try {
        const profileId = req.profile?._id;
        if (!profileId) {
            return res.status(401).json({
                success: false,
                message: 'Authentication required'
            });
        }

        const tasks = (await prisma.task.findMany({
            where: { user: String(profileId) },
            orderBy: { createdAt: 'desc' },
            take: MAX_TASKS
        })).map(shapeTask);

        return res.status(200).json({
            success: true,
            tasks
        });
    } catch (error) {
        console.error('Error getting tasks:', error);
        return res.status(500).json({
            success: false,
            message: 'Internal server error'
        });
    }
};

// Create task
exports.createTask = async (req, res, next) => {
    try {
        const { text, taskTime, reminderTime, reminderTimezone } = req.body;
        const profileId = req.profile?._id;

        if (!profileId) {
            return res.status(401).json({
                success: false,
                message: 'Authentication required'
            });
        }

        if (text && !isText(text, MAX_TEXT)) return badRequest(res, `A task can have at most ${MAX_TEXT} characters`);
        if (!text || !text.trim()) {
            return res.status(400).json({
                success: false,
                message: 'Task text is required'
            });
        }
        const parsedTaskTime = taskTime ? new Date(taskTime) : null;
        if (taskTime !== undefined && taskTime !== null && !isRealDate(parsedTaskTime)) {
            return res.status(400).json({ success: false, message: 'Task time must be a valid date and time' });
        }
        if (reminderTime !== undefined && reminderTime !== null && !isValidReminderTime(reminderTime)) {
            return res.status(400).json({ success: false, message: 'Reminder time must use HH:mm format' });
        }
        if (reminderTimezone !== undefined && reminderTimezone !== null && !isValidTimezone(reminderTimezone)) {
            return res.status(400).json({ success: false, message: 'Reminder timezone is invalid' });
        }
        if (reminderTime && !reminderTimezone) {
            return res.status(400).json({ success: false, message: 'Reminder timezone is required' });
        }

        if (await prisma.task.count({ where: { user: String(profileId) } }) >= MAX_TASKS) {
            return badRequest(res, 'Your task list is full. Please delete some old tasks first');
        }

        const savedTask = shapeTask(await prisma.task.create({
            data: {
                user: String(profileId),
                text: text.trim(),
                completed: false,
                taskTime: parsedTaskTime || null,
                reminderTime: reminderTime || null,
                reminderTimezone: reminderTimezone || null,
                notificationSent: { ...DEFAULT_NOTIFICATION_SENT }
            }
        }));

        return res.status(201).json({
            success: true,
            message: 'Task created successfully',
            task: savedTask
        });
    } catch (error) {
        console.error('Error creating task:', error);
        return res.status(500).json({
            success: false,
            message: 'Internal server error'
        });
    }
};

// Update task
exports.updateTask = async (req, res, next) => {
    try {
        const { id } = req.params;
        const { text, completed, taskTime, reminderTime, reminderTimezone } = req.body;
        const profileId = req.profile?._id;

        if (!profileId) {
            return res.status(401).json({
                success: false,
                message: 'Authentication required'
            });
        }
        if (text !== undefined && !isText(text, MAX_TEXT)) return badRequest(res, `A task can have at most ${MAX_TEXT} characters`);
        const parsedTaskTime = taskTime ? new Date(taskTime) : null;
        if (taskTime !== undefined && taskTime !== null && !isRealDate(parsedTaskTime)) {
            return res.status(400).json({ success: false, message: 'Task time must be a valid date and time' });
        }
        if (reminderTime !== undefined && reminderTime !== null && !isValidReminderTime(reminderTime)) {
            return res.status(400).json({ success: false, message: 'Reminder time must use HH:mm format' });
        }
        if (reminderTimezone !== undefined && reminderTimezone !== null && !isValidTimezone(reminderTimezone)) {
            return res.status(400).json({ success: false, message: 'Reminder timezone is invalid' });
        }
        const task = await prisma.task.findFirst({ where: { id: String(id), user: String(profileId) } });

        if (!task) {
            return res.status(404).json({
                success: false,
                message: 'Task not found'
            });
        }
        if (reminderTime && !reminderTimezone && !task.reminderTimezone) {
            return res.status(400).json({ success: false, message: 'Reminder timezone is required' });
        }

        const data = {};
        if (text !== undefined) {
            data.text = text.trim();
        }
        if (completed !== undefined) {
            data.completed = Boolean(completed);
        }
        if (taskTime !== undefined) {
            data.taskTime = parsedTaskTime || null;
            data.notificationSent = { ...DEFAULT_NOTIFICATION_SENT };
        }
        if (reminderTime !== undefined) {
            data.reminderTime = reminderTime || null;
            data.lastReminderDate = null;
        }
        if (reminderTimezone !== undefined) {
            data.reminderTimezone = reminderTimezone || null;
            data.lastReminderDate = null;
        }

        const updatedTask = shapeTask(await prisma.task.update({ where: { id: task.id }, data }));

        return res.status(200).json({
            success: true,
            message: 'Task updated successfully',
            task: updatedTask
        });
    } catch (error) {
        console.error('Error updating task:', error);
        return res.status(500).json({
            success: false,
            message: 'Internal server error'
        });
    }
};

// Delete task
exports.deleteTask = async (req, res, next) => {
    try {
        const { id } = req.params;
        const profileId = req.profile?._id;

        if (!profileId) {
            return res.status(401).json({
                success: false,
                message: 'Authentication required'
            });
        }

        const task = await prisma.task.findFirst({ where: { id: String(id), user: String(profileId) } });

        if (!task) {
            return res.status(404).json({
                success: false,
                message: 'Task not found'
            });
        }

        await prisma.task.delete({ where: { id: task.id } });

        return res.status(200).json({
            success: true,
            message: 'Task deleted successfully'
        });
    } catch (error) {
        console.error('Error deleting task:', error);
        return res.status(500).json({
            success: false,
            message: 'Internal server error'
        });
    }
};

// Delete all completed tasks
exports.deleteCompletedTasks = async (req, res, next) => {
    try {
        const profileId = req.profile?._id;

        if (!profileId) {
            return res.status(401).json({
                success: false,
                message: 'Authentication required'
            });
        }

        const result = await prisma.task.deleteMany({ where: { user: String(profileId), completed: true } });

        return res.status(200).json({
            success: true,
            message: 'Completed tasks deleted successfully',
            deletedCount: result.count
        });
    } catch (error) {
        console.error('Error deleting completed tasks:', error);
        return res.status(500).json({
            success: false,
            message: 'Internal server error'
        });
    }
};
