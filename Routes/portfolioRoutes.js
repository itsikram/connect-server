const Router = require('express').Router();
const { emailLimit } = require('../middlewares/rateLimit');
const {
  getPortfolio,
  updatePortfolio,
  resetPortfolio,
  sendContactMessage,
} = require('../controllers/portfolioController');
const isAdminRole = require('../middlewares/isAdminRole');

// Public — used by the web portfolio
Router.get('/', getPortfolio);
Router.post('/contact', emailLimit(), sendContactMessage);

// Admin-only mutations
Router.put('/', isAdminRole, updatePortfolio);
Router.post('/reset', isAdminRole, resetPortfolio);

module.exports = Router;
