"use strict";

const DEFAULT_SETTINGS = Object.freeze({
  yearsBack: 5,
  maxPapersPerAuthor: 50,
  maxAuthorCandidates: 5,
  confidenceToCheck: 0.86,
  semanticScholarApiKey: "",
  requestTimeoutMs: 15000,
  authorConcurrency: 3,
  autoCheck: true,
  sources: {
    semanticScholar: false,
    dblp: true,
    dblpAuthorSearch: false,
    openAlex: false,
    googleScholarLinks: true
  }
});

const memoryCache = new Map();
const CURRENT_YEAR = new Date().getFullYear();
const PROFILE_CANDIDATE_LIMIT = 8;
const AUTHOR_SEARCH_LIMIT = 30;
const DBLP_DISAMBIGUATION_LIMIT = 4;
const SOURCE_QUERY_CONCURRENCY = 2;
const PROFILE_FETCH_CONCURRENCY = 3;
const AUTHOR_SEARCH_TIMEOUT_MS = 7000;
const PAPER_SEARCH_TIMEOUT_MS = 5000;
const DBLP_REQUEST_INTERVAL_MS = 750;
const OPENALEX_REQUEST_INTERVAL_MS = 250;
const MAX_AUTHOR_PAIR_QUERIES = 45;
const PAPER_SEARCH_LIMIT = 8;
const STRICT_PROFILE_LIMIT_PER_AUTHOR = 2;

chrome.runtime.onMessage.addListener((message, sender, sendResponse) => {
  if (message && message.type === "hch:getSettings") {
    getSettings().then(sendResponse);
    return true;
  }
  if (message && message.type === "hch:saveSettings") {
    saveSettings(message.settings || {}).then(sendResponse);
    return true;
  }
  if (message && message.type === "hch:analyzeExternalConflicts") {
    analyzeExternalConflicts(message.payload || {}, sender)
      .then((result) => sendResponse({ok: true, result}))
      .catch((error) => sendResponse({ok: false, error: error && error.message ? error.message : String(error)}));
    return true;
  }
  return false;
});

async function getSettings() {
  const [synced, local] = await Promise.all([
    chrome.storage.sync.get("hchSettings"),
    chrome.storage.local.get("hchSemanticScholarApiKey")
  ]);
  const syncedSettings = synced.hchSettings || {};
  const settings = mergeSettings({
    ...syncedSettings,
    semanticScholarApiKey: local.hchSemanticScholarApiKey || ""
  });
  if (!syncedSettings.semanticScholarOptIn) {
    settings.sources.semanticScholar = false;
  }
  if (!syncedSettings.openAlexOptIn) {
    settings.sources.openAlex = false;
  }
  return settings;
}

async function saveSettings(partial) {
  const settings = mergeSettings(partial);
  const {semanticScholarApiKey, ...syncSettings} = {
    ...settings,
    semanticScholarOptIn: settings.sources.semanticScholar,
    openAlexOptIn: settings.sources.openAlex
  };
  await Promise.all([
    chrome.storage.sync.set({hchSettings: syncSettings}),
    chrome.storage.local.set({hchSemanticScholarApiKey: semanticScholarApiKey})
  ]);
  return settings;
}

function mergeSettings(partial) {
  const settings = {
    ...DEFAULT_SETTINGS,
    ...partial,
    sources: {
      ...DEFAULT_SETTINGS.sources,
      ...(partial.sources || {})
    }
  };
  settings.yearsBack = clampInt(settings.yearsBack, 1, 20, DEFAULT_SETTINGS.yearsBack);
  settings.maxPapersPerAuthor = clampInt(settings.maxPapersPerAuthor, 5, 200, DEFAULT_SETTINGS.maxPapersPerAuthor);
  settings.maxAuthorCandidates = clampInt(settings.maxAuthorCandidates, 1, 10, DEFAULT_SETTINGS.maxAuthorCandidates);
  settings.confidenceToCheck = clampNumber(settings.confidenceToCheck, 0.5, 0.99, DEFAULT_SETTINGS.confidenceToCheck);
  settings.semanticScholarApiKey = cleanText(settings.semanticScholarApiKey || "");
  settings.requestTimeoutMs = clampInt(settings.requestTimeoutMs, 5000, 60000, DEFAULT_SETTINGS.requestTimeoutMs);
  settings.authorConcurrency = clampInt(settings.authorConcurrency, 1, 6, DEFAULT_SETTINGS.authorConcurrency);
  settings.autoCheck = !!settings.autoCheck;
  return settings;
}

function clampInt(value, min, max, fallback) {
  const n = Number.parseInt(value, 10);
  return Number.isFinite(n) ? Math.min(max, Math.max(min, n)) : fallback;
}

function clampNumber(value, min, max, fallback) {
  const n = Number(value);
  return Number.isFinite(n) ? Math.min(max, Math.max(min, n)) : fallback;
}

async function analyzeExternalConflicts(payload, sender) {
  const settings = mergeSettings(payload.settings || await getSettings());
  const authors = uniquePeople(payload.authors || []).slice(0, 20);
  const pcMembers = uniquePeople(payload.pcMembers || []);
  const minYear = CURRENT_YEAR - settings.yearsBack + 1;
  const progress = (message, detail = "") => sendProgress(sender, payload.scanId, message, detail);

  if (authors.length === 0) {
    return {matches: [], authorProfiles: [], warnings: ["No paper authors were found on this HotCRP page."]};
  }
  if (pcMembers.length === 0) {
    return {matches: [], authorProfiles: [], warnings: ["No editable PC conflict controls were found on this HotCRP page."]};
  }

  progress("读取页面完成", `${authors.length} 个作者，${pcMembers.length} 个 PC/reviewer。`);
  const institutionCount = countHotcrpInstitutionMatches(pcMembers, authors);
  progress("HotCRP 机构匹配完成", institutionCount > 0 ? `找到 ${institutionCount} 个同机构候选。` : "没有发现页面机构直接同名。");
  progress("开始外部查库", enabledSourceLabels(settings).join("、") || "没有启用外部论文源。");

  const warnings = [];
  progress("生成作者组合", "用当前投稿作者两两组合查询共同论文，避免同名作者画像污染。");
  const authorProfiles = await lookupPapersAcrossSources(authors, settings, minYear, warnings, progress);

  progress("汇总证据", "正在匹配共同作者和 PC/reviewer 名单。");
  const matches = rankConflicts(pcMembers, authors, authorProfiles, settings, minYear, warnings);
  const stats = summarizeMatches(matches, authors, pcMembers);
  progress("扫描完成", `同机构 ${stats.institutionMatches} 个，共同论文 ${stats.coauthorMatches} 个，待确认 ${stats.autoCheck} 个。`);
  return {
    matches,
    authorProfiles: summarizeProfiles(authorProfiles),
    stats,
    warnings: compressWarnings(warnings)
  };
}

function sendProgress(sender, scanId, message, detail = "") {
  if (!scanId || !sender?.tab?.id || !chrome.tabs?.sendMessage) {
    return;
  }
  try {
    chrome.tabs.sendMessage(sender.tab.id, {
      type: "hch:analysisProgress",
      scanId,
      message,
      detail,
      at: new Date().toLocaleTimeString()
    }, () => {
      void chrome.runtime.lastError;
    });
  } catch (_error) {
    // Progress is best effort; the final response still carries the result.
  }
}

function uniquePeople(people) {
  const seen = new Set();
  const out = [];
  for (const person of people) {
    const name = cleanPersonName(person && person.name);
    if (!name) {
      continue;
    }
    const key = person.uid ? `uid:${person.uid}` : normalizeName(name);
    if (seen.has(key)) {
      continue;
    }
    seen.add(key);
    out.push({
      ...person,
      name,
      affiliation: cleanText(person.affiliation || ""),
      email: cleanText(person.email || "")
    });
  }
  return out;
}

async function lookupAuthorAcrossSources(author, settings, minYear, warnings, progress) {
  const tasks = [];
  if (settings.sources.semanticScholar) {
    tasks.push(lookupSourceProfile("semanticScholar", author, settings, minYear, warnings, progress, () =>
      cachedProfile("semanticScholar", author, settings, minYear, () => lookupSemanticScholar(author, settings, minYear, warnings))));
  }
  if (settings.sources.dblp) {
    tasks.push(lookupSourceProfile("dblp", author, settings, minYear, warnings, progress, () =>
      cachedProfile("dblp", author, settings, minYear, () => lookupDblp(author, settings, minYear, warnings))));
  }
  if (settings.sources.openAlex) {
    tasks.push(lookupSourceProfile("openAlex", author, settings, minYear, warnings, progress, () =>
      cachedProfile("openAlex", author, settings, minYear, () => lookupOpenAlex(author, settings, minYear, warnings))));
  }
  const settled = await Promise.allSettled(tasks);
  const profiles = [];
  for (const item of settled) {
    if (item.status === "fulfilled") {
      profiles.push(...asArray(item.value).filter(Boolean));
    }
  }
  if (settings.sources.googleScholarLinks) {
    profiles.push({
      source: "googleScholar",
      authorInput: author,
      externalAuthorName: author.name,
      externalUrl: googleScholarSearchUrl(author.name),
      affiliations: [],
      papers: [],
      scholarOnly: true
    });
  }
  return profiles;
}

