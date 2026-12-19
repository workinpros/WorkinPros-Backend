// createNotification() — single entry point for raising a notification. Writes the in-app
// row when the user's In-app preference allows it; fans out to email per the preference
// matrix (module 9). Native apps also get Expo push when a device token is registered.
// Browser desktop notifications are raised client-side (poll.js).

import type { Env } from '../types'
import {
  uuid, getUserById, getNotificationPreferences, getAppConfig, listAdminEmails, countUnreadNotifications,
  getProjectById, getQuoteById, getQuickJobById, getBidById, getBookingById,
  getConversation, getProProfile,
} from '../db/queries'
import { sendEmail, actionEmail } from './email'
import { languageOfPrefs, localizedText, type KnownLang } from './messageCatalog'
import { sendExpoPush } from './push'
import { log } from './log'
import { expirationEmailCopy } from './junkIt'

// ── Admin alert emails ──
// The admin portal (API Keys tab → "Admin notification emails") configures which
// addresses receive platform alerts and which event types each one gets. Stored in
// app_config as JSON: [{ email, types: { new_user: true, verification: true, … } }].
// With nothing configured, every admin ACCOUNT's email gets everything (the
// original behavior), so alerts can never silently vanish.

export const ADMIN_NOTIFY_TYPES = [
  { key: 'new_user', label: 'New user signups' },
  { key: 'verification', label: 'Pro & realtor verification requests' },
  { key: 'custom_service', label: 'Custom service proposals' },
  { key: 'report', label: 'User reports & moderation' },
  { key: 'payment_claim', label: 'Payment claims & refund requests' },
  { key: 'supply_shortage', label: 'Marketplace supply shortages (zero-match projects)' },
] as const
export type AdminNotifyType = typeof ADMIN_NOTIFY_TYPES[number]['key']
export const ADMIN_NOTIFY_CONFIG_KEY = 'admin_notify_emails'

export async function adminNotifyRecipients(db: D1Database, type: AdminNotifyType): Promise<string[]> {
  try {
    const raw = await getAppConfig(db, ADMIN_NOTIFY_CONFIG_KEY)
    if (raw) {
      const list = JSON.parse(raw)
      if (Array.isArray(list) && list.length) {
        return list
          .filter((e: any) => e && typeof e.email === 'string' &&
            (!e.types || e.types[type] !== false))
          .map((e: any) => e.email)
      }
    }
  } catch { /* fall through to admin accounts */ }
  return listAdminEmails(db)
}

// Fire-and-forget admin alert: one email per subscribed address, never throws.
export async function alertAdmins(
  env: Env, type: AdminNotifyType, subject: string, text: string,
): Promise<void> {
  try {
    for (const to of await adminNotifyRecipients(env.DB, type)) {
      await sendEmail(env, { to, subject, text })
    }
  } catch (err) {
    console.error('[alertAdmins]', err)
  }
}

export type NotificationType =
  | 'quote_received' | 'quote_accepted' | 'quote_declined'
  | 'quick_job_bid' | 'quick_job_awarded' | 'quick_job_reopened' | 'new_quick_job'
  | 'booking_confirmed' | 'booking_rescheduled' | 'job_marked_finished' | 'booking_completed' | 'booking_cancelled'
  | 'review_request' | 'review_received' | 'message_received' | 'realtor_lead' | 'deadline_reminder'
  | 'appointment_proposed' | 'appointment_accepted' | 'appointment_countered'
  | 'verification_approved' | 'verification_denied' | 'price_change'
  | 'payout_captured' | 'payment_failed'
  | 'subscription_cancelling' | 'subscription_ended' | 'plan_switched' | 'affiliate_payout_sent'
  | 'affiliate_commission_earned' | 'affiliate_commission_available'
  | 'payout_needs_onboarding' | 'payment_refunded' | 'payment_offline'
  | 'payment_claim_submitted' | 'payment_claim_refunded' | 'payment_claim_denied'
  | 'preferred_project' | 'new_project' | 'lead_response_reminder' | 'no_quotes_reminder'
  | 'chat_payment_received' | 'chat_payment_requested'
  | 'realtor_consult_request' | 'realtor_consult_accepted' | 'realtor_consult_declined'
  | 'realtor_consult_cancelled' | 'realtor_consult_reminder'
  | 'junk_it_posted' | 'junk_it_accepted' | 'junk_it_expired' | 'junk_it_cancelled' | 'junk_it_completed'
  | 'junk_it_interest' | 'junk_it_chosen' | 'junk_it_not_chosen'
  | 'junk_it_bid' | 'junk_it_bid_updated'
  | 'junk_it_offer' | 'junk_it_offer_accepted' | 'junk_it_offer_declined' | 'junk_it_price_updated'
  | 'junk_it_new_job'
  | 'invoice_received' | 'invoice_payment_reported' | 'invoice_paid' | 'invoice_reminder' | 'invoice_cancelled'
  | 'job_reminder' | 'booking_auto_close_warning' | 'quote_withdrawn' | 'project_cancelled' | 'project_reopened'
  | 'project_expiring_soon' | 'project_expired'
  | 'estimate_received' | 'estimate_accepted' | 'estimate_declined'

// Human-readable summaries for the email/SMS channels.
const SUMMARY: Record<string, string> = {
  quote_received: 'You received a new quote on your project.',
  quote_accepted: 'Your quote was accepted — you have a new booking!',
  quote_declined: 'A property owner declined your quote.',
  quick_job_bid: 'A pro sent a price on your Quick Job.',
  quick_job_awarded: 'You won a Quick Job — booking confirmed!',
  quick_job_reopened: 'A Quick Job you bid on is open again — send your price.',
  new_quick_job: 'A new Quick Job in your service category was just posted near you.',
  new_project: 'A new project matching your trades was just posted in your service area.',
  lead_response_reminder: 'A matched lead is still open — quote soon before another pro wins it.',
  booking_confirmed: 'Your booking is confirmed.',
  job_reminder: 'Reminder: you have a job coming up.',
  booking_auto_close_warning: 'Your pro marked this job finished a while ago. If the work is done, please confirm it -- otherwise this booking will close on its own soon.',
  quote_withdrawn: 'A pro withdrew their quote on your project.',
  project_cancelled: 'A project you quoted was cancelled by the homeowner.',
  project_reopened: 'A project you quoted is open again after a cancellation.',
  project_expiring_soon: 'Your project is about to expire — it stops taking new quotes 30 days after posting.',
  project_expired: 'Your project has expired and no longer takes new quotes. You can post it again anytime.',
  booking_rescheduled: 'A booking was rescheduled.',
  job_marked_finished: 'Your pro marked the job finished — confirm to close it out.',
  booking_completed: 'A job was marked complete.',
  booking_cancelled: 'A booking was cancelled.',
  review_request: 'Leave a review for your recent job.',
  review_received: 'You received a new review for a recent job.',
  message_received: 'You have a new message.',
  appointment_proposed: 'A new appointment time was proposed in your chat.',
  appointment_accepted: 'Your appointment time was accepted.',
  appointment_countered: 'A different appointment time was suggested in your chat.',
  realtor_lead: 'You received a new lead from your profile.',
  deadline_reminder: 'A closing deadline is coming up.',
  verification_approved: 'Your profile badge is live.',
  verification_denied: 'Your verification needs attention.',
  price_change: 'Your subscription price is changing starting next billing cycle.',
  payout_captured: 'Payout for a completed job was sent to your account.',
  payment_failed: 'Your WorkinPros subscription payment failed. Update your payment method in Billing to keep your plan active.',
  subscription_cancelling: 'Your WorkinPros subscription is set to cancel at the end of the current billing period. You keep full access until then, and you can restart anytime in Billing.',
  subscription_ended: 'Your WorkinPros subscription has ended. You can restart your plan anytime in Billing.',
  plan_switched: 'Your WorkinPros plan switch has landed — your new plan is now active.',
  affiliate_payout_sent: 'Your affiliate payout was sent to your payout account.',
  affiliate_commission_earned: 'You earned an affiliate commission from a referred pro.',
  affiliate_commission_available: 'Your affiliate commissions are now available to withdraw.',
  payout_needs_onboarding: 'Add your payment links in Settings → Linked payments so clients can pay you in Messages.',
  payment_refunded: 'Your payment for a cancelled booking was refunded.',
  payment_offline: 'The property owner chose to pay in person for a booked job.',
  payment_claim_submitted: 'Your payment claim was submitted — our team will review it.',
  payment_claim_refunded: 'Your payment claim was approved — funds were refunded to your account.',
  payment_claim_denied: 'Your payment claim was reviewed and not approved.',
  preferred_project: 'A realtor who saved you as a preferred contractor posted a new project.',
  no_quotes_reminder: 'Your project has been open 24 hours with no quotes yet — consider adjusting the budget or details.',
  chat_payment_received: 'A client marked a payment to you in Messages.',
  chat_payment_requested: 'Your pro requested a payment — open Messages to pay.',
  realtor_consult_request: 'Someone sent you a request.',
  realtor_consult_accepted: 'Your request was accepted.',
  realtor_consult_declined: 'Your request was declined.',
  realtor_consult_cancelled: 'A request was cancelled.',
  realtor_consult_reminder: 'You have a consultation coming up.',
  junk_it_posted: 'Your Junk It request is now live.',
  junk_it_accepted: 'Your Junk It request has been accepted.',
  junk_it_expired: 'Your Junk It request has expired.',
  junk_it_cancelled: 'Your Junk It request was cancelled.',
  junk_it_completed: 'A Junk It job was marked complete.',
  junk_it_interest: 'A pro is interested in your Junk It request. Message them, then choose who gets the job.',
  junk_it_bid: 'A pro sent a price on your Junk It request. Compare the bids and pick your pro.',
  junk_it_new_job: 'A homeowner posted a junk removal request near you. View photos and place your bid.',
  invoice_received: 'You received a new invoice. Open it to see the total and due date.',
  invoice_payment_reported: 'Your customer says they paid an invoice. Confirm the payment to mark it Paid.',
  invoice_paid: 'An invoice was marked Paid.',
  invoice_reminder: 'Reminder: an invoice is still unpaid. Open it to see the total and due date.',
  invoice_cancelled: 'An invoice was cancelled by the pro.',
  estimate_received: 'You received a new estimate. Open it to view it and accept or decline.',
  estimate_accepted: 'Your estimate was accepted.',
  estimate_declined: 'Your estimate was declined.',
  junk_it_bid_updated: 'A pro changed their price on your Junk It request.',
  junk_it_offer: 'Someone sent a price offer on a Junk It job. Open the chat to answer it.',
  junk_it_offer_accepted: 'Your Junk It offer was accepted — the price is locked in.',
  junk_it_offer_declined: 'A Junk It offer was declined.',
  junk_it_price_updated: 'The homeowner approved your new Junk It price.',
  junk_it_chosen: 'You were chosen for a Junk It job.',
  junk_it_not_chosen: 'The homeowner chose another pro for a Junk It job.',
}

