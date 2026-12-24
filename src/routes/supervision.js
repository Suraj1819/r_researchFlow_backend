// server/src/routes/supervision.js

import { Router } from 'express';
import { supabaseAdmin } from '../config/supabase.js';
import { requireAuth, requireRole } from '../middleware/auth.js';

const router = Router();

router.use(requireAuth);

const facultyRoles = ['faculty', 'reviewer', 'coordinator', 'admin'];

const asyncHandler = (handler) => (req, res, next) => {
  Promise.resolve(handler(req, res, next)).catch(next);
};

const fail = (res, status, message, code = 'REQUEST_ERROR') =>
  res.status(status).json({
    error: {
      code,
      message,
    },
  });

const isFaculty = (req) => facultyRoles.includes(req.profile?.role);
const isStudent = (req) => req.profile?.role === 'student';

const profileFields =
  'id, full_name, role, registration_number, roll_number, avatar_url, branch';

const isValidId = (value) =>
  typeof value === 'string' &&
  /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(
    value,
  );

// Manual participants are meeting records, never profile IDs or notification recipients.
const registrationKey = value => String(value ?? '').trim().toLowerCase();
function normalizeManualParticipants(value) {
  if (!Array.isArray(value) || value.length > 100) return null;
  const seen = new Set();
  const result = [];
  for (const item of value) {
    if (!item || typeof item !== 'object' || Array.isArray(item)) return null;
    const fields = [['full_name',120],['registration_number',60],['branch',120]];
    const person = {};
    for (const [key,max] of fields) {
      if (typeof item[key] !== 'string') return null;
      const text = item[key].trim();
      if (!text || text.length > max) return null;
      person[key] = text;
    }
    const reg = registrationKey(person.registration_number);
    if (seen.has(reg)) return null;
    seen.add(reg);
    result.push(person);
  }
  return result;
}
function hasParticipantOverlap(manual, registered) {
  const ids = new Set(manual.map(p => registrationKey(p.registration_number)));
  return registered.some(p => ids.has(registrationKey(p.registration_number)));
}

async function getMeeting(meetingId) {
  const { data, error } = await supabaseAdmin
    .from('supervision_meetings')
    .select('*')
    .eq('id', meetingId)
    .maybeSingle();

  if (error) throw error;
  return data;
}

async function isMeetingParticipant(meetingId, userId) {
  const { data, error } = await supabaseAdmin
    .from('supervision_meeting_participants')
    .select('id')
    .eq('meeting_id', meetingId)
    .eq('student_id', userId)
    .maybeSingle();

  if (error) throw error;
  return Boolean(data);
}

async function canAccessMeeting(req, meeting) {
  if (!meeting) return false;

  if (req.profile?.role === 'admin') return true;

  if (isFaculty(req)) {
    return meeting.faculty_id === req.profile.id || meeting.supervisor_id === req.profile.id;
  }

  if (isStudent(req)) {
    return await isMeetingParticipant(meeting.id, req.profile.id);
  }

  return false;
}

// Keep IN filters small enough for the database gateway URL limit.
async function getStudentProfiles(studentIds, { activeOnly = false, fields = profileFields } = {}) {
  const students = [];

  for (let offset = 0; offset < studentIds.length; offset += 100) {
    let query = supabaseAdmin
      .from('profiles')
      .select(fields)
      .in('id', studentIds.slice(offset, offset + 100))
      .eq('role', 'student');

    if (activeOnly) query = query.eq('is_active', true);

    const { data, error } = await query;
    if (error) throw error;
    students.push(...(data ?? []));
  }

  return students;
}

async function readAllRows(buildQuery) {
  const rows = [];
  let cursor;

  while (true) {
    let query = buildQuery().order('id').limit(500);
    if (cursor) query = query.gt('id', cursor);

    const { data, error } = await query;
    if (error) throw error;
    if (!data?.length) return rows;

    rows.push(...data);
    cursor = data.at(-1).id;
  }
}

async function getMeetingParticipants(meetingIds) {
  const participants = [];
  for (let offset = 0; offset < meetingIds.length; offset += 100) {
    const batch = meetingIds.slice(offset, offset + 100);
    participants.push(...await readAllRows(() => supabaseAdmin
      .from('supervision_meeting_participants')
      .select('*')
      .in('meeting_id', batch)));
  }
  return participants;
}

async function getStudentProfile(studentId) {
  if (!isValidId(studentId)) return null;

  const students = await getStudentProfiles([studentId]);
  return students[0] ?? null;
}

async function validateMeetingOwnership(meetingId, req) {
  if (!meetingId) {
    return { valid: true, meeting: null };
  }

  if (!isValidId(meetingId)) {
    return {
      valid: false,
      status: 400,
      message: 'Invalid meeting ID.',
    };
  }

  const meeting = await getMeeting(meetingId);

  if (!meeting) {
    return {
      valid: false,
      status: 404,
      message: 'Meeting not found.',
    };
  }

  if (
    req.profile.role !== 'admin' &&
    meeting.faculty_id !== req.profile.id &&
    meeting.supervisor_id !== req.profile.id
  ) {
    return {
      valid: false,
      status: 403,
      message: 'You can only attach notes to meetings you organize or supervise.',
    };
  }

  return { valid: true, meeting };
}