async function lookupPapersAcrossSources(authors, settings, minYear, warnings, progress) {
  const pairs = authorPairs(authors).slice(0, MAX_AUTHOR_PAIR_QUERIES);
  progress("作者组合", `${pairs.length} 组；每组最多取 ${PAPER_SEARCH_LIMIT} 条论文搜索结果。`);
  const profilesByKey = new Map();
  const addPaper = (source, pair, paper) => {
    for (const author of pair) {
      const key = `${source}|${normalizeName(author.name)}`;
      let profile = profilesByKey.get(key);
      if (!profile) {
        profile = {
          source,
          authorInput: author,
          externalAuthorName: author.name,
          externalUrl: "",
          affiliations: [],
          papers: [],
          paperLevel: true,
          validation: {
            accept: true,
            score: 0.95,
            reason: "paper-level author-pair evidence",
            affiliationScore: 0,
            domain: {relevant: 1, offDomain: 0, unknown: 0}
          }
        };
        profilesByKey.set(key, profile);
      }
      if (!profile.papers.some((existing) => paperFingerprint(existing) === paperFingerprint(paper))) {
        profile.papers.push(paper);
      }
    }
  };

  const tasks = [];
  if (settings.sources.dblp) {
    tasks.push(...pairs.map((pair, index) => async () => {
      progress(`DBLP 论文组合 ${index + 1}/${pairs.length}`, pair.map((author) => author.name).join(" + "));
      const papers = await lookupDblpPapersForPair(pair, settings, minYear, warnings);
      for (const paper of papers) {
        addPaper("dblp", pair, paper);
      }
      progress(`DBLP 组合完成 ${index + 1}/${pairs.length}`, `${papers.length} 篇可信共同论文。`);
    }));
  }

  if (settings.sources.openAlex) {
    tasks.push(...pairs.map((pair, index) => async () => {
      progress(`OpenAlex 论文组合 ${index + 1}/${pairs.length}`, pair.map((author) => author.name).join(" + "));
      const papers = await lookupOpenAlexPapersForPair(pair, settings, minYear, warnings);
      for (const paper of papers) {
        addPaper("openAlex", pair, paper);
      }
      progress(`OpenAlex 组合完成 ${index + 1}/${pairs.length}`, `${papers.length} 篇可信共同论文。`);
    }));
  }

  await runTaskFactoriesWithConcurrency(tasks, settings.authorConcurrency);

  if (settings.sources.dblp) {
    const pairProfiles = [...profilesByKey.values()].filter((profile) => profile.source === "dblp" && profile.paperLevel);
    progress("DBLP 严格作者画像", "优先使用共同论文带出的 DBLP pid；普通姓名搜索仍要求机构严格匹配。");
    const strictProfiles = await lookupStrictDblpProfiles(authors, pairProfiles, settings, minYear, warnings, progress);
    for (const profile of strictProfiles) {
      profilesByKey.set(`dblp-profile|${normalizeName(profile.authorInput.name)}|${profile.externalUrl}`, profile);
    }
  }

  if (settings.sources.googleScholarLinks) {
    for (const author of authors) {
      profilesByKey.set(`googleScholar|${normalizeName(author.name)}`, {
        source: "googleScholar",
        authorInput: author,
        externalAuthorName: author.name,
        externalUrl: googleScholarSearchUrl(author.name),
        affiliations: [],
        papers: [],
        scholarOnly: true
      });
    }
  }

  return [...profilesByKey.values()];
}

async function lookupDblpPapersForPair(pair, settings, minYear, warnings) {
  const query = pair.map((author) => author.name).join(" ");
  const urls = [dblpFallbackPublicationSearchUrl(), dblpPublicationSearchUrl()];
  let search = null;
  let lastError = null;
  for (const url of urls) {
    url.searchParams.set("q", query);
    url.searchParams.set("format", "json");
    url.searchParams.set("h", String(PAPER_SEARCH_LIMIT));
    try {
      search = await fetchJson(url, "DBLP publication search", searchSettings(settings, PAPER_SEARCH_TIMEOUT_MS, 1));
      break;
    } catch (error) {
      lastError = error;
    }
  }
  if (!search) {
    warnings.push(`DBLP: paper search skipped for "${query}": ${lastError && lastError.message ? lastError.message : String(lastError)}`);
    return [];
  }
  const papers = [];
  for (const hit of asArray(search?.result?.hits?.hit)) {
    const info = hit.info || {};
    const paper = normalizeDblpSearchPaper(info);
    if (paper && paper.year >= minYear && paperContainsAllAuthors(paper, pair)) {
      papers.push(paper);
    }
  }
  return dedupePapers(papers);
}

async function lookupOpenAlexPapersForPair(pair, settings, minYear, warnings) {
  const query = pair.map((author) => author.name).join(" ");
  const url = new URL("https://api.openalex.org/works");
  url.searchParams.set("search", query);
  url.searchParams.set("filter", `from_publication_date:${minYear}-01-01`);
  url.searchParams.set("per-page", String(PAPER_SEARCH_LIMIT));
  url.searchParams.set("sort", "publication_year:desc");
  url.searchParams.set("select", "id,title,publication_year,authorships,primary_location");
  let search = null;
  try {
    search = await fetchJson(url, "OpenAlex works search", searchSettings(settings, PAPER_SEARCH_TIMEOUT_MS, 1));
  } catch (error) {
    warnings.push(`OpenAlex: paper search skipped for "${query}": ${error && error.message ? error.message : String(error)}`);
    return [];
  }
  const papers = [];
  for (const work of search.results || []) {
    const paper = {
      source: "openAlex",
      title: cleanText(work.title || "Untitled work"),
      year: Number(work.publication_year || 0),
      venue: cleanText(work.primary_location?.source?.display_name || ""),
      url: work.id || "",
      coauthors: (work.authorships || [])
        .map((authorship) => cleanPersonName(authorship?.author?.display_name))
        .filter(Boolean)
    };
    if (paper.year >= minYear && paperContainsAllAuthors(paper, pair)) {
      papers.push(paper);
    }
  }
  return dedupePapers(papers);
}

async function lookupStrictDblpProfiles(authors, pairProfiles, settings, minYear, warnings, progress) {
  const byAuthor = new Map(authors.map((author) => [normalizeName(author.name), {author, candidates: new Map()}]));
  const addCandidate = (author, candidate, evidence = "") => {
    const item = byAuthor.get(normalizeName(author.name));
    if (!item) {
      return;
    }
    const url = candidate.url ? dblpCanonicalUrl(candidate.url) : dblpProfileUrlFromPid(candidate.pid);
    const key = url || candidate.pid || candidate.name;
    if (!key || item.candidates.has(key)) {
      return;
    }
    item.candidates.set(key, {
      ...candidate,
      url,
      evidence
    });
  };

  for (const profile of pairProfiles || []) {
    for (const paper of profile.papers || []) {
      for (const author of authors) {
        const record = findDblpAuthorRecordForPaperAuthor(paper, author);
        if (record && record.pid) {
          addCandidate(author, {
            name: record.name,
            pid: record.pid,
            url: dblpProfileUrlFromPid(record.pid),
            affiliations: [],
            identityEvidence: "verifiedPairPaper",
            identityDetail: paper.title || ""
          }, paper.title || "");
        }
      }
    }
  }

  const missingPidAuthors = settings.sources.dblpAuthorSearch
    ? authors.filter((author) => {
      const item = byAuthor.get(normalizeName(author.name));
      return item && item.candidates.size === 0 && author.affiliation;
    })
    : [];
  if (!settings.sources.dblpAuthorSearch) {
    progress("DBLP 单作者深查", "默认关闭；只使用共同论文带出的 DBLP pid，避免慢查询和同名污染。");
  }
  const searchResults = await mapWithConcurrency(missingPidAuthors, 1, async (author) => {
    progress("DBLP 严格作者搜索", `${author.name} - 仅接受姓名匹配且机构匹配的结果。`);
    try {
      const search = await fetchDblpAuthorSearch(author.name, searchSettings(settings, AUTHOR_SEARCH_TIMEOUT_MS, 1));
      return {author, hits: parseDblpAuthorSearchHits(search)};
    } catch (error) {
      warnings.push(`DBLP: strict author search skipped for "${author.name}": ${error && error.message ? error.message : String(error)}`);
      return {author, hits: []};
    }
  });
  for (const {author, hits} of searchResults) {
    const candidates = pickAuthorCandidates(author, hits, STRICT_PROFILE_LIMIT_PER_AUTHOR)
      .filter((candidate) => acceptableSearchCandidateNameMatch(author.name, candidate.name));
    for (const candidate of candidates) {
      addCandidate(author, {
        ...candidate,
        identityEvidence: "institutionSearch",
        identityDetail: "strict author search"
      }, "strict author search");
    }
  }

  const profileTasks = [];
  for (const item of byAuthor.values()) {
    for (const candidate of item.candidates.values()) {
      profileTasks.push(async () => {
        const label = candidate.evidence ? `，来源：${candidate.evidence}` : "";
        progress("DBLP 作者页核验", `${item.author.name}${label}`);
        return fetchStrictDblpProfile(item.author, candidate, settings, minYear, warnings);
      });
    }
  }
  const profiles = (await runTaskFactoriesWithConcurrency(profileTasks, Math.min(2, settings.authorConcurrency))).filter(Boolean);
  progress("DBLP 严格作者画像完成", `${profiles.length} 个作者画像通过身份核验。`);
  return profiles;
}

