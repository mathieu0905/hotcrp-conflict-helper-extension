"use strict";

const formControls = {};

document.addEventListener("DOMContentLoaded", async () => {
  for (const element of document.querySelectorAll("input[name]")) {
    formControls[element.name] = element;
    element.addEventListener("change", save);
    element.addEventListener("input", save);
  }
  const settings = await chrome.runtime.sendMessage({type: "hch:getSettings"});
  fill(settings);
});

function fill(settings) {
  formControls.yearsBack.value = settings.yearsBack;
  formControls.maxPapersPerAuthor.value = settings.maxPapersPerAuthor;
  formControls.confidenceToCheck.value = settings.confidenceToCheck;
  formControls.authorConcurrency.value = settings.authorConcurrency;
  formControls.semanticScholarApiKey.value = settings.semanticScholarApiKey || "";
  formControls.semanticScholar.checked = settings.sources.semanticScholar;
  formControls.dblp.checked = settings.sources.dblp;
  formControls.dblpAuthorSearch.checked = settings.sources.dblpAuthorSearch;
  formControls.openAlex.checked = settings.sources.openAlex;
  formControls.googleScholarLinks.checked = settings.sources.googleScholarLinks;
}

let saveTimer = null;
function save() {
  clearTimeout(saveTimer);
  saveTimer = setTimeout(async () => {
    const settings = {
      yearsBack: Number(formControls.yearsBack.value),
      maxPapersPerAuthor: Number(formControls.maxPapersPerAuthor.value),
      confidenceToCheck: Number(formControls.confidenceToCheck.value),
      authorConcurrency: Number(formControls.authorConcurrency.value),
      semanticScholarApiKey: formControls.semanticScholarApiKey.value.trim(),
      autoCheck: true,
      sources: {
        semanticScholar: formControls.semanticScholar.checked,
        dblp: formControls.dblp.checked,
        dblpAuthorSearch: formControls.dblpAuthorSearch.checked,
        openAlex: formControls.openAlex.checked,
        googleScholarLinks: formControls.googleScholarLinks.checked
      }
    };
    await chrome.runtime.sendMessage({type: "hch:saveSettings", settings});
    const status = document.getElementById("status");
    status.textContent = "已保存";
    setTimeout(() => {
      if (status.textContent === "已保存") {
        status.textContent = "";
      }
    }, 1200);
  }, 150);
}
