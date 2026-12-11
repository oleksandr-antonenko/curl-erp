import { eq } from 'drizzle-orm'
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest'
import { counterpartyIdentities } from '../channels/schema.js'
import { Contractors } from '../contractors/contractors.js'
import { contractors } from '../contractors/schema.js'
import type { Database } from '../db/client.js'
import { runInTenantScope } from '../tenancy/context.js'
import { createTenantFixture, type TenantFixture } from '../testing/index.js'
import { CustomerInvitations, PersonRequiredToInviteError } from './invitations.js'
import { customerInvitations } from './schema.js'

describe('inviting customers', () => {
  let fixture: TenantFixture
  let db: Database
  let invitations: CustomerInvitations
  let mailed: string[]
  const send = async (message: { email: string }) => {
    mailed.push(message.email)
  }

  function as<T>(type: 'human' | 'bot', fn: () => Promise<T>): Promise<T> {
    return runInTenantScope({ tenant: fixture.tenant('invite'), db, actor: { type, id: 'olena' } }, fn)
  }

  async function customer(name: string, email: string | null, group = 'trade'): Promise<string> {
    return await as('human', async () => {
      const registry = new Contractors(db)
      const { id } = await registry.create({ name, roles: ['customer'] })
      await registry.updateContact(id, { email, customerGroup: group })
      return id
    })
  }

  beforeAll(async () => {
    fixture = await createTenantFixture(['invite'], { migrate: true })
    db = fixture.registry.connectTo(fixture.tenant('invite')).db
    invitations = new CustomerInvitations(db, 'shop-accounts')
  })
  afterAll(async () => {
    await fixture.dispose()
  })
  beforeEach(async () => {
    mailed = []
    await db.delete(customerInvitations)
    await db.delete(counterpartyIdentities)
    await db.delete(contractors)
  })

  it('mails each of a group once when the group is invited twice', async () => {
    const ids = [await customer('A', 'a@example.com'), await customer('B', 'b@example.com')]
    await customer('C', 'c@example.com', 'retail')
    const chosen = (await invitations.candidates({ customerGroup: 'trade' })).map((one) => one.contractorId)
    expect(chosen).toEqual(ids)

    const first = await as('human', () => invitations.invite(chosen, send))
    const second = await as('human', () => invitations.invite(chosen, send))
    expect(first.map((one) => one.result)).toEqual(['sent', 'sent'])
    expect(second.map((one) => one.result)).toEqual(['invited-recently', 'invited-recently'])
    expect(mailed).toEqual(['a@example.com', 'b@example.com'])

    const rows = await db.select().from(customerInvitations)
    expect(rows).toHaveLength(2)
    for (const row of rows) expect(row).toMatchObject({ state: 'sent', actorId: 'olena' })
    expect(rows.every((row) => row.sentAt !== null)).toBe(true)
  })

  it('sends one message when two people press the button together', async () => {
    const id = await customer('A', 'a@example.com')
    const results = await Promise.all([
      as('human', () => invitations.invite([id], send)),
      as('human', () => invitations.invite([id], send)),
    ])
    expect(
      results
        .flat()
        .map((one) => one.result)
        .sort(),
    ).toEqual(['invited-recently', 'sent'])
    expect(mailed).toEqual(['a@example.com'])
  })

  it('invites again after a week, and not before', async () => {
    const id = await customer('A', 'a@example.com')
    await as('human', () => invitations.invite([id], send))
    const ago = (days: number) => new Date(Date.now() - days * 24 * 60 * 60 * 1000)
    await db.update(customerInvitations).set({ invitedAt: ago(6) })
    expect((await as('human', () => invitations.invite([id], send)))[0]?.result).toBe('invited-recently')
    await db.update(customerInvitations).set({ invitedAt: ago(8) })
    expect((await as('human', () => invitations.invite([id], send)))[0]?.result).toBe('sent')
  })

  it('skips those with an account, without an address, or sharing an address already mailed', async () => {
    const holder = await customer('Holder', 'holder@example.com')
    await db
      .insert(counterpartyIdentities)
      .values({ channel: 'shop-accounts', externalId: 'u1', counterpartyId: holder })
    const silent = await customer('Silent', null)
    const one = await customer('Twin 1', 'twin@example.com')
    const two = await customer('Twin 2', 'twin@example.com')

    const outcomes = await as('human', () => invitations.invite([holder, silent, one, two], send))
    expect(outcomes.map((entry) => entry.result)).toEqual([
      'has-account',
      'no-email',
      'sent',
      'invited-recently',
    ])
    expect(mailed).toEqual(['twin@example.com'])
    expect((await invitations.candidates()).map((entry) => entry.standing)).toEqual([
      'has-account',
      'no-email',
      'invited-recently',
      'invited-recently',
    ])
  })

  it('records a failed delivery and lets it be tried again', async () => {
    const id = await customer('A', 'a@example.com')
    const failing = async () => {
      throw new Error('mailbox unavailable')
    }
    expect((await as('human', () => invitations.invite([id], failing)))[0]?.result).toBe('failed')
    expect((await invitations.candidates())[0]?.standing).toBe('eligible')
    expect((await as('human', () => invitations.invite([id], send)))[0]?.result).toBe('sent')
  })

  it('refuses a bot, and records nothing', async () => {
    const id = await customer('A', 'a@example.com')
    await expect(as('bot', () => invitations.invite([id], send))).rejects.toThrow(PersonRequiredToInviteError)
    expect(
      await db.select().from(customerInvitations).where(eq(customerInvitations.contractorId, id)),
    ).toEqual([])
  })
})
