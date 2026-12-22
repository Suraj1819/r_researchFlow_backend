import { randomUUID } from 'node:crypto';
import { supabaseAdmin } from '../config/supabase.js';
import { AppError } from '../middleware/errorHandler.js';

export async function projectFacultyOptions(userId, term = '') {
  if (term && term.length < 2) throw AppError(400, 'VALIDATION_ERROR', 'Enter at least two characters');
  const { data, error } = await supabaseAdmin.rpc('rf_project_faculty_options', { p_student: userId, p_term: term });
  if (error) throw AppError(500, 'QUERY_FAILED', 'Unable to find faculty');
  return data || [];
}

function generateProjectCode() {
  const year = new Date().getFullYear();
  const rand = Math.random().toString(36).substring(2, 6).toUpperCase();
  return `RF-${year}-${rand}`;
}

export async function createDraft(userId, payload) {
  // Ensure profile row exists (FK projects.created_by → profiles.id)
  const { data: existingProfile } = await supabaseAdmin
    .from('profiles')
    .select('id, full_name, registration_number, roll_number')
    .eq('id', userId)
    .maybeSingle();

  if (!existingProfile) {
    const { error: profileErr } = await supabaseAdmin.from('profiles').upsert({
      id: userId,
      full_name: 'Student',
      role: 'student',
    }, { onConflict: 'id' });
    if (profileErr) {
      console.error('[createDraft] profile', profileErr);
      throw AppError(500, 'PROFILE_MISSING', 'Your profile is not set up yet. Sign out and sign in again, or re-run Phase 1 SQL (profile insert policy).');
    }
  }

  const code = generateProjectCode();
  const { data: project, error } = await supabaseAdmin
    .from('projects')
    .insert({
      project_code: code,
      title: payload.title || 'Untitled project',
      short_description: payload.short_description || null,
      problem_statement: payload.problem_statement || null,
      objectives: payload.objectives || [],
      project_type: payload.project_type || 'major',
      ownership_mode: payload.ownership_mode || 'team',
      category_id: payload.category_id || null,
      stage: payload.stage || 'planning',
      duration_min_months: payload.duration_min_months ?? 3,
      duration_max_months: payload.duration_max_months ?? 6,
      start_date: payload.start_date || null,
      target_end_date: payload.target_end_date || null,
      visibility: payload.visibility || 'team',
      status: 'draft',
      created_by: userId,
    })
    .select()
    .single();

  if (error) {
    console.error('[createDraft]', error);
    const msg = error.message || 'Failed to create project draft';
    // Common causes surfaced clearly
    if (msg.includes('foreign key') || error.code === '23503') {
      throw AppError(500, 'CREATE_FAILED', 'Profile not found in database. Re-login or run Phase 1 SQL + profile insert policy.');
    }
    if (msg.includes('project_code') || error.code === '23505') {
      throw AppError(500, 'CREATE_FAILED', 'Project code collision — please try again.');
    }
    throw AppError(500, 'CREATE_FAILED', msg);
  }

  const { error: memberError } = await supabaseAdmin.from('project_members').insert({
    project_id: project.id,
    student_id: userId,
    team_role: 'leader',
    membership_status: 'active',
    accepted_at: new Date().toISOString(),
  });

  if (memberError) {
    console.error('[createDraft] member', memberError);
    await supabaseAdmin.from('projects').delete().eq('id', project.id);
    throw AppError(500, 'CREATE_FAILED', memberError.message || 'Failed to register project leader');
  }

  // Roster is optional at create time (table may not exist until Phase 6)
  {
    const profile = existingProfile || { full_name: 'Leader' };
    const { error: rosterErr } = await supabaseAdmin.from('project_roster').insert({
      project_id: project.id,
      full_name: profile.full_name || 'Leader',
      registration_number: profile.registration_number || null,
      roll_number: profile.roll_number || null,
      is_leader: true,
      linked_student_id: userId,
      sort_order: 0,
    });
    if (rosterErr) console.warn('[createDraft] roster optional:', rosterErr.message);
  }

  return project;
}

