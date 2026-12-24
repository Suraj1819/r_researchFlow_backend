import { Router } from 'express';
import { requireAuth, requireRole } from '../middleware/auth.js';
import { supabaseAdmin } from '../config/supabase.js';
import { AppError } from '../middleware/errorHandler.js';

const router = Router();
const STAFF = ['faculty', 'reviewer', 'coordinator', 'admin'];
const REVIEWABLE = ['submitted', 'under_review', 'changes_requested', 'approved', 'rejected'];
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const PAGE = 500;
const own = (row, key, id) => row?.[key] === id;
const newest = (a, b) => (Date.parse(b.updated_at || b.created_at || b.submitted_at) || 0) - (Date.parse(a.updated_at || a.created_at || a.submitted_at) || 0);

router.use(requireAuth, requireRole(...STAFF), (req, res, next) => {
  res.set('Cache-Control', 'private, no-store');
  // Never trust a faculty ID received from query parameters or the request body.
  if (!req.user?.id || req.profile?.id !== req.user.id || req.profile?.is_active === false) {
    return next(AppError(403, 'FORBIDDEN', 'Active faculty account required'));
  }
  next();
});

function rowsOrThrow(result) {
  if (result.error) {
    console.error('[faculty-workspace]', result.error.code, result.error.message);
    throw AppError(500, 'QUERY_FAILED', 'Unable to load your faculty workspace');
  }
  return result.data || [];
}

// Stable keyset pagination, avoiding Supabase's default row limit. Every page is scoped.
async function allRows(build) {
  let cursor;
  const rows = [];
  for (;;) {
    let query = build().order('id', { ascending: true }).limit(PAGE);
    if (cursor) query = query.gt('id', cursor);
    const batch = rowsOrThrow(await query);
    if (!batch.length) break;
    rows.push(...batch);
    const next = batch[batch.length - 1]?.id;
    if (!next || cursor === next) throw AppError(500, 'QUERY_FAILED', 'Invalid pagination cursor');
    cursor = next;
    // Continue until empty, even when a deployment has a lower configured row limit.
  }
  return rows;
}
const chunks = (values, n = 100) => Array.from({ length: Math.ceil(values.length / n) }, (_, i) => values.slice(i*n, (i+1)*n));
async function profileMap(ids) {
  const result = new Map();
  for (const part of chunks([...new Set(ids.filter(Boolean))])) {
    const rows = rowsOrThrow(await supabaseAdmin.from('profiles').select('id,full_name,email').in('id', part));
    for (const row of rows) result.set(row.id, row);
  }
  return result;
}

function assignedProjects(id, fields) {
  return supabaseAdmin.from('projects').select(fields)
    .eq('visibility', 'faculty')
    .contains('assigned_faculty_ids', [id])
    .in('status', REVIEWABLE);
}
function ownGroups(id, fields) {
  return supabaseAdmin.from('submission_groups').select(fields).eq('created_by', id);
}
function ownMeetings(id, fields) {
  return supabaseAdmin.from('supervision_meetings').select(fields).eq('faculty_id', id);
}
function scoped(handler) {
  return async (req, res, next) => {
    try {
      const id = req.user.id;
      const result = await handler(id, req);
      res.json({ ...result, faculty_id: id });
    } catch (error) { next(error); }
  };
}

// Initial overview: compact scoped projections only, never fetch descriptions,
// review feedback, meeting participants, conversation bodies or profile joins.
router.get('/summary', scoped(async id => {
  const [projectRows, groupRows, meetingRows] = await Promise.all([
    allRows(() => assignedProjects(id, 'id,status,updated_at')),
    allRows(() => ownGroups(id, 'id,created_by,is_published,starts_at,submission_deadline')),
    allRows(() => ownMeetings(id, 'id,faculty_id,status,meeting_date')),
  ]);
  const projects = projectRows.filter(p => REVIEWABLE.includes(p.status));
  const localDate = new Intl.DateTimeFormat('en-CA', {
    timeZone:'Asia/Kolkata', year:'numeric', month:'2-digit', day:'2-digit',
  });
  const dayKey = value => {
    if (!value || !Number.isFinite(new Date(value).getTime())) return null;
    const parts = Object.fromEntries(localDate.formatToParts(new Date(value)).map(p => [p.type,p.value]));
    return parts.year + '-' + parts.month + '-' + parts.day;
  };
  const today = dayKey(new Date());
  const groupSummary = { total:0,published:0,drafts:0,active:0,due_today:0,overdue:0,upcoming:0,no_deadline:0 };
  for (const g of groupRows.filter(g => own(g,'created_by',id))) {
    groupSummary.total++;
    const start = dayKey(g.starts_at), deadline = dayKey(g.submission_deadline);
    if (g.is_published === false) groupSummary.drafts++;
    else {
      groupSummary.published++;
      if ((!start || start <= today) && (!deadline || deadline >= today)) groupSummary.active++;
    }
    if (!deadline) groupSummary.no_deadline++;
    else if (deadline === today) groupSummary.due_today++;
    else if (deadline < today) groupSummary.overdue++;
    else groupSummary.upcoming++;
  }
  const meetingSummary = {total:0,scheduled:0,completed:0,cancelled:0,other:0,today:0,upcoming:0};
  for (const m of meetingRows.filter(m => own(m,'faculty_id',id))) {
    meetingSummary.total++;
    const status = String(m.status || '').trim().toLowerCase(), day = dayKey(m.meeting_date);
    if (status === 'scheduled') {
      meetingSummary.scheduled++;
      if (day === today) meetingSummary.today++;
      if (day && day >= today) meetingSummary.upcoming++;
    } else if (status === 'completed') meetingSummary.completed++;
    else if (['cancelled','canceled'].includes(status)) meetingSummary.cancelled++;
    else meetingSummary.other++;
  }
  const by_status = Object.fromEntries(REVIEWABLE.map(status => [status, 0]));
  for (const p of projects) by_status[p.status]++;
  // Store just a count per India-local date, matching the UI.
  const activity = {};
  // Eight calendar days cover the client's local seven-day window even near midnight.
  const cutoff = Date.now() - 8 * 86400000;
  for (const p of projects) {
    const time = Date.parse(p.updated_at);
    if (Number.isFinite(time) && time >= cutoff) {
      const day = dayKey(time);
      activity[day] = (activity[day] || 0) + 1;
    }
  }
  return {
    stats: { total_projects:projects.length, by_status,
      active: by_status.submitted + by_status.under_review + by_status.changes_requested,
      awaiting_review: by_status.submitted + by_status.under_review,
      recent_projects: Object.entries(activity).map(([updated_at,count]) => ({updated_at,count}))
    },
    groups:groupSummary, meetings:meetingSummary,
  };
}));