export function summaryFor(type: string, payload: Record<string, unknown> = {}, lang: KnownLang = 'en'): string {
  if (type === 'project_expiring_soon') {
    // #135: the warning carries the real days left, so say it plainly.
    const d = typeof payload.days_left === 'number' ? payload.days_left : null
    const when = d == null ? 'in a few days' : d <= 0 ? 'today' : d === 1 ? 'tomorrow' : `in ${d} days`
    return `Your project expires ${when} — it stops taking new quotes 30 days after posting. You can always post it again.`
  }
  if (type === 'job_reminder') {
    // p449 (audit C16/126): a reminder must read like a reminder on
    // email, SMS, and push alike -- never 'Booking confirmed'.
    const when = typeof payload.scheduled_at === 'string' ? payload.scheduled_at.slice(0, 10) : ''
    const title = typeof payload.title === 'string' && payload.title.trim() ? payload.title.trim() : 'your job'
    return payload.reason === 'day_of_reminder'
      ? `Reminder: ${title} is scheduled for today${when ? ` (${when})` : ''}.`
      : `Reminder: ${title} is coming up${when ? ` on ${when}` : ''}.`
  }
  if (type === 'message_received') {
    const sender = typeof payload.sender_name === 'string' ? payload.sender_name.trim() : ''
    return sender ? `${sender} sent you a message.` : 'You have a new message.'
  }
  if (type === 'review_request' && payload.published) {
    return 'A review from your recent job is now live.'
  }
  if (type === 'quote_accepted') {
    const owner = typeof payload.owner_name === 'string' ? payload.owner_name.trim() : ''
    return owner
      ? `${owner} accepted your quote — message them to coordinate the job.`
      : SUMMARY.quote_accepted
  }
  if (type === 'price_change' && typeof payload.new_price_cents === 'number') {
    const money = (c: number) => '$' + (c / 100).toFixed(2)
    const from = typeof payload.old_price_cents === 'number' ? ` (was ${money(payload.old_price_cents as number)})` : ''
    const per = payload.interval === 'year' ? 'year' : 'month'
    return `The price of your WorkinPros subscription is changing: starting with your next billing cycle you'll be charged ${money(payload.new_price_cents as number)}/${per}${from}. No action is needed — your card on file will be charged the new amount automatically. You can cancel anytime from Billing.`
  }
  if (type === 'junk_it_new_job') {
    const d = typeof payload.distance_mi === 'number' ? Math.round(payload.distance_mi) : null
    if (d != null && d > 1) return `A homeowner posted a junk removal request ${d} miles away. View photos and place your bid.`
    if (d === 1) return 'A homeowner posted a junk removal request 1 mile away. View photos and place your bid.'
    return 'A homeowner posted a junk removal request near you. View photos and place your bid.'
  }
  if (type === 'new_project') {
    const cat = typeof payload.category === 'string' && payload.category.trim()
      ? payload.category.trim()
      : 'project'
    const area = typeof payload.area === 'string' && payload.area.trim()
      ? payload.area.trim()
      : 'your area'
    return `New ${cat} project near ${area}. Open Leads to review details and send a quote — homeowner contact stays private until you engage.`
  }
  if (type === 'lead_response_reminder') {
    const cat = typeof payload.category === 'string' && payload.category.trim()
      ? payload.category.trim()
      : 'project'
    const area = typeof payload.area === 'string' && payload.area.trim()
      ? payload.area.trim()
      : 'your area'
    return `Reminder: a ${cat} lead near ${area} is still open. Pros who quote earlier win more jobs — open Leads to respond.`
  }
  if (type === 'quote_received') {
    const projTitle = typeof payload.project_title === 'string' ? payload.project_title.trim() : ''
    return projTitle
      ? `A contractor submitted a quote for your ${projTitle}.`
      : SUMMARY.quote_received
  }
  if (type === 'junk_it_bid') {
    const pro = typeof payload.pro_name === 'string' && payload.pro_name.trim() ? payload.pro_name.trim() : ''
    const amount = fmtMoney(payload.amount_cents)
    return pro && amount
      ? `${pro} submitted a bid of ${amount} on your Junk It request.`
      : SUMMARY.junk_it_bid
  }
  if (type === 'junk_it_bid_updated') {
    const pro = typeof payload.pro_name === 'string' && payload.pro_name.trim() ? payload.pro_name.trim() : ''
    const amount = fmtMoney(payload.amount_cents)
    return pro && amount
      ? `${pro} changed their bid to ${amount} on your Junk It request.`
      : SUMMARY.junk_it_bid_updated
  }
  if (type === 'review_received') {
    const reviewer = typeof payload.reviewer_name === 'string' ? payload.reviewer_name.trim() : ''
    return reviewer ? `${reviewer} left you a review.` : SUMMARY.review_received
  }
  if (type === 'affiliate_commission_earned') {
    const amount = fmtMoney(payload.amount_cents)
    if (!amount) return SUMMARY.affiliate_commission_earned
    // p453 (audit 234): an annual referral earns $36 of commissions
    // that free up $3 at a time, one month at a time — never present
    // the year's total as one amount available after a single hold.
    // A single month's $3 keeps the plain sentence.
    return Number(payload.amount_cents ?? 0) > 300
      ? `You earned a ${amount} affiliate commission. It becomes available $3 at a time, one month at a time, after each month's 30-day hold.`
      : `You earned a ${amount} affiliate commission. It becomes available to withdraw after the 30-day hold.`
  }
  if (type === 'payment_failed' && payload.source === 'apple') {
    // p453 (audit 246): Apple members can only fix a card in Apple
    // settings — Billing cannot help them.
    return 'Your WorkinPros subscription payment failed in Apple. Update your payment method in your Apple subscriptions to keep your plan active.'
  }
  if (type === 'payment_refunded' && payload.subscription_refund) {
    const amount = fmtMoney(payload.amount_cents)
    return amount
      ? `Your WorkinPros subscription payment of ${amount} was refunded. Your membership for that payment has ended.`
      : 'Your WorkinPros subscription payment was refunded. Your membership for that payment has ended.'
  }
  if (type === 'affiliate_commission_available') {
    const amount = fmtMoney(payload.amount_cents)
    return amount
      ? `${amount} in affiliate commissions is now available to withdraw.`
      : SUMMARY.affiliate_commission_available
  }
  // #172: a translated summary wins; English is the fallback.
  return localizedText('summary', type, lang) ?? SUMMARY[type] ?? 'You have a new WorkinPros notification.'
}