async function fetchStrictDblpProfile(author, candidate, settings, minYear, warnings) {
  try {
    const url = candidate.url ? dblpCanonicalUrl(candidate.url) : dblpProfileUrlFromPid(candidate.pid);
    if (!url) {
      return null;
    }
    const xml = await fetchText(dblpXmlUrl(url), "DBLP person XML", searchSettings(settings, 9000, 1));
    const parsed = parseDblpPersonXml(xml, Math.max(settings.maxPapersPerAuthor, 80), minYear);
    const profile = {
      source: "dblp",
      authorInput: author,
      externalAuthorName: parsed.name || candidate.name || author.name,
      externalUrl: url,
      affiliations: uniqueStrings([...(candidate.affiliations || []), ...(parsed.affiliations || [])]),
      papers: parsed.papers.slice(0, settings.maxPapersPerAuthor),
      scholarUrls: parsed.scholarUrls,
      strictIdentity: true,
      identityEvidence: candidate.identityEvidence || "institutionSearch",
      identityDetail: candidate.identityDetail || candidate.evidence || ""
    };
    const validation = profile.identityEvidence === "verifiedPairPaper"
      ? pairDerivedProfileValidationScore(profile)
      : strictProfileValidationScore(profile);
    if (!validation.accept) {
      warnings.push(`DBLP: skipped strict profile ${profile.externalAuthorName} for ${author.name} (${validation.reason})`);
      return null;
    }
    return {...profile, validation};
  } catch (error) {
    warnings.push(`DBLP: strict profile failed for ${author.name}: ${error && error.message ? error.message : String(error)}`);
    return null;
  }
}

function findDblpAuthorRecordForPaperAuthor(paper, author) {
  for (const record of paper.coauthorRecords || []) {
    if (record.pid && acceptablePaperAuthorNameMatch(author.name, record.name)) {
      return record;
    }
  }
  return null;
}

function normalizeDblpSearchPaper(info) {
  const title = cleanText(info.title || "");
  if (!title) {
    return null;
  }
  const coauthorRecords = parseDblpSearchAuthorRecords(info.authors);
  return {
    source: "dblp",
    title,
    year: Number(info.year || 0),
    venue: cleanText(info.venue || ""),
    url: dblpCanonicalUrl(info.url || info.ee || ""),
    coauthors: coauthorRecords.map((author) => author.name).filter(Boolean),
    coauthorRecords
  };
}

function parseDblpSearchAuthors(authors) {
  return parseDblpSearchAuthorRecords(authors).map((author) => author.name).filter(Boolean);
}

function parseDblpSearchAuthorRecords(authors) {
  const values = asArray(authors?.author || authors);
  return values.map((author) => {
    if (typeof author === "string") {
      return {name: cleanPersonName(author), pid: ""};
    }
    return {
      name: cleanPersonName(author?.text || author?._ || author?.["@name"] || ""),
      pid: cleanText(author?.["@pid"] || author?.pid || "")
    };
  }).filter((author) => author.name);
}

function paperContainsAllAuthors(paper, authors) {
  return (authors || []).every((author) =>
    (paper.coauthors || []).some((name) => acceptablePaperAuthorNameMatch(author.name, name)));
}

function dedupePapers(papers) {
  const out = [];
  const seen = new Set();
  for (const paper of papers || []) {
    const key = paperFingerprint(paper);
    if (!seen.has(key)) {
      seen.add(key);
      out.push(paper);
    }
  }
  return out;
}

function authorPairs(authors) {
  const pairs = [];
  for (let i = 0; i < authors.length; ++i) {
    for (let j = i + 1; j < authors.length; ++j) {
      pairs.push([authors[i], authors[j]]);
    }
  }
  pairs.sort((a, b) => authorPairPriority(a) - authorPairPriority(b)
    || a[0].name.localeCompare(b[0].name)
    || a[1].name.localeCompare(b[1].name));
  return pairs;
}

function authorPairPriority(pair) {
  const [a, b] = pair;
  if (a.affiliation && b.affiliation && sameInstitution(a.affiliation, b.affiliation)) {
    return 0;
  }
  return 1;
}

async function runTaskFactoriesWithConcurrency(taskFactories, concurrency) {
  return mapWithConcurrency(taskFactories, concurrency, (factory) => factory());
}

function paperFingerprint(paper) {
  return [paper.source || "", normalizePaperTitle(paper.title), paper.year || "", paper.url || ""].join("|");
}

function normalizePaperTitle(title) {
  return cleanText(title).toLowerCase().replace(/[^a-z0-9]+/g, " ").trim();
}

function enabledSourceLabels(settings) {
  const labels = [];
  if (settings.sources.dblp) {
    labels.push("DBLP");
  }
  if (settings.sources.openAlex) {
    labels.push("OpenAlex");
  }
  if (settings.sources.semanticScholar) {
    labels.push("Semantic Scholar");
  }
  return labels;
}

function sourceDisplayName(source) {
  return {
    semanticScholar: "Semantic Scholar",
    dblp: "DBLP",
    openAlex: "OpenAlex"
  }[source] || source;
}

function countHotcrpInstitutionMatches(pcMembers, authors) {
  const uids = new Set();
  for (const author of authors) {
    if (!author.affiliation) {
      continue;
    }
    for (const pc of pcMembers) {
      if (pc.affiliation && sameInstitution(author.affiliation, pc.affiliation)) {
        uids.add(String(pc.uid || normalizeName(pc.name)));
      }
    }
  }
  return uids.size;
}

async function lookupSourceProfile(source, author, settings, minYear, warnings, progress, loader) {
  const label = sourceDisplayName(source);
  progress(`${label}: 查询 ${author.name}`, `近 ${CURRENT_YEAR - minYear + 1} 年，最多 ${settings.maxPapersPerAuthor} 篇。`);
  try {
    const profiles = asArray(await loader()).filter(Boolean);
    if (profiles.length) {
      const paperCount = profiles.reduce((sum, profile) => sum + (profile.papers || []).length, 0);
      progress(`${label}: 完成 ${author.name}`, `${profiles.length} 个候选画像，${paperCount} 篇论文。`);
    } else {
      progress(`${label}: 未匹配 ${author.name}`, "没有找到可信作者画像。");
    }
    return profiles;
  } catch (error) {
    const message = error && error.message ? error.message : String(error);
    warnings.push(`${label}: ${message}`);
    progress(`${label}: 失败 ${author.name}`, message);
    return null;
  }
}

async function cachedProfile(source, author, settings, minYear, loader) {
  const key = [
    source,
    normalizeName(author.name),
    normalizeInstitution(author.affiliation || ""),
    settings.maxPapersPerAuthor,
    source === "semanticScholar" && settings.semanticScholarApiKey ? "keyed" : "anonymous",
    minYear
  ].join("|");
  if (memoryCache.has(key)) {
    return memoryCache.get(key);
  }
  const value = await loader();
  memoryCache.set(key, value);
  return value;
}

async function lookupSemanticScholar(author, settings, minYear, warnings) {
  const searchUrl = new URL("https://api.semanticscholar.org/graph/v1/author/search");
  searchUrl.searchParams.set("query", author.name);
  searchUrl.searchParams.set("limit", String(settings.maxAuthorCandidates));
  searchUrl.searchParams.set("fields", "name,aliases,affiliations,paperCount,url");
  const search = await fetchSemanticScholarJson(searchUrl, settings, "Semantic Scholar author search");
  const candidate = pickAuthorCandidate(author, (search.data || []).map((c) => ({
    id: c.authorId,
    name: c.name,
    aliases: c.aliases || [],
    affiliations: c.affiliations || [],
    paperCount: c.paperCount || 0,
    url: c.url || (c.authorId ? `https://www.semanticscholar.org/author/${encodeURIComponent(c.authorId)}` : "")
  })));
  if (!candidate) {
    warnings.push(`Semantic Scholar: no author match for ${author.name}`);
    return null;
  }

  const papersUrl = new URL(`https://api.semanticscholar.org/graph/v1/author/${encodeURIComponent(candidate.id)}/papers`);
  papersUrl.searchParams.set("limit", String(settings.maxPapersPerAuthor));
  papersUrl.searchParams.set("fields", "title,year,url,venue,authors.authorId,authors.name");
  const papersJson = await fetchSemanticScholarJson(papersUrl, settings, "Semantic Scholar author papers");
  const papers = (papersJson.data || [])
    .filter((paper) => Number(paper.year || 0) >= minYear)
    .map((paper) => ({
      title: cleanText(paper.title || "Untitled paper"),
      year: Number(paper.year || 0),
      venue: cleanText(paper.venue || ""),
      url: paper.url || (paper.paperId ? `https://www.semanticscholar.org/paper/${paper.paperId}` : ""),
      coauthors: (paper.authors || []).map((coauthor) => cleanPersonName(coauthor.name)).filter(Boolean)
    }));

  return {
    source: "semanticScholar",
    authorInput: author,
    externalAuthorName: candidate.name,
    externalUrl: candidate.url,
    affiliations: candidate.affiliations || [],
    papers
  };
}

