const router = require("express").Router();
const isAuth = require("../middlewares/isAuth");
const fitness = require("../controllers/fitnessController");
const { rateLimit, byProfile } = require("../middlewares/rateLimit");
const multer = require("multer");

const imageUpload = multer({
  storage: multer.memoryStorage(),
  limits: { fileSize: 8 * 1024 * 1024, files: 1, fields: 10, fieldSize: 16 * 1024 },
  fileFilter: (_req, file, callback) => {
    callback(null, /^image\/(jpeg|png|webp|heic)$/i.test(file.mimetype));
  },
});

// Every answer costs money at the AI provider, and all people share its limit.
// Normal use is a few questions and meals a day.
const aiLimit = [
  rateLimit({ windowMs: 60 * 1000, limits: [{ max: 20, key: byProfile }], message: "That was a lot at once." }),
  rateLimit({ windowMs: 24 * 60 * 60 * 1000, limits: [{ max: 200, key: byProfile }], message: "You have used the fitness AI a lot today." }),
];

router.use(isAuth);
router.get("/profile", fitness.getProfile);
router.put("/profile", fitness.saveProfile);
router.post("/profile", fitness.saveProfile);
router.delete("/reset", fitness.resetFitness);
router.get("/dashboard", fitness.dashboard);
router.post("/coach", aiLimit, fitness.coach);
router.get("/recommendations", aiLimit, fitness.recommendations);
router.get("/meals", fitness.listMeals);
router.get("/meals/recent", fitness.recentMeals);
router.post("/meals/analyze", aiLimit, imageUpload.single("image"), fitness.analyzeMeal);
router.post("/analyze-food", aiLimit, imageUpload.single("image"), fitness.analyzeMeal);
router.post("/meals", fitness.createMeal);
router.get("/meals/:id", fitness.getMeal);
router.put("/meals/:id", fitness.updateMeal);
router.delete("/meals/:id", fitness.deleteMeal);
router.get("/weight", fitness.listWeights);
router.post("/weight", fitness.addWeight);
router.delete("/weight/:id", fitness.deleteWeight);
router.get("/daily", fitness.getDaily);
router.put("/daily", fitness.updateDaily);
router.get("/workouts", fitness.listWorkouts);
router.post("/workouts", fitness.createWorkout);
router.put("/workouts/:id", fitness.updateWorkout);
router.delete("/workouts/:id", fitness.deleteWorkout);
router.get("/progress", fitness.progress);
router.get("/reminders", fitness.listReminders);
router.post("/reminders", fitness.createReminder);
router.put("/reminders/:id", fitness.updateReminder);
router.delete("/reminders/:id", fitness.deleteReminder);

module.exports = router;