const TITLE: Record<string, string> = {
  quote_received: 'New quote received',
  quote_accepted: 'Quote accepted',
  quote_declined: 'Quote declined',
  quick_job_bid: 'Quick Job bid',
  quick_job_awarded: 'Quick Job won',
  quick_job_reopened: 'Quick Job reopened',
  new_quick_job: 'New Quick Job nearby',
  new_project: 'New project nearby',
  lead_response_reminder: 'Lead still open',
  booking_confirmed: 'Booking confirmed',
  booking_rescheduled: 'Booking rescheduled',
  job_marked_finished: 'Job marked finished',
  booking_completed: 'Job completed',
  booking_cancelled: 'Booking cancelled',
  review_request: 'Leave a review',
  review_received: 'New review',
  message_received: 'New message',
  appointment_proposed: 'New time proposed',
  appointment_accepted: 'Appointment confirmed',
  appointment_countered: 'New time suggested',
  realtor_lead: 'New realtor lead',
  realtor_consult_request: 'New request',
  realtor_consult_accepted: 'Request accepted',
  realtor_consult_declined: 'Request declined',
  realtor_consult_cancelled: 'Request cancelled',
  realtor_consult_reminder: 'Consultation reminder',
  deadline_reminder: 'Deadline reminder',
  verification_approved: 'Profile badge live',
  verification_denied: 'Verification update',
  price_change: 'Subscription price change',
  payout_captured: 'Payout sent',
  payment_failed: 'Payment failed',
  subscription_cancelling: 'Subscription cancelling',
  subscription_ended: 'Subscription ended',
  plan_switched: 'Plan switched',
  affiliate_payout_sent: 'Payout sent',
  affiliate_commission_earned: 'Commission earned',
  affiliate_commission_available: 'Commissions available',
  payout_needs_onboarding: 'Payout needs setup',
  payment_refunded: 'Payment refunded',
  payment_offline: 'Paying in person',
  payment_claim_submitted: 'Payment claim submitted',
  payment_claim_refunded: 'Claim refunded',
  payment_claim_denied: 'Claim denied',
  preferred_project: 'Preferred-pro project',
  no_quotes_reminder: 'No quotes yet',
  project_expiring_soon: 'Project expiring soon',
  project_expired: 'Project expired',
  chat_payment_received: 'Payment received',
  chat_payment_requested: 'Payment requested',
  junk_it_posted: 'Junk It is live',
  junk_it_accepted: 'Junk It accepted',
  junk_it_expired: 'Junk It expired',
  junk_it_cancelled: 'Junk It cancelled',
  junk_it_completed: 'Junk It complete',
  junk_it_interest: 'Pro interested in Junk It',
  junk_it_bid: 'New Junk It bid',
  junk_it_bid_updated: 'Junk It bid updated',
  junk_it_offer: 'New Junk It offer',
  junk_it_offer_accepted: 'Junk It offer accepted',
  junk_it_offer_declined: 'Junk It offer declined',
  junk_it_price_updated: 'Junk It price updated',
  junk_it_chosen: 'Junk It: you got the job',
  junk_it_not_chosen: 'Junk It went to another pro',
  junk_it_new_job: 'New Junk It job nearby',
  invoice_received: 'New invoice received',
  invoice_payment_reported: 'Payment reported — please confirm',
  invoice_paid: 'Invoice paid',
  invoice_reminder: 'Invoice reminder',
  invoice_cancelled: 'Invoice cancelled',
  estimate_received: 'New estimate received',
  estimate_accepted: 'Estimate accepted',
  estimate_declined: 'Estimate declined',
}

export function titleFor(type: string, payload: Record<string, unknown> = {}, lang: KnownLang = 'en'): string {
  if (type === 'message_received') {
    const sender = typeof payload.sender_name === 'string' ? payload.sender_name.trim() : ''
    return sender ? `New message from ${sender}` : 'New message'
  }
  if (type === 'review_request' && payload.published) return 'Review received'
  if (type === 'quote_accepted') {
    const owner = typeof payload.owner_name === 'string' ? payload.owner_name.trim() : ''
    return owner ? `${owner} accepted your quote` : TITLE.quote_accepted
  }
  // #172: a translated title wins; English is the fallback.
  return localizedText('title', type, lang) ?? TITLE[type] ?? 'Update'
}

/** Fill homeowner name + conversation thread for quote_accepted notifications. */
async function enrichQuoteReceivedPayload(
  db: D1Database, payload: Record<string, unknown>,
): Promise<Record<string, unknown>> {
  const out = { ...payload }
  const project = typeof out.project_id === 'string'
    ? await getProjectById(db, out.project_id)
    : null
  if (project && !(typeof out.project_title === 'string' && out.project_title.trim())) {
    const t = firstLine(project.title)
    if (t) out.project_title = t
  }
  const quote = typeof out.quote_id === 'string' ? await getQuoteById(db, out.quote_id) : null
  if (quote && !(typeof out.pro_name === 'string' && out.pro_name.trim())) {
    out.pro_name = await nameOfPro(db, quote.pro_id)
  }
  return out
}

export async function enrichQuoteAcceptedPayload(
  db: D1Database, proId: string, payload: Record<string, unknown>,
): Promise<Record<string, unknown>> {
  const out = { ...payload }
  const project = typeof out.project_id === 'string'
    ? await getProjectById(db, out.project_id)
    : null

  if (!(typeof out.owner_name === 'string' && out.owner_name.trim()) && project) {
    out.owner_name = await nameOfUser(db, project.owner_id)
  }

  if (!(typeof out.conversation_id === 'string' && out.conversation_id.trim())) {
    if (typeof out.booking_id === 'string') {
      const conv = await db.prepare('SELECT id FROM conversations WHERE booking_id = ? LIMIT 1')
        .bind(out.booking_id).first<{ id: string }>()
      if (conv) out.conversation_id = conv.id
    }
    if (!(typeof out.conversation_id === 'string' && out.conversation_id.trim()) && project) {
      const quote = typeof out.quote_id === 'string' ? await getQuoteById(db, out.quote_id) : null
      const otherProId = quote?.pro_id || proId
      const [pa, pb] = [project.owner_id, otherProId].sort()
      const conv = await db.prepare(
        'SELECT id FROM conversations WHERE participant_a = ? AND participant_b = ? LIMIT 1',
      ).bind(pa, pb).first<{ id: string }>()
      if (conv) out.conversation_id = conv.id
    }
  }

  return out
}

/** Display name for the other party in a conversation (from the recipient's perspective). */
export async function senderNameForConversation(
  db: D1Database, recipientId: string, conversationId: string,
): Promise<string> {
  const conv = await getConversation(db, conversationId)
  if (!conv) return 'Someone'
  const senderId = conv.participant_a === recipientId ? conv.participant_b : conv.participant_a
  const sender = await getUserById(db, senderId)
  if (!sender) return 'Someone'
  if (sender.role === 'pro') return nameOfPro(db, senderId)
  return sender.full_name?.trim() || 'Someone'
}

// The other conversation participant's photo key ('' when they have none):
// a pro's business logo first, then the account avatar — same precedence the
// directory cards use.
export async function senderPhotoForConversation(
  db: D1Database, recipientId: string, conversationId: string,
): Promise<string> {
  const conv = await getConversation(db, conversationId)
  if (!conv) return ''
  const senderId = conv.participant_a === recipientId ? conv.participant_b : conv.participant_a
  const sender = await getUserById(db, senderId)
  if (!sender) return ''
  if (sender.role === 'pro') {
    const prof = await getProProfile(db, senderId)
    return prof?.logo_key || sender.avatar_key || ''
  }
  return sender.avatar_key || ''
}

// Map a notification type to the settings-page toggle slug(s) that gate it, across all
// portal wordings (slug = label lowercased, non-alphanumeric → "_"). Any matching toggle
// set to false suppresses that event. Types not listed are always on.
const TYPE_TOGGLES: Partial<Record<string, string[]>> = {
  message_received: ['t_message_notifications', 't_new_message_from_a_pro', 't_new_message', 't_new_messages'],
  appointment_proposed: ['t_message_notifications', 't_new_message_from_a_pro', 't_new_message', 't_new_messages'],
  appointment_accepted: ['t_message_notifications', 't_new_message_from_a_pro', 't_new_message', 't_new_messages'],
  appointment_countered: ['t_message_notifications', 't_new_message_from_a_pro', 't_new_message', 't_new_messages'],
  quote_received: ['t_new_quote_received', 't_new_quote_on_your_project'],
  quote_accepted: ['t_quote_accepted', 't_your_quote_was_accepted'],
  quote_declined: ['t_quote_declined'],
  quick_job_bid: ['t_pro_sent_a_price', 't_new_pro_response'],
  new_quick_job: ['t_new_lead_alerts', 't_new_quick_job_near_you'],
  new_project: ['t_new_lead_alerts', 't_new_lead', 't_new_project_near_you'],
  junk_it_new_job: ['t_junk_it_job_alerts'],
  lead_response_reminder: ['t_new_lead_alerts', 't_new_lead', 't_new_project_near_you'],
  quick_job_awarded: ['t_job_booked_confirmation'],
  booking_confirmed: ['t_job_booked_confirmation'],
  job_reminder: ['t_job_scheduled_reminder'],
  booking_auto_close_warning: ['t_job_scheduled_reminder'],
  quote_withdrawn: ['t_new_quote_received', 't_new_quote_on_your_project'],
  project_cancelled: ['t_new_lead_alerts', 't_new_lead'],
  project_reopened: ['t_new_lead_alerts', 't_new_lead'],
  booking_rescheduled: ['t_job_scheduled_reminder'],
  booking_cancelled: ['t_job_scheduled_reminder'],
  review_request: ['t_review_notifications', 't_review_reminder'],
  review_received: ['t_review_notifications', 't_review_reminder'],
  realtor_lead: ['t_new_lead_alerts', 't_new_lead'],
  preferred_project: ['t_new_lead_alerts', 't_new_lead'],
  no_quotes_reminder: ['t_new_quote_received', 't_new_quote_on_your_project'],
  project_expiring_soon: ['t_new_quote_received', 't_new_quote_on_your_project'],
  project_expired: ['t_new_quote_received', 't_new_quote_on_your_project'],
  deadline_reminder: ['t_deadline_reminder', 't_closing_reminders'],
  payout_captured: ['t_payout_notifications'],
  payout_needs_onboarding: ['t_payout_notifications'],
  // p453 (audit 168): payment_failed is deliberately NOT mapped to the
  // payout toggle — turning off "Payments/payout" alerts must never
  // silence the warning that your subscription payment failed.
  affiliate_commission_earned: ['t_payout_notifications'],
  affiliate_commission_available: ['t_payout_notifications'],
  affiliate_payout_sent: ['t_payout_notifications'],
  // #246: subscription_cancelling / subscription_ended / plan_switched
  // are deliberately NOT mapped — like payment_failed (p453), a member
  // must always hear about their own membership changing.
}

