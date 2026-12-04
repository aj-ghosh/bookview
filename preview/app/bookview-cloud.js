/* BookView Stage 2 — cloud wiring layer.
 *
 * Loaded AFTER the v4.1 app script in app.html. In demo mode (no anon
 * key in config.js) it does nothing and the prototype behaves exactly
 * as before. In cloud mode it:
 *   1. Gates the app behind Google sign-in (Supabase Auth).
 *   2. Enforces invite-only in the UI: the database already enforces
 *      it (no profiles row -> RLS denies everything); here an
 *      uninvited account simply gets the "invite only" screen.
 *   3. Replaces localStorage persistence with Supabase: the board is
 *      loaded from Postgres on sign-in and every save() syncs back.
 *   4. Routes VA messages to the `va` Edge Function (draft -> confirm
 *      -> write, server-side). If the function reports it is not
 *      configured (MODEL_API_KEY not set yet), it falls back to the
 *      prototype's built-in demo assistant so the app still works.
 *
 * No-PII note: this layer moves exactly the fields the prototype
 * already had — labels, statuses, amounts, agent codes. There is no
 * client-identifier field anywhere in the payload shapes below,
 * mirroring the database schema.
 */
(function () {
  "use strict";

  var CFG = window.BOOKVIEW_CONFIG || {};
  var gate = document.getElementById("authGate");

  function gateShow(which) {
    if (!gate) return;
    gate.style.display = "flex";
    ["gateLoading", "gateSignIn", "gateInvite", "gateError"].forEach(function (id) {
      var el = document.getElementById(id);
      if (el) el.style.display = id === which ? "" : "none";
    });
  }
  function gateHide() { if (gate) gate.style.display = "none"; }

  // ------------------------------------------------------------ demo mode
  if (!CFG.SUPABASE_URL || !CFG.SUPABASE_ANON_KEY || !window.supabase) {
    gateHide();
    console.info("[BookView] Demo mode — add SUPABASE_ANON_KEY to config.js to enable cloud.");
    return;
  }

  // ------------------------------------------------------------ cloud mode
  var sb = window.supabase.createClient(CFG.SUPABASE_URL, CFG.SUPABASE_ANON_KEY);
  var BV = {
    sb: sb,
    user: null,
    boardId: null,
    syncTimer: null,
    syncError: false
  };
  window.BV = BV;

  gateShow("gateLoading");

  // Small sync status pill, bottom-left.
  var pill = document.createElement("div");
  pill.id = "bvSyncPill";
  pill.textContent = "Connecting…";
  document.body.appendChild(pill);
  function setPill(text, isErr) {
    pill.textContent = text;
    pill.className = isErr ? "err" : "";
  }

  window.bvSignIn = function () {
    sb.auth.signInWithOAuth({
      provider: "google",
      options: { redirectTo: window.location.href.split("#")[0] }
    });
  };
  window.bvSignOut = function () {
    sb.auth.signOut().then(function () { window.location.reload(); });
  };

  // ------------------------------------------------------------ mapping
  function daysBetween(a, b) { return Math.round((b - a) / 86400000); }
  function todayMidnight() { var d = new Date(); d.setHours(0, 0, 0, 0); return d; }
  function isoOf(d) {
    return d.getFullYear() + "-" + String(d.getMonth() + 1).padStart(2, "0") +
      "-" + String(d.getDate()).padStart(2, "0");
  }

  function rowsToState(board, cases, tasks, renewals, licenses, events, tasksLeft) {
    var byCase = {};
    tasks.forEach(function (t) {
      (byCase[t.case_id] = byCase[t.case_id] || []).push(t);
    });
    var today = todayMidnight();
    var state = {
      cases: cases.map(function (r, i) {
        BV.caseUuid = BV.caseUuid || {};
        BV.caseUuid[i + 1] = r.id;
        return {
          id: i + 1,
          _uuid: r.id,
          who: r.label,
          type: r.type || "",
          company: r.company || "",
          product: r.product || "",
          status: r.status,
          detail: r.detail || "",
          age: Math.max(0, daysBetween(new Date(r.app_date + "T12:00:00"), today)),
          fyc: Number(r.fyc) || 0,
          credits: Number(r.carrier_credits) || 0,
          size: Number(r.case_size) || 0,
          share: r.my_share == null ? 1 : Number(r.my_share),
          splits: Array.isArray(r.splits) ? r.splits : [],
          exam: r.exam_date || undefined,
          docs: !!r.docs_in_cloud,
          postDocs: !!r.post_delivery_docs,
          funding: r.funding_source || "",
          waitingOn: r.waiting_on || "",
          recurring: !!r.recurring,
          stuck: !!r.stuck,
          tasks: (byCase[r.id] || [])
            .sort(function (a, b) { return a.position - b.position; })
            .map(function (t) {
              return { t: t.title, done: !!t.done, due: t.due_date || undefined };
            })
        };
      }),
      renewals: renewals.map(function (r) {
        return { who: r.label, line: r.line || "", carrier: r.carrier || "", date: r.renewal_date, premium: Number(r.premium) || 0 };
      }),
      licenses: licenses.map(function (r) {
        var appts = {};
        Object.keys(r.appointments || {}).forEach(function (k) { appts[k] = r.appointments[k] ? 1 : 0; });
        return { state: r.state, expires: r.expires_on, ce: r.ce_status || "", appts: appts };
      }),
      events: events.map(function (r) {
        return {
          off: daysBetween(today, new Date(r.event_date + "T12:00:00")),
          time: r.time_text || "",
          kind: r.kind || "",
          title: r.title
        };
      }),
      onboarded: true,
      vaCredits: tasksLeft == null ? 1000 : tasksLeft
    };
    return state;
  }

  function labelNumberOf(who) {
    var m = String(who || "").match(/(\d+)\s*$/);
    return m ? parseInt(m[1], 10) : null;
  }

  // ------------------------------------------------------------ loading
  function renderAll() {
    renderKPIs(); renderFilters(); renderCases(); renderTasks();
    renderRenewals(); renderLicenses(); renderCalendar(); renderCredits();
  }

  function loadBoard() {
    return sb.from("boards").select("*").eq("is_default", true).maybeSingle()
      .then(function (res) {
        if (res.error) throw res.error;
        if (!res.data) throw new Error("no_board");
        BV.boardId = res.data.id;
        var b = BV.boardId;
        return Promise.all([
          sb.from("cases").select("*").eq("board_id", b).order("created_at", { ascending: true }),
          sb.from("case_tasks").select("*").eq("owner_id", BV.user.id),
          sb.from("renewals").select("*").eq("board_id", b),
          sb.from("licenses").select("*").eq("board_id", b),
          sb.from("events").select("*").eq("board_id", b),
          sb.rpc("va_balance", { p_owner: BV.user.id })
        ]);
      })
      .then(function (rs) {
        rs.forEach(function (r) { if (r.error) throw r.error; });
        var bal = rs[5].data || {};
        S = rowsToState(BV.boardId, rs[0].data, rs[1].data, rs[2].data, rs[3].data, rs[4].data, bal.tasks_left);
        var fr = document.getElementById("firstrunBack");
        if (fr) fr.classList.remove("open");
        renderAll();
        setPill("Cloud board loaded ✓", false);
      });
  }

  // ------------------------------------------------------------ syncing
  // Phase 1 sync strategy: full-board write-through on every save(),
  // debounced. Board sizes are small (hundreds of cases); a diff-based
  // sync is a Phase 2 optimization, noted in BUILD-STATUS.md.
  function syncNow() {
    if (!BV.boardId || !BV.user) return Promise.resolve();
    setPill("Syncing…", false);
    var owner = BV.user.id, board = BV.boardId, today = todayMidnight();

    var caseRows = S.cases.map(function (c) {
      if (!c._uuid) c._uuid = crypto.randomUUID();
      var app = new Date(today); app.setDate(app.getDate() - (c.age || 0));
      return {
        id: c._uuid,
        board_id: board,
        owner_id: owner,
        client_ref: String(c.id),
        label: c.who,
        label_number: labelNumberOf(c.who),
        type: c.type || "",
        company: c.company || "",
        product: c.product || "",
        status: c.status || "Pending",
        detail: c.detail || "",
        app_date: isoOf(app),
        fyc: c.fyc || 0,
        carrier_credits: c.credits || 0,
        case_size: c.size || 0,
        my_share: c.share == null ? 1 : c.share,
        splits: c.splits || [],
        exam_date: c.exam || null,
        docs_in_cloud: !!c.docs,
        post_delivery_docs: !!c.postDocs,
        funding_source: c.funding || "",
        waiting_on: c.waitingOn || "",
        recurring: !!c.recurring,
        stuck: !!c.stuck
      };
    });
    var keepIds = caseRows.map(function (r) { return r.id; });
    var maxLabel = caseRows.reduce(function (m, r) {
      return r.label_number != null ? Math.max(m, r.label_number) : m;
    }, 0);

    var chain = Promise.resolve();
    if (caseRows.length) {
      chain = chain.then(function () {
        return sb.from("cases").upsert(caseRows, { onConflict: "id" })
          .then(function (r) { if (r.error) throw r.error; });
      });
    }
    // Remove cases deleted on the board (their tasks cascade).
    chain = chain.then(function () {
      var q = sb.from("cases").delete().eq("board_id", board);
      if (keepIds.length) q = q.not("id", "in", "(" + keepIds.join(",") + ")");
      return q.then(function (r) { if (r.error) throw r.error; });
    });
    // Tasks: rewrite the owner's stacks from state.
    chain = chain.then(function () {
      return sb.from("case_tasks").delete().eq("owner_id", owner)
        .then(function (r) { if (r.error) throw r.error; });
    }).then(function () {
      var rows = [];
      S.cases.forEach(function (c) {
        (c.tasks || []).forEach(function (t, i) {
          rows.push({
            case_id: c._uuid, owner_id: owner, title: t.t,
            done: !!t.done, due_date: t.due || null, position: i
          });
        });
      });
      if (!rows.length) return null;
      return sb.from("case_tasks").insert(rows)
        .then(function (r) { if (r.error) throw r.error; });
    });
    // Renewals / licenses / events: same rewrite pattern (small sets).
    chain = chain.then(function () {
      return sb.from("renewals").delete().eq("board_id", board)
        .then(function (r) { if (r.error) throw r.error; });
    }).then(function () {
      if (!S.renewals.length) return null;
      return sb.from("renewals").insert(S.renewals.map(function (r) {
        return { board_id: board, owner_id: owner, label: r.who, line: r.line || "", carrier: r.carrier || "", renewal_date: r.date, premium: r.premium || 0 };
      })).then(function (r) { if (r.error) throw r.error; });
    }).then(function () {
      return sb.from("licenses").delete().eq("board_id", board)
        .then(function (r) { if (r.error) throw r.error; });
    }).then(function () {
      if (!S.licenses.length) return null;
      return sb.from("licenses").insert(S.licenses.map(function (r) {
        var appts = {};
        Object.keys(r.appts || {}).forEach(function (k) { appts[k] = !!r.appts[k]; });
        return { board_id: board, owner_id: owner, state: r.state, expires_on: r.expires, ce_status: r.ce || "", appointments: appts };
      })).then(function (r) { if (r.error) throw r.error; });
    }).then(function () {
      return sb.from("events").delete().eq("board_id", board)
        .then(function (r) { if (r.error) throw r.error; });
    }).then(function () {
      if (!S.events.length) return null;
      return sb.from("events").insert(S.events.map(function (e) {
        var d = new Date(today); d.setDate(d.getDate() + (e.off || 0));
        return { board_id: board, owner_id: owner, event_date: isoOf(d), time_text: e.time || "", kind: e.kind || "", title: e.title };
      })).then(function (r) { if (r.error) throw r.error; });
    });
    // Keep the server-side label counter ahead of anything created here,
    // so VA-created cases never collide on numbers.
    if (maxLabel > 0) {
      chain = chain.then(function () {
        return sb.from("boards")
          .update({ label_counter: maxLabel })
          .eq("id", board).lt("label_counter", maxLabel)
          .then(function () { /* best effort */ });
      });
    }
    return chain.then(function () {
      BV.syncError = false;
      setPill("Saved to cloud ✓", false);
    }).catch(function (e) {
      BV.syncError = true;
      setPill("Sync error — working locally, will retry", true);
      console.error("[BookView] sync failed", e);
    });
  }

  // ------------------------------------------------------------ overrides
  var localSave = window.save;
  window.save = function () {
    try { localSave(); } catch (e) { /* local cache is best-effort */ }
    if (!BV.boardId) return;
    clearTimeout(BV.syncTimer);
    BV.syncTimer = setTimeout(syncNow, 900);
  };

  var localHandleAI = window.handleAI;
  window.demoTopUp = function () {
    botMsg("Top-ups open when billing switches on — for now, VA tasks refill to 1,000 each month and unused ones bank (up to 3,000).");
  };

  function invokeVA(body) {
    return sb.functions.invoke(CFG.VA_FUNCTION || "va", { body: body })
      .then(function (res) {
        if (!res.error) return res.data;
        var ctx = res.error && res.error.context;
        if (ctx && typeof ctx.json === "function") {
          return ctx.json().catch(function () { return { error: "invoke_failed" }; });
        }
        return { error: "invoke_failed" };
      })
      .catch(function () { return { error: "invoke_failed" }; });
  }

  function applyBalance(bal) {
    if (bal && typeof bal.tasks_left === "number") {
      S.vaCredits = bal.tasks_left;
      renderCredits();
    }
  }

  window.sendAI = function () {
    var inp = document.getElementById("aiText");
    var v = (inp.value || "").trim();
    if (!v) return;
    inp.value = "";
    userMsg(v);

    // Same hard guardrail as the demo assistant (server re-checks too).
    if (/\d{3}-\d{2}-\d{4}/.test(v) || /\b(ssn|social security|date of birth|policy number|account number)\b/i.test(v)) {
      botMsg("⛔ I can't take that — BookView never stores client identifiers (no SSNs, birth dates, or policy/account numbers). Refer to the case by its label instead, like “John M. S. 12”.");
      return;
    }

    botMsg("…");
    var thinking = chat.lastChild;
    invokeVA({ action: "draft", message: v }).then(function (data) {
      if (thinking && thinking.parentNode) thinking.remove();
      if (!data || data.error) {
        if (data && data.error === "out_of_tasks") {
          applyBalance(data.balance);
          botMsg("You're out of VA tasks. Your board works as normal — tasks only cover VA. They refill to 1,000 next month (unused ones bank, up to 3,000).");
          return;
        }
        // Not configured / unreachable: fall back to the built-in
        // demo assistant so the app never dead-ends.
        if (data && data.error === "va_not_configured") {
          botMsg("Cloud VA isn't switched on yet — answering with the built-in assistant.");
        }
        localHandleAI(v);
        return;
      }
      applyBalance(data.balance);
      if (data.redactions && data.redactions.length) {
        var kinds = data.redactions.map(function (f) { return f.kind.replace(/_/g, " "); }).join(", ");
        botMsg("🔒 Before anything was sent, I stripped: " + kinds + ". BookView never stores or sends client identifiers.");
      }
      var act = data.action || {};
      if (act.type === "answer") {
        botMsg((act.payload && act.payload.text) || "Done.");
        return;
      }
      draftCard("<b>VA draft:</b> " + (act.summary || act.type), function () {
        invokeVA({ action: "confirm", draft_id: data.draft_id }).then(function (res) {
          if (res && res.ok) {
            botMsg(res.applied || "Saved.");
            applyBalance(res.balance);
            loadBoard();
          } else {
            botMsg("Couldn't save that — " + ((res && res.error) || "please try again") + ". Nothing was written.");
          }
        });
      });
    });
  };

  // ------------------------------------------------------------ boot
  function boot(session) {
    if (!session) { gateShow("gateSignIn"); setPill("Signed out", false); return; }
    BV.user = session.user;
    sb.from("profiles").select("id, email").eq("id", BV.user.id).maybeSingle()
      .then(function (res) {
        if (res.error) throw res.error;
        if (!res.data) {
          // Authenticated with Google, but the email is not on the
          // invite allowlist -> no profile -> invite-only screen.
          gateShow("gateInvite");
          setPill("Invite only", true);
          return;
        }
        gateHide();
        // Sign-out affordance.
        if (!document.getElementById("bvSignOut")) {
          var b = document.createElement("button");
          b.id = "bvSignOut";
          b.textContent = "Sign out";
          b.onclick = window.bvSignOut;
          document.body.appendChild(b);
        }
        return loadBoard();
      })
      .catch(function (e) {
        console.error("[BookView] boot failed", e);
        gateShow("gateError");
      });
  }

  sb.auth.getSession().then(function (res) { boot(res.data.session); });
  sb.auth.onAuthStateChange(function (_evt, session) {
    if (session && !BV.user) boot(session);
    if (!session) { BV.user = null; gateShow("gateSignIn"); }
  });
})();
