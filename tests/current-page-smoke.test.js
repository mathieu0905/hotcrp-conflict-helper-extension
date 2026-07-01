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
    AbortController,
    setTimeout,
    clearTimeout,
    fetch,
    chrome: {
      runtime: {
        onMessage: {
          addListener() {}
        }
      },
      storage: {
        sync: {},
        local: {}
      },
      tabs: {
        sendMessage() {}
      }
    }
  };
  sandbox.__HCH_TEST__ = true;
  sandbox.globalThis = sandbox;
  vm.createContext(sandbox);
  vm.runInContext(code, sandbox, {filename: "background.js"});
  return sandbox.__hchBackgroundTest;
}

(async () => {
  const hch = loadBackground();
  const fixture = JSON.parse(fs.readFileSync(path.join(__dirname, "fixtures", "current-hotcrp-340.json"), "utf8"));
  assert.equal(fixture.authors.length, 6);
  assert.equal(fixture.pcMembers.length, 510);

  const started = Date.now();
  const result = await hch.analyzeExternalConflicts({
    scanId: "current-page-smoke",
    authors: fixture.authors,
    pcMembers: fixture.pcMembers,
    settings: hch.mergeSettings({
      yearsBack: 5,
      maxPapersPerAuthor: 50,
      confidenceToCheck: 0.86,
      authorConcurrency: 3,
      sources: {
        semanticScholar: false,
        dblp: true,
        openAlex: false,
        googleScholarLinks: false
      }
    })
  }, {
    tab: {id: 1}
  });
  const elapsedMs = Date.now() - started;

  assert.ok(elapsedMs < 75000, `smoke test took too long: ${elapsedMs}ms`);
  assert.equal(result.stats.paperAuthors, 6);
  assert.equal(result.stats.pcMembers, 510);
  assert.ok(result.stats.institutionMatches >= 10);
  assert.ok(Array.isArray(result.matches));
  assert.ok(!result.matches.some((match) => /lili/i.test(match.name) && !/^li li$/i.test(match.name)));
  assert.ok(!result.matches.some((match) => ["Anil Koyuncu", "Eray Tüzün"].includes(match.name)));
  assert.ok(!result.matches.some((match) =>
    match.autoCheck
    && (match.reasons || []).some((reason) => reason.type === "coauthor")
    && !(match.reasons || []).some((reason) => reason.type === "institution")));

  const summary = {
    elapsedMs,
    matches: result.matches.length,
    autoCheck: result.stats.autoCheck,
    institutionMatches: result.stats.institutionMatches,
    coauthorMatches: result.stats.coauthorMatches,
    warnings: (result.warnings || []).slice(0, 12),
    topMatches: result.matches.slice(0, 12).map((match) => ({
      name: match.name,
      confidence: Number(match.confidence.toFixed(3)),
      autoCheck: match.autoCheck,
      reasons: match.reasons.slice(0, 3).map((reason) => ({
        type: reason.type,
        source: reason.source,
        authorName: reason.authorName,
        matchedName: reason.matchedName,
        year: reason.year,
        title: reason.title
      }))
    }))
  };
  console.log(JSON.stringify(summary, null, 2));
})().catch((error) => {
  console.error(error);
  process.exitCode = 1;
});
