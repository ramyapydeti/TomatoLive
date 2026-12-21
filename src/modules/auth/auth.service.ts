import bcrypt from 'bcryptjs';
import { withTransaction, pool } from '../../config/db';
import { AppError } from '../../common/errors';
import { signAccessToken, UserRole } from '../../common/middleware/auth';
import { LoginInput, RegisterInput } from './auth.schema';

const BCRYPT_ROUNDS = 10;

interface AuthResult {
  user: {
    id: string;
    email: string;
    role: UserRole;
    actor_id: string;
  };
  token: string;
}

export async function registerUser(input: RegisterInput): Promise<AuthResult> {
  // Public registration can never create ADMIN accounts.
  if (input.role === 'ADMIN') {
    throw new AppError(
      403,
      'ADMIN_REGISTRATION_FORBIDDEN',
      'Public registration cannot create an ADMIN account',
    );
  }

  if (input.role === 'RESTAURANT' && (input.lat === undefined || input.lng === undefined)) {
    throw new AppError(
      400,
      'VALIDATION_ERROR',
      'Restaurant registration requires lat and lng',
    );
  }

  const normalizedEmail = input.email.trim().toLowerCase();
  const passwordHash = await bcrypt.hash(input.password, BCRYPT_ROUNDS);

  try {
    return await withTransaction(async (client) => {
      const userRes = await client.query<{ id: string; email: string; role: UserRole }>(
        `INSERT INTO users (email, password_hash, role)
         VALUES ($1, $2, $3)
         RETURNING id, email, role`,
        [normalizedEmail, passwordHash, input.role],
      );
      const user = userRes.rows[0];

      let actorId: string;
      if (input.role === 'CUSTOMER') {
        const res = await client.query<{ id: string }>(
          `INSERT INTO customers (user_id, name, default_lat, default_lng)
           VALUES ($1, $2, $3, $4)
           RETURNING id`,
          [user.id, input.name.trim(), input.lat ?? null, input.lng ?? null],
        );
        actorId = res.rows[0].id;
      } else if (input.role === 'RESTAURANT') {
        const res = await client.query<{ id: string }>(
          `INSERT INTO restaurants (user_id, name, lat, lng)
           VALUES ($1, $2, $3, $4)
           RETURNING id`,
          [user.id, input.name.trim(), input.lat, input.lng],
        );
        actorId = res.rows[0].id;
      } else {
        const res = await client.query<{ id: string }>(
          `INSERT INTO riders (user_id, name, capacity, status)
           VALUES ($1, $2, $3, 'OFFLINE')
           RETURNING id`,
          [user.id, input.name.trim(), input.capacity ?? 2],
        );
        actorId = res.rows[0].id;
      }

      const token = signAccessToken({
        sub: user.id,
        role: user.role,
        actor_id: actorId,
      });

      return {
        user: {
          id: user.id,
          email: user.email,
          role: user.role,
          actor_id: actorId,
        },
        token,
      };
    });
  } catch (err: unknown) {
    const pgErr = err as { code?: string };
    if (pgErr.code === '23505') {
      throw new AppError(409, 'EMAIL_EXISTS', 'An account with this email already exists');
    }
    throw err;
  }
}

export async function loginUser(input: LoginInput): Promise<AuthResult> {
  const normalizedEmail = input.email.trim().toLowerCase();

  const userRes = await pool.query<{
    id: string;
    email: string;
    password_hash: string;
    role: UserRole;
  }>(
    `SELECT id, email, password_hash, role
     FROM users
     WHERE email = $1`,
    [normalizedEmail],
  );

  if (userRes.rowCount === 0) {
    throw new AppError(401, 'INVALID_CREDENTIALS', 'Invalid email or password');
  }

  const user = userRes.rows[0];
  const valid = await bcrypt.compare(input.password, user.password_hash);
  if (!valid) {
    throw new AppError(401, 'INVALID_CREDENTIALS', 'Invalid email or password');
  }

  let actorId = user.id;
  if (user.role === 'CUSTOMER') {
    const r = await pool.query<{ id: string }>('SELECT id FROM customers WHERE user_id = $1', [
      user.id,
    ]);
    actorId = r.rows[0]?.id ?? user.id;
  } else if (user.role === 'RESTAURANT') {
    const r = await pool.query<{ id: string }>('SELECT id FROM restaurants WHERE user_id = $1', [
      user.id,
    ]);
    actorId = r.rows[0]?.id ?? user.id;
  } else if (user.role === 'RIDER') {
    const r = await pool.query<{ id: string }>('SELECT id FROM riders WHERE user_id = $1', [
      user.id,
    ]);
    actorId = r.rows[0]?.id ?? user.id;
  }

  const token = signAccessToken({
    sub: user.id,
    role: user.role,
    actor_id: actorId,
  });

  return {
    user: {
      id: user.id,
      email: user.email,
      role: user.role,
      actor_id: actorId,
    },
    token,
  };
}
