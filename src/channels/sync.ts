import { FeedConsumer } from '../change-feed/feed.js'
import type { ChangeEvent } from '../change-feed/types.js'
import type { Database } from '../db/client.js'
import { ChannelError, type ChannelProductInput, type SalesChannelAdapter } from './contract.js'
import { ChannelMappings } from './mappings.js'
import { ChannelOutbound, type OutboundItem } from './outbound.js'
import { ChannelPublications, decidePublication } from './publications.js'
import type { StockSource } from './stock.js'
import { ChannelStock } from './stock.js'

/**
 * Where the channel layer reads the catalog.
 *
 * A port, because the catalog belongs to another capability. The channel layer
 * must never grow its own copy of what a product is - two answers to that
 * question is how a shop ends up showing a price nobody set.
 */
export interface CatalogSource {
  /** The product as a channel should see it, or `null` if it is gone. */
  productFor(productLocalId: string): Promise<ChannelProductInput | null>
  /**
   * What each customer group pays for the variants of a product, where that
   * differs from the price on the variant itself. A null amount says the group
   * has no price of its own. Omitted by a source that knows no groups.
   */
  groupPricesFor?(productLocalId: string): Promise<readonly CatalogGroupPrice[]>
  /** Which product a variant belongs to. */
  productIdForVariant(variantLocalId: string): Promise<string | null>
}

export interface CatalogGroupPrice {
  readonly variantLocalId: string
  readonly customerGroup: string
  readonly currency: string
  readonly priceMinor: number | null
}

export interface ChannelSyncOptions {
  readonly catalog: CatalogSource
  readonly stock?: StockSource
}

/** What the journal said, translated into work owed to a channel. */
export interface SyncResult {
  readonly delivered: number
  readonly queued: number
  readonly skipped: number
}

/**
 * Turns changes in the core into work for one channel.
 *
 * The journal is the only input: the core never calls a channel while saving,
 * so a slow or broken shop cannot make a stock receipt fail. What each channel
 * has caught up with is its own cursor, so one channel being down does not hold
 * back the others - or the marketplace feeds, or the search index.
 */
export class ChannelSync {
  private readonly consumer: FeedConsumer
  private readonly mappings: ChannelMappings
  private readonly publications: ChannelPublications
  private readonly outbound: ChannelOutbound
  private readonly stock: ChannelStock | null

  constructor(
    db: Database,
    private readonly channel: string,
    private readonly options: ChannelSyncOptions,
  ) {
    this.consumer = new FeedConsumer(db, `channel:${channel}`)
    this.mappings = new ChannelMappings(db)
    this.publications = new ChannelPublications(db)
    this.outbound = new ChannelOutbound(db)
    this.stock = options.stock === undefined ? null : new ChannelStock(db, options.stock)
  }

  get consumerName(): string {
    return `channel:${this.channel}`
  }

  async register(): Promise<void> {
    await this.consumer.register()
  }

  /** Reads the journal and queues whatever this channel now owes. */
  async pull(): Promise<SyncResult> {
    let queued = 0
    let skipped = 0

    const result = await this.consumer.drain(async (event) => {
      const handled = await this.translate(event)
      if (handled) queued += 1
      else skipped += 1
    })

    return { delivered: result.delivered, queued, skipped }
  }

  private async translate(event: ChangeEvent): Promise<boolean> {
    switch (event.entityType) {
      case 'product':
        return this.onProductChanged(event)
      case 'variant':
        return this.onVariantChanged(event)
      case 'stock':
        return this.onStockChanged(event.entityId)
      case 'price':
        return this.onPriceChanged(event)
      default:
        // Not everything in the journal concerns a shop: ledger entries and
        // staff changes pass through untouched.
        return false
    }
  }

  private async onProductChanged(event: ChangeEvent): Promise<boolean> {
    if (event.kind === 'deleted') {
      const externalId = await this.mappings.externalIdFor(this.channel, 'product', event.entityId)
      if (externalId === null) return false
      await this.outbound.enqueue(this.channel, 'unpublish', event.entityId, { externalId })
      return true
    }

    // Nothing to show, and nothing shown: not this channel's business. But a
    // product that is listed and may no longer be has to be taken down.
    const product = await this.options.catalog.productFor(event.entityId)
    if (product === null && !(await this.isListed(event.entityId))) return false

    await this.outbound.enqueue(this.channel, 'product', event.entityId, {
      productLocalId: event.entityId,
    })
    return true
  }

  private async onVariantChanged(event: ChangeEvent): Promise<boolean> {
    const productId = await this.options.catalog.productIdForVariant(event.entityId)
    if (productId === null) return false
    await this.outbound.enqueue(this.channel, 'product', productId, { productLocalId: productId })
    return true
  }