export async function getProjectById(projectId, userId) {
  const { data: project, error } = await supabaseAdmin
    .from('projects')
    .select(`
      *,
      category:project_categories(id, name, slug),
      members:project_members(
        id, student_id, team_role, membership_status, responsibility, accepted_at,
        student:profiles!project_members_student_id_fkey(
          id, full_name, registration_number, roll_number, avatar_url, bio, github_url, linkedin_url
        )
      ),
      technologies:project_technologies(
        id, usage_status, purpose,
        technology:technologies(id, name, category)
      ),
      roster:project_roster(*)
    `)
    .eq('id', projectId)
    .single();

  if (error || !project) throw AppError(404, 'NOT_FOUND', 'Project not found');

  if (project.visibility === 'private' && project.created_by !== userId) {
    throw AppError(403, 'FORBIDDEN', 'This project is private');
  }

  const isMember =
    project.created_by === userId ||
    (project.members || []).some((m) => m.student_id === userId && m.membership_status === 'active');

  if (!isMember && project.visibility !== 'public') {
    const { data: profile } = await supabaseAdmin
      .from('profiles')
      .select('role')
      .eq('id', userId)
      .maybeSingle();
    const staff = profile && ['faculty', 'reviewer', 'coordinator', 'admin'].includes(profile.role);
    const reviewable = ['submitted', 'under_review', 'changes_requested', 'approved', 'rejected'].includes(project.status);
    if (!(staff && reviewable && project.visibility === 'faculty' && (profile.role === 'admin' || (project.assigned_faculty_ids || []).includes(userId)))) {
      throw AppError(403, 'FORBIDDEN', 'You do not have access to this project');
    }
  }
  return project;
}


export async function listMyProjects(userId) {
  const { data: memberships, error: mErr } = await supabaseAdmin
    .from('project_members')
    .select('project_id')
    .eq('student_id', userId)
    .eq('membership_status', 'active');

  if (mErr) {
    console.error('[listMyProjects] memberships:', mErr);
    throw AppError(500, 'QUERY_FAILED', 'Failed to load projects');
  }

  const projectIds = [
    ...new Set((memberships || []).map((m) => m.project_id)),
  ];

  if (projectIds.length === 0) return [];

  const { data, error } = await supabaseAdmin
    .from('projects')
    .select(`
      id,
      project_code,
      title,
      short_description,
      project_type,
      ownership_mode,
      stage,
      status,
      visibility,
      created_by,
      created_at,
      updated_at,
      submitted_at,
      category:project_categories(id, name)
    `)
    .in('id', projectIds)
    .order('updated_at', { ascending: false });

  if (error) {
    console.error('[listMyProjects] projects:', error);
    throw AppError(500, 'QUERY_FAILED', 'Failed to load projects');
  }

  const projects = (data || []).filter(
    (project) => project.visibility !== 'private' || project.created_by === userId,
  );

  if (projects.length === 0) return [];

  const listedProjectIds = projects.map((project) => project.id);

  const { data: activeMembers, error: membersError } = await supabaseAdmin
    .from('project_members')
    .select('project_id')
    .in('project_id', listedProjectIds)
    .eq('membership_status', 'active');

  if (membersError) {
    console.error('[listMyProjects] active members:', membersError);
    throw AppError(500, 'QUERY_FAILED', 'Failed to load project member counts');
  }

  const memberCounts = new Map();

  for (const member of activeMembers || []) {
    memberCounts.set(
      member.project_id,
      (memberCounts.get(member.project_id) || 0) + 1,
    );
  }

  return projects.map((project) => ({
    ...project,
    active_member_count: memberCounts.get(project.id) || 0,
    member_count: memberCounts.get(project.id) || 0,
    members_count: memberCounts.get(project.id) || 0,
    team_size: memberCounts.get(project.id) || 0,
  }));
}