router.get('/projects', scoped(async id => {
  const rows = await allRows(() => assignedProjects(id, `
    id,project_code,title,short_description,project_type,ownership_mode,visibility,assigned_faculty_ids,status,
    stage,target_end_date,submitted_at,updated_at,created_at,current_revision,created_by,
    creator:profiles!projects_created_by_fkey(id,full_name),
    category:project_categories(id,name)
  `));
  // Defence in depth if a future backend refactor changes a filter.
  const projects = rows.filter(p => p.visibility === 'faculty' && Array.isArray(p.assigned_faculty_ids) &&
    p.assigned_faculty_ids.includes(id) && REVIEWABLE.includes(p.status)).sort(newest);
  // Reviews by another assigned faculty are not included in this faculty's feedback.
  const reviewMap = new Map();
  for (const part of chunks(projects.map(p => p.id))) {
    const ownReviews = await allRows(() => supabaseAdmin.from('project_reviews')
      .select('id,project_id,reviewer_id,revision,decision,overall_comment,created_at')
      .eq('reviewer_id', id).in('project_id', part));
    for (const review of ownReviews.filter(r => own(r, 'reviewer_id', id)).sort(newest)) {
      if (!reviewMap.has(review.project_id)) reviewMap.set(review.project_id, review);
    }
  }
  return {
    projects: projects.map(p => {
      const { assigned_faculty_ids, ...record } = p;
      const review = reviewMap.get(p.id);
      return { ...record, latest_review: review?.revision === p.current_revision ? review : null };
    }),
  };
}));

router.get('/groups', scoped(async id => {
  const groups = (await allRows(() => ownGroups(id, '*')))
    .filter(group => own(group,'created_by',id)).sort(newest);
  return { groups };
}));

router.get('/groups/:groupId', scoped(async (id, req) => {
  const groupId = req.params.groupId;
  if (!UUID.test(groupId)) throw AppError(400, 'VALIDATION_ERROR', 'Invalid group ID');
  const group = rowsOrThrow(await ownGroups(id, 'id,created_by').eq('id',groupId).limit(1))[0];
  if (!own(group,'created_by',id)) throw AppError(404, 'NOT_FOUND', 'Group not found');
  const submissions = await allRows(() => supabaseAdmin.from('group_submissions')
    .select('id,group_id,project_title,status,submitted_at,approval_requested_at,student:profiles!group_submissions_student_id_fkey(id,full_name),group_submission_reviews(*)')
    .eq('group_id',groupId));
  // A group owner is allowed to see submissions in their own group.
  return { submissions: submissions.filter(s => s.group_id === groupId).sort(newest).map(s => {
    const { group_submission_reviews: reviews, ...record } = s;
    return { ...record, faculty_review: reviews?.find(r => r.submitted_at === s.submitted_at) || null };
  }) };
}));

router.get('/meetings', scoped(async (id,req) => {
  const meetings = (await allRows(() => ownMeetings(id,
    '*,participants:supervision_meeting_participants(response)'
  ))).filter(m => own(m,'faculty_id',id)).sort(newest);
  return { meetings: meetings.map(m => ({ ...m,
    mentor_name: m.supervisor_display_names?.[0] || m.supervisor_display_name || req.profile.full_name,
    participants: m.participants || [],
  })) };
}));

