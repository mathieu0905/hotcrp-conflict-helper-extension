"use strict";

const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const vm = require("node:vm");

function loadBackground() {
  const code = fs.readFileSync(path.join(__dirname, "..", "src", "background.js"), "utf8");
  const sandbox = {
    console,
    URL,
    setTimeout,
    clearTimeout,
    fetch: async () => {
      throw new Error("fetch should not run in unit tests");
    },
    chrome: {
      runtime: {
        onMessage: {
          addListener() {}
        }
      },
      storage: {
        sync: {},
        local: {}
      }
    }
  };
  sandbox.__HCH_TEST__ = true;
  sandbox.globalThis = sandbox;
  vm.createContext(sandbox);
  vm.runInContext(code, sandbox, {filename: "background.js"});
  return sandbox.__hchBackgroundTest;
}

const hch = loadBackground();

assert.equal(hch.personNameScore("Li Li", "Li Lili"), 0);
assert.equal(hch.acceptablePaperAuthorNameMatch("Li Li", "Li Lili"), false);
assert.equal(hch.coauthorPcNameScore("Li Li", "Li Lili"), 0);
assert.ok(hch.personNameScore("David Lo", "David Lo 0001") >= 0.96);
assert.ok(hch.personNameScore("Zhihao Lin", "Zhi-Hao Lin") >= 0.96);
assert.equal(hch.acceptablePaperAuthorNameMatch("Zhihao Lin", "Zhi Hao Lin"), true);
assert.equal(hch.pickAuthorCandidates({name: "David Lo", affiliation: "Singapore Management University"}, [{
  name: "David Lo 0001",
  affiliations: ["Singapore Management University, School of Information Systems, Singapore"],
  paperCount: 100,
  url: "https://dblp.org/pid/89/6793-1"
}], 3).length, 1);
assert.deepEqual(Array.from(hch.authorPairs([
  {name: "A One", affiliation: "Same University"},
  {name: "B Two", affiliation: "Other University"},
  {name: "C Three", affiliation: "Same University, Department of CS"}
]).map((pair) => pair.map((author) => author.name).join(" + "))), [
  "A One + C Three",
  "A One + B Two",
  "B Two + C Three"
]);

const dblpPairPaper = hch.normalizeDblpSearchPaper({
  authors: {author: [
    {text: "Zhensu Sun"},
    {text: "Zhihao Lin"},
    {text: "Zhi Chen"},
    {text: "Mingyi Zhou"},
    {text: "Li Li 0029"},
    {text: "David Lo 0001"}
  ]},
  title: "Executing as You Generate: Hiding Execution Latency in LLM Code Generation.",
  venue: "CoRR",
  year: "2026",
  url: "https://dblp.org/rec/journals/corr/abs-2604-00491"
});
assert.equal(hch.paperContainsAllAuthors(dblpPairPaper, [
  {name: "Zhihao Lin"},
  {name: "Mingyi Zhou"}
]), true);
assert.equal(hch.paperContainsAllAuthors(dblpPairPaper, [
  {name: "Li Li"},
  {name: "David Lo"}
]), true);

const wrongLiLiPaper = hch.normalizeDblpSearchPaper({
  authors: {author: [
    {text: "Xin Li 0082"},
    {text: "Bingchen Li 0001"},
    {text: "Mingyi Zhou"},
    {text: "Fang Liu 0001"}
  ]},
  title: "NTIRE 2025 Challenge on Short-form UGC Video Quality Assessment and Enhancement.",
  venue: "CVPR Workshops",
  year: "2025",
  url: "https://dblp.org/rec/conf/cvpr/LiYLGSYWLLYSZ0T25"
});
assert.equal(hch.paperContainsAllAuthors(wrongLiLiPaper, [
  {name: "Mingyi Zhou"},
  {name: "Li Li"}
]), false);

assert.equal(hch.dblpXmlUrl("https://dblp.org/pid/00/0001.html"), "https://dblp.uni-trier.de/pid/00/0001.xml");
assert.equal(hch.dblpXmlUrl("https://dblp.org/pid/00/0001"), "https://dblp.uni-trier.de/pid/00/0001.xml");
assert.equal(hch.dblpXmlUrl("https://dblp.uni-trier.de/pid/00/0001"), "https://dblp.uni-trier.de/pid/00/0001.xml");
assert.equal(hch.dblpProfileUrlFromPid("53/2189-29"), "https://dblp.org/pid/53/2189-29");
assert.equal(hch.sameInstitution("Chongqing University", "Chongqing University of Technology"), false);
assert.equal(hch.sameInstitution("Chongqing University", "Chongqing Medical University"), false);
assert.equal(hch.sameInstitution("Beihang University", "Bilkent University"), false);
assert.equal(hch.sameInstitution("Beihang University", "Beihang University, Department of Software Engineering, Beijing, China"), true);
assert.equal(hch.sameInstitution("Singapore Management University", "Singapore Management University, School of Computing and Information Systems"), true);