/** Settings UI groups → notification types they gate (prefs[group].email). */
const PREF_GROUP_FOR_TYPE: Record<string, string> = {
  preferred_project: 'preferred_project',
  new_project: 'preferred_project',
  lead_response_reminder: 'preferred_project',
  new_quick_job: 'preferred_project',
  realtor_lead: 'preferred_project',
  quote_received: 'quote_received',
  quote_accepted: 'quote_received',
  quote_declined: 'quote_received',
  no_quotes_reminder: 'quote_received',
  project_expiring_soon: 'quote_received',
  project_expired: 'quote_received',
  message_received: 'message_received',
  appointment_proposed: 'message_received',
  appointment_accepted: 'message_received',
  appointment_countered: 'message_received',
  booking_confirmed: 'booking_confirmed',
  job_reminder: 'booking_confirmed',
  booking_auto_close_warning: 'booking_confirmed',
  quote_withdrawn: 'quote_received',
  project_cancelled: 'preferred_project',
  project_reopened: 'preferred_project',
  booking_rescheduled: 'booking_confirmed',
  booking_cancelled: 'booking_confirmed',
  quick_job_awarded: 'booking_confirmed',
  payout_captured: 'payout_captured',
  payout_needs_onboarding: 'payout_captured',
  // payment_failed: no pref group (p453, audit 168) — always delivered.
  affiliate_commission_earned: 'payout_captured',
  affiliate_commission_available: 'payout_captured',
  affiliate_payout_sent: 'payout_captured',
  // subscription_cancelling / subscription_ended / plan_switched:
  // no pref group (#246) — always delivered, same rule as payment_failed.
  chat_payment_received: 'payout_captured',
  chat_payment_requested: 'payout_captured',
  review_request: 'review_request',
  review_received: 'review_request',
  junk_it_posted: 'booking_confirmed',
  junk_it_accepted: 'booking_confirmed',
  junk_it_expired: 'booking_confirmed',
  junk_it_cancelled: 'booking_confirmed',
  junk_it_completed: 'booking_confirmed',
  junk_it_interest: 'booking_confirmed',
  junk_it_bid: 'junk_it_bid',
  junk_it_bid_updated: 'junk_it_bid',
  junk_it_offer: 'booking_confirmed',
  junk_it_offer_accepted: 'booking_confirmed',
  junk_it_offer_declined: 'booking_confirmed',
  junk_it_price_updated: 'booking_confirmed',
  junk_it_chosen: 'booking_confirmed',
  junk_it_not_chosen: 'booking_confirmed',
  junk_it_new_job: 'junk_it_job_alerts',
  // Dec 16: Requests / invoices+estimates / deadlines are real matrix
  // groups now (clients render switches for these exact keys).
  realtor_consult_request: 'requests',
  realtor_consult_accepted: 'requests',
  realtor_consult_declined: 'requests',
  realtor_consult_cancelled: 'requests',
  realtor_consult_reminder: 'requests',
  invoice_received: 'invoices',
  invoice_payment_reported: 'invoices',
  invoice_paid: 'invoices',
  invoice_reminder: 'invoices',
  invoice_cancelled: 'invoices',
  estimate_received: 'invoices',
  estimate_accepted: 'invoices',
  estimate_declined: 'invoices',
  deadline_reminder: 'deadlines',
  // #170: the kinds that had no alert-choice group at all — job
  // finished/completed, profile checks (verification), and the
  // payment kinds. The Settings switches write these group keys
  // (and every type they cover), on the site and in the app.
  job_marked_finished: 'job_updates',
  booking_completed: 'job_updates',
  verification_approved: 'profile_checks',
  verification_denied: 'profile_checks',
  price_change: 'payments',
  payment_refunded: 'payments',
  payment_offline: 'payments',
  payment_claim_submitted: 'payments',
  payment_claim_refunded: 'payments',
  payment_claim_denied: 'payments',
  quick_job_reopened: 'preferred_project',
  // payment_failed stays unmapped on purpose (p453, audit 168):
  // a failed-subscription-payment warning is always delivered.
}

// Label → toggle slug, matching the settings pages' convention ("Quote declined" → t_quote_declined).
function labelSlug(label: string): string {
  return 't_' + label.toLowerCase().replace(/[^a-z0-9]+/g, '_').replace(/^_+|_+$/g, '')
}

/** The global email verdict every email honors: the Settings master
 * "Email notifications" toggle (saved either as _settings.toggles or
 * as a notification-preferences _rows label) plus the global Email
 * channel toggle. channelsFor uses it, and direct email jobs that do
 * not go through createNotification (calendar reminders, #181) must
 * use it too instead of hand-rolling a partial check. */
export function emailChannelEnabled(prefs: any): boolean {
  const s: Record<string, boolean> = { ...(prefs?._settings?.toggles ?? {}) }
  const rows = (prefs?._rows ?? {}) as Record<string, boolean>
  for (const [label, on] of Object.entries(rows)) s[labelSlug(label)] = !!on
  return s['t_email_notifications'] !== false && (prefs?._channels?.email) !== false
}

// Resolve the enabled channels for a notification from the user's saved preferences.
// Honors per-event settings toggles (both the settings page's `_settings.toggles` and the
// notification-preferences page's `_rows` labels) + the global Email/Desktop channel toggles
// + the Settings In-app / Email matrix (prefs[group].in_app / .email).
export function channelsFor(prefs: any, type: string): { email: boolean; browser: boolean; in_app: boolean } {
  const s: Record<string, boolean> = { ...(prefs?._settings?.toggles ?? {}) }
  // Fold notification-preferences per-row toggles in under the same slug convention —
  // previously those rows were saved but never read, so they had no effect.
  const rows = (prefs?._rows ?? {}) as Record<string, boolean>
  for (const [label, on] of Object.entries(rows)) s[labelSlug(label)] = !!on
  const emailChannel = emailChannelEnabled(prefs)
  // Round 2: the mobile push channel is its own key. The legacy
  // t_desktop_notifications toggle used to gate Expo push here,
  // but no web push exists anywhere in this system — that desktop-
  // labeled website preference was silently controlling phone
  // pushes. It no longer feeds this verdict.
  const mobilePushChannel = (prefs?._channels?.push) !== false
  let eventOn = true
  for (const k of (TYPE_TOGGLES[type] ?? [])) { if (s[k] === false) { eventOn = false; break } }
  const group = PREF_GROUP_FOR_TYPE[type]
  const matrixEmail =
    (prefs?.[type]?.email) !== false &&
    (!group || (prefs?.[group]?.email) !== false)
  const matrixInApp =
    (prefs?.[type]?.in_app) !== false &&
    (!group || (prefs?.[group]?.in_app) !== false)
  return {
    email: eventOn && emailChannel && matrixEmail,
    // Push requires the event toggles, the event's matrix switch
    // (Round 1: the app labels it "In-app + push", so it must gate
    // push), and the mobile push channel (Round 2: separate from
    // the legacy desktop toggle, which no longer affects phones).
    browser: eventOn && matrixInApp && mobilePushChannel,
    in_app: eventOn && matrixInApp,
  }
}

// ── Rich notification emails ───────────────────────────────────────────────────
// Each email carries the project/Quick-Job details, who acted (pro name, client
// name), and a CTA into the right portal tab for the RECIPIENT's role.

const PORTAL_PAGE: Record<string, Record<string, string>> = {
  projects: { homeowner: 'property-owner-dashboard', realtor: 'realtor-dashboard', pro: 'quotes' },
  // Quick Jobs is retired — legacy notifications route to the live equivalents.
  quickjobs: { homeowner: 'property-owner-dashboard', pro: 'schedule', realtor: 'realtor-dashboard' },
  messages: { homeowner: 'property-owner-messages', realtor: 'realtor-messages', pro: 'messages' },
  billing: { homeowner: 'billing', realtor: 'billing', pro: 'billing' },
  settings: { homeowner: 'settings', realtor: 'settings', pro: 'settings' },
  dashboard: { homeowner: 'property-owner-dashboard', realtor: 'realtor-dashboard', pro: 'dashboard' },
}

