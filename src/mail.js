'use strict';
const nodemailer = require('nodemailer');

let transport = null;
if (process.env.SMTP_HOST && process.env.SMTP_PASS) {
  transport = nodemailer.createTransport({
    host: process.env.SMTP_HOST,
    port: Number(process.env.SMTP_PORT || 587),
    secure: Number(process.env.SMTP_PORT) === 465,
    auth: process.env.SMTP_USER ? { user: process.env.SMTP_USER, pass: process.env.SMTP_PASS } : undefined,
  });
}

function mailEnabled() { return !!transport; }

async function sendMail({ to, subject, text }) {
  if (!transport) return { skipped: true, reason: 'SMTP not configured' };
  const unsubscribe = process.env.UNSUBSCRIBE_EMAIL
    ? `\n\n—\nTo stop receiving these emails, reply with "unsubscribe" or write to ${process.env.UNSUBSCRIBE_EMAIL}.`
    : '';
  const info = await transport.sendMail({
    from: process.env.MAIL_FROM || process.env.SMTP_USER,
    replyTo: process.env.MAIL_REPLY_TO || undefined,
    to, subject, text: text + unsubscribe,
    headers: process.env.UNSUBSCRIBE_EMAIL ? { 'List-Unsubscribe': `<mailto:${process.env.UNSUBSCRIBE_EMAIL}?subject=unsubscribe>` } : {},
  });
  return { sent: true, id: info.messageId };
}

module.exports = { sendMail, mailEnabled };