export async function updateProject(projectId, userId, payload) {
  const { data: membership } = await supabaseAdmin
    .from('project_members')
    .select('team_role, membership_status')
    .eq('project_id', projectId)
    .eq('student_id', userId)
    .eq('membership_status', 'active')
    .maybeSingle();
  if (!membership) throw AppError(403, 'FORBIDDEN', 'Not a project member');

  const { data: project } = await supabaseAdmin.from('projects').select('id, status, visibility, created_by').eq('id', projectId).single();
  if (!project) throw AppError(404, 'NOT_FOUND', 'Project not found');
  if (project.created_by !== userId &&
      (project.visibility === 'private' || payload.visibility === 'private')) {
    throw AppError(403, 'FORBIDDEN', 'Only the creator can manage a private project');
  }
  if (['submitted','under_review','changes_requested','approved','rejected'].includes(project.status)
      && payload.visibility !== undefined && payload.visibility !== project.visibility) {
    throw AppError(400, 'INVALID_VISIBILITY', 'Cannot change visibility after submission');
  }
  if (project.status === 'personal' && ['faculty', 'public'].includes(payload.visibility)) {
    throw AppError(400, 'INVALID_VISIBILITY', 'Finalized projects must stay private or team only');
  }

  if (payload.start_date && payload.target_end_date) {
    if (new Date(payload.target_end_date) < new Date(payload.start_date)) {
      throw AppError(400, 'VALIDATION_ERROR', 'Completion date cannot be before start date', {
        target_end_date: 'Must be on or after start date',
      });
    }
  }

  const { data: updated, error: upErr } = await supabaseAdmin
    .from('projects')
    .update({ ...payload, updated_at: new Date().toISOString() })
    .eq('id', projectId)
    .select()
    .single();
  if (upErr) throw AppError(500, 'UPDATE_FAILED', 'Failed to update project');
  return updated;
}

export async function finalizeProject(projectId, userId) {
  const { data: project, error } = await supabaseAdmin
    .from('projects')
    .select('*')
    .eq('id', projectId)
    .eq('created_by', userId)
    .maybeSingle();

  if (error) throw AppError(500, 'QUERY_FAILED', 'Could not load the project');
  if (!project) throw AppError(404, 'NOT_FOUND', 'Project not found');
  if (!['private', 'team'].includes(project.visibility)) {
    throw AppError(400, 'INVALID_VISIBILITY', 'Choose Private or Team only before finalizing');
  }
  if (project.status === 'personal') return project;
  if (!['draft', 'awaiting_members'].includes(project.status)) {
    throw AppError(409, 'INVALID_STATE', 'Only drafts and projects awaiting members can be finalized');
  }

  const { data: finalized, error: updateError } = await supabaseAdmin
    .from('projects')
    .update({ status: 'personal', updated_at: new Date().toISOString() })
    .eq('id', projectId)
    .eq('created_by', userId)
    .eq('status', project.status)
    .eq('visibility', project.visibility)
    .select()
    .maybeSingle();

  if (updateError) throw AppError(500, 'FINALIZE_FAILED', 'Could not save the finalized project');
  if (!finalized) throw AppError(409, 'CONFLICT', 'The project changed. Refresh and try again.');
  return finalized;
}

async function canJoinFinalizedTeamProject(projectId, userId) {
  const { data: invitation, error } = await supabaseAdmin
    .from('project_invitations')
    .select('status, expires_at')
    .eq('project_id', projectId)
    .eq('invitee_id', userId)
    .in('status', ['pending', 'accepted'])
    .order('created_at', { ascending: false })
    .limit(1)
    .maybeSingle();

  if (error) throw AppError(500, 'QUERY_FAILED', 'Could not check the team invitation');
  return invitation?.status === 'accepted' ||
    (invitation?.status === 'pending' &&
      new Date(invitation.expires_at) > new Date());
}