async function getMeetingStaffNames(meetings) {
  const ids = [...new Set(meetings.flatMap(({ faculty_id, supervisor_id, coordinator_id, faculty_supervision_id }) => [faculty_id, supervisor_id, coordinator_id, faculty_supervision_id]).filter(Boolean))];
  const names = new Map();

  for (let offset = 0; offset < ids.length; offset += 100) {
    const { data, error } = await supabaseAdmin
      .from('profiles')
      .select('id, full_name')
      .in('id', ids.slice(offset, offset + 100));

    if (error) throw error;
    for (const profile of data ?? []) names.set(profile.id, profile.full_name);
  }

  return names;
}

function meetingStaff(meeting, names) {
  const host_name = names.get(meeting.faculty_id) || null;
  const getNames = (field, id) => {
    const manual = meeting[`${field}s`];
    if (Array.isArray(manual)) return manual;
    const legacy = meeting[field] || names.get(id);
    return legacy ? [legacy] : [];
  };

  const supervisor_names = getNames('supervisor_display_name', meeting.supervisor_id);
  const coordinator_names = getNames('coordinator_display_name', meeting.coordinator_id);
  const faculty_supervision_names = getNames('faculty_supervision_display_name', meeting.faculty_supervision_id);
  return {
    host_name,
    supervisor_names,
    coordinator_names,
    faculty_supervision_names,
    supervisor_name: supervisor_names[0] || null,
    coordinator_name: coordinator_names[0] || null,
    faculty_supervision_name: faculty_supervision_names[0] || null,
    mentor_name: supervisor_names[0] || host_name,
  };
}

async function isValidSupervisor(id) {
  if (id === null) return true;
  if (!isValidId(id)) return false;

  const { data, error } = await supabaseAdmin
    .from('profiles')
    .select('id')
    .eq('id', id)
    .in('role', facultyRoles)
    .eq('is_active', true)
    .maybeSingle();

  if (error) throw error;
  return Boolean(data);
}

const supervisionTeamFields = ['supervisor_id', 'coordinator_id', 'faculty_supervision_id'];

const manualTeamNames = {
  supervisor_display_name: 'supervisor_id',
  coordinator_display_name: 'coordinator_id',
  faculty_supervision_display_name: 'faculty_supervision_id',
};

const manualTeamFields = Object.keys(manualTeamNames).flatMap((field) => [field, `${field}s`]);

function normalizeManualTeamNames(updates) {
  for (const [field, linkedId] of Object.entries(manualTeamNames)) {
    const listField = `${field}s`;
    const hasList = Object.hasOwn(updates, listField);
    if (!hasList && !Object.hasOwn(updates, field)) {
      if (Object.hasOwn(updates, linkedId)) {
        updates[field] = null;
        updates[listField] = null;
      }
      continue;
    }

    const value = hasList ? updates[listField] : (updates[field] === null ? [] : [updates[field]]);
    if (!Array.isArray(value) || value.some((name) => typeof name !== 'string' || name.trim().length > 120)) {
      return false;
    }

    const nameList = [...new Set(value.map((name) => name.trim()).filter(Boolean))];
    updates[listField] = nameList;
    updates[field] = nameList[0] || null;
    updates[linkedId] = null;
  }

  return true;
}

async function hasValidSupervisionTeam(updates) {
  const ids = [...new Set(supervisionTeamFields
    .filter((field) => Object.hasOwn(updates, field))
    .map((field) => updates[field]))];
  const results = await Promise.all(ids.map(isValidSupervisor));
  return results.every(Boolean);
}

async function getDefaultSupervisionTeam(profile) {
  const { data: previous, error } = await supabaseAdmin
    .from('supervision_meetings')
    .select(supervisionTeamFields.join(', '))
    .eq('faculty_id', profile.id)
    .order('created_at', { ascending: false })
    .order('id', { ascending: false })
    .limit(1)
    .maybeSingle();

  if (error) throw error;

  const previousIds = [...new Set(supervisionTeamFields.map((field) => previous?.[field]).filter(Boolean))];
  const available = new Set(
    (await Promise.all(previousIds.map(async (id) => await isValidSupervisor(id) ? id : null))).filter(Boolean),
  );
  const recent = (field) => available.has(previous?.[field]) ? previous[field] : null;
  let coordinator = recent('coordinator_id') || (profile.role === 'coordinator' ? profile.id : null);

  if (!coordinator && profile.department_id) {
    const { data: candidates, error: lookupError } = await supabaseAdmin
      .from('profiles')
      .select('id')
      .eq('department_id', profile.department_id)
      .eq('role', 'coordinator')
      .eq('is_active', true)
      .limit(2);

    if (lookupError) throw lookupError;
    if (candidates?.length === 1) coordinator = candidates[0].id;
  }

  return {
    supervisor_id: recent('supervisor_id') || profile.id,
    coordinator_id: coordinator,
    faculty_supervision_id: recent('faculty_supervision_id') || profile.id,
  };
}

router.get(
  '/eligible-supervisors',
  requireRole(...facultyRoles),
  asyncHandler(async (req, res) => {
    const supervisors = await readAllRows(() => supabaseAdmin
      .from('profiles')
      .select('id, full_name, role')
      .in('role', facultyRoles)
      .eq('is_active', true));

    supervisors.sort((a, b) => (a.full_name || '').localeCompare(b.full_name || ''));
    const defaults = await getDefaultSupervisionTeam(req.profile);
    return res.json({ supervisors, defaults });
  }),
);

// The meeting roster exposes only fields required for invitation selection.
router.get(
  '/eligible-students',
  requireRole(...facultyRoles),
  asyncHandler(async (_req, res) => {
    const students = await readAllRows(() => supabaseAdmin
      .from('profiles')
      .select('id, full_name, registration_number, roll_number, branch, semester')
      .eq('role', 'student')
      .eq('is_active', true));

    return res.json({ students });
  }),
);