const medicalLiLi = {
  source: "dblp",
  authorInput: {name: "Li Li", affiliation: "Beihang University"},
  externalAuthorName: "Li Li",
  affiliations: [],
  papers: [{
    title: "Clinical study of urinary tract infection patients",
    year: 2026,
    venue: "Journal of Medical Research",
    coauthors: ["Li Li", "Bo Wang"]
  }]
};
assert.equal(hch.profileValidationScore(medicalLiLi).accept, false);

const noInstitutionLiLi = {
  source: "dblp",
  authorInput: {name: "Li Li", affiliation: "Beihang University"},
  externalAuthorName: "Li Li 0029",
  affiliations: [],
  papers: [{
    title: "Static analysis for Android apps",
    year: 2026,
    venue: "ICSE",
    coauthors: ["Li Li 0029", "Alice Reviewer"]
  }]
};
assert.equal(hch.profileValidationScore(noInstitutionLiLi).accept, false);
assert.equal(hch.pairDerivedProfileValidationScore(noInstitutionLiLi).accept, true);

const davidLo = {
  source: "dblp",
  authorInput: {name: "David Lo", affiliation: "Singapore Management University"},
  externalAuthorName: "David Lo",
  affiliations: ["Singapore Management University, School of Information Systems, Singapore"],
  papers: [{
    title: "Automated program repair for software bugs",
    year: 2026,
    venue: "ICSE",
    coauthors: ["David Lo", "Jane Doe"]
  }]
};
assert.equal(hch.profileValidationScore(davidLo).accept, true);

const changedInstitutionProfile = {
  source: "dblp",
  authorInput: {name: "Li Li", affiliation: "Beihang University"},
  externalAuthorName: "Li Li 0029",
  affiliations: ["Monash University, Faculty of Information Technology"],
  papers: [{
    title: "Static analysis for Android apps",
    year: 2026,
    venue: "ICSE",
    url: "https://example.test/android",
    coauthors: ["Li Li 0029", "Alice Reviewer"]
  }],
  strictIdentity: true,
  identityEvidence: "verifiedPairPaper",
  validation: hch.pairDerivedProfileValidationScore(noInstitutionLiLi)
};
const changedInstitutionMatches = hch.rankConflicts([{uid: "alice", name: "Alice Reviewer", affiliation: ""}], [
  {name: "Li Li", affiliation: "Beihang University"},
  {name: "Mingyi Zhou", affiliation: "Beihang University"}
], [changedInstitutionProfile], hch.mergeSettings({confidenceToCheck: 0.86, autoCheck: true}), 2022, []);
assert.equal(changedInstitutionMatches.length, 1);
assert.equal(changedInstitutionMatches[0].autoCheck, false);
assert.equal(changedInstitutionMatches[0].reasons[0].strictProfile, true);

const settings = hch.mergeSettings({confidenceToCheck: 0.86, autoCheck: true});
const authors = [{name: "Alice Author", affiliation: "Example University"}];
const pcMembers = [{uid: "1", name: "Bob Reviewer", affiliation: ""}];
const onePaper = hch.rankConflicts(pcMembers, authors, [{
  source: "dblp",
  authorInput: authors[0],
  externalAuthorName: "Alice Author",
  affiliations: ["Example University"],
  papers: [{
    title: "Testing software systems",
    year: 2026,
    venue: "ICSE",
    url: "https://example.test/one",
    coauthors: ["Alice Author", "Bob Reviewer"]
  }]
}], settings, 2022, []);
assert.equal(onePaper.length, 1);
assert.equal(onePaper[0].autoCheck, false);

const twoPapers = hch.rankConflicts(pcMembers, authors, [{
  source: "dblp",
  authorInput: authors[0],
  externalAuthorName: "Alice Author",
  affiliations: ["Example University"],
  papers: [{
    title: "Testing software systems",
    year: 2026,
    venue: "ICSE",
    url: "https://example.test/one",
    coauthors: ["Alice Author", "Bob Reviewer"]
  }, {
    title: "Debugging large language model code agents",
    year: 2025,
    venue: "FSE",
    url: "https://example.test/two",
    coauthors: ["Alice Author", "Bob Reviewer"]
  }]
}], settings, 2022, []);
assert.equal(twoPapers.length, 1);
assert.equal(twoPapers[0].autoCheck, true);

