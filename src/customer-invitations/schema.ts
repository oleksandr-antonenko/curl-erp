import { index, pgTable, text, timestamp, uuid } from 'drizzle-orm/pg-core'
import { contractors } from '../contractors/schema.js'

/**
 * One invitation to one customer to open an account on a channel.
 *
 * The row is written before the message goes out, so a crash between the two
 * leaves a `sending` row that blocks a repeat rather than a customer who is
 * mailed twice.
 */
export const customerInvitations = pgTable(
  'customer_invitations',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    contractorId: uuid('contractor_id')
      .notNull()
      .references(() => contractors.id, { onDelete: 'restrict' }),
    /** The address it went to, as it was then. */
    email: text('email').notNull(),
    /** `sending`, `sent` or `failed`. A failed one may be tried again at once. */
    state: text('state').notNull().default('sending'),
    invitedAt: timestamp('invited_at', { withTimezone: true }).notNull().defaultNow(),
    sentAt: timestamp('sent_at', { withTimezone: true }),
    actorType: text('actor_type').notNull(),
    actorId: text('actor_id').notNull(),
  },
  (table) => [
    index('customer_invitations_contractor_idx').on(table.contractorId, table.invitedAt),
    index('customer_invitations_email_idx').on(table.email, table.invitedAt),
  ],
)

export type CustomerInvitationRow = typeof customerInvitations.$inferSelect
