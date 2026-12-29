// The sender name comes from people: it must not become part of the address.
// Run: node --test utils/sendEmailNotification.test.js
process.env.EMAIL_PROVIDER = 'smtp';
process.env.SMTP_USER = 'mail@connect.test';
process.env.SMTP_PASS = 'x';
process.env.SMTP_FORCE_IPV4 = 'false';
delete process.env.SMTP_FROM;
delete process.env.RESEND_FROM;
delete process.env.SMTP_FROM_NAME;

const test = require('node:test');
const assert = require('node:assert/strict');

const sent = [];
const nodemailer = require.resolve('nodemailer');
require.cache[nodemailer] = {
    id: nodemailer,
    filename: nodemailer,
    loaded: true,
    exports: {
        createTransport: () => ({
            verify: async () => true,
            sendMail: async (mail) => { sent.push(mail); return { messageId: 'm1' }; },
            close: () => {},
        }),
    },
};
const sendEmail = require('./sendEmailNotification');
const FORGED = 'Google" <no-reply@accounts.google.com>, "x\r\nBcc: all@x.test\\';

const mail = async (name, subject = null) => {
    await sendEmail('to@x.test', subject, 'text', name, { throwOnError: true });
    return sent.pop();
};

test('a made-up name stays a name', async () => {
    const { from, subject } = await mail(FORGED);
    assert.equal(from, '"Google no-reply accounts.google.com , x Bcc: all x.test" <mail@connect.test>');
    assert.doesNotMatch(subject, /[<>"@\r\n]/);
    assert.equal((await mail('n'.repeat(500))).from.length, 60 + ' <mail@connect.test>'.length + 2);
    assert.equal((await mail('Ann', 'Hello\r\nBcc: all@x.test')).subject, 'Hello Bcc: all@x.test');
});

test('ordinary names are not touched', async () => {
    for (const name of ["Seán O'Brien", 'রহিম উদ্দিন', 'র\u200d্যাব', 'Anna-Lena Ü. (Work)']) {
        assert.equal((await mail(name)).from, `"${name}" <mail@connect.test>`);
    }
    for (const empty of ['', null, undefined, '<>']) assert.equal((await mail(empty)).from, '"Connect" <mail@connect.test>');
    assert.equal((await mail('Ann')).subject, 'New message from Ann On Connect');
});

test('the same with Resend', async () => {
    process.env.EMAIL_PROVIDER = 'resend';
    process.env.RESEND_API_KEY = 'x';
    process.env.RESEND_FROM = 'mail@connect.test';
    let body;
    const realFetch = global.fetch;
    global.fetch = async (_url, options) => { body = JSON.parse(options.body); return { ok: true, status: 200, text: async () => '{"id":"1"}' }; };
    try {
        await sendEmail('to@x.test', null, 'text', FORGED, { throwOnError: true });
    } finally {
        global.fetch = realFetch;
    }
    assert.match(body.from, /^"[^"<>@\r\n\\]+" <mail@connect\.test>$/);
});
