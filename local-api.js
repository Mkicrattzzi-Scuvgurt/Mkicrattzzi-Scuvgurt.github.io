/* Local, serverless replacement for the Replit /api backend.
   Coins, bets and scores live in this browser's localStorage only.
   Injected before the app scripts; intercepts same-origin /api/* fetch calls. */
(function () {
  "use strict";
  var origFetch = window.fetch.bind(window);
  var WALLET_KEY = "thesix_local_wallet_v1";
  var SESS_KEY = "thesix_local_sessions_v1";
  var ANON_STARTER = 1000, ANON_REFILL = 200;
  var CREDIT_CAP_MIN = 6.0, CREDIT_PER_ROUND = 5.0;
  var HOUSE_EDGE = 0.03;

  function load(key, dflt) { try { var v = localStorage.getItem(key); return v ? JSON.parse(v) : dflt; } catch (e) { return dflt; } }
  function save(key, v) { try { localStorage.setItem(key, JSON.stringify(v)); } catch (e) {} }

  function wallet() {
    var w = load(WALLET_KEY, null);
    if (!w) w = { tokens: ANON_STARTER, bestMultiplier: 1, dailyStreak: 0, lastDailyBonus: null, easterEgg: false, activeBet: null, retroBet: null };
    if (w.tokens <= 0 && !w.activeBet && !w.retroBet) w.tokens = ANON_REFILL; // same auto-refill as Replit guest mode
    return w;
  }
  function saveWallet(w) { save(WALLET_KEY, w); }
  function sessions() { return load(SESS_KEY, {}); }
  function saveSessions(s) { save(SESS_KEY, s); }

  // ---- provably-fair style crash point (same formula as Replit) ----
  var enc = new TextEncoder();
  function hex(buf) { return Array.prototype.map.call(new Uint8Array(buf), function (b) { return b.toString(16).padStart(2, "0"); }).join(""); }
  function randSeed() { var a = new Uint8Array(32); crypto.getRandomValues(a); return hex(a); }
  async function sha256Hex(s) { return hex(await crypto.subtle.digest("SHA-256", enc.encode(s))); }
  async function hmacHex(key, msg) {
    var k = await crypto.subtle.importKey("raw", enc.encode(key), { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
    return hex(await crypto.subtle.sign("HMAC", k, enc.encode(msg)));
  }
  function deriveCrashPoint(hmac) {
    var h = parseInt(hmac.slice(0, 8), 16);
    var r = h / 0xffffffff;
    if (r < 0.15) return +(1.1 + (r / 0.15) * 0.4).toFixed(2);
    if (r < 0.4) return +(1.5 + ((r - 0.15) / 0.25) * 1.0).toFixed(2);
    if (r < 0.65) return +(2.5 + ((r - 0.4) / 0.25) * 2.0).toFixed(2);
    if (r < 0.8) return +(4.5 + ((r - 0.65) / 0.15) * 3.0).toFixed(2);
    if (r < 0.9) return +(7.5 + ((r - 0.8) / 0.1) * 5.0).toFixed(2);
    return +(12.5 + ((r - 0.9) / 0.1) * 20.0).toFixed(2);
  }

  // ---- crash rounds: waiting 5s -> flying (+rate/s) -> crashed 4s ----
  function CrashEngine(rate, betKey) {
    this.rate = rate; this.betKey = betKey;
    this.phase = "waiting"; this.id = 0; this.seed = randSeed(); this.seedHash = "";
    this.crashPoint = 1.5; this.waitingUntil = Date.now() + 3000; this.flightStart = null;
    this.crashedAt = 0; this.history = []; this.ready = this.newRound(this.seed);
  }
  CrashEngine.prototype.newRound = async function (seed) {
    this.seed = seed;
    this.seedHash = await sha256Hex(seed);
    this.crashPoint = deriveCrashPoint(await hmacHex(seed, String(this.id)));
  };
  CrashEngine.prototype.mult = function () {
    if (this.phase === "crashed") return this.crashPoint;
    if (this.phase !== "flying" || this.flightStart === null) return 1;
    return Math.min(this.crashPoint, 1 + this.rate * ((Date.now() - this.flightStart) / 1000));
  };
  CrashEngine.prototype.advance = function () {
    var now = Date.now(), w = wallet(), changed = false;
    if (this.phase === "waiting" && now >= this.waitingUntil) { this.phase = "flying"; this.flightStart = this.waitingUntil; }
    if (this.phase === "flying" && this.mult() >= this.crashPoint) {
      this.phase = "crashed"; this.crashedAt = now;
      var bet = w[this.betKey];
      var entry = { crashedAt: this.crashPoint, playerWon: null, cashoutMultiplier: null, payout: null, roundId: this.id, serverSeed: this.seed, serverSeedHash: this.seedHash };
      if (bet) {
        if (bet.cashedOut) { entry.playerWon = true; entry.cashoutMultiplier = bet.cashoutMultiplier; entry.payout = 0; }
        else { entry.playerWon = false; }
        w[this.betKey] = null; changed = true;
      }
      this.history.unshift(entry); this.history = this.history.slice(0, 10);
    }
    if (this.phase === "crashed" && now - this.crashedAt >= 4000) {
      if (w[this.betKey]) { w[this.betKey] = null; changed = true; }
      this.id++; this.phase = "waiting"; this.flightStart = null;
      this.waitingUntil = now + 5000;
      this.newRound(randSeed());
    }
    if (changed) saveWallet(w);
  };
  CrashEngine.prototype.state = function () {
    this.advance();
    var w = wallet(), bet = w[this.betKey];
    var s = {
      phase: this.phase, multiplier: +this.mult().toFixed(4), adTokens: w.tokens, pendingWinnings: 0,
      activeBet: bet ? { adTokensUsed: bet.adTokensUsed, cashedOut: !!bet.cashedOut, cashoutMultiplier: bet.cashoutMultiplier || null } : null,
      crashedAt: this.phase === "crashed" ? this.crashPoint : null,
      history: this.history.slice(),
      creditCap: CREDIT_CAP_MIN, playerNumber: null, earlyBirdBonus: 0,
      serverSeedHash: this.seedHash, roundId: this.id, isGuest: true
    };
    if (this.rate !== 0.10) { s.growthRate = this.rate; s.serverTime = Date.now(); s.flightStartedAt = this.flightStart; }
    return s;
  };
  CrashEngine.prototype.placeBet = function (stake) {
    this.advance();
    if (!Number.isSafeInteger(stake) || stake < 1) return err(400, "Invalid request");
    if (this.phase !== "waiting" || Date.now() >= this.waitingUntil) return err(400, "Can only place bets while waiting for next round.");
    var w = wallet();
    if (w[this.betKey]) return err(400, "You already have an active bet.");
    if (w.tokens < stake) return err(400, "Not enough ad tokens.");
    w.tokens -= stake;
    w[this.betKey] = { adTokensUsed: stake, cashedOut: false, cashoutMultiplier: null };
    saveWallet(w);
    return ok({ success: true, adTokensRemaining: w.tokens, message: "Bet placed with " + stake + " ad token" + (stake > 1 ? "s" : "") + ". Good luck!" });
  };
  CrashEngine.prototype.cashout = function () {
    this.advance();
    if (this.phase !== "flying" || this.mult() >= this.crashPoint) return err(400, "No active flight to cash out from.");
    var w = wallet(), bet = w[this.betKey];
    if (!bet) return err(400, "No active bet to cash out.");
    if (bet.cashedOut) return err(400, "Already cashed out.");
    var mult = Math.min(this.mult(), CREDIT_CAP_MIN);
    bet.cashedOut = true; bet.cashoutMultiplier = +mult.toFixed(4);
    var won = Math.round(bet.adTokensUsed * mult);
    w.tokens += won;
    if (mult > w.bestMultiplier) w.bestMultiplier = +mult.toFixed(4);
    saveWallet(w);
    return ok({ success: true, multiplier: +mult.toFixed(4), tokensWon: won, adTokensRemaining: w.tokens, adsRequired: 0, payout: 0, message: "Cashed out at " + mult.toFixed(2) + "x! +" + won + " tokens." });
  };
  var airplane = new CrashEngine(0.10, "activeBet");
  var retro = new CrashEngine(0.08, "retroBet");

  // ---- helpers ----
  function ok(body, status) { return new Response(JSON.stringify(body), { status: status || 200, headers: { "Content-Type": "application/json" } }); }
  function err(status, msg) { return ok({ error: msg }, status); }
  function snapshot(name) { return origFetch(new URL("_snapshot/" + name, document.baseURI).pathname.replace(/^\/+/, "/")).catch(function () { return ok({}); }); }
  function snapshotAbs(name) {
    // resolve relative to site root (works at domain root)
    return origFetch("/_snapshot/" + name).catch(function () { return ok({}); });
  }

  function shuffle(a) { a = a.slice(); for (var i = a.length - 1; i > 0; i--) { var j = Math.floor(Math.random() * (i + 1)); var t = a[i]; a[i] = a[j]; a[j] = t; } return a; }
  function deck() { var d = [], suits = ["clubs", "spades", "hearts", "diamonds"]; for (var s = 0; s < 4; s++) for (var r = 1; r <= 13; r++) d.push({ suit: suits[s], rank: r }); return shuffle(d); }
  function handValue(hand) { var total = 0, aces = 0; hand.forEach(function (c) { if (c.rank === 1) { aces++; total += 11; } else if (c.rank >= 10) total += 10; else total += c.rank; }); while (total > 21 && aces > 0) { total -= 10; aces--; } return total; }
  function isBJ(hand) { return hand.length === 2 && handValue(hand) === 21; }
  function validBet(b) { return Number.isInteger(b) && b >= 1 && b <= 100; }

  // ---- mines ----
  var TOTAL_TILES = 25;
  function minesMult(mineCount, safe) { if (safe === 0) return 1; var st = TOTAL_TILES - mineCount, m = 1; for (var k = 0; k < safe; k++) m *= (TOTAL_TILES - k) / (st - k); return +Math.max(1, m * (1 - HOUSE_EDGE)).toFixed(4); }
  function mines(path, body) {
    var s = sessions(), g = s.mines, w = wallet();
    if (path === "/state") {
      if (!g || g.status !== "active") return ok({ active: false });
      return ok({ active: true, betTokens: g.betTokens, mineCount: g.mineCount, revealedSafe: g.revealedSafe, currentMultiplier: g.currentMultiplier, nextMultiplier: minesMult(g.mineCount, g.revealedSafe.length + 1) });
    }
    if (path === "/start") {
      var bet = body.betTokens, mc = body.mineCount;
      if (!validBet(bet)) return err(400, "Bet must be 1–100 tokens");
      if (!Number.isInteger(mc) || mc < 1 || mc > 24) return err(400, "Mines must be 1–24");
      if (g && g.status === "active") return err(400, "You already have an active game");
      if (w.tokens < bet) return err(400, "Not enough tokens");
      w.tokens -= bet; saveWallet(w);
      var pos = {}; while (Object.keys(pos).length < mc) pos[Math.floor(Math.random() * TOTAL_TILES)] = true;
      s.mines = { betTokens: bet, mineCount: mc, mines: Object.keys(pos).map(Number), revealedSafe: [], status: "active", currentMultiplier: 1 };
      saveSessions(s);
      return ok({ success: true, totalTiles: TOTAL_TILES, mineCount: mc, betTokens: bet, nextMultiplier: minesMult(mc, 1) });
    }
    if (path === "/reveal") {
      var ti = body.tileIndex;
      if (!g || g.status !== "active") return err(400, "No active game");
      if (!Number.isInteger(ti) || ti < 0 || ti >= TOTAL_TILES) return err(400, "Invalid tile");
      if (g.revealedSafe.indexOf(ti) >= 0) return err(400, "Already revealed");
      if (g.mines.indexOf(ti) >= 0) { var lost = g.betTokens, all = g.mines.slice(); delete s.mines; saveSessions(s); return ok({ result: "mine", tileIndex: ti, allMines: all, tokensLost: lost }); }
      g.revealedSafe.push(ti);
      var cur = minesMult(g.mineCount, g.revealedSafe.length); g.currentMultiplier = cur;
      if (g.revealedSafe.length >= TOTAL_TILES - g.mineCount) {
        var won = Math.round(g.betTokens * cur); w.tokens += won; saveWallet(w);
        var allM = g.mines.slice(); delete s.mines; saveSessions(s);
        return ok({ result: "safe", tileIndex: ti, safeCount: g.revealedSafe.length, currentMultiplier: cur, nextMultiplier: null, isComplete: true, winnings: 0, tokensWon: won, allMines: allM });
      }
      saveSessions(s);
      return ok({ result: "safe", tileIndex: ti, safeCount: g.revealedSafe.length, currentMultiplier: cur, nextMultiplier: minesMult(g.mineCount, g.revealedSafe.length + 1), isComplete: false });
    }
    if (path === "/cashout") {
      if (!g || g.status !== "active") return err(400, "No active game");
      if (g.revealedSafe.length === 0) return err(400, "Reveal at least one tile first");
      var m2 = g.currentMultiplier, won2 = Math.round(g.betTokens * m2), allM2 = g.mines.slice();
      w.tokens += won2; saveWallet(w); delete s.mines; saveSessions(s);
      return ok({ success: true, multiplier: m2, winnings: 0, tokensWon: won2, allMines: allM2 });
    }
    return err(404, "Not found");
  }

  // ---- plinko / coinflip ----
  var PLINKO = [5.6, 2.1, 1.1, 1.0, 0.5, 1.0, 1.1, 2.1, 5.6];
  function plinko(body) {
    var bet = body.betTokens; if (!validBet(bet)) return err(400, "Bet must be 1–100 tokens");
    var w = wallet(); if (w.tokens < bet) return err(400, "Not enough tokens");
    var path = [], bucket = 0; for (var i = 0; i < 8; i++) { var right = Math.random() < 0.5; path.push(right ? "R" : "L"); if (right) bucket++; }
    var mult = PLINKO[bucket], won = Math.round(bet * mult * (1 - HOUSE_EDGE));
    w.tokens = w.tokens - bet + won; saveWallet(w);
    return ok({ path: path, bucket: bucket, multiplier: mult, winnings: 0, tokensWon: won, newTokenBalance: w.tokens });
  }
  function coinflip(body) {
    var bet = body.betTokens, choice = body.choice;
    if (!validBet(bet)) return err(400, "Bet must be 1–100 tokens");
    if (choice !== "heads" && choice !== "tails") return err(400, "Choice must be 'heads' or 'tails'");
    var w = wallet(); if (w.tokens < bet) return err(400, "Not enough tokens");
    w.tokens -= bet;
    var result = Math.random() < 0.5 ? "heads" : "tails";
    if (result === choice) { var won = Math.round(bet * +(2 * (1 - HOUSE_EDGE)).toFixed(4)); w.tokens += won; saveWallet(w); return ok({ result: result, won: true, winnings: 0, tokensWon: won, tokensRemaining: w.tokens }); }
    saveWallet(w);
    return ok({ result: result, won: false, tokensLost: bet, tokensRemaining: w.tokens });
  }

  // ---- hilo ----
  var WIN_MULT = +(2 * (1 - HOUSE_EDGE)).toFixed(4);
  function hilo(path, body) {
    var s = sessions(), g = s.hilo, w = wallet();
    var draw = function () { return Math.floor(Math.random() * 100) + 1; };
    if (path === "/state") { if (!g || g.status !== "active") return ok({ active: false }); return ok({ active: true, betTokens: g.betTokens, currentNumber: g.currentNumber, streak: g.streak, multiplier: g.multiplier }); }
    if (path === "/start") {
      if (!validBet(body.betTokens)) return err(400, "Bet must be 1–100 tokens");
      if (g && g.status === "active") return err(400, "You already have an active game");
      if (w.tokens < body.betTokens) return err(400, "Not enough tokens");
      w.tokens -= body.betTokens; saveWallet(w);
      var n = draw(); s.hilo = { betTokens: body.betTokens, currentNumber: n, streak: 0, multiplier: 1, status: "active" }; saveSessions(s);
      return ok({ success: true, number: n, betTokens: body.betTokens, multiplier: 1 });
    }
    if (path === "/guess") {
      var dir = body.direction;
      if (dir !== "higher" && dir !== "lower") return err(400, "Direction must be 'higher' or 'lower'");
      if (!g || g.status !== "active") return err(400, "No active game");
      var next = draw(), cur = g.currentNumber;
      var correct = (dir === "higher" && next > cur) || (dir === "lower" && next < cur);
      if (!correct) { delete s.hilo; saveSessions(s); return ok({ result: "bust", nextNumber: next, prevNumber: cur, tokensLost: g.betTokens }); }
      g.streak++; g.multiplier = +Math.pow(WIN_MULT, g.streak).toFixed(4); g.currentNumber = next; saveSessions(s);
      return ok({ result: "correct", nextNumber: next, streak: g.streak, multiplier: g.multiplier });
    }
    if (path === "/cashout") {
      if (!g || g.status !== "active" || g.streak === 0) return err(400, "Make at least one correct guess first");
      var won = Math.round(g.betTokens * g.multiplier); w.tokens += won; saveWallet(w);
      var st = g.streak, mu = g.multiplier; delete s.hilo; saveSessions(s);
      return ok({ success: true, winnings: 0, tokensWon: won, streak: st, multiplier: mu });
    }
    return err(404, "Not found");
  }

  // ---- blackjack ----
  function bjSettle(g) {
    while (handValue(g.dealerHand) < 17) g.dealerHand.push(g.deck.pop());
    var pv = handValue(g.playerHand), dv = handValue(g.dealerHand), result;
    if (dv > 21 || pv > dv) result = "player_win"; else if (dv > pv) result = "dealer_win"; else result = "push";
    g.phase = "done"; g.result = result;
    var w = wallet();
    if (result === "player_win") w.tokens += g.totalBetTokens * 2;
    else if (result === "push") w.tokens += g.totalBetTokens;
    saveWallet(w);
    return { pv: pv, dv: dv, result: result };
  }
  function blackjack(path, body) {
    var s = sessions(), g = s.bj, w = wallet();
    if (path === "/state") { if (!g || g.phase !== "player_turn") return ok({ active: false }); return ok({ active: true }); }
    if (path === "/deal") {
      var bet = body.betTokens;
      if (!validBet(bet)) return err(400, "Bet must be 1–100 tokens");
      if (g && g.phase === "player_turn") return err(400, "You already have an active game");
      if (w.tokens < bet) return err(400, "Not enough tokens");
      w.tokens -= bet; saveWallet(w);
      var d = deck(), p = [d.pop(), d.pop()], dl = [d.pop(), d.pop()];
      g = s.bj = { betTokens: bet, totalBetTokens: bet, deck: d, playerHand: p, dealerHand: dl, phase: "player_turn", doubled: false };
      if (isBJ(p)) {
        g.phase = "done"; g.result = isBJ(dl) ? "push" : "player_blackjack";
        if (g.result === "player_blackjack") w.tokens += Math.round(bet * 2.5); else w.tokens += bet;
        saveWallet(w); saveSessions(s);
        return ok({ playerHand: p, dealerHand: dl, playerValue: handValue(p), dealerValue: handValue(dl), phase: "done", result: g.result });
      }
      saveSessions(s);
      return ok({ playerHand: p, dealerHand: [dl[0]], playerValue: handValue(p), phase: "player_turn", canDouble: w.tokens >= bet });
    }
    if (!g || g.phase !== "player_turn") return err(400, "No active game");
    if (path === "/hit") {
      var c = g.deck.pop(); g.playerHand.push(c); var pv = handValue(g.playerHand);
      if (pv > 21) { g.phase = "done"; g.result = "dealer_win"; saveSessions(s); return ok({ card: c, playerHand: g.playerHand, dealerHand: g.dealerHand, playerValue: pv, dealerValue: handValue(g.dealerHand), phase: "done", result: "dealer_win" }); }
      saveSessions(s);
      return ok({ card: c, playerHand: g.playerHand, dealerHand: [g.dealerHand[0]], playerValue: pv, phase: "player_turn" });
    }
    if (path === "/stand") { var r = bjSettle(g); saveSessions(s); return ok({ playerHand: g.playerHand, dealerHand: g.dealerHand, playerValue: r.pv, dealerValue: r.dv, phase: "done", result: r.result }); }
    if (path === "/double") {
      if (w.tokens < g.betTokens) return err(400, "Not enough tokens to double");
      w.tokens -= g.betTokens; saveWallet(w);
      g.totalBetTokens = g.betTokens * 2; g.doubled = true;
      var c2 = g.deck.pop(); g.playerHand.push(c2); var pv2 = handValue(g.playerHand);
      if (pv2 > 21) { g.phase = "done"; g.result = "dealer_win"; saveSessions(s); return ok({ card: c2, playerHand: g.playerHand, dealerHand: g.dealerHand, playerValue: pv2, dealerValue: handValue(g.dealerHand), phase: "done", result: "dealer_win", doubled: true }); }
      var r2 = bjSettle(g); saveSessions(s);
      return ok({ card: c2, playerHand: g.playerHand, dealerHand: g.dealerHand, playerValue: r2.pv, dealerValue: r2.dv, phase: "done", result: r2.result, doubled: true });
    }
    return err(404, "Not found");
  }

  // ---- video poker ----
  function rv(r) { return r === 1 ? 14 : r; }
  function evaluate(hand) {
    var vals = hand.map(function (c) { return rv(c.rank); }).sort(function (a, b) { return a - b; });
    var counts = {}; vals.forEach(function (v) { counts[v] = (counts[v] || 0) + 1; });
    var cs = Object.keys(counts).map(function (k) { return counts[k]; }).sort(function (a, b) { return b - a; });
    var flush = new Set(hand.map(function (c) { return c.suit; })).size === 1;
    var low = vals.join(",") === "2,3,4,5,14";
    var straight = low || (vals[4] - vals[0] === 4 && new Set(vals).size === 5);
    if (flush && straight) return (!low && vals[4] === 14 && vals[0] === 10) ? { name: "Royal Flush", mult: 15 } : { name: "Straight Flush", mult: 8 };
    if (cs[0] === 4) return { name: "Four of a Kind", mult: 4 };
    if (cs[0] === 3 && cs[1] === 2) return { name: "Full House", mult: 3 };
    if (flush) return { name: "Flush", mult: 2 };
    if (straight) return { name: "Straight", mult: 2 };
    if (cs[0] === 3) return { name: "Three of a Kind", mult: 1 };
    return { name: "No Win", mult: 0 };
  }
  function poker(path, body) {
    var s = sessions(), g = s.poker, w = wallet();
    if (path === "/state") { if (!g || g.phase !== "draw") return ok({ active: false }); return ok({ active: true, betTokens: g.betTokens, hand: g.hand, held: g.held }); }
    if (path === "/deal") {
      if (!validBet(body.betTokens)) return err(400, "Bet must be 1–100 tokens");
      if (w.tokens < body.betTokens) return err(400, "Not enough tokens");
      w.tokens -= body.betTokens; saveWallet(w);
      var d = deck(), hand = [d.pop(), d.pop(), d.pop(), d.pop(), d.pop()];
      s.poker = { betTokens: body.betTokens, hand: hand, deck: d, phase: "draw", held: [false, false, false, false, false] }; saveSessions(s);
      return ok({ hand: hand, phase: "draw" });
    }
    if (path === "/draw") {
      var held = body.held;
      if (!Array.isArray(held) || held.length !== 5) return err(400, "Must provide 5 held booleans");
      if (!g || g.phase !== "draw") return err(400, "No active game");
      g.held = held; for (var i = 0; i < 5; i++) if (!held[i]) g.hand[i] = g.deck.pop();
      var e = evaluate(g.hand), won = 0, bal;
      if (e.mult > 0) { won = Math.round(g.betTokens * e.mult); w.tokens += won; saveWallet(w); bal = w.tokens; }
      var out = { hand: g.hand, held: held, result: e.name, mult: e.mult, winnings: 0, tokensWon: won, phase: "done" };
      if (bal !== undefined) out.tokenBalance = bal;
      delete s.poker; saveSessions(s);
      return ok(out);
    }
    return err(404, "Not found");
  }

  // ---- router ----
  async function handle(method, path, body) {
    await Promise.all([airplane.ready, retro.ready]);
    if (path === "/api/auth/user") return ok({ user: null });
    if (path === "/api/game/state") return ok(airplane.state());
    if (path === "/api/game/spectate") { var st = airplane.state(); return ok({ phase: st.phase, multiplier: st.multiplier, crashedAt: st.crashedAt, history: st.history, serverSeedHash: st.serverSeedHash, roundId: st.roundId }); }
    if (path === "/api/game/place-bet") return airplane.placeBet(body.adTokens);
    if (path === "/api/game/cashout") return airplane.cashout();
    if (path === "/api/game/retro/state") return ok(retro.state());
    if (path === "/api/game/retro/place-bet") return retro.placeBet(body.adTokens);
    if (path === "/api/game/retro/cashout") return retro.cashout();
    if (path === "/api/game/daily-bonus") {
      var w = wallet(), now = new Date(), today = new Date(now.getFullYear(), now.getMonth(), now.getDate()).getTime();
      if (w.lastDailyBonus) {
        var l = new Date(w.lastDailyBonus), ld = new Date(l.getFullYear(), l.getMonth(), l.getDate()).getTime();
        if (ld === today) return ok({ success: true, tokensEarned: 0, adTokens: w.tokens, streak: w.dailyStreak, alreadyClaimed: true, message: "You already claimed your bonus today. Come back tomorrow!" });
        w.dailyStreak = (today - ld === 86400000) ? w.dailyStreak + 1 : 1;
      } else w.dailyStreak = 1;
      var earned = Math.min(w.dailyStreak, 5); w.tokens += earned; w.lastDailyBonus = now.toISOString(); saveWallet(w);
      return ok({ success: true, tokensEarned: earned, adTokens: w.tokens, streak: w.dailyStreak, alreadyClaimed: false, message: w.dailyStreak > 1 ? "🔥 Day " + w.dailyStreak + " streak! You earned " + earned + " bonus token" + (earned > 1 ? "s" : "") + "!" : "Welcome! Here are " + earned + " free token" + (earned > 1 ? "s" : "") + " to get started!" });
    }
    if (path === "/api/game/pepe-easter-egg") {
      var w2 = wallet();
      if (w2.easterEgg) return ok({ success: true, alreadyClaimed: true, tokensAwarded: 0, adTokens: w2.tokens, message: "Pepe already shared this Easter egg with you." });
      w2.easterEgg = true; w2.tokens += 500000; saveWallet(w2);
      return ok({ success: true, alreadyClaimed: false, tokensAwarded: 500000, adTokens: w2.tokens, message: "Pepe says: HODL! 500,000 tokens are yours." });
    }
    if (path.indexOf("/api/mines/") === 0) return mines(path.slice(10), body);
    if (path === "/api/plinko/drop") return plinko(body);
    if (path === "/api/coinflip/flip") return coinflip(body);
    if (path.indexOf("/api/hilo/") === 0) return hilo(path.slice(9), body);
    if (path.indexOf("/api/blackjack/") === 0) return blackjack(path.slice(14), body);
    if (path.indexOf("/api/videopoker/") === 0) return poker(path.slice(15), body);
    if (path === "/api/newsletter/signup") {
      if (!body.email || !/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(String(body.email).trim())) return err(400, "Enter a valid email address and preferences.");
      return ok({ message: "Thanks — your signup preferences have been saved." });
    }
    if (path === "/api/visits/ping") return ok({ ok: true });
    if (path === "/api/game/set-referral") return ok({ success: true });
    if (path.indexOf("/api/game/buy-tokens/") === 0 || path.indexOf("/api/ads/create-order") === 0 || path.indexOf("/api/ads/capture-order") === 0) return err(403, "Buying tokens is turned off. All games are free to play.");
    var snaps = {
      "/api/ads/config": "_api_ads_config.json", "/api/ads/active": "_api_ads_active.json",
      "/api/prize-pool": "_api_prize-pool.json", "/api/classifieds/list": "_api_classifieds_list.json",
      "/api/game/leaderboard": "_api_game_leaderboard.json", "/api/interest/count": "_api_interest_count.json",
      "/api/rss/news": "_api_rss_news.json", "/api/rss/blog": "_api_rss_blog.json", "/api/rss/medium": "_api_rss_medium.json",
      "/api/rss/youtube": "_api_rss_youtube.json", "/api/rss/podcasts": "_api_rss_podcasts.json"
    };
    if (snaps[path] && method === "GET") return snapshotAbs(snaps[path]);
    if (path.indexOf("/api/rss/podcasts/") === 0) return snapshotAbs("_api_rss_podcasts.json");
    return err(404, "Not found");
  }

  window.fetch = function (input, init) {
    var url = typeof input === "string" ? input : (input && input.url) || "";
    var u;
    try { u = new URL(url, location.href); } catch (e) { return origFetch(input, init); }
    if (u.origin !== location.origin || u.pathname.indexOf("/api/") !== 0) return origFetch(input, init);
    var method = ((init && init.method) || (typeof input !== "string" && input && input.method) || "GET").toUpperCase();
    var bodyP = Promise.resolve({});
    if (init && typeof init.body === "string") { try { bodyP = Promise.resolve(JSON.parse(init.body)); } catch (e) {} }
    return bodyP.then(function (body) { return handle(method, u.pathname.replace(/\/+$/, ""), body || {}); });
  };
})();