function pageUrl(env: Env, kind: string, role: string): string {
  const origin = env.PUBLIC_ORIGIN || 'https://www.workinpros.com'
  const page = (PORTAL_PAGE[kind] || {})[role] || PORTAL_PAGE.dashboard[role] || ''
  return `${origin}/${page}`
}

// #178: an email's subject names the thing that happened — the same
// specific title the notification itself carries — never a bare
// 'WorkinPros'. titleFor's last-resort 'Update' gets words too.
export function emailSubjectFor(type: string, payload: Record<string, unknown> = {}, lang: KnownLang = 'en'): string {
  const t = titleFor(type, payload, lang)
  return t === 'Update' ? 'Your WorkinPros update' : t
}

// #178: the messages page for a role, deep-linked to one conversation
// when the id is known (the site's messages pages honor ?c=<id> and
// open that thread; a bad id falls back to the inbox there).
export function conversationPageUrl(env: Env, role: string, conversationId: unknown): string {
  const base = pageUrl(env, 'messages', role)
  return typeof conversationId === 'string' && conversationId
    ? base + '?c=' + encodeURIComponent(conversationId)
    : base
}

function fmtMoney(c: unknown): string {
  const n = Number(c)
  if (!Number.isFinite(n)) return ''
  // Whole dollars stay clean ($250); anything with cents shows both digits ($10.50, never $10.5).
  const frac = n % 100 === 0 ? 0 : 2
  return '$' + (n / 100).toLocaleString('en-US', { minimumFractionDigits: frac, maximumFractionDigits: 2 })
}
function firstLine(sv: unknown): string { return String(sv ?? '').split('\n')[0].trim().slice(0, 90) }

async function nameOfPro(db: D1Database, proId: string): Promise<string> {
  const prof = await getProProfile(db, proId)
  if (prof?.business_name) return prof.business_name
  const u = await getUserById(db, proId)
  return u?.full_name || 'A WorkinPros pro'
}
async function nameOfUser(db: D1Database, id: string): Promise<string> {
  const u = await getUserById(db, id)
  return u?.full_name || 'A WorkinPros user'
}

interface EmailContent { subject: string; heading: string; body: string; ctaLabel: string; ctaUrl: string }