const mixedProfileMatches = hch.rankConflicts([
  {uid: "bo", name: "Bo Wang", affiliation: ""},
  {uid: "chen", name: "Zhi Chen", affiliation: ""}
], [
  {name: "Zhihao Lin", affiliation: "Beihang University"},
  {name: "Zhensu Sun", affiliation: "Singapore Management University"},
  {name: "Mingyi Zhou", affiliation: "Beihang University"}
], [{
  source: "dblp",
  authorInput: {name: "Zhihao Lin", affiliation: "Beihang University"},
  externalAuthorName: "Zhihao Lin",
  affiliations: [],
  papers: [{
    title: "Towards generalizable pathology reports via a multimodal LLM with the multicenter in-context learning",
    year: 2026,
    venue: "Medical Image Analysis",
    url: "https://example.test/medical",
    coauthors: ["Yi Li", "Zhihao Lin", "Bo Wang"]
  }, {
    title: "Executing as You Generate: Hiding Execution Latency in LLM Code Generation",
    year: 2026,
    venue: "ICSE",
    url: "https://example.test/icse",
    coauthors: ["Zhensu Sun", "Zhihao Lin", "Zhi Chen", "Mingyi Zhou"]
  }]
}], settings, 2022, []);
assert.deepEqual(Array.from(mixedProfileMatches.map((match) => match.name)), []);

const pairLevelPaper = hch.normalizeDblpSearchPaper({
  authors: {author: [
    {text: "Zhihao Lin", "@pid": "134/1868"},
    {text: "Mingyi Zhou", "@pid": "238/4774"},
    {text: "Zhi Chen", "@pid": "05/1539"}
  ]},
  title: "Executing as You Generate: Hiding Execution Latency in LLM Code Generation",
  venue: "ICSE",
  year: "2026",
  url: "https://example.test/icse"
});
const pairLevelMatches = hch.rankConflicts([
  {uid: "chen", name: "Zhi Chen", affiliation: ""}
], [
  {name: "Zhihao Lin", affiliation: "Beihang University"},
  {name: "Mingyi Zhou", affiliation: "Beihang University"}
], [{
  source: "dblp",
  authorInput: {name: "Zhihao Lin", affiliation: "Beihang University"},
  externalAuthorName: "Zhihao Lin",
  affiliations: [],
  papers: [pairLevelPaper],
  paperLevel: true,
  validation: {accept: true, score: 0.95, reason: "paper-level", affiliationScore: 0, domain: {relevant: 1, offDomain: 0, unknown: 0}}
}], settings, 2022, []);
assert.deepEqual(Array.from(pairLevelMatches.map((match) => match.name)), ["Zhi Chen"]);
assert.equal(pairLevelMatches[0].autoCheck, false);

const duplicatePaperAcrossAuthors = hch.rankConflicts([
  {uid: "chen", name: "Zhi Chen", affiliation: ""}
], [
  {name: "Zhihao Lin", affiliation: "Beihang University"},
  {name: "Mingyi Zhou", affiliation: "Beihang University"}
], [{
  source: "dblp",
  authorInput: {name: "Zhihao Lin", affiliation: "Beihang University"},
  externalAuthorName: "Zhihao Lin",
  affiliations: [],
  papers: [pairLevelPaper],
  paperLevel: true,
  validation: {accept: true, score: 0.95, reason: "paper-level", affiliationScore: 0, domain: {relevant: 1, offDomain: 0, unknown: 0}}
}, {
  source: "dblp",
  authorInput: {name: "Mingyi Zhou", affiliation: "Beihang University"},
  externalAuthorName: "Mingyi Zhou",
  affiliations: [],
  papers: [pairLevelPaper],
  paperLevel: true,
  validation: {accept: true, score: 0.95, reason: "paper-level", affiliationScore: 0, domain: {relevant: 1, offDomain: 0, unknown: 0}}
}], settings, 2022, []);
assert.equal(duplicatePaperAcrossAuthors.length, 1);
assert.equal(duplicatePaperAcrossAuthors[0].autoCheck, false);

(async () => {
  let active = 0;
  let maxActive = 0;
  const values = await hch.mapWithConcurrency([1, 2, 3, 4, 5], 2, async (value) => {
    active += 1;
    maxActive = Math.max(maxActive, active);
    await new Promise((resolve) => setTimeout(resolve, 5));
    active -= 1;
    return value * 2;
  });
  assert.deepEqual(Array.from(values), [2, 4, 6, 8, 10]);
  assert.equal(maxActive, 2);

  const searchLimited = hch.searchSettings(hch.mergeSettings({requestTimeoutMs: 15000}), 7000, 1);
  assert.equal(searchLimited.requestTimeoutMs, 7000);
  assert.equal(searchLimited.maxRetries, 1);
  assert.deepEqual(Array.from(hch.compressWarnings([
    'DBLP: author search skipped for "A": fetch failed',
    'DBLP: author search skipped for "B": fetch failed',
    'DBLP: paper search skipped for "A B": fetch failed',
    'DBLP: paper search skipped for "A C": fetch failed',
    'OpenAlex: no author match for A'
  ])), [
    "OpenAlex: no author match for A",
    "DBLP: skipped 2 author-search queries (fetch failed); examples: A, B",
    "DBLP: skipped 2 paper-search queries (fetch failed); examples: A B, A C"
  ]);

  console.log("background tests passed");
})().catch((error) => {
  console.error(error);
  process.exitCode = 1;
});