function studentMeetingPreview(meeting, participant) {
  return {
    id: meeting.id,
    meeting_code: meeting.meeting_code || meeting.code || `RF-${String(meeting.meeting_date || new Date().getFullYear()).slice(0,4)}-${String(meeting.id).replace(/[^a-zA-Z0-9]/g, "").toUpperCase().slice(-4).padEnd(4,"0")}`,
    title: meeting.title,
    meeting_date: meeting.meeting_date,
    start_time: meeting.start_time,
    end_time: meeting.end_time,
    meeting_mode: meeting.meeting_mode,
    status: meeting.status,
    details_unlocked: participant.response === 'accepted',
    participants: [{ student_id: participant.student_id, response: participant.response }],
  };
}

// GET /supervision/meetings
router.get(
  '/meetings',
  asyncHandler(async (req, res) => {
    const userId = req.profile.id;
    const role = req.profile.role;
    const { status, from, to } = req.query;

    let meetingIds = null;

    if (isStudent(req)) {
      const { data: participants, error } = await supabaseAdmin
        .from('supervision_meeting_participants')
        .select('meeting_id')
        .eq('student_id', userId);

      if (error) throw error;

      meetingIds = (participants ?? []).map((item) => item.meeting_id);

      if (!meetingIds.length) {
        return res.json({ meetings: [] });
      }
    } else if (!isFaculty(req) && role !== 'admin') {
      return fail(
        res,
        403,
        'You cannot access supervision meetings.',
        'FORBIDDEN',
      );
    }

    let query = supabaseAdmin
      .from('supervision_meetings')
      .select('*');

    query = isStudent(req)
      ? query.order('meeting_date', { ascending: true }).order('start_time', { ascending: true })
      : query.order('created_at', { ascending: false }).order('id', { ascending: false });

    if (isFaculty(req) && role !== 'admin') {
      query = query.or(`faculty_id.eq.${userId},supervisor_id.eq.${userId}`);
    }
    if (meetingIds) query = query.in('id', meetingIds);
    if (status) query = query.eq('status', status);
    if (from) query = query.gte('meeting_date', from);
    if (to) query = query.lte('meeting_date', to);

    const { data: meetings, error } = await query;
    if (error) throw error;

    const ids = (meetings ?? []).map((meeting) => meeting.id);
    const participants = await getMeetingParticipants(ids);
    const staffNames = await getMeetingStaffNames(meetings ?? []);
    if (isStudent(req)) {
      const ownInvitations = new Map(participants
        .filter((item) => item.student_id === userId)
        .map((item) => [item.meeting_id, item]));

      const invitedMeetings = (meetings ?? []).filter((meeting) => ownInvitations.has(meeting.id));
      return res.set('Cache-Control', 'private, no-store').json({
        meetings: invitedMeetings.map((meeting) => ({
          ...studentMeetingPreview(meeting, ownInvitations.get(meeting.id)),
          ...meetingStaff(meeting, staffNames),
        })),
      });
    }

    const studentIds = [
      ...new Set(participants.map((item) => item.student_id)),
    ];

    const students = await getStudentProfiles(studentIds);
    const studentMap = new Map(
      students.map((student) => [student.id, student]),
    );

    return res.json({
      meetings: (meetings ?? []).map((meeting) => ({
        ...meeting,
        ...meetingStaff(meeting, staffNames),
        participants: participants
          .filter((item) => item.meeting_id === meeting.id)
          .map((item) => ({
            ...item,
            student: studentMap.get(item.student_id) ?? null,
          })),
      })),
    });
  }),
);