// Builds the detailed email for a notification. Any lookup failure falls back to the
// generic summary — a notification email must never fail to send over enrichment.
async function buildEmailContent(
  env: Env, user: { id: string; role: string }, type: string, p: Record<string, any>,
): Promise<EmailContent | null> {
  const db = env.DB
  const role = user.role

  // Booking-based types share one context: source title + the other party's name.
  async function bookingCtx(bookingId: string) {
    const b = await getBookingById(db, bookingId)
    if (!b) return null
    let title = 'your job'
    if (b.project_id) title = firstLine((await getProjectById(db, b.project_id))?.title) || title
    else if (b.quick_job_id) title = firstLine((await getQuickJobById(db, b.quick_job_id))?.description) || title
    const otherId = b.homeowner_id === user.id ? b.pro_id : b.homeowner_id
    const other = b.homeowner_id === user.id ? await nameOfPro(db, otherId) : await nameOfUser(db, otherId)
    const tabKind = b.quick_job_id ? 'quickjobs' : 'projects'
    return { b, title, other, tabKind }
  }

  switch (type) {
    case 'quote_received': {
      const project = p.project_id ? await getProjectById(db, String(p.project_id)) : null
      const quote = p.quote_id ? await getQuoteById(db, String(p.quote_id)) : null
      const pro = quote ? await nameOfPro(db, quote.pro_id) : 'A contractor'
      const amount = fmtMoney(p.amount_cents ?? quote?.amount_cents)
      const title = firstLine(project?.title) || 'your project'
      return {
        subject: `New quote${amount ? ': ' + amount : ''} on "${title}"`,
        heading: 'You have a new quote 📋',
        body: `${pro} sent you a quote${amount ? ' of ' + amount : ''} on "${title}".` +
          (quote?.message ? `\n\n“${firstLine(quote.message)}”` : ''),
        ctaLabel: 'Review & compare quotes', ctaUrl: pageUrl(env, 'projects', role),
      }
    }
    case 'quote_accepted': {
      const project = p.project_id ? await getProjectById(db, String(p.project_id)) : null
      const quote = p.quote_id ? await getQuoteById(db, String(p.quote_id)) : null
      const owner = typeof p.owner_name === 'string' && p.owner_name.trim()
        ? p.owner_name.trim()
        : project
          ? await nameOfUser(db, project.owner_id)
          : 'The client'
      const title = firstLine(project?.title) || 'the project'
      const messagesBase = pageUrl(env, 'messages', role)
      const convId = typeof p.conversation_id === 'string' ? p.conversation_id.trim() : ''
      const ctaUrl = convId
        ? `${messagesBase}?c=${encodeURIComponent(convId)}`
        : messagesBase
      return {
        subject: `${owner} accepted your quote — "${title}"`,
        heading: 'You won the job! 🎉',
        body: `${owner} accepted your ${fmtMoney(quote?.amount_cents) || ''} quote on "${title}". ` +
          `The job is booked — message ${owner} to coordinate timing and get started.`,
        ctaLabel: `Message ${owner}`, ctaUrl,
      }
    }
    case 'quote_declined': {
      const project = p.project_id ? await getProjectById(db, String(p.project_id)) : null
      const title = firstLine(project?.title) || 'a project'
      return {
        subject: `Quote update — "${title}"`,
        heading: 'Quote declined',
        body: `Your quote on "${title}" wasn't selected this time. New leads are posted every day — keep quoting!`,
        ctaLabel: 'Browse new leads', ctaUrl: `${env.PUBLIC_ORIGIN || 'https://www.workinpros.com'}/leads`,
      }
    }
    case 'quick_job_bid': {
      const job = p.quick_job_id ? await getQuickJobById(db, String(p.quick_job_id)) : null
      const bid = p.bid_id ? await getBidById(db, String(p.bid_id)) : null
      const pro = bid ? await nameOfPro(db, bid.pro_id) : 'A contractor'
      const amount = fmtMoney(p.amount_cents ?? bid?.amount_cents)
      const title = firstLine(job?.description) || 'your Quick Job'
      return {
        subject: `${pro} sent a price${amount ? ': ' + amount : ''} — "${title}"`,
        heading: 'New price on your Quick Job ⚡',
        body: `${pro} offered${amount ? ' ' + amount : ' a price'} on "${title}".` +
          (bid?.note ? `\n\n“${firstLine(bid.note)}”` : ''),
        ctaLabel: 'Review responses', ctaUrl: pageUrl(env, 'quickjobs', role),
      }
    }
    case 'new_quick_job': {
      const job = p.quick_job_id ? await getQuickJobById(db, String(p.quick_job_id)) : null
      const title = firstLine(job?.description) || String(p.category || 'a job')
      return {
        subject: `New ${p.category || 'Quick Job'} near you — "${title}"`,
        heading: 'New Quick Job in your area ⚡',
        body: `A property owner just posted "${title}" in your service area. ` +
          `Quick Jobs go fast — send your price early.`,
        ctaLabel: 'See the job & send a price', ctaUrl: pageUrl(env, 'quickjobs', 'pro'),
      }
    }
    case 'quick_job_awarded': {
      const job = p.quick_job_id ? await getQuickJobById(db, String(p.quick_job_id)) : null
      const owner = job ? await nameOfUser(db, job.owner_id) : 'The property owner'
      const title = firstLine(job?.description) || 'the Quick Job'
      return {
        subject: `You won the Quick Job — "${title}"`,
        heading: 'You won the job! 🎉',
        body: `${owner} accepted your price on "${title}". The booking is confirmed — reach out to coordinate timing.`,
        ctaLabel: 'View my schedule', ctaUrl: `${env.PUBLIC_ORIGIN || 'https://www.workinpros.com'}/schedule`,
      }
    }
    case 'quick_job_reopened': {
      const job = p.quick_job_id ? await getQuickJobById(db, String(p.quick_job_id)) : null
      const title = firstLine(job?.description) || 'a Quick Job'
      return {
        subject: `Back on the board — "${title}"`,
        heading: 'A Quick Job reopened',
        body: `"${title}" is open again — the previous booking was cancelled. Send your price for another shot at it.`,
        ctaLabel: 'Send a price', ctaUrl: pageUrl(env, 'quickjobs', 'pro'),
      }
    }
    case 'booking_confirmed': case 'booking_rescheduled': case 'booking_cancelled': {
      const ctx = p.booking_id ? await bookingCtx(String(p.booking_id)) : null
      const title = ctx?.title || 'your job'
      const other = ctx?.other || 'the other party'
      const tab = role === 'pro' ? 'schedule' : (PORTAL_PAGE[ctx?.tabKind || 'projects'][role] || PORTAL_PAGE.dashboard[role])
      const url = `${env.PUBLIC_ORIGIN || 'https://www.workinpros.com'}/${tab}`
      if (type === 'booking_confirmed') return {
        subject: `Booking confirmed — "${title}"`, heading: 'Booking confirmed ✅',
        body: `Your booking with ${other} for "${title}" is confirmed.`,
        ctaLabel: role === 'pro' ? 'View my schedule' : 'View the booking', ctaUrl: url,
      }
      if (type === 'booking_rescheduled') return {
        subject: `Rescheduled — "${title}"`, heading: 'Booking rescheduled 📅',
        body: `${other} rescheduled "${title}"${p.scheduled_at ? ' to ' + String(p.scheduled_at) : ''}.`,
        ctaLabel: 'See the new time', ctaUrl: url,
      }
      return {
        subject: `Cancelled — "${title}"`, heading: 'Booking cancelled',
        // p455 (audit 171): no refund sentence. WorkinPros never holds
        // job money (homeowner–pro payment is off-platform by design),
        // so the old copy promised a refund that does not exist.
        body: `The booking for "${title}" was cancelled${p.reason ? `: “${firstLine(p.reason)}”` : '.'}`,
        ctaLabel: 'Open WorkinPros', ctaUrl: url,
      }
    }
    case 'job_marked_finished': {
      const ctx = p.booking_id ? await bookingCtx(String(p.booking_id)) : null
      return {
        subject: `"${ctx?.title || 'Your job'}" is done — confirm to close it out`,
        heading: 'Your pro marked the job finished ✅',
        body: `${ctx?.other || 'Your pro'} marked "${ctx?.title || 'your job'}" as finished. ` +
          `Take a look at the work, then confirm to close the job and leave a review.`,
        ctaLabel: 'Confirm & close the job',
        ctaUrl: pageUrl(env, ctx?.tabKind || 'projects', role),
      }
    }
    case 'review_request': {
      const ctx = p.booking_id ? await bookingCtx(String(p.booking_id)) : null
      return {
        subject: `How did it go with ${ctx?.other || 'your ' + (role === 'pro' ? 'client' : 'pro')}?`,
        heading: 'Leave a review ⭐',
        body: `"${ctx?.title || 'Your job'}" is complete. Reviews are double-blind — both publish together — and they keep the marketplace honest.`,
        ctaLabel: 'Leave my review', ctaUrl: pageUrl(env, 'dashboard', role),
      }
    }
    case 'message_received': {
      let sender = 'Someone'
      if (p.conversation_id) {
        const conv = await getConversation(db, String(p.conversation_id))
        if (conv) {
          const otherId = conv.participant_a === user.id ? conv.participant_b : conv.participant_a
          const other = await getUserById(db, otherId)
          sender = other?.role === 'pro' ? await nameOfPro(db, otherId) : (other?.full_name || sender)
        }
      }
      return {
        subject: `New message from ${sender}`,
        heading: `${sender} sent you a message 💬`,
        body: 'Reply quickly — fast responses win jobs and keep projects moving.',
        // #178: open the conversation itself, not the messages list.
        ctaLabel: 'Open the chat', ctaUrl: conversationPageUrl(env, role, p.conversation_id),
      }
    }
    case 'realtor_lead': {
      const intent = String(p.intent || 'inquiry')
      return {
        subject: `New lead: ${p.name || 'someone'} (${intent})`,
        heading: 'You have a new lead 🏡',
        body: `${p.name || 'Someone'} reached out through your public profile — interested in ${intent}. ` +
          `Leads go cold fast; reach out while you're top of mind.`,
        ctaLabel: 'View my leads', ctaUrl: pageUrl(env, 'dashboard', 'realtor'),
      }
    }
    case 'deadline_reminder': return {
      subject: `Deadline coming up: ${p.label || p.deadline_kind || 'closing task'}`,
      heading: 'Closing deadline reminder ⏰',
      body: `"${p.label || p.deadline_kind || 'A deadline'}" is coming up${p.due_at ? ' on ' + String(p.due_at).slice(0, 10) : ''}.`,
      ctaLabel: 'Open Buy & Sell', ctaUrl: `${env.PUBLIC_ORIGIN || 'https://www.workinpros.com'}/realtor-clients`,
    }
    case 'verification_approved': return {
      subject: 'Your WorkinPros Profile Verified badge is live',
      heading: 'Profile Verified badge live',
      body: 'Your badge confirms your name, business name, and phone are complete. It is not a license, insurance, identity, background, or workmanship check.',
      ctaLabel: 'View my profile settings', ctaUrl: pageUrl(env, 'settings', role),
    }
    case 'verification_denied': return {
      subject: 'Your profile badge was removed',
      heading: 'Profile badge update',
      body: `Your Profile Verified badge was removed${p.reason ? `: “${firstLine(p.reason)}”` : '.'} Complete your profile basics before requesting it again.`,
      ctaLabel: 'Review profile settings',
      ctaUrl: pageUrl(env, 'settings', role),
    }
    case 'payout_captured': return {
      subject: `Payout sent${p.amount_cents ? ' — ' + fmtMoney(p.amount_cents) : ''}`,
      heading: 'Payout on the way 💸',
      body: `${p.amount_cents ? fmtMoney(p.amount_cents) + ' from a completed job' : 'A payout for a completed job'} was sent to your account.`,
      ctaLabel: 'View billing & earnings', ctaUrl: pageUrl(env, 'billing', role),
    }
    case 'payout_needs_onboarding': return {
      subject: 'Add payment links so clients can pay you',
      heading: 'One step before you get paid',
      body: 'Add Venmo, Zelle, Cash App, PayPal, or Apple Pay in Settings → Linked payments, then share them in Messages when a job is ready to settle.',
      ctaLabel: 'Add payment links', ctaUrl: pageUrl(env, 'settings', role),
    }
    case 'payment_offline': {
      const ctx = p.booking_id ? await bookingCtx(String(p.booking_id)) : null
      return {
        subject: `Paying in person — "${ctx?.title || 'your booked job'}"`,
        heading: 'Client is paying in person 🤝',
        body: `${ctx?.other || 'The client'} chose to pay${p.amount_cents ? ' ' + fmtMoney(p.amount_cents) : ''} in person for "${ctx?.title || 'your booked job'}". ` +
          `Collect payment directly when the work is done — nothing is held through WorkinPros for this job.`,
        ctaLabel: 'View my schedule', ctaUrl: `${env.PUBLIC_ORIGIN || 'https://www.workinpros.com'}/schedule`,
      }
    }
    case 'payment_refunded': return {
      subject: `Refund issued${p.amount_cents ? ' — ' + fmtMoney(p.amount_cents) : ''}`,
      heading: 'Your payment was refunded ↩︎',
      body: `${p.amount_cents ? fmtMoney(p.amount_cents) : 'Your payment'} for a cancelled booking is on its way back to your card.`,
      ctaLabel: 'View my projects', ctaUrl: pageUrl(env, 'projects', role),
    }
    case 'no_quotes_reminder': {
      const project = p.project_id ? await getProjectById(db, String(p.project_id)) : null
      const title = firstLine(project?.title) || 'your project'
      return {
        subject: `Still looking? Tips for "${title}"`,
        heading: 'No quotes yet — let\'s fix that',
        body: `"${title}" hasn't received quotes yet. Adding photos, a clear budget, and detail helps pros respond faster.`,
        ctaLabel: 'Review my project', ctaUrl: pageUrl(env, 'projects', role),
      }
    }
    case 'chat_payment_received': {
      const sender = p.from_user_id ? await nameOfUser(db, String(p.from_user_id)) : 'A client'
      const label = ({
        apple_pay: 'Apple Pay', zelle: 'Zelle', venmo: 'Venmo',
        cashapp: 'Cash App', paypal: 'PayPal',
      } as Record<string, string>)[String(p.method)] || 'their payment app'
      return {
        subject: `${sender} paid you ${fmtMoney(p.amount_cents) || ''} via ${label}`.trim() + ' 💸',
        heading: 'Payment recorded in Messages',
        body: `${sender} marked ${fmtMoney(p.amount_cents) || 'a payment'} via ${label} in your WorkinPros chat. ` +
          `Confirm the transfer in that app — WorkinPros does not hold or move job money.`,
        ctaLabel: 'Open messages', ctaUrl: pageUrl(env, 'messages', role),
      }
    }
    case 'chat_payment_requested': {
      const requester = p.from_user_id ? await nameOfPro(db, String(p.from_user_id)) : 'Your pro'
      const label = ({
        apple_pay: 'Apple Pay', zelle: 'Zelle', venmo: 'Venmo',
        cashapp: 'Cash App', paypal: 'PayPal',
      } as Record<string, string>)[String(p.method)] || 'a payment app'
      return {
        subject: `${requester} requested ${fmtMoney(p.amount_cents) || 'a payment'} 💰`,
        heading: 'Payment request',
        body: `${requester} requested ${fmtMoney(p.amount_cents) || 'a payment'} via ${label}. ` +
          `Open Messages to see their handle and pay them directly in that app.`,
        ctaLabel: 'Open messages', ctaUrl: pageUrl(env, 'messages', role),
      }
    }
    case 'junk_it_posted': {
      return {
        subject: 'Your Junk It request is live',
        heading: 'Your Junk It request is now live',
        body: 'Pros on WorkinPros can now review the photos and tell you they’re interested. You choose which pro gets the job.',
        ctaLabel: 'Open WorkinPros', ctaUrl: pageUrl(env, 'dashboard', role),
      }
    }
    case 'junk_it_accepted': {
      const pro = typeof p.pro_name === 'string' && p.pro_name.trim() ? p.pro_name.trim() : 'A WorkinPros pro'
      return {
        subject: 'Your Junk It request has been accepted',
        heading: 'Your Junk It request has been accepted!',
        body: `${pro} accepted your Junk It request. Message them in the WorkinPros app to coordinate pickup.`,
        ctaLabel: 'Open messages', ctaUrl: pageUrl(env, 'messages', role),
      }
    }
    case 'junk_it_expired': {
      const copy = expirationEmailCopy()
      return {
        subject: copy.subject,
        heading: copy.heading,
        body: copy.body,
        ctaLabel: 'Open WorkinPros', ctaUrl: pageUrl(env, 'dashboard', role),
      }
    }
    case 'junk_it_cancelled': return {
      subject: 'Your Junk It request was cancelled',
      heading: 'Junk It request cancelled',
      body: 'Your Junk It request was cancelled and is no longer visible to professionals.',
      ctaLabel: 'Open WorkinPros', ctaUrl: pageUrl(env, 'dashboard', role),
    }
    case 'junk_it_interest': {
      const pro = typeof p.pro_name === 'string' && p.pro_name.trim() ? p.pro_name.trim() : 'A WorkinPros pro'
      return {
        subject: 'A pro is interested in your Junk It request',
        heading: `${pro} wants your Junk It job`,
        body: `${pro} is interested in your Junk It request. Message them about price and pickup, then choose the pro you want in the WorkinPros app.`,
        ctaLabel: 'Open messages', ctaUrl: pageUrl(env, 'messages', role),
      }
    }
    case 'junk_it_bid': {
      const pro = typeof p.pro_name === 'string' && p.pro_name.trim() ? p.pro_name.trim() : 'A WorkinPros pro'
      const amount = fmtMoney(p.amount_cents) || 'a price'
      return {
        subject: 'New bid on your Junk It request',
        heading: `${pro} bid ${amount}`,
        body: `${pro} sent a bid of ${amount} on your Junk It request. Compare all the bids in the WorkinPros app — you see every price, and pros never see each other's.`,
        ctaLabel: 'Compare bids', ctaUrl: pageUrl(env, 'dashboard', role),
      }
    }
    case 'junk_it_bid_updated': {
      const pro = typeof p.pro_name === 'string' && p.pro_name.trim() ? p.pro_name.trim() : 'A WorkinPros pro'
      const amount = fmtMoney(p.amount_cents) || 'a new price'
      return {
        subject: 'A Junk It bid changed',
        heading: `${pro} updated their bid`,
        body: `${pro} changed their Junk It bid to ${amount}. Compare the bids in the WorkinPros app.`,
        ctaLabel: 'Compare bids', ctaUrl: pageUrl(env, 'dashboard', role),
      }
    }
    case 'junk_it_offer': {
      const from = typeof p.from_name === 'string' && p.from_name.trim() ? p.from_name.trim() : 'The other side'
      const amount = fmtMoney(p.amount_cents) || 'a price'
      if (p.kind === 'increase') {
        return {
          subject: 'A Junk It price change was requested',
          heading: `${from} asked for a higher price`,
          body: `${from} asked to change the agreed Junk It price to ${amount}. The agreed price stays exactly where it is unless you approve the change in the WorkinPros app.`,
          ctaLabel: 'Review the request', ctaUrl: pageUrl(env, 'messages', role),
        }
      }
      return {
        subject: 'New offer on your Junk It job',
        heading: `${from} offered ${amount}`,
        body: `${from} sent a price offer of ${amount} on your Junk It job. Open the chat in the WorkinPros app to accept it, decline it, or counter with your own price.`,
        ctaLabel: 'Open messages', ctaUrl: pageUrl(env, 'messages', role),
      }
    }
    case 'junk_it_offer_accepted': {
      const from = typeof p.from_name === 'string' && p.from_name.trim() ? p.from_name.trim() : 'The other side'
      const amount = fmtMoney(p.amount_cents) || 'your price'
      return {
        subject: 'Your Junk It offer was accepted',
        heading: `${from} accepted ${amount}`,
        body: `${from} accepted your offer of ${amount} for the Junk It job. That price is now locked in — open Messages to confirm the pickup time.`,
        ctaLabel: 'Open messages', ctaUrl: pageUrl(env, 'messages', role),
      }
    }
    case 'junk_it_offer_declined': {
      const from = typeof p.from_name === 'string' && p.from_name.trim() ? p.from_name.trim() : 'The other side'
      const amount = fmtMoney(p.amount_cents) || 'your offer'
      if (p.kind === 'increase') {
        const agreed = fmtMoney(p.agreed_price_cents) || 'the agreed price'
        return {
          subject: 'Junk It price change declined',
          heading: 'The price stays the same',
          body: `${from} declined the price change to ${amount}. The agreed price stays ${agreed}.`,
          ctaLabel: 'Open messages', ctaUrl: pageUrl(env, 'messages', role),
        }
      }
      return {
        subject: 'A Junk It offer was declined',
        heading: `${from} declined ${amount}`,
        body: `${from} declined the offer of ${amount} on the Junk It job. You can send a different offer in the chat.`,
        ctaLabel: 'Open messages', ctaUrl: pageUrl(env, 'messages', role),
      }
    }
    case 'junk_it_price_updated': {
      const amount = fmtMoney(p.amount_cents) || 'your new price'
      return {
        subject: 'Your new Junk It price was approved',
        heading: `New price: ${amount}`,
        body: `The homeowner approved your new Junk It price of ${amount}. That is the locked price for the job now.`,
        ctaLabel: 'Open messages', ctaUrl: pageUrl(env, 'messages', role),
      }
    }
    case 'junk_it_chosen': return {
      subject: 'You got the Junk It job',
      heading: 'The homeowner chose you',
      body: 'The homeowner picked you for their Junk It job. Open Messages to confirm pickup details.',
      ctaLabel: 'Open messages', ctaUrl: pageUrl(env, 'messages', role),
    }
    case 'junk_it_not_chosen': return {
      subject: 'Junk It job update',
      heading: 'The homeowner chose another pro',
      body: 'A Junk It job you were interested in went to another pro. New requests show up on your Leads tab.',
      ctaLabel: 'Open WorkinPros', ctaUrl: pageUrl(env, 'dashboard', role),
    }
    case 'junk_it_completed': return {
      subject: 'Junk It job completed',
      heading: 'Junk It job marked complete',
      body: 'A Junk It job was marked complete.',
      ctaLabel: 'Open WorkinPros', ctaUrl: pageUrl(env, 'dashboard', role),
    }
    default: return null
  }
}