async function lookupDblp(author, settings, minYear, warnings) {
  const hits = await collectDblpAuthorCandidates(author, settings, warnings);
  const candidates = pickAuthorCandidates(author, hits, PROFILE_CANDIDATE_LIMIT);
  if (candidates.length === 0) {
    warnings.push(`DBLP: no author match for ${author.name}`);
    return [];
  }

  const profileResults = await mapWithConcurrency(candidates, PROFILE_FETCH_CONCURRENCY, async (candidate) => {
    try {
      const xml = await fetchText(dblpXmlUrl(candidate.url), "DBLP person XML", settings);
      const parsed = parseDblpPersonXml(xml, Math.max(settings.maxPapersPerAuthor, 80), minYear);
      const profile = {
        source: "dblp",
        authorInput: author,
        externalAuthorName: parsed.name || candidate.name,
        externalUrl: candidate.url,
        affiliations: uniqueStrings([...(candidate.affiliations || []), ...(parsed.affiliations || [])]),
        papers: parsed.papers.slice(0, settings.maxPapersPerAuthor),
        scholarUrls: parsed.scholarUrls
      };
      const validation = profileValidationScore(profile);
      if (validation.accept) {
        return {...profile, validation};
      } else {
        warnings.push(`DBLP: skipped likely wrong author profile ${profile.externalAuthorName} for ${author.name} (${validation.reason})`);
      }
    } catch (error) {
      warnings.push(`DBLP: failed candidate ${candidate.name || candidate.url} for ${author.name}: ${error && error.message ? error.message : String(error)}`);
    }
    return null;
  });
  return profileResults.filter(Boolean);
}