// POST /supervision/meetings
router.post(
  '/meetings',
  requireRole(...facultyRoles),
  asyncHandler(async (req, res) => {
    const {
      title,
      agenda,
      meeting_date,
      start_time,
      end_time,
      meeting_mode = 'online',
      meeting_link,
      location,
      student_ids = [],
      manual_participants = [],
      meeting_code,
    } = req.body ?? {};

    if (
      typeof title !== 'string' ||
      !title.trim() ||
      !meeting_date ||
      !start_time ||
      !end_time
    ) {
      return fail(
        res,
        400,
        'Title, date, start time and end time are required.',
      );
    }

    if (end_time <= start_time) {
      return fail(res, 400, 'End time must be after start time.');
    }

    if (!['online', 'in_person'].includes(meeting_mode)) {
      return fail(res, 400, 'Invalid meeting mode.');
    }

    if (meeting_mode === 'online' && meeting_link) {
      try {
        const url = new URL(meeting_link);

        if (!['http:', 'https:'].includes(url.protocol)) {
          return fail(
            res,
            400,
            'Meeting link must use HTTP or HTTPS.',
          );
        }
      } catch {
        return fail(res, 400, 'Please enter a valid meeting link.');
      }
    }

    if (meeting_mode === 'in_person' && !location?.trim()) {
      return fail(
        res,
        400,
        'Enter a location for an in-person meeting.',
      );
    }

    if (!Array.isArray(student_ids)) {
      return fail(res, 400, 'student_ids must be an array.');
    }

    const manual = normalizeManualParticipants(manual_participants);
    if (!manual) return fail(res, 400, 'Manual participants require unique registration numbers, name and branch (maximum 100).', 'INVALID_MANUAL_PARTICIPANTS');

    const explicitTeam = Object.fromEntries([...supervisionTeamFields, ...manualTeamFields]
      .filter((field) => Object.hasOwn(req.body ?? {}, field))
      .map((field) => [field, req.body[field]]));

    if (!normalizeManualTeamNames(explicitTeam)) {
      return fail(res, 400, 'Enter a name of up to 120 characters for each supervision role.', 'INVALID_TEAM_NAME');
    }
    if (!(await hasValidSupervisionTeam(explicitTeam))) {
      return fail(res, 400, 'Choose active faculty for the supervision team.', 'INVALID_SUPERVISOR');
    }

    const defaults = supervisionTeamFields.every((field) => Object.hasOwn(explicitTeam, field))
      ? {}
      : await getDefaultSupervisionTeam(req.profile);
    const team = { ...defaults, ...explicitTeam };

    const uniqueStudentIds = [...new Set(student_ids)];

    if (uniqueStudentIds.some((id) => !isValidId(id))) {
      return fail(res, 400, 'One or more student IDs are invalid.');
    }

    const students = await getStudentProfiles(uniqueStudentIds, { activeOnly: true });

    if (students.length !== uniqueStudentIds.length) {
      return fail(
        res,
        400,
        'One or more selected student accounts are invalid.',
      );
    }

    if (hasParticipantOverlap(manual, students)) return fail(res, 400, 'A selected student is also in the manual list.', 'DUPLICATE_PARTICIPANT');

    const normalizedCode = typeof meeting_code === 'string' ? meeting_code.trim().toUpperCase() : null;
    if (normalizedCode && !/^RF-\d{4}-[A-Z0-9]{4}$/.test(normalizedCode)) {
      return fail(res, 400, 'Invalid meeting ID.', 'INVALID_MEETING_CODE');
    }

    const { data: meeting, error } = await supabaseAdmin
      .from('supervision_meetings')
      .insert({
        faculty_id: req.profile.id,
        manual_participants: manual,
        ...(normalizedCode ? { meeting_code: normalizedCode } : {}),
        ...team,
        title: title.trim(),
        agenda:
          typeof agenda === 'string' ? agenda.trim() || null : null,
        meeting_date,
        start_time,
        end_time,
        meeting_mode,
        meeting_link:
          meeting_mode === 'online' && typeof meeting_link === 'string'
            ? meeting_link.trim() || null
            : null,
        location:
          meeting_mode === 'in_person' && typeof location === 'string'
            ? location.trim()
            : null,
      })
      .select('*')
      .single();

    if (error?.code === '23505') return fail(res, 409, 'Meeting ID already exists. Reopen the schedule form and try again.', 'MEETING_CODE_EXISTS');
    if (error) throw error;

    if (uniqueStudentIds.length) {
      const rows = uniqueStudentIds.map((studentId) => ({
        meeting_id: meeting.id,
        student_id: studentId,
        join_source: 'invited',
      }));

      const { error: insertError } = await supabaseAdmin
        .from('supervision_meeting_participants')
        .insert(rows);

      if (insertError) {
        await supabaseAdmin
          .from('supervision_meetings')
          .delete()
          .eq('id', meeting.id);

        throw insertError;
      }
    }

    let notification_warning = false;
    if (uniqueStudentIds.length) {
      const { error: notificationError } = await supabaseAdmin.from('notifications').insert(
        uniqueStudentIds.map((recipient_id) => ({
          recipient_id,
          type: 'supervision_meeting',
          title: 'Supervision meeting invitation',
          message: meeting.title,
          metadata: { meeting_id: meeting.id },
        })),
      );
      if (notificationError) {
        notification_warning = true;
        console.error('[supervision:invite]', notificationError);
      }
    }

    return res.status(201).json({ meeting, notification_warning });
  }),
);

// Join by a shared code: register the authenticated student as pending.
// Existing responses are never overwritten. Limit code guessing per process.
const joinAttempts = new Map();
const joinCleanup = setInterval(() => {
  for (const [key, value] of joinAttempts) if (value.until <= Date.now()) joinAttempts.delete(key);
}, 60000);
joinCleanup.unref?.();
router.post('/meetings/join-by-code', requireRole('student'), asyncHandler(async (req, res) => {
  const code = String(req.body?.code || '').trim().toUpperCase();
  if (!/^RF-\d{4}-[A-Z0-9]{4}$/.test(code)) return fail(res, 400, 'Enter a valid meeting ID.', 'INVALID_MEETING_CODE');
  const key = req.profile.id;
  let attempt = joinAttempts.get(key);
  if (!attempt || attempt.until <= Date.now()) { attempt = { count: 0, until: Date.now() + 600000 }; joinAttempts.set(key, attempt); }
  if (++attempt.count > 8) return fail(res, 429, 'Too many attempts. Try again in 10 minutes.', 'RATE_LIMITED');
  const { data, error } = await supabaseAdmin.rpc('rf_join_meeting_by_code', { p_code: code, p_student: key });
  if (error) throw error;
  if (!data?.meeting_id) return fail(res, 404, 'Meeting ID not found or meeting is no longer scheduled.', 'MEETING_NOT_FOUND');
  const meeting = await getMeeting(data.meeting_id);
  if (!meeting) return fail(res, 404, 'Meeting not found.');
  const staff = meetingStaff(meeting, await getMeetingStaffNames([meeting]));
  return res.set('Cache-Control', 'private, no-store').json({ meeting: { ...studentMeetingPreview(meeting, { student_id: key, response: data.response }), ...staff } });
}));

