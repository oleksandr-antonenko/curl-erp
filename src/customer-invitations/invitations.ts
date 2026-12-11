import { and, desc, eq, gt, inArray, ne, sql } from 'drizzle-orm'
import { counterpartyIdentities } from '../channels/schema.js'
import { contractors } from '../contractors/schema.js'
import type { Database } from '../db/client.js'
import { requireActor } from '../tenancy/context.js'
import { customerInvitations } from './schema.js'

/** A customer is not invited twice within this long. */
export const INVITATION_INTERVAL_DAYS = 7

export class PersonRequiredToInviteError extends Error {
  override readonly name = 'PersonRequiredToInviteError'
  constructor() {
    super('Only a person may invite customers')
  }
}

/** Why a customer would not be mailed, or `eligible`. */
export type InvitationStanding =
  | 'eligible'
  | 'has-account'
  | 'no-email'
  | 'invited-recently'
  | 'not-a-customer'

export interface InvitationCandidate {
  readonly contractorId: string
  readonly name: string
  readonly standing: InvitationStanding
  readonly lastInvitedAt: Date | null
}

export interface InvitationOutcome {
  readonly contractorId: string
  readonly result: 'sent' | 'failed' | Exclude<InvitationStanding, 'eligible'>
}

export interface InvitationMessage {
  readonly contractorId: string
  readonly name: string
  readonly email: string
}

/** Delivers one message; rejecting means it did not go out. */
export type InvitationSender = (message: InvitationMessage) => Promise<void>

/**
 * Invitations to open an account, sent by staff to customers already known.
 *
 * An invitation is not a credential: what the message links to, and how the
 * address is then confirmed, belongs to whoever runs the sign-up. Here is only
 * who may be mailed, and the record that they were.
 *
 * @param accountChannel the identity channel that says a customer already has an account
 */
export class CustomerInvitations {
  constructor(
    private readonly db: Database,
    private readonly accountChannel: string,
  ) {}

  /** Active customers, all or of one group, each with whether they can be invited now. */
  async candidates(
    options: { readonly customerGroup?: string } = {},
  ): Promise<readonly InvitationCandidate[]> {
    const rows = await this.db
      .select()
      .from(contractors)
      .where(
        and(
          eq(contractors.isActive, true),
          sql`'customer' = any(${contractors.roles})`,
          options.customerGroup === undefined
            ? undefined
            : eq(contractors.customerGroup, options.customerGroup),
        ),
      )
      .orderBy(contractors.name, contractors.id)

    const [holders, invited] = await Promise.all([
      this.db
        .select({ id: contractors.id, email: contractors.email })
        .from(counterpartyIdentities)
        .innerJoin(contractors, eq(contractors.id, counterpartyIdentities.counterpartyId))
        .where(eq(counterpartyIdentities.channel, this.accountChannel)),
      this.db
        .select()
        .from(customerInvitations)
        .where(ne(customerInvitations.state, 'failed'))
        .orderBy(customerInvitations.invitedAt),
    ])
    const accountIds = new Set(holders.map((holder) => holder.id))
    const accountEmails = new Set(holders.map((holder) => holder.email))
    // Ordered oldest first, so the latest is what stays.
    const lastByContractor = new Map(invited.map((row) => [row.contractorId, row.invitedAt]))
    const lastByEmail = new Map(invited.map((row) => [row.email, row.invitedAt]))
    const since = intervalStart()

    return rows.map((row) => {
      const last =
        later(lastByContractor.get(row.id), row.email === null ? undefined : lastByEmail.get(row.email)) ??
        null
      let standing: InvitationStanding = 'eligible'
      if (accountIds.has(row.id)) standing = 'has-account'
      else if (row.email === null) standing = 'no-email'
      else if (accountEmails.has(row.email)) standing = 'has-account'
      else if (last !== null && last > since) standing = 'invited-recently'
      return { contractorId: row.id, name: row.name, standing, lastInvitedAt: last }
    })
  }

  /**
   * Invites each of the chosen customers, at most once a week each.
   *
   * Eligibility is decided here again, under a lock on the address, whatever
   * the screen showed: two people pressing the button together send one message.
   */
  async invite(contractorIds: readonly string[], send: InvitationSender): Promise<InvitationOutcome[]> {
    const outcomes: InvitationOutcome[] = []
    for (const contractorId of new Set(contractorIds)) {
      const claim = await this.claim(contractorId)
      if (typeof claim === 'string') {
        outcomes.push({ contractorId, result: claim })
        continue
      }
      let delivered = true
      try {
        await send(claim.message)
      } catch {
        // The cause belongs to the sender, which can log it; here it only
        // decides that this customer may be tried again.
        delivered = false
      }
      await this.db
        .update(customerInvitations)
        .set(delivered ? { state: 'sent', sentAt: new Date() } : { state: 'failed' })
        .where(eq(customerInvitations.id, claim.id))
      outcomes.push({ contractorId, result: delivered ? 'sent' : 'failed' })
    }
    return outcomes
  }

  private async claim(
    contractorId: string,
  ): Promise<Exclude<InvitationStanding, 'eligible'> | { id: string; message: InvitationMessage }> {
    const actor = requireActor('An invitation')
    if (actor.type !== 'human') throw new PersonRequiredToInviteError()

    return await this.db.transaction(async (tx) => {
      const [party] = await tx.select().from(contractors).where(eq(contractors.id, contractorId))
      if (party === undefined || !party.isActive || !party.roles.includes('customer')) return 'not-a-customer'
      const { email } = party
      if (email === null) return 'no-email'
      await tx.execute(sql`select pg_advisory_xact_lock(hashtext(${`customer_invitation:${email}`}))`)

      const sharing = tx.select({ id: contractors.id }).from(contractors).where(eq(contractors.email, email))
      const [account] = await tx
        .select({ id: counterpartyIdentities.id })
        .from(counterpartyIdentities)
        .where(
          and(
            eq(counterpartyIdentities.channel, this.accountChannel),
            inArray(counterpartyIdentities.counterpartyId, sharing),
          ),
        )
        .limit(1)
      if (account !== undefined) return 'has-account'

      const [recent] = await tx
        .select({ id: customerInvitations.id })
        .from(customerInvitations)
        .where(
          and(
            ne(customerInvitations.state, 'failed'),
            gt(customerInvitations.invitedAt, intervalStart()),
            sql`(${customerInvitations.contractorId} = ${contractorId} or ${customerInvitations.email} = ${email})`,
          ),
        )
        .orderBy(desc(customerInvitations.invitedAt))
        .limit(1)
      if (recent !== undefined) return 'invited-recently'

      const [row] = await tx
        .insert(customerInvitations)
        .values({ contractorId, email, actorType: actor.type, actorId: actor.id })
        .returning({ id: customerInvitations.id })
      if (row === undefined) throw new Error('Failed to record the invitation')
      return { id: row.id, message: { contractorId, name: party.name, email } }
    })
  }
}

function intervalStart(): Date {
  return new Date(Date.now() - INVITATION_INTERVAL_DAYS * 24 * 60 * 60 * 1000)
}

function later(a: Date | undefined, b: Date | undefined): Date | undefined {
  if (a === undefined) return b
  if (b === undefined) return a
  return a > b ? a : b
}
