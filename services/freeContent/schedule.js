// When approved free content goes out: spread evenly between two hours of the
// day in Bangladesh, which has no summer time.
const DHAKA_MS = 6 * 60 * 60 * 1000;
const HOUR_MS = 60 * 60 * 1000;
const DAY_MS = 24 * HOUR_MS;

const whole = (value, min, max, fallback) => {
  const number = Math.floor(Number(value));
  return value === null || value === "" || !Number.isFinite(number) ? fallback : Math.min(max, Math.max(min, number));
};

const normalizeSchedule = (input = {}) => {
  const startHour = whole(input.startHour, 0, 23, 9);
  const endHour = whole(input.endHour, 1, 24, 23);
  return {
    enabled: input.enabled === true,
    postsPerDay: whole(input.postsPerDay, 1, 48, 10),
    startHour,
    endHour: endHour > startHour ? endHour : startHour + 1,
  };
};

/** The posting times of the day `now` is in, as timestamps. */
const slotsOfDay = (schedule, now) => {
  const midnight = Math.floor((now + DHAKA_MS) / DAY_MS) * DAY_MS - DHAKA_MS;
  const length = (schedule.endHour - schedule.startHour) * HOUR_MS;
  return Array.from({ length: schedule.postsPerDay }, (_, index) => midnight + schedule.startHour * HOUR_MS + Math.floor((index * length) / schedule.postsPerDay));
};

/**
 * True when a posting time has passed that nothing was posted for. After a
 * pause only the newest missed time counts, so posts never come out in a burst.
 */
const isDue = (schedule, lastPostedAt, now = Date.now()) => {
  if (!schedule.enabled) return false;
  const slots = slotsOfDay(schedule, now);
  if (now >= slots[0] + (schedule.endHour - schedule.startHour) * HOUR_MS) return false;
  const passed = slots.filter((time) => time <= now).pop();
  return passed !== undefined && (!lastPostedAt || new Date(lastPostedAt).getTime() < passed);
};

module.exports = { normalizeSchedule, slotsOfDay, isDue };