// GET /supervision/meetings/:meetingId
router.get(
  '/meetings/:meetingId',
  asyncHandler(async (req, res) => {
    const meeting = await getMeeting(req.params.meetingId);

    if (!meeting) {
      return fail(res, 404, 'Meeting not found.');
    }

    const studentViewer = isStudent(req);
    let invitation;
    if (studentViewer) {
      const { data, error } = await supabaseAdmin
        .from('supervision_meeting_participants')
        .select('student_id, response')
        .eq('meeting_id', meeting.id)
        .eq('student_id', req.profile.id)
        .maybeSingle();

      if (error) throw error;
      invitation = data;
      if (!invitation) return fail(res, 403, 'You cannot access this meeting.', 'FORBIDDEN');
      res.set('Cache-Control', 'private, no-store');
      if (invitation.response !== 'accepted') {
        const staff = meetingStaff(meeting, await getMeetingStaffNames([meeting]));
        return res.json({ meeting: { ...studentMeetingPreview(meeting, invitation), ...staff } });
      }
    } else if (!(await canAccessMeeting(req, meeting))) {
      return fail(res, 403, 'You cannot access this meeting.', 'FORBIDDEN');
    }

    const [participants, staffNames] = await Promise.all([
      getMeetingParticipants([meeting.id]),
      getMeetingStaffNames([meeting]),
    ]);
    const staff = meetingStaff(meeting, staffNames);
    if (studentViewer) {
      const current = participants.find((item) => item.student_id === req.profile.id);
      if (!current) return fail(res, 403, 'You cannot access this meeting.', 'FORBIDDEN');
      if (current.response !== 'accepted') {
        return res.json({ meeting: { ...studentMeetingPreview(meeting, current), ...staff } });
      }
    }

    const students = await getStudentProfiles(
      [...new Set(participants.map((item) => item.student_id))],
      studentViewer ? { fields: 'id, full_name, registration_number, avatar_url' } : undefined,
    );

    const studentMap = new Map(students.map((student) => [student.id, student]));
    return res.json({
      meeting: {
        ...(studentViewer ? Object.fromEntries(Object.entries(meeting).filter(([key]) => key !== 'manual_participants')) : meeting),
        ...staff,
        ...(studentViewer && {
          details_unlocked: true,
          // Accepted students may see only the name and registration number.
          // Never return manual branch, account data or invitation status here.
          manual_participants: (Array.isArray(meeting.manual_participants) ? meeting.manual_participants : [])
            .filter(person => typeof person?.full_name === 'string' && typeof person?.registration_number === 'string')
            .map(({ full_name, registration_number }) => ({ full_name, registration_number })),
        }),
        participants: participants.map((item) => ({
          ...(studentViewer
            ? {
                student_id: item.student_id,
                ...(item.student_id === req.profile.id && { response: item.response }),
              }
            : item),
          student: studentMap.get(item.student_id) ?? null,
        })),
      },
    });
  }),
);

// PATCH /supervision/meetings/:meetingId
router.patch(
  '/meetings/:meetingId',
  requireRole(...facultyRoles),
  asyncHandler(async (req, res) => {
    const meeting = await getMeeting(req.params.meetingId);

    if (!meeting) {
      return fail(res, 404, 'Meeting not found.');
    }

    if (
      req.profile.role !== 'admin' &&
      meeting.faculty_id !== req.profile.id
    ) {
      return fail(
        res,
        403,
        'You can only edit your own meetings.',
        'FORBIDDEN',
      );
    }

    const allowed = [
      'title',
      'agenda',
      'meeting_date',
      'start_time',
      'end_time',
      'meeting_mode',
      'meeting_link',
      'location',
      'status',
      ...supervisionTeamFields,
      ...manualTeamFields,
    ];

    const updates = {};

    for (const key of allowed) {
      if (Object.hasOwn(req.body ?? {}, key)) {
        updates[key] = req.body[key];
      }
    }

    const body = req.body ?? {};
    const hasManual = Object.hasOwn(body, 'manual_participants');
    const manual = normalizeManualParticipants(hasManual ? body.manual_participants : meeting.manual_participants ?? []);
    if (!manual) return fail(res, 400, 'Manual participants require unique registration numbers, name and branch (maximum 100).', 'INVALID_MANUAL_PARTICIPANTS');
    if (hasManual) updates.manual_participants = manual;

    // Editing adds registered invitees and never deletes existing responses.
    const requested = body.student_ids ?? [];
    if (!Array.isArray(requested) || requested.some(id => !isValidId(id))) return fail(res, 400, 'Invalid student IDs.');
    const ids = [...new Set(requested)];
    const newCandidates = ids.length ? await getStudentProfiles(ids, {activeOnly:true}) : [];
    if (newCandidates.length !== ids.length) return fail(res, 400, 'One or more selected student accounts are invalid.');
    if ((hasManual || ids.length) && manual.length) {
      const existing = await getMeetingParticipants([meeting.id]);
      const current = await getStudentProfiles([...new Set(existing.map(p => p.student_id))]);
      if (hasParticipantOverlap(manual, [...current,...newCandidates])) return fail(res, 400, 'A selected student is also in the manual list. Remove the manual entry before inviting the account.', 'DUPLICATE_PARTICIPANT');
    }

    if (!normalizeManualTeamNames(updates)) {
      return fail(res, 400, 'Enter a name of up to 120 characters for each supervision role.', 'INVALID_TEAM_NAME');
    }
    if (!(await hasValidSupervisionTeam(updates))) {
      return fail(res, 400, 'Choose active faculty for the supervision team.', 'INVALID_SUPERVISOR');
    }

    if (updates.title !== undefined) {
      if (
        typeof updates.title !== 'string' ||
        !updates.title.trim()
      ) {
        return fail(res, 400, 'Title cannot be empty.');
      }

      updates.title = updates.title.trim();
    }

    const nextStart = updates.start_time ?? meeting.start_time;
    const nextEnd = updates.end_time ?? meeting.end_time;

    if (nextEnd <= nextStart) {
      return fail(res, 400, 'End time must be after start time.');
    }

    if (
      updates.meeting_mode !== undefined &&
      !['online', 'in_person'].includes(updates.meeting_mode)
    ) {
      return fail(res, 400, 'Invalid meeting mode.');
    }

    if (
      updates.status !== undefined &&
      !['scheduled', 'completed', 'cancelled'].includes(updates.status)
    ) {
      return fail(res, 400, 'Invalid meeting status.');
    }

    if (updates.meeting_mode === 'online') {
      updates.location = null;
    }

    if (updates.meeting_mode === 'in_person') {
      updates.meeting_link = null;
    }

    updates.updated_at = new Date().toISOString();

    const { data, error } = await supabaseAdmin
      .from('supervision_meetings')
      .update(updates)
      .eq('id', meeting.id)
      .select('*')
      .single();

    if (error) throw error;
    let notification_warning = false;
    if (ids.length) {
      // Ignore existing invitations atomically, so their response/source remains intact.
      const {data: inserted, error: inviteError} = await supabaseAdmin
        .from('supervision_meeting_participants')
        .upsert(ids.map(student_id => ({meeting_id:meeting.id,student_id,join_source:'invited'})), {onConflict:'meeting_id,student_id',ignoreDuplicates:true})
        .select('student_id');
      if (inviteError) throw inviteError;
      if (inserted?.length) {
        const {error: notificationError} = await supabaseAdmin.from('notifications').insert(inserted.map(({student_id})=>({
          recipient_id:student_id,type:'supervision_meeting',title:'Supervision meeting invitation',message:data.title,metadata:{meeting_id:meeting.id}
        })));
        if (notificationError) {notification_warning = true; console.error('[supervision:invite]',notificationError);}
      }
    }
    return res.json({ meeting: data, notification_warning });
  }),
);