export async function saveRoster(projectId, userId, members) {
  const { data: membership, error: membershipError } = await supabaseAdmin
    .from('project_members').select('team_role')
    .eq('project_id', projectId).eq('student_id', userId)
    .eq('membership_status', 'active').maybeSingle();
  if (membershipError) throw AppError(500, 'QUERY_FAILED', 'Could not verify project membership');
  if (!membership || membership.team_role !== 'leader') {
    throw AppError(403, 'FORBIDDEN', 'Only the leader can edit the team roster');
  }
  if (!Array.isArray(members) || members.length > 4) {
    throw AppError(400, 'TEAM_SIZE_INVALID', 'Provide zero to four additional teammates.');
  }
  const clean = value => typeof value === 'string' ? value.trim() : '';
  const normal = value => clean(value).toLowerCase();
  const seen = new Set();
  const submitted = members.map((m, index) => {
    const registration = clean(m?.registration_number);
    const roll = clean(m?.roll_number);
    if (!registration && !roll) throw AppError(400, 'VALIDATION_ERROR', 'Enter a registration or roll number for each teammate');
    const key = registration ? 'reg:' + normal(registration) : 'roll:' + normal(roll);
    if (seen.has(key)) throw AppError(400, 'DUPLICATE_MEMBER', 'Duplicate teammate in team roster');
    seen.add(key);
    return {
      registration_number: registration || null,
      roll_number: roll || null,
      full_name: clean(m?.full_name) || '',
      department: clean(m?.department) || null,
      semester: clean(m?.semester) || null,
      academic_year: clean(m?.academic_year) || null,
      responsibility: clean(m?.responsibility) || null,
      sort_order: index + 1,
    };
  });

  const { data: prior, error: readError } = await supabaseAdmin.from('project_roster')
    .select('*').eq('project_id', projectId).eq('is_leader', false);
  if (readError) throw AppError(500, 'QUERY_FAILED', 'Unable to read team roster');
  const previous = prior || [];
  const used = new Set();
  const match = (old, incoming) => {
    // Preserve a previously linked identity only when supplied identifiers agree.
    if (incoming.registration_number && old.registration_number) {
      if (normal(incoming.registration_number) !== normal(old.registration_number)) return false;
      return !incoming.roll_number || !old.roll_number || normal(incoming.roll_number) === normal(old.roll_number);
    }
    // A roll can identify a manual roster entry with no registration. Never
    // reassign an existing linked account merely because the roll matches.
    return !old.linked_student_id && incoming.roll_number && old.roll_number &&
      normal(incoming.roll_number) === normal(old.roll_number) && !old.registration_number;
  };
  const rows = submitted.map(incoming => {
    const candidates = previous.filter(old=>!used.has(old.id) && match(old,incoming));
    const old = candidates.length === 1 ? candidates[0] : null;
    if (old) used.add(old.id);
    return {
      id: old?.id || randomUUID(),
      project_id: projectId,
      ...incoming,
      full_name: incoming.full_name || (old?.linked_student_id ? clean(old.full_name) : ''),
      email: old?.email || null,
      is_leader: false,
      // Never trust a client-supplied student ID or grant membership.
      linked_student_id: old?.linked_student_id || null,
    };
  });
  const retainedLinked = previous.filter(old=>old.linked_student_id && !used.has(old.id));
  if (rows.length + retainedLinked.length > 4) {
    throw AppError(400,'TEAM_SIZE_INVALID','The existing linked team members must be retained. Reduce additional manual entries.');
  }
  // Perform writes before removing obsolete unlinked entries; keep linked
  // roster rows intact and never touch real project_members or invitations.
  if (rows.length) {
    const {error:writeError} = await supabaseAdmin.from('project_roster').upsert(rows,{onConflict:'id'});
    if (writeError) {
      console.error('[saveRoster]',writeError.code,writeError.message);
      throw AppError(500,'SAVE_FAILED','Failed to save team roster');
    }
  }
  const obsolete = previous.filter(row=>!row.linked_student_id && !used.has(row.id)).map(row=>row.id);
  if (obsolete.length) {
    const {error:deleteError} = await supabaseAdmin.from('project_roster').delete()
      .eq('project_id',projectId).eq('is_leader',false).is('linked_student_id',null).in('id',obsolete);
    if (deleteError) throw AppError(500,'SAVE_FAILED','Could not finish saving team roster');
  }
  await supabaseAdmin.from('projects').update({updated_at:new Date().toISOString()}).eq('id',projectId);
  const {data:result,error:resultError} = await supabaseAdmin.from('project_roster').select('*')
    .eq('project_id',projectId).eq('is_leader',false).order('sort_order');
  if (resultError) throw AppError(500,'QUERY_FAILED','Could not reload team roster');
  return result || [];
}

