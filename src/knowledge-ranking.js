import { tokens } from './search/engine.js';

// Keep the original question for semantic retrieval. Normalize only the catalog
// query and passage matching, where the public source often uses English.
const aliases = [
  [/访客分析|訪客分析/gu, 'visitor analytics'],
  [/访客|访问者|訪客|\bvisitors?\b/giu, 'visitor'],
  [/统计分析|统计|統計/gu, 'analytics'],
  [/去重|消重|\bdedup(?:e|ed|ing|licat(?:e[ds]?|ing|ion))?\b/giu, 'deduplication'],
  [/幂等|冪等|\bidempotenc[ey]\b/giu, 'idempotent'],
  [/开源|開源/gu, 'open source'],
  [/贡献|貢獻|\bcontribut(?:ed?|es|ions?|ing)\b/giu, 'contribution'],
  [/作品集/gu, 'portfolio'],
  [/分布式/gu, 'distributed'],
  [/架构|架構/gu, 'architecture'],
  [/消息队列/gu, 'message queue'],
  [/工作经历|工作经验|工作經歷/gu, 'experience'],
  [/就职|任职|雇主|\b(?:employer|employed)\b/giu, 'employment'],
  [/学历|学位|教育背景|毕业|大学|學歷|學位|畢業|大學|\b(?:degrees?|universit(?:y|ies)|graduat(?:e|ed|ion)|college|studied|education)\b/giu, 'education'],
];
const filler = new Set(('yuqi guo s has have had can do doing about from with at by give who when why ' +
  'please which does work role use used using build built building tell ' +
  '什么 怎么 怎样 为何 哪些 做过 做了 他在 哪里 有关 通过 这个 那个 问题 作用').split(' '));

function normalize(value) {
  value = value.replace(/(?:在哪(?:里|儿|家公司)|在哪家)工作|\bwhere (?:does|did) (?:yuqi(?: guo)?|he) work\b/gi, 'employment')
    .replace(/\bwhere (?:did|does) (?:yuqi(?: guo)?|he) study\b/gi, 'education')
    .replace(/\bc\+\+/gi, 'cplusplus').replace(/\bc#/gi, 'csharp');
  for (const [pattern, replacement] of aliases) value = value.replace(pattern, ' ' + replacement + ' ');
  return value;
}

export function knowledgeQuery(query) {
  const words = tokens(normalize(query));
  const terms = [...new Set(words.filter(word => !filler.has(word) && (word.length > 1 || /^[cr0-9]$/.test(word))))];
  if (!terms.length && words.includes('yuqi')) terms.push('yuqi');
  return { terms, catalog: terms.join(' ').slice(0, 300) || query };
}

// Rank before deduplicating: the semantic passage can be better than the
// opening of the same document. A title alone cannot substantiate an answer.
export function rankEvidence({ terms }, candidates, limit) {
  const ranked = [];
  for (const item of candidates) {
    if (!item.text.trim()) continue;
    const words = new Set(tokens(normalize(item.text)));
    if (item.sourceType === 'EXPERIENCE') {
      words.add('experience');
      words.add('employment');
    }
    const hits = terms.filter(term => words.has(term));
    const education = terms.includes('education');
    if (education && !words.has('education')) continue;
    if (terms.includes('deduplication') && !words.has('deduplication')) continue;
    // Demand corroboration for multi-term questions, without requiring all
    // terms in a single passage (e.g. a question about several repositories).
    if (hits.length < Math.max(1, Math.ceil(terms.length / 2))) continue;
    const score = hits.length + Number(education && item.sourceType === 'PROFILE' && item.review === 'approved');
    ranked.push({ item, score });
  }
  const seen = new Set();
  return ranked.sort((a, b) => b.score - a.score).map(row => row.item).filter(item => {
    const key = item.sourceId ? `${item.sourceType}:${item.sourceId}` : `${item.sourceType}:${item.text}`;
    if (seen.has(key)) return false;
    seen.add(key);
    return true;
  }).slice(0, limit);
}