// DELETE /supervision/meetings/:meetingId
router.delete(
  '/meetings/:meetingId',
  requireRole(...facultyRoles),
  asyncHandler(async (req, res) => {
    const meeting = await getMeeting(req.params.meetingId);

    if (!meeting) {
      return fail(res, 404, 'Meeting not found.');
    }

    if (
      req.profile.role !== 'admin' &&
      meeting.faculty_id !== req.profile.id
    ) {
      return fail(
        res,
        403,
        'You can only cancel your own meetings.',
        'FORBIDDEN',
      );
    }

    if (req.query.permanent === 'true') {
      const { data: notes, error: notesError } = await supabaseAdmin
        .from('supervision_notes')
        .select('id')
        .eq('meeting_id', meeting.id)
        .limit(1);

      if (notesError) throw notesError;
      if (notes?.length) {
        return fail(res, 409, 'This meeting has linked supervision notes. Cancel it to keep those notes.', 'MEETING_HAS_NOTES');
      }

      const { error } = await supabaseAdmin
        .from('supervision_meetings')
        .delete()
        .eq('id', meeting.id);

      if (error) throw error;
      return res.json({ deleted: true });
    }

    const { data, error } = await supabaseAdmin
      .from('supervision_meetings')
      .update({
        status: 'cancelled',
        updated_at: new Date().toISOString(),
      })
      .eq('id', meeting.id)
      .select('*')
      .single();

    if (error) throw error;
    return res.json({ meeting: data });
  }),
);

// POST /supervision/meetings/:meetingId/respond
router.post(
  '/meetings/:meetingId/respond',
  requireRole('student'),
  asyncHandler(async (req, res) => {
    const { response } = req.body ?? {};

    if (!['accepted', 'declined'].includes(response)) {
      return fail(
        res,
        400,
        'Response must be accepted or declined.',
      );
    }

    const meeting = await getMeeting(req.params.meetingId);

    if (!meeting) {
      return fail(res, 404, 'Meeting not found.');
    }

    if (meeting.status !== 'scheduled') {
      return fail(
        res,
        400,
        'This meeting is no longer accepting responses.',
      );
    }

    let update = supabaseAdmin
      .from('supervision_meeting_participants')
      .update({ response })
      .eq('meeting_id', meeting.id)
      .eq('student_id', req.profile.id);

    if (response === 'accepted') {
      // Guard the write itself so a concurrent decline cannot be overwritten.
      update = update.or('response.is.null,response.neq.declined');
    }

    const { data, error } = await update.select('*').maybeSingle();

    if (error) throw error;

    if (!data) {
      if (response === 'accepted') {
        const { data: invitation, error: lookupError } = await supabaseAdmin
          .from('supervision_meeting_participants')
          .select('response')
          .eq('meeting_id', meeting.id)
          .eq('student_id', req.profile.id)
          .maybeSingle();

        if (lookupError) throw lookupError;
        if (invitation?.response === 'declined') {
          return fail(res, 409, 'This invitation was declined and cannot be accepted again.', 'INVITATION_DECLINED');
        }
      }

      return fail(
        res,
        403,
        'You are not invited to this meeting.',
        'FORBIDDEN',
      );
    }

    return res.json({ participant: data });
  }),
);

