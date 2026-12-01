(function () {
  "use strict";
  var cfg = window.APP_CONFIG || {};
  var KEY = "sn_token";
  var token = null, email = "", cooldownTimer = null;

  function $(id) { return document.getElementById(id); }
  window.addEventListener("error", function (ev) {
    var l = $("viewLoading");
    if (l && !l.hidden) l.textContent = "The page could not start (" + (ev.message || "script error") + "). Try a hard refresh (Ctrl+Shift+R). If it continues, a file is missing from the site.";
  });
  var views = { email: $("viewEmail"), code: $("viewCode"), home: $("viewHome") };
  var TITLES = { email: "Sign in", code: "Check your email" };
  var boxes = Array.prototype.slice.call(document.querySelectorAll(".cbox"));

  function getCode() { return boxes.map(function (b) { return b.value; }).join(""); }
  function clearCode() {
    boxes.forEach(function (b) { b.value = ""; });
    $("codeGroup").classList.remove("invalid");
  }
  function fillFrom(i, digits) {
    for (var k = 0; k < digits.length && i + k < boxes.length; k++) boxes[i + k].value = digits.charAt(k);
    boxes[Math.min(i + digits.length, boxes.length - 1)].focus();
  }
  boxes.forEach(function (b, i) {
    b.addEventListener("input", function (ev) {
      $("codeGroup").classList.remove("invalid");
      var d = b.value.replace(/\D/g, "");
      if (ev.inputType === "insertText" && d.length > 1) d = d.slice(-1);
      b.value = "";
      if (d) fillFrom(i, d);
    });
    b.addEventListener("keydown", function (ev) {
      if (ev.key === "Backspace" && b.value === "" && i > 0) {
        ev.preventDefault();
        boxes[i - 1].value = "";
        boxes[i - 1].focus();
      } else if (ev.key === "ArrowLeft" && i > 0) {
        ev.preventDefault(); boxes[i - 1].focus();
      } else if (ev.key === "ArrowRight" && i < boxes.length - 1) {
        ev.preventDefault(); boxes[i + 1].focus();
      }
    });
    b.addEventListener("focus", function () { b.select(); });
  });

  function showView(name) {
    $("viewLoading").hidden = true;
    Object.keys(views).forEach(function (k) { views[k].hidden = (k !== name); });
    $("title").hidden = !TITLES[name];
    $("title").textContent = TITLES[name] || "";
    $("card").classList.toggle("wide", name === "home");
    if (name !== "home") { resetNotes(); resetInvestors(); resetTasks(); }
    setMsg("");
    if (name === "email") $("email").focus();
    if (name === "code") { clearCode(); boxes[0].focus(); }
  }

  var badgeSeq = 0;

  var PAGES = { tasks: "Tasks", notes: "Notes", investors: "Investors", payouts: "Payouts", charges: "Charges" };
  var NOTES_BODY = "Type part of an ISIN or a ticker and pick a note, or enter the full ISIN and press Search. You can add or remove its investments; other details are read-only for now. Use Add note for a new note.";
  var ADD_BODY = "Enter the new note step by step. Nothing is saved until you press Save on the Review step.";

  function showPage(name) {
    if (!PAGES[name]) name = "tasks";
    $("pageTitle").textContent = PAGES[name];
    var BODY = {
      tasks: "Redemptions waiting for an amount: final fixings that failed the barrier. Oldest first.",
      notes: add ? ADD_BODY : NOTES_BODY,
      investors: "Type to filter by ID, name or email. Open an investor to edit, or add a new one."
    };
    $("pageBody").textContent = BODY[name] || "Coming soon.";
    $("tasksPage").hidden = name !== "tasks";
    $("notesPage").hidden = name !== "notes";
    $("investorsPage").hidden = name !== "investors";
    if (name === "notes") {
      if (!notesLoaded) loadNotes();
      if (!add) $("isin").focus();
    }
    if (name === "investors") {
      $("invQuery").focus();
      if (!investorsLoaded) loadInvestors(); else filterInvestors();
    }
    var btns = document.querySelectorAll("#nav .navbtn");
    for (var i = 0; i < btns.length; i++) {
      btns[i].classList.toggle("active", btns[i].getAttribute("data-page") === name);
    }
  }

  $("nav").addEventListener("click", function (ev) {
    var b = ev.target.closest("button[data-page]");
    if (!b) return;
    var page = b.getAttribute("data-page");
    showPage(page);
    if (page === "tasks") { taskFlash = null; loadTasks(); }
  });

  function setBadge(text, state, title) {
    var b = $("taskBadge");
    b.textContent = text;
    b.className = "badge" + (state ? " " + state : "");
    b.title = title || "";
  }

  // ---- Tasks page (2026-11-30, sub-task 1: read-only list) ----
  // One admin.tasks call feeds both the nav badge and the list (REDEMPTION_AMOUNT_NEEDED, oldest first,
  // in the server's order). Details come from existing actions, loaded in parallel after the list:
  // investor names (investor.list, shared with the Investors page), currency (payout.list of Awaiting
  // Amount redemptions, falling back to the note's Currency), face value (note.get per ISIN) and the
  // final fixing result (note.schedule per ISIN, the isFinal row). A failed lookup shows "—" in its
  // column only. Reference value = face value x worst-of % at final fixing (the issuer's payout can differ).
  var tasksState = null; // {tasks, other, details} from the last successful admin.tasks call
  var TASK_TYPE = "REDEMPTION_AMOUNT_NEEDED";
  // Sub-task 2 (2026-12-01): entering the amount (payout.enterRedemption). One row's editor open at a
  // time; taskEdit keeps it (key, typed text, error, saving) so a list refresh re-opens it with the text.
  var taskEdit = null;  // {key, text, err, saving, focus}
  var taskFlash = null; // {text, cls}: result line above the list, kept across the refresh after a save
  function taskKey(t) { return t.investmentId + "|" + t.observationDate; }
  function tasksDirty() { return !!taskEdit && (taskEdit.saving || String(taskEdit.text || "").trim() !== ""); }

  function setTaskStatus(text) { var s = $("taskStatus"); s.textContent = text || ""; s.hidden = !text; }
  function resetTasks() {
    badgeSeq++; tasksState = null; taskEdit = null; taskFlash = null;
    clearEl($("taskResult")); setTaskStatus("");
    setBadge("...", "", "");
  }

  async function loadTasks() {
    var seq = ++badgeSeq, tok = token;
    var first = $("taskBadge").textContent === "...";
    if (first) setBadge("...", "", "Loading tasks");
    else $("taskBadge").title = "Refreshing";
    setTaskStatus(tasksState ? "Refreshing..." : "Loading tasks...");
    var r = await callApi("admin.tasks", {}, tok);
    if (seq !== badgeSeq || tok !== token) return; // signed out or superseded meanwhile
    if (r.error && r.error.code === "UNAUTHENTICATED") { sessionEnded(); return; }
    if (!(r.ok && r.data && r.data.counts && typeof r.data.counts.total === "number" && Array.isArray(r.data.tasks))) {
      setBadge("?", "unknown", "Could not load tasks");
      renderTaskError(errText(r.error));
      return;
    }
    var n = r.data.counts.total;
    setBadge(String(n), n > 0 ? "has-tasks" : "", n + (n === 1 ? " open task" : " open tasks"));
    var tasks = r.data.tasks.filter(function (t) { return t && t.type === TASK_TYPE; });
    tasksState = { tasks: tasks, other: Math.max(0, n - tasks.length), details: null };
    renderTasks();
    if (!tasks.length) return;
    var details = await loadTaskDetails(tasks, tok);
    if (seq !== badgeSeq || tok !== token) return;
    if (details.unauth) { sessionEnded(); return; }
    tasksState.details = details;
    renderTasks();
  }

  async function loadTaskDetails(tasks, tok) {
    var isins = [];
    tasks.forEach(function (t) { var i = String(t.isin || "").toUpperCase(); if (i && isins.indexOf(i) < 0) isins.push(i); });
    var calls = [ensureInvestors(), callApi("payout.list", { eventType: "Redemption", status: "Awaiting Amount" }, tok)];
    isins.forEach(function (i) { calls.push(callApi("note.get", { isin: i }, tok), callApi("note.schedule", { isin: i }, tok)); });
    var res = await Promise.all(calls);
    var d = { investors: false, currency: {}, notes: {}, failed: [], unauth: false };
    function ok(r) {
      if (r && r.error && r.error.code === "UNAUTHENTICATED") d.unauth = true;
      return !!(r && r.ok);
    }
    if (ok(res[0])) d.investors = true; else d.failed.push("investor names");
    var p = res[1];
    if (ok(p) && p.data && Array.isArray(p.data.payouts)) {
      p.data.payouts.forEach(function (x) { if (x.currency) d.currency[x.investmentId + "|" + x.observationDate] = x.currency; });
    } else d.failed.push("currencies");
    isins.forEach(function (isin, k) {
      var g = res[2 + 2 * k], s = res[3 + 2 * k], n = { face: null, currency: "", final: null };
      if (ok(g) && g.data) {
        n.face = {};
        n.currency = String((g.data.header || {}).Currency || "");
        (g.data.investments || []).forEach(function (x) { n.face[x.Investment_ID] = x["Face Value"]; });
      } else d.failed.push("face values for " + isin);
      if (ok(s) && s.data && Array.isArray(s.data.rows)) {
        var fr = null;
        s.data.rows.forEach(function (row) { if (row.isFinal) fr = row; });
        var res2 = fr ? processedResult(fr) : null;
        if (res2) n.final = { result: res2.finalResult, ticker: res2.worstOfTicker, pct: res2.worstOfPct };
      } else d.failed.push("final fixing result for " + isin);
      d.notes[isin] = n;
    });
    return d;
  }

  function taskInvestor(id, d) {
    if (d && d.investors) {
      for (var i = 0; i < allInvestors.length; i++) {
        var p = allInvestors[i];
        if (p.investorId === id) return (String(p.firstName || "") + " " + String(p.lastName || "")).trim() + " (" + id + ")";
      }
    }
    return val(id);
  }

  // Everything one row needs, so the entry step can reuse it. null = not known (yet).
  function taskInfo(t, d) {
    var isin = String(t.isin || "").toUpperCase(), n = d && d.notes[isin];
    var fv = n && n.face && n.face[t.investmentId];
    fv = (fv === "" || fv == null || !isFinite(Number(fv))) ? null : Number(fv);
    var cur = (d && d.currency[t.investmentId + "|" + t.observationDate]) || (n && n.currency) || "";
    var fin = (n && n.final) || null;
    var ref = (fv != null && fin && isFinite(Number(fin.pct))) ? Math.round(fv * Number(fin.pct)) / 100 : null;
    return { isin: isin, face: fv, currency: cur, final: fin, ref: ref };
  }

  function renderTasks() {
    var host = $("taskResult"), st = tasksState, d = st.details;
    clearEl(host); setTaskStatus("");
    if (taskEdit && !taskEdit.saving && !st.tasks.some(function (t) { return taskKey(t) === taskEdit.key; })) taskEdit = null;
    if (taskFlash) host.appendChild(el("p", "taskflash " + (taskFlash.cls || ""), taskFlash.text));
    var focusInput = null;
    if (!st.tasks.length) {
      host.appendChild(el("p", "muted tasknote", st.other ? "No redemption amounts to enter." : "No open tasks."));
    } else {
      var loading = !d;
      function cell(text, cls) { var td = el("td", cls || null, text); if (loading && text === "…") td.classList.add("muted2"); return td; }
      var wrap = el("div", "tablewrap"), t = el("table"), hr = el("tr"), tb = el("tbody");
      t.setAttribute("aria-label", "Redemption amounts needed");
      [["Final fixing"], ["Note"], ["Investment"], ["Investor"], ["Face value", "num"], ["Result"], ["Reference", "num"], ["Action", "act"]]
        .forEach(function (c) { var th = el("th", c[1] || null, c[0]); th.scope = "col"; hr.appendChild(th); });
      var thead = el("thead"); thead.appendChild(hr); t.appendChild(thead);
      st.tasks.forEach(function (task) {
        var x = taskInfo(task, d), tr = el("tr"), DOTS = "…";
        tr.appendChild(cell(isoToDmy(task.observationDate)));
        var nc = el("td"), nb = el("button", "link rowlink", x.isin || "—");
        nb.type = "button"; nb.title = "Open this note on the Notes page";
        if (x.isin) nb.addEventListener("click", function () { openTaskNote(x.isin); }); else nb.disabled = true;
        nc.appendChild(nb); tr.appendChild(nc);
        tr.appendChild(cell(val(task.investmentId)));
        tr.appendChild(cell(loading ? DOTS : taskInvestor(task.investorId, d), "wrap"));
        tr.appendChild(cell(loading ? DOTS : (x.face != null ? (x.currency ? x.currency + " " : "") + amt(x.face) : "—"), "num"));
        var rc = el("td", "taskres");
        if (loading) { rc.textContent = DOTS; rc.classList.add("muted2"); }
        else if (!x.final) rc.textContent = "—";
        else {
          rc.appendChild(pill(val(x.final.result), x.final.result === "Pass" ? "ok" : "miss"));
          rc.appendChild(document.createTextNode("worst-of " + val(x.final.ticker) + " " + pct(x.final.pct)));
        }
        tr.appendChild(rc);
        tr.appendChild(cell(loading ? DOTS : (x.ref != null ? "\u2248 " + (x.currency ? x.currency + " " : "") + amt(x.ref) : "\u2014"), "num"));
        var key = taskKey(task), open = !!taskEdit && taskEdit.key === key, ac = el("td", "act");
        var eb = el("button", "secondary small", "Enter amount");
        eb.type = "button"; eb.setAttribute("data-task", key);
        eb.disabled = open || (!!taskEdit && taskEdit.saving);
        eb.addEventListener("click", function () { openTaskEdit(key); });
        ac.appendChild(eb); tr.appendChild(ac);
        tb.appendChild(tr);
        if (open) {
          var er = taskEditorRow(task, x, loading);
          tb.appendChild(er.row);
          if (taskEdit.focus) { taskEdit.focus = false; focusInput = er.input; }
        }
      });
      t.appendChild(tb); wrap.appendChild(t);
      var b = block("Redemption amount needed (" + st.tasks.length + ")", wrap);
      b.appendChild(el("p", "muted small tasknote", "Reference = face value × worst-of % at final fixing, for checking only. The amount to enter is what the issuer actually paid."));
      if (loading) b.appendChild(el("p", "muted small tasknote", "Loading details..."));
      else if (d.failed.length) {
        var m = el("p", "small tasknote err", "Could not load " + d.failed.join(", ") + ". ");
        var again = el("button", "link", "Try again"); again.type = "button";
        again.addEventListener("click", loadTasks);
        m.appendChild(again); b.appendChild(m);
      }
      host.appendChild(b);
    }
    if (st.other) host.appendChild(el("p", "muted small tasknote", st.other + (st.other === 1 ? " other task is" : " other tasks are") + " of a type this page cannot show yet."));
    if (focusInput) { focusInput.focus(); var L = focusInput.value.length; focusInput.setSelectionRange(L, L); }
  }

  // The editor under a task row: amount (0 or more, at most 2 decimals; commas allowed and ignored),
  // Save and Cancel. Enter saves, Escape cancels.
  function taskEditorRow(task, x, loading) {
    var e = taskEdit, row = el("tr", "taskedit"), td = el("td");
    td.colSpan = 8;
    var form = el("form", "taskform"); form.noValidate = true;
    var f = el("div", "field taskamt"), lab = el("label", null, "Redemption amount" + (x.currency ? " (" + x.currency + ")" : ""));
    var inp = el("input"); inp.id = "taskAmt"; inp.type = "text"; inp.inputMode = "decimal"; inp.autocomplete = "off";
    inp.maxLength = 20; inp.value = e.text || ""; inp.disabled = !!e.saving;
    lab.htmlFor = "taskAmt";
    if (e.err) { inp.classList.add("invalid"); inp.setAttribute("aria-invalid", "true"); inp.setAttribute("aria-describedby", "taskAmtErr"); }
    inp.addEventListener("input", function () { e.text = inp.value; });
    inp.addEventListener("keydown", function (ev) { if (ev.key === "Escape") { ev.preventDefault(); cancelTaskEdit(); } });
    f.appendChild(lab); f.appendChild(inp); form.appendChild(f);
    var save = el("button", "primary inline", e.saving ? "Saving..." : "Save"); save.type = "submit"; save.disabled = !!e.saving;
    var cancel = el("button", "secondary auto", "Cancel"); cancel.type = "button"; cancel.disabled = !!e.saving;
    cancel.addEventListener("click", cancelTaskEdit);
    form.appendChild(save); form.appendChild(cancel);
    form.addEventListener("submit", function (ev) { ev.preventDefault(); saveTaskAmount(); });
    td.appendChild(form);
    var hint = "Saved as Paid on " + isoToDmy(task.observationDate) + ". Enter the amount the issuer actually paid.";
    if (!loading && x.ref != null) hint += " Reference value \u2248 " + (x.currency ? x.currency + " " : "") + amt(x.ref) + ".";
    td.appendChild(el("p", "small muted2 taskhint", hint));
    var err = el("p", "small taskerr", e.err || ""); err.id = "taskAmtErr"; err.setAttribute("role", "alert");
    td.appendChild(err);
    row.appendChild(td);
    return { row: row, input: inp };
  }

  function openTaskEdit(key) {
    if (taskEdit && taskEdit.saving) return;
    if (taskEdit && taskEdit.key !== key && tasksDirty() && !confirm("Discard the amount you typed for the other task?")) return;
    taskEdit = { key: key, text: "", err: "", saving: false, focus: true };
    taskFlash = null;
    renderTasks();
  }
  function cancelTaskEdit() {
    if (!taskEdit || taskEdit.saving) return;
    if (tasksDirty() && !confirm("Discard the amount you typed?")) return;
    var key = taskEdit.key;
    taskEdit = null;
    renderTasks();
    var b = document.querySelector('#taskResult button[data-task="' + key + '"]');
    if (b) b.focus();
  }

  function parseTaskAmount(text) {
    var v = String(text || "").trim().replace(/,/g, "");
    if (!v) return { err: "Enter the amount." };
    if (!/^\d+(\.\d{1,2})?$/.test(v)) return { err: "Enter a number of 0 or more with at most 2 decimals, for example 6240.50." };
    var n = Number(v);
    if (!isFinite(n) || n > 1e12) return { err: "That amount is too large." };
    return { n: n };
  }

  async function saveTaskAmount() {
    var e = taskEdit;
    if (!e || e.saving || !tasksState) return;
    var task = null;
    tasksState.tasks.forEach(function (t) { if (taskKey(t) === e.key) task = t; });
    if (!task) { taskEdit = null; renderTasks(); return; }
    var x = taskInfo(task, tasksState.details), cur = x.currency ? x.currency + " " : "";
    var p = parseTaskAmount(e.text);
    if (p.err) { e.err = p.err; e.focus = true; renderTasks(); return; }
    var who = taskInvestor(task.investorId, tasksState.details), date = isoToDmy(task.observationDate);
    var warn = [];
    if (p.n === 0) warn.push("The amount is 0: this records that nothing was paid.");
    if (x.face != null && p.n > x.face) warn.push("The amount is more than the face value (" + cur + amt(x.face) + ").");
    var q = (warn.length ? warn.join("\n") + "\n\n" : "") + "Save " + cur + amt(p.n) + " as the redemption amount for " +
      task.investmentId + ", " + who + "? It will be marked Paid on " + date + ".";
    if (!confirm(q)) { e.focus = true; renderTasks(); return; }
    e.saving = true; e.err = "";
    renderTasks();
    var tok = token;
    var r = await callApi("payout.enterRedemption", { investmentId: task.investmentId, observationDate: task.observationDate, amount: p.n }, tok);
    if (tok !== token) return; // signed out meanwhile
    e.saving = false;
    var code = r.error && r.error.code;
    if (r.ok) {
      taskEdit = null;
      taskFlash = { text: "Saved " + cur + amt(p.n) + " for " + task.investmentId + ", " + who + ". It is now Paid.", cls: "ok" };
      loadTasks(); return;
    }
    if (code === "UNAUTHENTICATED") { sessionEnded(); return; }
    if (code === "CONFLICT" || code === "NOT_FOUND") {
      taskEdit = null;
      taskFlash = { text: "Not saved: " + errText(r.error) + " The list has been refreshed.", cls: "err" };
      loadTasks(); return;
    }
    if (code === "NETWORK_ERROR") {
      // The save may have reached the server. Keep the editor; the refresh drops it if the task is gone.
      taskFlash = { text: "No answer from the server, so the amount may or may not have been saved. The list has been refreshed: if the task is no longer listed, it was saved.", cls: "err" };
      e.focus = true; loadTasks(); return;
    }
    e.err = code === "BUSY" ? "The server is busy (the daily run may be in progress). Try again in a few seconds." : errText(r.error);
    e.focus = true;
    renderTasks();
  }

  function renderTaskError(msg) {
    var host = $("taskResult");
    clearEl(host); setTaskStatus("");
    var m = el("p", "tasknote err", "Tasks could not be loaded: " + msg + " ");
    var again = el("button", "link", "Try again"); again.type = "button";
    again.addEventListener("click", loadTasks);
    m.appendChild(again); host.appendChild(m);
  }

  // Opens a task's note on the Notes page, with the same guards as the Notes page itself.
  function openTaskNote(isin) {
    if (add) {
      if (add.saving) return; // the new note may already be on its way to the server
      if (addDirty() && !confirm("Discard the new note you started?")) return;
      leaveAdd();
    }
    if (notesDirty() && !confirm("Discard your unsaved investment changes?")) return;
    showPage("notes");
    if (isinPicker) isinPicker.close();
    $("isin").value = isin;
    lookupIsin();
  }

  function sessionEnded() {
    closeNewInvestor(false);
    clearToken(); email = "";
    showView("email");
    setMsg("Your session has ended. Please sign in again.");
  }

  var noteSeq = 0;

  // ---- Note list for the ISIN search (note.list), loaded once per sign-in, reloaded after a save ----
  var notesList = [], notesLoaded = false, notesFailed = false, noteListSeq = 0;
  var underlyingList = []; // distinct {companyName, stockExchange, ticker} across notes, from note.list
  async function loadNotes() {
    var seq = ++noteListSeq, tok = token;
    notesFailed = false;
    if (isinPicker) isinPicker.refresh();
    var r = await callApi("note.list", {}, tok);
    if (seq !== noteListSeq || tok !== token) return; // signed out or superseded meanwhile
    if (r.ok && r.data && Array.isArray(r.data.notes)) {
      notesList = r.data.notes; notesLoaded = true;
      underlyingList = Array.isArray(r.data.underlyings) ? r.data.underlyings : [];
    } else if (r.error && r.error.code === "UNAUTHENTICATED") {
      sessionEnded(); return;
    } else if (!notesLoaded) {
      notesFailed = true; // a failed reload keeps the list already loaded
    }
    if (isinPicker) isinPicker.refresh();
    if (add && add.u) add.u.rows.forEach(function (r) { r.pickers.forEach(function (p) { p.refresh(); }); });
  }
  var isinPicker = window.NotePicker ? NotePicker.attach($("isin"), {
    source: function () { return notesList; },
    status: function () { return notesLoaded ? "ok" : notesFailed ? "failed" : "loading"; },
    onPick: function () {
      var f = $("isinForm");
      if (f.requestSubmit) f.requestSubmit(); else f.dispatchEvent(new Event("submit", { cancelable: true }));
    }
  }) : null;
  function el(tag, cls, text) {
    var e = document.createElement(tag);
    if (cls) e.className = cls;
    if (text !== null && text !== undefined) e.textContent = text;
    return e;
  }
  function val(v) { return (v === null || v === undefined || String(v).trim() === "") ? "\u2014" : String(v); }
  function phone(isd, num) { return (isd && num) ? "+" + isd + " " + num : "\u2014"; }
  function facts(obj, keys) {
    var dl = el("dl", "facts");
    keys.forEach(function (k) {
      var key = Array.isArray(k) ? k[0] : k, label = Array.isArray(k) ? k[1] : k;
      var d = el("div");
      d.appendChild(el("dt", null, label));
      d.appendChild(el("dd", null, val(obj[key])));
      dl.appendChild(d);
    });
    return dl;
  }
  function block(title, node) {
    var s = el("section", "block");
    s.appendChild(el("h3", null, title));
    s.appendChild(node);
    return s;
  }
  function table(label, cols, rows, onOpen) {
    var wrap = el("div", "tablewrap"), t = el("table"), hr = el("tr"), tb = el("tbody");
    t.setAttribute("aria-label", label);
    cols.forEach(function (c) { var th = el("th", null, c); th.scope = "col"; hr.appendChild(th); });
    var thead = el("thead"); thead.appendChild(hr); t.appendChild(thead);
    if (!rows.length) {
      var tr0 = el("tr"), td0 = el("td", null, "None.");
      td0.colSpan = cols.length; tr0.appendChild(td0); tb.appendChild(tr0);
    }
    rows.forEach(function (row, ri) {
      var tr = el("tr");
      row.forEach(function (cell, ci) {
        var td = el("td");
        if (onOpen && ci === 0) {
          var b = el("button", "link rowlink", val(cell));
          b.type = "button";
          b.addEventListener("click", function () { onOpen(ri); });
          td.appendChild(b);
        } else td.textContent = val(cell);
        tr.appendChild(td);
      });
      tb.appendChild(tr);
    });
    t.appendChild(tb); wrap.appendChild(t);
    return wrap;
  }
  function clearNote() { var r = $("noteResult"); while (r.firstChild) r.removeChild(r.firstChild); }
  function resetNotes() {
    noteSeq++; closeModifyPopups(); inv = null; noteData = null; clearNote(); $("isin").value = ""; $("isinBtn").disabled = false;
    noteListSeq++; notesList = []; underlyingList = []; notesLoaded = false; notesFailed = false;
    if (isinPicker) isinPicker.close();
    if (add) leaveAdd();
    holidaySeq++; holidays = null; holidaysFailed = false;
  }

  function renderNote(d) {
    noteData = d; inv = null;
    var h = d.header || {}, profiles = d.profiles || [], out = $("noteResult");
    clearNote();
    var head = el("div", "notehead");
    head.appendChild(el("h2", null, val(h.ISIN)));
    if (h.Currency) head.appendChild(el("span", "envtag", String(h.Currency)));
    out.appendChild(head);

    var tabs = noteTabs(out), det = tabs.details;
    det.appendChild(block("Note details", facts(h, ["Initial Fixing Date", "Issue Date", "Term (Months)", "Final Fixing Date", "Redemption Date", "Redemption Barrier %"])));
    det.appendChild(block("Coupon", facts(h, ["Coupon Barrier %", "Yearly Coupon Rate %", "Coupon Frequency (Months)", "Coupon Roll Day", "In-Memory Applicable", "Coupon Barrier Drop %", "Coupon Barrier Drop Start Date", "Coupon Barrier Limit %"])));
    det.appendChild(block("Early Redemption (ER)", facts(h, [
      ["Early Redemption Applicable", "ER Applicable"],
      ["Early Redemption Memory Knock-In Applicable", "ER Memory Knock-In Applicable"],
      ["Early Redemption Start Month", "ER Start Month"],
      ["Early Redemption Frequency", "ER Frequency"],
      ["Early Redemption Barrier %", "ER Barrier %"],
      ["Early Redemption Drop %", "ER Drop %"],
      ["Early Redemption Drop Start Date", "ER Drop Start Date"],
      ["Early Redemption Barrier Limit %", "ER Barrier Limit %"]
    ])));
    var ub = block("Underlyings", underlyingsTable(d, null));
    det.appendChild(ub);
    loadBarrierLevels(ub);
    det.appendChild(investmentsSection());
    det.appendChild(block("Investors", table("Investors", ["Investor ID", "Name", "Email", "Contact", "WhatsApp", "Email consent", "WhatsApp consent", "Coupon consent", "ER consent", "Redemption consent"],
      profiles.map(function (p) {
        return [p["Investor ID"], (String(p["First Name"] || "") + " " + String(p["Last Name"] || "")).trim(), p["Email ID"],
          phone(p["Contact Number ISD Code"], p["Contact Number"]), phone(p["WhatsApp Number ISD Code"], p["WhatsApp Number"]),
          p["Email Consent"], p["WhatsApp Consent"], p["Communication Consent - Coupon Payout"],
          p["Communication Consent - Early Redemption Payout"], p["Communication Consent - Redemption Payout"]];
      }))));
  }

  // ---- Barrier levels on the Details tab's Underlyings table (2026-11-30) ----
  // Level = barrier % x buy price, per underlying. Coupon %: the note.schedule row at nextSeq; ER %: the
  // first ER date at or after it (the next date can be a coupon-only date). Once the note has ended (no
  // nextSeq row), both come from the last observed date and are labelled "at last observation". Redemption
  // %: the header's (no step-down). ER columns only when ER Applicable is Y. note.schedule is loaded once
  // per note and shared with the Observations tab (noteSchedule).
  function noteSchedule(nd, tok) {
    if (!nd.schedP) {
      nd.schedP = callApi("note.schedule", { isin: String((nd.header || {}).ISIN || "").toUpperCase() }, tok)
        .then(function (r) { if (!(r.ok && r.data && Array.isArray(r.data.rows))) nd.schedP = null; return r; });
    }
    return nd.schedP;
  }
  function barrierBasis(s) {
    var rows = s.rows || [], find = function (q) { for (var i = 0; i < rows.length; i++) if (rows[i].seq === q) return rows[i]; return null; };
    var cur = s.nextSeq != null ? find(s.nextSeq) : null, ended = !cur;
    if (ended) cur = s.lastObservedSeq != null ? find(s.lastObservedSeq) : null;
    if (!cur) return null;
    var er = null;
    if (ended) rows.forEach(function (r) { if (r.isEr && r.seq <= cur.seq) er = r; });
    else for (var i = 0; i < rows.length; i++) if (rows[i].isEr && rows[i].seq >= cur.seq) { er = rows[i]; break; }
    return { ended: ended, cur: cur, er: er };
  }
  function level(p, buy) {
    var a = Number(p), b = Number(buy);
    return (p === null || p === undefined || p === "" || buy === null || buy === undefined || buy === "" || !isFinite(a) || !isFinite(b)) ? "\u2014" : amt(a / 100 * b);
  }
  // st: null while loading, {basis} when loaded, {error} when it failed.
  function underlyingsTable(d, st) {
    var h = d.header || {}, hasEr = String(h["Early Redemption Applicable"] || "").toUpperCase() === "Y";
    var b = st && st.basis, wait = !st ? "..." : "\u2014";
    var cp = b ? b.cur.couponBarrierPct : null, ep = b && b.er ? b.er.erBarrierPct : null, rp = h["Redemption Barrier %"];
    var cols = ["Company", "Exchange", "Ticker", "Buy price", "Coupon barrier " + (b ? pct(cp) : "")];
    if (hasEr) cols.push("ER barrier " + (b ? pct(ep) : ""));
    cols.push("Redemption barrier " + pct(rp));
    var rows = (d.underlyings || []).map(function (u) {
      var buy = u["Buy Price (Initial Fixing Level)"], r = [u["Company Name"], u["Stock Exchange"], u.Ticker, buy, b ? level(cp, buy) : wait];
      if (hasEr) r.push(b ? level(ep, buy) : wait);
      r.push(level(rp, buy));
      return r;
    });
    var box = el("div");
    box.appendChild(table("Underlyings", cols.map(function (c) { return c.trim(); }), rows));
    var note = el("p", "muted obsnote");
    if (!st) note.textContent = "Loading barrier levels...";
    else if (st.error) note.textContent = st.error;
    else if (!b) note.textContent = "Coupon and ER levels appear once the note has an observation schedule. Level = barrier % \u00d7 buy price.";
    else {
      // A next date already past is waiting for the daily run (or an unresolved price): say so.
      var when = function (r) { return isoToDmy(r.actualDate) + (!b.ended && r.actualDate < isoKey(new Date()) ? " (pending run)" : ""); };
      var at = b.ended ? "at last observation" : "at next observation";
      var t = "Coupon barrier " + at + ", " + when(b.cur) + ".";
      if (hasEr) t += b.er ? " ER barrier " + at.replace("observation", "ER date") + ", " + when(b.er) + "." : " No ER date " + (b.ended ? "was observed." : "left.");
      note.textContent = t + " Redemption barrier is fixed, checked on the Final Fixing Date. Level = barrier % \u00d7 buy price.";
    }
    box.appendChild(note);
    if (st && st.retry) {
      var again = el("button", "link", "Try again"); again.type = "button";
      again.addEventListener("click", st.retry);
      note.appendChild(document.createTextNode(" ")); note.appendChild(again);
    }
    return box;
  }
  async function loadBarrierLevels(sec) {
    var seq = noteSeq, tok = token, nd = noteData;
    function show(st) { if (sec.lastChild) sec.removeChild(sec.lastChild); sec.appendChild(underlyingsTable(nd, st)); }
    var r = await noteSchedule(nd, tok);
    if (seq !== noteSeq || tok !== token || noteData !== nd) return;   // another note, a re-render or signed out
    if (r.error && r.error.code === "UNAUTHENTICATED") { sessionEnded(); return; }
    if (!(r.ok && r.data && Array.isArray(r.data.rows))) {
      show({ error: "Barrier levels could not be loaded: " + errText(r.error),
        retry: function () { show(null); loadBarrierLevels(sec); } });
      return;
    }
    show({ basis: r.data.scheduleReady ? barrierBasis(r.data) : null });
  }

  // ---- Note view tabs (2026-11-30): Details (the page as before, Modify included) and Observations ----
  // One tab bar under the ISIN heading (decision 2026-11-27: no more tabs than these two). A new note
  // always opens on Details. Switching closes Modify's pop-up lists but keeps unsaved Modify rows.
  // Keyboard: the selected tab is in the Tab order; Left/Right/Home/End move between tabs.
  var NOTE_TABS = [["details", "Details"], ["obs", "Observations"]];
  function noteTabs(out) {
    var bar = el("div", "tabs"), btns = [], panes = [];
    bar.setAttribute("role", "tablist");
    bar.setAttribute("aria-label", "Note sections");
    out.appendChild(bar);
    NOTE_TABS.forEach(function (t, i) {
      var b = el("button", "tabbtn", t[1]), p = el("div", "tabpane");
      b.type = "button"; b.id = "ntab_" + t[0];
      b.setAttribute("role", "tab"); b.setAttribute("aria-controls", "npane_" + t[0]);
      p.id = "npane_" + t[0]; p.setAttribute("role", "tabpanel"); p.setAttribute("aria-labelledby", b.id);
      b.addEventListener("click", function () { select(i, false); });
      b.addEventListener("keydown", function (ev) {
        var n = ev.key === "ArrowRight" ? (i + 1) % btns.length : ev.key === "ArrowLeft" ? (i - 1 + btns.length) % btns.length :
          ev.key === "Home" ? 0 : ev.key === "End" ? btns.length - 1 : -1;
        if (n < 0) return;
        ev.preventDefault(); select(n, true);
      });
      bar.appendChild(b); out.appendChild(p);
      btns.push(b); panes.push(p);
    });

    function select(i, focus) {
      closeModifyPopups();
      btns.forEach(function (b, n) {
        var on = n === i;
        b.setAttribute("aria-selected", on ? "true" : "false");
        b.tabIndex = on ? 0 : -1;
        panes[n].hidden = !on;
      });
      if (NOTE_TABS[i][0] === "obs") loadObservations(panes[i]);   // loads once per note
      if (focus) btns[i].focus();
    }
    select(0, false);
    return { details: panes[0], obs: panes[1] };
  }

  // ---- Observations tab (2026-11-30): note.schedule + payout.list {isin} ----
  // One main row per observation date: worst-of, coupon (barrier and result), ER or final fixing, and the
  // payouts dated on it. A coupon missed on an in-memory note keeps its own date and shows "Paid <date>"
  // once a later date releases it (ledger rule 3); the releasing date shows "+x released from memory".
  // "Show investments" opens one line per investment under a row; the "Show all investments" switch opens
  // or closes every row. Filters (both optional): observation date, investor; amounts and totals follow
  // them. Loaded the first time the tab opens for a note; filters and switch reset with each note.
  // Investor login (later): the investor filter is hidden and the server sends only that investor's payouts.
  var PAY_CLS = { "Paid": "ok", "In-Memory": "mem", "Lapsed": "lapsed", "Awaiting Amount": "wait" };
  var EVT_SHORT = { "Coupon": "Coupon", "Early Redemption": "ER", "Redemption": "Redemption" };

  function isoToDmy(s) { var m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(String(s || "")); return m ? m[3] + "/" + m[2] + "/" + m[1] : val(s); }
  function amt(n) { return Number(n).toLocaleString("en-US", { minimumFractionDigits: 2, maximumFractionDigits: 2 }); }
  function pct(n) {
    return (n === null || n === undefined || n === "" || !isFinite(Number(n))) ? "\u2014" : (Math.round(Number(n) * 100) / 100) + "%";
  }
  function pill(text, cls) { return el("span", "pill " + cls, text); }
  function processedResult(r) { return r.result && r.result.processingStatus === "Processed" ? r.result : null; }

  async function loadObservations(pane) {
    if (pane.obsState === "loading" || pane.obsState === "done") return;
    pane.obsState = "loading";
    var seq = noteSeq, tok = token, nd = noteData, isin = String((nd.header || {}).ISIN || "").toUpperCase();
    clearEl(pane);
    pane.appendChild(el("p", "muted obsnote", "Loading observations..."));
    var res = await Promise.all([noteSchedule(nd, tok), callApi("payout.list", { isin: isin }, tok)]);
    if (seq !== noteSeq || tok !== token || noteData !== nd) return;   // another note, a re-render or signed out
    var s = res[0], p = res[1];
    if ((s.error && s.error.code === "UNAUTHENTICATED") || (p.error && p.error.code === "UNAUTHENTICATED")) { sessionEnded(); return; }
    if (!(s.ok && s.data && Array.isArray(s.data.rows)) || !(p.ok && p.data && Array.isArray(p.data.payouts))) {
      pane.obsState = "failed";
      clearEl(pane);
      var m = el("p", "obsnote err", "Observations could not be loaded: " + errText((!s.ok ? s : p).error) + " ");
      var again = el("button", "link", "Try again"); again.type = "button";
      again.addEventListener("click", function () { loadObservations(pane); });
      m.appendChild(again); pane.appendChild(m);
      return;
    }
    pane.obsState = "done";
    renderObs({ pane: pane, sched: s.data, payouts: p.data.payouts, date: "", inv: "", open: {} });
  }

  // Investors for the filter: those on the note's active investments plus any in the payouts.
  function obsInvestorIds(o) {
    var seen = {}, ids = [];
    (noteData.investments || []).map(function (x) { return x["Investor ID"]; })
      .concat(o.payouts.map(function (p) { return p.investorId; }))
      .forEach(function (id) { if (id && !seen[id]) { seen[id] = true; ids.push(id); } });
    return ids.sort(function (a, b) { return noteWho(a).localeCompare(noteWho(b)); });
  }

  function obsPastDue(r) { return !r.result && r.actualDate < isoKey(new Date()); }   // the engine runs dates before today
  
  function renderObs(o) {
    var pane = o.pane;
    clearEl(pane);
    if (!o.sched.scheduleReady) {
      pane.appendChild(el("p", "muted obsnote", "This note has no observation schedule yet. The daily run creates it, so check again after the next run."));
      return;
    }
    var bar = el("div", "obsbar");
    var dSel = el("select"), d0 = el("option", null, "All dates");
    d0.value = ""; dSel.appendChild(d0);
    o.sched.rows.forEach(function (r) {
      var op = el("option", null, isoToDmy(r.actualDate) + (r.result ? "" : obsPastDue(r) ? " (pending run)" : " (upcoming)"));
      op.value = r.actualDate; dSel.appendChild(op);
    });
    addField(bar, "Observation date", dSel);
    var iSel = el("select"), i0 = el("option", null, "All investors");
    i0.value = ""; iSel.appendChild(i0);
    obsInvestorIds(o).forEach(function (id) { var op = el("option", null, noteWho(id)); op.value = id; iSel.appendChild(op); });
    addField(bar, "Investor", iSel);
    var sw = el("label", "obsswitch"), box = el("input");
    box.type = "checkbox";
    sw.appendChild(box); sw.appendChild(document.createTextNode("Show all investments"));
    bar.appendChild(sw);
    pane.appendChild(bar);
    o.sw = box;
    o.host = el("div");
    pane.appendChild(o.host);

    dSel.addEventListener("change", function () { o.date = dSel.value; drawObs(o); });
    iSel.addEventListener("change", function () { o.inv = iSel.value; drawObs(o); });
    box.addEventListener("change", function () {
      o.sched.rows.forEach(function (r) { o.open[r.actualDate] = box.checked; });
      drawObs(o);
    });
    drawObs(o);
  }

  // Payout cell lines: one per event type and status (and paid date, when released later).
  function payLines(ps) {
    var groups = [], idx = {};
    ps.forEach(function (p) {
      var later = p.status === "Paid" && p.paidDate && p.paidDate !== p.observationDate ? p.paidDate : "";
      var k = p.eventType + "|" + p.status + "|" + later;
      if (!idx[k]) { idx[k] = { type: p.eventType, status: p.status, later: later, sum: 0, hasAmt: false }; groups.push(idx[k]); }
      if (p.amount !== null && p.amount !== undefined && p.amount !== "") { idx[k].sum += Number(p.amount); idx[k].hasAmt = true; }
    });
    return groups.map(function (g) {
      var d = el("div", "payline");
      if (g.type !== "Coupon") d.appendChild(el("span", "muted2", (EVT_SHORT[g.type] || g.type) + " "));
      d.appendChild(el("span", null, g.hasAmt ? amt(g.sum) : "\u2014"));
      d.appendChild(pill(g.later ? "Paid " + isoToDmy(g.later) : g.status, PAY_CLS[g.status] || "lapsed"));
      return d;
    });
  }
  // Coupons from earlier dates that this date released (ledger rule 3).
  function releasedOn(list, date) {
    return list.filter(function (p) {
      return p.eventType === "Coupon" && p.status === "Paid" && p.paidDate === date && p.observationDate !== date;
    });
  }
  function releasedLine(rel) {
    if (!rel.length) return null;
    var sum = rel.reduce(function (a, p) { return a + (Number(p.amount) || 0); }, 0);
    return el("div", "released", "+" + amt(sum) + " released from memory");
  }

  function drawObs(o, focusDate) {
    var host = o.host, s = o.sched;
    clearEl(host);
    var rows = s.rows.filter(function (r) { return !o.date || r.actualDate === o.date; });
    var byInv = o.payouts.filter(function (p) { return !o.inv || p.investorId === o.inv; });
    var P = byInv.filter(function (p) { return !o.date || p.observationDate === o.date; });
    var by = {};
    P.forEach(function (p) { (by[p.observationDate] = by[p.observationDate] || []).push(p); });
    function hasLines(r) { return (by[r.actualDate] || []).length > 0 || releasedOn(byInv, r.actualDate).length > 0; }
    var openable = rows.filter(hasLines);
    o.sw.checked = openable.length > 0 && openable.every(function (r) { return o.open[r.actualDate]; });

    var rb = Number((noteData.header || {})["Redemption Barrier %"]);
    var wrap = el("div", "tablewrap"), t = el("table", "obstable"), hr = el("tr"), tb = el("tbody");
    t.setAttribute("aria-label", "Observations");
    ["Date", "Worst-of", "Coupon", "ER / Final", "Payout (" + val(s.currency) + ")"].forEach(function (c, i) {
      var th = el("th", i === 4 ? "r" : null, c); th.scope = "col"; hr.appendChild(th);
    });
    var thead = el("thead"); thead.appendChild(hr); t.appendChild(thead);

    rows.forEach(function (r) {
      var res = processedResult(r), ps = by[r.actualDate] || [], rel = releasedOn(byInv, r.actualDate);
      var lines = ps.length > 0 || rel.length > 0, open = lines && !!o.open[r.actualDate];
      var tr = el("tr", r.result || obsPastDue(r) ? null : "fut");

      var td = el("td", null, isoToDmy(r.actualDate));
      if (r.seq === s.nextSeq) td.appendChild(pill("Next", "next"));
      tr.appendChild(td);

      var tw = el("td");
      if (res) tw.textContent = pct(res.worstOfPct) + " " + (res.worstOfTicker || "");
      else if (r.result) tw.appendChild(pill("Price pending", "wait"));
      else if (obsPastDue(r)) tw.appendChild(pill("Pending observation run", "wait"));
      else tw.appendChild(el("span", "muted2", "Upcoming"));
      tr.appendChild(tw);

      var tc = el("td");
      tc.appendChild(el("span", "muted2", pct(r.couponBarrierPct)));
      if (res) {
        tc.appendChild(res.couponResult === "Paid"
          ? pill("Paid" + (res.couponPeriodsPaid > 1 ? " \u00d7" + res.couponPeriodsPaid : ""), "ok")
          : pill("Missed", "miss"));
      }
      tr.appendChild(tc);

      var te = el("td");
      if (r.isFinal) {
        te.appendChild(el("span", "muted2", "Final " + pct(isFinite(rb) ? rb : null)));
        if (res) te.appendChild(pill(res.finalResult, res.finalResult === "Pass" ? "ok" : "miss"));
      } else if (r.isEr) {
        te.appendChild(el("span", "muted2", pct(r.erBarrierPct)));
        if (res) te.appendChild(res.erResult === "Triggered" ? pill("Triggered", "ok") : el("span", "muted2", " Not triggered"));
      } else {
        te.textContent = "\u2014";
      }
      tr.appendChild(te);

      var tp = el("td", "r");
      if (!lines) tp.textContent = "\u2014";
      else {
        payLines(ps).forEach(function (n) { tp.appendChild(n); });
        var rl = releasedLine(rel); if (rl) tp.appendChild(rl);
        var tg = el("button", "link rowtoggle", open ? "Hide investments" : "Show investments");
        tg.type = "button";
        tg.setAttribute("aria-expanded", open ? "true" : "false");
        tg.setAttribute("data-date", r.actualDate);
        tg.addEventListener("click", function () { o.open[r.actualDate] = !open; drawObs(o, r.actualDate); });
        tp.appendChild(tg);
      }
      tr.appendChild(tp);
      tb.appendChild(tr);

      if (open) {
        var inv = {}, order = [];
        ps.concat(rel).forEach(function (p) {
          if (!inv[p.investmentId]) { inv[p.investmentId] = { own: [], rel: [], investorId: p.investorId }; order.push(p.investmentId); }
          inv[p.investmentId][p.observationDate === r.actualDate ? "own" : "rel"].push(p);
        });
        order.sort().forEach(function (id) {
          var x = inv[id], sr = el("tr", "sub");
          var c = el("td", null, id + " \u00b7 " + noteWho(x.investorId));
          c.colSpan = 4; sr.appendChild(c);
          var cp = el("td", "r");
          payLines(x.own).forEach(function (n) { cp.appendChild(n); });
          var rl2 = releasedLine(x.rel); if (rl2) cp.appendChild(rl2);
          sr.appendChild(cp);
          tb.appendChild(sr);
        });
      }
    });
    if (!rows.length) {
      var tr0 = el("tr"), td0 = el("td", null, "None.");
      td0.colSpan = 5; tr0.appendChild(td0); tb.appendChild(tr0);
    }
    t.appendChild(tb);

    // Totals for the current filters, per currency; each payout is counted once.
    var tot = {}, curs = [];
    P.forEach(function (p) {
      var c = p.currency || s.currency;
      if (!tot[c]) { tot[c] = { cp: 0, cm: 0, cl: 0, pp: 0, aw: 0 }; curs.push(c); }
      var x = tot[c], a = Number(p.amount) || 0;
      if (p.status === "Awaiting Amount") x.aw++;
      else if (p.eventType === "Coupon") {
        if (p.status === "Paid") x.cp += a; else if (p.status === "In-Memory") x.cm += a; else if (p.status === "Lapsed") x.cl += a;
      } else if (p.status === "Paid") x.pp += a;
    });
    var tf = el("tfoot"), ftr = el("tr"), ftd = el("td");
    ftd.colSpan = 5;
    if (!curs.length) ftd.textContent = "No payouts for this selection.";
    curs.forEach(function (c) {
      var x = tot[c], parts = ["Coupons paid " + amt(x.cp), "in memory " + amt(x.cm)];
      if (x.cl) parts.push("lapsed " + amt(x.cl));
      if (x.pp) parts.push("ER / redemption paid " + amt(x.pp));
      if (x.aw) parts.push(x.aw + " redemption" + (x.aw === 1 ? "" : "s") + " awaiting amount");
      ftd.appendChild(el("div", null, c + ": " + parts.join(" \u00b7 ")));
    });
    ftr.appendChild(ftd); tf.appendChild(ftr); t.appendChild(tf);

    wrap.appendChild(t); host.appendChild(wrap);
    if (focusDate) {
      var fb = host.querySelector('button[data-date="' + focusDate + '"]');
      if (fb) fb.focus();   // keyboard users keep their place after a row opens or closes
    }
  }

  
  // ---- Modify investments on the Notes page (note.modify: addInvestments, removeInvestmentIds) ----
  // Rules agreed 2026-11-26: investor picked from the list; Amount > 0 with at most 2 decimals;
  // NAV% > 0 with at most 6 decimals (default 100); Face Value = Amount x 100 / NAV%, shown to 2
  // decimals; Start Date a real date, not after the Final Fixing Date; duplicates use the server key
  // (investor, amount 2dp, NAV% 6dp, start date); at least one investment must remain, counting only
  // kept existing rows and complete new rows; Remove marks the row with Undo until Save.
  var noteData = null, inv = null; // inv: edit state while modifying, otherwise null

  function noteWho(id) {
    var ps = (noteData && noteData.profiles) || [];
    for (var i = 0; i < ps.length; i++) {
      if (ps[i]["Investor ID"] === id) return (String(ps[i]["First Name"] || "") + " " + String(ps[i]["Last Name"] || "")).trim() + " (" + id + ")";
    }
    return val(id);
  }
  function money(v) { var n = Number(v); return (v === "" || v == null || !isFinite(n)) ? val(v) : n.toFixed(2); }
  function clearEl(e) { while (e.firstChild) e.removeChild(e.firstChild); }

  function numCheck(text, label, places) {
    var v = String(text == null ? "" : text).trim();
    if (!v) return label + " is required.";
    if (!/^\d+(\.\d+)?$/.test(v)) return label + " must be a number.";
    if ((v.split(".")[1] || "").length > places) return label + " can have at most " + places + " decimals.";
    if (Number(v) <= 0) return label + " must be greater than 0.";
    return "";
  }
  function faceText(a, n) {
    return (numCheck(a, "a", 2) || numCheck(n, "n", 6)) ? "" : (Number(a) * 100 / Number(n)).toFixed(2);
  }
  function investmentKey(investorId, amount, nav, startDate) {
    var d = DateField.parse(startDate);
    return [String(investorId || "").toUpperCase(), Number(amount).toFixed(2), Number(nav).toFixed(6), d ? DateField.format(d) : ""].join("|");
  }

  // A new row nobody has touched (no investor, amount or date, NAV% still 100) is ignored on Save.
  function rowBlank(r) {
    var nav = r.nav.value.trim();
    return !r.picker.getId() && !r.picker.input.value.trim() && !r.amount.value.trim() &&
      (nav === "" || nav === "100") && !r.date.input.value.trim();
  }
  function activeRows() { return inv ? inv.rows.filter(function (r) { return !rowBlank(r); }) : []; }
  function notesDirty() { return !!inv && (activeRows().length > 0 || Object.keys(inv.removed).length > 0); }
  window.addEventListener("beforeunload", function (ev) { if (notesDirty() || addDirty()) { ev.preventDefault(); ev.returnValue = ""; } });

  function closeModifyPopups() {
    if (inv) inv.rows.forEach(function (r) { r.picker.close(); r.date.close(); });
  }

  function investmentsSection() {
    var s = el("section", "block");
    s.id = "invSection";
    showInvestmentsView(s);
    return s;
  }
  function blockHead(title, buttonText, onClick) {
    var head = el("div", "blockhead");
    head.appendChild(el("h3", null, title));
    if (buttonText) {
      var b = el("button", "secondary auto small", buttonText);
      b.type = "button";
      b.addEventListener("click", onClick);
      head.appendChild(b);
    }
    return head;
  }
  function showInvestmentsView(s) {
    clearEl(s);
    s.appendChild(blockHead("Investments", "Modify investments", startModify));
    s.appendChild(table("Investments", ["Investment ID", "Investor", "Amount", "NAV%", "Face value", "Start date"],
      (noteData.investments || []).map(function (x) {
        return [x.Investment_ID, noteWho(x["Investor ID"]), x.Amount, x["NAV%"], money(x["Face Value"]), x["Start Date"]];
      })));
  }

  // The investor list for the picker comes from investor.list (shared with the Investors page).
  async function ensureInvestors() {
    if (investorsLoaded) return { ok: true };
    var tok = token, r = await callApi("investor.list", { query: "" }, tok);
    if (tok !== token) return { ok: false, stale: true };
    if (r.ok && r.data && Array.isArray(r.data.investors)) { allInvestors = r.data.investors; investorsLoaded = true; return { ok: true }; }
    return r;
  }

  async function startModify() {
    if (!window.DateField || !window.InvestorPicker) {
      setMsg("The date or investor field did not load. Hard refresh (Ctrl+Shift+R), and check that datefield.js and investorpick.js are on the site.", "err");
      return;
    }
    var seq = noteSeq, tok = token, btn = this;
    busy(btn, true); setMsg("Loading investors...");
    var r = await ensureInvestors();
    busy(btn, false);
    if (seq !== noteSeq || tok !== token || r.stale) return;
    if (!r.ok) {
      if (r.error && r.error.code === "UNAUTHENTICATED") { sessionEnded(); return; }
      setMsg(errText(r.error), "err"); return;
    }
    setMsg("");
    inv = { rows: [], removed: {}, ffd: String((noteData.header || {})["Final Fixing Date"] || "") };
    renderModify($("invSection"));
  }

  function setInvMsg(text, cls, list) {
    var m = $("invMsg");
    clearEl(m);
    m.className = cls || "";
    if (text) m.appendChild(el("span", null, text));
    if (list && list.length) {
      var ul = el("ul", "errlist");
      list.forEach(function (t) { ul.appendChild(el("li", null, t)); });
      m.appendChild(ul);
    }
  }

  function renderModify(s) {
    clearEl(s);
    s.appendChild(blockHead("Modify investments"));
    s.appendChild(el("p", "muted small count",
      "Add or remove investments for this note. Start Date cannot be after the Final Fixing Date (" + val(inv.ffd) + "). " +
      "A removed investment stays in the sheet marked Removed. Nothing is saved until you press Save changes."));

    var wrap = el("div", "tablewrap"), t = el("table", "edittable"), hr = el("tr"), tb = el("tbody");
    t.setAttribute("aria-label", "Modify investments");
    [["Investment ID", ""], ["Investor", "c-inv"], ["Amount", "c-amt"], ["NAV%", "c-nav"], ["Face value", "c-face"], ["Start date", "c-date"], ["", ""]]
      .forEach(function (c) { var th = el("th", c[1] || null, c[0]); th.scope = "col"; hr.appendChild(th); });
    var thead = el("thead"); thead.appendChild(hr); t.appendChild(thead);
    tb.id = "invBody";
    (noteData.investments || []).forEach(function (x) { tb.appendChild(existingRow(x)); });
    t.appendChild(tb); wrap.appendChild(t); s.appendChild(wrap);

    var add = el("button", "secondary auto small addrow", "+ New investment");
    add.type = "button";
    add.addEventListener("click", function () { addRow(true); });
    s.appendChild(add);

    var pending = el("p", "muted small count"); pending.id = "invPending"; s.appendChild(pending);
    var m = el("div"); m.id = "invMsg"; m.setAttribute("role", "status"); s.appendChild(m);

    var actions = el("div", "actions");
    var save = el("button", "primary inline", "Save changes"); save.type = "button"; save.id = "invSave";
    save.addEventListener("click", saveModify);
    var cancel = el("button", "secondary auto", "Cancel"); cancel.type = "button";
    cancel.addEventListener("click", cancelModify);
    actions.appendChild(save); actions.appendChild(cancel);
    s.appendChild(actions);

    updatePending();
  }

  function existingRow(x) {
    var id = x.Investment_ID, tr = el("tr");
    var idCell = el("td"); idCell.appendChild(el("span", "strike", val(id)));
    var tag = el("span", "tag", "To be removed"); tag.hidden = true; idCell.appendChild(tag);
    tr.appendChild(idCell);
    [noteWho(x["Investor ID"]), x.Amount, x["NAV%"], money(x["Face Value"]), x["Start Date"]].forEach(function (v) {
      var td = el("td"); td.appendChild(el("span", "strike", val(v))); tr.appendChild(td);
    });
    var act = el("td"), b = el("button", "link", "Remove");
    b.type = "button";
    b.setAttribute("aria-label", "Remove " + id);
    b.addEventListener("click", function () { toggleRemove(id, tr, b, tag); });
    act.appendChild(b); tr.appendChild(act);
    return tr;
  }

  function remainingCount() {
    var kept = (noteData.investments || []).filter(function (x) { return !inv.removed[x.Investment_ID]; }).length;
    return kept + inv.rows.filter(function (r) { return !Object.keys(rowErrors(r)).length; }).length;
  }

  function toggleRemove(id, tr, b, tag) {
    if (inv.removed[id]) {
      delete inv.removed[id];
    } else {
      if (remainingCount() - 1 < 1) {
        setInvMsg("At least one investment must remain. Complete a new investment first if you want to replace this one.", "err");
        return;
      }
      inv.removed[id] = true;
    }
    var on = !!inv.removed[id];
    tr.classList.toggle("removing", on);
    tag.hidden = !on;
    b.textContent = on ? "Undo" : "Remove";
    b.setAttribute("aria-label", (on ? "Undo removing " : "Remove ") + id);
    setInvMsg("");
    updatePending();
  }

  function cellInput(cls, attrs) {
    var i = el("input", "cell " + cls);
    Object.keys(attrs || {}).forEach(function (k) { i.setAttribute(k, attrs[k]); });
    return i;
  }
  function errSpan() { var e = el("span", "cellerr"); e.hidden = true; return e; }

  function addRow(focus) {
    var r = {}, tr = el("tr", "newrow");
    r.tr = tr;
    r.idCell = el("td"); r.idCell.appendChild(el("span", "badge newbadge", "New"));
    tr.appendChild(r.idCell);

    var tdI = el("td", "c-inv"), pin = cellInput("pickinput", { "aria-label": "Investor" });
    r.eInv = errSpan(); tdI.appendChild(pin); tdI.appendChild(r.eInv); tr.appendChild(tdI);

    var tdA = el("td", "c-amt");
    r.amount = cellInput("num", { inputmode: "decimal", maxlength: "18", autocomplete: "off", "aria-label": "Amount" });
    r.eAmt = errSpan(); tdA.appendChild(r.amount); tdA.appendChild(r.eAmt); tr.appendChild(tdA);

    var tdN = el("td", "c-nav");
    r.nav = cellInput("num", { inputmode: "decimal", maxlength: "12", autocomplete: "off", "aria-label": "NAV%" });
    r.nav.value = "100";
    r.eNav = errSpan(); tdN.appendChild(r.nav); tdN.appendChild(r.eNav); tr.appendChild(tdN);

    var tdF = el("td", "c-face");
    r.face = cellInput("num", { readonly: "readonly", tabindex: "-1", "aria-label": "Face value (calculated)" });
    tdF.appendChild(r.face); tr.appendChild(tdF);

    var tdD = el("td", "c-date"), din = cellInput("", {});
    r.eDate = errSpan(); tdD.appendChild(din); tdD.appendChild(r.eDate); tr.appendChild(tdD);

    var tdX = el("td"), del = el("button", "link", "Delete");
    del.type = "button";
    del.addEventListener("click", function () { deleteRow(r); });
    tdX.appendChild(del); tr.appendChild(tdX);

    $("invBody").appendChild(tr);
    r.picker = InvestorPicker.attach(pin, { source: function () { return allInvestors; }, loaded: function () { return investorsLoaded; } });
    r.date = DateField.attach(din, { label: "Start Date", required: true, max: inv.ffd || null, maxLabel: "the Final Fixing Date" });
    din.setAttribute("aria-label", "Start Date");

    function refreshFace() { r.face.value = faceText(r.amount.value, r.nav.value); }
    [r.amount, r.nav].forEach(function (i) {
      i.addEventListener("input", function () {
        var c = i.value.replace(/[^\d.]/g, "");
        if (c !== i.value) i.value = c;
        refreshFace(); showRowErrors(r, {}, i === r.amount ? "amount" : "nav"); updatePending();
      });
    });
    r.amount.addEventListener("blur", function () { showRowErrors(r, rowErrors(r), "amount"); updatePending(); });
    r.nav.addEventListener("blur", function () { showRowErrors(r, rowErrors(r), "nav"); updatePending(); });
    pin.addEventListener("investorchange", function () { showRowErrors(r, rowErrors(r), "investor"); updatePending(); });
    din.addEventListener("datechange", function () { showRowErrors(r, rowErrors(r), "date"); updatePending(); });

    inv.rows.push(r);
    renumber();
    refreshFace();
    updatePending();
    if (focus) pin.focus();
  }

  function deleteRow(r) {
    r.picker.close(); r.date.close();
    inv.rows.splice(inv.rows.indexOf(r), 1);
    r.tr.parentNode.removeChild(r.tr);
    renumber(); setInvMsg(""); updatePending();
  }
  function renumber() {
    inv.rows.forEach(function (r, i) { r.no = i + 1; r.idCell.firstChild.textContent = "New " + r.no; });
  }

  function rowErrors(r) {
    var e = {}, a = numCheck(r.amount.value, "Amount", 2), n = numCheck(r.nav.value, "NAV%", 6), d = r.date.check();
    if (!r.picker.getId()) e.investor = "Investor is required.";
    if (a) e.amount = a;
    if (n) e.nav = n;
    if (d) e.date = d;
    return e;
  }
  // Shows the errors for one field (only) or for every field of the row.
  function showRowErrors(r, e, only) {
    [["investor", r.eInv, function (m) { r.picker.setError(m); }],
     ["amount", r.eAmt, function (m) { r.amount.classList.toggle("invalid", !!m); }],
     ["nav", r.eNav, function (m) { r.nav.classList.toggle("invalid", !!m); }],
     ["date", r.eDate, function (m) { r.date.setError(m); }]].forEach(function (f) {
      if (only && only !== f[0]) return;
      var m = e[f[0]] || "";
      f[1].textContent = m; f[1].hidden = !m; f[2](m);
    });
  }

  function updatePending() {
    if (!inv) return;
    var a = activeRows().length, rm = Object.keys(inv.removed).length, p = [];
    if (a) p.push(a + (a === 1 ? " investment" : " investments") + " to add");
    if (rm) p.push(rm + " to remove (" + Object.keys(inv.removed).join(", ") + ")");
    $("invPending").textContent = p.length ? "Pending: " + p.join("; ") + "." : "No changes yet.";
  }

  function cancelModify() {
    if (notesDirty() && !confirm("Discard your unsaved investment changes?")) return;
    closeModifyPopups();
    inv = null;
    showInvestmentsView($("invSection"));
  }

  // Server messages number the new investments "Investment row N"; the screen calls them "New N".
  // Untouched rows are not sent, so the server's row N is the Nth row actually sent.
  function screenText(msg, sent) {
    return String(msg || "").replace(/Investment row (\d+)/g, function (m, n) {
      var r = sent && sent[Number(n) - 1];
      return "New investment " + (r ? r.no : n);
    });
  }

  async function saveModify() {
    var errs = [], removeIds = Object.keys(inv.removed), rows = activeRows();
    if (!rows.length && !removeIds.length) { setInvMsg("No changes to save."); return; }

    inv.rows.forEach(function (r) { if (rowBlank(r)) showRowErrors(r, {}); });
    rows.forEach(function (r) {
      var e = rowErrors(r);
      showRowErrors(r, e);
      Object.keys(e).forEach(function (k) { errs.push("New investment " + r.no + ": " + e[k]); });
    });
    if (!errs.length) {
      var existing = {}, seen = {};
      (noteData.investments || []).forEach(function (x) {
        if (!inv.removed[x.Investment_ID]) existing[investmentKey(x["Investor ID"], x.Amount, x["NAV%"], x["Start Date"])] = x.Investment_ID;
      });
      rows.forEach(function (r) {
        var k = investmentKey(r.picker.getId(), r.amount.value, r.nav.value, r.date.getValue());
        if (existing[k]) errs.push("New investment " + r.no + " matches " + existing[k] + " (same investor, amount, NAV% and start date).");
        else if (seen[k]) errs.push("New investment " + r.no + " matches new investment " + seen[k] + " (same investor, amount, NAV% and start date).");
        else seen[k] = r.no;
      });
    }
    if (!errs.length && remainingCount() < 1) errs.push("At least one investment must remain on the note.");
    if (errs.length) { setInvMsg("Please correct the following:", "err", errs); return; }

    if (removeIds.length) {
      var names = removeIds.map(function (id) {
        var x = (noteData.investments || []).filter(function (y) { return y.Investment_ID === id; })[0];
        return id + (x ? " (" + noteWho(x["Investor ID"]) + ")" : "");
      });
      if (!confirm("Remove " + names.join(", ") + "?\n\nThe investment stays in the sheet marked Removed. Its payouts, charges and messages are kept but no longer shown or processed.")) return;
    }

    var isin = String((noteData.header || {}).ISIN || "").toUpperCase(), seq = noteSeq, tok = token, btn = $("invSave");
    var p = { isin: isin };
    if (rows.length) {
      p.addInvestments = rows.map(function (r) {
        return { investorId: r.picker.getId(), amount: Number(r.amount.value), nav: Number(r.nav.value), startDate: r.date.getValue() };
      });
    }
    if (removeIds.length) p.removeInvestmentIds = removeIds;

    busy(btn, true); setInvMsg("Saving...");
    var r = await callApi("note.modify", p, tok);
    if (seq !== noteSeq || tok !== token || !inv) return;
    if (!r.ok) {
      busy(btn, false);
      if (r.error && r.error.code === "UNAUTHENTICATED") { sessionEnded(); return; }
      if (r.error && r.error.code === "NETWORK_ERROR") {
        setInvMsg("Could not confirm the save. Search for " + isin + " again to see whether the change went through before trying again.", "err");
        return;
      }
      setInvMsg(screenText(errText(r.error), rows), "err");
      return;
    }
    var done = String(r.data && r.data.message || "Saved.");
    if (removeIds.length && r.data && typeof r.data.removed === "number" && r.data.removed !== removeIds.length) {
      done += " " + r.data.removed + " of " + removeIds.length + " removals applied; the others were already removed.";
    }
    closeModifyPopups();
    inv = null;
    loadNotes(); // investment counts changed; refresh the search list in the background
    var g = await callApi("note.get", { isin: isin }, tok);
    if (seq !== noteSeq || tok !== token) return;
    if (g.ok && g.data) { renderNote(g.data); setMsg(done, "ok"); return; }
    if (g.error && g.error.code === "UNAUTHENTICATED") { sessionEnded(); return; }
    showInvestmentsView($("invSection"));
    setMsg(done + " The note could not be refreshed; search for it again.", "ok");
  }

  // ---- Add note (note.add), built one step at a time. Sub-task 1 (2026-11-27): shell + Note step ----
  // Rules agreed 2026-11-27: ISIN 12 letters or digits, not already on the note list; Currency USD, EUR,
  // GBP, CHF or AED (default USD); Initial Fixing <= Issue < Final Fixing <= Redemption Date, all four
  // business days (no weekend, no NYSE holiday); Term a whole number of months > 0; Redemption
  // Barrier % 0 or more. The server (saveAdd / validateHeader_) applies the same rules.
  var ADD_STEPS = [["note", "Note"], ["underlyings", "Underlyings"], ["coupon", "Coupon"],
    ["er", "ER"], ["investments", "Investments"], ["review", "Review"]];
  var ADD_BUILT = { note: true, underlyings: true, coupon: true, er: true, investments: true, review: true };
  var CURRENCIES = ["USD", "EUR", "GBP", "CHF", "AED"];
  var add = null; // state while adding, otherwise null

  // NYSE holidays (lookup.holidayCalendar), loaded once per sign-in when Add opens.
  var holidays = null, holidaysFailed = false, holidaySeq = 0;
  async function loadHolidays() {
    if (holidays) return;
    var seq = ++holidaySeq, tok = token;
    holidaysFailed = false;
    var r = await callApi("lookup.holidayCalendar", {}, tok);
    if (seq !== holidaySeq || tok !== token) return;
    if (r.ok && r.data && r.data.found && Array.isArray(r.data.dates)) holidays = new Set(r.data.dates);
    else if (r.error && r.error.code === "UNAUTHENTICATED") { sessionEnded(); return; }
    else holidaysFailed = true;
    if (add) { refreshNoteErrors(); if (add.c) refreshCouponErrors(); if (add.r) refreshErErrors(); renderStepBar(); }
  }
  function isoKey(d) { return d.getFullYear() + "-" + String(d.getMonth() + 1).padStart(2, "0") + "-" + String(d.getDate()).padStart(2, "0"); }

  function addDirty() {
    if (!add) return false;
    var f = add.f;
    return !!(f.isin.value.trim() || f.term.value.trim() || f.rbar.value.trim() || f.currency.value !== "USD" ||
      ["ifd", "issue", "ffd", "red"].some(function (k) { return f[k].getValue(); }) ||
      (add.u && add.u.rows.some(function (r) { return !underlyingBlank(r); })) || couponDirty() || erDirty() || ivDirty());
  }

  function addField(grid, label, input, hint) {
    var d = el("div", "field");
    var l = el("label", null, label);
    input.id = "add_" + Math.random().toString(36).slice(2, 9);
    l.htmlFor = input.id;
    d.appendChild(l); d.appendChild(input);
    if (hint) d.appendChild(el("span", "muted small fieldhint", hint));
    var e = el("span", "cellerr"); e.hidden = true; d.appendChild(e);
    grid.appendChild(d);
    return e;
  }
  function textInput(attrs) {
    var i = el("input");
    i.type = "text";
    Object.keys(attrs || {}).forEach(function (k) { i.setAttribute(k, attrs[k]); });
    return i;
  }

  function buildNoteStep() {
    var s = el("div"), f = {}, e = {};
    var g1 = el("div", "formgrid");
    f.isin = textInput({ maxlength: "12", autocomplete: "off", autocapitalize: "characters", spellcheck: "false", placeholder: "12 letters or digits" });
    f.isin.classList.add("upper");
    e.isin = addField(g1, "ISIN", f.isin);
    f.currency = el("select");
    CURRENCIES.forEach(function (c) { var o = el("option", null, c); o.value = c; f.currency.appendChild(o); });
    f.currency.value = "USD";
    e.currency = addField(g1, "Currency", f.currency);
    var ifd = textInput(), issue = textInput();
    e.ifd = addField(g1, "Initial Fixing Date", ifd);
    e.issue = addField(g1, "Issue Date", issue);
    f.term = textInput({ inputmode: "numeric", maxlength: "3", autocomplete: "off" });
    e.term = addField(g1, "Term (Months)", f.term);
    s.appendChild(block("Note details", g1));

    var g2 = el("div", "formgrid");
    var ffd = textInput(), red = textInput();
    e.ffd = addField(g2, "Final Fixing Date", ffd);
    e.red = addField(g2, "Redemption Date", red);
    f.rbar = textInput({ inputmode: "decimal", maxlength: "10", autocomplete: "off" });
    e.rbar = addField(g2, "Redemption Barrier %", f.rbar);
    s.appendChild(block("Redemption", g2));
    s.appendChild(el("p", "muted small count", "All four dates must be business days (no weekend or NYSE holiday), in this order: " +
      "Initial Fixing Date, Issue Date, Final Fixing Date, Redemption Date. The Issue Date can equal the Initial Fixing Date, " +
      "and the Redemption Date can equal the Final Fixing Date."));

    // Date fields are attached once the inputs are in the page (DateField wraps each input).
    add.pendingDates = [[ifd, "ifd", "Initial Fixing Date"], [issue, "issue", "Issue Date"],
      [ffd, "ffd", "Final Fixing Date"], [red, "red", "Redemption Date"]];
    add.f = f; add.e = e;

    f.isin.addEventListener("input", function () {
      var c = f.isin.value.toUpperCase().replace(/[^A-Z0-9]/g, "");
      if (c !== f.isin.value) f.isin.value = c;
      showNoteErrors({}, "isin");
    });
    f.term.addEventListener("input", function () {
      var c = f.term.value.replace(/\D/g, "");
      if (c !== f.term.value) f.term.value = c;
      showNoteErrors({}, "term");
    });
    f.rbar.addEventListener("input", function () {
      var c = f.rbar.value.replace(/[^\d.]/g, "");
      if (c !== f.rbar.value) f.rbar.value = c;
      showNoteErrors({}, "rbar");
    });
    ["isin", "term", "rbar"].forEach(function (k) {
      f[k].addEventListener("blur", function () { touch(k); });
    });
    f.currency.addEventListener("change", function () { renderStepBar(); });
    return s;
  }
  function attachNoteDates() {
    add.pendingDates.forEach(function (p) {
      var h = DateField.attach(p[0], { label: p[2], required: true });
      add.f[p[1]] = h;
      p[0].addEventListener("datechange", function () {
        add.touched[p[1]] = true;
        // A date change can fix or break the order of the others, so recheck every touched date.
        refreshNoteErrors();
        if (p[1] === "ffd" && add.iv) { syncIvMax(); refreshIvErrors(); }
        renderStepBar();
      });
    });
    add.pendingDates = null;
  }
  function touch(k) { add.touched[k] = true; refreshNoteErrors(); renderStepBar(); }

  function dateRule(h, label, e, key) {
    var m = h.check();
    if (m) { e[key] = m; return null; }
    var d = h.getDate();
    if (d.getDay() === 0 || d.getDay() === 6) { e[key] = label + " must be a business day; weekends are not allowed."; return d; }
    if (holidays && holidays.has(isoKey(d))) e[key] = label + " must be a business day; " + isoKey(d) + " is an NYSE holiday.";
    return d;
  }
  function noteErrors() {
    var f = add.f, e = {};
    var isin = f.isin.value.trim().toUpperCase();
    if (!isin) e.isin = "ISIN is required.";
    else if (!/^[A-Z0-9]{12}$/.test(isin)) e.isin = "ISIN must be 12 letters or digits.";
    else if (notesList.some(function (n) { return String(n.isin).toUpperCase() === isin; })) {
      e.isin = "ISIN " + isin + " already exists. Find it with the search to view or modify it.";
    }
    var ifd = dateRule(f.ifd, "Initial Fixing Date", e, "ifd");
    var issue = dateRule(f.issue, "Issue Date", e, "issue");
    var ffd = dateRule(f.ffd, "Final Fixing Date", e, "ffd");
    var red = dateRule(f.red, "Redemption Date", e, "red");
    if (ifd && issue && !e.issue && issue < ifd) e.issue = "Issue Date cannot be before the Initial Fixing Date.";
    if (issue && ffd && !e.ffd && ffd <= issue) e.ffd = "Final Fixing Date must be after the Issue Date.";
    if (ffd && red && !e.red && red < ffd) e.red = "Redemption Date cannot be before the Final Fixing Date.";
    var t = f.term.value.trim();
    if (!t) e.term = "Term (Months) is required.";
    else if (!/^\d+$/.test(t) || Number(t) <= 0) e.term = "Term (Months) must be a whole number greater than 0.";
    var b = f.rbar.value.trim();
    if (!b) e.rbar = "Redemption Barrier % is required.";
    else if (!/^\d+(\.\d+)?$/.test(b)) e.rbar = "Redemption Barrier % must be a number (0 or more).";
    return e;
  }
  // The calendar check is for the whole step, not one field.
  function calendarProblem() {
    if (holidaysFailed) return "NYSE_Holidays could not be loaded, so business days cannot be checked. Reload the page to try again.";
    if (!holidays) return "The holiday calendar is still loading.";
    return "";
  }
  // Shows errors for touched fields only (all fields once Next or a step change has been tried).
  function refreshNoteErrors() {
    var e = noteErrors(), shown = {};
    Object.keys(e).forEach(function (k) { if (add.touched[k] || add.showAll.note) shown[k] = e[k]; });
    showNoteErrors(shown);
  }
  function showNoteErrors(e, only) {
    var f = add.f;
    ["isin", "currency", "ifd", "issue", "term", "ffd", "red", "rbar"].forEach(function (k) {
      if (only && only !== k) return;
      var m = e[k] || "", span = add.e[k];
      span.textContent = m; span.hidden = !m;
      if (f[k].setError) f[k].setError(m);
      else f[k].classList.toggle("invalid", !!m);
    });
  }

  // Every message that stops Next on a step (the same list decides the step's dot).
  function stepErrorList(key) {
    if (key === "note") {
      var e = noteErrors(), list = Object.keys(e).map(function (k) { return e[k]; });
      var cal = calendarProblem();
      if (cal) list.unshift(cal);
      return list;
    }
    if (key === "underlyings") return underlyingErrorList();
    if (key === "coupon") return couponErrorList();
    if (key === "er") return erErrorList();
    if (key === "investments") return ivErrorList();
    if (key === "review") return allProblems();
    return [];
  }
  function refreshStepErrors(key) {
    if (key === "note") refreshNoteErrors();
    else if (key === "underlyings") refreshUnderlyingErrors();
    else if (key === "coupon") refreshCouponErrors();
    else if (key === "er") refreshErErrors();
    else if (key === "investments") refreshIvErrors();
  }
  function stepStatus(key) {
    if (!ADD_BUILT[key]) return "";
    if (!stepErrorList(key).length) return "done";
    return add.showAll[key] ? "err" : "";
  }
  // The buttons are built once and only updated here: rebuilding them on a field's blur would
  // swallow the click that caused the blur.
  function renderStepBar() {
    if (!add) return;
    var bar = add.bar;
    if (!bar.children.length) {
      ADD_STEPS.forEach(function (s, i) {
        var b = el("button", "stepbtn");
        b.type = "button";
        b.appendChild(el("span", "stepdot"));
        b.appendChild(el("span", null, (i + 1) + ". " + s[1]));
        b.addEventListener("click", function () { goStep(i, false); });
        bar.appendChild(b);
      });
    }
    ADD_STEPS.forEach(function (s, i) {
      var st = stepStatus(s[0]), b = bar.children[i];
      b.className = "stepbtn" + (st ? " " + st : "");
      if (i === add.step) b.setAttribute("aria-current", "step"); else b.removeAttribute("aria-current");
      b.setAttribute("aria-label", s[1] + (st === "done" ? ", complete" : st === "err" ? ", needs attention" : ""));
    });
    var last = add.step === ADD_STEPS.length - 1;
    add.prev.disabled = add.step === 0 || !!add.saving;
    add.next.hidden = last;
    add.save.hidden = !last;
    add.save.disabled = !!add.saving || (last && allProblems().length > 0);
    add.cancel.disabled = !!add.saving;
  }

  function setAddMsg(text, cls, list) {
    var m = add.msg;
    clearEl(m);
    m.className = cls || "";
    if (text) m.appendChild(el("span", null, text));
    if (list && list.length) {
      var ul = el("ul", "errlist");
      list.forEach(function (t) { ul.appendChild(el("li", null, t)); });
      m.appendChild(ul);
    }
  }

  // Next checks the current step; picking a step in the bar never blocks, but marks the step left.
  function goStep(i, checked) {
    if (add.saving) return;
    var key = ADD_STEPS[add.step][0];
    if (ADD_BUILT[key]) {
      add.showAll[key] = true;
      refreshStepErrors(key);
      if (checked) {
        var errs = stepErrorList(key);
        if (errs.length) {
          setAddMsg("Please correct the following before going on:", "err", errs); renderStepBar();
          var bad = paneFields(add.panes[key]).filter(function (f) { return f.classList.contains("invalid"); })[0];
          if (bad) bad.focus();
          return;
        }
      }
    }
    closeAddPopups();
    add.step = i;
    setAddMsg("");
    ADD_STEPS.forEach(function (s, n) { add.panes[s[0]].hidden = n !== i; });
    if (ADD_STEPS[i][0] === "coupon") refreshCouponErrors();
    if (ADD_STEPS[i][0] === "er") refreshErErrors();
    if (ADD_STEPS[i][0] === "investments") { syncIvMax(); refreshIvStatus(); refreshIvErrors(); }
    if (ADD_STEPS[i][0] === "review") {
      // Review checks every step, so every step now shows its errors and its red dot.
      ADD_STEPS.forEach(function (s) { add.showAll[s[0]] = true; refreshStepErrors(s[0]); });
      syncIvMax(); refreshIvErrors();
      renderReview();
    }
    renderStepBar();
    // Keyboard users carry on inside the step: focus its first field, not the step bar.
    var target = paneFields(add.panes[ADD_STEPS[i][0]])[0];
    (target || add.bar.querySelectorAll("button")[i]).focus();
  }

  // The fields of a step pane a keyboard user can reach, in page order. A Y/N group counts once, as its
  // selected button (Tab lands there first).
  function paneFields(pane) {
    var out = [];
    Array.prototype.forEach.call(pane.querySelectorAll("input, select, textarea, button"), function (f) {
      if (f.disabled || f.readOnly || f.tabIndex < 0 || f.offsetParent === null) return;
      var g = f.closest(".pills");
      if (g) { if (f.getAttribute("aria-checked") !== "true") return; }
      out.push(f);
    });
    return out;
  }

  // ---- Add note, sub-task 2 (2026-11-27): Underlyings step ----
  // Rules (server validateUnderlying_ + saveAdd): Company letters, digits, spaces and & . ( ) ' - ;
  // Exchange and Ticker letters and digits (max 10, as legacy); Buy Price > 0 with at most 2 decimals;
  // 1 to 20 underlyings; a ticker only once per note (any case). A row left completely blank is ignored.
  var MAX_UNDERLYINGS = 20;
  var COMPANY_RE = /^[A-Za-z0-9 &.()'-]+$/, ALNUM_RE = /^[A-Za-z0-9]+$/, PRICE_RE = /^\d+(\.\d{1,2})?$/;

  function buildUnderlyingsStep() {
    var s = el("div");
    s.appendChild(el("p", "muted small count",
      "Type 2 or more letters of a company or ticker to pick an underlying used on another note; the buy price is always entered here. " +
      "Up to " + MAX_UNDERLYINGS + " underlyings, each ticker once."));
    var wrap = el("div", "tablewrap"), t = el("table", "edittable"), hr = el("tr"), tb = el("tbody");
    t.setAttribute("aria-label", "Underlyings");
    [["#", ""], ["Company", "c-co"], ["Exchange", "c-ex"], ["Ticker", "c-tk"], ["Buy price", "c-bp"], ["", ""]]
      .forEach(function (c) { var th = el("th", c[1] || null, c[0]); th.scope = "col"; hr.appendChild(th); });
    var thead = el("thead"); thead.appendChild(hr); t.appendChild(thead);
    t.appendChild(tb); wrap.appendChild(t); s.appendChild(wrap);
    add.u = { rows: [], body: tb };
    add.u.addBtn = el("button", "secondary auto small addrow", "+ Add underlying");
    add.u.addBtn.type = "button";
    add.u.addBtn.addEventListener("click", function () { addUnderlyingRow(true); });
    s.appendChild(add.u.addBtn);
    return s;
  }

  function addUnderlyingRow(focus) {
    var r = { touched: {} }, tr = el("tr");
    r.tr = tr;
    r.noCell = el("td"); r.noCell.appendChild(el("span", "rowno")); tr.appendChild(r.noCell);
    function cell(cls, input) {
      var td = el("td", cls), e = el("span", "cellerr"); e.hidden = true;
      td.appendChild(input); td.appendChild(e); tr.appendChild(td);
      return e;
    }
    r.company = cellInput("", { maxlength: "100", autocomplete: "off", "aria-label": "Company" });
    r.eCompany = cell("c-co", r.company);
    r.exchange = cellInput("", { maxlength: "10", autocomplete: "off", "aria-label": "Stock exchange" });
    r.eExchange = cell("c-ex", r.exchange);
    r.ticker = cellInput("", { maxlength: "10", autocomplete: "off", "aria-label": "Ticker" });
    r.eTicker = cell("c-tk", r.ticker);
    r.price = cellInput("num", { inputmode: "decimal", maxlength: "10", autocomplete: "off", "aria-label": "Buy price" });
    r.ePrice = cell("c-bp", r.price);
    var tdX = el("td"); r.del = el("button", "link", "Delete"); r.del.type = "button";
    r.del.addEventListener("click", function () { deleteUnderlyingRow(r); });
    tdX.appendChild(r.del); tr.appendChild(tdX);
    add.u.body.appendChild(tr);

    function picked(m) {
      r.company.value = m.companyName; r.exchange.value = m.stockExchange; r.ticker.value = m.ticker;
      ["company", "exchange", "ticker"].forEach(function (k) { r.touched[k] = true; });
      refreshUnderlyingErrors(); renderStepBar();
      r.price.focus();
    }
    r.pickers = window.UnderlyingPicker ? [r.company, r.ticker].map(function (i) {
      return UnderlyingPicker.attach(i, {
        source: function () { return underlyingList; },
        status: function () { return notesLoaded ? "ok" : notesFailed ? "failed" : "loading"; },
        onPick: picked
      });
    }) : [];

    [["company", null], ["exchange", /[^A-Za-z0-9]/g], ["ticker", /[^A-Za-z0-9]/g], ["price", /[^\d.]/g]].forEach(function (p) {
      var i = r[p[0]];
      i.addEventListener("input", function () {
        if (p[1]) { var c = i.value.replace(p[1], ""); if (c !== i.value) i.value = c; }
        showUnderlyingRowErrors(r, {}, p[0]); renderStepBar();
      });
      i.addEventListener("blur", function () { r.touched[p[0]] = true; refreshUnderlyingErrors(); renderStepBar(); });
    });

    add.u.rows.push(r);
    renumberUnderlyings();
    if (focus) r.company.focus();
  }

  function deleteUnderlyingRow(r) {
    if (add.u.rows.length <= 1) return;
    r.pickers.forEach(function (p) { p.close(); });
    add.u.rows.splice(add.u.rows.indexOf(r), 1);
    r.tr.parentNode.removeChild(r.tr);
    renumberUnderlyings(); refreshUnderlyingErrors(); renderStepBar();
  }
  function renumberUnderlyings() {
    add.u.rows.forEach(function (r, i) {
      r.no = i + 1;
      r.noCell.firstChild.textContent = String(i + 1);
      r.del.disabled = add.u.rows.length <= 1;
      r.del.setAttribute("aria-label", "Delete underlying " + (i + 1));
    });
    add.u.addBtn.disabled = add.u.rows.length >= MAX_UNDERLYINGS;
    add.u.addBtn.title = add.u.addBtn.disabled ? "At most " + MAX_UNDERLYINGS + " underlyings" : "";
  }

  function underlyingBlank(r) {
    return !r.company.value.trim() && !r.exchange.value.trim() && !r.ticker.value.trim() && !r.price.value.trim();
  }
  // Returns { perRow: [{field: msg}], general: [msg] } for the rows on screen.
  function underlyingErrors() {
    var perRow = [], general = [], seen = {}, filled = 0;
    add.u.rows.forEach(function (r) {
      var e = {};
      perRow.push(e);
      if (underlyingBlank(r)) return;
      filled++;
      var co = r.company.value.trim(), ex = r.exchange.value.trim(), tk = r.ticker.value.trim(), bp = r.price.value.trim();
      if (!co) e.company = "Company is required.";
      else if (!COMPANY_RE.test(co)) e.company = "Company can contain letters, digits, spaces and & . ( ) ' - only.";
      if (!ex) e.exchange = "Exchange is required.";
      else if (!ALNUM_RE.test(ex)) e.exchange = "Exchange can contain letters and digits only.";
      if (!tk) e.ticker = "Ticker is required.";
      else if (!ALNUM_RE.test(tk)) e.ticker = "Ticker can contain letters and digits only.";
      else if (seen[tk.toUpperCase()]) e.ticker = "Ticker " + tk.toUpperCase() + " is already on underlying " + seen[tk.toUpperCase()] + ".";
      else seen[tk.toUpperCase()] = r.no;
      if (!bp) e.price = "Buy price is required.";
      else if (!PRICE_RE.test(bp)) e.price = "Buy price must be a number with at most 2 decimals.";
      else if (Number(bp) <= 0) e.price = "Buy price must be greater than 0.";
    });
    if (!filled) general.push("At least one underlying is required.");
    return { perRow: perRow, general: general };
  }
  function underlyingErrorList() {
    var u = underlyingErrors(), list = u.general.slice();
    u.perRow.forEach(function (e, i) {
      Object.keys(e).forEach(function (k) { list.push("Underlying " + (i + 1) + ": " + e[k]); });
    });
    return list;
  }
  function refreshUnderlyingErrors() {
    var u = underlyingErrors();
    add.u.rows.forEach(function (r, i) {
      var e = u.perRow[i], shown = {};
      Object.keys(e).forEach(function (k) { if (r.touched[k] || add.showAll.underlyings) shown[k] = e[k]; });
      showUnderlyingRowErrors(r, shown);
    });
  }
  function showUnderlyingRowErrors(r, e, only) {
    [["company", r.eCompany], ["exchange", r.eExchange], ["ticker", r.eTicker], ["price", r.ePrice]].forEach(function (f) {
      if (only && only !== f[0]) return;
      var m = e[f[0]] || "";
      f[1].textContent = m; f[1].hidden = !m;
      r[f[0]].classList.toggle("invalid", !!m);
    });
  }

  // ---- Add note, sub-task 3 (2026-11-27): Coupon step ----
  // Rules (server validateHeader_ / validateDropGroup_): In-Memory Y/N; Coupon Barrier % 0 or more;
  // frequency 1, 2, 3, 6 or 12 months and the Term a multiple of it; Coupon Rate % per period 0 or more,
  // decimals allowed, saved as a yearly rate = rate x 12 / frequency, rounded to 6 decimals; Roll Day 1 to 31.
  // Barrier drop (switch): Drop % > 0 and the start period (1 to the number of periods) both required,
  // Floor % optional, 0 or more and not above the barrier. The start period becomes a date: the roll day in
  // the month of Initial Fixing Date + n x frequency (clamped to the month's last day), moved forward past
  // weekends and NYSE holidays; the last period is the Final Fixing Date (as ScheduleGenerator.gs).
  var FREQS = [[1, "Monthly", "Month"], [2, "Bi-monthly", "2-month period"], [3, "Quarterly", "Quarter"],
    [6, "Half-yearly", "Half-year"], [12, "Yearly", "Year"]];
  var NUM_RE = /^\d+(\.\d+)?$/;
  function freqInfo(v) {
    for (var i = 0; i < FREQS.length; i++) if (String(FREQS[i][0]) === String(v)) return { months: FREQS[i][0], label: FREQS[i][1], unit: FREQS[i][2] };
    return null;
  }
  function okDate(h) { return h && !h.check() ? h.getDate() : null; }
  function termMonths() { var t = add.f.term.value.trim(); return /^\d+$/.test(t) && Number(t) > 0 ? Number(t) : 0; }
  function periodCount() {
    var f = freqInfo(add.c.freq.value), t = termMonths();
    return f && t && t % f.months === 0 ? t / f.months : 0;
  }
  function rollDay() { var v = add.c.roll.value.trim(); return /^\d+$/.test(v) && +v >= 1 && +v <= 31 ? +v : 0; }
  // Observation date of period n, or null while something it needs is missing.
  function periodDate(n) {
    var max = periodCount(), f = freqInfo(add.c.freq.value);
    if (!max || !(n >= 1 && n <= max)) return null;
    if (n === max) return okDate(add.f.ffd);
    var ifd = okDate(add.f.ifd), roll = rollDay();
    if (!ifd || !roll || !holidays) return null;
    var m = ifd.getMonth() + n * f.months, y = ifd.getFullYear() + Math.floor(m / 12);
    m = ((m % 12) + 12) % 12;
    var d = new Date(y, m, Math.min(roll, new Date(y, m + 1, 0).getDate()));
    for (var g = 0; g < 15 && (d.getDay() === 0 || d.getDay() === 6 || holidays.has(isoKey(d))); g++) d.setDate(d.getDate() + 1);
    return d;
  }
  function yearlyRate() {
    var r = add.c.rate.value.trim(), f = freqInfo(add.c.freq.value);
    if (!NUM_RE.test(r) || !f) return "";
    return String(Math.round(Number(r) * (12 / f.months) * 1e6) / 1e6);
  }

  // Y/N pills (same look as the Investors page consents). onChange(value) after a click.
  function ynPills(label, value, onChange) {
    var d = el("div", "field"), id = "yn_" + Math.random().toString(36).slice(2, 9);
    var l = el("span", "lbl", label); l.id = id; d.appendChild(l);
    var g = el("div", "pills"); g.setAttribute("role", "radiogroup"); g.setAttribute("aria-labelledby", id);
    ["Y", "N"].forEach(function (v) {
      var b = el("button", null, v); b.type = "button"; b.setAttribute("role", "radio"); b.setAttribute("data-v", v);
      b.addEventListener("click", function () { set(v); if (onChange) onChange(v); });
      g.appendChild(b);
    });
    d.appendChild(g);
    function set(v) { Array.prototype.forEach.call(g.children, function (b) { b.setAttribute("aria-checked", b.getAttribute("data-v") === v ? "true" : "false"); }); }
    function get() { var b = g.querySelector('[aria-checked="true"]'); return b ? b.getAttribute("data-v") : ""; }
    set(value);
    return { node: d, get: get, set: set };
  }

  function buildCouponStep() {
    var s = el("div"), c = { e: {}, touched: {} };
    add.c = c;
    var g1 = el("div", "formgrid");
    c.inMem = ynPills("In-Memory", "Y", function () { renderStepBar(); });
    g1.appendChild(c.inMem.node);
    c.barrier = textInput({ inputmode: "decimal", maxlength: "10", autocomplete: "off" });
    c.e.barrier = addField(g1, "Coupon Barrier %", c.barrier);
    c.freq = el("select");
    var o0 = el("option", null, "Select"); o0.value = ""; c.freq.appendChild(o0);
    FREQS.forEach(function (f) { var o = el("option", null, f[1]); o.value = String(f[0]); c.freq.appendChild(o); });
    c.e.freq = addField(g1, "Frequency", c.freq);
    c.rate = textInput({ inputmode: "decimal", maxlength: "12", autocomplete: "off" });
    c.e.rate = addField(g1, "Coupon Rate % per period", c.rate, " ");
    c.rateLabel = c.rate.parentNode.querySelector("label");
    c.rateNote = c.rate.parentNode.querySelector(".fieldhint");
    c.roll = textInput({ inputmode: "numeric", maxlength: "2", autocomplete: "off" });
    c.e.roll = addField(g1, "Roll Day", c.roll);
    s.appendChild(block("Coupon", g1));
    s.appendChild(el("p", "muted small count", "Enter the coupon rate exactly as the term sheet gives it for one period; it is saved as a yearly rate."));

    c.dropPills = ynPills("Applicable", "N", function () { c.dropBox.hidden = c.dropPills.get() !== "Y"; refreshCouponErrors(); renderStepBar(); });
    var g0 = el("div", "formgrid"); g0.appendChild(c.dropPills.node);
    var sec = block("Barrier drop", g0);
    c.dropBox = el("div", "formgrid dropbox"); c.dropBox.hidden = true;
    c.drop = textInput({ inputmode: "decimal", maxlength: "10", autocomplete: "off" });
    c.e.drop = addField(c.dropBox, "Drop %", c.drop);
    c.start = textInput({ inputmode: "numeric", maxlength: "3", autocomplete: "off" });
    c.e.start = addField(c.dropBox, "Drop starts at period no.", c.start, " ");
    c.startLabel = c.start.parentNode.querySelector("label");
    c.startNote = c.start.parentNode.querySelector(".fieldhint");
    c.floor = textInput({ inputmode: "decimal", maxlength: "10", autocomplete: "off" });
    c.e.floor = addField(c.dropBox, "Floor % (optional)", c.floor);
    sec.appendChild(c.dropBox);
    s.appendChild(sec);
    s.appendChild(el("p", "muted small count", "A drop start date on a weekend or NYSE holiday moves to the next business day; the last period is the Final Fixing Date."));

    [["barrier", /[^\d.]/g], ["rate", /[^\d.]/g], ["roll", /\D/g], ["drop", /[^\d.]/g], ["start", /\D/g], ["floor", /[^\d.]/g]].forEach(function (p) {
      var i = c[p[0]];
      i.addEventListener("input", function () {
        var v = i.value.replace(p[1], ""); if (v !== i.value) i.value = v;
        showCouponErrors({}, p[0]); updateCouponNotes(); renderStepBar();
      });
      i.addEventListener("blur", function () { c.touched[p[0]] = true; refreshCouponErrors(); renderStepBar(); });
    });
    c.freq.addEventListener("change", function () { c.touched.freq = true; refreshCouponErrors(); renderStepBar(); });
    updateCouponNotes();
    return s;
  }

  // Labels and "saved as" lines follow the frequency, the Note step and the holiday calendar.
  function updateCouponNotes() {
    var c = add.c, f = freqInfo(c.freq.value), unit = f ? f.unit : "period";
    c.rateLabel.textContent = "Coupon Rate % per " + unit.toLowerCase();
    c.startLabel.textContent = "Drop starts at " + unit.toLowerCase() + " no.";
    var y = yearlyRate();
    c.rateNote.textContent = y ? "Saved as " + y + "% a year." : "";
    var n = c.start.value.trim(), max = periodCount(), d = /^\d+$/.test(n) ? periodDate(+n) : null;
    c.startNote.textContent = d ? "Drop starts on " + DateField.format(d) + (+n === max ? " (Final Fixing Date)." : ".") :
      max ? "1 to " + max + " for this term." : "";
  }

  function couponErrors() {
    var c = add.c, e = {}, f = freqInfo(c.freq.value), t = termMonths();
    var b = c.barrier.value.trim();
    if (!b) e.barrier = "Coupon Barrier % is required.";
    else if (!NUM_RE.test(b)) e.barrier = "Coupon Barrier % must be a number (0 or more).";
    if (!f) e.freq = "Frequency is required.";
    else if (t && t % f.months !== 0) e.freq = "Term (" + t + " months) must be a multiple of the coupon frequency (" + f.months + " months).";
    var r = c.rate.value.trim();
    if (!r) e.rate = "Coupon Rate % is required.";
    else if (!NUM_RE.test(r)) e.rate = "Coupon Rate % must be a number (0 or more).";
    var rd = c.roll.value.trim();
    if (!rd) e.roll = "Roll Day is required.";
    else if (!rollDay()) e.roll = "Roll Day must be a whole number from 1 to 31.";
    if (c.dropPills.get() === "Y") {
      var dp = c.drop.value.trim();
      if (!dp) e.drop = "Drop % is required when the barrier drops.";
      else if (!NUM_RE.test(dp) || Number(dp) <= 0) e.drop = "Drop % must be a number greater than 0.";
      var n = c.start.value.trim(), max = periodCount();
      if (!n) e.start = "The drop start period is required when the barrier drops.";
      else if (!max) e.start = "Choose the frequency and complete the Term on the Note step first.";
      else if (!(+n >= 1 && +n <= max)) e.start = "The drop start period must be a whole number from 1 to " + max + ".";
      else {
        var d = periodDate(+n), ifd = okDate(add.f.ifd), ffd = okDate(add.f.ffd);
        if (!d || !ifd || !ffd) e.start = "The drop start date cannot be worked out yet: complete the Initial Fixing Date and Final Fixing Date (Note step) and the Roll Day.";
        else if (d < ifd || d > ffd) e.start = "The drop start date (" + DateField.format(d) + ") must be between the Initial Fixing Date and the Final Fixing Date.";
      }
      var fl = c.floor.value.trim();
      if (fl) {
        if (!NUM_RE.test(fl)) e.floor = "Floor % must be a number (0 or more).";
        else if (NUM_RE.test(b) && Number(fl) > Number(b)) e.floor = "Floor % cannot be above the Coupon Barrier %.";
      }
    }
    return e;
  }
  function couponErrorList() {
    var e = couponErrors(), list = Object.keys(e).map(function (k) { return e[k]; });
    if (add.c.dropPills.get() === "Y") { var cal = calendarProblem(); if (cal) list.unshift(cal); }
    return list;
  }
  function refreshCouponErrors() {
    var e = couponErrors(), shown = {};
    Object.keys(e).forEach(function (k) { if (add.c.touched[k] || add.showAll.coupon) shown[k] = e[k]; });
    showCouponErrors(shown);
    updateCouponNotes();
  }
  function showCouponErrors(e, only) {
    var c = add.c;
    ["barrier", "freq", "rate", "roll", "drop", "start", "floor"].forEach(function (k) {
      if (only && only !== k) return;
      var m = e[k] || "";
      c.e[k].textContent = m; c.e[k].hidden = !m;
      c[k].classList.toggle("invalid", !!m);
    });
  }
  function couponDirty() {
    var c = add.c;
    return !!(c && (c.inMem.get() !== "Y" || c.dropPills.get() !== "N" || c.freq.value ||
      ["barrier", "rate", "roll", "drop", "start", "floor"].some(function (k) { return c[k].value.trim(); })));
  }

  // ---- Add note, sub-task 4 (2026-11-27): ER step ----
  // Rules (server validateHeader_ / validateDropGroup_ and the 2026-11-27 decisions): ER Applicable Y/N,
  // default N (as legacy). When N, every ER field is hidden and cleared, Memory Knock-In is N and the
  // header carries blank ER values (the server refuses Knock-In Y with ER N). When Y: Memory Knock-In Y/N;
  // ER starts at period no. 1 to last - 1, saved as Start Month = n x coupon frequency (so always below the
  // Term); ER Frequency is the coupon frequency, shown and not editable; ER Barrier % 0 or more.
  // Barrier drop (switch): Drop % > 0; the drop start period must come AFTER the ER start period and be at
  // most last - 1 (ER is never observed on the Final Fixing Date); it becomes a date as on the Coupon step;
  // Floor % optional, 0 or more and not above the ER Barrier %.
  function buildErStep() {
    var s = el("div"), r = { e: {}, touched: {} };
    add.r = r;
    var g1 = el("div", "formgrid");
    r.applies = ynPills("ER Applicable", "N", function (v) { setErApplies(v === "Y"); });
    g1.appendChild(r.applies.node);
    r.knockIn = ynPills("ER Memory Knock-In", "N", function () { renderStepBar(); });
    r.knockIn.node.hidden = true;  // shown only when ER Applicable is Y
    g1.appendChild(r.knockIn.node);
    s.appendChild(block("Early Redemption (ER)", g1));
    r.offNote = el("p", "muted small count", "ER fields are hidden. Set ER Applicable to Y if the note has an early redemption feature.");
    s.appendChild(r.offNote);

    r.box = el("div");
    var g2 = el("div", "formgrid");
    r.start = textInput({ inputmode: "numeric", maxlength: "3", autocomplete: "off" });
    r.e.start = addField(g2, "ER starts at period no.", r.start, " ");
    r.startLabel = r.start.parentNode.querySelector("label");
    r.startNote = r.start.parentNode.querySelector(".fieldhint");
    r.freq = textInput({ readonly: "readonly", tabindex: "-1" });
    addField(g2, "ER Frequency", r.freq, "Always the coupon frequency.");
    r.barrier = textInput({ inputmode: "decimal", maxlength: "10", autocomplete: "off" });
    r.e.barrier = addField(g2, "ER Barrier %", r.barrier);
    r.box.appendChild(block("ER conditions", g2));

    r.dropPills = ynPills("Applicable", "N", function () { r.dropBox.hidden = r.dropPills.get() !== "Y"; refreshErErrors(); renderStepBar(); });
    var g0 = el("div", "formgrid"); g0.appendChild(r.dropPills.node);
    var sec = block("ER barrier drop", g0);
    r.dropBox = el("div", "formgrid dropbox"); r.dropBox.hidden = true;
    r.drop = textInput({ inputmode: "decimal", maxlength: "10", autocomplete: "off" });
    r.e.drop = addField(r.dropBox, "ER Drop %", r.drop);
    r.dstart = textInput({ inputmode: "numeric", maxlength: "3", autocomplete: "off" });
    r.e.dstart = addField(r.dropBox, "ER drop starts at period no.", r.dstart, " ");
    r.dstartLabel = r.dstart.parentNode.querySelector("label");
    r.dstartNote = r.dstart.parentNode.querySelector(".fieldhint");
    r.floor = textInput({ inputmode: "decimal", maxlength: "10", autocomplete: "off" });
    r.e.floor = addField(r.dropBox, "ER Floor % (optional)", r.floor);
    sec.appendChild(r.dropBox);
    r.box.appendChild(sec);
    r.box.appendChild(el("p", "muted small count", "ER is checked on coupon observation dates from the start period on, never on the Final Fixing Date. " +
      "The drop must start after the ER start period; a date on a weekend or NYSE holiday moves to the next business day."));
    r.box.hidden = true;
    s.appendChild(r.box);

    [["start", /\D/g], ["barrier", /[^\d.]/g], ["drop", /[^\d.]/g], ["dstart", /\D/g], ["floor", /[^\d.]/g]].forEach(function (p) {
      var i = r[p[0]];
      i.addEventListener("input", function () {
        var v = i.value.replace(p[1], ""); if (v !== i.value) i.value = v;
        showErErrors({}, p[0]); updateErNotes(); renderStepBar();
      });
      i.addEventListener("blur", function () { r.touched[p[0]] = true; refreshErErrors(); renderStepBar(); });
    });
    updateErNotes();
    return s;
  }

  // Turning ER off clears every ER value (as the server would) and hides the fields.
  function setErApplies(on) {
    var r = add.r;
    if (!on) {
      r.knockIn.set("N"); r.dropPills.set("N"); r.dropBox.hidden = true;
      ["start", "barrier", "drop", "dstart", "floor"].forEach(function (k) { r[k].value = ""; });
      r.touched = {};
    }
    r.knockIn.node.hidden = !on;
    r.box.hidden = !on;
    r.offNote.hidden = on;
    refreshErErrors(); renderStepBar();
  }

  function updateErNotes() {
    var r = add.r, f = freqInfo(add.c.freq.value), unit = (f ? f.unit : "period").toLowerCase(), max = periodCount();
    r.freq.value = f ? f.label : "Set on the Coupon step";
    r.startLabel.textContent = "ER starts at " + unit + " no.";
    r.dstartLabel.textContent = "ER drop starts at " + unit + " no.";
    var n = r.start.value.trim(), d = /^\d+$/.test(n) && +n < max ? periodDate(+n) : null;
    r.startNote.textContent = d ? "First ER date " + DateField.format(d) + "; saved as month " + (+n * f.months) + "." :
      max > 1 ? "1 to " + (max - 1) + " for this term." : "";
    var m = r.dstart.value.trim(), dd = /^\d+$/.test(m) && +m < max ? periodDate(+m) : null;
    r.dstartNote.textContent = dd ? "Drop starts on " + DateField.format(dd) + "." :
      max > 2 && /^\d+$/.test(n) && +n >= 1 && +n < max - 1 ? (+n + 1) + " to " + (max - 1) + " for this term." : "";
  }

  function erErrors() {
    var r = add.r, e = {};
    if (r.applies.get() !== "Y") return e;
    var max = periodCount(), n = r.start.value.trim(), startOk = false;
    if (!n) e.start = "The ER start period is required.";
    else if (!max) e.start = "Choose the frequency (Coupon step) and complete the Term (Note step) first.";
    else if (max < 2) e.start = "This term has only one period, the Final Fixing Date, so ER cannot apply. Set ER Applicable to N.";
    else if (!(+n >= 1 && +n <= max - 1)) e.start = "The ER start period must be a whole number from 1 to " + (max - 1) + " (ER is never observed on the Final Fixing Date).";
    else startOk = true;
    var b = r.barrier.value.trim();
    if (!b) e.barrier = "ER Barrier % is required.";
    else if (!NUM_RE.test(b)) e.barrier = "ER Barrier % must be a number (0 or more).";
    if (r.dropPills.get() === "Y") {
      var dp = r.drop.value.trim();
      if (!dp) e.drop = "ER Drop % is required when the ER barrier drops.";
      else if (!NUM_RE.test(dp) || Number(dp) <= 0) e.drop = "ER Drop % must be a number greater than 0.";
      var m = r.dstart.value.trim();
      if (!m) e.dstart = "The ER drop start period is required when the ER barrier drops.";
      else if (!max) e.dstart = "Choose the frequency (Coupon step) and complete the Term (Note step) first.";
      else if (!(+m >= 1 && +m <= max - 1)) e.dstart = "The ER drop start period must be a whole number from 1 to " + Math.max(1, max - 1) + ".";
      else if (startOk && +m <= +n) e.dstart = "The ER drop must start after the ER start period (" + n + "), so from period " + (+n + 1) + ".";
      else {
        var d = periodDate(+m), ifd = okDate(add.f.ifd), ffd = okDate(add.f.ffd);
        if (!d || !ifd || !ffd) e.dstart = "The ER drop start date cannot be worked out yet: complete the Initial Fixing Date and Final Fixing Date (Note step) and the Roll Day (Coupon step).";
        else if (d < ifd || d > ffd) e.dstart = "The ER drop start date (" + DateField.format(d) + ") must be between the Initial Fixing Date and the Final Fixing Date.";
      }
      var fl = r.floor.value.trim();
      if (fl) {
        if (!NUM_RE.test(fl)) e.floor = "ER Floor % must be a number (0 or more).";
        else if (NUM_RE.test(b) && Number(fl) > Number(b)) e.floor = "ER Floor % cannot be above the ER Barrier %.";
      }
    }
    return e;
  }
  function erErrorList() {
    var e = erErrors(), list = Object.keys(e).map(function (k) { return e[k]; });
    if (add.r.applies.get() === "Y" && add.r.dropPills.get() === "Y") { var cal = calendarProblem(); if (cal) list.unshift(cal); }
    return list;
  }
  function refreshErErrors() {
    var e = erErrors(), shown = {};
    Object.keys(e).forEach(function (k) { if (add.r.touched[k] || add.showAll.er) shown[k] = e[k]; });
    showErErrors(shown);
    updateErNotes();
  }
  function showErErrors(e, only) {
    var r = add.r;
    ["start", "barrier", "drop", "dstart", "floor"].forEach(function (k) {
      if (only && only !== k) return;
      var m = e[k] || "";
      r.e[k].textContent = m; r.e[k].hidden = !m;
      r[k].classList.toggle("invalid", !!m);
    });
  }
  function erDirty() {
    var r = add.r;
    return !!(r && r.applies.get() !== "N");
  }
  // The ER part of the note.add header, as legacy deriveStoredHeader sends it (Review step uses this).
  function erHeader() {
    var r = add.r, f = freqInfo(add.c.freq.value), blank = { earlyApplicable: "N", earlyMemoryKnockIn: "N",
      earlyStartMonth: "", earlyFrequency: "", earlyBarrier: "", earlyDrop: "", earlyDropStartDate: "", earlyBarrierLimit: "" };
    if (r.applies.get() !== "Y") return blank;
    var drop = r.dropPills.get() === "Y", n = r.start.value.trim(), d = drop && /^\d+$/.test(r.dstart.value.trim()) ? periodDate(+r.dstart.value.trim()) : null;
    return {
      earlyApplicable: "Y",
      earlyMemoryKnockIn: r.knockIn.get(),
      earlyStartMonth: f && /^\d+$/.test(n) ? String(+n * f.months) : "",
      earlyFrequency: f ? String(f.months) : "",
      earlyBarrier: r.barrier.value.trim(),
      earlyDrop: drop ? r.drop.value.trim() : "",
      earlyDropStartDate: d ? DateField.format(d) : "",
      earlyBarrierLimit: drop ? r.floor.value.trim() : ""
    };
  }

  // ---- Add note, sub-task 5a (2026-11-28): Investments step ----
  // Same rules as Modify investments (C31) and the server (validateInvestment_ / saveAdd): investor picked
  // from investor.list; Amount > 0, at most 2 decimals; NAV% > 0, at most 6 decimals (default 100); Face
  // Value = Amount x 100 / NAV%, shown to 2 decimals; Start Date a real date, not after the Final Fixing
  // Date of the Note step (before the Issue Date is allowed); no two rows with the same investor, amount,
  // NAV% and start date; at least one investment. A row nobody has touched is ignored (as on Modify).
  var addInvFailed = false;
  async function loadAddInvestors() {
    addInvFailed = false;
    var r = await ensureInvestors();
    if (r.stale || !add || !add.iv) return;
    if (!r.ok) {
      if (r.error && r.error.code === "UNAUTHENTICATED") { sessionEnded(); return; }
      addInvFailed = true;
    }
    refreshIvStatus(); refreshIvErrors(); renderStepBar();
  }

  function buildInvestmentsStep() {
    var s = el("div");
    s.appendChild(el("p", "muted small count",
      "Pick each investor from the list (type 2 or more letters of the ID, name or email). NAV% starts at 100; " +
      "Face value is calculated. Start Date cannot be after the Final Fixing Date. A row left untouched is ignored. " +
      "Use + New investor for someone not on the list yet."));
    var wrap = el("div", "tablewrap"), t = el("table", "edittable"), hr = el("tr"), tb = el("tbody");
    t.setAttribute("aria-label", "Investments");
    [["#", ""], ["Investor", "c-inv"], ["Amount", "c-amt"], ["NAV%", "c-nav"], ["Face value", "c-face"], ["Start date", "c-date"], ["", ""]]
      .forEach(function (c) { var th = el("th", c[1] || null, c[0]); th.scope = "col"; hr.appendChild(th); });
    var thead = el("thead"); thead.appendChild(hr); t.appendChild(thead);
    t.appendChild(tb); wrap.appendChild(t); s.appendChild(wrap);
    add.iv = { rows: [], body: tb };
    add.iv.addBtn = el("button", "secondary auto small addrow", "+ Add investment");
    add.iv.addBtn.type = "button";
    add.iv.addBtn.addEventListener("click", function () { addInvestmentRow(true); });
    var nb = el("button", "secondary auto small addrow", "+ New investor");
    nb.type = "button";
    nb.addEventListener("click", openNewInvestor);
    var btns = el("div", "rowbtns"); btns.appendChild(add.iv.addBtn); btns.appendChild(nb);
    // A field's blur can show an error that moves these buttons between press and release, which
    // loses the click; not taking focus on press keeps the blur until after the click.
    [add.iv.addBtn, nb].forEach(function (b) { b.addEventListener("mousedown", function (ev) { ev.preventDefault(); }); });
    s.appendChild(btns);
    add.iv.status = el("p", "muted small count"); add.iv.status.setAttribute("role", "status");
    s.appendChild(add.iv.status);
    return s;
  }
  function refreshIvStatus() {
    var st = add.iv.status;
    st.textContent = addInvFailed ? "The investor list could not be loaded. Reload the page to try again." :
      !investorsLoaded ? "Loading investors..." : "";
    st.className = "small count " + (addInvFailed ? "err" : "muted");
  }

  function addInvestmentRow(focus) {
    var r = { touched: {} }, tr = el("tr");
    r.tr = tr;
    r.noCell = el("td"); r.noCell.appendChild(el("span", "rowno")); tr.appendChild(r.noCell);
    function cell(cls, input) {
      var td = el("td", cls), e = errSpan();
      td.appendChild(input); td.appendChild(e); tr.appendChild(td);
      return e;
    }
    var pin = cellInput("pickinput", { "aria-label": "Investor" });
    r.eInv = cell("c-inv", pin);
    r.amount = cellInput("num", { inputmode: "decimal", maxlength: "18", autocomplete: "off", "aria-label": "Amount" });
    r.eAmt = cell("c-amt", r.amount);
    r.nav = cellInput("num", { inputmode: "decimal", maxlength: "12", autocomplete: "off", "aria-label": "NAV%" });
    r.nav.value = "100";
    r.eNav = cell("c-nav", r.nav);
    r.face = cellInput("num", { readonly: "readonly", tabindex: "-1", "aria-label": "Face value (calculated)" });
    var tdF = el("td", "c-face"); tdF.appendChild(r.face); tr.appendChild(tdF);
    var din = cellInput("", {});
    r.eDate = cell("c-date", din);
    var tdX = el("td"); r.del = el("button", "link", "Delete"); r.del.type = "button";
    r.del.addEventListener("click", function () { deleteInvestmentRow(r); });
    tdX.appendChild(r.del); tr.appendChild(tdX);
    add.iv.body.appendChild(tr);

    r.picker = InvestorPicker.attach(pin, { source: function () { return allInvestors; }, loaded: function () { return investorsLoaded; } });
    r.date = DateField.attach(din, { label: "Start Date", required: true, maxLabel: "the Final Fixing Date" });
    din.setAttribute("aria-label", "Start Date");
    syncIvMax(r);

    function changed(k) { r.touched[k] = true; refreshIvErrors(); renderStepBar(); }
    [r.amount, r.nav].forEach(function (i) {
      i.addEventListener("input", function () {
        var c = i.value.replace(/[^\d.]/g, "");
        if (c !== i.value) i.value = c;
        r.face.value = faceText(r.amount.value, r.nav.value);
        showIvRowErrors(r, {}, i === r.amount ? "amount" : "nav"); renderStepBar();
      });
    });
    r.amount.addEventListener("blur", function () { changed("amount"); });
    r.nav.addEventListener("blur", function () { changed("nav"); });
    pin.addEventListener("investorchange", function () { changed("investor"); });
    din.addEventListener("datechange", function () { changed("date"); });

    add.iv.rows.push(r);
    renumberInvestments();
    r.face.value = faceText(r.amount.value, r.nav.value);
    if (focus) pin.focus();
  }

  function deleteInvestmentRow(r) {
    if (add.iv.rows.length <= 1) return;
    r.picker.close(); r.date.close();
    add.iv.rows.splice(add.iv.rows.indexOf(r), 1);
    r.tr.parentNode.removeChild(r.tr);
    renumberInvestments(); refreshIvErrors(); renderStepBar();
  }
  function renumberInvestments() {
    add.iv.rows.forEach(function (r, i) {
      r.no = i + 1;
      r.noCell.firstChild.textContent = String(i + 1);
      r.del.disabled = add.iv.rows.length <= 1;
      r.del.setAttribute("aria-label", "Delete investment " + (i + 1));
    });
  }
  // The latest allowed Start Date follows the Final Fixing Date on the Note step.
  function syncIvMax(only) {
    var ffd = okDate(add.f.ffd), max = ffd ? DateField.format(ffd) : null;
    (only ? [only] : add.iv.rows).forEach(function (r) { r.date.setMax(max, "the Final Fixing Date"); });
  }

  function ivBlank(r) {
    var nav = r.nav.value.trim();
    return !r.picker.getId() && !r.picker.input.value.trim() && !r.amount.value.trim() &&
      (nav === "" || nav === "100") && !r.date.input.value.trim();
  }
  // Returns { perRow: [{field: msg}], general: [msg] } for the rows on screen.
  function ivErrors() {
    var perRow = [], general = [], seen = {}, filled = 0;
    add.iv.rows.forEach(function (r) {
      var e = {};
      perRow.push(e);
      if (ivBlank(r)) return;
      filled++;
      var a = numCheck(r.amount.value, "Amount", 2), n = numCheck(r.nav.value, "NAV%", 6), d = r.date.check();
      if (!r.picker.getId()) e.investor = r.picker.input.value.trim() ? "Pick the investor from the list." : "Investor is required.";
      if (a) e.amount = a;
      if (n) e.nav = n;
      if (d) e.date = d;
      if (!Object.keys(e).length) {
        var k = investmentKey(r.picker.getId(), r.amount.value, r.nav.value, r.date.getValue());
        if (seen[k]) e.date = "Same investor, amount, NAV% and start date as investment " + seen[k] + ".";
        else seen[k] = r.no;
      }
    });
    if (!filled) general.push("At least one investment is required.");
    return { perRow: perRow, general: general };
  }
  function ivErrorList() {
    var v = ivErrors(), list = v.general.slice();
    if (addInvFailed) list.unshift("The investor list could not be loaded. Reload the page to try again.");
    else if (!investorsLoaded) list.unshift("The investor list is still loading.");
    v.perRow.forEach(function (e, i) {
      Object.keys(e).forEach(function (k) { list.push("Investment " + (i + 1) + ": " + e[k]); });
    });
    return list;
  }
  function refreshIvErrors() {
    if (!add || !add.iv) return;
    var v = ivErrors();
    add.iv.rows.forEach(function (r, i) {
      var e = v.perRow[i], shown = {};
      Object.keys(e).forEach(function (k) { if (r.touched[k] || add.showAll.investments) shown[k] = e[k]; });
      showIvRowErrors(r, shown);
    });
  }
  function showIvRowErrors(r, e, only) {
    [["investor", r.eInv, function (m) { r.picker.setError(m); }],
     ["amount", r.eAmt, function (m) { r.amount.classList.toggle("invalid", !!m); }],
     ["nav", r.eNav, function (m) { r.nav.classList.toggle("invalid", !!m); }],
     ["date", r.eDate, function (m) { r.date.setError(m); }]].forEach(function (f) {
      if (only && only !== f[0]) return;
      var m = e[f[0]] || "";
      f[1].textContent = m; f[1].hidden = !m; f[2](m);
    });
  }
  function ivDirty() { return !!(add && add.iv && add.iv.rows.some(function (r) { return !ivBlank(r); })); }
  // The note.add investments (Review step uses this). Each item keeps its screen number in "no", so a
  // server "Investment row N" message can be shown as the screen's row number.
  function ivPayload() {
    return add.iv.rows.filter(function (r) { return !ivBlank(r); }).map(function (r) {
      return { no: r.no, investorId: r.picker.getId(), amount: Number(r.amount.value), nav: Number(r.nav.value), startDate: r.date.getValue() };
    });
  }

  // ---- Add note, sub-task 5b (2026-11-28): "+ New investor" on the Investments step ----
  // Same form and checks as Add investor on the Investors page (C30): names letters A to Z only, max 25;
  // email max 254 with the same format check; both ISD codes default UAE (971) and are picked from the
  // list; contact ISD and number copy into WhatsApp until WhatsApp is changed by hand; ISD plus number
  // max 15 digits; the five consents default N; a duplicate (first name, last name, email) is caught
  // against the loaded list, and the server CONFLICT stays the final check. The investor is saved at once
  // through investor.add (never newInvestors on note.add), so it exists even if the note is not saved.
  // It is then picked in the first row without an investor, or in a new row if every row has one.
  var nid = null; // the open New investor dialog, otherwise null
  // Escape anywhere closes the dialog (focus can be on the page body after a disabled button). The country
  // list stops Escape while it is open, so this only fires when no list is open.
  document.addEventListener("keydown", function (ev) {
    if (nid && ev.key === "Escape" && !ev.defaultPrevented) { ev.preventDefault(); cancelNewInvestor(); }
  });

  function openNewInvestor() {
    if (!window.IsdField) { setAddMsg("The country selector did not load. Hard refresh (Ctrl+Shift+R), and check that isd.js and countries.js are on the site.", "err"); return; }
    if (!investorsLoaded) { setAddMsg(addInvFailed ? "The investor list could not be loaded. Reload the page to try again." : "The investor list is still loading. Try again in a moment.", "err"); return; }
    closeAddPopups(); setAddMsg("");
    var d = { e: {}, waManual: false, opener: document.activeElement };
    d.ov = el("div", "overlay");
    var box = el("div", "dialog");
    box.setAttribute("role", "dialog"); box.setAttribute("aria-modal", "true"); box.setAttribute("aria-labelledby", "nidTitle");
    var h = el("h2", null, "New investor"); h.id = "nidTitle"; box.appendChild(h);
    box.appendChild(el("p", "muted small", "The investor is saved as soon as you press Add investor, even if the note is not saved afterwards. Then they are picked in the investments table."));

    var g1 = el("div", "formgrid");
    d.first = textInput({ maxlength: "25", autocomplete: "off", spellcheck: "false" });
    addField(g1, "First name", d.first);
    d.last = textInput({ maxlength: "25", autocomplete: "off", spellcheck: "false" });
    addField(g1, "Last name", d.last);
    d.email = textInput({ maxlength: "254", autocomplete: "off", spellcheck: "false", inputmode: "email", placeholder: "name@company.com" });
    d.email.type = "email";
    addField(g1, "Email", d.email);
    box.appendChild(block("Investor", g1));

    var g2 = el("div", "formgrid");
    var cIsd = textInput({ placeholder: "Type a country or code" }); cIsd.classList.add("isdinput");
    addField(g2, "Contact ISD code", cIsd);
    d.cNum = textInput({ inputmode: "numeric", maxlength: "15", autocomplete: "off" });
    addField(g2, "Contact number", d.cNum);
    var wIsd = textInput({ placeholder: "Type a country or code" }); wIsd.classList.add("isdinput");
    addField(g2, "WhatsApp ISD code", wIsd);
    d.wNum = textInput({ inputmode: "numeric", maxlength: "15", autocomplete: "off" });
    addField(g2, "WhatsApp number", d.wNum);
    box.appendChild(block("Contact details", g2));

    var g3 = el("div", "formgrid");
    d.pills = {};
    [["emailConsent", "Email"], ["whatsappConsent", "WhatsApp"], ["couponConsent", "Coupon payout"],
     ["earlyConsent", "ER payout"], ["redemptionConsent", "Redemption payout"]].forEach(function (c) {
      d.pills[c[0]] = ynPills(c[1], "N");
      g3.appendChild(d.pills[c[0]].node);
    });
    box.appendChild(block("Communication consent", g3));

    d.msg = el("div", "nidmsg"); d.msg.setAttribute("role", "status"); box.appendChild(d.msg);
    var act = el("div", "actions");
    d.save = el("button", "primary inline", "Add investor"); d.save.type = "button";
    d.save.addEventListener("click", submitNewInvestor);
    var cancel = el("button", "secondary auto", "Cancel"); cancel.type = "button";
    cancel.addEventListener("click", function () { cancelNewInvestor(); });
    act.appendChild(d.save); act.appendChild(cancel); box.appendChild(act);
    d.ov.appendChild(box);

    document.body.appendChild(d.ov);
    d.isd = { c: IsdField.attach(cIsd), w: IsdField.attach(wIsd) };
    d.isd.c.setCode(DEFAULT_ISD); d.isd.w.setCode(DEFAULT_ISD);
    d.waLast = { isd: DEFAULT_ISD, num: "" };
    [d.cNum, d.wNum].forEach(function (i) {
      i.addEventListener("input", function () { var c = i.value.replace(/\D/g, ""); if (c !== i.value) i.value = c; });
    });
    ["input", "change", "click", "keyup", "focusout"].forEach(function (t) {
      d.ov.addEventListener(t, function () { setTimeout(nidSyncWa, 0); }, true);
    });
    nid = d;
    d.snap = nidVals();
    $("viewHome").inert = true;
    d.first.focus();
  }

  // As syncWa on the Investors page: a WhatsApp value that differs from the last copied one was edited.
  function nidSyncWa() {
    var d = nid;
    if (!d || d.waManual) return;
    var wIsd = d.isd.w.getCode(), wNum = d.wNum.value;
    if (wIsd !== d.waLast.isd || wNum !== d.waLast.num) { d.waManual = true; return; }
    var cIsd = d.isd.c.getCode(), cNum = d.cNum.value;
    if (cIsd && cIsd !== wIsd) d.isd.w.setCode(cIsd);
    if (cNum !== wNum) d.wNum.value = cNum;
    d.waLast = { isd: d.isd.w.getCode(), num: d.wNum.value };
  }

  function nidVals() {
    var d = nid, v = {
      firstName: d.first.value.trim(), lastName: d.last.value.trim(), email: d.email.value.trim(),
      contactIsdCode: d.isd.c.getCode(), contactNumber: d.cNum.value.trim(),
      whatsappIsdCode: d.isd.w.getCode(), whatsappNumber: d.wNum.value.trim()
    };
    Object.keys(d.pills).forEach(function (k) { v[k] = d.pills[k].get(); });
    return v;
  }
  function setNidMsg(t, cls) { nid.msg.textContent = t || ""; nid.msg.className = "nidmsg" + (cls ? " " + cls : ""); }

  function closeNewInvestor(focusBack) {
    var d = nid;
    if (!d) return;
    nid = null;
    if (d.ov.parentNode) d.ov.parentNode.removeChild(d.ov);
    $("viewHome").inert = false;
    if (focusBack && d.opener && document.contains(d.opener)) d.opener.focus();
  }
  function cancelNewInvestor() {
    if (!nid || nid.busy) return;
    var v = nidVals(), dirty = Object.keys(nid.snap).some(function (k) { return v[k] !== nid.snap[k]; });
    if (dirty && !confirm("Discard the new investor?")) return;
    closeNewInvestor(true);
  }

  async function submitNewInvestor() {
    var d = nid;
    if (!d || d.busy) return;
    nidSyncWa();
    var v = nidVals(), bad = validateAdd(v);
    if (bad) { setNidMsg(bad, "err"); return; }
    var dup = findDuplicate(v);
    if (dup) { setNidMsg("This investor already exists as " + dup.investorId + " (same first name, last name and email). Close this and pick them in the table.", "err"); return; }
    var tok = token;
    d.busy = true; busy(d.save, true); setNidMsg("Adding...");
    var r = await callApi("investor.add", { investor: v }, tok);
    d.busy = false; busy(d.save, false);
    if (nid !== d || tok !== token) return;
    if (!(r.ok && r.data && r.data.investorId)) d.save.focus();
    if (!(r.ok && r.data && r.data.investorId)) {
      if (r.error && r.error.code === "UNAUTHENTICATED") { closeNewInvestor(false); sessionEnded(); return; }
      if (r.error && r.error.code === "CONFLICT") { setNidMsg("An investor with this first name, last name and email already exists.", "err"); return; }
      if (r.error && r.error.code === "NETWORK_ERROR") {
        setNidMsg("Could not confirm the save. Close this, then search for the investor in the table (or on the Investors page) before adding them again.", "err");
        return;
      }
      setNidMsg(errText(r.error), "err");
      return;
    }
    var id = r.data.investorId;
    d.busy = true; busy(d.save, true); setNidMsg("Investor " + id + " added. Refreshing the investor list...");
    investorsLoaded = false;
    var list = await ensureInvestors();
    if (!investorsLoaded) {
      // The reload failed: keep the list already loaded and add the new investor to it.
      allInvestors = allInvestors.concat([{ investorId: id, firstName: v.firstName, lastName: v.lastName, email: v.email }]);
      investorsLoaded = true;
    }
    if (list && list.error && list.error.code === "UNAUTHENTICATED") { closeNewInvestor(false); sessionEnded(); return; }
    if (nid !== d) return;
    closeNewInvestor(false);
    if (!add || !add.iv) return;
    var row = add.iv.rows.filter(function (x) { return !x.picker.getId(); })[0];
    if (!row) { addInvestmentRow(false); row = add.iv.rows[add.iv.rows.length - 1]; }
    row.picker.setId(id);
    row.touched.investor = true;
    refreshIvErrors(); renderStepBar();
    setAddMsg("Investor " + id + " added and picked in investment " + row.no + ".", "ok");
    row.amount.focus();
  }

  function closeAddPopups() {
    if (add && add.f) ["ifd", "issue", "ffd", "red"].forEach(function (k) { if (add.f[k] && add.f[k].close) add.f[k].close(); });
    if (add && add.u) add.u.rows.forEach(function (r) { r.pickers.forEach(function (p) { p.close(); }); });
    if (add && add.iv) add.iv.rows.forEach(function (r) { r.picker.close(); r.date.close(); });
  }

  // ---- Add note, sub-task 6 (2026-11-28): Review and Save ----
  // Review shows what will be saved, step by step, with an Edit link to each step, and lists every
  // problem left on any step; Save stays off until there are none. Blank underlying and investment rows
  // are left out (as everywhere else). Save sends note.add {header, underlyings, investments} (never
  // newInvestors: new investors were already saved through investor.add), then opens the new note
  // through note.get and reloads note.list. The server numbers the rows it received ("Underlying row N",
  // "Investment row N"); those are mapped back to the screen numbers, which count blank rows too.
  var STEP_LABEL = { note: "Note", underlyings: "Underlyings", coupon: "Coupon", er: "ER", investments: "Investments" };

  function allProblems() {
    var list = [];
    ["note", "underlyings", "coupon", "er", "investments"].forEach(function (k) {
      stepErrorList(k).forEach(function (m) { list.push(STEP_LABEL[k] + ": " + m); });
    });
    return list;
  }

  function sentUnderlyings() { return add.u.rows.filter(function (r) { return !underlyingBlank(r); }); }

  function couponHeader() {
    var c = add.c, drop = c.dropPills.get() === "Y", n = c.start.value.trim(), d = drop && /^\d+$/.test(n) ? periodDate(+n) : null;
    return {
      inMemory: c.inMem.get(),
      couponBarrier: c.barrier.value.trim(),
      couponFrequency: c.freq.value,
      yearlyCouponRate: yearlyRate(),
      couponRollDay: c.roll.value.trim(),
      couponDrop: drop ? c.drop.value.trim() : "",
      couponDropStartDate: d ? DateField.format(d) : "",
      couponBarrierLimit: drop ? c.floor.value.trim() : ""
    };
  }
  function noteAddParams() {
    var f = add.f, h = {
      isin: f.isin.value.trim().toUpperCase(),
      currency: f.currency.value,
      initialFixingDate: f.ifd.getValue(),
      issueDate: f.issue.getValue(),
      term: f.term.value.trim(),
      finalFixingDate: f.ffd.getValue(),
      redemptionDate: f.red.getValue(),
      redemptionBarrier: f.rbar.value.trim()
    };
    [couponHeader(), erHeader()].forEach(function (part) { Object.keys(part).forEach(function (k) { h[k] = part[k]; }); });
    return {
      header: h,
      underlyings: sentUnderlyings().map(function (r) {
        return { companyName: r.company.value.trim(), stockExchange: r.exchange.value.trim().toUpperCase(), ticker: r.ticker.value.trim().toUpperCase(), buyPrice: r.price.value.trim() };
      }),
      investments: ivPayload().map(function (x) { return { investorId: x.investorId, amount: x.amount, nav: x.nav, startDate: x.startDate }; })
    };
  }
  // "Underlying row 2" / "Investment row 2" from the server -> the screen's numbers.
  function addScreenText(msg) {
    var u = sentUnderlyings(), iv = ivPayload();
    return String(msg || "")
      .replace(/Underlying row (\d+)/g, function (m, n) { var r = u[Number(n) - 1]; return "Underlying " + (r ? r.no : n); })
      .replace(/Investment row (\d+)/g, function (m, n) { var x = iv[Number(n) - 1]; return "Investment " + (x ? x.no : n); });
  }

  function buildReviewStep() {
    var s = el("div");
    add.rv = { body: el("div") };
    s.appendChild(add.rv.body);
    return s;
  }
  function reviewBlock(title, stepIndex, node) {
    var sec = el("section", "block"), head = el("div", "blockhead");
    head.appendChild(el("h3", null, title));
    var b = el("button", "link", "Edit"); b.type = "button";
    b.setAttribute("aria-label", "Edit " + title);
    b.addEventListener("click", function () { goStep(stepIndex, false); });
    head.appendChild(b); sec.appendChild(head); sec.appendChild(node);
    return sec;
  }
  function pairs(list) {
    var o = {}, keys = [];
    list.forEach(function (p) { o[p[0]] = p[1]; keys.push(p[0]); });
    return facts(o, keys);
  }
  function periodText(n, f) {
    var d = /^\d+$/.test(n) ? periodDate(+n) : null;
    return n ? (f ? f.unit : "Period") + " " + n + (d ? " (" + DateField.format(d) + ")" : "") : "";
  }

  function renderReview() {
    var b = add.rv.body, f = add.f, c = add.c, r = add.r, fq = freqInfo(c.freq.value);
    clearEl(b);
    var probs = allProblems();
    if (probs.length) {
      var box = el("div", "reviewerr"); box.setAttribute("role", "alert");
      box.appendChild(el("span", null, "Fix these before saving:"));
      var ul = el("ul", "errlist"); probs.forEach(function (t) { ul.appendChild(el("li", null, t)); });
      box.appendChild(ul); b.appendChild(box);
    } else {
      b.appendChild(el("p", "muted small count", "Everything is complete. Check the details, then press Save note. Nothing is saved until then."));
    }

    b.appendChild(reviewBlock("Note", 0, pairs([
      ["ISIN", f.isin.value.trim().toUpperCase()], ["Currency", f.currency.value],
      ["Initial Fixing Date", f.ifd.getValue()], ["Issue Date", f.issue.getValue()], ["Term (Months)", f.term.value.trim()],
      ["Final Fixing Date", f.ffd.getValue()], ["Redemption Date", f.red.getValue()], ["Redemption Barrier %", f.rbar.value.trim()]])));

    b.appendChild(reviewBlock("Underlyings", 1, table("Underlyings", ["#", "Company", "Exchange", "Ticker", "Buy price"],
      sentUnderlyings().map(function (u) { return [u.no, u.company.value.trim(), u.exchange.value.trim().toUpperCase(), u.ticker.value.trim().toUpperCase(), u.price.value.trim()]; }))));

    var cp = [["In-Memory", c.inMem.get()], ["Coupon Barrier %", c.barrier.value.trim()], ["Frequency", fq ? fq.label : ""],
      ["Coupon Rate % per " + (fq ? fq.unit.toLowerCase() : "period"), c.rate.value.trim()], ["Yearly Coupon Rate % (saved)", yearlyRate()],
      ["Roll Day", c.roll.value.trim()], ["Barrier drop", c.dropPills.get()]];
    if (c.dropPills.get() === "Y") cp.push(["Drop %", c.drop.value.trim()], ["Drop starts", periodText(c.start.value.trim(), fq)], ["Floor %", c.floor.value.trim()]);
    b.appendChild(reviewBlock("Coupon", 2, pairs(cp)));

    var er = [["ER Applicable", r.applies.get()]];
    if (r.applies.get() === "Y") {
      var sm = r.start.value.trim();
      er.push(["ER Memory Knock-In", r.knockIn.get()],
        ["ER starts", periodText(sm, fq) + (fq && /^\d+$/.test(sm) ? ", saved as month " + (+sm * fq.months) : "")],
        ["ER Frequency", fq ? fq.label : ""], ["ER Barrier %", r.barrier.value.trim()], ["ER barrier drop", r.dropPills.get()]);
      if (r.dropPills.get() === "Y") er.push(["ER Drop %", r.drop.value.trim()], ["ER drop starts", periodText(r.dstart.value.trim(), fq)], ["ER Floor %", r.floor.value.trim()]);
    }
    b.appendChild(reviewBlock("Early Redemption (ER)", 3, pairs(er)));

    var rows = add.iv.rows.filter(function (x) { return !ivBlank(x); });
    var blanks = add.iv.rows.length - rows.length;
    var ivNode = el("div");
    ivNode.appendChild(table("Investments", ["#", "Investor", "Amount", "NAV%", "Face value", "Start date"],
      rows.map(function (x) { return [x.no, x.picker.input.value.trim(), x.amount.value.trim(), x.nav.value.trim(), x.face.value, x.date.getValue()]; })));
    if (blanks) ivNode.appendChild(el("p", "muted small count", blanks + (blanks === 1 ? " blank row is" : " blank rows are") + " left out."));
    b.appendChild(reviewBlock("Investments", 4, ivNode));
  }

  async function saveNote() {
    if (!add || add.saving) return;
    var probs = allProblems();
    if (probs.length) { renderReview(); setAddMsg(""); return; }
    var a = add, tok = token, params = noteAddParams(), isin = params.header.isin;
    a.saving = true; renderStepBar(); setAddMsg("Saving...");
    var res = await callApi("note.add", params, tok);
    if (add !== a || tok !== token) return;
    if (!res.ok && res.error && res.error.code === "NETWORK_ERROR") {
      // The save may have reached the server anyway: look before saying it failed (contract §3).
      setAddMsg("No answer from the server. Checking whether " + isin + " was saved...");
      var chk = await callApi("note.get", { isin: isin }, tok);
      if (add !== a || tok !== token) return;
      if (chk.ok && chk.data) { finishSave(isin, "Structured Note " + isin + " is saved.", chk.data); return; }
      if (chk.error && chk.error.code === "UNAUTHENTICATED") { sessionEnded(); return; }
      a.saving = false; renderStepBar();
      setAddMsg(chk.error && chk.error.code === "NOT_FOUND" ? "The note was not saved because the server could not be reached. Press Save note to try again." :
        "Could not confirm the save. Search for " + isin + " before trying again.", "err");
      return;
    }
    if (!res.ok) {
      a.saving = false; renderStepBar();
      if (res.error && res.error.code === "UNAUTHENTICATED") { sessionEnded(); return; }
      if (res.error && res.error.code === "CONFLICT" && /ISIN/i.test(res.error.message || "")) {
        setAddMsg("ISIN " + isin + " already exists, so this note was not saved. Find it with the search to view or modify it.", "err");
        return;
      }
      setAddMsg("Not saved: " + addScreenText(errText(res.error)), "err");
      return;
    }
    finishSave(isin, String(res.data && res.data.message || "Structured Note " + isin + " saved."), null);
  }

  async function finishSave(isin, done, data) {
    var tok = token;
    leaveAdd();
    loadNotes(); // the new note joins the search list
    var seq = ++noteSeq;
    if (!data) {
      setMsg(done + " Opening it...");
      var g = await callApi("note.get", { isin: isin }, tok);
      if (seq !== noteSeq || tok !== token) return;
      if (g.error && g.error.code === "UNAUTHENTICATED") { sessionEnded(); return; }
      if (!(g.ok && g.data)) { setMsg(done + " It could not be opened; search for " + isin + ".", "ok"); return; }
      data = g.data;
    }
    $("isin").value = isin;
    renderNote(data);
    setMsg(done, "ok");
  }

  function placeholderPane(title) {
    var p = el("div");
    p.appendChild(el("p", "muted", title + " is built in a later step of Notes Add."));
    return p;
  }

  function openAdd() {
    if (!window.DateField || !window.InvestorPicker) {
      setMsg("The date or investor field did not load. Hard refresh (Ctrl+Shift+R), and check that datefield.js and investorpick.js are on the site.", "err");
      return;
    }
    if (notesDirty() && !confirm("Discard your unsaved investment changes?")) return;
    noteSeq++; closeModifyPopups(); inv = null; noteData = null; clearNote();
    if (isinPicker) isinPicker.close();
    $("isin").value = "";
    setMsg("");
    if (!notesLoaded) loadNotes();   // for the duplicate ISIN check and the underlying search
    loadHolidays();

    var host = $("noteAdd");
    clearEl(host);
    add = { step: 0, touched: {}, showAll: {}, panes: {} };
    var back = el("button", "link back", "← Back to search");
    back.type = "button";
    back.addEventListener("click", cancelAdd);
    host.appendChild(back);
    var head = el("div", "notehead"); head.appendChild(el("h2", null, "New note")); host.appendChild(head);
    add.bar = el("div", "steps"); add.bar.setAttribute("aria-label", "Steps");
    host.appendChild(add.bar);
    ADD_STEPS.forEach(function (s) {
      var p = s[0] === "note" ? buildNoteStep() : s[0] === "underlyings" ? buildUnderlyingsStep() :
        s[0] === "coupon" ? buildCouponStep() : s[0] === "er" ? buildErStep() : s[0] === "investments" ? buildInvestmentsStep() : s[0] === "review" ? buildReviewStep() : placeholderPane(s[1]);
      p.hidden = s[0] !== "note";
      add.panes[s[0]] = p;
      host.appendChild(p);
    });
    add.msg = el("div"); add.msg.id = "addMsg"; add.msg.setAttribute("role", "status");
    host.appendChild(add.msg);
    var nav = el("div", "stepnav");
    add.prev = el("button", "secondary auto", "‹ Previous"); add.prev.type = "button";
    add.prev.addEventListener("click", function () { goStep(add.step - 1, false); });
    var right = el("div", "stepnav-right");
    var cancel = el("button", "secondary auto", "Cancel"); cancel.type = "button";
    cancel.addEventListener("click", cancelAdd);
    add.next = el("button", "primary inline", "Next ›"); add.next.type = "button";
    add.next.addEventListener("click", function () { goStep(add.step + 1, true); });
    add.save = el("button", "primary inline", "Save note"); add.save.type = "button"; add.save.hidden = true;
    add.save.addEventListener("click", saveNote);
    add.cancel = cancel;
    right.appendChild(cancel); right.appendChild(add.next); right.appendChild(add.save);
    nav.appendChild(add.prev); nav.appendChild(right);
    host.appendChild(nav);

    $("isinForm").hidden = true; $("noteResult").hidden = true; host.hidden = false;
    $("pageBody").textContent = ADD_BODY;
    attachNoteDates();
    addUnderlyingRow(false);
    addInvestmentRow(false);
    refreshIvStatus();
    loadAddInvestors();
    renderStepBar();
    add.f.isin.focus();
  }

  function leaveAdd() {
    closeNewInvestor(false);
    closeAddPopups();
    add = null;
    var host = $("noteAdd");
    clearEl(host); host.hidden = true;
    $("isinForm").hidden = false; $("noteResult").hidden = false;
    $("pageBody").textContent = NOTES_BODY;
  }
  function cancelAdd() {
    if (add && add.saving) return; // the note may already be on its way to the server
    if (addDirty() && !confirm("Discard the new note you started?")) return;
    leaveAdd();
    $("isin").focus();
  }

  var investorSeq = 0, investorsLoaded = false, allInvestors = [];
  function clearInvestors() { var r = $("investorResult"); while (r.firstChild) r.removeChild(r.firstChild); $("invCount").textContent = ""; }
  function resetInvestors() {
    investorSeq++; detailSeq++; investorsLoaded = false; allInvestors = [];
    clearInvestors(); $("invQuery").value = ""; $("invBtn").disabled = false;
    showInvestorList();
  }

  // ---- Investor detail and edit (investor.get / investor.update) ----
  var detailSeq = 0, detailSnap = null, detailId = "";
  var EDIT = [["contactIsdCode", "eCIsd"], ["contactNumber", "eCNum"], ["whatsappIsdCode", "eWIsd"], ["whatsappNumber", "eWNum"],
    ["emailConsent", "pill_emailConsent"], ["whatsappConsent", "pill_whatsappConsent"], ["couponConsent", "pill_couponConsent"],
    ["earlyConsent", "pill_earlyConsent"], ["redemptionConsent", "pill_redemptionConsent"]];
  var ISDS = window.IsdField ? { contactIsdCode: IsdField.attach($("eCIsd")), whatsappIsdCode: IsdField.attach($("eWIsd")) } : {};

  // ---- Add mode (investor.add): same form, plus name and email ----
  var IDENT = [["firstName", "eFirst"], ["lastName", "eLast"], ["email", "eEmail"]];
  var CONSENTS = ["emailConsent", "whatsappConsent", "couponConsent", "earlyConsent", "redemptionConsent"];
  var DEFAULT_ISD = "971"; // United Arab Emirates, as in the legacy form
  var EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
  var NAME_RE = /^[A-Za-z]+$/; // same rule as validateInvestor_ in Code.gs
  var addMode = false, waManual = false, waLast = { isd: "", num: "" };

  function setAddMode(on) {
    addMode = on;
    $("eIdentity").hidden = !on;
    $("dLockNote").hidden = on;
    $("dFacts").hidden = on;
    $("dInvBlock").hidden = on;
    $("dSave").textContent = on ? "Add investor" : "Save changes";
  }

  // Contact ISD and number copy into WhatsApp until WhatsApp is changed by hand.
  // A WhatsApp value that differs from the last copied one means it was edited.
  function syncWa() {
    if (!addMode || waManual || $("dBody").hidden || !ISDS.whatsappIsdCode) return;
    var wIsd = ISDS.whatsappIsdCode.getCode(), wNum = $("eWNum").value;
    if (wIsd !== waLast.isd || wNum !== waLast.num) { waManual = true; return; }
    var cIsd = ISDS.contactIsdCode.getCode(), cNum = $("eCNum").value;
    if (cIsd && cIsd !== wIsd) ISDS.whatsappIsdCode.setCode(cIsd);
    if (cNum !== wNum) $("eWNum").value = cNum;
    waLast = { isd: ISDS.whatsappIsdCode.getCode(), num: $("eWNum").value };
  }
  ["input", "change", "click", "keyup", "focusout"].forEach(function (t) {
    document.addEventListener(t, function () { if (addMode) setTimeout(syncWa, 0); }, true);
  });

  function openAddInvestor() {
    if (!window.IsdField) { setMsg("The country selector did not load. Hard refresh (Ctrl+Shift+R), and check that isd.js and countries.js are on the site.", "err"); return; }
    detailSeq++; detailId = "";
    setMsg(""); setDMsg("");
    $("investorList").hidden = true; $("investorDetail").hidden = false;
    $("dName").textContent = "New investor"; $("dId").textContent = "New";
    setAddMode(true);
    IDENT.forEach(function (p) { $(p[1]).value = ""; });
    setF(["contactIsdCode"], DEFAULT_ISD); setF(["whatsappIsdCode"], DEFAULT_ISD);
    $("eCNum").value = ""; $("eWNum").value = "";
    CONSENTS.forEach(function (k) { setPills($("pill_" + k), "N"); });
    waManual = false;
    waLast = { isd: ISDS.whatsappIsdCode.getCode(), num: "" };
    $("dBody").hidden = false;
    detailSnap = formVals();
    $("eFirst").focus();
  }

  function validateAdd(v) {
    if (!v.firstName) return "First name is required.";
    if (!NAME_RE.test(v.firstName)) return "First name can contain letters A to Z only (no digits, spaces or symbols).";
    if (v.firstName.length > 25) return "First name cannot exceed 25 characters.";
    if (!v.lastName) return "Last name is required.";
    if (!NAME_RE.test(v.lastName)) return "Last name can contain letters A to Z only (no digits, spaces or symbols).";
    if (v.lastName.length > 25) return "Last name cannot exceed 25 characters.";
    if (!v.email) return "Email is required.";
    if (v.email.length > 254 || !EMAIL_RE.test(v.email)) return "Enter a valid email address.";
    return validateEdit(v);
  }

  // Duplicate key is first name + last name + email (as on the server). Checked against the
  // list already in memory, ignoring case; the server check still runs on save.
  function findDuplicate(v) {
    if (!investorsLoaded) return null;
    function key(f, l, e) { return [f, l, e].map(function (s) { return String(s || "").trim().toLowerCase(); }).join("|"); }
    var k = key(v.firstName, v.lastName, v.email);
    for (var i = 0; i < allInvestors.length; i++) {
      var p = allInvestors[i];
      if (key(p.firstName, p.lastName, p.email) === k) return p;
    }
    return null;
  }

  async function submitAdd() {
    syncWa();
    var v = formVals(), bad = validateAdd(v);
    if (bad) { setDMsg(bad, "err"); return; }
    var dup = findDuplicate(v);
    if (dup) { setDMsg("This investor already exists as " + dup.investorId + " (same first name, last name and email).", "err"); return; }
    var seq = ++detailSeq, tok = token, btn = $("dSave"), inv = {};
    IDENT.concat(EDIT).forEach(function (e) { inv[e[0]] = v[e[0]]; });
    busy(btn, true); setDMsg("Adding...");
    var r = await callApi("investor.add", { investor: inv }, tok);
    busy(btn, false);
    if (seq !== detailSeq || tok !== token || !addMode) return;
    if (r.ok && r.data && r.data.investorId) {
      var id = r.data.investorId;
      detailSnap = null; setAddMode(false);
      loadInvestors();
      openInvestor(id, "Investor " + id + " added.");
      return;
    }
    if (r.error && r.error.code === "UNAUTHENTICATED") { sessionEnded(); return; }
    if (r.error && r.error.code === "CONFLICT") { setDMsg("An investor with this first name, last name and email already exists.", "err"); return; }
    setDMsg(errText(r.error), "err");
  }

  function setPills(group, v) {
    Array.prototype.forEach.call(group.querySelectorAll("button"), function (b) {
      b.setAttribute("aria-checked", b.getAttribute("data-v") === v ? "true" : "false");
    });
  }
  function getF(p) {
    if (ISDS[p[0]]) return ISDS[p[0]].getCode();
    var e = $(p[1]);
    if (e.classList.contains("pills")) {
      var b = e.querySelector('[aria-checked="true"]');
      return b ? b.getAttribute("data-v") : "";
    }
    return e.value.trim();
  }
  function setF(p, v) {
    if (ISDS[p[0]]) { ISDS[p[0]].setCode(v); return; }
    var e = $(p[1]);
    if (e.classList.contains("pills")) setPills(e, v); else e.value = v;
  }

  function setDMsg(t, cls) { var m = $("dMsg"); m.textContent = t || ""; m.className = cls || ""; }
  function fmtTs(s) { if (!s) return ""; var d = new Date(s); return isNaN(d.getTime()) ? String(s) : d.toLocaleString(); }
  function formVals() {
    var o = {};
    (addMode ? IDENT.concat(EDIT) : EDIT).forEach(function (p) { o[p[0]] = getF(p); });
    return o;
  }
  function formDirty() {
    if (!detailSnap) return false;
    var v = formVals();
    return Object.keys(detailSnap).some(function (k) { return v[k] !== detailSnap[k]; });
  }
  function showInvestorList() {
    $("investorDetail").hidden = true; $("investorList").hidden = false;
    $("dBody").hidden = true; detailSnap = null; detailId = ""; setDMsg("");
    setAddMode(false);
  }
  function leaveDetail() {
    if (formDirty() && !confirm("Discard unsaved changes?")) return;
    showInvestorList();
  }
  function validateEdit(v) {
    var who = [["contact", "Contact"], ["whatsapp", "WhatsApp"]];
    for (var i = 0; i < who.length; i++) {
      var isd = v[who[i][0] + "IsdCode"], num = v[who[i][0] + "Number"], n = who[i][1];
      if (!/^\d{1,4}$/.test(isd)) return "Choose the " + n + " ISD code from the list.";
      if (!/^\d+$/.test(num)) return n + " number must be digits only.";
      if ((isd + num).length > 15) return n + " number including the ISD code cannot exceed 15 digits.";
    }
    return "";
  }

  function fillDetail(d) {
    var inv = d.investor || {};
    $("dName").textContent = (String(inv.firstName || "") + " " + String(inv.lastName || "")).trim();
    $("dId").textContent = val(inv.investorId);
    var f = $("dFacts"); while (f.firstChild) f.removeChild(f.firstChild);
    var info = { "Email": inv.email, "Portal access": inv.portalAccess, "Created": fmtTs(inv.createdTimestamp), "Last modified": fmtTs(inv.modifiedTimestamp) };
    f.appendChild(facts(info, ["Email", "Portal access", "Created", "Last modified"]));
    EDIT.forEach(function (p) {
      var v = inv[p[0]] == null ? "" : String(inv[p[0]]);
      if (p[0].indexOf("Consent") !== -1 && v !== "Y" && v !== "N") v = "N";
      setF(p, v);
    });
    detailSnap = formVals();
    var host = $("dInv"); while (host.firstChild) host.removeChild(host.firstChild);
    host.appendChild(table("Active investments", ["Investment ID", "ISIN", "Amount", "NAV%", "Face value", "Start date"],
      (d.investments || []).map(function (x) { return [x.investmentId, x.isin, x.amount, x.nav, x.faceValue, x.startDate]; })));
    allInvestors = allInvestors.map(function (p) { return p.investorId === inv.investorId ? inv : p; });
    $("dBody").hidden = false;
  }

  async function openInvestor(id, doneMsg) {
    var seq = ++detailSeq, tok = token;
    setAddMode(false);
    detailId = id; detailSnap = null;
    $("investorList").hidden = true; $("investorDetail").hidden = false; $("dBody").hidden = true;
    $("dName").textContent = ""; $("dId").textContent = id;
    setMsg(""); setDMsg("Loading...");
    var r = await callApi("investor.get", { investorId: id }, tok);
    if (seq !== detailSeq || tok !== token) return;
    if (r.ok && r.data && r.data.investor) {
      if (!window.IsdField) { setDMsg("The country selector did not load. Hard refresh (Ctrl+Shift+R), and check that isd.js and countries.js are on the site.", "err"); return; }
      fillDetail(r.data); setDMsg(doneMsg || "", doneMsg ? "ok" : ""); return;
    }
    if (r.error && r.error.code === "UNAUTHENTICATED") { sessionEnded(); return; }
    showInvestorList();
    setMsg(r.error && r.error.code === "NOT_FOUND" ? "Investor not found. Refresh the list." : errText(r.error), "err");
  }

  $("invBack").addEventListener("click", leaveDetail);
  $("dCancel").addEventListener("click", leaveDetail);
  $("invEditForm").addEventListener("click", function (ev) {
    var b = ev.target.closest(".pills button");
    if (b) setPills(b.parentNode, b.getAttribute("data-v"));
  });
  ["eCNum", "eWNum"].forEach(function (id) {
    $(id).addEventListener("input", function () { var c = this.value.replace(/\D/g, ""); if (c !== this.value) this.value = c; });
  });
  $("invEditForm").addEventListener("submit", async function (ev) {
    ev.preventDefault();
    if (addMode) { submitAdd(); return; }
    var v = formVals(), bad = validateEdit(v);
    if (bad) { setDMsg(bad, "err"); return; }
    if (!formDirty()) { setDMsg("No changes to save."); return; }
    var seq = ++detailSeq, tok = token, id = detailId, btn = $("dSave"), p = { investorId: id };
    EDIT.forEach(function (e) { p[e[0]] = v[e[0]]; });
    busy(btn, true); setDMsg("Saving...");
    var r = await callApi("investor.update", p, tok);
    busy(btn, false);
    if (seq !== detailSeq || tok !== token || detailId !== id) return;
    if (r.ok) {
      var g = await callApi("investor.get", { investorId: id }, tok);
      if (seq !== detailSeq || tok !== token || detailId !== id) return;
      if (g.ok && g.data && g.data.investor) { fillDetail(g.data); setDMsg("Saved.", "ok"); }
      else { detailSnap = v; setDMsg("Saved. The details could not be refreshed.", "ok"); }
      return;
    }
    if (r.error && r.error.code === "UNAUTHENTICATED") { sessionEnded(); return; }
    setDMsg(errText(r.error), "err");
  });

  // Filters the list already in memory: every typed word must appear in the ID, name or email.
  function filterInvestors() {
    var q = $("invQuery").value.trim();
    var tokens = q.toLowerCase().split(/\s+/).filter(Boolean);
    var list = tokens.length ? allInvestors.filter(function (p) {
      var hay = [p.investorId, p.firstName, p.lastName, p.email].join(" ").toLowerCase();
      return tokens.every(function (t) { return hay.indexOf(t) !== -1; });
    }) : allInvestors;
    renderInvestors(list, q, allInvestors.length);
  }

  function renderInvestors(list, query, total) {
    clearInvestors();
    var n = list.length;
    $("invCount").textContent = query
      ? n + " of " + total + (total === 1 ? " investor" : " investors")
      : total + (total === 1 ? " investor" : " investors");
    $("investorResult").appendChild(table("Investors",
      ["Investor ID", "Name", "Email", "Contact", "WhatsApp", "Email consent", "WhatsApp consent", "Coupon consent", "ER consent", "Redemption consent", "Portal access"],
      list.map(function (p) {
        return [p.investorId, (String(p.firstName || "") + " " + String(p.lastName || "")).trim(), p.email,
          phone(p.contactIsdCode, p.contactNumber), phone(p.whatsappIsdCode, p.whatsappNumber),
          p.emailConsent, p.whatsappConsent, p.couponConsent, p.earlyConsent, p.redemptionConsent, p.portalAccess];
      }), function (i) { openInvestor(list[i].investorId); }));
  }

  async function loadInvestors() {
    var seq = ++investorSeq, tok = token, btn = $("invBtn");
    busy(btn, true); setMsg("Loading...");
    var r = await callApi("investor.list", { query: "" }, tok);
    busy(btn, false);
    if (seq !== investorSeq || tok !== token) return; // signed out or superseded meanwhile
    if (r.ok && r.data && Array.isArray(r.data.investors)) {
      setMsg(""); investorsLoaded = true; allInvestors = r.data.investors; filterInvestors(); return;
    }
    if (r.error && r.error.code === "UNAUTHENTICATED") { sessionEnded(); return; }
    clearInvestors();
    setMsg(errText(r.error), "err");
  }

  $("investorForm").addEventListener("submit", function (ev) { ev.preventDefault(); });
  $("invQuery").addEventListener("input", function () { if (investorsLoaded) filterInvestors(); });
  $("invQuery").addEventListener("keydown", function (ev) {
    if (ev.key === "Escape" && $("invQuery").value) { $("invQuery").value = ""; if (investorsLoaded) filterInvestors(); }
  });
  $("invBtn").addEventListener("click", function () { loadInvestors(); });
  $("invAddBtn").addEventListener("click", openAddInvestor);

  $("noteAddBtn").addEventListener("click", openAdd);

  $("isinForm").addEventListener("submit", async function (ev) {
    ev.preventDefault();
    if (isinPicker) isinPicker.close();
    if (notesDirty() && !confirm("Discard your unsaved investment changes?")) return;
    lookupIsin();
  });

  // Looks up the ISIN in the field (the caller has already asked about unsaved changes).
  async function lookupIsin() {
    var isin = $("isin").value.trim().toUpperCase();
    $("isin").value = isin;
    if (!/^[A-Z0-9]{12}$/.test(isin)) { setMsg("Pick a note from the list, or enter a 12-character ISIN (letters and digits).", "err"); return; }
    var seq = ++noteSeq, tok = token, btn = $("isinBtn");
    busy(btn, true); setMsg("Searching..."); clearNote();
    var r = await callApi("note.get", { isin: isin }, tok);
    busy(btn, false);
    if (seq !== noteSeq || tok !== token) return; // signed out or superseded meanwhile
    if (r.ok && r.data) { setMsg(""); renderNote(r.data); return; }
    if (r.error && r.error.code === "UNAUTHENTICATED") { sessionEnded(); return; }
    if (r.error && r.error.code === "NOT_FOUND") { setMsg("No note found for " + isin + ".", "err"); return; }
    setMsg(errText(r.error), "err");
  }

  function showHome(me) {
    var until = me.expiresAt ? new Date(me.expiresAt).toLocaleString() : "";
    $("whoami").textContent = "Signed in as " + me.subject + " (" + me.role + ")" + (until ? ". Session ends " + until + "." : "");
    showView("home");
    showPage("tasks");
    loadTasks();
  }
  function setMsg(text, cls) { var m = $("msg"); m.textContent = text || ""; m.className = cls || ""; }
  function busy(btn, on) { btn.disabled = on; }

  function saveToken(t) { token = t; try { sessionStorage.setItem(KEY, t); } catch (e) {} }
  function clearToken() { token = null; try { sessionStorage.removeItem(KEY); } catch (e) {} }
  function loadToken() { try { return sessionStorage.getItem(KEY); } catch (e) { return null; } }

  async function callApi(action, params, tok) {
    var body = { v: 1, action: action, params: params || {}, requestId: crypto.randomUUID() };
    if (tok) body.token = tok;
    var ctrl = new AbortController();
    var timer = setTimeout(function () { ctrl.abort(); }, 30000);
    try {
      var res = await fetch(cfg.apiUrl, { method: "POST", body: JSON.stringify(body), redirect: "follow", signal: ctrl.signal });
      var text = await res.text();
      try { return JSON.parse(text); }
      catch (e) { return { ok: false, error: { code: "NETWORK_ERROR", message: "Unexpected response from the server." } }; }
    } catch (e) {
      return { ok: false, error: { code: "NETWORK_ERROR", message: "Could not reach the server." } };
    } finally { clearTimeout(timer); }
  }

  function errText(err) {
    if (!err) return "Something went wrong.";
    if (err.code === "RATE_LIMITED") {
      var s = err.retryAfterSeconds;
      return "Too many attempts. " + (s ? "Try again in " + (s >= 120 ? Math.ceil(s / 60) + " minutes." : s + " seconds.") : "Try again later.");
    }
    if (err.code === "OTP_INVALID") return "That code is not valid or has expired. You can request a new code.";
    return err.message || "Something went wrong.";
  }

  function startCooldown(seconds) {
    var btn = $("resendBtn");
    clearInterval(cooldownTimer);
    var left = seconds;
    function tick() {
      if (left > 0) { btn.disabled = true; btn.textContent = "Send a new code (" + left + "s)"; left--; }
      else { clearInterval(cooldownTimer); btn.disabled = false; btn.textContent = "Send a new code"; }
    }
    tick();
    cooldownTimer = setInterval(tick, 1000);
  }

  async function requestCode(btn) {
    busy(btn, true); setMsg("Sending...");
    var r = await callApi("auth.requestOtp", { email: email });
    busy(btn, false);
    if (r.ok) {
      var mins = Math.round((r.data.expiresInSeconds || 600) / 60);
      $("codeHint").textContent = "If this address is authorised, a code has been sent. It expires in " + mins + " minutes.";
      showView("code");
      startCooldown(r.data.resendAfterSeconds || 60);
    } else {
      setMsg(errText(r.error), "err");
      if (r.error && r.error.code === "RATE_LIMITED" && !views.code.hidden) startCooldown(r.error.retryAfterSeconds || 60);
    }
  }

  $("emailForm").addEventListener("submit", function (ev) {
    ev.preventDefault();
    var v = $("email").value.trim().toLowerCase();
    if (v.length < 5 || v.indexOf("@") < 1) { setMsg("Enter a valid email address.", "err"); return; }
    email = v;
    requestCode($("sendBtn"));
  });

  $("resendBtn").addEventListener("click", function () { requestCode($("resendBtn")); });
  $("backBtn").addEventListener("click", function () { clearInterval(cooldownTimer); email = ""; showView("email"); });

  $("codeForm").addEventListener("submit", async function (ev) {
    ev.preventDefault();
    var code = getCode();
    if (!/^[0-9]{6}$/.test(code)) {
      $("codeGroup").classList.add("invalid");
      setMsg("Enter the 6-digit code.", "err");
      return;
    }
    var btn = $("verifyBtn");
    busy(btn, true); setMsg("Checking...");
    var r = await callApi("auth.verifyOtp", { email: email, code: code });
    busy(btn, false);
    if (r.ok) {
      saveToken(r.data.token);
      clearInterval(cooldownTimer);
      showHome({ role: r.data.role, subject: r.data.subject, expiresAt: r.data.expiresAt });
    } else {
      clearCode();
      $("codeGroup").classList.add("invalid");
      boxes[0].focus();
      setMsg(errText(r.error), "err");
    }
  });

  $("logoutBtn").addEventListener("click", async function () {
    if (notesDirty() && !confirm("Discard your unsaved investment changes and sign out?")) return;
    if (addDirty() && !confirm("Discard the new note you started and sign out?")) return;
    if (tasksDirty() && !confirm("Discard the redemption amount you typed and sign out?")) return;
    var btn = $("logoutBtn");
    busy(btn, true);
    if (token) await callApi("auth.logout", {}, token);
    busy(btn, false);
    badgeSeq++;
    clearToken(); email = "";
    showView("email");
    setMsg("Signed out.", "ok");
  });

  async function start() {
    if (cfg.environment) {
      $("env").textContent = String(cfg.environment).toUpperCase();
      $("env").hidden = false;
    }
    if (!cfg.apiUrl || cfg.apiUrl.indexOf("https://script.google.com/") !== 0) {
      showView("email"); setMsg("config.js has no valid API URL.", "err"); return;
    }
    var saved = loadToken();
    if (saved) {
      var r = await callApi("auth.me", {}, saved);
      if (r.ok) { token = saved; showHome(r.data); return; }
      clearToken();
      showView("email");
      if (r.error && r.error.code !== "UNAUTHENTICATED") setMsg(errText(r.error), "err");
      else setMsg("Your session has ended. Please sign in again.");
      return;
    }
    showView("email");
  }
  start();
})();
