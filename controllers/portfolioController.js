const { prisma } = require('../utils/db');
const defaults = require('../data/portfolioDefaults');
const sendEmailNotification = require('../utils/sendEmailNotification');

const ALLOWED_ROOT_KEYS = [
  'profile',
  'social',
  'hero',
  'homeAbout',
  'skills',
  'projects',
  'homeExperience',
  'homeContact',
  'aboutPage',
  'resumePage',
  'experiences',
  'education',
  'blogs',
  'contactPage',
  'seo',
  'footerText',
];

// Only schema columns go to Prisma (Mongoose silently dropped unknown keys).
function pickPortfolio(source) {
  const data = {};
  for (const key of ALLOWED_ROOT_KEYS) {
    if (source && source[key] !== undefined) {
      data[key] = key === 'footerText' ? String(source[key] ?? '') : source[key];
    }
  }
  return data;
}

// These values become links on the page; "javascript:" there would run with the
// visitor's session (browsers ignore spaces and line breaks inside the word).
const LINK_KEYS = /^(avatarUrl|cvUrl|website|link)$/;
const isBadLink = (value) => {
  const scheme = value.replace(/[\u0000-\u0020]/g, '').match(/^([a-z][a-z0-9+.-]*):/i)?.[1];
  return Boolean(scheme) && !/^(https?|mailto|tel)$/i.test(scheme);
};
const hasBadLink = (value, key = '', social = false) => {
  if (typeof value === 'string') return (social || LINK_KEYS.test(key)) && isBadLink(value);
  if (!value || typeof value !== 'object') return false;
  return Object.entries(value).some(([name, child]) => hasBadLink(child, name, social || name === 'social'));
};

const findPortfolio = () => prisma.portfolio.findFirst({ orderBy: { createdAt: 'asc' } });

async function ensurePortfolio() {
  let doc = await findPortfolio();
  if (!doc) {
    doc = await prisma.portfolio.create({ data: pickPortfolio(defaults) });
  }
  return doc;
}

exports.getPortfolio = async (req, res, next) => {
  try {
    const doc = await ensurePortfolio();
    return res.status(200).json(doc);
  } catch (error) {
    next(error);
  }
};

exports.updatePortfolio = async (req, res, next) => {
  try {
    const payload = {};
    for (const key of ALLOWED_ROOT_KEYS) {
      if (Object.prototype.hasOwnProperty.call(req.body, key)) {
        payload[key] = req.body[key];
      }
    }

    if (hasBadLink(payload)) {
      return res.status(400).json({ message: 'Links must start with https://, http://, mailto: or /' });
    }

    let doc = await findPortfolio();
    if (!doc) {
      doc = await prisma.portfolio.create({ data: pickPortfolio({ ...defaults, ...payload }) });
      return res.status(200).json(doc);
    }

    doc = await prisma.portfolio.update({ where: { id: doc.id }, data: pickPortfolio(payload) });
    return res.status(200).json(doc);
  } catch (error) {
    next(error);
  }
};

exports.resetPortfolio = async (req, res, next) => {
  try {
    const doc = await prisma.$transaction(async (tx) => {
      await tx.portfolio.deleteMany({});
      return tx.portfolio.create({ data: pickPortfolio(defaults) });
    });
    return res.status(200).json(doc);
  } catch (error) {
    next(error);
  }
};

/**
 * Public contact form — sends mail via the configured email provider to the portfolio owner.
 * Body: { name, email, message, subject? }
 */
exports.sendContactMessage = async (req, res, next) => {
  try {
    const name = String(req.body?.name || '').trim();
    const email = String(req.body?.email || '').trim();
    const message = String(req.body?.message || '').trim();
    const subjectInput = String(req.body?.subject || '').trim();

    if (!name || !email || !message) {
      return res.status(400).json({
        success: false,
        message: 'Name, email, and message are required',
      });
    }

    // The length first: on a very long text the pattern alone takes hours.
    const emailOk = email.length <= 254 && /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email);
    if (!emailOk) {
      return res.status(400).json({
        success: false,
        message: 'Please provide a valid email address',
      });
    }

    if (message.length > 5000) {
      return res.status(400).json({
        success: false,
        message: 'Message is too long (max 5000 characters)',
      });
    }
    if (name.length > 100 || subjectInput.length > 200) {
      return res.status(400).json({
        success: false,
        message: 'Name or subject is too long',
      });
    }

    const portfolio = await findPortfolio();
    const ownerEmail =
      (process.env.SMTP_TO || '').trim() ||
      portfolio?.profile?.email ||
      (process.env.SMTP_FROM || '').trim() ||
      (process.env.SMTP_USER || '').trim();

    if (!ownerEmail) {
      return res.status(500).json({
        success: false,
        message: 'Portfolio recipient email is not configured',
      });
    }

    const subject =
      subjectInput ||
      `${portfolio?.contactPage?.mailSubjectPrefix || 'Portfolio contact'} — ${name}`;

    const text = [
      'New message from the Connect portfolio contact form',
      '',
      `Name: ${name}`,
      `Email: ${email}`,
      '',
      'Message:',
      message,
    ].join('\n');

    const html = `
      <div style="font-family:Arial,sans-serif;line-height:1.5;color:#111">
        <h2 style="margin:0 0 12px">New portfolio contact message</h2>
        <p><strong>Name:</strong> ${escapeHtml(name)}</p>
        <p><strong>Email:</strong> <a href="mailto:${escapeHtml(email)}">${escapeHtml(email)}</a></p>
        <p><strong>Message:</strong></p>
        <p style="white-space:pre-wrap;border-left:3px solid #6a77ff;padding-left:12px">${escapeHtml(message)}</p>
      </div>
    `;

    const result = await sendEmailNotification(
      ownerEmail,
      subject,
      text,
      name,
      {
        replyTo: email,
        html,
        throwOnError: true,
      }
    );

    return res.status(200).json({
      success: true,
      message: 'Message sent successfully',
      messageId: result.messageId,
    });
  } catch (error) {
    console.error('Portfolio contact mail failed:', error.message || error);
    return res.status(500).json({
      success: false,
      message:
        error.message?.includes('SMTP_USER') ||
        error.message?.includes('RESEND_API_KEY') ||
        error.message?.includes('RESEND_FROM')
          ? 'Email service is not configured on the server'
          : 'Failed to send message. Please try again later.',
    });
  }
};

function escapeHtml(value) {
  return String(value)
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}