// p242: the routing ids a push tap may carry. Only ids already in the
// notification payload are copied, and only these keys — never names,
// amounts, contact details, external billing ids (invoice_id), payment
// keys, or the other party's account id (user_id / homeowner_id /
// from_user_id). document_id and pro_id were missing, so invoice/estimate
// and Pro review-received taps could not open their screen; quick_job_id
// and lead_id were missing too, so those taps fell back to Notifications.
export const PUSH_DEEP_LINK_KEYS = [
  'conversation_id', 'project_id', 'booking_id', 'junk_it_id',
  'transaction_id', 'consult_id', 'document_id', 'pro_id',
  'quick_job_id', 'lead_id', 'quote_id', 'bid_id', 'realtor_id',
  'proposal_id', 'listing_id',
] as const

export function pushDeepLinkData(
  type: string, payload: Record<string, unknown>, recipientUserId?: string,
): Record<string, string> {
  const deep: Record<string, string> = { type }
  for (const key of PUSH_DEEP_LINK_KEYS) {
    const value = payload[key]
    if (typeof value === 'string' && value) deep[key] = value
  }
  // #6: stamp the RECIPIENT's own account id so the app can tie a
  // tap to the signed-in account (settleColdPush /
  // reminderBelongsTo). It comes from the caller, never from the
  // payload — in the payload, user_id names the OTHER party and
  // stays excluded by the key list above.
  if (typeof recipientUserId === 'string' && recipientUserId) deep.user_id = recipientUserId
  return deep
}

/**
 * p242: several booking notifications carry only booking_id (booking
 * confirmed/cancelled, job reminders, refunds, review prompts), which is
 * not enough for a homeowner tap to open the job. Fill in the booking's
 * own project / quick job / Junk It id when the payload has none of them.
 * Existing ids are never overwritten.
 */
