import { Router } from 'express';
import { requireAuth } from '../middleware/auth.js';
import { supabaseAdmin } from '../config/supabase.js';
import * as projectService from '../services/projectService.js';

const router = Router();
const clean = value => typeof value === 'string' ? value.trim() : '';
const normalized = value => String(value ?? '').trim().toLowerCase();
const matchIdentifiers = (row, registration, roll) =>
  (!registration || normalized(row.registration_number) === normalized(registration)) &&
  (!roll || normalized(row.roll_number) === normalized(roll));
const publicAcademicProfile = p => ({
  id: p.id,
  full_name: p.full_name ?? null,
  avatar_url: p.avatar_url ?? null,
  registration_number: p.registration_number ?? null,
  roll_number: p.roll_number ?? null,
  branch: p.branch ?? null,
  semester: p.semester ?? null,
  session_year: p.session_year ?? null,
  academic_year: p.academic_year ?? null,
});

// The same columns read by ProfilePage.jsx via AuthContext's profiles table.
const academicColumns = 'id,full_name,avatar_url,registration_number,roll_number,branch,semester,session_year,academic_year';
const likeLiteral = value => value.replace(/[\\%_]/g, '\\$&');
const applyIdentifier = (query, column, value) => !value ? query :
  value.includes('*') ? query.eq(column, value) : query.ilike(column, likeLiteral(value));

async function findAcademicProfiles(registration, roll) {
  // Read only exact matching active student profiles, never the entire directory.
  let query = supabaseAdmin.from('profiles').select(academicColumns)
    .eq('role', 'student').eq('is_active', true);
  query = applyIdentifier(query, 'registration_number', registration);
  query = applyIdentifier(query, 'roll_number', roll);
  const result = await query.limit(3);
  if (!result.error) {
    const rows = (result.data || []).filter(row => matchIdentifiers(row, registration, roll));
    // If both identifiers are supplied, the direct exact result is sufficient.
    // For a single identifier use the already-installed RPC as an additional
    // trim-normalized ambiguity check (stored whitespace may hide duplicates).
    if (rows.length > 1 || (rows.length === 1 && registration && roll)) return rows;
    const fallback = await supabaseAdmin.rpc('rf_team_student_lookup', {
      p_registration: registration || null, p_roll: roll || null,
    });
    if (!fallback.error) {
      const normalizedRows = (fallback.data || []).filter(row => matchIdentifiers(row, registration, roll));
      // The server-side trim-normalized query can find whitespace-padded IDs.
      return normalizedRows.length ? normalizedRows : rows;
    }
    // Direct query succeeded. A missing optional function must not break it.
    return rows;
  }
  // The RPC uses schema-compatible JSON extraction for optional academic fields.
  const fallback = await supabaseAdmin.rpc('rf_team_student_lookup', {
    p_registration: registration || null, p_roll: roll || null,
  });
  if (!fallback.error) return (fallback.data || []).filter(row => matchIdentifiers(row, registration, roll));
  console.error('[student academic lookup]', result.error.code, result.error.message, fallback.error.code);
  throw Object.assign(new Error('Unable to fetch student.'), { code: 'LOOKUP_FAILED' });
}

async function teamLookup(req, res, next, legacy = false) {
  try {
    res.set('Cache-Control', 'private, no-store');
    if (req.profile?.role !== 'student' || req.profile?.is_active === false) {
      return res.status(403).json({ error:{code:'FORBIDDEN',message:'Student access required.'} });
    }
    const registration = clean(req.query.registration_number);
    const roll = clean(req.query.roll_number);
    if ((!registration && !roll) || registration.length > 50 || roll.length > 50) {
      return res.status(400).json({ error:{code:'INVALID_IDENTIFIER',message:'Enter a valid registration or roll number.'} });
    }
    const matches = await findAcademicProfiles(registration, roll);
    if (matches.length > 1)
      return res.status(409).json({ error:{code:'AMBIGUOUS_STUDENT',message:'Multiple matches. Enter both numbers.'} });
    const student = matches[0] ? publicAcademicProfile(matches[0]) : null;
    return res.json(legacy ? {student,students:student ? [student] : []} : {student});
  } catch (error) {
    if (error.code === 'LOOKUP_FAILED') {
      return res.status(500).json({error:{code:'LOOKUP_FAILED',message:'Unable to fetch student.'}});
    }
    return next(error);
  }
}

// Same existing API path, with a compatible academic-lookup response for exact student queries.
router.get('/search', requireAuth, async (req,res,next) => {
  try {
    const registrationNumber = clean(req.query.registration_number);
    const rollNumber = clean(req.query.roll_number);
    const q = clean(req.query.q);
    if (req.query.view === 'team' || (req.profile?.role === 'student' && !q && (registrationNumber || rollNumber))) {
      return teamLookup(req,res,next,true);
    }
    const exclude = clean(req.query.exclude).split(',').map(v=>v.trim()).filter(Boolean);
    if (!registrationNumber && !rollNumber && !q) {
      return res.status(400).json({error:{message:'Enter a registration number or roll number.',code:'SEARCH_QUERY_REQUIRED'}});
    }
    const students = await projectService.searchStudents({registrationNumber,rollNumber,q},exclude);
    return res.json({students});
  } catch (error) { return next(error); }
});

// Backward compatibility for the earlier Wizard patch.
router.get('/team-lookup', requireAuth, (req,res,next) => teamLookup(req,res,next));
export default router;