  /**
   * A price change republishes the product the price belongs to.
   *
   * Every price change, not only the ones in this channel's list: which list a
   * channel presents is the projection's business, and a sync that tried to
   * decide it here would need a second copy of that rule. Republishing a
   * product whose shown price did not change costs one call; failing to
   * republish one whose price did leaves a stale price on the shelf.
   */
  private async onPriceChanged(event: ChangeEvent): Promise<boolean> {
    // The journal names a price as "<variant>:<price list>".
    const variantLocalId = event.entityId.split(':')[0] ?? ''
    if (variantLocalId === '') return false
    return this.onVariantChanged({ ...event, entityId: variantLocalId })
  }

  private async onStockChanged(variantLocalId: string): Promise<boolean> {
    if (this.stock === null) return false
    await this.stock.publish(this.channel, [variantLocalId])
    return true
  }

  /**
   * Sends what is queued.
   *
   * The decision to withhold a product is taken here rather than when queueing:
   * a channel's capabilities can change, and a product held back yesterday for
   * a channel that could not enforce customer groups should go out today if it
   * can.
   */
  async push(adapter: SalesChannelAdapter): Promise<{ sent: number; failed: number }> {
    const result = await this.outbound.dispatch(this.channel, async (item) => {
      await this.send(adapter, item)
    })
    return { sent: result.sent, failed: result.failed }
  }

  private async send(adapter: SalesChannelAdapter, item: OutboundItem): Promise<void> {
    switch (item.kind) {
      case 'product': {
        const localId = String(item.payload['productLocalId'] ?? item.subject)
        const product = await this.options.catalog.productFor(localId)
        // No longer for this audience - its price removed, say - or not allowed
        // on this channel: take the listing down rather than leave it selling
        // at a price nobody holds any more.
        if (product === null || !decidePublication(product, adapter.capabilities).publish) {
          await this.takeDown(adapter, localId)
          return
        }

        const existing = await this.mappings.externalIdFor(this.channel, 'product', localId)
        const published = await adapter.publishProduct(product, existing ?? undefined)
        await this.mappings.link(this.channel, 'product', localId, published.externalId)
        await this.mappings.linkMany(this.channel, 'variant', [...published.variants])
        await this.sendGroupPrices(adapter, product)
        return
      }

      case 'unpublish': {
        await adapter.unpublishProduct(String(item.payload['externalId'] ?? ''))
        await this.mappings.unlink(this.channel, 'product', item.subject)
        return
      }

      case 'stock': {
        const level = item.payload as unknown as { variantLocalId: string; available: number }
        await adapter.publishStock([level])
        return
      }

      case 'price': {
        await adapter.publishPrices([item.payload as never])
        return
      }

      case 'order_status': {
        await adapter.publishOrderStatus(item.payload as never)
        return
      }

      case 'customer_group': {
        if (adapter.publishCustomerGroups === undefined) return
        await adapter.publishCustomerGroups([item.payload as never])
        return
      }
    }
  }

  private async isListed(productLocalId: string): Promise<boolean> {
    return (await this.mappings.externalIdFor(this.channel, 'product', productLocalId)) !== null
  }

  private async takeDown(adapter: SalesChannelAdapter, productLocalId: string): Promise<void> {
    const known = await this.mappings.externalIdFor(this.channel, 'product', productLocalId)
    if (known === null) return
    await adapter.unpublishProduct(known)
    await this.mappings.unlink(this.channel, 'product', productLocalId)
  }

  /**
   * Sends the group prices of a product that has just been published.
   *
   * With the product rather than as work of their own: a price cannot be placed
   * on a variant the channel does not hold yet, and if this fails the product
   * stays queued, so nobody goes on paying a price that has been changed.
   */
  private async sendGroupPrices(adapter: SalesChannelAdapter, product: ChannelProductInput): Promise<void> {
    if (!adapter.capabilities.customerGroups || !adapter.capabilities.priceLists) return
    const all = (await this.options.catalog.groupPricesFor?.(product.localId)) ?? []
    const published = new Set(product.variants.map((variant) => variant.localId))
    const prices = all.filter((price) => published.has(price.variantLocalId))

    const held = prices.flatMap(({ priceMinor, ...price }) =>
      priceMinor === null ? [] : [{ ...price, priceMinor }],
    )
    const gone = prices.flatMap(({ priceMinor, ...price }) => (priceMinor === null ? [price] : []))

    if (held.length > 0) await adapter.publishPrices(held)
    if (gone.length > 0) {
      if (adapter.withdrawPrices === undefined) {
        throw new ChannelError(this.channel, 'holds group prices but cannot withdraw them')
      }
      await adapter.withdrawPrices(gone)
    }
  }

  /** Re-sends everything listed on this channel, ignoring what it thinks it knows. */
  async reproject(): Promise<number> {
    const listed = await this.publications.listedVariants(this.channel)
    const productIds = new Set<string>()

    for (const variantLocalId of listed) {
      const productId = await this.options.catalog.productIdForVariant(variantLocalId)
      if (productId !== null) productIds.add(productId)
    }

    for (const productId of productIds) {
      await this.outbound.enqueue(this.channel, 'product', productId, { productLocalId: productId })
    }
    return productIds.size
  }
}
