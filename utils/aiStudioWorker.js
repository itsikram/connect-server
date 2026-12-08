// Finishes HeyGen renders for Admin → AI Content Studio even when no admin has
// the page open, and fails jobs that a restart cut off.
const { tick } = require("../services/aiStudioService");

let interval = null;
let busy = false;

const startAiStudioWorker = () => {
  if (interval) return;
  const run = async () => {
    if (busy) return;
    busy = true;
    try {
      await tick();
    } catch (error) {
      console.warn("[ai-studio] worker tick failed:", error?.message || error);
    } finally {
      busy = false;
    }
  };
  interval = setInterval(run, 60 * 1000);
  if (typeof interval.unref === "function") interval.unref();
  // First run after start-up work has settled
  setTimeout(run, 30 * 1000).unref?.();
};

module.exports = { startAiStudioWorker };
