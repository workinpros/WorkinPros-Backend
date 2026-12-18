// Email adapter — Cloudflare Email Sending via the Worker `send_email` binding (no third-party
// API key). Sends are stubbed to a console log when the binding isn't bound yet or the sending
// domain hasn't been onboarded, so local dev + pre-launch flows still work without configuration.
// Onboard the sending domain once:  wrangler email sending enable <your-domain>
// then set EMAIL_FROM to an address on that domain (Admin → API keys, or wrangler.toml [vars]).

import type { Env } from '../types'

const FROM_NAME = 'WorkinPros'

export interface EmailMessage {
  to: string
  subject: string
  text: string
  html?: string
}

export type SendEmailResult =
  | { ok: true; stubbed?: boolean; messageId?: string }
  | { ok: false; error: string; code?: string }

export async function sendEmail(env: Env, msg: EmailMessage): Promise<SendEmailResult> {
  // Not configured → fail clearly (never pretend the message was delivered).
  if (!env.EMAIL || !env.EMAIL_FROM) {
    const error = !env.EMAIL
      ? 'Email sending is not configured on this Worker (missing EMAIL binding).'
      : 'EMAIL_FROM is not set. Add a from-address in Admin → API keys (must be on an onboarded Cloudflare Email Sending domain).'
    const isProd = (env.WORKER_ENV || '').toLowerCase() === 'production'
    if (isProd) {
      console.error(`[email] NOT SENT (misconfigured) to=${msg.to} subject="${msg.subject}" — ${error}`)
    } else {
      console.log(`[email:stub] to=${msg.to} subject="${msg.subject}"\n${msg.text}`)
    }
    return { ok: false, error, code: 'E_NOT_CONFIGURED' }
  }
  try {
    const result = await env.EMAIL.send({
      to: msg.to,
      from: { email: env.EMAIL_FROM, name: FROM_NAME },
      subject: msg.subject,
      text: msg.text,
      html: msg.html ?? textToHtml(msg.text),
    })
    return { ok: true, messageId: result?.messageId }
  } catch (err: any) {
    const code = String(err?.code ?? 'unknown')
    const message = String(err?.message ?? err)
    console.error(`[email] send failed (${code})`, message)
    const hint =
      code === 'E_SENDER_NOT_VERIFIED' || code === 'E_SENDER_DOMAIN_NOT_AVAILABLE'
        ? ` Sender domain for ${env.EMAIL_FROM} is not onboarded in Cloudflare → Email Service → Email Sending.`
        : ''
    return { ok: false, error: (message || 'Email send failed') + hint, code }
  }
}

/** Fire-and-forget for notifications — never throws, never blocks the caller. Logs failures. */
export async function sendEmailBestEffort(env: Env, msg: EmailMessage): Promise<void> {
  const res = await sendEmail(env, msg)
  if (!res.ok) {
    console.error(`[email] best-effort failed to=${msg.to} subject="${msg.subject}" — ${res.error}`)
  }
}

// ── Branded HTML templates ─────────────────────────────────────────────────────
// Every email ships a branded HTML part built from its text: white header with the
// full logo lockup, white content card, red CTA buttons for links, brand footer. Email-safe
// inline styles only, plus the one hosted logo image in the header (Gabriel, Dec 3).

const BRAND_RED = '#F7001B' // logo red — every email accent (CTA buttons, header rule) matches the logo
const BRAND_DARK = '#111827'

export function brandShell(bodyHtml: string): string {
  return `<!doctype html><html><body style="margin:0;padding:0;background:#f3f4f6">
  <div style="display:none;max-height:0;overflow:hidden">WorkinPros</div>
  <table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="background:#f3f4f6;padding:28px 12px"><tr><td align="center">
    <table role="presentation" width="560" cellpadding="0" cellspacing="0" style="max-width:560px;width:100%">
      <tr><td style="background:#ffffff;border-radius:16px 16px 0 0;padding:22px 28px 18px;text-align:left;border-bottom:3px solid ${BRAND_RED}">
        <img src="https://www.workinpros.com/assets/brand/logo-workinpros-light-v4.png" width="210" height="76" alt="WorkinPros - Home Services" style="display:block;border:0">
      </td></tr>
      <tr><td style="background:#ffffff;padding:30px 28px;border-radius:0 0 16px 16px;font:400 15px/1.65 Arial,sans-serif;color:${BRAND_DARK}">
        ${bodyHtml}
      </td></tr>
      <tr><td style="padding:18px 10px;text-align:center;font:600 11.5px/1.7 Arial,sans-serif;color:#9ca3af">
        WorkinPros · Rhode Island's flat-rate home services marketplace<br>
        <a href="https://www.workinpros.com" style="color:#9ca3af">workinpros.com</a> ·
        <a href="https://www.workinpros.com/notification-preferences" style="color:#9ca3af">Notification settings</a>
      </td></tr>
    </table>
  </td></tr></table></body></html>`
}

export function escapeHtml(t: string): string {
  return t.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;')
}

function ctaButton(url: string, label = 'Open WorkinPros'): string {
  return `<div style="text-align:center;margin:22px 0"><a href="${url}" ` +
    `style="display:inline-block;background:${BRAND_RED};color:#ffffff;text-decoration:none;` +
    `font:800 15px/1 Arial,sans-serif;padding:14px 30px;border-radius:10px">${label}</a></div>` +
    `<div style="font:600 11.5px/1.6 Arial,sans-serif;color:#9ca3af;text-align:center;word-break:break-all">` +
    `Button not working? Copy this link: ${url}</div>`
}