router.get('/conversations', scoped(async id => {
  const messages = (await allRows(() => supabaseAdmin.from('supervision_messages')
    .select('id,sender_id,recipient_id,created_at,read_at')
    .or(`sender_id.eq.${id},recipient_id.eq.${id}`)))
    .filter(m => m.sender_id === id || m.recipient_id === id).sort(newest);
  const conversations = new Map();
  for (const m of messages) {
    const other = m.sender_id === id ? m.recipient_id : m.sender_id;
    if (!conversations.has(other)) conversations.set(other, { other, last_message:m, unread_count:0 });
    if (m.recipient_id === id && !m.read_at) conversations.get(other).unread_count++;
  }
  const profiles = await profileMap([...conversations.keys()]);
  const latestBodies = new Map();
  for (const part of chunks([...conversations.values()].map(c => c.last_message.id))) {
    const latest = rowsOrThrow(await supabaseAdmin.from('supervision_messages')
      .select('id,sender_id,recipient_id,message').in('id',part)
      .or(`sender_id.eq.${id},recipient_id.eq.${id}`));
    for (const m of latest) {
      if (m.sender_id === id || m.recipient_id === id) latestBodies.set(m.id,m.message);
    }
  }
  return { conversations: [...conversations.values()].map(({other,...c}) => ({
    ...c,last_message:{...c.last_message,message:latestBodies.get(c.last_message.id) || null},
    user:profiles.get(other) || { id:other,full_name:'User' }
  })) };
}));

router.get('/notes', scoped(async id => {
  const notes = (await allRows(() => supabaseAdmin.from('supervision_notes').select('id,faculty_id,student_id,meeting_id,project_id,summary,next_steps,follow_up_date,created_at').eq('faculty_id',id)))
    .filter(n => own(n,'faculty_id',id)).sort(newest);
  const profiles = await profileMap(notes.map(n => n.student_id));
  return { notes: notes.map(n => ({...n,student:profiles.get(n.student_id) || null})) };
}));

router.get('/notifications', scoped(async id => {
  const notifications = (await allRows(() => supabaseAdmin.from('notifications')
    .select('id,recipient_id,title,message,type,is_read,created_at').eq('recipient_id',id)))
    .filter(n => own(n,'recipient_id',id)).sort(newest);
  return { notifications };
}));

// Student lookup is scoped too: an exact identifier is not sufficient to read
// a student who has no relationship with this faculty's own workspace.
async function hasLink(table, column, ids, studentId, studentColumn='student_id') {
  for (const part of chunks(ids)) {
    const result = await supabaseAdmin.from(table).select(column).in(column,part).eq(studentColumn,studentId).limit(1);
    if (rowsOrThrow(result).length) return true;
  }
  return false;
}
async function associated(id, studentId) {
  const [projects, groups, meetings] = await Promise.all([
    allRows(() => assignedProjects(id,'id,created_by')),
    allRows(() => ownGroups(id,'id')),
    allRows(() => ownMeetings(id,'id')),
  ]);
  if (projects.some(p => p.created_by === studentId)) return true;
  const projectIds=projects.map(p=>p.id), groupIds=groups.map(g=>g.id), meetingIds=meetings.map(m=>m.id);
  // Only active project members are considered associated.
  for (const part of chunks(projectIds)) {
    if (rowsOrThrow(await supabaseAdmin.from('project_members').select('project_id').in('project_id',part)
      .eq('student_id',studentId).eq('membership_status','active').limit(1)).length) return true;
  }
  if (await hasLink('group_submissions','group_id',groupIds,studentId)) return true;
  if (await hasLink('group_submission_team','group_id',groupIds,studentId)) return true;
  if (await hasLink('submission_group_members','group_id',groupIds,studentId)) return true;
  if (await hasLink('supervision_meeting_participants','meeting_id',meetingIds,studentId)) return true;
  if (rowsOrThrow(await supabaseAdmin.from('supervision_notes').select('id').eq('student_id',studentId).eq('faculty_id',id).limit(1)).length) return true;
  return rowsOrThrow(await supabaseAdmin.from('supervision_messages').select('id')
    .or(`and(sender_id.eq.${id},recipient_id.eq.${studentId}),and(sender_id.eq.${studentId},recipient_id.eq.${id})`).limit(1)).length > 0;
}
router.post('/student-lookup', scoped(async (id,req) => {
  const registration=String(req.body?.registrationNumber || '').trim();
  const roll=String(req.body?.rollNumber || '').trim();
  if (!registration || !roll || registration.length>100 || roll.length>100) throw AppError(400,'VALIDATION_ERROR','Enter both identifiers');
  const escapePattern = value => value.replace(/[\\%_*]/g, match => '\\'+match);
  const candidates=rowsOrThrow(await supabaseAdmin.from('profiles')
    .select('id,full_name,registration_number,roll_number,branch,semester,session_year,academic_year')
    .eq('role','student').eq('is_active',true)
    .ilike('registration_number',escapePattern(registration)).ilike('roll_number',escapePattern(roll)).limit(20));
  for(const student of candidates) {
    if(!UUID.test(student.id) || student.registration_number?.trim().toLowerCase()!==registration.toLowerCase() ||
      student.roll_number?.trim().toLowerCase()!==roll.toLowerCase()) continue;
    if(await associated(id,student.id)) return {student};
  }
  return {student:null};
}));

export default router;
