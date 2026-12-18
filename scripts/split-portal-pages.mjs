/**
 * One-shot: split PortalPages.tsx into per-route modules for code splitting.
 */
import { readFileSync, writeFileSync } from 'node:fs'
import { join, dirname } from 'node:path'
import { fileURLToPath } from 'node:url'

const root = join(dirname(fileURLToPath(import.meta.url)), '..')
const pages = join(root, 'frontend', 'src', 'app', 'pages')
const srcPath = join(pages, 'PortalPages.tsx')
const lines = readFileSync(srcPath, 'utf8').split(/\r?\n/)

const shared = `import type { ReviewCategoryScores } from '../../components/ReviewCategories';

export interface ReviewDraft {
  rating: number;
  comment: string;
  categories?: ReviewCategoryScores;
}

export function statusChipClass(status?: string) {
  const s = String(status || '').toLowerCase().replace(/\\s+/g, '_');
  if (['open', 'quoted'].includes(s)) return \`portal-chip is-\${s} is-pulse\`;
  if (['confirmed', 'in_progress', 'booked', 'accepted'].includes(s)) return \`portal-chip is-\${s}\`;
  if (['pending', 'waiting'].includes(s)) return \`portal-chip is-\${s}\`;
  if (['done', 'completed', 'finished'].includes(s)) return 'portal-chip is-done';
  return 'portal-chip';
}

export function projectInitials(title?: string) {
  const t = (title || 'P').trim();
  return t.slice(0, 1).toUpperCase();
}
`

const commonImports = `import { type FormEvent, useEffect, useState } from 'react';
import { Link } from 'react-router-dom';
import DashboardShell, { EmptyState, DashLoading } from '../../components/DashboardShell';
import StarRating from '../../components/StarRating';
import ReviewCategories from '../../components/ReviewCategories';
import { api, ApiError, type Role } from '../../lib/api';
import { useAuth } from '../../lib/auth';
import { useT } from '../../lib/i18n';
import { activateOrSubscribe, addPaymentMethod, openBillingPortal } from '../../lib/pay';
import { bookingStatusLabel, projectStatusLabel, quoteStatusLabel } from '../../lib/statusLabels';
import { useToast } from '../../lib/toast';
import { statusChipClass, projectInitials, type ReviewDraft } from './portalShared';
`

const ranges = [
  ['OwnerDashboardPage.tsx', 36, 389, 'OwnerDashboardPage'],
  ['RealtorDashboardPage.tsx', 390, 717, 'RealtorDashboardPage'],
  ['QuotesPage.tsx', 718, 809, 'QuotesPage'],
  ['BillingPage.tsx', 810, 1301, 'BillingPage'],
  ['RealtorClientsPage.tsx', 1302, lines.length, 'RealtorClientsPage'],
]

for (const [file, start, end, name] of ranges) {
  const body = lines.slice(start - 1, end).join('\n')
  const rewritten = body.replace(`export function ${name}`, `export default function ${name}`)
  writeFileSync(join(pages, file), `${commonImports}\n${rewritten}\n`)
  console.log('wrote', file)
}

writeFileSync(join(pages, 'portalShared.ts'), shared)
writeFileSync(
  srcPath,
  `export { default as OwnerDashboardPage } from './OwnerDashboardPage';
export { default as RealtorDashboardPage } from './RealtorDashboardPage';
export { default as QuotesPage } from './QuotesPage';
export { default as BillingPage } from './BillingPage';
export { default as RealtorClientsPage } from './RealtorClientsPage';
`,
)
console.log('PortalPages.tsx is now a thin re-export barrel')
