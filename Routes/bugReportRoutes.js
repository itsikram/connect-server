const Router = require("express").Router();
const isAuth = require("../middlewares/isAuth");
const { getAccess } = require("../controllers/bugReportersController");

Router.get("/access", isAuth, getAccess);

module.exports = Router;
