import { z } from 'zod';
import {
  getProjectById,
  listMyProjects,
  updateProject,
} from './projectService.js';
import {
  createLink,
  createTask,
  listFiles,
  listLinks,
  listMyTasks,
  listTasks,
  updateTask,
} from './workspaceService.js';
import {
  createTaskSchema,
  updateProjectSchema,
} from '../validators/project.js';
import { findNamedRecord } from './assistantNameMatch.js';
import {
  AUTO_PROJECT_ASSIGNEE,
  requestsAutomaticProjectAssignee,
} from './assistantCommandParser.js';

const workspaceTab = z.enum([
  'overview',
  'tasks',
  'team',
  'tech',
  'files',
  'links',
  'activity',
]);
const linkType = z.enum(['github', 'demo', 'docs', 'design', 'video', 'other']);
const name = z.string().trim().min(1).max(200);
const status = z.enum(['todo', 'in_progress', 'blocked', 'completed']);
const priority = z.enum(['low', 'medium', 'high', 'urgent']);

export const projectActionSchema = z.object({
  type: z.literal('project_action'),
  operation: z.enum([
    'open_project',
    'list_members',
    'list_my_tasks',
    'create_task',
    'assign_task',
    'update_task_status',
    'edit_task',
    'open_tab',
    'list_files',
    'list_links',
    'add_link',
    'edit_project',
    'request_project_delete',
  ]),
  project: name.nullish(),
  task: name.nullish(),
  assignee: name.nullish(),
  description: z.string().trim().max(2000).nullish(),
  status: status.nullish(),
  priority: priority.nullish(),
  tab: workspaceTab.nullish(),
  url: z.string().trim().max(2000).nullish(),
  label: z.string().trim().max(150).nullish(),
  link_type: linkType.nullish(),
  new_title: z.string().trim().max(200).nullish(),
  project_description: z.string().trim().max(500).nullish(),
  auto_title: z.boolean().nullish(),
});

export const projectActionInstructions = [
  'For live workspace work, return an action object with type "project_action" and a supported operation.',
  'Supported operations: open_project, list_members, list_my_tasks, create_task, assign_task, update_task_status, edit_task, open_tab, list_files, list_links, add_link, edit_project, request_project_delete.',
  'For a project named by the user, set project to that title. For the current project, use project null.',
  'Use open_project to open a project card. Use navigate to open the general Projects page.',
  'Use list_members or list_my_tasks for live team membership or assigned-task questions.',
  'Use create_task for a new task and assign_task for an existing task.',
  'For a named assignee, extract only the name the user provided. Never invent a member.',
  'If the user explicitly asks you to choose an active team member, set assignee to "__active_project_member__".',
  'If the user asks you to generate a title based on the project, set auto_title true.',
  'For task status changes, use update_task_status with todo, in_progress, blocked, or completed.',
  'Use edit_task with task title and only the supplied new_title, description, or priority.',
  'Use open_tab with overview, tasks, team, tech, files, links, or activity.',
  'Use list_files or list_links to read existing workspace records.',
  'Use add_link with the literal URL provided by the user, plus optional label and link_type.',
  'Use edit_project with new_title or project_description for explicit edits.',
  'Use request_project_delete only when the user explicitly asks to delete a project. The UI asks for confirmation.',
  'For how-to questions, give guidance. Never claim a write succeeded before the server returns the result.',
].join(' ');

const statusLabel = {
  todo: 'To Do',
  in_progress: 'In Progress',
  blocked: 'Blocked',
  completed: 'Completed',
};

async function resolveProject(userId, projectName, currentProjectId) {
  if (projectName) {
    const projects = await listMyProjects(userId);
    const match = findNamedRecord(
      projects,
      projectName,
      'project',
      (project) => [project.title, project.project_code],
      { fuzzy: true },
    );

    if (match.error) return match;

    return { item: await getProjectById(match.item.id, userId) };
  }

  if (!currentProjectId) {
    return { error: 'Open a project first or tell me its title.' };
  }

  return { item: await getProjectById(currentProjectId, userId) };
}

