import { Router } from 'express';
import { z } from 'zod';
import { requireAuth } from '../middleware/auth.js';
import { supabaseAdmin } from '../config/supabase.js';
import { AppError } from '../middleware/errorHandler.js';

const router = Router();

function normalizeSession(value) {
  const text = String(value ?? '').trim().normalize('NFKC')
    .replace(/[०-९]/g, (digit) => String(digit.charCodeAt(0) - '०'.charCodeAt(0)));
  const match = /^(\d{2}|\d{4,})\s*(?:[-–—−/]|to|से)\s*(\d{2}|\d{4,})$/iu.exec(text);
  if (!match) return '';

  const [, startText, endText] = match;
  const fullYear = startText.length >= 4 ? startText : endText.length >= 4 ? endText : '2000';
  const century = (BigInt(fullYear) / 100n) * 100n;
  const start = BigInt(startText) + (startText.length === 2 ? century : 0n);
  const end = BigInt(endText) + (endText.length === 2 ? century : 0n);
  if (start <= 0n || end <= start) return '';

  return `${String(start).padStart(4, '0')}-${String(end).padStart(4, '0')}`;
}

const updateProfileSchema = z.object({
  full_name: z.string().min(2).max(100).optional(),
  bio: z.string().max(1000).optional().nullable(),
  registration_number: z.string().max(50).optional().nullable(),
  roll_number: z.string().max(50).optional().nullable(),
  academic_year: z.string().max(20).optional().nullable(),
  semester: z.union([z.number().int().min(1).max(12), z.string()]).optional().nullable(),
  session_year: z.string().trim().max(100).optional().nullable(),
  branch: z.string().trim().max(80).optional().nullable(),
  department_id: z.string().uuid().optional().nullable(),
  skills: z.array(z.string()).optional().nullable(),
  github_url: z.string().url().optional().nullable().or(z.literal('')),
  linkedin_url: z.string().url().optional().nullable().or(z.literal('')),
  portfolio_url: z.string().url().optional().nullable().or(z.literal('')),
  avatar_url: z.string().url().optional().nullable().or(z.literal('')),
});

router.get('/', requireAuth, async (req, res, next) => {
  try {
    res.json({
      user: {
        id: req.user.id,
        email: req.user.email,
        email_confirmed_at: req.user.email_confirmed_at,
      },
      profile: req.profile,
    });
  } catch (err) {
    next(err);
  }
});

router.patch('/profile', requireAuth, async (req, res, next) => {
  try {
    const parsed = updateProfileSchema.parse(req.body);
    const { role, id, created_at, updated_at, ...safeUpdates } = parsed;

    if (Object.keys(safeUpdates).length === 0) {
      throw AppError(400, 'NO_UPDATES', 'No valid fields to update');
    }

    if (safeUpdates.session_year !== undefined) {
      if (!safeUpdates.session_year) {
        safeUpdates.session_year = null;
      } else {
        const session = normalizeSession(safeUpdates.session_year);
        if (!session) {
          throw AppError(400, 'INVALID_SESSION', 'Enter a valid session with the start year first, e.g. 2026-2027');
        }
        safeUpdates.session_year = session;
      }
    }

    const { data, error } = await supabaseAdmin
      .from('profiles')
      .update({
        ...safeUpdates,
        updated_at: new Date().toISOString(),
      })
      .eq('id', req.user.id)
      .select()
      .single();

    if (error) {
      console.error('[me/profile]', error);
      throw AppError(500, 'UPDATE_FAILED', 'Failed to update profile');
    }

    res.json({ profile: data });
  } catch (err) {
    next(err);
  }
});

export default router;
