const linkSubject = /\b(?:link|github|repo|url)\b|लिंक|गिटहब/iu;
const taskSubject = /\btask\b|टास्क/iu;
const projectSubject = /\bproject\b|प्रोजेक्ट/iu;

const add = /\b(?:add|save|attach|daal(?:o| do)?|dalo|dal do|jod do)\b|डाल|जोड़|ऐड/iu;
const create = /\b(?:create|add|make|bana(?:o| do| de| dijiye)?)\b|बना|क्रिएट|ऐड/iu;
const remove = /\b(?:delete|remove|hata(?:o| do)?)\b|डिलीट|हटा|रीमूव/iu;
const assign = /\bassign\b|असाइन/iu;

const guidance =
  /^\s*(?:how\b|kaise\b|कैसे|क्या मैं)|\b(?:do not|don't|dont|never)\b|मत\s*(?:बना|डाल|हटा|कर)|\bmat\s+(?:bana|karo|karna|assign)\b/iu;

const hasPossibleProjectName =
  /\b(?:open|khol|kholo)\b|खोल|\b(?:in|for|inside|on)\s+(?!(?:this|the current|my current)\s+project\b)[^.!?]*\bproject\b|\bproject\s+(?:named|called)\b/iu;

const autoTitle =
  /\b(?:choose|suggest|generate|decide|based on|khud|apne hisaab)\b|खुद|हिसाब|अपने से/iu;

export const AUTO_PROJECT_ASSIGNEE = '__active_project_member__';

export function requestsAutomaticProjectAssignee(question) {
  return (
    /\b(?:choose|pick|select)\s+(?:(?:an?|one|any)\s+)?(?:active\s+)?(?:project\s+|team\s+)?member\b/iu.test(question) ||
    /\bassign\b[^.!?\n]*\b(?:to anyone on (?:this|the) team|to any active (?:team |project )?member)\b/iu.test(question) ||
    /(?:खुद|अपने आप)\s*(?:से\s*)?(?:किसी\s*(?:एक\s*)?)?(?:टीम\s*के\s*)?(?:मेंबर|सदस्य)\s*(?:को\s*)?चुन/iu.test(question) ||
    /\bkhud\s+(?:se\s+)?(?:kisi\s+)?(?:team\s+)?member\s+(?:ko\s+)?(?:choose|select|chun)/iu.test(question)
  );
}

function readTaskFields(question) {
  const titleLine = question.match(
    /(?:^|\n)\s*(?:task\s+title|title)\s*:\s*([^\r\n]+)/iu,
  );

  const quotedTitle = question.match(
    /\b(?:task(?:\s+(?:called|named|titled))?|called|named|titled)\s*[“"]([^”"\r\n]+)[”"]/iu,
  );

  const namedTitle = question.match(
    /\btask\s+(?:called|named|titled)\s+(.+?)(?=\s+(?:and\s+)?assign\b|[\r\n.!?]|$)/iu,
  );

  const assigned =
    question.match(
      /\bassign(?:\s+(?:it|this task|the task|a task|one task|a new task|task))?\s+to\s+([^,;.!?\r\n]+?)(?=\s+(?:with|and|at|in|priority)\b|[,;.!?\r\n]|$)/iu,
    ) ||
    question.match(
      /(?:^|\n)\s*(?:assignee|assign to)\s*:\s*([^\r\n]+)/iu,
    ) ||
    question.match(
      /\bcreate\s+(?:one|a|a new|new)?\s*task\s+for\s+(?!(?:this|the current|my current)\s+project\b)([^,;.!?\r\n]+?)(?=\s+(?:with|and|at|in|priority)\b|[,;.!?\r\n]|$)/iu,
    );

  const hinglishAssignee = question
    .match(
      /(?:^|[\s,;])([\p{L}\p{M}.'-]+(?:\s+[\p{L}\p{M}.'-]+){0,6})\s+(?:ko|को)\s+(?:assign|असाइन)/iu,
    )?.[1]
    ?.split(/\s+(?:and|aur|then|और|फिर)\s+/iu).at(-1)
    ?.replace(
      /^(?:(?:create|make|add|a|one|new|task|kar|karo|do|bana|banao|de|नया|एक|टास्क|कर|दो|बना)\s+)+/iu,
      '',
    )
    .trim();

  const priority = question.match(
    /\b(low|medium|high|urgent)\s+priority\b|\bpriority\s*:\s*(low|medium|high|urgent)\b/iu,
  );

  return {
    task: (titleLine?.[1] || quotedTitle?.[1] || namedTitle?.[1])?.trim(),
    assignee: requestsAutomaticProjectAssignee(question)
      ? AUTO_PROJECT_ASSIGNEE
      : assigned?.[1].trim() || hinglishAssignee,
    priority: (priority?.[1] || priority?.[2])?.toLowerCase(),
  };
}