async function lookupOpenAlex(author, settings, minYear, warnings) {
  const hits = await collectOpenAlexAuthorCandidates(author, settings, warnings);
  const candidates = pickAuthorCandidates(author, hits, PROFILE_CANDIDATE_LIMIT);
  if (candidates.length === 0) {
    warnings.push(`OpenAlex: no author match for ${author.name}`);
    return [];
  }

  const profileResults = await mapWithConcurrency(candidates, PROFILE_FETCH_CONCURRENCY, async (candidate) => {
    try {
      const openAlexId = candidate.id.replace(/^https:\/\/openalex\.org\//, "");
      const worksUrl = new URL("https://api.openalex.org/works");
      worksUrl.searchParams.set("filter", `authorships.author.id:${openAlexId},from_publication_date:${minYear}-01-01`);
      worksUrl.searchParams.set("per-page", String(settings.maxPapersPerAuthor));
      worksUrl.searchParams.set("sort", "publication_year:desc");
      worksUrl.searchParams.set("select", "id,title,publication_year,authorships,primary_location");
      const works = await fetchJson(worksUrl, "OpenAlex author works", settings);
      const papers = (works.results || []).map((work) => ({
        title: cleanText(work.title || "Untitled work"),
        year: Number(work.publication_year || 0),
        venue: cleanText(work.primary_location?.source?.display_name || ""),
        url: work.id || "",
        coauthors: (work.authorships || [])
          .map((authorship) => cleanPersonName(authorship?.author?.display_name))
          .filter(Boolean)
      }));
      const profile = {
        source: "openAlex",
        authorInput: author,
        externalAuthorName: candidate.name,
        externalUrl: candidate.url,
        affiliations: candidate.affiliations || [],
        papers
      };
      const validation = profileValidationScore(profile);
      if (validation.accept) {
        return {...profile, validation};
      } else {
        warnings.push(`OpenAlex: skipped likely wrong author profile ${profile.externalAuthorName} for ${author.name} (${validation.reason})`);
      }
    } catch (error) {
      warnings.push(`OpenAlex: failed candidate ${candidate.name || candidate.id} for ${author.name}: ${error && error.message ? error.message : String(error)}`);
    }
    return null;
  });
  return profileResults.filter(Boolean);
}

async function collectDblpAuthorCandidates(author, settings, warnings = []) {
  const hitsByUrl = new Map();
  const queryResults = await mapWithConcurrency(authorSearchQueries(author, "dblp"), SOURCE_QUERY_CONCURRENCY, async (query) => {
    try {
      return await fetchDblpAuthorSearch(query, settings);
    } catch (error) {
      warnings.push(`DBLP: author search skipped for "${query}": ${error && error.message ? error.message : String(error)}`);
      return null;
    }
  });
  for (const search of queryResults) {
    for (const hit of parseDblpAuthorSearchHits(search)) {
      const url = dblpCanonicalUrl(hit.url || "");
      if (!url || hitsByUrl.has(url)) {
        continue;
      }
      hitsByUrl.set(url, hit);
    }
  }
  return [...hitsByUrl.values()];
}

function parseDblpAuthorSearchHits(search) {
  const hits = [];
  for (const hit of asArray(search?.result?.hits?.hit)) {
    const info = hit.info || {};
    const notes = asArray(info.notes?.note);
    const url = dblpCanonicalUrl(info.url || "");
    if (!url) {
      continue;
    }
    hits.push({
      id: url,
      name: info.author,
      aliases: asArray(info.aliases?.alias),
      affiliations: notes.filter((note) => note && note["@type"] === "affiliation").map((note) => note.text).filter(Boolean),
      paperCount: Number(info["@oc"] || hit["@score"] || 0),
      url
    });
  }
  return hits;
}

async function fetchDblpAuthorSearch(query, settings) {
  const urls = [dblpSearchUrl(), dblpFallbackSearchUrl()];
  let lastError = null;
  for (const searchUrl of urls) {
    searchUrl.searchParams.set("q", query);
    searchUrl.searchParams.set("format", "json");
    searchUrl.searchParams.set("h", String(AUTHOR_SEARCH_LIMIT));
    try {
      return await fetchJson(searchUrl, "DBLP author search", searchSettings(settings, AUTHOR_SEARCH_TIMEOUT_MS, 1));
    } catch (error) {
      lastError = error;
    }
  }
  throw lastError || new Error("DBLP author search failed");
}

async function collectOpenAlexAuthorCandidates(author, settings, warnings = []) {
  const hitsById = new Map();
  const queryResults = await mapWithConcurrency(authorSearchQueries(author, "openAlex"), SOURCE_QUERY_CONCURRENCY, async (query) => {
    const searchUrl = new URL("https://api.openalex.org/authors");
    searchUrl.searchParams.set("search", query);
    searchUrl.searchParams.set("per-page", String(Math.min(AUTHOR_SEARCH_LIMIT, 50)));
    searchUrl.searchParams.set("select", "id,display_name,works_count,last_known_institutions");
    try {
      return await fetchJson(searchUrl, "OpenAlex author search", searchSettings(settings, AUTHOR_SEARCH_TIMEOUT_MS, 1));
    } catch (error) {
      warnings.push(`OpenAlex: author search skipped for "${query}": ${error && error.message ? error.message : String(error)}`);
      return null;
    }
  });
  for (const search of queryResults) {
    for (const c of search?.results || []) {
      if (!c.id || hitsById.has(c.id)) {
        continue;
      }
      hitsById.set(c.id, {
        id: c.id,
        name: c.display_name,
        aliases: [],
        affiliations: (c.last_known_institutions || []).map((i) => i.display_name).filter(Boolean),
        paperCount: c.works_count || 0,
        url: c.id
      });
    }
  }
  return [...hitsById.values()];
}

function searchSettings(settings, timeoutMs, maxRetries) {
  return {
    ...settings,
    requestTimeoutMs: Math.min(settings.requestTimeoutMs || DEFAULT_SETTINGS.requestTimeoutMs, timeoutMs),
    maxRetries
  };
}

async function mapWithConcurrency(items, concurrency, mapper) {
  const input = Array.from(items || []);
  const limit = Math.max(1, Math.min(Number(concurrency) || 1, input.length || 1));
  const results = new Array(input.length);
  let nextIndex = 0;
  async function worker() {
    while (nextIndex < input.length) {
      const index = nextIndex++;
      results[index] = await mapper(input[index], index);
    }
  }
  await Promise.all(Array.from({length: limit}, () => worker()));
  return results;
}

function authorSearchQueries(author, source) {
  const queries = [author.name];
  if (source === "dblp") {
    for (let i = 1; i <= DBLP_DISAMBIGUATION_LIMIT; ++i) {
      queries.push(`${author.name} ${String(i).padStart(4, "0")}`);
    }
  }
  return uniqueStrings(queries);
}

function dblpXmlUrl(url) {
  const clean = cleanText(url);
  const xml = clean.endsWith(".xml")
    ? clean
    : clean.endsWith(".html")
      ? clean.replace(/\.html$/, ".xml")
      : `${clean}.xml`;
  return xml.replace(/^https:\/\/dblp\.org\//i, "https://dblp.uni-trier.de/");
}

function dblpCanonicalUrl(url) {
  return cleanText(url).replace(/^https:\/\/dblp\.uni-trier\.de\//i, "https://dblp.org/");
}

function dblpProfileUrlFromPid(pid) {
  const clean = cleanText(pid);
  if (!clean) {
    return "";
  }
  if (/^https:\/\/dblp\.(?:org|uni-trier\.de)\//i.test(clean)) {
    return dblpCanonicalUrl(clean).replace(/\.xml$/i, "").replace(/\.html$/i, "");
  }
  return `https://dblp.org/pid/${clean.replace(/^pid\//i, "").replace(/\.xml$/i, "").replace(/\.html$/i, "")}`;
}

function dblpMirrorUrl(url) {
  return cleanText(url).replace(/^https:\/\/dblp\.org\//i, "https://dblp.uni-trier.de/");
}

function dblpSearchUrl() {
  return new URL("https://dblp.org/search/author/api");
}

function dblpFallbackSearchUrl() {
  return new URL("https://dblp.uni-trier.de/search/author/api");
}

function dblpPublicationSearchUrl() {
  return new URL("https://dblp.org/search/publ/api");
}

function dblpFallbackPublicationSearchUrl() {
  return new URL("https://dblp.uni-trier.de/search/publ/api");
}

function pickAuthorCandidates(inputAuthor, candidates, limit = PROFILE_CANDIDATE_LIMIT) {
  const scored = [];
  for (const candidate of candidates) {
    const names = [candidate.name, ...(candidate.aliases || [])].filter(Boolean);
    if (!names.some((name) => acceptableSearchCandidateNameMatch(inputAuthor.name, name))) {
      continue;
    }
    const nameScore = Math.max(...names.map((name) => personNameScore(inputAuthor.name, name)), 0);
    if (nameScore < 0.88 && !names.some((name) => exactOrTokenMultisetName(inputAuthor.name, name))) {
      continue;
    }
    const affiliationScore = inputAuthor.affiliation
      ? Math.max(...(candidate.affiliations || []).map((aff) => institutionScore(inputAuthor.affiliation, aff)), 0)
      : 0;
    const paperBoost = Math.min(0.12, Math.log10((candidate.paperCount || 0) + 1) / 18);
    const score = nameScore + affiliationScore * 0.1 + paperBoost;
    scored.push({...candidate, candidateScore: score});
  }
  scored.sort((a, b) => (b.candidateScore || 0) - (a.candidateScore || 0));
  return scored.slice(0, limit);
}

function pickAuthorCandidate(inputAuthor, candidates) {
  return pickAuthorCandidates(inputAuthor, candidates, 1)[0] || null;
}

function acceptableSearchCandidateNameMatch(inputName, candidateName) {
  const input = parsePersonName(inputName);
  const candidate = parsePersonName(candidateName);
  if (!input.normalized || !candidate.normalized) {
    return false;
  }
  if (input.normalized === candidate.normalized) {
    return true;
  }
  if (compactGivenNameCompatible(input, candidate)) {
    return true;
  }
  if (isStrictShortName(input) || isStrictShortName(candidate)) {
    return sameTokenMultiset(input.tokens, candidate.tokens);
  }
  return personNameScore(inputName, candidateName) >= 0.9;
}

function exactOrTokenMultisetName(inputName, candidateName) {
  const input = parsePersonName(inputName);
  const candidate = parsePersonName(candidateName);
  return input.normalized && candidate.normalized
    && (input.normalized === candidate.normalized || sameTokenMultiset(input.tokens, candidate.tokens) || compactGivenNameCompatible(input, candidate));
}

function acceptableAuthorNameMatch(inputAuthor, candidate, candidateName) {
  const input = parsePersonName(inputAuthor.name);
  const candidateParsed = parsePersonName(candidateName);
  if (!input.normalized || !candidateParsed.normalized) {
    return false;
  }
  const exactName = input.normalized === candidateParsed.normalized;
  if (inputAuthor.affiliation && candidate.affiliations && candidate.affiliations.length) {
    const bestInstitution = Math.max(...candidate.affiliations.map((aff) => institutionScore(inputAuthor.affiliation, aff)), 0);
    if (bestInstitution < 0.82) {
      return false;
    }
  }
  if (exactName) {
    return true;
  }
  if (compactGivenNameCompatible(input, candidateParsed)) {
    return true;
  }
  if (isStrictShortName(input) || isStrictShortName(candidateParsed)) {
    return sameTokenMultiset(input.tokens, candidateParsed.tokens);
  }
  return personNameScore(inputAuthor.name, candidateName) >= 0.9;
}

function nameNeedsInstitution(parsed) {
  if (parsed.tokens.length <= 1) {
    return true;
  }
  if (parsed.tokens.length <= 2 && parsed.tokens.some((token) => token.length <= 2)) {
    return true;
  }
  return parsed.tokens.length <= 2 && parsed.tokens.every((token) => token.length <= 4);
}

function rankConflicts(pcMembers, authors, authorProfiles, settings, minYear, warnings = []) {
  const authorContext = buildAuthorContext(authors);
  const byUid = new Map(pcMembers.map((pc) => [String(pc.uid || normalizeName(pc.name)), {
    uid: pc.uid,
    name: pc.name,
    affiliation: pc.affiliation || "",
    confidence: 0,
    autoCheck: false,
    reasons: [],
    scholarLinks: []
  }]));

  addHotcrpInstitutionReasons(byUid, pcMembers, authors);

  for (const profile of authorProfiles) {
    if (!profile || profile.scholarOnly) {
      if (!profile || !profile.authorInput) {
        continue;
      }
      for (const match of byUid.values()) {
        match.scholarLinks.push({
          label: `Google Scholar: ${profile.authorInput.name} + ${match.name}`,
          url: googleScholarSearchUrl(`${profile.authorInput.name} ${match.name}`)
        });
      }
      continue;
    }

    const profileValidation = profile.validation || profileValidationScore(profile);
    if (!profileValidation.accept) {
      warnings.push(`${sourceDisplayName(profile.source)}: skipped likely wrong author profile ${profile.externalAuthorName} for ${profile.authorInput.name} (${profileValidation.reason})`);
      continue;
    }

    for (const paper of profile.papers || []) {
      if (!paper.year || paper.year < minYear) {
        continue;
      }
      if (!paperHasInputAuthor(profile.authorInput, paper)) {
        continue;
      }
      if (!paperTrustedForProfile(profile, paper, profileValidation, authorContext)) {
        continue;
      }
      if (isClearlyOffDomainPaper(paper) && !(profileValidation.domain && profileValidation.domain.relevant > 0)) {
        continue;
      }
      for (const coauthorName of paper.coauthors || []) {
        if (personNameScore(profile.externalAuthorName, coauthorName) >= 0.9
            || personNameScore(profile.authorInput.name, coauthorName) >= 0.9) {
          continue;
        }
        for (const pc of pcMembers) {
          const score = coauthorPcNameScore(pc.name, coauthorName);
          if (score < 0.93) {
            continue;
          }
          const match = byUid.get(String(pc.uid || normalizeName(pc.name)));
          const strictProfileEvidence = !!profile.strictIdentity && !profile.paperLevel;
          const baseConfidence = strictProfileEvidence ? 0.88 : sourceBaseConfidence(profile.source);
          const confidence = Math.min(0.99, baseConfidence * score + recencyBoost(paper.year));
          addReason(match, {
            type: "coauthor",
            source: profile.source,
            confidence,
            strictProfile: strictProfileEvidence,
            authorName: profile.authorInput.name,
            matchedName: coauthorName,
            title: paper.title,
            year: paper.year,
            venue: paper.venue || "",
            url: paper.url || profile.externalUrl || ""
          });
        }
      }
    }

    if (profile.scholarUrls && profile.scholarUrls.length) {
      for (const match of byUid.values()) {
        for (const url of profile.scholarUrls.slice(0, 2)) {
          match.scholarLinks.push({
            label: `Google Scholar profile: ${profile.externalAuthorName}`,
            url
          });
        }
      }
    }

  }

  const matches = [];
  for (const match of byUid.values()) {
    if (match.reasons.length === 0) {
      continue;
    }
    match.reasons.sort((a, b) => b.confidence - a.confidence || (b.year || 0) - (a.year || 0));
    match.confidence = combineConfidence(match.reasons.map((reason) => reason.confidence));
    const institutionReasons = match.reasons.filter((reason) => reason.type === "institution");
    const coauthorEvidenceKeys = new Set(match.reasons
      .filter((reason) => reason.type === "coauthor" && !reason.strictProfile)
      .map((reason) => [reason.source, reason.title, reason.year, reason.url || ""].join("|")));
    match.autoCheck = settings.autoCheck
      && match.confidence >= settings.confidenceToCheck
      && (institutionReasons.some((reason) => reason.confidence >= settings.confidenceToCheck)
        || coauthorEvidenceKeys.size >= 2);
    match.reasons = match.reasons.slice(0, 8);
    match.scholarLinks = match.scholarLinks.slice(0, 3);
    matches.push(match);
  }
  matches.sort((a, b) => b.confidence - a.confidence || a.name.localeCompare(b.name));
  return matches;
}

function acceptableProfileAuthorMatch(profile) {
  return profileValidationScore(profile).accept;
}

function profileValidationScore(profile) {
  if (!profile || !profile.authorInput || !profile.externalAuthorName) {
    return {accept: false, score: 0, reason: "missing author metadata"};
  }
  const nameOk = acceptableAuthorNameMatch(profile.authorInput, {
    affiliations: profile.affiliations || []
  }, profile.externalAuthorName);
  if (!nameOk) {
    return {accept: false, score: 0, reason: "name/institution mismatch"};
  }

  const affiliationScore = profile.authorInput.affiliation
    ? Math.max(...(profile.affiliations || []).map((aff) => institutionScore(profile.authorInput.affiliation, aff)), 0)
    : 0;
  if (profile.authorInput.affiliation && affiliationScore < 0.99) {
    return {accept: false, score: 0, reason: "institution not strictly matched", affiliationScore, domain: {relevant: 0, offDomain: 0, unknown: 0}};
  }
  const name = parsePersonName(profile.authorInput.name);
  const papers = (profile.papers || []).filter((paper) => paperHasInputAuthor(profile.authorInput, paper));
  const domain = paperDomainSummary(papers);
  let score = 0.58;
  if (affiliationScore >= 0.99) {
    score += 0.35;
  }
  if (papers.length > 0) {
    score += 0.08;
  }
  if (domain.relevant >= 2) {
    score += 0.2;
  } else if (domain.relevant >= 1) {
    score += 0.12;
  }
  if (domain.offDomain >= 2 && domain.relevant === 0) {
    score -= 0.38;
  } else if (domain.offDomain >= 1 && domain.relevant === 0) {
    score -= 0.22;
  }
  if (nameNeedsInstitution(name) && affiliationScore < 0.82) {
    score -= domain.relevant >= 2 ? 0 : 0.28;
  }
  const accept = score >= 0.62;
  let reason = "profile evidence accepted";
  if (!accept) {
    reason = nameNeedsInstitution(name) && affiliationScore < 0.82
      ? "short/common name without institution or strong CS/SE profile"
      : "weak or off-domain profile";
  }
  return {accept, score, reason, affiliationScore, domain};
}

function strictProfileValidationScore(profile) {
  const validation = profileValidationScore(profile);
  if (!validation.accept) {
    return validation;
  }
  if (!profile.authorInput.affiliation) {
    return {
      ...validation,
      accept: false,
      reason: "missing HotCRP author institution for strict profile"
    };
  }
  if (validation.affiliationScore < 0.99) {
    return {
      ...validation,
      accept: false,
      reason: "institution not strictly matched"
    };
  }
  return {
    ...validation,
    score: Math.max(validation.score, 0.96),
    reason: "strict name and institution match"
  };
}

function pairDerivedProfileValidationScore(profile) {
  if (!profile || !profile.authorInput || !profile.externalAuthorName) {
    return {accept: false, score: 0, reason: "missing author metadata"};
  }
  const nameOk = acceptableSearchCandidateNameMatch(profile.authorInput.name, profile.externalAuthorName);
  if (!nameOk) {
    return {accept: false, score: 0, reason: "pair-derived pid name mismatch"};
  }
  const papers = (profile.papers || []).filter((paper) => paperHasInputAuthor(profile.authorInput, paper));
  const domain = paperDomainSummary(papers);
  const affiliationScore = profile.authorInput.affiliation
    ? Math.max(...(profile.affiliations || []).map((aff) => institutionScore(profile.authorInput.affiliation, aff)), 0)
    : 0;
  let score = 0.74;
  if (affiliationScore >= 0.99) {
    score += 0.16;
  }
  if (domain.relevant >= 1) {
    score += 0.08;
  }
  if (domain.offDomain >= 2 && domain.relevant === 0) {
    score -= 0.12;
  }
  return {
    accept: score >= 0.68,
    score,
    reason: "DBLP pid verified from current submission coauthor paper",
    affiliationScore,
    domain,
    pairDerived: true
  };
}

function paperHasInputAuthor(inputAuthor, paper) {
  const authors = paper.coauthors || [];
  if (authors.length === 0) {
    return false;
  }
  return authors.some((name) => acceptablePaperAuthorNameMatch(inputAuthor.name, name));
}

function buildAuthorContext(authors) {
  return (authors || []).map((author) => ({
    ...author,
    normalized: normalizeName(author.name)
  })).filter((author) => author.normalized);
}

function paperTrustedForProfile(profile, paper, profileValidation, authorContext) {
  if (profile.identityEvidence === "verifiedPairPaper" && profileValidation && profileValidation.pairDerived) {
    return true;
  }
  if (profileValidation && profileValidation.affiliationScore >= 0.82) {
    return true;
  }
  if (profileValidation && profileValidation.domain && profileValidation.domain.offDomain > 0 && profileValidation.domain.relevant === 0) {
    return false;
  }
  return paperHasOtherCurrentAuthor(profile.authorInput, paper, authorContext);
}

function paperHasOtherCurrentAuthor(inputAuthor, paper, authorContext) {
  const inputKey = normalizeName(inputAuthor && inputAuthor.name);
  for (const currentAuthor of authorContext || []) {
    if (!currentAuthor.normalized || currentAuthor.normalized === inputKey) {
      continue;
    }
    if ((paper.coauthors || []).some((name) => acceptablePaperAuthorNameMatch(currentAuthor.name, name))) {
      return true;
    }
  }
  return false;
}

function acceptablePaperAuthorNameMatch(inputName, paperAuthorName) {
  const input = parsePersonName(inputName);
  const paperAuthor = parsePersonName(paperAuthorName);
  if (!input.normalized || !paperAuthor.normalized) {
    return false;
  }
  if (input.normalized === paperAuthor.normalized) {
    return true;
  }
  if (compactGivenNameCompatible(input, paperAuthor)) {
    return true;
  }
  if (input.tokens.length === 1 || paperAuthor.tokens.length === 1) {
    return false;
  }
  if (isStrictShortName(input) || isStrictShortName(paperAuthor)) {
    return sameTokenMultiset(input.tokens, paperAuthor.tokens);
  }
  return personNameScore(inputName, paperAuthorName) >= 0.93;
}

function coauthorPcNameScore(pcName, coauthorName) {
  const pc = parsePersonName(pcName);
  const coauthor = parsePersonName(coauthorName);
  if (!pc.normalized || !coauthor.normalized) {
    return 0;
  }
  if (pc.normalized === coauthor.normalized) {
    return 1;
  }
  if (compactGivenNameCompatible(pc, coauthor)) {
    return 0.96;
  }
  if (isStrictShortName(pc) || isStrictShortName(coauthor)) {
    return sameTokenMultiset(pc.tokens, coauthor.tokens) ? 0.96 : 0;
  }
  return personNameScore(pcName, coauthorName);
}

function paperDomainSummary(papers) {
  const summary = {relevant: 0, offDomain: 0, unknown: 0};
  for (const paper of papers || []) {
    if (isSoftwareEngineeringPaper(paper)) {
      ++summary.relevant;
    } else if (isClearlyOffDomainPaper(paper)) {
      ++summary.offDomain;
    } else {
      ++summary.unknown;
    }
  }
  return summary;
}

function isSoftwareEngineeringPaper(paper) {
  const text = paperDomainText(paper);
  if (!text) {
    return false;
  }
  return /\b(software|program|programming|developer|development|code|coding|repository|repositories|commit|pull request|issue|bug|defect|fault|debug|debugging|repair|patch|test|testing|fuzz|fuzzing|coverage|regression|api|library|package|dependency|build|ci|continuous integration|android|mobile app|openharmony|compiler|static analysis|dynamic analysis|vulnerab|security|privacy|malware|llm|large language model|language model|agent|automated|synthesis|generation|summarization|clone|refactor|maintenance|requirements|documentation|traceability|configuration|devops|stack overflow|github|gitlab)\b/i.test(text)
    || /\b(icse|fse|ase|issta|msr|icsme|saner|icpc|promise|esec|oopsla|pldi|popl|sigsoft|tosem|tse|emse|jss|asej)\b/i.test(text);
}

function isClearlyOffDomainPaper(paper) {
  const text = paperDomainText(paper);
  if (!text) {
    return false;
  }
  if (isSoftwareEngineeringPaper(paper)) {
    return false;
  }
  return /\b(urinary|clinical|clinic|patient|patients|medical|medicine|biomedical|hospital|therapy|therapeutic|cancer|tumor|tumour|patholog|surgery|surgical|cardiac|neural tube|genome|genomic|protein|quantum|entanglement|photon|photonic|optical|optics|fiber laser|key distribution|lithium|battery|catalyst|molecular|polymer|alloy|vehicle platoon|cooperative dynamic positioning|ship|marine vessel)\b/i.test(text);
}

function paperDomainText(paper) {
  return cleanText(`${paper?.title || ""} ${paper?.venue || ""}`).toLowerCase();
}

function addHotcrpInstitutionReasons(byUid, pcMembers, authors) {
  for (const author of authors) {
    if (!author.affiliation) {
      continue;
    }
    for (const pc of pcMembers) {
      if (!pc.affiliation || !sameInstitution(author.affiliation, pc.affiliation)) {
        continue;
      }
      const match = byUid.get(String(pc.uid || normalizeName(pc.name)));
      addReason(match, {
        type: "institution",
        source: "hotcrp",
        confidence: 0.97,
        authorName: author.name,
        matchedName: pc.name,
        title: `Same institution in HotCRP: ${pc.affiliation}`,
        year: CURRENT_YEAR,
        venue: "",
        url: ""
      });
    }
  }
}

function addReason(match, reason) {
  if (!match) {
    return;
  }
  const key = [reason.type, reason.source, reason.authorName, reason.matchedName, reason.title, reason.year].join("|");
  if (match.reasons.some((r) => [r.type, r.source, r.authorName, r.matchedName, r.title, r.year].join("|") === key)) {
    return;
  }
  match.reasons.push(reason);
}

function summarizeMatches(matches, authors, pcMembers) {
  const institutionUids = new Set();
  const coauthorUids = new Set();
  let autoCheck = 0;
  for (const match of matches) {
    if (match.autoCheck) {
      ++autoCheck;
    }
    for (const reason of match.reasons || []) {
      if (reason.type === "institution") {
        institutionUids.add(String(match.uid));
      } else if (reason.type === "coauthor") {
        coauthorUids.add(String(match.uid));
      }
    }
  }
  return {
    paperAuthors: authors.length,
    pcMembers: pcMembers.length,
    matches: matches.length,
    autoCheck,
    institutionMatches: institutionUids.size,
    coauthorMatches: coauthorUids.size
  };
}

function compressWarnings(warnings) {
  const grouped = new Map();
  const out = [];
  for (const warning of warnings || []) {
    const text = cleanText(warning);
    if (!text) {
      continue;
    }
    const skipped = text.match(/^(DBLP|OpenAlex): (author|paper) search skipped for "([^"]+)": (.+)$/);
    if (skipped) {
      const key = `${skipped[1]}|${skipped[2]}|${skipped[4]}`;
      const item = grouped.get(key) || {source: skipped[1], kind: skipped[2], reason: skipped[4], queries: []};
      item.queries.push(skipped[3]);
      grouped.set(key, item);
      continue;
    }
    out.push(text);
  }
  for (const item of grouped.values()) {
    out.push(`${item.source}: skipped ${item.queries.length} ${item.kind}-search queries (${item.reason}); examples: ${item.queries.slice(0, 3).join(", ")}`);
  }
  return out;
}

function combineConfidence(scores) {
  const sorted = [...scores].sort((a, b) => b - a);
  let miss = 1;
  for (const score of sorted.slice(0, 4)) {
    miss *= (1 - Math.min(0.99, Math.max(0, score)));
  }
  return Math.min(0.99, 1 - miss);
}

function sourceBaseConfidence(source) {
  if (source === "dblp") {
    return 0.94;
  }
  if (source === "semanticScholar") {
    return 0.92;
  }
  if (source === "openAlex") {
    return 0.9;
  }
  return 0.84;
}

function recencyBoost(year) {
  if (!year) {
    return 0;
  }
  const age = Math.max(0, CURRENT_YEAR - year);
  return Math.max(0, 0.05 - age * 0.01);
}

async function fetchJson(url, label, settings = DEFAULT_SETTINGS) {
  const response = await fetchWithRetry(url, label, {timeoutMs: settings.requestTimeoutMs, maxRetries: settings.maxRetries});
  return response.json();
}

async function fetchSemanticScholarJson(url, settings, label) {
  await rateLimit("semanticScholar", settings.semanticScholarApiKey ? 350 : 1600);
  const headers = {};
  if (settings.semanticScholarApiKey) {
    headers["x-api-key"] = settings.semanticScholarApiKey;
  }
  const response = await fetchWithRetry(url, label, {headers, maxRetries: 6, timeoutMs: settings.requestTimeoutMs});
  return response.json();
}

async function fetchText(url, label, settings = DEFAULT_SETTINGS) {
  const response = await fetchWithRetry(url, label, {timeoutMs: settings.requestTimeoutMs, maxRetries: settings.maxRetries});
  return response.text();
}

async function fetchWithRetry(url, label, options = {}) {
  let lastError = null;
  const maxRetries = options.maxRetries || 3;
  const timeoutMs = options.timeoutMs || DEFAULT_SETTINGS.requestTimeoutMs;
  for (let attempt = 0; attempt < maxRetries; ++attempt) {
    const controller = typeof AbortController === "undefined" ? null : new AbortController();
    const timeout = controller ? setTimeout(() => controller.abort(), timeoutMs) : null;
    try {
      const response = await throttledFetch(url, {
        signal: controller ? controller.signal : undefined,
        headers: {
          "Accept": "application/json, text/xml;q=0.8, */*;q=0.5",
          ...(options.headers || {})
        }
      }, timeoutMs);
      if (timeout) {
        clearTimeout(timeout);
      }
      if (response.ok) {
        return response;
      }
      lastError = new Error(`${label} failed with HTTP ${response.status}`);
      if (response.status === 429) {
        if (attempt + 1 >= maxRetries) {
          throw lastError;
        }
        const retryAfterMs = Math.min(5000, retryAfterToMs(response.headers.get("Retry-After")));
        await sleep(retryAfterMs || Math.min(5000, 1500 * 2 ** attempt));
        continue;
      }
      if (response.status < 500) {
        throw lastError;
      }
    } catch (error) {
      lastError = error && error.name === "AbortError"
        ? new Error(`${label} timed out after ${Math.round(timeoutMs / 1000)}s`)
        : error;
    } finally {
      if (timeout) {
        clearTimeout(timeout);
      }
    }
    await sleep(Math.min(15000, 1000 * 2 ** attempt));
  }
  throw lastError || new Error(`${label} failed`);
}

async function throttledFetch(url, init, timeoutMs) {
  const href = String(url);
  if (/^https:\/\/dblp\.(?:org|uni-trier\.de)\//i.test(href)) {
    await rateLimit("dblp", DBLP_REQUEST_INTERVAL_MS);
  } else if (/^https:\/\/api\.openalex\.org\//i.test(href)) {
    await rateLimit("openAlex", OPENALEX_REQUEST_INTERVAL_MS);
  }
  return fetch(href, init);
}

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

const rateLimitState = new Map();
const rateLimitQueues = new Map();

async function rateLimit(key, intervalMs) {
  const previous = rateLimitQueues.get(key) || Promise.resolve();
  let release;
  const current = new Promise((resolve) => {
    release = resolve;
  });
  rateLimitQueues.set(key, previous.then(() => current, () => current));
  await previous.catch(() => {});
  const now = Date.now();
  const last = rateLimitState.get(key) || 0;
  const wait = Math.max(0, last + intervalMs - now);
  if (wait > 0) {
    await sleep(wait);
  }
  rateLimitState.set(key, Date.now());
  release();
}

function retryAfterToMs(value) {
  if (!value) {
    return 0;
  }
  const seconds = Number(value);
  if (Number.isFinite(seconds)) {
    return Math.max(0, seconds * 1000);
  }
  const dateMs = Date.parse(value);
  return Number.isFinite(dateMs) ? Math.max(0, dateMs - Date.now()) : 0;
}

function parseDblpPersonXml(xml, maxPapers, minYear) {
  const result = {name: "", affiliations: [], scholarUrls: [], papers: []};
  const nameMatch = xml.match(/<dblpperson[^>]*\sname="([^"]+)"/);
  result.name = nameMatch ? decodeXml(nameMatch[1]) : "";
  result.affiliations = [...xml.matchAll(/<note[^>]*type="affiliation"[^>]*>([\s\S]*?)<\/note>/g)]
    .map((m) => cleanText(decodeXml(stripTags(m[1]))));
  result.scholarUrls = [...xml.matchAll(/<url>(https:\/\/scholar\.google\.[^<]+)<\/url>/g)].map((m) => m[1]);
  for (const m of xml.matchAll(/<r>([\s\S]*?)<\/r>/g)) {
    const block = m[1];
    const yearMatch = block.match(/<year>(\d+)<\/year>/);
    const year = yearMatch ? Number(yearMatch[1]) : 0;
    if (!year || year < minYear) {
      continue;
    }
    result.papers.push({
      title: cleanText(decodeXml(stripTags((block.match(/<title>([\s\S]*?)<\/title>/) || [null, "Untitled publication"])[1]))),
      year,
      venue: cleanText(decodeXml(stripTags((block.match(/<(?:booktitle|journal)>([\s\S]*?)<\/(?:booktitle|journal)>/) || [null, ""])[1]))),
      url: cleanText(decodeXml(stripTags((block.match(/<(?:ee|url)[^>]*>([\s\S]*?)<\/(?:ee|url)>/) || [null, ""])[1]))),
      coauthors: [...block.matchAll(/<author[^>]*>([\s\S]*?)<\/author>/g)]
        .map((a) => cleanPersonName(decodeXml(stripTags(a[1]))))
        .filter(Boolean)
    });
    if (result.papers.length >= maxPapers) {
      break;
    }
  }
  return result;
}

function summarizeProfiles(profiles) {
  return profiles.filter(Boolean).map((profile) => ({
    source: profile.source,
    author: profile.authorInput.name,
    externalAuthorName: profile.externalAuthorName,
    externalUrl: profile.externalUrl,
    papers: (profile.papers || []).length,
    affiliations: (profile.affiliations || []).slice(0, 4),
    scholarUrls: (profile.scholarUrls || []).slice(0, 3)
  }));
}

function personNameScore(a, b) {
  const pa = parsePersonName(a);
  const pb = parsePersonName(b);
  if (!pa.normalized || !pb.normalized) {
    return 0;
  }
  if (pa.normalized === pb.normalized) {
    return 1;
  }
  if (compactGivenNameCompatible(pa, pb)) {
    return 0.96;
  }
  if (isStrictShortName(pa) || isStrictShortName(pb)) {
    return sameTokenMultiset(pa.tokens, pb.tokens) ? 0.96 : 0;
  }
  if (pa.last && pb.last && pa.last !== pb.last) {
    return 0;
  }
  if (!pa.last || !pb.last) {
    return tokenJaccard(pa.tokens, pb.tokens) >= 0.75 ? 0.72 : 0;
  }

  const firstA = pa.first || "";
  const firstB = pb.first || "";
  const firstExact = firstA && firstB && firstA === firstB;
  const firstInitial = firstA && firstB && firstA[0] === firstB[0];
  const tokenOverlap = tokenJaccard(pa.tokens, pb.tokens);
  if (firstExact && tokenOverlap >= 0.5) {
    return pa.middleCompatible(pb) ? 0.94 : 0.86;
  }
  if (firstInitial && tokenOverlap >= 0.4) {
    return pa.tokens.length <= 2 && pb.tokens.length <= 2 ? 0.8 : 0.86;
  }
  if (tokenOverlap >= 0.8) {
    return 0.82;
  }
  return 0;
}

function isStrictShortName(parsed) {
  return parsed.tokens.length <= 2
    && parsed.tokens.some((token) => token.length <= 2);
}

function compactGivenNameCompatible(a, b) {
  if (!a.last || !b.last || a.last !== b.last) {
    return false;
  }
  const givenA = a.tokens.slice(0, -1);
  const givenB = b.tokens.slice(0, -1);
  if (givenA.length === 0 || givenB.length === 0) {
    return false;
  }
  const compactA = givenA.join("");
  const compactB = givenB.join("");
  if (compactA !== compactB) {
    return false;
  }
  if (givenA.length === givenB.length) {
    return true;
  }
  return compactA.length >= 4;
}

function sameTokenMultiset(a, b) {
  if (a.length !== b.length) {
    return false;
  }
  const counts = new Map();
  for (const token of a) {
    counts.set(token, (counts.get(token) || 0) + 1);
  }
  for (const token of b) {
    const count = counts.get(token) || 0;
    if (count === 0) {
      return false;
    }
    if (count === 1) {
      counts.delete(token);
    } else {
      counts.set(token, count - 1);
    }
  }
  return counts.size === 0;
}

function parsePersonName(name) {
  let text = cleanPersonName(name).toLowerCase();
  if (text.includes(",")) {
    const parts = text.split(",").map((part) => part.trim()).filter(Boolean);
    if (parts.length >= 2) {
      text = `${parts.slice(1).join(" ")} ${parts[0]}`;
    }
  }
  text = text.normalize("NFD").replace(/[\u0300-\u036f]/g, "");
  text = text.replace(/\b(dr|prof|professor|phd|md|jr|sr|ii|iii|iv)\b\.?/g, " ");
  const tokens = text.match(/[a-z0-9]+/g) || [];
  const withoutDisambiguation = tokens.length > 2 && /^\d+$/.test(tokens[tokens.length - 1])
    ? tokens.slice(0, -1)
    : tokens;
  const filtered = withoutDisambiguation.filter((token) => token.length > 1 || /^[a-z]$/.test(token));
  const first = filtered[0] || "";
  const last = filtered.length > 1 ? filtered[filtered.length - 1] : "";
  return {
    tokens: filtered,
    first,
    last,
    normalized: filtered.join(" "),
    middleCompatible(other) {
      if (filtered.length <= 2 || other.tokens.length <= 2) {
        return true;
      }
      const midsA = filtered.slice(1, -1).map((token) => token[0]);
      const midsB = other.tokens.slice(1, -1).map((token) => token[0]);
      return midsA.some((m) => midsB.includes(m)) || midsA.length === 0 || midsB.length === 0;
    }
  };
}

function normalizeName(name) {
  return parsePersonName(name).normalized;
}

function institutionScore(a, b) {
  if (sameInstitution(a, b)) {
    return 1;
  }
  const ta = institutionTokens(a);
  const tb = institutionTokens(b);
  if (ta.length === 0 || tb.length === 0) {
    return 0;
  }
  const jaccard = tokenJaccard(ta, tb);
  return jaccard >= 0.78 ? jaccard : 0;
}

function sameInstitution(a, b) {
  const ia = institutionIdentity(a);
  const ib = institutionIdentity(b);
  if (!ia.canonical || !ib.canonical) {
    return false;
  }
  if (ia.canonical === ib.canonical) {
    return true;
  }
  if (ia.prefixes.has(ib.canonical) || ib.prefixes.has(ia.canonical)) {
    return true;
  }
  return false;
}

function institutionIdentity(text) {
  const canonical = canonicalInstitution(text);
  const tokens = canonical ? canonical.split(" ") : [];
  const prefixes = new Set();
  for (const segment of institutionPrefixSegments(text)) {
    const prefix = canonicalInstitution(segment);
    if (prefix && prefix !== canonical && isInstitutionLike(prefix)) {
      prefixes.add(prefix);
    }
  }
  const subunitPrefix = institutionSubunitPrefix(tokens);
  if (subunitPrefix && subunitPrefix !== canonical) {
    prefixes.add(subunitPrefix);
  }
  return {
    canonical,
    tokens,
    prefixes,
    anchor: institutionAnchor(tokens)
  };
}

function institutionPrefixSegments(text) {
  const normalized = cleanText(text)
    .toLowerCase()
    .normalize("NFD")
    .replace(/[\u0300-\u036f]/g, "")
    .replace(/\([^)]*\)/g, " ");
  return normalized.split(/[,;|]/).map((part) => part.trim()).filter(Boolean).slice(0, 1);
}

function institutionSubunitPrefix(tokens) {
  const anchorIndex = tokens.findIndex((token) => ["university", "institute", "college"].includes(token));
  if (anchorIndex < 0) {
    return "";
  }
  for (let i = anchorIndex + 1; i < tokens.length; ++i) {
    const token = tokens[i];
    const isSubunit = ["department", "dept", "faculty", "laboratory", "lab", "center", "centre"].includes(token)
      || (token === "school" && i > anchorIndex + 1)
      || (token === "school" && i === anchorIndex + 1);
    if (isSubunit) {
      return tokens.slice(0, i).join(" ");
    }
  }
  return "";
}

function isInstitutionLike(canonical) {
  const tokens = canonical ? canonical.split(" ") : [];
  return tokens.length >= 2 && tokens.some((token) => ["university", "institute", "college", "school"].includes(token));
}

function canonicalInstitution(text) {
  return cleanText(text)
    .toLowerCase()
    .normalize("NFD")
    .replace(/[\u0300-\u036f]/g, "")
    .replace(/\([^)]*\)/g, " ")
    .replace(/\b(univ|univ\.)\b/g, "university")
    .replace(/\b(inst|inst\.)\b/g, "institute")
    .replace(/[^a-z0-9]+/g, " ")
    .replace(/\s+/g, " ")
    .trim();
}

