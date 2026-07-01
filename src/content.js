"use strict";

(function () {
  const PANEL_ID = "hch-panel";
  const EVIDENCE_POPOVER_ID = "hch-evidence-floating-popover";
  const evidenceById = new Map();
  let lastResult = null;
  let scanInFlight = false;
  let activeScanId = "";
  let nextEvidenceId = 1;
  let evidenceListenersInstalled = false;
  let activeEvidenceTrigger = null;
  let hideEvidenceTimer = 0;

  chrome.runtime.onMessage.addListener((message) => {
    if (!message || message.type !== "hch:analysisProgress" || message.scanId !== activeScanId) {
      return false;
    }
    appendProgress(message.message, message.detail, message.at);
    return false;
  });

  if (document.readyState === "loading") {
    document.addEventListener("DOMContentLoaded", init);
  } else {
    init();
  }

  function init() {
    if (!looksLikeHotcrpPaperPage()) {
      return;
    }
    installEvidenceHover();
    mountPanel();
    new MutationObserver(() => {
      if (!document.getElementById(PANEL_ID) && looksLikeHotcrpPaperPage()) {
        mountPanel();
      }
    }).observe(document.documentElement, {childList: true, subtree: true});
  }

  function looksLikeHotcrpPaperPage() {
    return hasEditableConflictControls()
      || !!document.querySelector("#f-paper")
      || isHotcrpPaperUrl();
  }

  function mountPanel() {
    if (document.getElementById(PANEL_ID)) {
      return;
    }
    const state = pageState();
    const host = panelHost(state);
    if (!host) {
      return;
    }
    const panel = document.createElement("section");
    panel.id = PANEL_ID;
    panel.className = "hch-panel";
    const actionHtml = panelActionHtml(state);
    panel.innerHTML = [
      "<div class='hch-head'>",
      `<div><strong>外部冲突识别</strong><span data-role='status'>${state.status}</span></div>`,
      `<div class='hch-actions'>${actionHtml}</div>`,
      "</div>",
      `<div class='hch-summary'>${state.message}</div>`,
      state.canScan ? [
        "<details class='hch-manual'>",
        "<summary>粘贴人工/Agent 核验结果</summary>",
        "<textarea data-role='manual-input' rows='4' placeholder='每行写一个 reviewer 名字，或粘贴外部工具给出的冲突列表/证据。扩展会只匹配当前 HotCRP PC/reviewer 名单。'></textarea>",
        "<div class='hch-manual-actions'>",
        "<button type='button' data-action='manual'>解析并标记</button>",
        "<span>仍需点击“确认勾选高置信”才会修改 HotCRP conflict。</span>",
        "</div>",
        "</details>"
      ].join("") : "",
      "<div class='hch-log' data-role='log' hidden></div>",
      "<div class='hch-results' data-role='results'></div>"
    ].join("");
    panel.addEventListener("click", onPanelClick);
    if (state.canScan) {
      host.insertAdjacentElement("beforebegin", panel);
    } else {
      host.insertAdjacentElement("afterbegin", panel);
    }
    if (!state.canScan) {
      renderDiagnostic(state);
    }
  }

  function panelActionHtml(state) {
    return state.canScan ? [
      "<button type='button' data-action='copy-context'>复制作者+PC信息</button>",
      "<button type='button' data-action='apply' disabled>确认勾选高置信</button>",
      "<button type='button' data-action='clear' disabled>清除标记</button>"
    ].join("") : [
      "<button type='button' data-action='edit'>打开编辑模式</button>",
      "<button type='button' data-action='diagnose'>重新检查</button>"
    ].join("");
  }

  async function onPanelClick(event) {
    const button = event.target.closest("button[data-action]");
    if (!button) {
      return;
    }
    const action = button.getAttribute("data-action");
    if (action === "copy-context") {
      await copyConflictCheckContext();
    } else if (action === "apply" && lastResult) {
      applyMatches(lastResult.matches.filter((match) => match.autoCheck));
    } else if (action === "clear") {
      clearMarks();
    } else if (action === "manual") {
      applyManualEvidence();
    } else if (action === "edit") {
      openEditMode();
    } else if (action === "diagnose") {
      const panel = document.getElementById(PANEL_ID);
      if (panel) {
        panel.remove();
      }
      mountPanel();
    }
  }

  async function copyConflictCheckContext() {
    const authors = extractAuthors();
    const pcMembers = extractPcMembers();
    if (authors.length === 0) {
      setStatus("没有找到可复制的作者信息");
      appendProgress("复制核验上下文", "当前页面没有识别到作者字段。");
      return;
    }
    if (pcMembers.length === 0) {
      setStatus("没有找到可复制的 PC/reviewer 信息");
      appendProgress("复制核验上下文", "当前页面没有识别到 PC conflict 控件。");
      return;
    }
    const text = formatConflictCheckContextForCopy(authors, pcMembers);
    try {
      await copyTextToClipboard(text);
      setStatus(`已复制 ${authors.length} 位作者和 ${pcMembers.length} 位 PC/reviewer`);
      appendProgress("复制核验上下文", "已复制作者、PC/reviewer 和 JSON 返回格式要求，可直接粘贴给模型核验。");
    } catch (error) {
      const message = error && error.message ? error.message : String(error);
      setStatus("复制失败");
      appendProgress("复制核验上下文失败", message);
    }
  }

  function formatConflictCheckContextForCopy(authors, pcMembers) {
    const lines = [
      "HotCRP conflict-check context",
      `Paper ID: ${extractPaperId()}`,
      `Page URL: ${location.href}`,
      "",
      "Task:",
      "Use this context with your own search agent or manual workflow. Return only the conflicts you found, using the JSON schema below. The browser extension will parse that JSON and mark matching HotCRP PC conflict controls.",
      "",
      "Return format:",
      "Return ONLY valid JSON. Do not wrap it in markdown. Use this exact top-level shape:",
      "{",
      '  "conflicts": [',
      "    {",
      '      "uid": "PC uid copied below; required when available",',
      '      "reviewer_name": "PC/reviewer name copied below",',
      '      "conflict_category": "No Conflict | Institutional | Personal | Other | Recent Collaborator | Advisor/Advisee",',
      '      "confidence": 0.96,',
      '      "evidence": [',
      "        {",
      '          "type": "coauthor | institution | advisor | personal | other",',
      '          "paper_author": "paper author name",',
      '          "matched_reviewer_author": "name on evidence matching the reviewer",',
      '          "title": "paper title or institution evidence title",',
      '          "year": 2026,',
      '          "venue": "venue or source name",',
      '          "source": "source name, e.g. DBLP, OpenAlex, Google Scholar, homepage, institution, manual",',
      '          "url": "https://..."',
      "        }",
      "      ]",
      "    }",
      "  ]",
      "}",
      "",
      "If there are no conflicts, return:",
      '{"conflicts":[]}',
      "",
      `Authors (${authors.length}):`
    ];
    authors.forEach((author, index) => {
      const parts = [`${index + 1}. ${author.name || "(missing name)"}`];
      if (author.email) {
        parts.push(`<${author.email}>`);
      }
      if (author.affiliation) {
        parts.push(`- ${author.affiliation}`);
      }
      lines.push(parts.join(" "));
    });
    lines.push("", `PC/reviewers (${pcMembers.length}):`);
    pcMembers.forEach((pc, index) => {
      const parts = [`${index + 1}. [uid:${pc.uid || ""}] ${pc.name || "(missing name)"}`];
      if (pc.affiliation) {
        parts.push(`- ${pc.affiliation}`);
      }
      parts.push(`- current conflict: ${pc.checked ? "yes" : "no"}`);
      lines.push(parts.join(" "));
    });
    return `${lines.join("\n")}\n`;
  }

  async function copyTextToClipboard(text) {
    if (navigator.clipboard && window.isSecureContext) {
      await navigator.clipboard.writeText(text);
      return;
    }
    const textarea = document.createElement("textarea");
    textarea.value = text;
    textarea.setAttribute("readonly", "");
    textarea.style.position = "fixed";
    textarea.style.left = "-9999px";
    textarea.style.top = "0";
    document.body.appendChild(textarea);
    textarea.select();
    const copied = document.execCommand("copy");
    textarea.remove();
    if (!copied) {
      throw new Error("浏览器拒绝写入剪贴板，请手动复制页面作者字段。");
    }
  }

  async function runScan() {
    if (scanInFlight) {
      return;
    }
    scanInFlight = true;
    activeScanId = `${Date.now()}-${Math.random().toString(36).slice(2)}`;
    setStatus("查库中...");
    setBusy(true);
    clearMarks();
    resetProgressLog();
    appendProgress("准备扫描", "正在读取 HotCRP 页面上的作者、机构和 PC/reviewer。");
    try {
      const state = pageState();
      if (!state.canScan) {
        renderDiagnostic(state);
        setStatus(state.status);
        return;
      }
      const settings = await sendMessage({type: "hch:getSettings"});
      const payload = {
        scanId: activeScanId,
        paperId: extractPaperId(),
        authors: extractAuthors(),
        pcMembers: extractPcMembers(),
        settings
      };
      const response = await sendMessage({type: "hch:analyzeExternalConflicts", payload});
      if (!response.ok) {
        throw new Error(response.error || "External conflict analysis failed");
      }
      lastResult = response.result;
      renderResults(lastResult);
      appendProgress("完成", `发现 ${lastResult.matches.length} 个候选；尚未修改 HotCRP conflict 值。`);
      setStatus(`完成：${lastResult.matches.length} 个候选，等待确认`);
    } catch (error) {
      renderError(error);
      appendProgress("出错", error && error.message ? error.message : String(error));
      setStatus("出错");
    } finally {
      setBusy(false);
      scanInFlight = false;
    }
  }

  function applyManualEvidence() {
    const input = document.querySelector(`#${PANEL_ID} [data-role='manual-input']`);
    const text = input ? input.value : "";
    const manualResult = manualEvidenceToResult(text);
    if (manualResult.matches.length === 0) {
      renderResults(manualResult);
      setStatus("未识别到人工输入中的 PC/reviewer 名字");
      appendProgress("人工输入", "没有在粘贴文本里匹配到当前页面的 PC/reviewer。");
      return;
    }
    lastResult = mergeResults(lastResult, manualResult);
    clearMarks();
    renderResults(lastResult);
    setStatus(`人工输入：标记 ${manualResult.matches.length} 个候选，等待确认`);
    appendProgress("人工输入", `解析并标记 ${manualResult.matches.length} 个候选；尚未修改 HotCRP conflict 值。`);
  }

  function manualEvidenceToResult(text) {
    const pcMembers = extractPcMembers();
    const structuredMatches = structuredManualEvidenceToMatches(text, pcMembers);
    if (structuredMatches.length > 0) {
      return {
        matches: structuredMatches,
        authorProfiles: [],
        warnings: [],
        stats: statsForMatches(structuredMatches, extractAuthors(), pcMembers)
      };
    }

    const normalized = searchableText(text);
    const matches = [];
    for (const pc of pcMembers) {
      if (!pc.uid || !pc.name || !nameAppearsInText(pc.name, normalized)) {
        continue;
      }
      matches.push({
        uid: pc.uid,
        name: pc.name,
        affiliation: pc.affiliation || "",
        confidence: 0.96,
        autoCheck: true,
        reasons: [{
          type: "manual",
          source: "manual",
          confidence: 0.96,
          authorName: "人工/Agent 输入",
          matchedName: pc.name,
          title: "User-provided conflict evidence",
          year: new Date().getFullYear(),
          venue: "",
          url: ""
        }],
        scholarLinks: []
      });
    }
    return {
      matches,
      authorProfiles: [],
      warnings: [],
      stats: statsForMatches(matches, extractAuthors(), pcMembers)
    };
  }

  function structuredManualEvidenceToMatches(text, pcMembers) {
    const records = parseManualEvidenceRecords(text);
    if (records.length === 0) {
      return [];
    }
    const byUid = new Map();
    for (const record of records) {
      const pc = findManualEvidencePc(record, pcMembers);
      if (!pc) {
        continue;
      }
      const uid = String(pc.uid || "");
      const conflictCategory = normalizeConflictCategory(record.conflict_category || record.conflictCategory || record.category || record.conflict_type);
      const match = byUid.get(uid) || {
        uid: pc.uid,
        name: pc.name,
        affiliation: pc.affiliation || "",
        confidence: 0,
        autoCheck: conflictCategory !== "No Conflict",
        conflictCategory,
        reasons: [],
        scholarLinks: []
      };
      for (const reason of manualRecordToReasons(record, pc)) {
        if (!match.reasons.some((item) => reasonFingerprint(item) === reasonFingerprint(reason))) {
          match.reasons.push(reason);
        }
      }
      match.confidence = Math.max(match.confidence, boundedConfidence(record.confidence, 0.96));
      match.conflictCategory = match.conflictCategory || conflictCategory;
      match.autoCheck = match.autoCheck && match.conflictCategory !== "No Conflict";
      byUid.set(uid, match);
    }
    const matches = [...byUid.values()].filter((match) => match.reasons.length > 0);
    for (const match of matches) {
      match.reasons.sort((a, b) => (b.confidence || 0) - (a.confidence || 0) || (b.year || 0) - (a.year || 0));
      match.confidence = Math.max(match.confidence, ...match.reasons.map((reason) => reason.confidence || 0));
    }
    return matches.sort((a, b) => (b.confidence || 0) - (a.confidence || 0) || a.name.localeCompare(b.name));
  }

  function parseManualEvidenceRecords(text) {
    const candidate = extractJsonCandidate(text);
    if (!candidate) {
      return [];
    }
    try {
      const parsed = JSON.parse(candidate);
      if (Array.isArray(parsed)) {
        return parsed.filter((item) => item && typeof item === "object");
      }
      const records = parsed.conflicts || parsed.matches || parsed.results || [];
      return Array.isArray(records) ? records.filter((item) => item && typeof item === "object") : [];
    } catch (_error) {
      return [];
    }
  }

  function extractJsonCandidate(text) {
    let value = String(text || "").trim();
    const fenced = value.match(/```(?:json)?\s*([\s\S]*?)```/i);
    if (fenced) {
      value = fenced[1].trim();
    }
    if (value.startsWith("{") || value.startsWith("[")) {
      return value;
    }
    const objectStart = value.indexOf("{");
    const arrayStart = value.indexOf("[");
    const starts = [objectStart, arrayStart].filter((index) => index >= 0);
    if (starts.length === 0) {
      return "";
    }
    const start = Math.min(...starts);
    const end = Math.max(value.lastIndexOf("}"), value.lastIndexOf("]"));
    return end > start ? value.slice(start, end + 1) : "";
  }

  function findManualEvidencePc(record, pcMembers) {
    const uid = String(record.uid || record.pc_uid || record.reviewer_uid || "").trim();
    if (uid) {
      const byUid = pcMembers.find((pc) => String(pc.uid || "") === uid);
      if (byUid) {
        return byUid;
      }
    }
    const name = String(record.reviewer_name || record.reviewer || record.pc_name || record.name || record.matchedName || "").trim();
    if (!name) {
      return null;
    }
    const normalized = searchableText(name);
    return pcMembers.find((pc) => searchableText(pc.name) === normalized)
      || pcMembers.find((pc) => nameAppearsInText(pc.name, normalized));
  }

  function manualRecordToReasons(record, pc) {
    const evidence = Array.isArray(record.evidence) && record.evidence.length > 0
      ? record.evidence
      : [record];
    const recordCategory = normalizeConflictCategory(record.conflict_category || record.conflictCategory || record.category || record.conflict_type);
    return evidence.map((item) => ({
      type: normalizeManualConflictType(item.type || item.conflict_category || item.conflict_type || recordCategory || record.conflict_type),
      conflictCategory: normalizeConflictCategory(item.conflict_category || item.conflictCategory || item.category || recordCategory),
      source: normalizeManualSource(item.source || record.source),
      confidence: boundedConfidence(item.confidence ?? record.confidence, 0.96),
      authorName: item.paper_author || item.authorName || item.author_name || record.paper_author || record.authorName || record.author_name || "人工/Agent 输入",
      matchedName: item.matched_reviewer_author || item.matchedName || item.reviewer_author || record.reviewer_name || record.reviewer || pc.name,
      title: item.title || item.evidence_title || item.paper_title || record.evidence_title || record.title || "User-provided conflict evidence",
      year: item.year || record.year || new Date().getFullYear(),
      venue: item.venue || record.venue || "",
      url: item.url || item.source_url || record.url || record.source_url || ""
    }));
  }

  function normalizeManualConflictType(value) {
    const text = String(value || "").toLowerCase();
    if (/recent|coauthor|co-author|collaborator|共同|合著/.test(text)) {
      return "coauthor";
    }
    if (/institution|institutional|affiliation|same\s+org|同机构|单位/.test(text)) {
      return "institution";
    }
    if (/advisor|advisee|supervis/.test(text)) {
      return "advisor";
    }
    if (/personal/.test(text)) {
      return "personal";
    }
    return "manual";
  }

  function normalizeConflictCategory(value) {
    const text = String(value || "").trim().toLowerCase().replace(/[_-]+/g, " ");
    if (!text) {
      return "";
    }
    if (/^no conflict$|^none$/.test(text)) {
      return "No Conflict";
    }
    if (/recent|coauthor|co author|collaborator|collaboration|共同|合著/.test(text)) {
      return "Recent Collaborator";
    }
    if (/institution|institutional|affiliation|same org|同机构|单位/.test(text)) {
      return "Institutional";
    }
    if (/advisor|advisee|supervis/.test(text)) {
      return "Advisor/Advisee";
    }
    if (/personal|family|friend|close relation/.test(text)) {
      return "Personal";
    }
    return "Other";
  }

  function normalizeManualSource(value) {
    const text = String(value || "").toLowerCase();
    if (text === "web" || text.includes("web search")) {
      return "web";
    }
    if (text.includes("dblp")) {
      return "dblp";
    }
    if (text.includes("openalex")) {
      return "openAlex";
    }
    if (text.includes("semantic")) {
      return "semanticScholar";
    }
    if (text.includes("scholar")) {
      return "googleScholar";
    }
    if (text.includes("hotcrp")) {
      return "hotcrp";
    }
    if (text.includes("acm")) {
      return "acm";
    }
    if (text.includes("ieee")) {
      return "ieee";
    }
    if (text.includes("arxiv")) {
      return "arxiv";
    }
    if (text.includes("crossref")) {
      return "crossref";
    }
    if (text.includes("orcid")) {
      return "orcid";
    }
    if (text.includes("home")) {
      return "homepage";
    }
    if (text.includes("institution")) {
      return "institution";
    }
    return "manual";
  }

  function boundedConfidence(value, fallback) {
    const number = Number(value);
    if (!Number.isFinite(number)) {
      return fallback;
    }
    return Math.max(0, Math.min(1, number));
  }

  function mergeResults(existing, incoming) {
    if (!existing || !existing.matches) {
      return incoming;
    }
    const byUid = new Map(existing.matches.map((match) => [String(match.uid), cloneMatch(match)]));
    for (const match of incoming.matches || []) {
      const key = String(match.uid);
      const current = byUid.get(key);
      if (!current) {
        byUid.set(key, cloneMatch(match));
        continue;
      }
      for (const reason of match.reasons || []) {
        const reasonKey = reasonFingerprint(reason);
        if (!current.reasons.some((item) => reasonFingerprint(item) === reasonKey)) {
          current.reasons.push(reason);
        }
      }
      current.scholarLinks = [...(current.scholarLinks || []), ...(match.scholarLinks || [])].slice(0, 3);
      current.confidence = Math.max(current.confidence || 0, match.confidence || 0);
      current.autoCheck = current.autoCheck || match.autoCheck;
      current.conflictCategory = current.conflictCategory || match.conflictCategory;
    }
    const matches = [...byUid.values()].sort((a, b) => (b.confidence || 0) - (a.confidence || 0) || a.name.localeCompare(b.name));
    return {
      matches,
      authorProfiles: [...(existing.authorProfiles || []), ...(incoming.authorProfiles || [])],
      warnings: [...(existing.warnings || []), ...(incoming.warnings || [])],
      stats: statsForMatches(matches, extractAuthors(), extractPcMembers())
    };
  }

  function cloneMatch(match) {
    return {
      ...match,
      conflictCategory: match.conflictCategory || "",
      reasons: [...(match.reasons || [])],
      scholarLinks: [...(match.scholarLinks || [])]
    };
  }

  function reasonFingerprint(reason) {
    return [reason.type, reason.conflictCategory, reason.source, reason.authorName, reason.matchedName, reason.title, reason.year].join("|");
  }

  function statsForMatches(matches, authors, pcMembers) {
    const institutionUids = new Set();
    const coauthorUids = new Set();
    const advisorUids = new Set();
    const personalUids = new Set();
    const otherUids = new Set();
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
        } else if (reason.type === "advisor") {
          advisorUids.add(String(match.uid));
        } else if (reason.type === "personal") {
          personalUids.add(String(match.uid));
        } else {
          otherUids.add(String(match.uid));
        }
      }
    }
    return {
      paperAuthors: authors.length,
      pcMembers: pcMembers.length,
      matches: matches.length,
      autoCheck,
      institutionMatches: institutionUids.size,
      coauthorMatches: coauthorUids.size,
      advisorMatches: advisorUids.size,
      personalMatches: personalUids.size,
      otherMatches: otherUids.size
    };
  }

  function nameAppearsInText(name, normalizedText) {
    const tokens = nameTokens(name);
    if (tokens.length === 0 || !normalizedText) {
      return false;
    }
    const pattern = `(?:^|[^a-z0-9])${tokens.map(escapeRegex).join("[^a-z0-9]+")}(?=$|[^a-z0-9])`;
    return new RegExp(pattern, "i").test(normalizedText);
  }

  function searchableText(text) {
    return String(text || "")
      .normalize("NFD")
      .replace(/[\u0300-\u036f]/g, "")
      .toLowerCase();
  }

  function nameTokens(name) {
    let text = cleanPcName(name).toLowerCase();
    if (text.includes(",")) {
      const parts = text.split(",").map((part) => part.trim()).filter(Boolean);
      if (parts.length >= 2) {
        text = `${parts.slice(1).join(" ")} ${parts[0]}`;
      }
    }
    return searchableText(text).match(/[a-z0-9]+/g) || [];
  }

  function escapeRegex(value) {
    return String(value).replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  }

  function extractPaperId() {
    const form = document.querySelector("#f-paper");
    if (form && form.getAttribute("data-pid")) {
      return form.getAttribute("data-pid");
    }
    const params = new URLSearchParams(location.search);
    if (params.get("p")) {
      return params.get("p");
    }
    const pathMatch = location.pathname.match(/\/paper\/(\d+)(?:\/|$)/);
    return pathMatch ? pathMatch[1] : "new";
  }

  function extractAuthors() {
    const authors = [];
    const form = document.querySelector("#f-paper") || document;
    for (let i = 1; i <= 200; ++i) {
      const name = valueOf(form, `authors:${i}:name`);
      const email = valueOf(form, `authors:${i}:email`);
      const affiliation = valueOf(form, `authors:${i}:affiliation`);
      if (!name && !email && !affiliation) {
        if (i > 8) {
          break;
        }
        continue;
      }
      if (name) {
        authors.push({name, email, affiliation});
      }
    }
    if (authors.length === 0) {
      for (const row of document.querySelectorAll(".author-entry")) {
        const name = row.querySelector(".editable-author-name")?.value || "";
        const email = row.querySelector(".editable-author-email")?.value || "";
        const affiliation = row.querySelector(".editable-author-affiliation")?.value || "";
        if (name) {
          authors.push({name, email, affiliation});
        }
      }
    }
    return authors;
  }

  function valueOf(root, name) {
    const element = root.querySelector(`[name="${cssEscape(name)}"]`);
    return element ? String(element.value || "").trim() : "";
  }

  function extractPcMembers() {
    const seen = new Set();
    const pcMembers = [];
    for (const control of document.querySelectorAll("[name^='pcconf:']")) {
      const name = control.getAttribute("name") || "";
      const uid = name.substring("pcconf:".length);
      if (!uid || seen.has(uid) || control.disabled || control.type === "hidden") {
        continue;
      }
      seen.add(uid);
      const row = control.closest(".ctelt") || control.closest("li") || control.closest("label") || control.parentElement;
      const label = row?.querySelector(`label[for="${cssEscape(name)}"]`) || control.closest("label") || row?.querySelector("label");
      const affiliation = textOf(row?.querySelector(".pcconfaff"));
      let pcName = textOf(label || row).replace(affiliation, "").replace(/\s+/g, " ").trim();
      pcName = pcName.replace(/^(?:checked|unchecked)\s*/i, "").replace(/\s+Potential conflict.*$/i, "").trim();
      pcName = cleanPcName(pcName);
      if (!pcName) {
        pcName = `PC ${uid}`;
      }
      pcMembers.push({
        uid,
        name: pcName,
        affiliation,
        controlType: control.tagName.toLowerCase(),
        checked: isControlConflicted(control)
      });
    }
    return pcMembers;
  }

  function isControlConflicted(control) {
    if (control.matches("input[type='checkbox']")) {
      return control.checked;
    }
    if (control.matches("select")) {
      return control.value && control.value !== "0";
    }
    return false;
  }

  function applyMatches(matches) {
    let checked = 0;
    let confirmed = 0;
    for (const match of matches) {
      const control = document.querySelector(`[name="pcconf:${cssEscape(String(match.uid))}"]`);
      if (!control || control.disabled) {
        continue;
      }
      ++confirmed;
      const changed = setConflictControl(control, preferredConflictType(match));
      markPcRow(match, isControlConflicted(control) ? "checked" : "candidate");
      if (changed) {
        ++checked;
      }
    }
    setStatus(`已确认 ${confirmed} 个高置信候选，实际改动 ${checked} 个`);
    const clear = document.querySelector(`#${PANEL_ID} [data-action='clear']`);
    if (clear) {
      clear.disabled = false;
    }
  }

  function preferredConflictType(match) {
    const category = normalizeConflictCategory(match.conflictCategory || "");
    if (category) {
      return category;
    }
    for (const reason of match.reasons || []) {
      const reasonCategory = normalizeConflictCategory(reason.conflictCategory || "");
      if (reasonCategory) {
        return reasonCategory;
      }
    }
    const reasonTypes = new Set((match.reasons || []).map((reason) => reason.type));
    if (reasonTypes.has("coauthor")) {
      return "Recent Collaborator";
    }
    if (reasonTypes.has("institution")) {
      return "Institutional";
    }
    if (reasonTypes.has("advisor")) {
      return "Advisor/Advisee";
    }
    if (reasonTypes.has("personal")) {
      return "Personal";
    }
    return "Other";
  }

  function setConflictControl(control, conflictType) {
    const before = control.matches("input[type='checkbox']") ? control.checked : control.value;
    if (control.matches("input[type='checkbox']")) {
      control.checked = true;
    } else if (control.matches("select")) {
      const option = conflictOption(control, conflictType);
      if (option) {
        control.value = option.value;
      }
    }
    control.dispatchEvent(new Event("input", {bubbles: true}));
    control.dispatchEvent(new Event("change", {bubbles: true}));
    const after = control.matches("input[type='checkbox']") ? control.checked : control.value;
    return before !== after;
  }

  function conflictOption(control, conflictType) {
    const options = [...control.options].filter((opt) => opt.value !== "0");
    const rules = conflictType === "No Conflict"
      ? [/no conflict|none/i]
      : conflictType === "Institutional"
      ? [/institution|affiliation/i, /conflict/i, /other/i]
      : conflictType === "Recent Collaborator"
        ? [/recent collaborator|collaborator/i, /conflict/i, /other/i]
        : conflictType === "Advisor/Advisee"
          ? [/advisor|advisee|supervisor/i, /conflict/i, /other/i]
          : conflictType === "Personal"
            ? [/personal/i, /conflict/i, /other/i]
            : [/other/i, /conflict/i, /recent collaborator|collaborator/i, /institution/i];
    for (const rule of rules) {
      const option = options.find((opt) => rule.test(opt.textContent || ""));
      if (option) {
        return option;
      }
    }
    return options[0] || null;
  }

  function markPcRow(match, state) {
    const control = document.querySelector(`[name="pcconf:${cssEscape(String(match.uid))}"]`);
    const row = control?.closest(".ctelt") || control?.closest("li") || control?.closest("label");
    if (!row) {
      return;
    }
    row.classList.add("hch-row-mark", state === "checked" ? "hch-row-checked" : "hch-row-candidate");
    let badge = row.querySelector(".hch-badge");
    if (!badge) {
      badge = document.createElement("span");
      row.appendChild(badge);
    }
    badge.className = "hch-badge hch-evidence-trigger";
    configureEvidenceTrigger(badge, match, `${Math.round(match.confidence * 100)}% 外部证据`);
  }

  function renderEvidencePopover(match) {
    const popover = document.createElement("div");
    popover.className = "hch-evidence-card";
    const title = document.createElement("strong");
    title.className = "hch-evidence-title";
    title.textContent = `${match.name} 的证据`;
    popover.appendChild(title);

    const subtitle = document.createElement("div");
    subtitle.className = "hch-evidence-summary";
    subtitle.textContent = `${Math.round((match.confidence || 0) * 100)}% 置信度；${(match.reasons || []).length} 条外部证据`;
    popover.appendChild(subtitle);

    const list = document.createElement("div");
    list.className = "hch-evidence-list";
    for (const reason of (match.reasons || []).slice(0, 8)) {
      const item = document.createElement("div");
      item.className = "hch-evidence-item";
      const source = document.createElement("div");
      source.className = "hch-evidence-source";
      source.textContent = [
        evidenceTypeLabel(reason),
        sourceLabel(reason.source),
        reason.year || "未知年份",
        reason.venue || ""
      ].filter(Boolean).join(" · ");
      const link = document.createElement(reason.url ? "a" : "span");
      link.className = "hch-evidence-paper";
      link.textContent = reason.title || "Untitled evidence";
      if (reason.url) {
        link.href = reason.url;
        link.target = "_blank";
        link.rel = "noopener noreferrer";
      }
      const detail = document.createElement("div");
      detail.className = "hch-evidence-detail";
      detail.textContent = evidenceDetailText(reason);
      item.append(source, link, detail);
      list.appendChild(item);
    }
    popover.appendChild(list);

    if ((match.reasons || []).length > 8) {
      const more = document.createElement("div");
      more.className = "hch-evidence-more";
      more.textContent = `另有 ${match.reasons.length - 8} 条证据未显示。`;
      popover.appendChild(more);
    }

    if (match.scholarLinks && match.scholarLinks.length) {
      const links = document.createElement("div");
      links.className = "hch-evidence-links";
      for (const scholarLink of match.scholarLinks.slice(0, 3)) {
        const a = document.createElement("a");
        a.href = scholarLink.url;
        a.textContent = scholarLink.label || "Google Scholar 核验";
        a.target = "_blank";
        a.rel = "noopener noreferrer";
        links.appendChild(a);
      }
      popover.appendChild(links);
    }
    return popover;
  }

  function evidenceTypeLabel(reason) {
    if (reason && reason.strictProfile) {
      return "历史合作者候选";
    }
    return {
      coauthor: "共同论文",
      institution: "同机构",
      advisor: "导师/学生",
      personal: "个人关系",
      manual: "人工证据"
    }[reason.type] || "外部证据";
  }

  function evidenceDetailText(reason) {
    if (reason.type === "coauthor") {
      if (reason.strictProfile) {
        return `HotCRP 作者 ${reason.authorName || "未知作者"} 的已核验作者画像中出现 PC/reviewer ${reason.matchedName || "未知成员"}；此类证据只作为候选提示。`;
      }
      return `HotCRP 作者 ${reason.authorName || "未知作者"} 与 PC/reviewer ${reason.matchedName || "未知成员"} 出现在同一篇论文作者列表中。`;
    }
    if (reason.type === "institution") {
      return `HotCRP 作者 ${reason.authorName || "未知作者"} 与 PC/reviewer ${reason.matchedName || "未知成员"} 机构匹配。`;
    }
    return `${reason.authorName || "证据"} ↔ ${reason.matchedName || "PC/reviewer"}`;
  }

  function createEvidenceTrigger(match, options = {}) {
    const trigger = document.createElement("span");
    trigger.className = options.className || "hch-evidence-trigger";
    configureEvidenceTrigger(trigger, match, options.label || "外部证据");
    return trigger;
  }

  function configureEvidenceTrigger(trigger, match, label) {
    trigger.textContent = label;
    trigger.tabIndex = 0;
    trigger.setAttribute("role", "button");
    trigger.setAttribute("aria-haspopup", "dialog");
    trigger.setAttribute("aria-label", `查看 ${match.name} 的外部冲突证据`);
    trigger.dataset.hchEvidenceId = registerEvidenceMatch(match);
  }

  function registerEvidenceMatch(match) {
    const evidenceId = `e${nextEvidenceId++}`;
    evidenceById.set(evidenceId, cloneMatch(match));
    return evidenceId;
  }

  function installEvidenceHover() {
    if (evidenceListenersInstalled) {
      return;
    }
    evidenceListenersInstalled = true;
    document.addEventListener("mouseover", (event) => {
      const trigger = closestEvidenceTrigger(event.target);
      if (trigger) {
        showEvidencePopover(trigger);
      }
    });
    document.addEventListener("mouseout", (event) => {
      const trigger = closestEvidenceTrigger(event.target);
      if (!trigger || trigger.contains(event.relatedTarget) || evidencePopoverContains(event.relatedTarget)) {
        return;
      }
      scheduleHideEvidencePopover();
    });
    document.addEventListener("focusin", (event) => {
      const trigger = closestEvidenceTrigger(event.target);
      if (trigger) {
        showEvidencePopover(trigger);
      } else if (evidencePopoverContains(event.target)) {
        cancelHideEvidencePopover();
      }
    });
    document.addEventListener("focusout", (event) => {
      if (closestEvidenceTrigger(event.target) || evidencePopoverContains(event.target)) {
        if (!closestEvidenceTrigger(event.relatedTarget) && !evidencePopoverContains(event.relatedTarget)) {
          scheduleHideEvidencePopover();
        }
      }
    });
    document.addEventListener("click", (event) => {
      const trigger = closestEvidenceTrigger(event.target);
      if (trigger) {
        event.preventDefault();
        event.stopPropagation();
        showEvidencePopover(trigger);
      }
    });
    document.addEventListener("keydown", (event) => {
      if (event.key === "Escape") {
        hideEvidencePopover();
        return;
      }
      const trigger = closestEvidenceTrigger(event.target);
      if (trigger && (event.key === "Enter" || event.key === " ")) {
        event.preventDefault();
        showEvidencePopover(trigger);
      }
    });
    window.addEventListener("resize", repositionActiveEvidencePopover);
    window.addEventListener("scroll", repositionActiveEvidencePopover, true);
  }

  function closestEvidenceTrigger(target) {
    return target && target.closest ? target.closest("[data-hch-evidence-id]") : null;
  }

  function showEvidencePopover(trigger) {
    const match = evidenceById.get(trigger.dataset.hchEvidenceId);
    if (!match) {
      return;
    }
    cancelHideEvidencePopover();
    activeEvidenceTrigger = trigger;
    const popover = ensureEvidencePopover();
    popover.textContent = "";
    popover.appendChild(renderEvidencePopover(match));
    popover.hidden = false;
    positionEvidencePopover(trigger, popover);
  }

  function ensureEvidencePopover() {
    let popover = document.getElementById(EVIDENCE_POPOVER_ID);
    if (popover) {
      return popover;
    }
    popover = document.createElement("div");
    popover.id = EVIDENCE_POPOVER_ID;
    popover.className = "hch-evidence-popover";
    popover.hidden = true;
    popover.addEventListener("mouseenter", cancelHideEvidencePopover);
    popover.addEventListener("mouseleave", scheduleHideEvidencePopover);
    popover.addEventListener("focusin", cancelHideEvidencePopover);
    popover.addEventListener("focusout", (event) => {
      if (!evidencePopoverContains(event.relatedTarget) && !closestEvidenceTrigger(event.relatedTarget)) {
        scheduleHideEvidencePopover();
      }
    });
    document.body.appendChild(popover);
    return popover;
  }

  function positionEvidencePopover(trigger, popover) {
    popover.style.visibility = "hidden";
    popover.style.left = "0px";
    popover.style.top = "0px";
    const margin = 8;
    const rect = trigger.getBoundingClientRect();
    const width = popover.offsetWidth;
    const height = popover.offsetHeight;
    let left = rect.left;
    let top = rect.bottom + margin;
    if (left + width > window.innerWidth - margin) {
      left = window.innerWidth - width - margin;
    }
    if (top + height > window.innerHeight - margin && rect.top > height + margin) {
      top = rect.top - height - margin;
    }
    popover.style.left = `${Math.max(margin, Math.round(left))}px`;
    popover.style.top = `${Math.max(margin, Math.round(top))}px`;
    popover.style.visibility = "";
  }

  function repositionActiveEvidencePopover() {
    const popover = document.getElementById(EVIDENCE_POPOVER_ID);
    if (!popover || popover.hidden || !activeEvidenceTrigger || !activeEvidenceTrigger.isConnected) {
      hideEvidencePopover();
      return;
    }
    positionEvidencePopover(activeEvidenceTrigger, popover);
  }

  function evidencePopoverContains(target) {
    const popover = document.getElementById(EVIDENCE_POPOVER_ID);
    return !!(popover && target && popover.contains(target));
  }

  function scheduleHideEvidencePopover() {
    clearTimeout(hideEvidenceTimer);
    hideEvidenceTimer = setTimeout(hideEvidencePopover, 180);
  }

  function cancelHideEvidencePopover() {
    clearTimeout(hideEvidenceTimer);
  }

  function hideEvidencePopover() {
    clearTimeout(hideEvidenceTimer);
    activeEvidenceTrigger = null;
    const popover = document.getElementById(EVIDENCE_POPOVER_ID);
    if (popover) {
      popover.hidden = true;
      popover.textContent = "";
    }
  }

  function clearMarks() {
    hideEvidencePopover();
    for (const row of document.querySelectorAll(".hch-row-mark")) {
      row.classList.remove("hch-row-mark", "hch-row-checked", "hch-row-candidate");
    }
    for (const badge of document.querySelectorAll(".hch-badge")) {
      badge.remove();
    }
  }

  function resetProgressLog() {
    const log = document.querySelector(`#${PANEL_ID} [data-role='log']`);
    if (!log) {
      return;
    }
    log.hidden = false;
    log.textContent = "";
  }

  function appendProgress(message, detail = "", at = "") {
    const log = document.querySelector(`#${PANEL_ID} [data-role='log']`);
    if (!log) {
      return;
    }
    log.hidden = false;
    const row = document.createElement("div");
    row.className = "hch-log-row";
    const time = document.createElement("span");
    time.className = "hch-log-time";
    time.textContent = at || new Date().toLocaleTimeString();
    const body = document.createElement("span");
    body.className = "hch-log-body";
    body.textContent = detail ? `${message} - ${detail}` : message;
    row.append(time, body);
    log.appendChild(row);
    while (log.children.length > 80) {
      log.firstElementChild.remove();
    }
    log.scrollTop = log.scrollHeight;
  }

  function renderResults(result) {
    const container = document.querySelector(`#${PANEL_ID} [data-role='results']`);
    if (!container) {
      return;
    }
    hideEvidencePopover();
    evidenceById.clear();
    container.textContent = "";
    const summary = document.createElement("div");
    summary.className = "hch-counts";
    const stats = result.stats || {};
    summary.textContent = [
      `作者 ${stats.paperAuthors ?? "?"} 个`,
      `PC ${stats.pcMembers ?? "?"} 个`,
      `同机构 ${stats.institutionMatches ?? 0} 个`,
      `共同论文 ${stats.coauthorMatches ?? 0} 个`,
      `待确认勾选 ${stats.autoCheck ?? result.matches.filter((match) => match.autoCheck).length} 个`
    ].join("；");
    container.appendChild(summary);

    const apply = document.querySelector(`#${PANEL_ID} [data-action='apply']`);
    const clear = document.querySelector(`#${PANEL_ID} [data-action='clear']`);
    if (apply) {
      apply.disabled = result.matches.filter((match) => match.autoCheck).length === 0;
    }
    if (clear) {
      clear.disabled = false;
    }

    if (result.warnings && result.warnings.length) {
      const warnings = document.createElement("details");
      warnings.className = "hch-warnings";
      warnings.innerHTML = "<summary>数据源提示</summary>";
      const list = document.createElement("ul");
      for (const warning of result.warnings.slice(0, 12)) {
        const item = document.createElement("li");
        item.textContent = warning;
        list.appendChild(item);
      }
      warnings.appendChild(list);
      container.appendChild(warnings);
    }

    if (result.matches.length === 0) {
      const empty = document.createElement("p");
      empty.className = "hch-empty";
      empty.textContent = "没有发现达到阈值的同机构或共同论文证据。";
      container.appendChild(empty);
      return;
    }

    for (const match of result.matches) {
      container.appendChild(renderMatch(match));
      markPcRow(match, "candidate");
    }
  }

  function renderMatch(match) {
    const item = document.createElement("article");
    item.className = `hch-match ${match.autoCheck ? "hch-auto" : ""}`;
    const head = document.createElement("div");
    head.className = "hch-match-head";
    const title = document.createElement("strong");
    title.textContent = match.name;
    const confidence = document.createElement("span");
    confidence.textContent = `${Math.round(match.confidence * 100)}% ${match.autoCheck ? "待确认" : "候选"}`;
    const meta = document.createElement("span");
    meta.className = "hch-match-meta";
    meta.append(confidence, createEvidenceTrigger(match, {
      label: "外部证据",
      className: "hch-inline-evidence hch-evidence-trigger"
    }));
    head.append(title, meta);
    item.appendChild(head);

    const list = document.createElement("ul");
    for (const reason of match.reasons.slice(0, 4)) {
      const li = document.createElement("li");
      const a = document.createElement(reason.url ? "a" : "span");
      a.textContent = `${evidenceTypeLabel(reason)} · ${sourceLabel(reason.source)} · ${reason.year || ""} · ${reason.title}`;
      if (reason.url) {
        a.href = reason.url;
        a.target = "_blank";
        a.rel = "noopener noreferrer";
      }
      li.appendChild(a);
      const detail = document.createElement("span");
      detail.className = "hch-reason-detail";
      detail.textContent = ` ${reason.authorName} ↔ ${reason.matchedName}`;
      li.appendChild(detail);
      list.appendChild(li);
    }
    item.appendChild(list);

    if (match.scholarLinks && match.scholarLinks.length) {
      const links = document.createElement("div");
      links.className = "hch-scholar-links";
      for (const link of match.scholarLinks.slice(0, 2)) {
        const a = document.createElement("a");
        a.href = link.url;
        a.textContent = "Google Scholar 核验";
        a.target = "_blank";
        a.rel = "noopener noreferrer";
        links.appendChild(a);
      }
      item.appendChild(links);
    }
    return item;
  }

  function renderError(error) {
    const container = document.querySelector(`#${PANEL_ID} [data-role='results']`);
    if (!container) {
      return;
    }
    container.textContent = "";
    const box = document.createElement("div");
    box.className = "hch-error";
    box.textContent = error && error.message ? error.message : String(error);
    container.appendChild(box);
  }

  function setStatus(text) {
    const status = document.querySelector(`#${PANEL_ID} [data-role='status']`);
    if (status) {
      status.textContent = text;
    }
  }

  function setBusy(busy) {
    const panel = document.getElementById(PANEL_ID);
    if (!panel) {
      return;
    }
    panel.classList.toggle("hch-busy", busy);
    const scan = panel.querySelector("[data-action='scan']");
    if (scan) {
      scan.disabled = busy;
    }
  }

  function sendMessage(message) {
    return new Promise((resolve, reject) => {
      chrome.runtime.sendMessage(message, (response) => {
        const error = chrome.runtime.lastError;
        if (error) {
          reject(new Error(error.message));
        } else {
          resolve(response);
        }
      });
    });
  }

  function sourceLabel(source) {
    return {
      semanticScholar: "Semantic Scholar",
      dblp: "DBLP",
      openAlex: "OpenAlex",
      googleScholar: "Google Scholar",
      hotcrp: "HotCRP",
      web: "Web",
      acm: "ACM",
      ieee: "IEEE",
      arxiv: "arXiv",
      crossref: "Crossref",
      orcid: "ORCID",
      homepage: "作者主页",
      institution: "机构页面",
      manual: "人工输入"
    }[source] || source;
  }

  function cleanPcName(name) {
    return String(name || "")
      .replace(/^\d+_+/, "")
      .replace(/\s+[A-Z]$/, "")
      .replace(/\s+/g, " ")
      .trim();
  }

  function textOf(element) {
    return element ? String(element.textContent || "").replace(/\s+/g, " ").trim() : "";
  }

  function cssEscape(value) {
    if (window.CSS && CSS.escape) {
      return CSS.escape(value);
    }
    return String(value).replace(/["\\]/g, "\\$&");
  }

  function hasEditableConflictControls() {
    return [...document.querySelectorAll("[name^='pcconf:']")]
      .some((control) => !control.disabled && control.type !== "hidden");
  }

  function hasAuthorInputs() {
    return !!document.querySelector("fieldset[name='authors'] [name^='authors:'], .author-entry .editable-author-name");
  }

  function isHotcrpPaperUrl() {
    return /(^|\.)hotcrp\.com$/i.test(location.hostname)
      && /\/paper\/(?:new|\d+)(?:\/|$)/.test(location.pathname);
  }

  function pageState() {
    const hasConflicts = hasEditableConflictControls();
    const hasAuthors = hasAuthorInputs();
    if (hasConflicts && hasAuthors) {
      return {
        canScan: true,
        status: "就绪",
        message: "复制作者和 PC/reviewer 信息交给你的 agent 或人工流程核验；把 JSON 结果粘贴回来解析，确认后才写入 HotCRP conflict 值。"
      };
    }
    const reasons = [];
    if (!hasConflicts) {
      reasons.push("没有找到可编辑的 PC conflict 控件");
    }
    if (!hasAuthors) {
      reasons.push("没有找到可编辑作者字段");
    }
    return {
      canScan: false,
      status: "需要编辑模式",
      message: `${reasons.join("；")}。这个扩展只能在 HotCRP 论文编辑页勾选冲突；当前页通常是只读查看页。`
    };
  }

  function panelHost(state) {
    if (state.canScan) {
      const pcField = document.querySelector("#pc_conflicts") || document.querySelector("[name^='pcconf:']");
      return pcField?.closest("fieldset") || pcField?.closest(".papev") || pcField?.parentElement || null;
    }
    return document.querySelector("main")
      || document.querySelector("#body")
      || document.querySelector(".body")
      || document.body;
  }

  function renderDiagnostic(state) {
    const container = document.querySelector(`#${PANEL_ID} [data-role='results']`);
    if (!container) {
      return;
    }
    container.textContent = "";
    const box = document.createElement("div");
    box.className = "hch-diagnostic";
    const p = document.createElement("p");
    p.textContent = state.message;
    const link = document.createElement("a");
    link.href = editModeUrl();
    link.textContent = "打开编辑模式后再运行扫描";
    box.append(p, link);
    container.appendChild(box);
  }

  function openEditMode() {
    location.assign(editModeUrl());
  }

  function editModeUrl() {
    const url = new URL(location.href);
    url.searchParams.set("m", "edit");
    return url.toString();
  }

  if (window.__HCH_TEST__) {
    window.__hotcrpConflictHelperTest = {
      extractAuthors,
      extractPcMembers,
      applyMatches,
      preferredConflictType,
      setConflictControl,
      clearMarks,
      manualEvidenceToResult,
      nameAppearsInText,
      formatConflictCheckContextForCopy,
      structuredManualEvidenceToMatches,
      evidenceDetailText,
      panelActionHtml
    };
  }
}());
