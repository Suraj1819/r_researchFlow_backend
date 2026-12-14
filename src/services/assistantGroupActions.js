import { z } from 'zod';
import { supabaseAdmin } from '../config/supabase.js';
import { listGroups, getGroup, joinGroup, requestGroupSubmissionApproval, requestResubmission } from './groupService.js';
import { listMyProjects, getProjectById } from './projectService.js';
import { listLinks } from './workspaceService.js';
import { findNamedRecord } from './assistantNameMatch.js';

const projectTypes = ['Major Project', 'Minor Project', 'Research Project', 'Prototype', 'Course Project'];
const detailTopics = ['deadline', 'supervisor', 'coordinator', 'branch', 'session', 'year', 'semester',
  'updated', 'membership', 'project', 'summary', 'members', 'identity', 'presentation', 'submission',
  'approval', 'resubmission', 'feedback'];

const optionalText = (max) => z.string().trim().max(max).nullish();
const draftFields = z.object({
  team_name: optionalText(200), project_title: optionalText(200),
  project_domain: optionalText(200), project_type: z.enum(projectTypes).nullish(),
  start_date: z.string().regex(/^\d{4}-\d{2}-\d{2}$/).nullish(),
  technologies: optionalText(500), department: optionalText(200),
  faculty_name: optionalText(200), project_summary: optionalText(6000),
  problem_statement: optionalText(4000), objectives: optionalText(4000),
  methodology: optionalText(4000), expected_outcome: optionalText(4000),
  github_url: optionalText(2000), demo_url: optionalText(2000), linkedin_url: optionalText(2000),
});

export const groupActionSchema = z.object({
  type: z.literal('student_group_action'),
  operation: z.enum(['open_group', 'join_group', 'fill_submission', 'prepare_submission',
    'group_details', 'fill_team', 'fill_summary', 'save_draft', 'refresh_group',
    'request_approval', 'request_resubmission', 'open_presentation', 'pick_presentation', 'edit_submission', 'draft_delete_request']),
  group: z.string().trim().min(1).max(200).nullish(),
  project: z.string().trim().min(1).max(200).nullish(),
  reason: optionalText(2000),
  topics: z.array(z.enum(detailTopics)).max(12).nullish(),
  fields: draftFields.nullish(),
  after_join: z.enum(['fill', 'prepare']).nullish(),
  prepare_after_draft: z.boolean().nullish(),
});

export const groupActionInstructions = [
  'For specific student groups use {"type":"student_group_action","operation":"open_group","group":"group title","project":null}.',
  'Use join_group only if the latest message explicitly asks to join. Use fill_submission to fill a group submission from a saved project. Use prepare_submission for a request to submit, which always shows a confirmation first.',
  'Extract group and project titles only from the user. Set group null for the current submission page. Opening the generic My Groups list uses navigate, not this action.',
  'For a combined join and fill request, use join_group and pass the project title only if the user also expressly requested autofill.',
  'Use group_details for live group or own submission details such as branch, coordinator, supervisor, session, deadline, status, team, title, summary, files or review dates. Extract the named group when provided.',
  'Use fill_team for filling team and saved registration or roll numbers. Use fill_summary for importing summary, problem statement and objectives. Use save_draft, refresh_group, open_presentation, request_approval or request_resubmission for corresponding explicit commands.',
  'For request_resubmission extract the literal reason provided by the user. If the user requests a deletion message, use draft_delete_request. It only writes a draft message.',
  'Understand ordinary Hindi, English and Roman Hindi, not keyword templates. A question such as “deadline kab hai” needs group_details with topics ["deadline"]. For Hindi “सुपरवाइजर कौन, deadline कब, last update कब” use ["supervisor","deadline","updated"]. Omit topics when asked for all details. For “mera registration/email kya hai” use ["identity"].',
  'Use open_group for opening a named group and join_group for genuinely explicit join or join-if-needed instructions. For combined join and fill use after_join fill, or prepare when the user also wants final submission confirmation. For combined autofill and submit use prepare_after_draft true.',
  'Use edit_submission when asked to write or update particular fields, with fields keys team_name, project_title, project_domain, project_type, start_date, technologies, department, faculty_name, project_summary, problem_statement, objectives, methodology, expected_outcome, github_url, demo_url, linkedin_url. Return only requested fields. Generate original draft text for title, domain, summary, problem statement, objectives, methodology, expected outcome and technologies if requested. Dates use YYYY-MM-DD. Project type must be Major Project, Minor Project, Research Project, Prototype or Course Project.',
  'For registration, roll number, email or semester autofill, use fill_team from saved identity; do not invent identity or claim a faculty member, external link, department, or start date was supplied if it was not. Use proposed descriptions as drafts. Use pick_presentation when the user asks to attach or upload a PDF or PPT.',
  'If asked to import an existing project, use fill_submission. If asked to fill a new draft without importing, use edit_submission with drafted fields. If “add the project” is ambiguous, ask whether to use an existing saved project or create new draft content.',
  'Do not invent membership, project data, links, or submission status. The app performs these actions and returns the result.',
].join(' ');

