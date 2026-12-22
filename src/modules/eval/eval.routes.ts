import crypto from 'crypto';
import bcrypt from 'bcryptjs';
import { Router, Request, Response, NextFunction } from 'express';
import { z } from 'zod';
import { env } from '../../config/env';
import { withTransaction } from '../../config/db';
import { ensureRedisConnected, redis } from '../../config/redis';
import { AppError } from '../../common/errors';
import { signAccessToken } from '../../common/middleware/auth';
import { validateBody } from '../../common/middleware/validate';
import { riderHeartbeatKey, ridersGeoKey } from '../locations/locations.service';

const evalActorsSchema = z.object({
  riders: z.number().int().min(0).max(500),
  restaurants: z.number().int().min(0).max(200),
  customers: z.number().int().min(0).max(500),
  near: z.object({
    lat: z.number().min(-90).max(90),
    lng: z.number().min(-180).max(180),
  }),
  rider_capacity: z.number().int().positive().max(20).default(2),
});

export const evalRouter = Router();

evalRouter.post(
  '/actors',
  validateBody(evalActorsSchema),
  async (req: Request, res: Response, next: NextFunction) => {
    try {
      if (!env.ENABLE_EVAL_ENDPOINTS) {
        throw new AppError(
          404,
          'NOT_FOUND',
          'Evaluation endpoints are disabled',
        );
      }

      const { riders, restaurants, customers, near, rider_capacity } = req.body as z.infer<
        typeof evalActorsSchema
      >;
      const batchId = crypto.randomBytes(6).toString('hex');
      const placeholderHash = await bcrypt.hash(crypto.randomBytes(16).toString('hex'), 6);

      const response = await withTransaction(async (client) => {
        const riderOut: Array<{ id: string; token: string; capacity: number }> = [];
        const riderGeoSeeds: Array<{ id: string; lat: number; lng: number }> = [];
        const restaurantOut: Array<{ id: string; token: string }> = [];
        const customerOut: Array<{ id: string; token: string }> = [];

        for (let i = 0; i < riders; i++) {
          const email = `eval-rider-${batchId}-${i}@tomato.local`;
          const u = await client.query<{ id: string }>(
            `INSERT INTO users (email, password_hash, role) VALUES ($1, $2, 'RIDER') RETURNING id`,
            [email, placeholderHash],
          );
          const jitterLat = near.lat + (i % 10) * 0.001;
          const jitterLng = near.lng + Math.floor(i / 10) * 0.001;
          const r = await client.query<{ id: string }>(
            `INSERT INTO riders (user_id, name, capacity, status, last_lat, last_lng, last_location_at)
             VALUES ($1, $2, $3, 'ONLINE', $4, $5, clock_timestamp())
             RETURNING id`,
            [u.rows[0].id, `Eval Rider ${i}`, rider_capacity, jitterLat, jitterLng],
          );
          const riderId = r.rows[0].id;
          const token = signAccessToken({
            sub: u.rows[0].id,
            role: 'RIDER',
            actor_id: riderId,
          });
          riderOut.push({ id: riderId, token, capacity: rider_capacity });
          riderGeoSeeds.push({ id: riderId, lat: jitterLat, lng: jitterLng });
        }

        for (let i = 0; i < restaurants; i++) {
          const email = `eval-restaurant-${batchId}-${i}@tomato.local`;
          const u = await client.query<{ id: string }>(
            `INSERT INTO users (email, password_hash, role) VALUES ($1, $2, 'RESTAURANT') RETURNING id`,
            [email, placeholderHash],
          );
          const jitterLat = near.lat + (i % 5) * 0.0015;
          const jitterLng = near.lng + Math.floor(i / 5) * 0.0015;
          const r = await client.query<{ id: string }>(
            `INSERT INTO restaurants (user_id, name, lat, lng)
             VALUES ($1, $2, $3, $4)
             RETURNING id`,
            [u.rows[0].id, `Eval Restaurant ${i}`, jitterLat, jitterLng],
          );
          const restaurantId = r.rows[0].id;
          const token = signAccessToken({
            sub: u.rows[0].id,
            role: 'RESTAURANT',
            actor_id: restaurantId,
          });
          restaurantOut.push({ id: restaurantId, token });
        }

        for (let i = 0; i < customers; i++) {
          const email = `eval-customer-${batchId}-${i}@tomato.local`;
          const u = await client.query<{ id: string }>(
            `INSERT INTO users (email, password_hash, role) VALUES ($1, $2, 'CUSTOMER') RETURNING id`,
            [email, placeholderHash],
          );
          const jitterLat = near.lat + (i % 10) * 0.0012;
          const jitterLng = near.lng + Math.floor(i / 10) * 0.0012;
          const c = await client.query<{ id: string }>(
            `INSERT INTO customers (user_id, name, default_lat, default_lng)
             VALUES ($1, $2, $3, $4)
             RETURNING id`,
            [u.rows[0].id, `Eval Customer ${i}`, jitterLat, jitterLng],
          );
          const customerId = c.rows[0].id;
          const token = signAccessToken({
            sub: u.rows[0].id,
            role: 'CUSTOMER',
            actor_id: customerId,
          });
          customerOut.push({ id: customerId, token });
        }

        return {
          riderOut,
          riderGeoSeeds,
          restaurantOut,
          customerOut,
        };
      });

      // Seed eval riders into Redis GEO + active heartbeat AFTER DB commit.
      if (response.riderGeoSeeds.length > 0) {
        await ensureRedisConnected(redis);
        const pipeline = redis.pipeline();
        const geoKey = ridersGeoKey();
        const nowIso = new Date().toISOString();
        for (const seed of response.riderGeoSeeds) {
          pipeline.geoadd(geoKey, seed.lng, seed.lat, seed.id);
          pipeline.set(
            riderHeartbeatKey(seed.id),
            nowIso,
            'EX',
            env.RIDER_OFFLINE_AFTER_SECONDS,
          );
        }
        await pipeline.exec();
      }

      res.status(201).json({
        riders: response.riderOut,
        restaurants: response.restaurantOut,
        customers: response.customerOut,
      });
    } catch (err) {
      next(err);
    }
  },
);
