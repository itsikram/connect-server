const { prisma, isValidId } = require("../utils/db");
const list = require("../utils/bugReporters");

const PERSON = { id: true, username: true, fullName: true, displayName: true, nickname: true, profilePic: true };

const people = async () => {
  const ids = await list.allowedIds();
  const found = ids.length ? await prisma.profile.findMany({ where: { id: { in: ids } }, select: PERSON }) : [];
  return ids.map((id) => found.find((person) => String(person.id) === id)).filter(Boolean);
};

/** GET /api/bug-reports/access: does the signed-in person get the bug button? */
exports.getAccess = async (req, res, next) => {
  try {
    res.set("Cache-Control", "no-store");
    return res.json({ allowed: await list.isAllowed(req.profile?.id) });
  } catch (error) {
    return next(error);
  }
};

exports.listPeople = async (_req, res, next) => {
  try {
    res.set("Cache-Control", "no-store");
    return res.json({ people: await people() });
  } catch (error) {
    return next(error);
  }
};

/** PUT adds the person, DELETE takes them off. Both answer with the new list. */
exports.changePerson = async (req, res, next) => {
  try {
    const id = String(req.params.id || "");
    if (!isValidId(id)) return res.status(400).json({ message: "This is not a profile" });
    const add = req.method === "PUT";
    if (add && !(await prisma.profile.findUnique({ where: { id }, select: { id: true } }))) {
      return res.status(404).json({ message: "This profile does not exist" });
    }
    await list.setAllowed(id, add);
    return res.json({ people: await people() });
  } catch (error) {
    return next(error);
  }
};
