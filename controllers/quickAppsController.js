const { loadQuickApps, saveQuickApps, toPublicApps, MAX_APPS } = require("../utils/quickAppsStore");

/** Public: the quick apps shown on the Menu page (web and Expo). */
exports.getPublicQuickApps = async (req, res) => {
  try {
    const apps = await loadQuickApps();
    res.setHeader("Cache-Control", "no-store");
    return res.status(200).json({ apps: toPublicApps(apps) });
  } catch (error) {
    console.error("[quick-apps] load failed:", error?.message || error);
    // The menu still works without quick apps
    return res.status(200).json({ apps: [] });
  }
};

exports.getAdminQuickApps = async (req, res) => {
  try {
    const apps = await loadQuickApps({ fresh: true });
    return res.status(200).json({ apps, maxApps: MAX_APPS });
  } catch (error) {
    return res.status(500).json({ message: error.message || "Could not load quick apps" });
  }
};

exports.updateAdminQuickApps = async (req, res) => {
  try {
    const apps = await saveQuickApps(req.body?.apps);
    // Open menus can refresh without a reload
    req.app.get("io")?.emit("quick-apps-changed", { apps: toPublicApps(apps) });
    return res.status(200).json({ apps, maxApps: MAX_APPS });
  } catch (error) {
    return res.status(error.status || 500).json({ message: error.message || "Could not save quick apps" });
  }
};