// GET /supervision/messages/conversations
router.get(
  '/messages/conversations',
  asyncHandler(async (req, res) => {
    const userId = req.profile.id;

    if (!isFaculty(req) && !isStudent(req) && req.profile.role !== 'admin') {
      return fail(
        res,
        403,
        'You cannot access messages.',
        'FORBIDDEN',
      );
    }

    const { data, error } = await supabaseAdmin
      .from('supervision_messages')
      .select('*')
      .or(`sender_id.eq.${userId},recipient_id.eq.${userId}`)
      .order('created_at', { ascending: false })
      .limit(1000);

    if (error) throw error;

    const messages = data ?? [];

    const otherIds = [
      ...new Set(
        messages.map((item) =>
          item.sender_id === userId
            ? item.recipient_id
            : item.sender_id,
        ),
      ),
    ];

    let profiles = [];

    if (otherIds.length) {
      const { data: profileData, error: profilesError } =
        await supabaseAdmin
          .from('profiles')
          .select(profileFields)
          .in('id', otherIds);

      if (profilesError) throw profilesError;
      profiles = profileData ?? [];
    }

    const profileMap = new Map(
      profiles.map((profile) => [profile.id, profile]),
    );

    const latest = new Map();

    for (const message of messages) {
      const otherId =
        message.sender_id === userId
          ? message.recipient_id
          : message.sender_id;

      if (!latest.has(otherId)) {
        latest.set(otherId, {
          user: profileMap.get(otherId) ?? {
            id: otherId,
            full_name: 'User',
          },
          last_message: message,
          unread_count: messages.filter(
            (item) =>
              item.sender_id === otherId &&
              item.recipient_id === userId &&
              !item.read_at,
          ).length,
        });
      }
    }

    return res.json({
      conversations: [...latest.values()],
    });
  }),
);

// GET /supervision/messages/:userId
router.get(
  '/messages/:userId',
  asyncHandler(async (req, res) => {
    const otherUserId = req.params.userId;
    const currentUserId = req.profile.id;

    if (otherUserId === currentUserId) {
      return fail(res, 400, 'You cannot message yourself.');
    }

    const { data: otherProfile, error: profileError } =
      await supabaseAdmin
        .from('profiles')
        .select(profileFields)
        .eq('id', otherUserId)
        .maybeSingle();

    if (profileError) throw profileError;

    if (!otherProfile) {
      return fail(res, 404, 'User not found.');
    }

    const validPair =
      (isFaculty(req) && otherProfile.role === 'student') ||
      (isStudent(req) && facultyRoles.includes(otherProfile.role)) ||
      req.profile.role === 'admin';

    if (!validPair) {
      return fail(
        res,
        403,
        'Messaging is not allowed for this user.',
        'FORBIDDEN',
      );
    }

    const { data, error } = await supabaseAdmin
      .from('supervision_messages')
      .select('*')
      .or(
        `and(sender_id.eq.${currentUserId},recipient_id.eq.${otherUserId}),and(sender_id.eq.${otherUserId},recipient_id.eq.${currentUserId})`,
      )
      .order('created_at', { ascending: true })
      .limit(500);

    if (error) throw error;

    return res.json({
      messages: data ?? [],
      user: otherProfile,
    });
  }),
);

// POST /supervision/messages
router.post(
  '/messages',
  asyncHandler(async (req, res) => {
    const { recipient_id, message } = req.body ?? {};

    if (
      !isValidId(recipient_id) ||
      typeof message !== 'string' ||
      !message.trim()
    ) {
      return fail(
        res,
        400,
        'A valid recipient and message are required.',
      );
    }

    if (message.trim().length > 5000) {
      return fail(
        res,
        400,
        'Message cannot exceed 5000 characters.',
      );
    }

    if (recipient_id === req.profile.id) {
      return fail(res, 400, 'You cannot message yourself.');
    }

    const { data: recipient, error: recipientError } =
      await supabaseAdmin
        .from('profiles')
        .select(profileFields)
        .eq('id', recipient_id)
        .maybeSingle();

    if (recipientError) throw recipientError;

    if (!recipient) {
      return fail(res, 404, 'Recipient not found.');
    }

    const validPair =
      (isFaculty(req) && recipient.role === 'student') ||
      (isStudent(req) && facultyRoles.includes(recipient.role)) ||
      req.profile.role === 'admin';

    if (!validPair) {
      return fail(
        res,
        403,
        'Messaging is not allowed for this user.',
        'FORBIDDEN',
      );
    }

    const { data, error } = await supabaseAdmin
      .from('supervision_messages')
      .insert({
        sender_id: req.profile.id,
        recipient_id,
        message: message.trim(),
      })
      .select('*')
      .single();

    if (error) throw error;

    return res.status(201).json({ message: data });
  }),
);

// POST /supervision/messages/:userId/read
router.post(
  '/messages/:userId/read',
  asyncHandler(async (req, res) => {
    const { error } = await supabaseAdmin
      .from('supervision_messages')
      .update({ read_at: new Date().toISOString() })
      .eq('sender_id', req.params.userId)
      .eq('recipient_id', req.profile.id)
      .is('read_at', null);

    if (error) throw error;
    return res.json({ success: true });
  }),
);

// GET /supervision/notes
router.get(
  '/notes',
  requireRole(...facultyRoles),
  asyncHandler(async (req, res) => {
    let query = supabaseAdmin
      .from('supervision_notes')
      .select('*')
      .order('created_at', { ascending: false });

    if (req.profile.role !== 'admin') {
      query = query.eq('faculty_id', req.profile.id);
    }

    if (req.query.student_id) {
      if (!isValidId(req.query.student_id)) {
        return fail(res, 400, 'Invalid student ID.');
      }

      query = query.eq('student_id', req.query.student_id);
    }

    if (req.query.project_id) {
      if (!isValidId(req.query.project_id)) {
        return fail(res, 400, 'Invalid project ID.');
      }

      query = query.eq('project_id', req.query.project_id);
    }

    const { data: notes, error } = await query;
    if (error) throw error;

    const studentIds = [
      ...new Set((notes ?? []).map((note) => note.student_id)),
    ];

    const students = await getStudentProfiles(studentIds);
    const studentMap = new Map(
      students.map((student) => [student.id, student]),
    );

    return res.json({
      notes: (notes ?? []).map((note) => ({
        ...note,
        student: studentMap.get(note.student_id) ?? null,
      })),
    });
  }),
);

