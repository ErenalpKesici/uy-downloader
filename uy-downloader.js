(async () => {
  if (window.__UYAP_DOWNLOADER_RUNNING__) {
    console.warn("Already running. To force reset: window.__UYAP_DOWNLOADER_RUNNING__ = false");
    return;
  }

  window.__UYAP_DOWNLOADER_RUNNING__ = true;

  const CFG = {
    minDelayMs: 4000,
    maxDelayMs: 9000,
    expandDelayMinMs: 1000,
    expandDelayMaxMs: 2200,
    longBreakEvery: 20,
    longBreakMinMs: 30000,
    longBreakMaxMs: 80000,
    stateKey: "UYAP_RECURSIVE_DOWNLOAD_STATE_FAST_V1",
    // "evrak bulunamadı" bounce handling:
    maxNotFoundAttempts: 1,      // 1 = never re-click an evrak that bounced us; 2 = allow one retry
    maxRecoveries: 15,           // stop the run if UYAP keeps kicking us out this many times
    recoveryGridTimeoutMs: 30000,
    recoveryTreeTimeoutMs: 45000,
    afterDate: "",               // optional default cutoff date (e.g. "18/06/2026"); prompt asks on start
  };

  const SKIP_TERMS = [
  "teblig",
  "tebligat",
  "mazeret",
  "adres",
  "talimat",
  "mutemet",
  "yakalama",
  "makbuz",
  "vekalet"
];

function normalizeTR(s) {
  const map = {
    "ı": "i", "İ": "i", "I": "i",
    "ğ": "g", "Ğ": "g",
    "ü": "u", "Ü": "u",
    "ş": "s", "Ş": "s",
    "ö": "o", "Ö": "o",
    "ç": "c", "Ç": "c"
  };

  return String(s || "")
    .split("")
    .map(ch => map[ch] || ch)
    .join("")
    .toLowerCase()
    .normalize("NFD")
    .replace(/[\u0300-\u036f]/g, "");
}

function getSkipReason(label) {
  const normalizedLabel = normalizeTR(label);
  return SKIP_TERMS.find(term => normalizedLabel.includes(normalizeTR(term))) || null;
}

  const sleep = ms => new Promise(r => setTimeout(r, ms));
  const rand = (a, b) => Math.floor(a + Math.random() * (b - a + 1));
  const waitDownload = () => sleep(rand(CFG.minDelayMs, CFG.maxDelayMs));
  const waitExpand = () => sleep(rand(CFG.expandDelayMinMs, CFG.expandDelayMaxMs));
  const waitLong = () => sleep(rand(CFG.longBreakMinMs, CFG.longBreakMaxMs));

  let recoveries = 0;

  function loadState() {
    try {
      return JSON.parse(localStorage.getItem(CFG.stateKey)) || { done: {}, failed: [] };
    } catch {
      return { done: {}, failed: [] };
    }
  }

  function saveState(s) {
    localStorage.setItem(CFG.stateKey, JSON.stringify(s));
  }

  function visible(el) {
    if (!el) return false;
    const r = el.getBoundingClientRect();
    const cs = getComputedStyle(el);
    return r.width > 0 && r.height > 0 && cs.display !== "none" && cs.visibility !== "hidden";
  }

  function txt(el) {
    return (el?.textContent || "")
      .replace(/\s+/g, " ")
      .trim()
      .slice(0, 180);
  }

  function getNodeLabel(node) {
    return txt(node.querySelector(":scope > .dx-item")) ||
           node.getAttribute("aria-label") ||
           node.getAttribute("data-item-id") ||
           "evrak";
  }

  // Parse D/M/YYYY, D.M.YYYY, D-M-YYYY, or YYYY-MM-DD into a timezone-free "YYYY-MM-DD" string.
  function parseDateStr(str) {
    const s = String(str || "").trim();
    let y, m, d;
    let match = s.match(/^(\d{4})[./-](\d{1,2})[./-](\d{1,2})$/);
    if (match) {
      y = Number(match[1]);
      m = Number(match[2]);
      d = Number(match[3]);
    } else {
      match = s.match(/^(\d{1,2})[./-](\d{1,2})[./-](\d{4})$/);
      if (!match) return null;
      d = Number(match[1]);
      m = Number(match[2]);
      y = Number(match[3]);
    }
    if (y < 1900 || y > 2100 || m < 1 || m > 12 || d < 1 || d > 31) return null;
    const dt = new Date(Date.UTC(y, m - 1, d));
    if (dt.getUTCFullYear() !== y || dt.getUTCMonth() !== m - 1 || dt.getUTCDate() !== d) return null;
    return `${String(y).padStart(4, "0")}-${String(m).padStart(2, "0")}-${String(d).padStart(2, "0")}`;
  }

  function formatDateTR(iso) {
    if (!iso) return "";
    const [y, m, d] = iso.split("-");
    return `${d}/${m}/${y}`;
  }

  function getOwnNodeDate(node) {
    const title = node.querySelector(":scope > .dx-item div.w-100[title]")?.getAttribute("title") || "";
    const candidates = [
      title.match(/Sisteme Gönderildiği Tarih:\s*(\d{1,2}[./-]\d{1,2}[./-]\d{4})/)?.[1],
      title.match(/Onaylandığı Tarih:\s*(\d{1,2}[./-]\d{1,2}[./-]\d{4})/)?.[1],
      getNodeLabel(node).match(/\b(\d{1,2}[./-]\d{1,2}[./-]\d{4})\s*$/)?.[1],
    ];
    for (const raw of candidates) {
      const parsed = raw && parseDateStr(raw);
      if (parsed) return parsed;
    }
    return null;
  }

  // Attachments ("Ek 1 - ...") carry no date of their own; inherit from parent evrak.
  function getNodeDate(node) {
    let cur = node;
    while (cur) {
      const d = getOwnNodeDate(cur);
      if (d) return d;
      cur = cur.parentElement?.closest?.("li.dx-treeview-node") || null;
    }
    return null;
  }

  function askAfterDate() {
    let hint = "";
    while (true) {
      const raw = window.prompt(
        (hint ? hint + "\n\n" : "") +
        "Enter cutoff date (DD/MM/YYYY, DD.MM.YYYY, or YYYY-MM-DD).\n" +
        "Only files strictly AFTER this date will be downloaded.\n" +
        "Leave blank to download all dates, or Cancel to stop:",
        CFG.afterDate || ""
      );
      if (raw === null) return { cancelled: true, date: null };
      const trimmed = raw.trim();
      if (!trimmed) return { cancelled: false, date: null };
      const parsed = parseDateStr(trimmed);
      if (parsed) return { cancelled: false, date: parsed };
      hint = `Invalid date: "${trimmed}". Example: 18/06/2026`;
    }
  }

  // "Birim Evrak No" from the tooltip is stable across tree reloads;
  // data-item-id is positional and shifts when the tree is rebuilt.
  function getEvrakNo(node) {
    const el = node.querySelector(":scope > .dx-item div.w-100[title]");
    const m = (el?.getAttribute("title") || "").match(/Birim Evrak No:\s*(\S+)/);
    return m ? m[1] : null;
  }

  function getNodeKey(node) {
    const label = getNodeLabel(node);
    const no = getEvrakNo(node);
    if (no) return `no:${no} | ${label}`;
    // Attachments ("Ek 1 - ...") have no tooltip; anchor them to their parent evrak.
    const parent = node.parentElement?.closest?.("li.dx-treeview-node");
    const parentNo = parent ? getEvrakNo(parent) : null;
    if (parentNo) return `no:${parentNo}/ek | ${label}`;
    return getLegacyNodeKey(node);
  }

  // Old key format — still checked so progress saved by earlier runs is honored.
  function getLegacyNodeKey(node) {
    return [
      node.getAttribute("data-item-id") || "",
      node.getAttribute("aria-level") || "",
      node.getAttribute("aria-label") || "",
      getNodeLabel(node)
    ].join(" | ");
  }

  function getDirectDownloadButton(node) {
    return node.querySelector(
      ':scope > .dx-item div[role="button"][title="Evrak İndir"], ' +
      ':scope > .dx-item div[role="button"][aria-label="fe icon-download"], ' +
      ':scope > .dx-item .dx-button[title="Evrak İndir"]'
    );
  }

  function getDirectExpandButton(node) {
    return node.querySelector(":scope > .dx-item .dx-treeview-toggle-item-visibility");
  }

  function treePresent() {
    return !!document.querySelector('li.dx-treeview-node[role="treeitem"]');
  }

  function getSwalText() {
    const c = document.querySelector(".swal2-container");
    if (!c || !visible(c)) return "";
    const title = txt(c.querySelector(".swal2-title"));
    const body = txt(c.querySelector(".swal2-html-container"));
    return [title, body].filter(Boolean).join(" — ");
  }

  function dismissSwal() {
    const btn = document.querySelector(
      ".swal2-container .swal2-confirm, .swal2-container .swal2-close"
    );
    if (btn && visible(btn)) btn.click();
  }

  async function waitFor(fn, timeoutMs, stepMs = 500) {
    const t0 = Date.now();
    while (Date.now() - t0 < timeoutMs) {
      try {
        const v = fn();
        if (v) return v;
      } catch {}
      await sleep(stepMs);
    }
    return null;
  }

  function fatal(msg) {
    alert(msg);
    const err = new Error(msg);
    err.__fatal = true;
    return err;
  }

  function looksLoggedOut() {
    const body = document.body?.innerText || "";
    if (document.querySelector('input[type="password"]')) return true;
    if (/giriş yap|tekrar giriş|oturum.*(sonlandı|süresi|aç)/i.test(body) && !/Güvenli çıkış/i.test(body)) {
      return true;
    }
    return false;
  }

  function stopIfLoggedOut() {
    if (!looksLoggedOut()) return;
    alert(
      "UYAP oturumu düşmüş gibi görünüyor.\n\n" +
      "Tekrar giriş yapıp aynı evrak ağacına dön, sonra scripti yeniden çalıştır."
    );
    const err = new Error("Logged out");
    err.__fatal = true;
    throw err;
  }

  async function settle() {
    await sleep(rand(500, 1200));
  }

  function looksUnauthorized401() {
    const body = document.body?.innerText || "";
    return /401|unauthorized|yetkisiz|oturum.*(sonlandı|süresi|doldu)|exec.*returned.*401/i.test(body);
  }

  async function clickDownloadForNode(node) {
    const btn = getDirectDownloadButton(node);
    if (!btn || !visible(btn)) return false;

    node.scrollIntoView({ block: "center", inline: "nearest" });
    await sleep(rand(300, 900));

    node.dispatchEvent(new MouseEvent("mouseover", { bubbles: true }));
    btn.dispatchEvent(new MouseEvent("mouseover", { bubbles: true }));
    await sleep(rand(200, 500));

    await sleep(rand(1400, 2800));

    if (looksUnauthorized401()) {
      throw fatal(
        "UYAP HTTP 401 / session expiry detected.\n\n" +
        "This item was NOT marked as downloaded.\n" +
        "Log in again, return to the same tree, and rerun the script."
      );
    }

    btn.click();
    return true;
  }

  // ---- "bu evrak bulunamadı" bounce recovery -------------------------------
  // Clicking download on some evrak makes UYAP show an error and route back to
  // the Görevlendirmelerim grid (SPA navigation, so this script keeps running).
  // We reopen the same dosya via its "Dosya Görüntüle" button and resume;
  // localStorage state makes the rescan skip everything already downloaded.

  function findCaseRow(rows, caseRef) {
    return rows.find(tr => {
      const cells = [...tr.querySelectorAll("td")].map(td => (td.textContent || "").trim());
      const birim = cells[1] || "";
      const dosyaNo = cells[3] || "";
      if (!birim || !dosyaNo) return false;
      const noMatches = caseRef.dosyaNo
        ? dosyaNo === caseRef.dosyaNo
        : caseRef.rootLabel.includes(dosyaNo);
      return noMatches && caseRef.rootLabel.includes(birim);
    }) || null;
  }

  async function typeIntoGridSearch(text) {
    const input = document.querySelector(".dx-datagrid-search-panel input.dx-texteditor-input");
    if (!input) return false;
    const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")?.set;
    if (!setter) return false;
    input.focus();
    setter.call(input, text);
    input.dispatchEvent(new Event("input", { bubbles: true }));
    input.dispatchEvent(new Event("change", { bubbles: true }));
    return true;
  }

  async function recoverToCase(caseRef) {
    recoveries++;
    if (recoveries > CFG.maxRecoveries) {
      throw fatal(
        `UYAP kicked us out ${recoveries} times — stopping to be safe.\n` +
        "Check the notFound list in the final report / localStorage state."
      );
    }
    console.warn(`Recovering back into "${caseRef.rootLabel}" (recovery #${recoveries})`);

    dismissSwal();
    await sleep(rand(1500, 3000));
    stopIfLoggedOut();

    if (treePresent()) {
      await settle();
      return;
    }

    const rows = await waitFor(() => {
      const r = [...document.querySelectorAll("tr.dx-data-row")];
      return r.length ? r : null;
    }, CFG.recoveryGridTimeoutMs, 600);

    if (!rows) {
      throw fatal(
        "Recovery failed: Görevlendirmelerim grid not found after the redirect.\n" +
        "Open the dosya manually and rerun the script — it will continue where it left off."
      );
    }

    let row = findCaseRow(rows, caseRef);

    if (!row && caseRef.dosyaNo && await typeIntoGridSearch(caseRef.dosyaNo)) {
      // Row may be on another grid page — filter via the search box and retry.
      await sleep(rand(1500, 2500));
      row = findCaseRow([...document.querySelectorAll("tr.dx-data-row")], caseRef);
    }

    if (!row) {
      throw fatal(
        `Recovery failed: no row matching "${caseRef.rootLabel}" in the assignment list.\n` +
        "Open the dosya manually and rerun the script — it will continue where it left off."
      );
    }

    const openBtn = [...row.querySelectorAll('div[role="button"]')].find(b =>
      ((b.getAttribute("aria-label") || "") + (b.textContent || "")).includes("Dosya Görüntüle")
    );
    if (!openBtn || !visible(openBtn)) {
      throw fatal('Recovery failed: "Dosya Görüntüle" button not found on the matching row.');
    }

    openBtn.scrollIntoView({ block: "center" });
    await sleep(rand(400, 900));
    openBtn.click();

    const treeBack = await waitFor(treePresent, CFG.recoveryTreeTimeoutMs, 700);
    if (!treeBack) {
      throw fatal("Recovery failed: evrak tree did not load after reopening the dosya.");
    }

    console.log("Recovered — evrak tree is back, continuing where we left off.");
    await sleep(rand(1500, 2500));
  }

  // --------------------------------------------------------------------------

  async function processVisibleNodesPass(caseRef, afterDate, dateFilteredKeys) {
    let state = loadState();
    let clicked = 0;

    const nodes = [...document.querySelectorAll('li.dx-treeview-node[role="treeitem"]')];

    console.log("Scanning visible nodes:", nodes.length);

    for (const node of nodes) {
      stopIfLoggedOut();

      // Tree was rebuilt (recovery / rerender) — these node references are dead.
      if (!node.isConnected) return { clicked, rescan: true };

      const btn = getDirectDownloadButton(node);
      if (!btn || !visible(btn)) continue;

      const key = getNodeKey(node);
      const legacyKey = getLegacyNodeKey(node);
      const label = getNodeLabel(node);

      if (afterDate) {
        const nodeDate = getNodeDate(node);
        if (nodeDate && nodeDate <= afterDate) {
          if (!dateFilteredKeys.has(key)) {
            dateFilteredKeys.add(key);
            console.log(`Skipping (not after ${formatDateTR(afterDate)}, file date ${formatDateTR(nodeDate)}):`, label);
          }
          continue;
        }
        if (!nodeDate) {
          console.warn("Could not determine date for node (downloading anyway):", label);
        }
      }

      if (state.done[key] || state.done[legacyKey]) continue;

      state.skipped = state.skipped || {};
      if (state.skipped[key] || state.skipped[legacyKey]) continue;

      state.notFound = state.notFound || {};
      const nf = state.notFound[key] || state.notFound[legacyKey];
      if (nf && (nf.attempts || 1) >= CFG.maxNotFoundAttempts) continue;

      const skipReason = getSkipReason(label);

      if (skipReason) {
        console.log(`Skipping due to keyword "${skipReason}":`, label);

        state = loadState();
        state.skipped = state.skipped || {};
        state.skipped[key] = {
          label,
          reason: skipReason,
          at: new Date().toISOString()
        };
        saveState(state);

        continue;
      }

      console.log("Downloading:", label);

      try {
        const ok = await clickDownloadForNode(node);
        if (!ok) continue;

        // Pacing delay doubles as time for UYAP to either start the download
        // or bounce us out with "bu evrak bulunamadı".
        await waitDownload();

        const swalText = getSwalText();
        const bounced = !treePresent();

        if (!bounced && !swalText) {
          state = loadState();
          state.done[key] = {
            label,
            at: new Date().toISOString()
          };
          saveState(state);

          clicked++;

          if (clicked % CFG.longBreakEvery === 0) {
            console.log("Long break...");
            await waitLong();
          }

          continue;
        }

        // Download did not go through — quarantine this evrak so we don't
        // re-click it after recovery and bounce forever.
        console.warn("Problem after download click:", label, swalText || "(redirected out of evrak tree)");
        state = loadState();
        state.notFound = state.notFound || {};
        const prev = state.notFound[key] || state.notFound[legacyKey];
        state.notFound[key] = {
          label,
          message: swalText || "redirected out of evrak tree",
          attempts: (prev?.attempts || 0) + 1,
          at: new Date().toISOString()
        };
        saveState(state);

        dismissSwal();

        if (bounced) {
          await recoverToCase(caseRef);
          return { clicked, rescan: true };
        }

      } catch (e) {
        if (e && e.__fatal) throw e;
        console.error("Failed:", label, e);
        state = loadState();
        state.failed = state.failed || [];
        state.failed.push({
          label,
          key,
          error: String(e?.message || e),
          at: new Date().toISOString()
        });
        saveState(state);
        await waitDownload();
      }
    }

    return { clicked, rescan: false };
  }

  async function expandOneVisibleCollapsedFolder(afterDate) {
    const collapsed = [...document.querySelectorAll(
      'li.dx-treeview-node[role="treeitem"][aria-expanded="false"]'
    )].filter(node => {
      if (!visible(node)) return false;
      if (afterDate) {
        const nodeDate = getNodeDate(node);
        if (nodeDate && nodeDate <= afterDate) return false;
      }
      return true;
    });

    if (!collapsed.length) return false;

    const node = collapsed[0];
    const label = getNodeLabel(node);
    const toggle = getDirectExpandButton(node);

    if (!toggle) return false;

    console.log("Expanding:", label);
    node.scrollIntoView({ block: "center", inline: "nearest" });
    await sleep(rand(300, 800));
    toggle.click();
    await waitExpand();
    await settle();

    return true;
  }

  try {
    console.log("FAST UYAP downloader started.");
    console.log("Progress:", loadState());

    const rootNode = document.querySelector("li.dx-treeview-root-node[aria-label]") ||
                     document.querySelector('li.dx-treeview-node[aria-level="1"]');
    if (!rootNode) {
      alert("Evrak tree not found. Open a dosya (Dosya Görüntüle) so the evrak tree is visible, then rerun.");
      return;
    }

    const { cancelled, date: afterDate } = askAfterDate();
    if (cancelled) {
      console.log("Cancelled by user.");
      return;
    }
    console.log(
      afterDate
        ? `Date filter active: downloading files strictly after ${formatDateTR(afterDate)} (${afterDate}).`
        : "Date filter: none (downloading all dates)."
    );

    const rootLabel = rootNode.getAttribute("aria-label") || getNodeLabel(rootNode);
    const caseRef = {
      rootLabel,
      dosyaNo: (rootLabel.match(/\b\d{4}\/\d+\b/) || [null])[0]
    };
    console.log("Case:", caseRef);

    let totalClicked = 0;
    let expanded = 0;
    const dateFilteredKeys = new Set();

    while (true) {
      stopIfLoggedOut();

      if (!treePresent()) {
        console.warn("Evrak tree is gone — attempting recovery.");
        await recoverToCase(caseRef);
        continue;
      }

      // Download whatever is currently visible first.
      const pass = await processVisibleNodesPass(caseRef, afterDate, dateFilteredKeys);
      totalClicked += pass.clicked;
      if (pass.rescan) continue;

      // Then expand only one folder.
      const didExpand = await expandOneVisibleCollapsedFolder(afterDate);

      if (!didExpand) {
        // Final pass after all folders expanded.
        const finalPass = await processVisibleNodesPass(caseRef, afterDate, dateFilteredKeys);
        totalClicked += finalPass.clicked;
        if (finalPass.rescan) continue;
        break;
      }

      expanded++;

      if (expanded % 25 === 0) {
        console.log(`Expanded ${expanded} folders so far; taking short stability break.`);
        await sleep(rand(8000, 16000));
      }
    }

    const st = loadState();
    console.log("Finished.");
    console.table({
      expanded,
      clickedThisRun: totalClicked,
      skippedByDate: dateFilteredKeys.size,
      savedDone: Object.keys(st.done || {}).length,
      notFound: Object.keys(st.notFound || {}).length,
      failed: (st.failed || []).length,
      recoveries
    });

    const nf = Object.values(st.notFound || {});
    if (nf.length) {
      console.warn("Evrak UYAP refused to serve (try these manually via Evrak Görüntüle):");
      console.table(nf.map(x => ({ label: x.label, message: x.message, attempts: x.attempts })));
    }

  } finally {
    window.__UYAP_DOWNLOADER_RUNNING__ = false;
  }
})();