export function parseDirectProjectCommand(question, projectId) {
  if (guidance.test(question)) return null;

  if (
    remove.test(question) &&
    (linkSubject.test(question) || taskSubject.test(question) || /\bfile\b|फाइल/iu.test(question))
  ) {
    return {
      reply: 'Use the workspace controls to remove an individual file, task, or link.',
    };
  }

  if (remove.test(question) && projectSubject.test(question)) {
    const named = question.match(
      /^\s*(?:please\s+)?(?:delete|remove)\s+(?:the\s+)?(?:project\s+)?[“"]([^”"]+)[”"](?:\s+project)?\s*[.!]?$/iu,
    );
    const current =
      /\b(?:delete|remove)\s+(?:this|the current)\s+project\b|(?:इस|वाला|iss|is|ye|yeh)\s*(?:project|प्रोजेक्ट)|^\s*(?:delete|remove)\s+project\s*[.!]?$/iu
        .test(question);

    if (named || (current && projectId)) {
      return {
        action: {
          type: 'project_action',
          operation: 'request_project_delete',
          project: named?.[1].trim(),
        },
      };
    }

    return null;
  }

  if (!projectId || hasPossibleProjectName.test(question)) return null;

  if (linkSubject.test(question) && add.test(question)) {
    const urls = [...question.matchAll(/https?:\/\/[^\s<>"“”]+/giu)]
      .map(([url]) => url.replace(/[.,;!?]+$/, ''));

    if (urls.length !== 1) {
      return { reply: 'Send one complete URL to add, including https://.' };
    }

    const url = urls[0];
    const label = question
      .match(/(?:^|\n)\s*(?:label|link title)\s*:\s*([^\r\n]+)/iu)?.[1]
      .trim();

    return {
      action: {
        type: 'project_action',
        operation: 'add_link',
        url,
        label,
        link_type: /^https?:\/\/(?:www\.)?github\.com\//iu.test(url) ? 'github' : 'other',
      },
    };
  }

  if (taskSubject.test(question) && create.test(question)) {
    const fields = readTaskFields(question);

    if (assign.test(question) && !fields.assignee) {
      return {
        reply: 'Give me an active project member’s name, or say “Create a task and choose an active team member.”',
      };
    }

    const plain =
      /^\s*(?:please\s+)?(?:create|add|make)\s+(?:one|a|new|a new)?\s*task\s*[.!]?$/iu
        .test(question);

    const plainHindi =
      /^\s*(?:(?:ek|एक|naya|नया)\s+)?(?:task|टास्क)\s+(?:create\s+(?:kar do|karo)|bana do|बना दो|क्रिएट कर दो)\s*[.!]?$/iu
        .test(question);

    if (fields.task || fields.assignee || autoTitle.test(question) || plain || plainHindi) {
      return {
        action: {
          type: 'project_action',
          operation: 'create_task',
          ...fields,
          auto_title: !fields.task,
        },
      };
    }
  }

  return null;
}

export function isProjectWriteRequest(question) {
  if (guidance.test(question)) return false;

  return (
    (linkSubject.test(question) && (add.test(question) || remove.test(question))) ||
    (
      taskSubject.test(question) &&
      (
        create.test(question) ||
        remove.test(question) ||
        /\b(?:assign|move|edit|update|set|mark)\b|असाइन|बदल|डाल/iu.test(question)
      )
    ) ||
    (projectSubject.test(question) && remove.test(question))
  );
}