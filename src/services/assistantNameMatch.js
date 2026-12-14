function normalize(text) {
  return String(text ?? '').normalize('NFKC').toLowerCase()
    .replace(/[^\p{L}\p{M}\p{N}]+/gu, ' ').trim();
}

function similarity(left, right) {
  let row = Array.from({ length: right.length + 1 }, (_, index) => index);
  for (let i = 1; i <= left.length; i += 1) {
    const next = [i];
    for (let j = 1; j <= right.length; j += 1) {
      next[j] = Math.min(row[j] + 1, next[j - 1] + 1, row[j - 1] + Number(left[i - 1] !== right[j - 1]));
    }
    row = next;
  }
  return 1 - row[right.length] / Math.max(left.length, right.length);
}

function score(query, candidate, fuzzy) {
  if (!candidate) return 0;
  if (candidate === query) return 1;
  if (query.length >= 3 && ` ${candidate} `.includes(` ${query} `)) return 0.96;
  if (!fuzzy || query.length < 4) return 0;

  const words = candidate.split(' ');
  const tokens = query.split(' ');
  const coverage = tokens.reduce((total, token) => {
    const matching = Math.max(0, ...words.map((word) =>
      token === word ? 1 : token.length >= 4 && word.length >= 4 ? similarity(token, word) : 0,
    ));
    return total + (matching >= 0.72 ? matching : 0);
  }, 0) / tokens.length;
  return Math.max(similarity(query, candidate), coverage * 0.95);
}

export function findNamedRecord(items, query, label, names, { fuzzy = false } = {}) {
  const normalized = normalize(query);
  if (!normalized) return { error: `Please specify the ${label} name.` };

  const ranked = items.map((item) => ({
    item,
    score: Math.max(0, ...names(item).map((name) => score(normalized, normalize(name), fuzzy))),
  })).filter((entry) => entry.score >= 0.78).sort((a, b) => b.score - a.score);

  if (!ranked.length) {
    return { error: `I could not find a matching ${label} named “${query}”.` };
  }

  const best = ranked[0];
  const close = ranked.filter((entry) =>
    best.score === 1 ? entry.score === 1 : best.score - entry.score <= 0.08,
  );

  if (close.length === 1) return { item: best.item };

  const options = close.slice(0, 8).map(({ item }, index) =>
    `${index + 1}. ${names(item).filter(Boolean).join(' · ')}`,
  );
  return {
    error: `Which ${label} did you mean?\n${options.join('\n')}`,
    candidates: close.slice(0, 8).map(({ item }) => item),
  };
}