function activeMembers(project) {
  const members = new Map();

  for (const member of project.members || []) {
    if (member.membership_status === 'active' && member.student_id) {
      members.set(member.student_id, member);
    }
  }

  return [...members.values()];
}

function memberName(member) {
  return member.student?.full_name || 'Unnamed member';
}

function resolveAssignee(project, requested, user) {
  const members = activeMembers(project);

  if (/^(me|myself|mujhe|mujhko|मुझे|मुझको)$/iu.test(requested.trim())) {
    const self = members.find(({ student_id }) => student_id === user.id);

    return self
      ? { item: self }
      : { error: 'You are not an active member of this project.' };
  }

  return findNamedRecord(
    members,
    requested,
    'team member',
    (member) => [memberName(member)],
  );
}

async function selectTaskAssignee(project, requested, user, question) {
  const autoRequested = requestsAutomaticProjectAssignee(question);

  if (!requested && !autoRequested) return null;

  if (requested && requested !== AUTO_PROJECT_ASSIGNEE) {
    return resolveAssignee(project, requested, user);
  }

  if (!autoRequested) {
    return { error: 'Specify an active team member or ask me to choose one.' };
  }

  const members = activeMembers(project);

  if (!members.length) {
    return { error: 'This project has no active team members.' };
  }

  const tasks = await listTasks(project.id, user.id);
  const pendingByMember = new Map();

  for (const task of tasks) {
    if (task.status !== 'completed' && task.assigned_to) {
      const count = pendingByMember.get(task.assigned_to) || 0;
      pendingByMember.set(task.assigned_to, count + 1);
    }
  }

  const ranked = [...members].sort((left, right) => {
    const difference =
      (pendingByMember.get(left.student_id) || 0) -
      (pendingByMember.get(right.student_id) || 0);

    return difference ||
      memberName(left).localeCompare(memberName(right)) ||
      left.student_id.localeCompare(right.student_id);
  });

  return { item: ranked[0] };
}

function projectResult(reply, project, open = false, refreshTasks = false, details = {}) {
  return {
    reply,
    action: {
      type: 'project_result',
      projectId: project.id,
      open,
      refreshTasks,
      ...details,
    },
  };
}

