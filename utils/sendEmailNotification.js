const nodemailer = require('nodemailer');
const dns = require('dns');

// Prefer IPv4 when Node resolves hosts (helps Gmail SMTP)
try {
  dns.setDefaultResultOrder('ipv4first');
} catch {
  /* older Node */
}

let transporter = null;
let transporterPromise = null;
let transporterKey = '';

function getEmailProvider() {
  const configuredProvider = (process.env.EMAIL_PROVIDER || '').trim().toLowerCase();
  if (configuredProvider) return configuredProvider;
  return process.env.RESEND_API_KEY ? 'resend' : 'smtp';
}

function getSmtpCredentials() {
  const user = (process.env.SMTP_USER || '').trim();
  // Gmail app passwords are often copied with spaces — strip them
  const pass = (process.env.SMTP_PASS || '').trim().replace(/\s+/g, '');
  return { user, pass };
}

/**
 * The sender name is what a person called themselves (profile, contact form).
 * Quotes, brackets, @ and line breaks would let them put another address into
 * the From line. Bangla names join letters with U+200C / U+200D: those stay.
 */
function cleanSenderName(name) {
  const clean = String(name ?? '')
    .replace(/["<>@\\\p{Cc}\u2028\u2029\u202A-\u202E\u2066-\u2069]+/gu, ' ')
    .replace(/ +/g, ' ')
    .trim();
  return [...clean].slice(0, 60).join('').trim();
}

function getFromAddress(senderName) {
  const fromName = senderName || process.env.SMTP_FROM_NAME || 'Connect';
  const fromAddress = (
    process.env.SMTP_FROM ||
    process.env.RESEND_FROM ||
    process.env.SMTP_USER ||
    ''
  ).trim();
  return { fromName, fromAddress };
}

function getResendFrom(senderName) {
  const configuredFrom = (process.env.RESEND_FROM || '').trim();
  if (!configuredFrom) {
    throw new Error('Resend is not configured. Set RESEND_FROM.');
  }

  // RESEND_FROM may already contain a display name, e.g. "Connect <mail@example.com>".
  if (configuredFrom.includes('<')) return configuredFrom;
  return `"${senderName || 'Connect'}" <${configuredFrom}>`;
}

async function resolveSmtpHost(host) {
  if (process.env.SMTP_FORCE_IPV4 === 'false') return host;

  const addresses = await dns.promises.resolve4(host);
  if (!addresses.length) {
    throw new Error(`No IPv4 address found for SMTP host ${host}`);
  }

  return addresses[0];
}

async function buildTransportOptions(port, secure) {
  const { user, pass } = getSmtpCredentials();
  const host = (process.env.SMTP_HOST || 'smtp.gmail.com').trim();
  const connectionHost = await resolveSmtpHost(host);

  return {
    host: connectionHost,
    port,
    secure,
    auth: { user, pass },
    family: 4,
    connectionTimeout: Number(process.env.SMTP_CONNECTION_TIMEOUT) || 20000,
    greetingTimeout: Number(process.env.SMTP_GREETING_TIMEOUT) || 15000,
    socketTimeout: Number(process.env.SMTP_SOCKET_TIMEOUT) || 30000,
    tls: {
      servername: host,
      minVersion: 'TLSv1.2',
    },
    ...(secure ? {} : { requireTLS: true }),
  };
}

function getCandidateConfigs() {
  const preferredPort = Number(process.env.SMTP_PORT) || 587;
  const preferredSecure =
    process.env.SMTP_SECURE === 'true' ||
    (process.env.SMTP_SECURE !== 'false' && preferredPort === 465);

  const candidates = [{ port: preferredPort, secure: preferredSecure }];

  if (preferredPort === 465) {
    candidates.push({ port: 587, secure: false });
  } else {
    candidates.push({ port: 465, secure: true });
  }

  const seen = new Set();
  return candidates.filter((c) => {
    if (seen.has(c.port)) return false;
    seen.add(c.port);
    return true;
  });
}

async function createWorkingTransporter() {
  const { user, pass } = getSmtpCredentials();
  if (!user || !pass) {
    throw new Error('SMTP is not configured. Set SMTP_USER and SMTP_PASS.');
  }

  const candidates = getCandidateConfigs();
  const errors = [];

  for (const candidate of candidates) {
    let options;
    let transport;
    try {
      options = await buildTransportOptions(candidate.port, candidate.secure);
      transport = nodemailer.createTransport(options);
      console.log(
        `SMTP: verifying ${options.tls.servername}:${options.port} via ${options.host} (secure=${options.secure}, family=4)...`
      );
      await transport.verify();
      console.log(`SMTP: connected via ${options.tls.servername}:${options.port} (${options.host})`);
      transporterKey = `${options.tls.servername}:${options.port}:${options.secure}`;
      return transport;
    } catch (err) {
      const msg = err.message || String(err);
      const endpoint = options
        ? `${options.tls.servername}:${options.port} via ${options.host}`
        : `port ${candidate.port}`;
      console.warn(`SMTP: ${endpoint} failed — ${msg}`);
      errors.push(`${candidate.port}: ${msg}`);
      if (transport) transport.close();
    }
  }

  throw new Error(`SMTP connection failed on all ports. Last errors: ${errors.join(' | ')}.`);
}

async function getTransporter() {
  if (transporter) return transporter;
  if (!transporterPromise) {
    transporterPromise = createWorkingTransporter()
      .then((workingTransporter) => {
        transporter = workingTransporter;
        return workingTransporter;
      })
      .finally(() => {
        transporterPromise = null;
      });
  }
  return transporterPromise;
}

function resetTransporter() {
  if (transporter) {
    try {
      transporter.close();
    } catch {
      /* ignore */
    }
  }
  transporter = null;
  transporterPromise = null;
  transporterKey = '';
}

async function sendViaResend({ email, subject, message, senderName, options }) {
  const apiKey = (process.env.RESEND_API_KEY || '').trim();
  if (!apiKey) {
    throw new Error('Resend is not configured. Set RESEND_API_KEY.');
  }

  const payload = {
    from: getResendFrom(senderName),
    to: [email],
    subject: subject || `New message from ${senderName || 'Connect'} On Connect`,
    text: message,
    ...(options.html ? { html: options.html } : {}),
    ...(options.replyTo ? { reply_to: options.replyTo } : {}),
  };

  const response = await fetch('https://api.resend.com/emails', {
    method: 'POST',
    headers: {
      Authorization: `Bearer ${apiKey}`,
      'Content-Type': 'application/json',
    },
    body: JSON.stringify(payload),
  });

  const responseText = await response.text();
  let responseBody = {};
  if (responseText) {
    try {
      responseBody = JSON.parse(responseText);
    } catch {
      responseBody = { message: responseText };
    }
  }

  if (!response.ok) {
    const detail = responseBody.message || responseBody.error || `HTTP ${response.status}`;
    throw new Error(`Resend API request failed (${response.status}): ${detail}`);
  }

  if (!responseBody.id) {
    throw new Error('Resend API returned no email id.');
  }

  console.log(`Mail sent successfully via Resend: ${responseBody.id}`);
  return { success: true, messageId: responseBody.id, provider: 'resend' };
}

/**
 * Send an email via the configured provider (Resend API or SMTP).
 * @param {string} email - Recipient address
 * @param {string|null} subject - Email subject (optional)
 * @param {string} message - Plain-text body
 * @param {string} sender - Display name used in From / default subject
 * @param {{ replyTo?: string, html?: string, throwOnError?: boolean }} [options]
 * @returns {Promise<{ success: boolean, messageId?: string, error?: any, provider?: string }>}
 */
let sendEmailNotification = async (email, subject = null, message, sender, options = {}) => {
  const senderName = cleanSenderName(sender);
  subject = subject && String(subject).replace(/\s+/g, ' ').slice(0, 250);
  if (!email) {
    console.error('Error sending mail: missing recipient email');
    if (options.throwOnError) throw new Error('Missing recipient email');
    return { success: false, error: 'Missing recipient email' };
  }

  try {
    if (getEmailProvider() === 'resend') {
      return await sendViaResend({ email, subject, message, senderName, options });
    }

    const mailTransport = await getTransporter();
    const { fromName, fromAddress } = getFromAddress(senderName);

    if (!fromAddress) {
      throw new Error('SMTP_FROM or SMTP_USER must be set');
    }

    const info = await mailTransport.sendMail({
      from: `"${fromName}" <${fromAddress}>`,
      to: email,
      subject: subject || `New message from ${senderName || 'Connect'} On Connect`,
      text: message,
      ...(options.html ? { html: options.html } : {}),
      ...(options.replyTo ? { replyTo: options.replyTo } : {}),
    });

    console.log(`Mail sent successfully via SMTP (${transporterKey}):`, info.messageId);
    return { success: true, messageId: info.messageId, provider: 'smtp' };
  } catch (err) {
    const detail = err.message || err;
    console.error('Error sending mail:', detail);
    resetTransporter();
    if (options.throwOnError) {
      const wrapped = new Error(typeof detail === 'string' ? detail : JSON.stringify(detail));
      throw wrapped;
    }
    return { success: false, error: detail };
  }
};

module.exports = sendEmailNotification;