export async function joinByProjectCode(userId, projectCode) {
  const code = (projectCode || '').trim().toUpperCase();
  if (!code) throw AppError(400, 'VALIDATION_ERROR', 'Project ID is required');

  const { data: project, error: lookupError } = await supabaseAdmin
    .from('projects')
    .select('id, project_code, title, ownership_mode, status, visibility, created_by')
    .eq('project_code', code)
    .maybeSingle();
  if (lookupError) throw AppError(500, 'QUERY_FAILED', 'Could not look up project');
  if (!project) throw AppError(404, 'NOT_FOUND', 'No project found with that Project ID');
  if (project.created_by === userId) return { project, already_member: true };
  const { data: joiningProfile, error: joiningError } = await supabaseAdmin.from('profiles').select('role').eq('id', userId).maybeSingle();
  if (joiningError || joiningProfile?.role !== 'student') throw AppError(403, 'FORBIDDEN', 'Only students can join a project team');
  if (project.visibility === 'private' || project.ownership_mode === 'solo') {
    throw AppError(404, 'NOT_FOUND', 'No project found with that Project ID');
  }


  const { data: existing } = await supabaseAdmin
    .from('project_members')
    .select('id, membership_status')
    .eq('project_id', project.id)
    .eq('student_id', userId)
    .maybeSingle();
  if (existing?.membership_status === 'active') return { project, already_member: true };
  if (project.status === 'personal' && project.visibility !== 'team' && !(await canJoinFinalizedTeamProject(project.id, userId))) {
    throw AppError(404, 'NOT_FOUND', 'No project found with that Project ID');
  }


  const { count } = await supabaseAdmin
    .from('project_members')
    .select('id', { count: 'exact', head: true })
    .eq('project_id', project.id)
    .eq('membership_status', 'active');
  if ((count || 0) >= 5) throw AppError(400, 'TEAM_FULL', 'This project already has 5 members');

  const { data: profile } = await supabaseAdmin
    .from('profiles')
    .select('id, full_name, registration_number')
    .eq('id', userId)
    .single();

  let rosterMatch = null;
  if (profile?.registration_number) {
    const { data } = await supabaseAdmin
      .from('project_roster')
      .select('id')
      .eq('project_id', project.id)
      .eq('registration_number', profile.registration_number)
      .is('linked_student_id', null)
      .maybeSingle();
    rosterMatch = data;
  }

  if (existing) {
    await supabaseAdmin.from('project_members').update({
      membership_status: 'active',
      accepted_at: new Date().toISOString(),
      removed_at: null,
    }).eq('id', existing.id);
  } else {
    const { error } = await supabaseAdmin.from('project_members').insert({
      project_id: project.id,
      student_id: userId,
      team_role: 'member',
      membership_status: 'active',
      accepted_at: new Date().toISOString(),
    });
    if (error) throw AppError(500, 'JOIN_FAILED', 'Failed to join project');
  }

  if (rosterMatch) {
    await supabaseAdmin.from('project_roster').update({ linked_student_id: userId }).eq('id', rosterMatch.id);
  }

  const { error: _notifErr } = await supabaseAdmin.from('notifications').insert({
    recipient_id: project.created_by,
    type: 'member_joined',
    title: 'Team member joined',
    message: `${profile?.full_name || 'A student'} joined your project via Project ID`,
    project_id: project.id,
  });
if (typeof _notifErr !== 'undefined' && _notifErr) console.warn('[notifications]', _notifErr.message);
if (typeof _auditErr !== 'undefined' && _auditErr) console.warn('[audit]', _auditErr.message);

  return { project, already_member: false };
}

