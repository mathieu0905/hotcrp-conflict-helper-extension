"use strict";

const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const vm = require("node:vm");

function loadContent() {
  const code = fs.readFileSync(path.join(__dirname, "..", "src", "content.js"), "utf8");
  const sandbox = {
    console,
    URL,
    URLSearchParams,
    setTimeout,
    clearTimeout,
    location: {
      href: "https://icse2027.hotcrp.com/paper/340?m=edit",
      search: "?m=edit",
      pathname: "/paper/340",
      hostname: "icse2027.hotcrp.com"
    },
    navigator: {},
    chrome: {
      runtime: {
        onMessage: {
          addListener() {}
        }
      }
    },
    document: {
      readyState: "loading",
      addEventListener() {},
      querySelector() {
        return null;
      },
      querySelectorAll() {
        return [];
      }
    }
  };
  sandbox.window = sandbox;
  sandbox.window.__HCH_TEST__ = true;
  vm.createContext(sandbox);
  vm.runInContext(code, sandbox, {filename: "content.js"});
  return sandbox.window.__hotcrpConflictHelperTest;
}

const hch = loadContent();

const actions = hch.panelActionHtml({canScan: true});
assert.match(actions, /data-action='copy-context'/);
assert.doesNotMatch(actions, /data-action='scan'/);

const copied = hch.formatConflictCheckContextForCopy([
  {name: "Alice Author", email: "alice@example.edu", affiliation: "Example University"},
  {name: "Bob Writer", email: "", affiliation: "Research Lab"}
], [
  {uid: "101", name: "Carol Reviewer", affiliation: "Reviewer University", checked: false},
  {uid: "102", name: "Dan PC", affiliation: "", checked: true}
]);
assert.match(copied, /Paper ID: 340/);
assert.match(copied, /Page URL: https:\/\/icse2027\.hotcrp\.com\/paper\/340\?m=edit/);
assert.match(copied, /1\. Alice Author <alice@example\.edu> - Example University/);
assert.match(copied, /2\. Bob Writer - Research Lab/);
assert.match(copied, /Return ONLY valid JSON/);
assert.match(copied, /Use this context with your own search agent or manual workflow/);
assert.match(copied, /"conflict_category": "No Conflict \| Institutional \| Personal \| Other \| Recent Collaborator \| Advisor\/Advisee"/);
assert.doesNotMatch(copied, /HIGH-RECALL conflict check/);
assert.match(copied, /"conflicts": \[/);
assert.match(copied, /\[uid:101\] Carol Reviewer - Reviewer University - current conflict: no/);
assert.match(copied, /\[uid:102\] Dan PC - current conflict: yes/);

const structuredMatches = hch.structuredManualEvidenceToMatches(JSON.stringify({
  conflicts: [{
    uid: "101",
    reviewer_name: "Carol Reviewer",
    conflict_category: "Recent Collaborator",
    confidence: 0.91,
    evidence: [{
      type: "coauthor",
      paper_author: "Alice Author",
      matched_reviewer_author: "Carol Reviewer",
      title: "Testing Conflict Evidence",
      year: 2025,
      venue: "ICSE",
      source: "DBLP",
      url: "https://example.test/evidence"
    }]
  }]
}), [
  {uid: "101", name: "Carol Reviewer", affiliation: "Reviewer University"}
]);
assert.equal(structuredMatches.length, 1);
assert.equal(structuredMatches[0].uid, "101");
assert.equal(structuredMatches[0].conflictCategory, "Recent Collaborator");
assert.equal(hch.preferredConflictType(structuredMatches[0]), "Recent Collaborator");
assert.equal(structuredMatches[0].reasons[0].source, "dblp");
assert.equal(structuredMatches[0].reasons[0].title, "Testing Conflict Evidence");

const advisorMatches = hch.structuredManualEvidenceToMatches(JSON.stringify({
  conflicts: [{
    uid: "102",
    reviewer_name: "Dan PC",
    conflict_category: "advisor/advisee",
    evidence: [{
      type: "advisor",
      paper_author: "Bob Writer",
      matched_reviewer_author: "Dan PC",
      title: "Advisor relationship",
      year: 2024,
      source: "manual",
      url: "https://example.test/advisor"
    }]
  }]
}), [
  {uid: "102", name: "Dan PC", affiliation: ""}
]);
assert.equal(advisorMatches[0].conflictCategory, "Advisor/Advisee");
assert.equal(hch.preferredConflictType(advisorMatches[0]), "Advisor/Advisee");

assert.equal(
  hch.evidenceDetailText({
    type: "coauthor",
    authorName: "Alice Author",
    matchedName: "Carol Reviewer"
  }),
  "HotCRP 作者 Alice Author 与 PC/reviewer Carol Reviewer 出现在同一篇论文作者列表中。"
);

console.log("content tests passed");