// POST /supervision/notes
router.post(
  '/notes',
  requireRole(...facultyRoles),
  asyncHandler(async (req, res) => {
    const body = req.body ?? {};

    const studentId = body.student_id;
    const summary =
      typeof body.summary === 'string'
        ? body.summary.trim()
        : '';

    console.log('[supervision] Create note payload check:', {
      hasStudentId: Boolean(studentId),
      hasSummary: Boolean(summary),
      bodyKeys: Object.keys(body),
    });

    if (!isValidId(studentId)) {
      return fail(
        res,
        400,
        'A valid student_id is required.',
        'STUDENT_ID_REQUIRED',
      );
    }

    if (!summary) {
      return fail(
        res,
        400,
        'Summary is required.',
        'SUMMARY_REQUIRED',
      );
    }

    const student = await getStudentProfile(studentId);

    if (!student) {
      return fail(
        res,
        400,
        'Selected student account is invalid.',
        'INVALID_STUDENT',
      );
    }

    const {
      meeting_id,
      project_id,
      next_steps,
      follow_up_date,
    } = body;

    const meetingValidation = await validateMeetingOwnership(
      meeting_id,
      req,
    );

    if (!meetingValidation.valid) {
      return fail(
        res,
        meetingValidation.status,
        meetingValidation.message,
      );
    }

    if (project_id && !isValidId(project_id)) {
      return fail(res, 400, 'Invalid project ID.');
    }

    const { data, error } = await supabaseAdmin
      .from('supervision_notes')
      .insert({
        faculty_id: req.profile.id,
        student_id: studentId,
        meeting_id: meeting_id || null,
        project_id: project_id || null,
        summary,
        next_steps:
          typeof next_steps === 'string'
            ? next_steps.trim() || null
            : null,
        follow_up_date: follow_up_date || null,
      })
      .select('*')
      .single();

    if (error) throw error;

    return res.status(201).json({
      note: {
        ...data,
        student,
      },
    });
  }),
);

// PATCH /supervision/notes/:noteId
router.patch(
  '/notes/:noteId',
  requireRole(...facultyRoles),
  asyncHandler(async (req, res) => {
    const { data: existing, error: lookupError } =
      await supabaseAdmin
        .from('supervision_notes')
        .select('*')
        .eq('id', req.params.noteId)
        .maybeSingle();

    if (lookupError) throw lookupError;

    if (!existing) {
      return fail(res, 404, 'Note not found.');
    }

    if (
      req.profile.role !== 'admin' &&
      existing.faculty_id !== req.profile.id
    ) {
      return fail(
        res,
        403,
        'You can only edit your own notes.',
        'FORBIDDEN',
      );
    }

    const body = req.body ?? {};
    const updates = {};

    for (const key of [
      'summary',
      'next_steps',
      'follow_up_date',
      'meeting_id',
      'project_id',
    ]) {
      if (Object.hasOwn(body, key)) {
        updates[key] = body[key];
      }
    }

    if (updates.summary !== undefined) {
      if (
        typeof updates.summary !== 'string' ||
        !updates.summary.trim()
      ) {
        return fail(res, 400, 'Summary cannot be empty.');
      }

      updates.summary = updates.summary.trim();
    }

    if (updates.next_steps !== undefined) {
      updates.next_steps =
        typeof updates.next_steps === 'string'
          ? updates.next_steps.trim() || null
          : null;
    }

    if (updates.meeting_id) {
      const meetingValidation = await validateMeetingOwnership(
        updates.meeting_id,
        req,
      );

      if (!meetingValidation.valid) {
        return fail(
          res,
          meetingValidation.status,
          meetingValidation.message,
        );
      }
    } else if (updates.meeting_id === '') {
      updates.meeting_id = null;
    }

    if (updates.project_id && !isValidId(updates.project_id)) {
      return fail(res, 400, 'Invalid project ID.');
    }

    if (updates.project_id === '') {
      updates.project_id = null;
    }

    if (updates.follow_up_date === '') {
      updates.follow_up_date = null;
    }

    updates.updated_at = new Date().toISOString();

    const { data, error } = await supabaseAdmin
      .from('supervision_notes')
      .update(updates)
      .eq('id', existing.id)
      .select('*')
      .single();

    if (error) throw error;

    return res.json({ note: data });
  }),
);

// DELETE /supervision/notes/:noteId
router.delete(
  '/notes/:noteId',
  requireRole(...facultyRoles),
  asyncHandler(async (req, res) => {
    const { data: note, error: lookupError } =
      await supabaseAdmin
        .from('supervision_notes')
        .select('id, faculty_id')
        .eq('id', req.params.noteId)
        .maybeSingle();

    if (lookupError) throw lookupError;

    if (!note) {
      return fail(res, 404, 'Note not found.');
    }

    if (
      req.profile.role !== 'admin' &&
      note.faculty_id !== req.profile.id
    ) {
      return fail(
        res,
        403,
        'You can only delete your own notes.',
        'FORBIDDEN',
      );
    }

    const { error } = await supabaseAdmin
      .from('supervision_notes')
      .delete()
      .eq('id', note.id);

    if (error) throw error;

    return res.json({ success: true });
  }),
);

export default router;