export async function kickMember(projectId, leaderId, studentId) {
  if (leaderId === studentId) throw AppError(400, 'INVALID', 'Leader cannot remove themselves');
  const { data: leader } = await supabaseAdmin
    .from('project_members')
    .select('team_role')
    .eq('project_id', projectId)
    .eq('student_id', leaderId)
    .eq('membership_status', 'active')
    .single();
  if (!leader || leader.team_role !== 'leader') throw AppError(403, 'FORBIDDEN', 'Only the leader can remove members');

  const { data: target } = await supabaseAdmin
    .from('project_members')
    .select('id, team_role')
    .eq('project_id', projectId)
    .eq('student_id', studentId)
    .eq('membership_status', 'active')
    .maybeSingle();
  if (!target) throw AppError(404, 'NOT_FOUND', 'Member not found');
  if (target.team_role === 'leader') throw AppError(400, 'INVALID', 'Cannot remove the leader');

  await supabaseAdmin.from('project_members').update({
    membership_status: 'removed',
    removed_at: new Date().toISOString(),
  }).eq('id', target.id);

  await supabaseAdmin.from('project_roster').update({ linked_student_id: null })
    .eq('project_id', projectId).eq('linked_student_id', studentId);

  const { error: _notifErr } = await supabaseAdmin.from('notifications').insert({
    recipient_id: studentId,
    type: 'member_removed',
    title: 'Removed from project',
    message: 'You were removed from a project by the team leader',
    project_id: projectId,
  });
if (typeof _notifErr !== 'undefined' && _notifErr) console.warn('[notifications]', _notifErr.message);
if (typeof _auditErr !== 'undefined' && _auditErr) console.warn('[audit]', _auditErr.message);

  return { success: true };
}

export async function submitProject(projectId, userId, facultyIds = []) {
  const { data: project, error } = await supabaseAdmin
    .from('projects')
    .select(`*, members:project_members(id, student_id, team_role, membership_status), roster:project_roster(*)`)
    .eq('id', projectId)
    .single();
  if (error || !project) throw AppError(404, 'NOT_FOUND', 'Project not found');

  const { data: membership } = await supabaseAdmin
    .from('project_members')
    .select('team_role')
    .eq('project_id', projectId)
    .eq('student_id', userId)
    .eq('membership_status', 'active')
    .single();
  if (!membership) throw AppError(403, 'FORBIDDEN', 'Not a project member');

  if (project.visibility !== 'faculty') {
    throw AppError(400, 'INVALID_VISIBILITY', 'Choose Faculty visibility before submitting');
  }

  if (!['draft', 'awaiting_members', 'changes_requested'].includes(project.status)) {
    throw AppError(400, 'INVALID_STATE', 'Project is not in a submittable state');
  }

  const fieldErrors = {};
  if (!project.title || project.title === 'Untitled project' || project.title.length < 5) {
    fieldErrors.title = 'Provide a meaningful title (5–150 characters)';
  }
  if (!project.short_description || project.short_description.length < 30) {
    fieldErrors.short_description = 'Short description must be at least 30 characters';
  }
  if (!project.problem_statement || project.problem_statement.length < 50) {
    fieldErrors.problem_statement = 'Problem statement must be at least 50 characters';
  }
  if (!project.objectives || project.objectives.length < 1) {
    fieldErrors.objectives = 'At least one objective is required';
  }
  const rosterNonLeader = (project.roster || []).filter((r) => !r.is_leader);
  if (project.ownership_mode === 'solo' && rosterNonLeader.length > 0) {
    fieldErrors.team = 'Solo projects cannot include additional roster members.';
  }
  if (project.ownership_mode === 'team' && rosterNonLeader.length > 4) {
    fieldErrors.team = 'A team can have at most 4 additional members.';
  }
  if (Object.keys(fieldErrors).length > 0) {
    throw AppError(400, 'VALIDATION_ERROR', 'Project is not ready for submission', fieldErrors);
  }

  // Resolve recipients before making the submission visible.
  if (project.created_by !== userId) throw AppError(403, 'FORBIDDEN', 'Only the project owner can submit');
  let assigned = [...new Set(facultyIds)];
  if (assigned.length === 0) {
    const candidates = await projectFacultyOptions(userId);
    if (!candidates.length) throw AppError(400, 'NO_MATCHING_FACULTY', 'No matching faculty. Select faculty manually.');
    assigned = [candidates[0].id];
  } else {
    const { data: eligible, error: validationError } = await supabaseAdmin.from('profiles')
      .select('id').in('id', assigned).in('role', ['faculty', 'reviewer', 'coordinator']);
    if (validationError) throw AppError(500, 'QUERY_FAILED', 'Unable to verify faculty');
    if (eligible?.length !== assigned.length || assigned.includes(userId)) throw AppError(400, 'INVALID_FACULTY', 'One or more selected faculty are not eligible');
  }

  const { data: submitted, error: subErr } = await supabaseAdmin
    .from('projects')
    .update({ assigned_faculty_ids: assigned, status: 'submitted', submitted_at: new Date().toISOString(), updated_at: new Date().toISOString() })
    .eq('id', projectId)
    .eq('status', project.status)
    .eq('visibility', 'faculty')
    .select()
    .single();
  if (subErr || !submitted) throw AppError(409, 'CONFLICT', 'Project was modified concurrently; please retry');

  const { error: _auditErr } = await supabaseAdmin.from('audit_logs').insert({
    actor_id: userId,
    action: 'project.submitted',
    entity_type: 'project',
    entity_id: projectId,
    metadata: { previous_status: project.status },
  });
if (typeof _notifErr !== 'undefined' && _notifErr) console.warn('[notifications]', _notifErr.message);
if (typeof _auditErr !== 'undefined' && _auditErr) console.warn('[audit]', _auditErr.message);

  return submitted;
}


