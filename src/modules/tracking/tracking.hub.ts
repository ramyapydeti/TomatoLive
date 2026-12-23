import { Response } from 'express';
import Redis from 'ioredis';
import { createRedisClient, ensureRedisConnected } from '../../config/redis';
import { env } from '../../config/env';
import { logger } from '../../config/logger';
import {
  formatSseFrame,
  orderTrackingChannel,
  TrackingEnvelope,
  TrackingEventName,
} from './tracking.events';

interface ConnectedClient {
  res: Response;
  lastEventId: string | null;
}

/**
 * Manages SSE clients for one API server instance using a SINGLE shared
 * Redis Pub/Sub subscriber and a SINGLE shared heartbeat interval timer.
 */
export class TrackingHub {
  private readonly name: string;
  private readonly heartbeatIntervalMs: number;
  private readonly clientsByOrder = new Map<string, Set<ConnectedClient>>();
  private readonly orderByChannel = new Map<string, string>();
  private subscriber: Redis | null = null;
  private heartbeatTimer: NodeJS.Timeout | null = null;
  private initPromise: Promise<void> | null = null;
  private resubscribePromise: Promise<void> | null = null;
  private closed = false;

  constructor(options?: { name?: string; heartbeatIntervalMs?: number }) {
    this.name = options?.name ?? `hub-${process.pid}`;
    this.heartbeatIntervalMs =
      options?.heartbeatIntervalMs ?? env.TRACKING_HEARTBEAT_INTERVAL_MS;
  }

  private async ensureInitialized(): Promise<Redis> {
    if (this.closed) {
      throw new Error('TrackingHub is shut down');
    }
    if (!this.subscriber) {
      this.subscriber = createRedisClient(`tracking-sub-${this.name}`, {
        enableCommandTimeout: false,
        maxRetriesPerRequest: null,
      });

      this.subscriber.on('message', (channel, message) => {
        this.handleRedisMessage(channel, message);
      });

      // Automatically re-subscribe to all active order channels after Redis reconnects.
      this.subscriber.on('ready', () => {
        if (this.closed || !this.subscriber) return;
        const activeChannels = Array.from(this.orderByChannel.keys());
        if (activeChannels.length > 0) {
          const pending = this.subscriber
            .subscribe(...activeChannels)
            .then(() => undefined)
            .catch((err) => {
              logger.warn(
                { err, hub: this.name, count: activeChannels.length },
                'Failed to re-subscribe tracking channels after reconnect',
              );
            })
            .finally(() => {
              if (this.resubscribePromise === pending) {
                this.resubscribePromise = null;
              }
            });
          this.resubscribePromise = pending;
        }
      });
    }

    if (!this.initPromise) {
      this.initPromise = ensureRedisConnected(this.subscriber).catch((err) => {
        this.initPromise = null;
        throw err;
      });
    }
    await this.initPromise;

    if (!this.heartbeatTimer) {
      this.heartbeatTimer = setInterval(() => {
        this.sendHeartbeats();
      }, this.heartbeatIntervalMs);
      this.heartbeatTimer.unref?.();
    }

    return this.subscriber;
  }

  private handleRedisMessage(channel: string, rawMessage: string): void {
    const orderId = this.orderByChannel.get(channel);
    if (!orderId) return;
    const clients = this.clientsByOrder.get(orderId);
    if (!clients || clients.size === 0) return;

    let envelope: TrackingEnvelope;
    try {
      envelope = JSON.parse(rawMessage) as TrackingEnvelope;
    } catch {
      logger.warn({ hub: this.name, channel }, 'Ignoring malformed tracking pub/sub payload');
      return;
    }

    const frame = formatSseFrame(envelope.event, envelope.data, envelope.event_id);
    for (const client of Array.from(clients)) {
      if (envelope.event_id && client.lastEventId === envelope.event_id) {
        continue;
      }
      if (client.res.writableEnded || client.res.destroyed) {
        void this.removeClient(orderId, client);
        continue;
      }
      try {
        client.res.write(frame);
        client.lastEventId = envelope.event_id ?? null;
        if (envelope.event === 'order_completed') {
          client.res.end();
          void this.removeClient(orderId, client);
        }
      } catch {
        void this.removeClient(orderId, client);
      }
    }
  }