function institutionAnchor(tokens) {
  for (const token of tokens || []) {
    if (["university", "institute", "college", "school"].includes(token)) {
      return token;
    }
  }
  return "";
}

function institutionTokens(text) {
  const stop = new Set(["the", "of", "and", "for", "department", "dept", "school", "college", "faculty", "lab", "laboratory", "institute", "center", "centre", "university", "universidad"]);
  return (cleanText(text).toLowerCase().normalize("NFD").replace(/[\u0300-\u036f]/g, "").match(/[a-z0-9]+/g) || [])
    .filter((token) => token.length > 2 && !stop.has(token));
}

function normalizeInstitution(text) {
  return institutionTokens(text).join(" ");
}

function tokenJaccard(a, b) {
  const sa = new Set(a);
  const sb = new Set(b);
  if (sa.size === 0 || sb.size === 0) {
    return 0;
  }
  const inter = tokenOverlapCount(sa, sb);
  return inter / (sa.size + sb.size - inter);
}

function tokenOverlapCount(a, b) {
  const sa = a instanceof Set ? a : new Set(a);
  const sb = b instanceof Set ? b : new Set(b);
  let inter = 0;
  for (const token of sa) {
    if (sb.has(token)) {
      ++inter;
    }
  }
  return inter;
}

function googleScholarSearchUrl(query) {
  return `https://scholar.google.com/scholar?q=${encodeURIComponent(query)}`;
}

