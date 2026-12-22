import { z } from 'zod';

export const updateLocationSchema = z.object({
  lat: z.number().finite().min(-90).max(90),
  lng: z.number().finite().min(-180).max(180),
  recorded_at: z.union([z.string().datetime(), z.number().finite().positive()]).optional(),
});

export type UpdateLocationInput = z.infer<typeof updateLocationSchema>;