export async function searchStudents(search, excludeIds = []) {
  const filters =
    search && typeof search === 'object' ? search : {};

  const registrationNumber = String(
    filters.registrationNumber ??
    filters.registration_number ??
    ''
  ).trim();

  const rollNumber = String(
    filters.rollNumber ??
    filters.roll_number ??
    ''
  ).trim();

  const q =
    typeof search === 'string'
      ? search.trim()
      : String(filters.q ?? '').trim();

  if (!registrationNumber && !rollNumber && !q) {
    return [];
  }

  const excludedIds = new Set(
    Array.isArray(excludeIds) ? excludeIds : []
  );

  // Escape LIKE wildcard characters.
  const escapeLike = (value) =>
    value.replace(/[\\%_]/g, '\\$&');

  let query = supabaseAdmin
    .from('profiles')
    .select(`
      id,
      full_name,
      email,
      role,
      registration_number,
      roll_number,
      academic_year,
      semester,
      session_year,
      branch,
      department_id,
      bio,
      avatar_url,
      github_url,
      linkedin_url,
      portfolio_url,
      is_active,
      created_at,
      updated_at
    `)
    .eq('role', 'student')
    .eq('is_active', true);

  // Both identifiers must match the same student.
  if (registrationNumber && rollNumber) {
    query = query
      .ilike(
        'registration_number',
        escapeLike(registrationNumber)
      )
      .ilike(
        'roll_number',
        escapeLike(rollNumber)
      );
  }

  // Search using registration number only.
  else if (registrationNumber) {
    query = query.ilike(
      'registration_number',
      escapeLike(registrationNumber)
    );
  }

  // Search using roll number only.
  else if (rollNumber) {
    query = query.ilike(
      'roll_number',
      escapeLike(rollNumber)
    );
  }

  // General student search.
  else {
    const safeSearch = escapeLike(q)
      .replace(/\\/g, '\\\\')
      .replace(/"/g, '\\"');

    query = query.or(
      [
        `full_name.ilike."%${safeSearch}%"`,
        `registration_number.ilike."%${safeSearch}%"`,
        `roll_number.ilike."%${safeSearch}%"`
      ].join(',')
    );
  }

  const { data, error } = await query
    .order('full_name', { ascending: true })
    .limit(20);

  if (error) {
    console.error('[searchStudents] Supabase error:', {
      message: error.message,
      code: error.code,
      details: error.details,
      hint: error.hint,
    });

    throw AppError(
      500,
      'QUERY_FAILED',
      'Failed to search student profiles'
    );
  }

  return (data || [])
    .filter((student) => !excludedIds.has(student.id))
    .map((student) => ({
      ...student,
      registration_number:
        student.registration_number ?? null,
      roll_number: student.roll_number ?? null,
      academic_year: student.academic_year ?? null,
      semester: student.semester ?? null,
      session_year: student.session_year ?? null,
      branch: student.branch ?? null,
    }));
}


export async function deleteProject(projectId, userId) {
  // 1. Check whether the project exists and belongs to this user.
  const { data: project, error: projectError } = await supabaseAdmin
    .from('projects')
    .select('id, created_by, status')
    .eq('id', projectId)
    .maybeSingle();

  if (projectError) {
    console.error('[deleteProject] lookup:', projectError);
    throw AppError(500, 'QUERY_FAILED', 'Failed to find project');
  }

  if (!project) {
    throw AppError(404, 'NOT_FOUND', 'Project not found');
  }

  if (project.created_by !== userId) {
    throw AppError(403, 'FORBIDDEN', 'Only the project creator can delete this project');
  }

  // 2. Delete the project.
  // Related records must either be configured with ON DELETE CASCADE
  // or be handled explicitly according to your database schema.
  const { data: deletedProject, error: deleteError } = await supabaseAdmin
    .from('projects')
    .delete()
    .eq('id', projectId)
    .eq('created_by', userId)
    .select('id')
    .maybeSingle();

  if (deleteError) {
    console.error('[deleteProject] delete:', deleteError);

    if (deleteError.code === '23503') {
      throw AppError(
        409,
        'PROJECT_HAS_DEPENDENCIES',
        'Project cannot be deleted because related records still exist. Configure the appropriate foreign-key cleanup or cascade rules.'
      );
    }

    throw AppError(500, 'DELETE_FAILED', 'Failed to delete project');
  }

  if (!deletedProject) {
    throw AppError(409, 'DELETE_FAILED', 'Project was not deleted');
  }

  return { success: true };
}

export async function lookupProjectByCode(projectCode, userId) {
  const code = (projectCode || '').trim().toUpperCase();

  if (!code) {
    throw AppError(400, 'VALIDATION_ERROR', 'Project ID is required');
  }

  const { data: project, error } = await supabaseAdmin
    .from('projects')
    .select(`
      id,
      project_code,
      title,
      short_description,
      problem_statement,
      objectives,
      project_type,
      ownership_mode,
      category_id,
      stage,
      status,
      visibility,
      start_date,
      target_end_date,
      duration_min_months,
      duration_max_months,
      created_by,
      created_at,
      members:project_members(
        id,
        student_id,
        team_role,
        membership_status,
        responsibility,
        accepted_at,
        student:profiles!project_members_student_id_fkey(
          id,
          full_name,
          registration_number,
          roll_number,
          academic_year,
          semester,
          avatar_url
        )
      ),
      roster:project_roster(
        id,
        full_name,
        email,
        registration_number,
        roll_number,
        department,
        academic_year,
        semester,
        responsibility,
        is_leader,
        linked_student_id,
        sort_order
      )
    `)
    .eq('project_code', code)
    .maybeSingle();

  if (error) {
    console.error('[lookupProjectByCode]', error);
    throw AppError(500, 'QUERY_FAILED', 'Failed to look up project');
  }

  if (!project) return null;

  if (project.created_by !== userId) {
    const { data: viewer, error: viewerError } = await supabaseAdmin.from('profiles').select('role').eq('id', userId).maybeSingle();
    if (viewerError || viewer?.role !== 'student') return null;
  }

  // Only show active project members.
  const activeMembers = (project.members || [])
    .filter((member) => member.membership_status === 'active')
    .sort((a, b) => {
      if (a.team_role === 'leader') return -1;
      if (b.team_role === 'leader') return 1;
      return 0;
    });

  if (project.created_by !== userId) {
    if (project.visibility === 'private' || project.ownership_mode === 'solo') return null;
    const isMember = activeMembers.some((member) => member.student_id === userId);
    if (project.status === 'personal' && project.visibility !== 'team' && !isMember &&
        !(await canJoinFinalizedTeamProject(project.id, userId))) return null;
  }

  // Keep the saved roster too, since some teammates may not have joined yet.
  const roster = (project.roster || [])
    .sort((a, b) => (a.sort_order ?? 0) - (b.sort_order ?? 0));

  const alreadyMember = project.created_by === userId || activeMembers.some(m => m.student_id === userId);
  return {
    ...project,
    already_member: project.created_by === userId || activeMembers.some(m => m.student_id === userId),
    members: activeMembers.map(({ student, ...member }) => ({ ...member, student: student ? (alreadyMember ? student : { id: student.id, full_name: student.full_name, avatar_url: student.avatar_url }) : null })),
    roster: project.created_by === userId || activeMembers.some(m => m.student_id === userId) ? roster : [],
    team_size: activeMembers.length,
  };
}