export async function runProjectAction(action, { user, currentProjectId, question }) {
  const { operation } = action;
  const writes = [
    'create_task',
    'assign_task',
    'update_task_status',
    'edit_task',
    'add_link',
    'edit_project',
    'request_project_delete',
  ].includes(operation);

  const guidance =
    /^\s*(?:how\b|kaise\b|कैसे)|\b(?:do not|don't|dont|never)\b|मत\s*(?:बना|डाल|हटा|कर)|(?:^|\s)mat\s/iu
      .test(question);

  const command =
    /\b(create|add|assign|move|change|update|mark|set|edit|rename|delete|remove|bana(?:o|na)?|karo|kar do|daal(?:o| do)?|dalo|dal do|jod do|hata(?:o| do)?)\b|बना|असाइन|डाल|कर दो|करो|बदल|मार्क|डिलीट|हटा|एडिट|जोड़/iu
      .test(question);

  if (writes && (guidance || !command)) {
    return {
      reply: 'Tell me the exact change you want. For example: “Move Review alerts to In Progress.”',
    };
  }

  if (operation === 'list_my_tasks') {
    const tasks = await listMyTasks(user.id);
    const pending = tasks.filter((task) => task.status !== 'completed');

    if (!pending.length) {
      return { reply: 'No pending tasks were found in My Tasks.' };
    }

    const lines = pending.slice(0, 12).map((task, index) => {
      const project = task.project?.title ? ` · ${task.project.title}` : '';
      return `${index + 1}. ${task.title} · ${statusLabel[task.status] || task.status}${project}`;
    });

    return {
      reply: `Showing ${lines.length} of ${pending.length} loaded pending tasks:\n${lines.join('\n')}`,
    };
  }

  const resolved = await resolveProject(user.id, action.project, currentProjectId);
  if (resolved.error) return { reply: resolved.error };

  const project = resolved.item;

  if (operation === 'open_project') {
    return projectResult(`Opening “${project.title}”.`, project, true, false, {
      tab: action.tab || 'overview',
    });
  }

  if (operation === 'open_tab') {
    if (!action.tab) return { reply: 'Which workspace tab should I open?' };

    return projectResult(`Opening ${action.tab} in “${project.title}”.`, project, true, false, {
      tab: action.tab,
    });
  }

  if (operation === 'list_files') {
    const files = await listFiles(project.id, user.id);
    const rows = files.slice(0, 12).map(
      (file, index) => `${index + 1}. ${file.original_name || file.name || 'Unnamed file'}`,
    );

    return projectResult(
      rows.join('\n') || 'This project has no saved files.',
      project, true, false, { tab: 'files' },
    );
  }

  if (operation === 'list_links') {
    const links = await listLinks(project.id, user.id);
    const rows = links.slice(0, 12).map(
      (link, index) => `${index + 1}. ${link.label}: ${link.url}`,
    );

    return projectResult(
      rows.join('\n') || 'This project has no saved links.',
      project, true, false, { tab: 'links' },
    );
  }

  if (operation === 'add_link') {
    let url;

    try {
      url = new URL(action.url);
    } catch {
      return { reply: 'Send the complete link URL, including https://.' };
    }

    if (
      !['http:', 'https:'].includes(url.protocol) ||
      url.username ||
      url.password ||
      !question.includes(action.url)
    ) {
      return { reply: 'Send the exact HTTP or HTTPS URL you want to add.' };
    }

    const existing = await listLinks(project.id, user.id);

    if (existing.some((link) => link.url === url.href)) {
      return projectResult('That link is already saved.', project, true, false, {
        tab: 'links',
      });
    }

    const link = await createLink(project.id, user.id, {
      url: url.href,
      label: action.label || url.hostname,
      link_type: action.link_type || 'other',
    });

    if (!link?.id) throw new Error('The link service did not return a saved link ID.');

    return projectResult(`Added “${link.label}” to Links.`, project, true, false, {
      tab: 'links',
      refreshLinks: true,
    });
  }

  if (operation === 'edit_project') {
    const changes = updateProjectSchema.safeParse({
      title: action.new_title ?? undefined,
      short_description: action.project_description ?? undefined,
    });

    if (!changes.success) {
      return { reply: changes.error.issues.map(({ message }) => message).join('\n') };
    }

    const patch = Object.fromEntries(
      Object.entries(changes.data).filter(([, value]) => value !== undefined),
    );

    if (!Object.keys(patch).length) {
      return { reply: 'Tell me the new project title or short description.' };
    }

    const saved = await updateProject(project.id, user.id, patch);

    return projectResult(`Saved the changes to “${saved.title}”.`, project, true, false, {
      tab: 'overview',
      refreshProject: true,
    });
  }

  if (operation === 'request_project_delete') {
    if (
      !/\bproject\b|प्रोजेक्ट/iu.test(question) ||
      /\b(?:link|task|file)\b|लिंक|टास्क|फाइल/iu.test(question)
    ) {
      return { reply: 'Specify the project by name or say “Delete this project.”' };
    }

    if (project.created_by !== user.id) {
      return { reply: 'Only the project creator can delete this project.' };
    }

    return {
      reply: `Confirm deletion of “${project.title}” below.`,
      action: {
        type: 'project_delete_confirmation',
        projectId: project.id,
        title: project.title,
      },
    };
  }

  if (operation === 'list_members') {
    const members = activeMembers(project);
    const lines = members.map((member, index) => `${index + 1}. ${memberName(member)}`);

    return projectResult(
      `“${project.title}” has ${members.length} active team member(s).${lines.length ? `\n${lines.join('\n')}` : ''}`,
      project, true, false, { tab: 'team' },
    );
  }

  if (operation === 'create_task') {
    const stageTasks = {
      idea: 'Define scope',
      planning: 'Write the implementation plan',
      design: 'Review design',
      development: 'Implement the next milestone',
      testing: 'Test core workflows',
      completed: 'Document outcomes',
      maintenance: 'Review maintenance priorities',
    };

    const generatedTitle =
      `${stageTasks[project.stage] || 'Review next steps'}: ${project.title}`.slice(0, 200);

    const wantsGeneratedTitle = action.auto_title ||
      /\b(?:choose|generate|decide|based on|khud)\b|खुद|हिसाब/i.test(question);

    const title = action.task || (wantsGeneratedTitle ? generatedTitle : null);

    if (!title || title.length < 2) {
      return { reply: 'What title should the new task have?' };
    }

    const assignee = await selectTaskAssignee(project, action.assignee, user, question);
    if (assignee?.error) return { reply: assignee.error };

    const payload = createTaskSchema.parse({
      title,
      description: action.description ?? undefined,
      priority: action.priority || (/urgent|critical|अर्जेंट|तुरंत/i.test(question) ? 'high' : 'medium'),
      assigned_to: assignee?.item.student_id,
    });

    const task = await createTask(project.id, user.id, payload);

    if (!task?.id) throw new Error('The task service did not return a saved task ID.');

    const assignment = assignee ? ` Assigned to ${memberName(assignee.item)}.` : '';

    return projectResult(
      `Created “${task.title}” in “${project.title}”.${assignment}`,
      project, true, true, { tab: 'tasks' },
    );
  }

  if (!action.task) {
    return { reply: 'Which task should I update? Tell me its title.' };
  }

  const tasks = await listTasks(project.id, user.id);
  const match = findNamedRecord(tasks, action.task, 'task', (task) => [task.title]);

  if (match.error) return { reply: match.error };

  if (operation === 'edit_task') {
    if (!action.new_title && !action.description && !action.priority) {
      return { reply: 'Tell me the task title, description or priority you want to change.' };
    }

    const patch = {
      ...(action.new_title ? { title: action.new_title } : {}),
      ...(action.description ? { description: action.description } : {}),
      ...(action.priority ? { priority: action.priority } : {}),
    };

    const task = await updateTask(project.id, match.item.id, user.id, patch);

    return projectResult(`Updated “${task.title}”.`, project, true, true, {
      tab: 'tasks',
    });
  }

  if (operation === 'assign_task') {
    const assignee = await selectTaskAssignee(project, action.assignee, user, question);

    if (!assignee) return { reply: 'Which active project member should get this task?' };
    if (assignee.error) return { reply: assignee.error };

    const task = await updateTask(project.id, match.item.id, user.id, {
      assigned_to: assignee.item.student_id,
    });

    if (!task?.id) throw new Error('The task service did not return an updated task ID.');

    return projectResult(
      `Assigned “${task.title}” to ${memberName(assignee.item)}.`,
      project, true, true, { tab: 'tasks' },
    );
  }

  if (!action.status) {
    return { reply: 'Which status should I use: To Do, In Progress, Blocked, or Completed?' };
  }

  if (match.item.status === action.status) {
    return projectResult(
      `“${match.item.title}” is already ${statusLabel[action.status]}.`,
      project,
      Boolean(action.project),
    );
  }

  const task = await updateTask(project.id, match.item.id, user.id, {
    status: action.status,
  });

  return projectResult(
    `Moved “${task.title}” to ${statusLabel[action.status]}.`,
    project, true, true, { tab: 'tasks' },
  );
}