const joinCommand = /^\s*(?:please\s+)?(?:join\b|जॉइन|जुड़)|\bjoin\s+(?:kar|karo|ho|this|again)\b|\bjoin\s+(?:if|me|kiya|nahi)\b|जॉइन[^।!?]{0,35}(?:कर|हो)|जुड़\s*(?:जाओ|दो|कर)/iu;
const openOnlyQuestion = /^\s*(?:how|when|why|what|kaise|कैसे|कब|क्यों)(?:\b|\s)|\b(?:do not|don't|never)\s+(?:join|submit|request|save)\b|(?:join|submit|save|जॉइन|सबमिट)\s*(?:मत|mat)/iu;

export function isGroupJoinCommand(question) {
  return joinCommand.test(question.trim()) && !openOnlyQuestion.test(question);
}

export function parseCurrentGroupCommand(question, groupId) {
  if (!groupId) return null;
  const text = question.trim();
  if (/^(?:please\s+)?(?:(?:mera|meri|my|मेरा|मेरी|इसका|इसकी)\s+)?(?:registration(?: number)?|roll(?: number)?|email|semester|रजिस्ट्रेशन(?: नंबर)?|रोल नंबर|ईमेल|सेमेस्टर)\s+(?:khud(?: se)?\s+|खुद(?: से)?\s+)?(?:bhar do|fill(?: it)?|भर दो|भर दीजिए)[.!?।]?$/iu.test(text)) {
    return { operation: 'fill_team' };
  }
  const topics = [];
  if (/deadline|expiry|expired|डेडलाइन|एक्सपायर/iu.test(text)) topics.push('deadline');
  if (/supervisor|सुपरवाइजर/iu.test(text)) topics.push('supervisor');
  if (/last update|updated|लास्ट अपडेट|अपडेट कब/iu.test(text)) topics.push('updated');
  if (topics.length && !/all details|पूरा|सारी डिटेल/iu.test(text) &&
      !/\b(?:open|join|fill|set|add|change|save|submit)\b|खोल|जॉइन|भर|डाल|बदल|सबमिट/iu.test(text) &&
      !/final year|फाइनल ईयर|फाइनल इयर|नाम का|named|called/iu.test(text)) {
    return { operation: 'group_details', topics };
  }
  const forCurrent = /^(?:please\s+)?(?:join(?:\s+(?:this|the|current|again|now|kar|karo|ho|jao|group|option|do))*(?:\s+\d+)?[.!?।]?|(?:इस\s*)?(?:ग्रुप\s*)?(?:जॉइन|जुड़)(?:\s+(?:हो|कर|दो|जाओ|करो))*[.!?।]?)$/iu;
  let operation;
  let reason;
  if (forCurrent.test(text) && isGroupJoinCommand(text)) operation = 'join_group';
  else if (/^(?:please\s+)?(?:save(?: this)?(?: as| to)?(?: a)? draft|draft save karo|draft save kar do|ड्राफ्ट सेव कर दो)[.!?।]?$/iu.test(text)) operation = 'save_draft';
  else if (/^(?:please\s+)?(?:refresh(?: this| the)?(?: group| page| submission)?|refresh karo|रिफ्रेश करो)[.!?।]?$/iu.test(text)) operation = 'refresh_group';
  else if (/^(?:please\s+)?(?:submit(?: this| the| my)?(?: group| project| submission)?(?: to faculty)?|सबमिट कर दो)[.!?।]?$/iu.test(text)) operation = 'prepare_submission';
  else if (/^(?:please\s+)?(?:request(?: final)? approval|request for approval|send(?: an)? approval request|approval request bhejo|अप्रूवल रिक्वेस्ट भेजो)[.!?।]?$/iu.test(text)) operation = 'request_approval';
  else if (/^(?:please\s+)?(?:ask for resubmission|request (?:for )?resubmission)(?:[.:!?।]|\s+(?:because|reason)\b|$)/iu.test(text)) {
    operation = 'request_resubmission';
    reason = text.match(/(?:reason\s*:|because\s+|:\s*)(.+)/iu)?.[1].trim();
  } else if (/^(?:please\s+)?(?:open|show)(?: this| the| my)? (?:ppt|presentation)[.!?।]?$/iu.test(text)) operation = 'open_presentation';
  else if (/^(?:please\s+)?(?:show(?: this| the| my)? (?:group|submission) (?:details|status)|what is (?:the )?(?:deadline|submission status)|is this group expired|ग्रुप की डिटेल बताओ)[.!?।]?$/iu.test(text)) operation = 'group_details';
  else if (/^(?:please\s+)?(?:fill(?: my| the)? (?:team|registration(?: number)?|roll number)(?: details)?|registration(?: number)? bhar do|team details bhar do|रजिस्ट्रेशन नंबर भर दो)[.!?।]?$/iu.test(text)) operation = 'fill_team';
  else if (/^(?:please\s+)?(?:fill(?: this| the| my)? (?:project )?summary|summary bhar do|समरी भर दो)[.!?।]?$/iu.test(text)) operation = 'fill_summary';

  return operation ? { operation, reason } : null;
}

function formatGroupDate(input) {
  if (!input) return 'Not recorded';
  if (/^\d{4}-\d{2}-\d{2}$/.test(input)) return `${input} (IST date)`;
  const date = new Date(input);
  if (!Number.isFinite(date.getTime())) return 'Not recorded';
  return new Intl.DateTimeFormat('en-IN', {
    dateStyle: 'medium', timeStyle: 'short', timeZone: 'Asia/Kolkata',
  }).format(date) + ' IST';
}

function summarizeGroup(details) {
  const { group, submission, joined } = details;
  const review = submission?.faculty_review;
  const deadline = group.submission_deadline;
  const timestamp = deadline && /^\d{4}-\d{2}-\d{2}$/.test(deadline)
    ? Date.parse(`${deadline}T23:59:59.999+05:30`) : Date.parse(deadline || '');
  const known = (value) => value || 'Not recorded';
  const memberNames = Array.isArray(submission?.member_names)
    ? submission.member_names.filter(Boolean)
    : String(submission?.member_names || '').split(',').map((name) => name.trim()).filter(Boolean);
  const groupLines = [
    group.title || group.name || 'Group',
    `Membership: ${joined ? 'Joined' : 'Not joined'}`,
    `Branch: ${known(group.branch)} · Session: ${known(group.session_year)}`,
    `Academic year: ${known(group.academic_year)} · Semester: ${known(group.semester)}`,
    `Coordinator: ${known(group.coordinator_name)}`,
    `Supervisor: ${known(group.supervisor_name)}`,
    `Opens: ${formatGroupDate(group.starts_at)}`,
    `Deadline: ${formatGroupDate(deadline)} · ${Number.isFinite(timestamp) ? (timestamp < Date.now() ? 'Expired' : 'Deadline not passed') : 'No scheduled deadline'}`,
    ...(group.description ? [`Group description: ${group.description.slice(0, 500)}`] : []),
  ];
  if (!submission) return [...groupLines, 'Your submission: No record yet.'].join('\n');
  const summary = submission.project_summary?.split(/\n\s*Team member \d+:/i)[0]?.trim();
  return [...groupLines, '',
    `Your project: ${known(submission.project_title)} · Status: ${known(submission.status)}`,
    `Submitted: ${formatGroupDate(submission.submitted_at)}`,
    `Final faculty review: ${review?.decision || (submission.submitted_at ? 'Awaiting review' : 'Not yet submitted')}`,
    `Approval requested: ${formatGroupDate(submission.approval_requested_at)}`,
    `Reviewed: ${formatGroupDate(review?.reviewed_at)}`,
    `Edit/resubmission request: ${submission.resubmission_status || 'Not requested'}`,
    `Edit requested: ${formatGroupDate(submission.resubmission_requested_at)} · Reviewed: ${formatGroupDate(submission.resubmission_reviewed_at)}`,
    `Team (${memberNames.length}): ${memberNames.join(', ') || 'None recorded'}`,
    `Presentation: ${submission.ppt_name || 'Not uploaded'}`,
    ...(summary ? [`Description: ${summary.slice(0, 700)}`] : []),
    ...(review?.feedback ? [`Faculty feedback: ${review.feedback.slice(0, 500)}`] : []),
    ...(submission.resubmission_feedback ? [`Edit request feedback: ${submission.resubmission_feedback.slice(0, 300)}`] : []),
  ].join('\n');
}

function currentStudentMember(profile) {
  if (!profile?.full_name) return [];
  return [{
    name: profile.full_name,
    registration_no: String(profile.registration_number ?? ''),
    roll_no: String(profile.roll_number ?? ''),
    branch: String(profile.branch ?? ''),
    semester: String(profile.semester ?? ''),
    email: String(profile.email ?? ''),
  }];
}

function summarizeRequested(details, topics, profile, user) {
  if (!topics?.length) return summarizeGroup(details);
  const { group, submission, joined } = details;
  const review = submission?.faculty_review;
  const memberNames = Array.isArray(submission?.member_names)
    ? submission.member_names.join(', ') : submission?.member_names;
  const values = {
    deadline: `Submission deadline: ${formatGroupDate(group.submission_deadline)}`,
    supervisor: `Supervisor: ${group.supervisor_name || 'Not recorded'}`,
    coordinator: `Coordinator: ${group.coordinator_name || 'Not recorded'}`,
    branch: `Branch: ${group.branch || 'Not recorded'}`,
    session: `Session: ${group.session_year || 'Not recorded'}`,
    year: `Academic year: ${group.academic_year || 'Not recorded'}`,
    semester: `Group semester: ${group.semester || 'Not recorded'}`,
    updated: `Group last updated: ${formatGroupDate(group.updated_at)}\nSubmission last updated: ${formatGroupDate(submission?.updated_at)}`,
    membership: joined ? 'You have joined this group.' : 'You have not joined this group.',
    project: `Your submitted project: ${submission?.project_title || 'No project recorded'}`,
    summary: `Project summary: ${submission?.project_summary?.split(/\n\s*Team member \d+:/i)[0]?.slice(0, 1200) || 'Not recorded'}`,
    members: `Team members: ${memberNames || 'None recorded'}`,
    identity: `Your saved profile: ${profile?.full_name || 'Name not recorded'}\nRegistration: ${profile?.registration_number ?? 'Not recorded'}\nRoll: ${profile?.roll_number ?? 'Not recorded'}\nEmail: ${user?.email || profile?.email || 'Not recorded'}`,
    presentation: `Presentation: ${submission?.ppt_name || 'Not uploaded'}`,
    submission: `Submission: ${submission?.status || 'No record'}\nSubmitted: ${formatGroupDate(submission?.submitted_at)}`,
    approval: `Final review: ${review?.decision || (submission?.submitted_at ? 'Awaiting review' : 'Not submitted')}\nApproval requested: ${formatGroupDate(submission?.approval_requested_at)}\nReviewed: ${formatGroupDate(review?.reviewed_at)}`,
    resubmission: `Edit/resubmission: ${submission?.resubmission_status || 'Not requested'}\nRequested: ${formatGroupDate(submission?.resubmission_requested_at)}\nReviewed: ${formatGroupDate(submission?.resubmission_reviewed_at)}`,
    feedback: `Faculty feedback: ${review?.feedback || 'Not recorded'}`,
  };
  return [...new Set(topics)].map((topic) => values[topic]).filter(Boolean).join('\n');
}

function sanitizeDraftFields(fields, question) {
  const parsed = draftFields.safeParse(fields || {});
  const source = parsed.success ? parsed.data : {};
  const normalize = (text) => text.normalize('NFKC').toLowerCase().replace(/\s+/g, ' ');
  const actual = normalize(question);

  return Object.fromEntries(Object.entries(source).filter(([key, value]) => {
    if (!value) return false;
    if (['department', 'faculty_name'].includes(key)) return actual.includes(normalize(value));
    if (key.endsWith('_url')) {
      try {
        const url = new URL(value);
        return ['http:', 'https:'].includes(url.protocol) && !url.username && !url.password && question.includes(value);
      } catch {
        return false;
      }
    }
    if (key === 'start_date') {
      const date = new Date(value + 'T00:00:00Z');
      return Number.isFinite(date.getTime()) && date.toISOString().slice(0, 10) === value;
    }
    return true;
  }));
}

export async function runStudentGroupAction(action, { user, profile, currentGroupId, selectedGroupId, selectedProjectId, question }) {
  let groupId = currentGroupId;
  if (selectedGroupId) {
    const groups = await listGroups(profile, user.id);
    if (!groups.some((group) => group.id === selectedGroupId)) {
      return { reply: 'The selected group is no longer available in My Groups.' };
    }
    groupId = selectedGroupId;
  } else if (action.group) {
    const groups = await listGroups(profile, user.id);
    const choice = findNamedRecord(groups, action.group, 'group',
      (group) => [group.title, group.name], { fuzzy: true });
    if (choice.candidates?.length) {
      return {
        reply: 'Choose a group below or say “Open 1”, “Open 2”, and so on.',
        action: {
          type: 'student_group_choices',
          allowJoin: action.operation === 'join_group' && isGroupJoinCommand(question),
          options: choice.candidates.map((group) => ({
            id: group.id,
            title: group.title || group.name || 'Group',
            details: [group.branch, group.session_year, group.academic_year,
              group.semester ? `Semester ${group.semester}` : null,
              group.coordinator_name, group.created_at?.slice(0, 10),
            ].filter(Boolean).join(' · '),
          })),
        },
      };
    }
    if (choice.error) return { reply: choice.error };
    groupId = choice.item.id;
  }

  if (!groupId) return { reply: 'Open a group or tell me its title.' };

  const details = await getGroup(groupId, user.id, profile);
  const title = details.group.title || details.group.name || 'Group';
  const result = (reply, extra = {}) => ({
    reply,
    action: { type: 'student_group_result', groupId, ...extra },
  });

  if (action.operation === 'join_group') {
    if (!isGroupJoinCommand(question)) {
      return result(`Open “${title}” to review the group before joining.`);
    }
    if (!details.joined) {
      await joinGroup(groupId, user.id);
      const verified = await getGroup(groupId, user.id, profile);
      if (!verified.joined) return result('The group did not confirm membership. Refresh it before retrying.');
    }
    const joinedMessage = details.joined ? `You are already in “${title}”.` : `Joined “${title}”.`;
    if (!action.after_join && !action.project && !action.fields) {
      return result(joinedMessage, { refreshGroup: true });
    }
    const fields = sanitizeDraftFields(action.fields, question);
    const draft = Object.keys(fields).length
      ? { fields, members: currentStudentMember({ ...profile, email: user.email || profile?.email }), overwrite: true }
      : await buildDraft(action.project, user.id);
    return result(draft.error ? `${joinedMessage} ${draft.error}` : `${joinedMessage} Review the draft before saving.`, {
      ...(draft.error ? {} : { draft, prepareAfterDraft: action.after_join === 'prepare' }),
      refreshGroup: true,
    });
  }

  if (action.operation === 'open_group') return result(`Opening “${title}”.`);
  if (action.operation === 'group_details') return { reply: summarizeRequested(details, action.topics, profile, user) };
  if (action.operation === 'refresh_group') return result(summarizeGroup(details), { refreshGroup: true });
  if (action.operation === 'pick_presentation') {
    return result('Use “Choose file” in Presentation to select your PDF, PPT, or PPTX.', { anchor: 'section-ppt' });
  }
  if (action.operation === 'open_presentation') {
    return details.submission?.ppt_name
      ? result(`Opening the presentation section for “${details.submission.ppt_name}”.`, { anchor: 'section-ppt' })
      : { reply: 'Your submission has no uploaded presentation.' };
  }
  if (action.operation === 'draft_delete_request') {
    return { reply: `Draft for your coordinator:\nCould you please review my request to remove the submission “${details.submission?.project_title || 'my project'}” from “${title}”? Please let me know the next steps.\nThe message is ready to copy.` };
  }
  if (!details.joined) return result(`Join “${title}” before filling or submitting its form.`);
  if (details.team_read_only) return result('Only the submission owner can edit this form.');

  if (action.operation === 'edit_submission') {
    if (openOnlyQuestion.test(question)) return { reply: 'Tell me which field to fill or update.' };
    const fields = sanitizeDraftFields(action.fields, question);
    if (!Object.keys(fields).length) return { reply: 'No valid values could be prepared for those fields.' };
    return result('Applying the requested field edits to your draft.', {
      draft: { fields, members: [], overwrite: true },
      prepareAfterDraft: Boolean(action.prepare_after_draft),
    });
  }

  if (action.operation === 'save_draft') {
    return result('Checking the open form before saving.', { saveDraft: true });
  }
  if (action.operation === 'request_approval') {
    if (openOnlyQuestion.test(question) || !/\b(request|send|bhej)\b|रिक्वेस्ट|भेज/iu.test(question)) {
      return { reply: summarizeGroup(details) };
    }
    if (details.submission?.approval_requested_at) {
      return { reply: `Approval was already requested on ${formatGroupDate(details.submission.approval_requested_at)}.` };
    }
    await requestGroupSubmissionApproval(groupId, user.id);
    return result('Approval request sent to faculty.', { refreshGroup: true });
  }
  if (action.operation === 'request_resubmission') {
    if (openOnlyQuestion.test(question) || !/\b(request|ask|bhej|apply)\b|रिक्वेस्ट|भेज/iu.test(question)) {
      return { reply: summarizeGroup(details) };
    }
    if (details.submission?.resubmission_status === 'pending') {
      return { reply: 'Your edit/resubmission request is already pending.' };
    }
    const suppliedReason = action.reason?.trim();
    const requestedDraft = /(?:write|draft|compose|make)\s+(?:a |the )?(?:message|reason)|खुद[^।!?]{0,18}(?:मैसेज|रीजन|कारण)|कोई\s*(?:मैसेज|मैसेज लिख|कारण)/iu.test(question);
    const reason = suppliedReason && suppliedReason.length >= 10 &&
      question.toLowerCase().includes(suppliedReason.toLowerCase())
      ? suppliedReason
      : requestedDraft ? 'Please allow me to edit my submitted project and send the revised version for faculty review.' : null;
    if (!reason) {
      return { reply: 'Tell me why you need to resubmit, or ask me to write and send a short permission request.' };
    }
    await requestResubmission(groupId, user.id, reason);
    return result('Edit/resubmission request sent to faculty.', { refreshGroup: true });
  }

  if (action.operation === 'fill_team' && !action.project) {
    const members = currentStudentMember({ ...profile, email: user.email || profile?.email });
    if (!members.length) return { reply: 'Your profile does not have a saved name to fill in the team.' };
    const missing = ['registration_no', 'roll_no', 'email', 'semester'].filter((key) => !members[0][key]);
    return result(`Applying your saved profile details.${missing.length ? ` Missing in profile: ${missing.join(', ')}.` : ''}`,
      { draft: { fields: {}, members }, anchor: 'section-team' });
  }

  if (action.operation === 'prepare_submission') {
    if (!/\bsubmit\b|सबमिट/iu.test(question) ||
        /\b(?:do not|don't|never)\s+submit\b|submit\s+mat|सबमिट\s*मत/iu.test(question) ||
        /^\s*(?:how|kaise|कैसे)\b/iu.test(question)) {
      return result('Open the form to review the submission steps.');
    }
    return result('Checking the current form before submission.', { prepare: true });
  }

  const draft = await buildDraft(action.project, user.id, selectedProjectId);
  if (draft.candidates?.length) {
    return { reply: 'Which saved project should I import?', action: {
      type: 'student_submission_project_choices',
      groupId,
      options: draft.candidates.map(({ id, title, project_code }) => ({ id, title, details: project_code })),
    } };
  }
  if (draft.error) return result(draft.error);
  if (action.operation === 'fill_team') {
    return result('Opening the team section with saved project members.', {
      draft: { fields: {}, members: draft.members }, anchor: 'section-team',
    });
  }
  if (action.operation === 'fill_summary') {
    const { project_summary, problem_statement, objectives } = draft.fields;
    return result('Opening the overview with the saved summary and objectives.', {
      draft: { fields: { project_summary, problem_statement, objectives }, members: [] },
      anchor: 'section-overview',
    });
  }
  return result(`Opening the saved project draft in “${title}”.`, { draft, prepareAfterDraft: Boolean(action.prepare_after_draft) });
}

async function buildDraft(projectName, userId, selectedProjectId) {
  const projects = await listMyProjects(userId);
  const picked = selectedProjectId && projects.find((project) => project.id === selectedProjectId);
  if (selectedProjectId && !picked) return { error: 'That project is no longer available in your project list.' };
  const selected = picked ? { item: picked } : projectName
    ? findNamedRecord(projects, projectName, 'project',
      (project) => [project.title, project.project_code], { fuzzy: true })
    : projects.length === 1
      ? { item: projects[0] }
      : { error: 'Tell me which saved project to use for this submission.', candidates: projects.slice(0, 8) };

  if (selected.error) return selected;
  const project = await getProjectById(selected.item.id, userId);
  const links = await listLinks(project.id, userId);
  const urlFor = (type) => links.find((link) => link.link_type === type)?.url;
  const activeMembers = (project.members || [])
    .filter((member) =>
      member.membership_status === 'active' && member.student_id && member.student?.full_name,
    );
  let academicById = new Map();
  if (activeMembers.length) {
    const { data, error } = await supabaseAdmin.from('profiles')
      .select('id, branch, semester')
      .in('id', activeMembers.map((member) => member.student_id));
    if (error) {
      return { error: 'The project was found, but student branch and semester could not be verified. Try importing it again.' };
    }
    academicById = new Map((data || []).map((profile) => [profile.id, profile]));
  }

  const members = activeMembers.map((member) => {
    const academics = academicById.get(member.student_id);
    return {
      name: member.student.full_name,
      registration_no: String(member.student.registration_number ?? ''),
      roll_no: String(member.student.roll_number ?? ''),
      branch: String(academics?.branch ?? ''),
      semester: String(academics?.semester ?? ''),
    };
  });
  const objectives = Array.isArray(project.objectives)
    ? project.objectives.filter((item) => typeof item === 'string').join('\n')
    : project.objectives;

  return {
    fields: {
      team_name: `${project.title} Team`,
      project_title: project.title,
      project_summary: project.short_description,
      problem_statement: project.problem_statement,
      objectives,
      technologies: (project.technologies || [])
        .map((entry) => entry.technology?.name)
        .filter(Boolean)
        .join(', '),
      github_url: urlFor('github'),
      demo_url: urlFor('demo'),
      start_date: project.start_date,
    },
    members,
  };
}
