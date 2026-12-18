// RBAC gate. Use after sessionGuard: requireRole('pro'), requireRole('homeowner','realtor').
// Ownership checks are done per-route in the handlers (role here, ownership there).

import type { MiddlewareHandler } from 'hono'
import type { Env, Role, Vars } from '../types'

export function requireRole(...roles: Role[]): MiddlewareHandler<{ Bindings: Env; Variables: Vars }> {
  return async (c, next) => {
    const role = c.get('role')
    if (!roles.includes(role)) return c.json({ error: 'Forbidden' }, 403)
    await next()
  }
}