export async function enrichBookingPayload(
  db: D1Database, payload: Record<string, unknown>,
): Promise<Record<string, unknown>> {
  const has = (k: string) => typeof payload[k] === 'string' && !!payload[k]
  if (!has('booking_id') || has('project_id') || has('quick_job_id') || has('junk_it_id')) {
    return payload
  }
  const booking = await getBookingById(db, payload.booking_id as string)
  if (!booking) return payload
  const out = { ...payload }
  if (booking.project_id) out.project_id = booking.project_id
  if (booking.quick_job_id) out.quick_job_id = booking.quick_job_id
  if (booking.junk_it_id) out.junk_it_id = booking.junk_it_id
  return out
}

export async function createNotification(
  env: Env, userId: string, type: NotificationType, payload: Record<string, unknown> = {},
): Promise<void> {
  const prefs = await getNotificationPreferences(env.DB, userId)
  const channels = channelsFor(prefs, type)
  // #172: the recipient's language, resolved once for every channel.
  const lang = languageOfPrefs(prefs)

  // Persist display names and deep-link ids so the Notifications tab is actionable.
  let enrichedPayload: Record<string, unknown> = { ...payload }
  if (
    type === 'message_received'
    && typeof enrichedPayload.conversation_id === 'string'
    && !(typeof enrichedPayload.sender_name === 'string' && enrichedPayload.sender_name.trim())
  ) {
    try {
      enrichedPayload.sender_name = await senderNameForConversation(
        env.DB, userId, enrichedPayload.conversation_id,
      )
    } catch { /* keep generic title if lookup fails */ }
  }
  if (type === 'quote_accepted') {
    try {
      enrichedPayload = await enrichQuoteAcceptedPayload(env.DB, userId, enrichedPayload)
    } catch { /* keep payload as-is if lookup fails */ }
  }
  if (type === 'quote_received') {
    try {
      enrichedPayload = await enrichQuoteReceivedPayload(env.DB, enrichedPayload)
    } catch { /* keep payload as-is if lookup fails */ }
  }
  try {
    enrichedPayload = await enrichBookingPayload(env.DB, enrichedPayload)
  } catch { /* keep payload as-is if lookup fails */ }

  // 1) In-app row — gated by Settings → In-app for that event group.
  // Message notifications group: while an unread message_received row for
  // the same conversation exists, a new message bumps that row's timestamp
  // instead of stacking another identical card (Gabriel, Nov 12: the list
  // read as spam). Push below still fires per message; read rows are
  // history and are never grouped into.
  const notifId = uuid()
  // p455 (audit 167, decision-free part): burst throttle for chat
  // messages. If this conversation already has an unread message
  // notification from the last 15 minutes, the in-app row still bumps
  // below, but the repeat PUSH and EMAIL are suppressed — one burst,
  // one alert per channel. Read the previous bump time BEFORE the
  // grouping update overwrites it.
  let messageBurstThrottled = false
  if (type === 'message_received' && typeof enrichedPayload.conversation_id === 'string') {
    try {
      const prev = await env.DB.prepare(
        `SELECT created_at FROM notifications
         WHERE user_id = ? AND type = 'message_received' AND read_at IS NULL
           AND json_extract(payload, '$.conversation_id') = ?
         ORDER BY created_at DESC LIMIT 1`,
      ).bind(userId, enrichedPayload.conversation_id).first<{ created_at: string }>()
      if (prev?.created_at) {
        const ageMs = Date.now() - Date.parse(prev.created_at)
        if (Number.isFinite(ageMs) && ageMs >= 0 && ageMs < 15 * 60_000) messageBurstThrottled = true
      }
    } catch { /* throttle is best-effort; a lookup failure never blocks the alert */ }
  }
  if (channels.in_app) {
    let grouped = false
    if (type === 'message_received' && typeof enrichedPayload.conversation_id === 'string') {
      const upd = await env.DB.prepare(
        `UPDATE notifications SET created_at = strftime('%Y-%m-%dT%H:%M:%fZ','now')
         WHERE id = (SELECT id FROM notifications
                     WHERE user_id = ? AND type = 'message_received' AND read_at IS NULL
                       AND json_extract(payload, '$.conversation_id') = ?
                     ORDER BY created_at DESC LIMIT 1)`,
      ).bind(userId, enrichedPayload.conversation_id).run()
      grouped = (upd.meta?.changes ?? 0) > 0
    }
    if (!grouped) {
      await env.DB.prepare('INSERT INTO notifications (id, user_id, type, payload) VALUES (?, ?, ?, ?)')
        .bind(notifId, userId, type, JSON.stringify(enrichedPayload)).run()
    }
  }

  // 2) Push — gated by the push channel verdict (channels.browser):
  // the event toggles, the settings-matrix switch the app labels
  // "In-app + push" (Round 1), and the mobile push channel key
  // (Round 2). Before Step 6 the send rode the in-app BLOCK's
  // control flow, which is the part CC-14 actually condemned. Awaited, so a caller that hands this function to
  // waitUntil keeps the worker alive until Expo accepts the send
  // (CC-03). A push failure is logged and contained — it must never
  // fail whatever action caused the notification.
  if (channels.browser && !messageBurstThrottled) {
    const deep = pushDeepLinkData(type, enrichedPayload, userId)
    try {
      // CC-15: the push carries the live unread-notification count as
      // its iOS badge, and the notification id so the push_log rows
      // (Step 12) tie back to the notification they delivered.
      const badge = await countUnreadNotifications(env.DB, userId).catch(() => undefined)
      await sendExpoPush(env, userId, titleFor(type, enrichedPayload, lang), summaryFor(type, enrichedPayload, lang), deep, {
        notificationId: channels.in_app ? notifId : undefined,
        badge,
      })
    } catch (err) {
      log.error('notify.push', { message: err instanceof Error ? err.message : String(err) })
    }
  }

  // Junk It job alerts are push + in-app only — no email per posted request.
  if (type === 'junk_it_new_job') return

  // 3) Email channel. price_change is a billing notice — it always emails.
  // p455 (audit 169): junk_it_expired used to be excepted here too, so
  // expired-Junk-It emails sent even with email alerts off. It now
  // follows the person's email choice like every other notice kind.
  if (type !== 'price_change' && !channels.email) return
  if (messageBurstThrottled) return

  const user = await getUserById(env.DB, userId)
  if (!user || !user.email) return

  if (type === 'price_change') {
    await sendEmail(env, {
      to: user.email,
      subject: 'Your WorkinPros subscription price is changing',
      text: summaryFor(type, enrichedPayload, lang),
    })
    return
  }

  // Bulk fan-out types skip expensive per-recipient enrichment (DB lookups × N pros).
  if (type === 'new_quick_job' || type === 'preferred_project' || type === 'new_project'
    || type === 'lead_response_reminder') {
    const origin = env.PUBLIC_ORIGIN || 'https://www.workinpros.com'
    const focusId = (type === 'new_project' || type === 'lead_response_reminder')
      && typeof enrichedPayload.project_id === 'string'
      ? enrichedPayload.project_id
      : ''
    const ctaUrl = focusId
      ? `${origin}/leads?focus=${encodeURIComponent(focusId)}`
      : type === 'new_quick_job'
        ? pageUrl(env, 'quickjobs', user.role)
        : pageUrl(env, 'dashboard', user.role)
    const ctaLabel = focusId ? 'View lead & quote' : 'Open WorkinPros'
    await sendEmail(env, actionEmail(user.email, emailSubjectFor(type, enrichedPayload, lang), titleFor(type, enrichedPayload, lang), summaryFor(type, enrichedPayload, lang),
      ctaLabel, ctaUrl))
    return
  }

  // Rich email with the project/job details, who acted, and a link to the right tab.
  let content: EmailContent | null = null
  try { content = await buildEmailContent(env, user, type, enrichedPayload as Record<string, any>) }
  catch (err) { console.error('[notify email enrich]', err) }
  if (content) {
    await sendEmail(env, actionEmail(user.email, content.subject, content.heading, content.body,
      content.ctaLabel, content.ctaUrl))
  } else {
    await sendEmail(env, actionEmail(user.email, emailSubjectFor(type, enrichedPayload, lang), '', summaryFor(type, enrichedPayload, lang),
      'Open WorkinPros', pageUrl(env, 'dashboard', user.role)))
  }
}

/**
 * Run a notification off the request path (Steps 6-7; CC-03/CC-05).
 * The work is handed to executionCtx.waitUntil so the runtime keeps the
 * worker alive until it finishes, while the HTTP response returns
 * immediately and can never be failed by a notification error. The
 * rejection is caught and logged here. When no ExecutionContext exists
 * (unit tests, non-Workers callers) the work still runs, unattached.
 */
export function notifyInBackground(
  c: { executionCtx?: { waitUntil: (p: Promise<void>) => void } },
  work: Promise<void>,
): void {
  const guarded = work.catch((err) => {
    log.error('notify.background', { message: err instanceof Error ? err.message : String(err) })
  })
  try {
    c.executionCtx?.waitUntil(guarded)
  } catch {
    void guarded
  }
}