// Text → branded body: paragraphs; a line that is ONLY a URL becomes a CTA button;
// inline URLs get linkified.
function textToHtml(text: string): string {
  const parts = escapeHtml(text).split(/\n{2,}/)
  const html = parts.map((p) => {
    const trimmed = p.trim()
    if (/^https?:\/\/\S+$/.test(trimmed)) return ctaButton(trimmed)
    const linked = trimmed
      .replace(/(https?:\/\/[^\s]+)/g, `<a href="$1" style="color:${BRAND_RED};font-weight:700">$1</a>`)
      .replace(/\n/g, '<br>')
    return `<p style="margin:0 0 14px">${linked}</p>`
  }).join('')
  return brandShell(html)
}

// Big-numerals verification code (signup + 2FA sign-in codes).
export function codeEmailMessage(to: string, code: string, intro: string): EmailMessage {
  const text = `${intro}\n\nYour WorkinPros verification code is: ${code}\n\n` +
    `It expires in 10 minutes. If you didn't request this, you can ignore this email.`
  const html = brandShell(
    `<p style="margin:0 0 18px">${escapeHtml(intro)}</p>` +
    `<div style="text-align:center;margin:8px 0 18px">` +
    `<span style="display:inline-block;background:#f3f4f6;border:1px solid #e5e7eb;border-radius:12px;` +
    `padding:16px 28px;font:900 32px/1 'Courier New',monospace;letter-spacing:10px;color:${BRAND_DARK}">${escapeHtml(code)}</span></div>` +
    `<p style="margin:0;font:600 12.5px/1.6 Arial,sans-serif;color:#9ca3af;text-align:center">` +
    `This code expires in 10 minutes. If you didn't request it, you can safely ignore this email.</p>`,
  )
  return { to, subject: `${code} is your WorkinPros verification code`, text, html }
}

// Branded notification email: heading, body paragraphs, one CTA button.
export function actionEmail(
  to: string, subject: string, heading: string, body: string,
  ctaLabel?: string, ctaUrl?: string,
): EmailMessage {
  const text = `${heading ? heading + '\n\n' : ''}${body}${ctaUrl ? `\n\n${ctaUrl}` : ''}`
  const paragraphs = body.split(/\n{2,}/).map((p) =>
    `<p style="margin:0 0 14px">${escapeHtml(p).replace(/\n/g, '<br>')}</p>`).join('')
  const html = brandShell(
    (heading ? `<h1 style="margin:0 0 12px;font:900 19px/1.35 Arial,sans-serif">${escapeHtml(heading)}</h1>` : '') +
    paragraphs +
    (ctaUrl ? ctaButton(ctaUrl, ctaLabel || 'Open WorkinPros') : ''),
  )
  return { to, subject, text, html }
}

// Convenience builders ─────────────────────────────────────────────────────────

export function verifyEmailMessage(to: string, link: string): EmailMessage {
  return {
    to,
    subject: 'Verify your WorkinPros email',
    text: `Welcome to WorkinPros! Verify your email:\n${link}\n\nThis link expires in 24 hours.`,
    html: brandShell(
      `<h1 style="margin:0 0 10px;font:900 20px/1.3 Arial,sans-serif">Welcome to WorkinPros! 🎉</h1>` +
      `<p style="margin:0 0 6px">One quick step — confirm this email address so we know it's really you.</p>` +
      ctaButton(link, 'Verify my email') +
      `<p style="margin:14px 0 0;font:600 12.5px/1.6 Arial,sans-serif;color:#9ca3af">This link expires in 24 hours.</p>`,
    ),
  }
}

export function resetPasswordMessage(to: string, link: string): EmailMessage {
  return {
    to,
    subject: 'Reset your WorkinPros password',
    text: `Reset your password:\n${link}\n\nOn iPhone or Android with the WorkinPros app, this link opens the app so you can choose a new password there. Otherwise it opens in your browser.\n\nThis link expires in 1 hour. If you didn't request this, ignore it.`,
    html: brandShell(
      `<h1 style="margin:0 0 10px;font:900 20px/1.3 Arial,sans-serif">Reset your password</h1>` +
      `<p style="margin:0 0 6px">Someone (hopefully you) asked to reset the password on your WorkinPros account.</p>` +
      ctaButton(link, 'Choose a new password') +
      `<p style="margin:14px 0 0;font:600 12.5px/1.6 Arial,sans-serif;color:#9ca3af">On iPhone or Android with the WorkinPros app, this link opens the app. ` +
      `This link expires in 1 hour. If you didn't request it, you can safely ignore this email — your password won't change.</p>`,
    ),
  }
}

export function signupRecoveryMessage(to: string, link: string): EmailMessage {
  return {
    to,
    subject: 'Finish your WorkinPros signup',
    text: `Your payment went through — finish creating your WorkinPros account here (you will not be asked to pay again):\n${link}\n\nThis link expires in 24 hours and can be used once. If you didn't request this, ignore it.`,
    html: brandShell(
      `<h1 style="margin:0 0 10px;font:900 20px/1.3 Arial,sans-serif">Finish your signup</h1>` +
      `<p style="margin:0 0 6px">Your payment went through — one last step creates your account. You won't be asked to pay again.</p>` +
      ctaButton(link, 'Finish my signup') +
      `<p style="margin:14px 0 0;font:600 12.5px/1.6 Arial,sans-serif;color:#9ca3af">This link expires in 24 hours and can be used once. If you didn't request it, you can safely ignore this email.</p>`,
    ),
  }
}