function asArray(value) {
  if (value === undefined || value === null) {
    return [];
  }
  return Array.isArray(value) ? value : [value];
}

function uniqueStrings(values) {
  const out = [];
  const seen = new Set();
  for (const value of values || []) {
    const clean = cleanText(value);
    const key = clean.toLowerCase();
    if (clean && !seen.has(key)) {
      seen.add(key);
      out.push(clean);
    }
  }
  return out;
}

function cleanPersonName(value) {
  return cleanText(value)
    .replace(/^\d+_+/, "")
    .replace(/\s+[\u2713\u2717\u26a0].*$/, "")
    .replace(/\s+\((?:conflict|author|pc|program committee).*?\)$/i, "")
    .replace(/\s+/g, " ")
    .trim();
}

function cleanText(value) {
  return String(value || "").replace(/\s+/g, " ").trim();
}

function stripTags(value) {
  return String(value || "").replace(/<[^>]*>/g, "");
}

function decodeXml(value) {
  return String(value || "")
    .replace(/&amp;/g, "&")
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&quot;/g, "\"")
    .replace(/&#(\d+);/g, (_, n) => String.fromCodePoint(Number(n)))
    .replace(/&#x([0-9a-f]+);/gi, (_, n) => String.fromCodePoint(Number.parseInt(n, 16)));
}

if (globalThis.__HCH_TEST__) {
  globalThis.__hchBackgroundTest = {
    analyzeExternalConflicts,
    mergeSettings,
    rankConflicts,
    parseDblpPersonXml,
    normalizeDblpSearchPaper,
    parseDblpSearchAuthors,
    parseDblpSearchAuthorRecords,
    paperContainsAllAuthors,
    dedupePapers,
    authorPairs,
    pickAuthorCandidates,
    profileValidationScore,
    strictProfileValidationScore,
    pairDerivedProfileValidationScore,
    personNameScore,
    coauthorPcNameScore,
    acceptableAuthorNameMatch,
    paperTrustedForProfile,
    paperHasOtherCurrentAuthor,
    paperHasInputAuthor,
    acceptablePaperAuthorNameMatch,
    isSoftwareEngineeringPaper,
    isClearlyOffDomainPaper,
    institutionScore,
    sameInstitution,
    dblpProfileUrlFromPid,
    dblpXmlUrl,
    searchSettings,
    mapWithConcurrency,
    compressWarnings,
    googleScholarSearchUrl
  };
}