  private sendHeartbeats(): void {
    const frame = `: heartbeat ${new Date().toISOString()}\n\n`;
    for (const [orderId, clients] of Array.from(this.clientsByOrder.entries())) {
      for (const client of Array.from(clients)) {
        if (client.res.writableEnded || client.res.destroyed) {
          void this.removeClient(orderId, client);
          continue;
        }
        try {
          client.res.write(frame);
        } catch {
          void this.removeClient(orderId, client);
        }
      }
    }
  }

  public async addClient(
    orderId: string,
    res: Response,
    initialLastEventId: string | null = null,
  ): Promise<() => Promise<void>> {
    const sub = await this.ensureInitialized();
    const channel = orderTrackingChannel(orderId);

    let clients = this.clientsByOrder.get(orderId);
    const isFirstForOrder = !clients || clients.size === 0;
    if (!clients) {
      clients = new Set();
      this.clientsByOrder.set(orderId, clients);
      this.orderByChannel.set(channel, orderId);
    }

    const client: ConnectedClient = {
      res,
      lastEventId: initialLastEventId,
    };
    clients.add(client);

    if (isFirstForOrder) {
      await sub.subscribe(channel);
    }

    let removed = false;
    return async () => {
      if (removed) return;
      removed = true;
      await this.removeClient(orderId, client);
    };
  }

  private async removeClient(orderId: string, client: ConnectedClient): Promise<void> {
    const clients = this.clientsByOrder.get(orderId);
    if (!clients) return;
    clients.delete(client);

    if (clients.size === 0) {
      this.clientsByOrder.delete(orderId);
      const channel = orderTrackingChannel(orderId);
      this.orderByChannel.delete(channel);
      if (this.subscriber && this.subscriber.status === 'ready') {
        await this.subscriber.unsubscribe(channel).catch(() => undefined);
      }
    }
  }

  public sendDirect(
    res: Response,
    event: TrackingEventName,
    data: Record<string, unknown>,
    eventId?: string,
  ): boolean {
    if (res.writableEnded || res.destroyed) return false;
    try {
      res.write(formatSseFrame(event, data, eventId));
      return true;
    } catch {
      return false;
    }
  }

  public getStats(): { activeOrders: number; activeClients: number } {
    let activeClients = 0;
    for (const set of this.clientsByOrder.values()) {
      activeClients += set.size;
    }
    return {
      activeOrders: this.clientsByOrder.size,
      activeClients,
    };
  }

  public async shutdown(): Promise<void> {
    this.closed = true;
    if (this.heartbeatTimer) {
      clearInterval(this.heartbeatTimer);
      this.heartbeatTimer = null;
    }
    for (const [, clients] of this.clientsByOrder.entries()) {
      for (const client of clients) {
        if (!client.res.writableEnded && !client.res.destroyed) {
          client.res.end();
        }
      }
    }
    this.clientsByOrder.clear();
    this.orderByChannel.clear();
    if (this.subscriber) {
      const sub = this.subscriber;
      this.subscriber = null;
      sub.removeAllListeners('message');
      sub.removeAllListeners('ready');
      sub.disconnect();
    }
    this.resubscribePromise = null;
    this.initPromise = null;
  }

  /** Wait for any in-flight post-reconnect SUBSCRIBE command to finish. */
  public async waitForResubscribe(): Promise<void> {
    if (this.resubscribePromise) {
      await this.resubscribePromise;
    }
  }

  /** Helper accessor for tests simulating Redis reconnection */
  public getSubscriberClient(): Redis | null {
    return this.subscriber;
  }
}

export const defaultTrackingHub = new TrackingHub();
