import { Router, Request, Response, NextFunction } from 'express';
import { validateBody } from '../../common/middleware/validate';
import { loginSchema, registerSchema } from './auth.schema';
import { loginUser, registerUser } from './auth.service';

export const authRouter = Router();

authRouter.post(
  '/register',
  validateBody(registerSchema),
  async (req: Request, res: Response, next: NextFunction) => {
    try {
      const result = await registerUser(req.body);
      res.status(201).json(result);
    } catch (err) {
      next(err);
    }
  },
);

authRouter.post(
  '/login',
  validateBody(loginSchema),
  async (req: Request, res: Response, next: NextFunction) => {
    try {
      const result = await loginUser(req.body);
      res.status(200).json(result);
    } catch (err) {
      next(err);
    }
  },
);
