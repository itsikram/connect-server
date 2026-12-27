// Checks shared by the personal tools (notes, tasks, habits, flashcards,
// calendar, fitness): everything a client sends has a type and a size, and one
// person cannot store without end. The limits are far above normal use.
const { Prisma, prisma } = require("./db");

/** True for a text of at most `max` characters. */
const isText = (value, max) => typeof value === "string" && value.length <= max;

/** A date the database can store and a person can mean; false for an invalid one. */
const isRealDate = (date) => date instanceof Date && date.getFullYear() >= 1900 && date.getFullYear() <= 2200;

const badRequest = (res, message) => res.status(400).json({ success: false, message });

/** How many rows of a table one person has, and how many bytes one column of them takes. */
const storedSize = async (table, column, profileId) => {
  const [row] = await prisma.$queryRaw`
    SELECT COUNT(*) AS amount, COALESCE(SUM(LENGTH(${Prisma.raw(column)})), 0) AS bytes
    FROM ${Prisma.raw(table)} WHERE user = ${String(profileId)}`;
  return { rows: Number(row.amount), bytes: Number(row.bytes) };
};

module.exports = { isText, isRealDate, badRequest, storedSize };
