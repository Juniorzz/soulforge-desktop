// ==UserScript==
// @name         Soulforge — Gear Optimizer
// @namespace    soulforge-otimizador
// @version      3.103.12
// @description  Optimizes your team in Soulforge Idle: gear, skill points, transfer, refine, ascension, elevation, reforge and bag cleanup, based on a combat simulation. Can run on its own. Guide: LEIA-ME.md
// @match        https://jogar.soulforgeidle.com/*
// @grant        none
// @run-at       document-idle
// ==/UserScript==

/*
 * How it works
 * ------------
 * 1. Reads the live save from the game's store (through the React tree).
 * 2. Loads an ISOLATED copy of the game code in a hidden iframe (no worker, no
 *    connection) and uses the game's own hero stats function (traits, sets, pet, codex, passives,
 *    party synergies) + the game's skill table.
 * 3. Simulates each hero's combat cycle, using the rules from the game code:
 *    - basic attack every max(0.2 s, 1/aspd); casting a skill takes 0.4 s;
 *    - skills in loadout order, limited by cooldown (with reduction) and by SP
 *      (regen + SP per basic attack for physical classes);
 *    - skill damage = ATK/MATK × level power × hits × targets × skillMul × dmgMul
 *      × average crit × elemental bonus (× summon bonus for the wolf/bear/puppet);
 *    - area (aoe) only counts with 2+ enemies: with the "Boss" focus it is left out.
 *    - each hit is computed against the stage's real monsters (level, HP, DEF and the map's
 *      element): advantage ×1.3 / disadvantage ×0.75, and damage above the monster's HP doesn't count;
 *    - summons deliver ~50% of their orders' damage (calibrated against the Combat Report).
 *    Survival = time until falling under a reference damage:
 *      effective HP = HP×(1+DEF/100)/(1−evasion) against the damage minus own healing
 *      (regen, lifesteal, self-heal).
 * 4. Local search over all items (bag + active heroes, including swaps between them)
 *    maximizing: TOTAL team damage/s + tank survival (full weight) + DPS survival
 *    (10% weight) + heal/s of whoever is set as Healer.
 * 5. Auto mode: when the game opens and every minute, if the bag/gear changed,
 *    it optimizes and applies on its own (turn it off in the panel).
 */
(function sfoMain() {
  'use strict';

  // ---------------------------------------------------------------- config
  const VERSION = '3.103.12'; // same as @version at the top (the game check uses it)
  // Game render off: the game's drawing loop runs on requestAnimationFrame; while off, frames are held (none drawn) and CSS animations pause,
  // exactly like a hidden window, and the game keeps playing in its worker. Turning it back on runs them at once.
  const RENDER_KEY = 'sfOtim.renderOff';
  const RAF0 = window.requestAnimationFrame.bind(window), CAF0 = window.cancelAnimationFrame.bind(window);
  let renderOff = localStorage.getItem(RENDER_KEY) === '1';
  const heldFrames = new Map(); let heldId = 0;
  const T_LOAD = Date.now();
  // a hidden account (another tab in front) is told it's visible so it works at full speed; nobody sees it, so it draws nothing
  let winHidden = !!window.__sfdHiddenNow;
  const noDraw = () => renderOff || winHidden;
  window.requestAnimationFrame = function (cb) { if (!noDraw() || Date.now() - T_LOAD < 12000) return RAF0(cb); const id = 2e9 + (++heldId); heldFrames.set(id, cb); return id; };
  // while paused, one frame every 5 s: the picture stays current (new map, town…) at almost no cost
  // endless animations (pulsing chest pill, chat glows…) keep the whole window redrawing every frame: frozen while paused.
  // Ones that end on their own (toasts, popups, notices) keep running, since things wait for them to finish.
  const frozenAnims = new Set();
  // chat emotes are animated WebP images (no CSS animation to pause): each one shows a still of its current frame
  // instead, and gets its animated picture back when the view is on again. One still per emote, made once
  const emoteStills = new Map();
  const freezeEmotes = () => {
    for (const im of document.querySelectorAll('img.emote:not([data-sfo-anim])')) {
      const src = im.getAttribute('src') || '';
      if (!/\.webp(\?|$)/.test(src) || !im.complete || !im.naturalWidth) continue; // not loaded yet: the next round
      let still = emoteStills.get(src);
      if (!still) {
        try {
          const c = document.createElement('canvas'); c.width = im.naturalWidth; c.height = im.naturalHeight;
          c.getContext('2d').drawImage(im, 0, 0); still = c.toDataURL('image/png');
        } catch (_) { continue; }
        if (emoteStills.size < 300) emoteStills.set(src, still);
      }
      im.dataset.sfoAnim = src; im.src = still;
    }
  };
  const thawEmotes = () => { for (const im of document.querySelectorAll('img.emote[data-sfo-anim]')) { im.src = im.dataset.sfoAnim; delete im.dataset.sfoAnim; } };
  const freezeEndless = () => { try { for (const a of document.getAnimations()) if (a.playState === 'running' && a.effect && a.effect.getTiming().iterations === Infinity) { a.pause(); frozenAnims.add(a); } } catch (_) { /* old engine */ } try { freezeEmotes(); } catch (_) { /* carry on */ } };
  const thawEndless = () => { for (const a of frozenAnims) { try { a.play(); } catch (_) { /* gone */ } } frozenAnims.clear(); try { thawEmotes(); } catch (_) { /* carry on */ } };
  setInterval(() => { if (!noDraw()) return; freezeEndless(); if (!heldFrames.size) return; const cbs = [...heldFrames.values()]; heldFrames.clear(); for (const cb of cbs) RAF0(cb); }, 5000);
  window.cancelAnimationFrame = function (id) { if (heldFrames.delete(id)) return; CAF0(id); };
  function setRender(on) {
    renderOff = !on; localStorage.setItem(RENDER_KEY, renderOff ? '1' : '0');
    if (!noDraw()) { const cbs = [...heldFrames.values()]; heldFrames.clear(); for (const cb of cbs) RAF0(cb); thawEndless(); } else freezeEndless();
    document.documentElement.classList.toggle('sfo-norender', renderOff);
  }
  window.__sfdHide = (h) => { winHidden = !!h; setRender(!renderOff); };
  const CFG = {
    // Objective = log(TOTAL team damage/s) + Σ weight × log(hero survival) + log(healers' heal/s).
    // Damage is summed in absolute value: whoever hits harder weighs more, and the tank's damage counts
    // for what it actually deals. 10% more tank survival is worth the same as 10% more team damage.
    survWeight: { dps: 0.10, tank: 1, heal: 0.10 },
    // a DPS twice as tough as with today's gear is safe: more toughness is worth nothing. Without the cap, a weapon with
    // a little lifesteal read as "never dies" (200x) and an Arcane weapon worth +12% XP/h in the real hunt lost (Dec 17)
    survCap: { dps: 2 },
    // your rule (Dec 17): with a healer in the party a DPS plays for damage. As tough as with today's gear is enough,
    // and below that toughness weighs half as much (10% less toughness costs what 0.5% less damage does)
    survCapHealed: { dps: 1 },
    survWeightHealed: { dps: 0.05 },
    // a DPS's raw toughness (HP × DEF × evasion, no lifesteal or regen) on its own: 10% less of it costs what 1.5% less
    // team damage does. -20% HP and -16% DEF (-33%) needs over +6% team damage, about +12% ATK for a DPS doing half of
    // it; the Arcane Shurikens (+36% damage, -6% HP, no lifesteal) still win easily
    toughW: 0.15,
    healWeight: 1,
    progScoreShare: 0.82,   // progress bar: share of a party plan spent scoring lineups (measured: 93 of 114 s; the rest: real combat checks)
    progHuntShare: 0.7,     // …and of each real check spent on the hunt (measured ~1.5 of 2.1 s; the rest: the boss)
    dropWeight: 0.35,       // log weight of the party's drop bonus while hunting (XP counts in full; see teamScore)
    aoeTargets: { caca: 2, chefe: 0 }, // enemies hit by an area skill (report: ~2 while hunting)
    survHorizonS: 10,       // reference damage: the current gear survives 10 s without healing
    castTimeS: 0.4,         // casting a skill locks the hero for 0.4 s (animUntil = tick+4)
    summonHitS: 1.5,        // the summon (wolf, bear, puppet) hits once every ~1.5 s and runs
                            // one order at a time; calibrated against the combat report (Pack/Stampede)
    summonEff: 0.5,         // share of the orders' damage that reaches the monsters (60% in the order + 40%
                            // in a bank that is lost when the summon disappears; report: ~0.5)
    moveBetweenHeroes: true,
    maxPasses: 6,
    minGain: 1e-4,          // minimum gain (log) to accept a swap
    autoEverySec: 1800,     // automatic gear swap: every 30 min
    autoMinGain: 0.003,     // auto mode only applies if the total improves ≥ ~0.3%
    resetMinGain: 0.01,     // only suggests a point reset (costs gold) if it improves ≥ ~1%
    forgeReserve: 3000,     // forge: gold that is never spent
    buyOre: true,           // forge buys Tempering Ore at the Blacksmith when short for a worthwhile refine
    orePrice: 60,           // ore price at the Blacksmith (buyOre command)
    dustOreKeep: 2000,      // Dust kept on top of the forge reserves before spare Dust is turned into ore (40 → 1)
    scoreWorkers: true,     // party planner: lineup scores in the combat simulators too (in parallel; identical scores)
    simWorkers: 4,
    labWorkers: 4,          // the trait reroll tool's own simulators (an eighth of the PC's threads at most; closed after 10 idle min)          // boss simulator: fights in parallel (each uses 1 core; the game and OBS stay free)
    simFastRuns: 8,         // fights per option in the screening round
    bmEverySec: 600,        // Black Market: looks for upgrades every 10 min
    fragBuyShare: 0.5,      // Black Market: a played hero's missing class fragment is bought for up to half the spare gold…
    bmSoulsEach: 1000,      // the most Souls one market upgrade may cost (the panel's slider, 10–3,000), so one buy can't take the whole day
    wbSeeds: 2,             // World Boss: fights per lineup and way to fight in the game's own engine (60 s each; the fight came out the same on every seed)
    wbLineups: 5,           // …for the current party and this many other role mixes
    fragSoulsMax: 0,        // …or up to this many Souls (the panel's slider, 0–1,000; 0 = never Souls), whichever is cheaper
    bmBuyShare: 0.1,        // Black Market: buys a gold upgrade on its own when it costs at most 10% of your gold
    bmMinGain: 0.02,        // Black Market: only reports items that improve the team by 2%+
    bmBuyMinGain: 0.10,     // …and buys on its own any piece with 5%+ more power, all buys of a round together costing at
                            // most bmBuyShare of your gold (with their forge); weapons are bought first, the rest with what's left
    bmSoulsDay: 30,         // Souls the market may spend a day on upgrades: the default of the slider on top of the panel (0–3,000)
    statCache: true,        // gear search: each hero's stats for a set of items worked out once per search (identical results)
    farmSeconds: 600,       // Farm/h: simulated hunting seconds per test
    farmFastSeeds: 2,       // Farm/h: hunts per option in the screening round
    screenOver: 1500,       // party planner: above this many lineups, stored heroes are screened in single swaps first
    screenMargin: 0.15,     // and kept when one swap comes within this (log score, ~16%) of the best swap of its role mix
    commonSkipEpic: 5,      // your rule: with this many Epic+ heroes (3+ subclasses), stored Commons and Rares are fodder, not lineup candidates
    fodderMaxRarity: 1,     // that rule's top rarity (0 Common, 1 Rare)
    lineupReuseH: 2,        // party planner: a lineup's fast-pass score is reused this long while nothing it reads changed
    farmSeeds: 4,           // Farm/h: hunts per option in the final check
    farmMinGain: 0.03,      // Farm/h: only suggests changes that yield 3%+ more XP/h
    bossNearShare: 0.6,     // the party doesn't leave a map once the stage boss is this close (share of its kills) or out
    bossWaitSec: 420,       // …waiting at most this long for it
    townNowGain: 0.03,      // …unless the waiting forge work is worth this much (then it goes at once)
    townGapSec: 3600,       // automatic forge work that needs town (★, refine, reforge) waits for a trip at most this often
    tuneMinGain: 0.02,      // combat setup (skills equipped, party order, fine tactics): applied at 2%+ more XP/h
    tuneEverySec: 6 * 3600, // combat setup is re-checked this often, or at once when the party, levels or map change
    simRuns: 20,            // fights per option in the final check
    cleanKeepRarity: 1,     // (no longer used: the cleanup judges every rarity by what it can still do for the team)
    cleanKeepClasses: [],   // classes whose items are never dismantled, e.g. ['warlock'] if you plan to use Joran
    cleanMaxPerRun: 60,     // automatic cleanup: at most this many dismantled per round (selling is one batch)
    cleanSellTrip: 20,      // this many items to sell justify a trip to the Camp/town; fewer wait for the next visit
    cleanPauseMs: [250, 700], // pause between dismantles (shorter than for the other commands)
    forgeMaxRefine: 10,     // normal refine (no Dust) up to +10; from +7 a failure drops 1 level and it tries again
    forgeSafeFrom: 11,      // from here up it would use the protected refine (spends Dust); above the cap below = never uses Dust
    forgeMaxRefineSafe: 10, // protected refine cap
    forgeDustReserve: 0,    // Dust the forge never spends (the reforge uses whatever is left)
    forgeMaxStars: 10,      // ★ cap for every piece (the game's): the planner spends where the party gains most per gold, weapons first
    forgeMaxStarsWeapon: 10, // the game's cap. Up to ★3 it never fails; from there the protected ascension is used
    ascendSafeFrom: 3,      // (on a failure it keeps the copy and the stones; only the gold and Tempering Dust are spent)
    weaponFirst: 1.5,       // (no longer used: weapon upgrades now always go first, the other pieces get what's left)
    forgeEverySec: 1800,    // automatic forge: checks every 30 min
    elevateSlots: ['weapon'], // map materials only go to elevating these slots, one item at a time (the best gain per material); [] = any item
    matSlack: 0.25,         // gear target: hunts where the missing elevation materials drop if it costs at most 25% of the XP × chests score
    cleanSellDust: 20000,   // bag cleanup: with this much Tempering Dust or more, unused gear is SOLD for gold (gold is what upgrades
                            // run short of); below it, it's scrapped for Dust. Epic+ spares are still transmuted (Ascension Stones)
    forgeAutoMinGain: 0.003, // and only spends if the team improves ≥ ~0.3%
    cmdDelayMs: 150,
    guardMaxFails: 12,      // safety stop: this many game actions failing in a row pauses all automatic work
    guardMaxPerMin: 500,    // safety stop: more game actions than this in one minute = a runaway loop
    expWorthLv: 20, // expeditions on Auto: a bench hero at this level or higher is worth leveling (someone leveled it)
    expHours: 8, // expeditions: each run's length (4/8/12/24 h in the game; rewards grow with the hours, so 8 h keeps
                 // heroes free for fusions often enough and lets the day's tickets cover most runs)
    transferMinGain: 0.002, // transfer: only done if the team improves ≥ ~0.2%
    reforgeDustReserve: 50, // reforge: Tempering Dust that is never spent
    reforgeMaxPerRun: 8,    // at most 8 reforges per round
    reforgeMinExp: 0.0005,  // only reforges if the expected gain per attempt is ≥ ~0.05%…
    reforgeGoldPerPct: 45000, // …and at least 1% per 45,000 gold of cost (Dust counted as gold): the rate elevations pay
    dustComfort: 5000,      // below 5,000 Dust, each Dust counts as dearer (scarce)
    reforgeSamples: 40,     // simulated rolls per item to estimate the expected gain
    clickPauseMs: [700, 2000], // pause before each command, at a human clicking pace
    // Advisor (always looking for a stronger party; only works when something changed)
    advCheckSec: 60,        // how often it compares the save's signature (a cheap string, no simulation)
    advFullEverySec: 30 * 60, // a full check at least this often even with no change
    advMinGapSec: 10 * 60,  // and never two full checks closer than this
    petGoldShare: 0.05,     // pets: a pet fusion costs at most 5% of the spare gold (2k Common, 10k Rare, 50k Epic, 250k Legendary)
    petLadderPerCycle: 6,   // pets: spare-pet fusions per Advisor pass
    fragSlack: 0.5,
    // the 200 daily class-fragment rolls (your call, Dec 12, late): farmed on a stage 5 (xx-5: 0.4% a boss roll, x2 past
    // 35 stages beaten, and only boss rolls count toward the 500 pity) until they're used up; a leveler steps out for
    // them and comes back after, the Depths wait for them. Off: the party stays on the best XP/chests/h spot.
    // Off (your call, Dec 14): fragments only drop on stages above (stages beaten + 1) - 10, so only the newest, slowest
    // xx-5 qualifies (~4 bosses/h on Dragon Caldera 5, ~0.2%/h for a given subclass) for ~75% less XP and ~90% fewer chests
    fragHunt: false,
    potLow: 500,            // potions: below 500 health or mana potions, a restock trip…
    potFill: 3000,          // …tops both up to 3,000 (12 and 15 gold each), after the current fight/boss
    investBigGain: 0.50,    // your rule: the bigger gain levels first: a stored hero whose lineup wins by 50%+ XP/h at their level takes the leveling slot from a tank/healer catch-up
    investMinGain: 0.10,    // a lineup that needs a low-level hero leveled first must beat today's by 10%+ XP/h at their target level
    supportBehind: 10,      // your rule: your best tank and healer, when not in the party, level up to this many levels below the party's lowest DPS…
    supportHyst: 5,         // …and come back only once they fall this many more levels behind (so they don't swap in at every DPS level)
    supportGap: 5,          // your best tank and best healer stay within 5 levels of the party: when one falls further behind it joins
                            // the party to catch up (one hero at a time), ready for dungeons, trials and the Depths
    wipeMemoryH: 12,        // a spot where this party really wiped is avoided for 12 h, or until its weakest hero is 3+ levels higher
    wipeMemoryLv: 3,
    depthsSeeds: 3,         // the Depths: runs simulated per lineup (the worse half decides)
    depthsLineups: 3,       // …and how many other role mixes from the planner are tried besides the current party
    depthsMaxGain: 400,     // floors simulated at most per run (a strong party can climb hundreds)
    depthsDayH: 5,          // your call (Dec 12): the Depths get the first 5-6 h of each game day: a new climb starts while
    depthsDayMaxH: 6,       // …under 5 h were used today, one still going at 6 h is ended (reload: no penalty, floors kept);
                            // a poor climb (under depthsMinFloors) closes the Depths for the day. The rest goes to leveling etc.
    depthsMinFloors: 5,     // a Depths trip only when it should clear at least this many new floors (after the sims-vs-real correction)
    questMaxMin: 45,        // daily quests: a detour (map, element or stage-5 Boss quest) only when it finishes within 45 min
    recentPartyH: 48,       // a hero who played in the party in the last 48 h is never used up (fusion fodder, XP donor)
    // codex: each monster page (1k/20k/100k kills of a mob, 5/50/500 of a field boss) is +0.4% ATK for good, about +0.3%
    // kill speed; over two days that's worth ~15% of an hour's XP. Pages due in the next few hours count at that value.
    codexPageXpH: 0.15,
    codexWindowH: 4,        // class fragments: up to 35% less XP/h to farm where they can drop, while a party hero needs one
    travelBossWin: 0.95,    // travel: pushes to an unbeaten boss only when it's comfortable: ≥ 95% simulated wins,
    pushMaxBossDeaths: 0.3, // …at most this many hero deaths per boss fight on average,
    pushMaxHuntDeathsH: 2,  // …a hunt to it with no wipes and at most this many hero deaths per hour (however slow it is)
    travelMinGain: 0.05,    // travel: only moves if the other spot scores ≥ 5% better (XP × hero chests, see chestWeight)
    travelUserHoldSec: 3 * 3600, // if you move the party yourself, auto-travel leaves it alone for 3 h
    dungeonWinMin: 0.85,    // daily dungeon: only enters a new difficulty at ≥ 85% simulated wins
    dungeonSeeds: 8,
    fuseMinGain: 0.02,      // fusion: expected team gain ≥ 2%
    fuseAutoMinChance: 0.2, // automatic fusion without Bond Runes only when the chance is ≥ 20%
    traitMinGain: 0.003,
    // your rule (Dec 16): traits can be rerolled cheaply, so a hero isn't swapped for a copy of itself (same subclass,
    // rarity, element and evolution: only the traits differ) unless that lineup is a lot better
    traitSwapMin: 0.25,
    traitTargetMin: 0.01, // the reroll tool's "worth rolling for": at least 1% better hunting than the trait you have
    traitKeepGain: 0.01,    // a bench hero whose trait would add 1%+ to a party hero is kept as a trait carrier
    traitKeepMax: 8,        // at most this many carriers (the best one per trait)
    futureLevels: 12, // look-ahead for rarer stored heroes: simulate this many levels above the party
    usesMaps: 3, // a hero has a use if a strong lineup on the current map or the next 3 needs them…
    usesComfyBoss: 0.8, // …stopping at the first map ahead the best lineup can't beat comfortably (no wipes, boss 8/10)
    usesMargin: 0.03, // strong = within 3% of that map's best lineup (team score)
    chestWeight: 0.5, // your rule (Dec 14): spots score XP/h^(1-w) × hero chests/h^w, 0.5 = 50/50 (chests = heroes = power)
    dropGold: 2000, // a Rare+ drop counts as this much gold when two farming spots tie on XP/h
    runeOnlyRarity: 3, // Legendary+ heroes are only ever used up in a fusion protected by Bond Runes (it waits until you have
                       // enough), and are never level-transfer donors (a transfer can't be protected)
    dpsTie: 0.05, // your rule: an upgrade goes where the party gains most; two choices within 5% of each other are a tie, and a tie goes to the DPS
    runeMinRarity: 4, // Bond Runes only protect fusions whose result is Immortal or better (a failed Epic->Legendary costs ~17 chests' worth, a Legendary->Immortal one ~112: each rune saves ~6x more there)
    bookMinRarity: 4, // Skill Books and Technique Tomes only on Immortal+ heroes: they stay on the hero, so only on keepers
    bmEveryH: 3,      // Mara: listings checked at most every 3 h (~6-15 s each time), sooner when the bag has under bmBagLow free slots
    bmBagLow: 30,
    swapMinGain: 0.005, // item swap between your accounts: a piece is asked for when it raises the team 0.5%+
    // class fragments (your rule, Dec 16): spare ones go by mail to your other account when it's missing them, the
    // rest (neither account will use them) are listed at Mara: start fragStartX x the game's value (200 Souls), 10% lower
    // a day unsold, never under the game's value; an identical fragment listed cheaper is undercut at once
    fragRef: 200, fragStartX: 5, fragStep: 0.9,
    swapMaxSpare: 80, // spare pieces offered at a time (the rarest first)
    swapEvalMax: 40, // other accounts' pieces judged per Advisor pass (each is a gear-optimizer run)
    swapHoldH: 6, // a spare piece waits this long for the other accounts to judge it before the cleanup may take it
    bmRepriceH: 24,   // Mara: what the optimizer listed and didn't sell in 24 h is listed again…
    bmRepriceX: 0.8,  // …20% cheaper…
    bmRepriceMax: 2,  // …twice at most; then it goes back to the bag (shop or Dust) and isn't listed again
    bmDearRarity: 2,  // Epic+ items…
    bmDearGold: 250000, // …or listings worth 250,000+ gold (100+ Souls): 5% lower each time instead…
    bmRepriceXDear: 0.95,
    bmRepriceMaxDear: 6, // …up to 6 times (about 26% lower in all)
    // your idea (Dec 15): Immortal, Arcane and Divine are rare. With no equal listed (and no earlier price), they start
    // at this many times the game's reference value, then drop bmRareStep a day unsold, never below the reference value.
    // Your prices on a Lv 66 weapon: Immortal 1,000, Arcane 3,000, Divine 7,500 Souls. An identical piece listed
    // cheaper (any market scan) is undercut at once
    bmRareStart: { 4: 20 / 3, 5: 6, 6: 5 },
    bmRareStep: 0.9,
    bmSwapX: 1.25,    // window full: a candidate worth 1.25x+ the cheapest listing of ours takes its slot
    soulGold: 2500,   // gold per Soul, the game's own ratio on Mara (Bond Rune 50,000 gold or 20 Souls, Trait Scroll, Tome…)
    bmJunkMinX: 1.5,  // Bag cleanup: junk is listed at Mara (gold) only when it would fetch 1.5x+ the shop price after her 10%; Souls always
    runeHoldAt: 3,    // …and once the account holds this many heroes (or pets) of a rarer tier, runes wait for that tier instead
    // your request (Dec 17): every ready ladder fusion in one pass (was 4); this only stops a runaway loop
    ladderPerCycle: 60, // spare-hero ladder fusions per Advisor pass (all that are ready)
    townIdleSec: 60, // a party idle in town or at the Camp this long after your last click (Auto on, nothing running) goes back to hunting
    levelGap: 10, // a party hero this many levels under the middle hero hunts where they level fastest
    bookMinGain: 0.01, // a skill book is used when it adds at least 1% simulated XP/h; otherwise it's kept
    craftMinGain: 0.01, // a Workshop piece is made when the team gains at least 1% from it (worst roll, with the forge)
    futureMinGain: 0.10, // and bring them in to level when their lineup wins there by >= 10% XP/h    // trait reroll / inheritance: keep a trait only if the team gains ≥ 0.3%
  };
  const SLOTS = ['weapon', 'armor', 'shoes', 'head_top', 'accessory', 'accessory2'];
  const SLOT_NAME = { weapon: 'Weapon', armor: 'Armor', shoes: 'Boots', head_top: 'Head', accessory: 'Accessory', accessory2: 'Ring' };
  const ROLE_NAME = { dps: 'DPS', tank: 'Tank', heal: 'Healer', off: "Don't touch" };
  const LS = { roles: 'sfOtim.roles', focus: 'sfOtim.focus', auto: 'sfOtim.auto', autoForge: 'sfOtim.autoForge', autoClean: 'sfOtim.autoClean' };

  const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
  // hands the thread back to the game for one turn, without the 4 ms floor browsers put on chained zero timers
  const yieldNow = () => new Promise((r) => { const c = new MessageChannel(); c.port1.onmessage = () => { c.port1.close(); r(); }; c.port2.postMessage(0); });
  const clickPause = () => sleep(CFG.clickPauseMs[0] + Math.random() * (CFG.clickPauseMs[1] - CFG.clickPauseMs[0]));
  const log = (...a) => {
    console.log('%c[Optimizer]', 'color:#e0a040', ...a);
    const err = a.find(isErr); // a caught error, logged where it was handled
    if (err) errLog('caught', a.filter((x) => typeof x === 'string').join(' ') || 'error', errText(err));
  };
  const lsGet = (k, d) => { try { const v = JSON.parse(localStorage.getItem(k)); return v == null ? d : v; } catch (_) { return d; } };
  const lsSet = (k, v) => localStorage.setItem(k, JSON.stringify(v));
  // ---------------------------------------------------------------- settings (one list: the panel, the defaults and
  // the cloud copy all read it). Each switch keeps its old storage key, so every rule reads it the way it always has.
  // [id, storage key, group, label, one-line description, parent switch (shown under it, only while it is on)]
  const SET = [
    ['gear', 'sfOtim.auto', 'gear', 'Equip the best gear', 'Swaps gear and spends free skill points when the party gains 0.3% or more', null],
    ['forge', 'sfOtim.autoForge', 'gear', 'Forge upgrades', 'Refines, adds ★, elevates, moves refines and reforges where the party gains. Spends gold, ore, gems and Dust', null],
    ['clean', 'sfOtim.autoClean', 'gear', 'Clean the bag after forging', 'Sells or scraps gear that can never help (Epic+ is transmuted for Ascension Stones)', 'forge'],
    ['workshop', 'sfOtim.adv.workshop', 'gear', 'Workshop crafting', "Turns map materials into the gear pieces that help most, at Nima's workshop", null],
    ['tune', 'sfOtim.adv.tune', 'gear', 'Combat setup', 'Tunes skill points and tactics in simulated fights, and keeps your Boss / Adds focus', null],
    ['swap', 'sfOtim.adv.swap', 'heroes', 'Swap in stronger lineups', 'Uses the strongest party with a healer, and brings in heroes worth leveling', null],
    ['fuse', 'sfOtim.adv.fuse', 'heroes', 'Fuse heroes and pets', "Only at a real team gain. Bond Runes protect fusions at the party's lowest rarity and up", null],
    ['traits', 'sfOtim.adv.traits', 'heroes', 'Use Trait Scrolls', 'Rerolls the weakest trait and keeps the better one. Never spends Souls', null],
    ['expeditions', 'sfOtim.adv.expeditions', 'heroes', 'Expeditions', "Keeps Bruna's slots busy with bench heroes no plan needs, collects what they bring back and spends Outpost points", null],
    ['upkeep', 'sfOtim.adv.upkeep', 'heroes', 'Books, techniques and trials', 'Skill Books on Immortal+, Technique Tomes, ascension choices and evolution trials', null],
    ['travel', 'sfOtim.adv.travel', 'hunt', 'Auto-travel', "Goes to the next boss once it's beatable; until then hunts the best spot. Takes the party back out of town when it sits there idle", null],
    ['chestFarm', 'sfOtim.adv.chestFarm', 'hunt', 'Hero chests in hunting', 'Spots score XP × hero chests 50/50. Off: XP only, to reach new maps sooner', 'travel'],
    ['runes', 'sfOtim.adv.runes', 'hunt', 'Bond Runes first', "Each day, a short stage-5 detour until the day's 2 random Bond Runes drop", 'travel'],
    ['quests', 'sfOtim.adv.quests', 'hunt', 'Daily quests', 'Short, safe detours for map, element and boss quests', 'travel'],
    ['potions', 'sfOtim.adv.potions', 'hunt', 'Restock potions', 'Buys health and mana potions with spare gold when they run low', null],
    ['dungeons', 'sfOtim.adv.dungeons', 'daily', 'Daily dungeons', 'Every run, at the richest difficulty it wins in simulations', null],
    ['worldBoss', 'sfOtim.adv.worldBoss', 'daily', 'World Boss', 'Uses every ticket with the strongest ready party, then goes back to farming', null],
    ['depths', 'sfOtim.adv.depths', 'daily', 'Depths climb', "One Depths climb a day, after the day's class-fragment rolls", null],
    ['wheelFree', 'sfOtim.adv.wheelFree', 'daily', 'Free Forge Wheel spin', 'The free spin once a day. Never a gold or Souls spin', null],
    ['chores', 'sfOtim.adv.chores', 'daily', 'Daily rewards', 'Claims free season-pass rewards and collects what sold at Mara', null],
    ['market', 'sfOtim.bmAutoBuy', 'market', 'Buy market upgrades', "Scans Mara's market and buys gear and class fragments that make the party stronger, within your Souls limits", null],
    ['sell', 'sfOtim.adv.sell', 'market', 'Sell what nobody can use', 'Lists gear no hero can use and spare class fragments at Mara, and keeps their prices current', null],
    ['mailSwap', 'sfOtim.adv.mailSwap', 'accounts', 'Trade between my accounts', 'Mails spare gear and class fragments to your other accounts on this PC that need them', null],
  ];
  const SET_GROUPS = [['gear', 'Gear & forge'], ['heroes', 'Heroes'], ['hunt', 'Hunting & travel'], ['daily', 'Daily content'], ['market', 'Market & Souls'], ['accounts', 'Accounts']];
  // other choices that follow the account too (sliders, roles, the Boss / Adds pick)
  const SET_EXTRA = ['sfo.soulsDay', 'sfo.upSouls', 'sfo.fragSouls', 'sfo.bmMinGainGold', 'sfo.bmMinGainSouls', 'sfOtim.roles', 'sfo.partyTemplate', 'sfOtim.tacPick', 'sfo.expFocus'];
  const SET_BY = Object.fromEntries(SET.map((r) => [r[0], r]));
  /** A switch's value (every switch is stored explicitly once the settings are set up, see below). */
  const setOn = (id) => !!lsGet(SET_BY[id][1], false);
  /** On, and its parent switch on too. */
  const setLive = (id) => { const r = SET_BY[id]; return setOn(id) && (!r[5] || setLive(r[5])); };
  const anyAuto = () => SET.some((r) => r[0] !== 'mailSwap' && setOn(r[0]));
  // First run of this settings system on this account (this PC's copy):
  //  - an account that used the optimizer before keeps exactly what it had (the old defaults where it never chose);
  //    the switches split out of "Daily chores" start as that switch was;
  //  - a brand-new account starts with every switch off, no Souls spent and its own tactics kept: you turn on what you want.
  // (Then the cloud copy, if newer, replaces it: see cloudSync.)
  {
    const V = 'sfo.settingsV';
    if (!localStorage.getItem(V)) {
      const used = ['sfOtim.gameCheck', 'sfo.selfTest', 'sfOtim.tab', 'sfOtim.adv.lastRun', 'sfOtim.auto'].some((k) => localStorage.getItem(k) != null);
      const old = (k, d) => lsGet(k, d);
      const chores = old('sfOtim.adv.chores', true);
      const legacy = {
        gear: old('sfOtim.auto', true), forge: old('sfOtim.autoForge', false), clean: old('sfOtim.autoClean', true),
        workshop: chores, tune: chores, swap: old('sfOtim.adv.swap', true), fuse: old('sfOtim.adv.fuse', true), traits: old('sfOtim.adv.traits', true), upkeep: chores,
        // the old "last travel" record shared this key (an object): it read as on, so Auto-travel came back on at
        // every start. Only a real true/false is a choice; the record moves to its own key.
        travel: typeof old('sfOtim.adv.travel', true) === 'boolean' ? old('sfOtim.adv.travel', true) : true,
        chestFarm: old('sfOtim.adv.chestFarm', true), runes: old('sfOtim.adv.runes', true), quests: old('sfOtim.adv.quests', true), potions: true,
        dungeons: old('sfOtim.adv.dungeons', true), worldBoss: old('sfOtim.adv.worldBoss', true), depths: old('sfOtim.adv.depths', true), wheelFree: old('sfOtim.adv.wheelFree', true), chores,
        market: old('sfOtim.bmAutoBuy', true) && old('sfOtim.bmAuto', true), sell: chores, mailSwap: old('sfOtim.adv.mailSwap', false),
      };
      const rec = lsGet('sfOtim.adv.travel', null);
      if (rec && typeof rec === 'object') lsSet('sfOtim.adv.travelAt', rec);
      for (const [id, key] of SET) lsSet(key, used ? !!legacy[id] : false);
      if (!used) { lsSet('sfo.soulsDay', 0); lsSet('sfo.fragSouls', 0); lsSet('sfOtim.tacPick', 'meu'); }
      lsSet('sfo.settingsAt', used ? Date.now() : 0); // a new account takes the cloud copy whenever one exists
      lsSet(V, 1);
    }
  }
  /** Every setting as one object (what the cloud keeps). */
  const settingsSnap = () => { const o = {}; for (const [, k] of SET) o[k] = lsGet(k, false); for (const k of SET_EXTRA) { const v = lsGet(k, null); if (v != null) o[k] = v; } return o; };
  let CLOUD_PUSH = null;
  /** A setting changed here: saved now, sent to the cloud a few seconds later (one write for a burst of clicks). */
  const settingSet = (key, v) => { lsSet(key, v); lsSet('sfo.settingsAt', Date.now()); clearTimeout(CLOUD_PUSH); CLOUD_PUSH = setTimeout(() => cloudSync(false).catch(() => {}), 4000); };
  // ---- the cloud copy (Cloudflare worker): the same settings on every PC this account plays on. The account's key is
  // SHA-256(name | creation time): the creation time never leaves this PC, so the name alone opens nothing. What's sent:
  // the settings above, the account name, the optimizer version and a random id for this PC (the creator's user list).
  const CLOUD = 'https://soulforge-sync.juniorzz-dnn.workers.dev';
  let CLOUD_ID = null, CLOUD_STATE = '';
  const hexOf = (buf) => [...new Uint8Array(buf)].map((b) => b.toString(16).padStart(2, '0')).join('');
  async function cloudId() {
    if (CLOUD_ID) return CLOUD_ID;
    const s = liveSave(); if (!s || !s.playerName || !s.createdAt) return null;
    CLOUD_ID = hexOf(await crypto.subtle.digest('SHA-256', new TextEncoder().encode(String(s.playerName).toLowerCase() + '|' + s.createdAt)));
    return CLOUD_ID;
  }
  const pcId = () => { let p = lsGet('sfo.pcId', null); if (!p) { p = hexOf(crypto.getRandomValues(new Uint8Array(6))); lsSet('sfo.pcId', p); } return p; };
  const SET_KEYS = new Set([...SET.map((r) => r[1]), ...SET_EXTRA]);
  /** pull: take the cloud copy when it is newer than this PC's. Then (or otherwise) send this PC's copy, which is also
   *  the "still playing" mark on the creator's list. Fails quietly: offline just means local settings. */
  async function cloudSync(pull) {
    const id = await cloudId(); if (!id) return;
    const at = +lsGet('sfo.settingsAt', 0) || 0;
    try {
      if (pull) {
        const r = await fetch(`${CLOUD}/a/${id}`, { cache: 'no-store' });
        const j = r.ok ? await r.json() : null;
        if (j && j.cfg && (+j.at || 0) > at) {
          for (const [k, v] of Object.entries(j.cfg)) if (SET_KEYS.has(k)) lsSet(k, v);
          lsSet('sfo.settingsAt', +j.at);
          try { setBtn(); if (box.style.display !== 'none') render(); } catch (_) { /* panel not built yet */ }
        }
        if (j) CLOUD_STATE = 'synced';
        // nothing newer here than online, and the "still playing" mark is under 12 h old: no write (the read itself
        // keeps "last seen" current on the server; KV writes are limited per day)
        if (j && j.cfg && (+j.at || 0) >= (+lsGet('sfo.settingsAt', 0) || 0) && Date.now() - (+lsGet('sfo.cloudAt', 0) || 0) < 12 * 3600e3 && lsGet('sfo.cloudMc', '') === (window.__sfdMachine || '')) return;
      }
      const s = liveSave();
      const r = await fetch(`${CLOUD}/a/${id}`, { method: 'PUT', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ cfg: settingsSnap(), at, name: s && s.playerName, opt: VERSION, pc: pcId(), mc: window.__sfdMachine || '' }) });
      if (r.ok) { lsSet('sfo.cloudAt', Date.now()); lsSet('sfo.cloudMc', window.__sfdMachine || ''); CLOUD_STATE = 'synced'; } else CLOUD_STATE = 'offline';
    } catch (_) { CLOUD_STATE = 'offline'; }
  }
  // first sync once the save is in, then a look for changes every hour and the "still playing" mark every 12 h
  { const go = () => { if (!liveSave()) { setTimeout(go, 10000); return; } cloudSync(true); setInterval(() => cloudSync(Date.now() - (+lsGet('sfo.cloudAt', 0) || 0) < 12 * 3600e3), 3600e3); }; setTimeout(go, 15000); }
  /** The creator's list of accounts using the app (needs the creator key, kept only on the creator's PCs). */
  const creatorKey = () => lsGet('sfo.creatorKey', '');
  async function cloudUsers() {
    const r = await fetch(`${CLOUD}/users`, { cache: 'no-store', headers: { 'X-Creator-Key': creatorKey() } });
    if (!r.ok) throw new Error(r.status === 403 ? 'the creator key was refused' : 'the server answered ' + r.status);
    return (await r.json()).users || [];
  }
  // move speed's measured worth while hunting (calibrateMove): { sig, at, melee, ranged, per } or null (not measured yet)
  const MOVE_KEY = 'sfOtim.moveE', MOVE_CACHE_KEY = 'sfOtim.moveCache';
  let MOVE_E = lsGet(MOVE_KEY, null);
  const isMelee = (st) => (st.range || 0) < 3;
  const moveE = (st) => (MOVE_E ? (isMelee(st) ? MOVE_E.melee : MOVE_E.ranged) : 0);

  // ------------------------------------------------------ error log (kept across reloads, for fixing later)
  // Every game action the game refused (with its reason and the command), every optimizer crash and every caught
  // error, with what was being done and where the party was. The last CFG-free 200 entries; the same error again
  // within the last 10 entries is counted on its first entry instead of added. Read it with __sfoDebug.errors().
  const ERR_KEY = 'sfOtim.errLog', ERR_MAX = 200;
  // an error from the game's iframe or a worker isn't this page's Error: recognised by its shape
  function isErr(x) { return !!x && typeof x === 'object' && typeof x.message === 'string' && 'stack' in x; }
  function errText(e) {
    if (!isErr(e)) return String(e);
    const at = String(e.stack || '').split('\n').slice(1, 4).map((s) => s.trim().replace(/^at /, '')).join(' < ');
    return e.message + (at ? ' @ ' + at : '');
  }
  function errLog(kind, what, detail) {
    try {
      let ctx = '', act = '', game = '?';
      try { const s = liveSave(); if (s) ctx = (s.dungeon ? `in a dungeon (${s.dungeon.kind || '?'}${s.dungeon.floor ? ' floor ' + s.dungeon.floor : ''})` : atTownOrCamp() ? 'in town or the Camp' : 'hunting') + ' · ' + s.mapId + ' ' + (s.stage || ''); } catch (_) { /* not loaded yet */ }
      try { act = NOW.text || ''; } catch (_) { /* not set up yet */ }
      try { game = LOADED_BUNDLE || '?'; } catch (_) { /* not set up yet */ }
      const e = { t: Date.now(), v: VERSION, game, kind, what: String(what).slice(0, 160), detail: String(detail || '').slice(0, 500), act: act.slice(0, 120), ctx, n: 1 };
      const list = lsGet(ERR_KEY, []);
      const i = list.slice(0, 10).findIndex((x) => x.kind === e.kind && x.what === e.what && x.detail === e.detail);
      if (i >= 0) { const x = list.splice(i, 1)[0]; x.n = (x.n || 1) + 1; x.last = e.t; x.act = e.act; x.ctx = e.ctx; list.unshift(x); } else list.unshift(e);
      list.length = Math.min(list.length, ERR_MAX);
      lsSet(ERR_KEY, list);
    } catch (_) { /* the log never breaks the optimizer */ }
  }
  const errList = (n = 50) => lsGet(ERR_KEY, []).slice(0, n).map((x) => {
    const tm = (t) => new Date(t).toLocaleString('en-US', { month: 'short', day: 'numeric', hour: '2-digit', minute: '2-digit' });
    return `${tm(x.t)}${x.n > 1 ? ` (×${x.n}, last ${tm(x.last)})` : ''} [${x.v} · ${x.game}] ${x.kind}: ${x.what} — ${x.detail}${x.act ? ` | doing: ${x.act}` : ''}${x.ctx ? ` | ${x.ctx}` : ''}`;
  }).join('\n');
  // optimizer crashes are reported with console.error('[Optimizer] …', error): those are kept too (once per page)
  if (!window.__sfoErrHook) {
    window.__sfoErrHook = true;
    const ce = console.error.bind(console);
    console.error = (...a) => {
      try {
        if (typeof a[0] === 'string' && a[0].startsWith('[Optimizer]')) {
          const err = a.find(isErr);
          errLog('crash', a[0].replace(/^\[Optimizer\]\s*/, ''), err ? errText(err) : a.slice(1).map(String).join(' '));
        }
      } catch (_) { /* never in the way */ }
      return ce(...a);
    };
  }

  // ------------------------------------------------------ game store
  function findStore() {
    const roots = [document.getElementById('root'), ...document.body.children].filter(Boolean);
    for (const el of roots) {
      const k = Object.keys(el).find((x) => x.startsWith('__reactContainer$'));
      if (!k) continue;
      const stack = [el[k]];
      while (stack.length) {
        const f = stack.pop();
        let h = f.memoizedState, n = 0;
        while (h && typeof h === 'object' && n++ < 80) {
          const m = h.memoizedState;
          if (Array.isArray(m) && Array.isArray(m[1])) {
            for (const d of m[1]) {
              if (d && typeof d.getState === 'function' && typeof d.subscribe === 'function') {
                const st = d.getState();
                if (st && 'save' in st && typeof st.send === 'function') return d;
              }
            }
          }
          h = h.next;
        }
        if (f.sibling) stack.push(f.sibling);
        if (f.child) stack.push(f.child);
      }
    }
    return null;
  }
  // store with the server's live data (Black Market: data['bm.offers'], updated by the game every 15 s)
  function findStoreBy(pred) {
    const el = document.getElementById('root');
    const k = el && Object.keys(el).find((x) => x.startsWith('__reactContainer$'));
    if (!k) return null;
    const stack = [el[k]];
    while (stack.length) {
      const f = stack.pop();
      let h = f.memoizedState, n = 0;
      while (h && typeof h === 'object' && n++ < 80) {
        const m = h.memoizedState;
        if (Array.isArray(m) && Array.isArray(m[1])) for (const d of m[1]) {
          if (d && typeof d.getState === 'function') { try { if (pred(d.getState())) return d; } catch (_) { /* ignore */ } }
        }
        h = h.next;
      }
      if (f.sibling) stack.push(f.sibling);
      if (f.child) stack.push(f.child);
    }
    return null;
  }
  let BM_STORE = null;
  const bmOffers = () => {
    if (!BM_STORE) BM_STORE = findStoreBy((st) => st && st.data && typeof st.data === 'object' && 'status' in st);
    const d = BM_STORE && BM_STORE.getState().data['bm.offers'];
    return Array.isArray(d) ? d.filter((o) => o.expiresAt > Date.now() && !o.mine) : null;
  };
  let STORE = null;
  const rawStore = () => (STORE && STORE.getState().save ? STORE : (STORE = findStore()));

  // ------------------------------------------ safety net (every game action goes through here)
  // Stops all automatic work, instead of retrying forever, when:
  //  - the app says this account is already open in another of its windows (window.__sfdPause), or
  //  - CFG.guardMaxFails game actions fail in a row (e.g. the session was taken over), or
  //  - more than CFG.guardMaxPerMin actions go out in a minute (a runaway loop; the normal pace is at most ~400).
  // Clicking the Optimizer button resumes (the app's pause lifts by itself when the other window closes).
  const GUARD = { reason: '', fails: 0, times: [] };
  let GAME_UPD = ''; // set while the game itself is updating: nothing runs until the new version is loaded
  const pausedWhy = () => window.__sfdPause || GUARD.reason || GAME_UPD;
  // the Auto button: when paused, nothing runs on its own (gear, forge, market, tactics upkeep, the Advisor); your clicks still work
  // a test hold (sessionStorage: survives a script reload, cleared when the app restarts) also pauses automatic play
  const testHold = () => { try { return sessionStorage.getItem('sfo.testHold') === '1'; } catch (_) { return false; } };
  const autoPaused = () => !lsGet('sfOtim.adv.on', true) || testHold();
  let onGuardTrip = () => {};
  function tripGuard(reason) {
    if (GUARD.reason) return;
    GUARD.reason = reason;
    log('safety stop:', reason);
    onGuardTrip(reason);
  }
  function resumeGuard() { const was = GUARD.reason; GUARD.reason = ''; GUARD.fails = 0; GUARD.times = []; return was; }
  async function guardedSend(st, cmd) {
    const why = pausedWhy();
    if (why) return { error: 'paused: ' + why };
    const now = Date.now();
    GUARD.times.push(now);
    while (GUARD.times.length && now - GUARD.times[0] > 60000) GUARD.times.shift();
    if (GUARD.times.length > CFG.guardMaxPerMin) { tripGuard(`more than ${CFG.guardMaxPerMin} game actions in one minute`); return { error: 'paused: ' + GUARD.reason }; }
    let r;
    try { r = await st.send(cmd); } catch (e) { errLog('game action threw', cmd && cmd.type, errText(e) + ' | ' + JSON.stringify(cmd).slice(0, 200)); if (++GUARD.fails >= CFG.guardMaxFails) tripGuard(`${GUARD.fails} game actions failed in a row (${String(e && e.message || e).slice(0, 60)})`); throw e; }
    if (r && r.error) {
      (window.__sfoFails = window.__sfoFails || []).unshift(`${new Date().toLocaleTimeString()} ${cmd && cmd.type}: ${String(r.error).slice(0, 80)}`);
      window.__sfoFails.length = Math.min(window.__sfoFails.length, 20);
      // "nothing to collect" (the hourly pass check when no reward is due) is an answer, not a malfunction
      if (!/cidade ou no acampamento|town or (?:the |at )?camp/i.test(String(r.error)) && !(cmd && cmd.type === 'passClaim' && /nada para coletar|nothing to collect/i.test(String(r.error)))) errLog('game refused', cmd && cmd.type, String(r.error) + ' | ' + JSON.stringify(cmd).slice(0, 200));
      // town-only work refused during a dungeon (the Depths can run for hours) waits; it isn't a malfunction
      const waits = (/cidade ou no acampamento|in a dungeon|masmorra/i.test(String(r.error))) && (liveSave() || {}).dungeon;
      if (!waits && ++GUARD.fails >= CFG.guardMaxFails) tripGuard(`${GUARD.fails} game actions failed in a row (last: ${cmd && cmd.type}: ${String(r.error).slice(0, 60)})`);
    }
    else GUARD.fails = 0;
    return r;
  }
  // same store, but its send() goes through the safety net; everything else reads straight from the game
  let GUARDED = null, GUARDED_FOR = null;
  const store = () => {
    const R = rawStore();
    if (!R) return R;
    if (GUARDED_FOR !== R) {
      GUARDED_FOR = R;
      GUARDED = {
        getState: () => { const st = R.getState(); const v = Object.create(st); v.send = (cmd) => guardedSend(st, cmd); return v; },
        setState: (...a) => R.setState(...a),
        subscribe: (...a) => R.subscribe(...a),
      };
    }
    return GUARDED;
  };
  const liveSave = () => { const s = store(); return s && s.getState().save; };

  // ------------------------------------------ check when the game updates
  // Rules the script knows "by heart" (costs, chances, commands). If the game changes any of them,
  // the automatic forge/transfer/reforge/cleanup pause until the script is updated.
  // CHECKS-BEGIN (the checker .claude/soulforge-check-update.py reads these lines)
  const WORKER_CHECKS = [
    ['refine chances', /\[1,1,1,1,1,\.85,\.75,\.65,\.55,\.45,\.35,\.3,\.25,\.2,\.16,\.13,\.11,\.09,\.07,\.05\]/],
    ['refine only loses a level from +7', /\.refine>=7&&\([\w$]+\.refine=Math\.max\(0,[\w$]+\.refine-1\)\)/],
    // since 12/15 18h a 3rd factor: 1 + 0.5 per refine level above +9
    ['refine cost', /Math\.max\(5,Math\.round\(10\*\(e\.refine\+1\)\*[\w$]+\(e\.refine\)\*[\w$]+\(e\.refine\)\*[\w$]+\(t\.reqLevel\)\)\)/],
    ['refine cost (above +9)', /=e=>1\+\.5\*Math\.max\(0,e-9\)/],
    ['refine cost (curve)', /=e=>1\+(?:\.04|[\w$]+)\*Math\.max\(0,e-3\)(?:\*\*2|\*Math\.max\(0,e-3\))/], // since 12/15 written a*a with .04 in its own constant
    ['ascension cost', /Math\.round\(400\*n\*n\*[\w$]+\(t\.reqLevel\)\)/],
    ['ore price', /let r=60\*t;return n\.gold<r/],
    // since 12/14 the ★ part is divided for every rarity step up (XFER_DIV), ascension effects stay where they are (refine unchanged)
    ['transfer rule', /=\[1,2\.5,2\.5,4,2\.5,3,3\];function [\w$]+\(e,t\)\{let n=1;for\(let r=e\.rarity\+1;r<=t\.rarity;r\+\+\)n\/=[\w$]+\[r\]\?\?3;return n\}[\s\S]{0,300}?\{let r=n\*[\w$]+\(e,t\),i=Math\.max\(t\.stars\?\?0,[\w$]+\([\w$]+,r\*[\w$]+\(e\.stars\?\?0\),10\)\),a=Math\.max\(t\.refine,Math\.min\(10\+i,[\w$]+\([\w$]+,n\*[\w$]+\(e\.refine\),20\)\)\);return\{\.\.\.t,stars:i,refine:a,effects:\[\.\.\.t\.effects\?\?\[\]\]\}/],
    // …and only from an item of the same map as the new one or later (itemMap), never a Unique one (xferOk)
    // since 12/15 the checks return codes (same order: unique, class, rarity, then the source map must be >= the target's)
    ['transfer map rule', /=\/\^mapa\(\\d\+\)_\(\.\+\)\$\/;function [\w$]+\(e\)\{let t=[\w$]+\.exec\(e\);if\(t\)return Number\(t\[1\]\)-1;let n=[\w$]+\[e\];return n\?\.setId\?n\.mapIdx\?\?\(n\.tier\?\?0\)\*5\+1:Math\.max\(0,Math\.floor\(\(\(n\?\.reqLevel\?\?1\)-1\)\/5\)\)\}/],
    // (the checks moved far from the map function on 12/15 18h: checked on their own)
    ['transfer check order', /if\([\w$]+\[e\.defId\]\?\.unique\|\|[\w$]+\[t\.defId\]\?\.unique\)return\{code:`unique`\}[\s\S]{0,300}?if\(t\.rarity<=e\.rarity\)return\{code:`rarity`\};let i=[\w$]+\(e\.defId\),a=[\w$]+\(t\.defId\);if\(i<a\)return\{code:`map`/],
    // the optimizer reads the cost from the game's own function (hook lJ); since 12/15 18h gold has a level term and a
    // ×3-per-locked-affix factor (no locks used)
    ['reforge cost', /r=40\*\(1\+n\.reqLevel\/10\)\*\(1\+e\.rarity\),i=250\*\([\w$]+\(n\.reqLevel\)-1\)\*\([\w$]+\[e\.rarity\]\?\?1\);return\{dust:Math\.round\(6\*\(1\+n\.reqLevel\/6\)\*\(1\+e\.rarity\)\),gold:Math\.round\(r\+i\)\*[\w$]+\(t\)\}/],
    ['boss simulation', /function [\w$]+\(e,t,n\)\{let r=new [\w$]+\(e,t,n,!0\);for\(;;\)\{let e=r\.step\(\);if\(e\)return e\}\}/],
    ['protected refine Dust cost', /return Math\.round\(4\*n\*n\*\(1\+t\.reqLevel\/10\)\*\(1\+e\.rarity\*\.5\)\)\}const [\w$]+=e=>\([\w$]+\[e\.refine\]\?\?0\)<1/],
    ['point reset cost', /return`Nenhum ponto gasto`;let i=[\w$]+\(r\.baseLevel\)/],
  ];
  // CHECKS-END
  // item swap between your accounts (state; the step is near the Advisor): declared early, the panel reads it
  let SWAP_BOARDS = null, SWAP_REPLY = null, SWAP_INFO = '', SWAP_WANTED = new Set(), SWAP_PARTNERS = [], SWAP_EVAL = new Map(), SWAP_EVAL_SIG = '';
  const GAME_CMDS = ['setting', 'salvage', 'wheelSpin', 'transmute', 'dustToOre', 'bmCancel', 'equipSkill', 'reorderParty', 'refine', 'ascend', 'elevate', 'transferRefine', 'reforge', 'reforgeChoose', 'dismantle', 'buyOre',
    'equip', 'unequip', 'applySkillPlan', 'resetSkillPoints', 'setTactics', 'refineSafe',
    'craft', 'convertMaterials', 'bossForge', 'useSkillBook', 'trainTechnique', 'ascendPick', 'startTrial',
    'sellMany', 'bmBuy', 'bmList', 'bmCollect', 'buyPotions', 'buyManaPotions', 'goTown', 'startDepths', 'wbStart', 'mailSend', 'mailCollect'];
  let GAME_RISK = null; // what changed in the game (text) when the check fails
  /**
   * The game's Update Board ships inside its code. New posts (balance changes) are logged with their summary; the
   * simulators run the game's own code, so every plan follows the new rules from this load on.
   */
  let LOADED_BUNDLE = null;
  function readUpdates(raw) {
    const posts = [...raw.matchAll(/publishedAt:`([^`]+)`,icon:`[^`]*`,title:`([^`]+)`,summary:`([^`]+)`/g)].map((m) => ({ at: m[1], title: m[2], summary: m[3] }));
    if (!posts.length) return;
    const seen = new Set(lsGet('sfOtim.updatesSeen', [])), first = !seen.size;
    const fresh = posts.filter((p) => !seen.has(p.at + p.title));
    lsSet('sfOtim.updatesSeen', posts.map((p) => p.at + p.title).slice(0, 200));
    if (first) return; // the first run only remembers what's there
    // the posts are read before the game code is loaded (so GAME.tr isn't there yet): the English text comes from the
    // game's own dictionary in this same file ("pt":`en` or 'pt':`en`)
    const en = (s) => { for (const q of ['"', "'"]) { const k = q + s + q + ':`', i = raw.indexOf(k); if (i >= 0) { const j = raw.indexOf('`', i + k.length); if (j > 0) return raw.slice(i + k.length, j); } } return tr(s); };
    for (const p of fresh.reverse()) forgeLogAdd(`Game update (${new Date(p.at).toLocaleString('en-US', { dateStyle: 'medium', timeStyle: 'short' })}): ${en(p.title)}: ${en(p.summary)} Plans now follow the new rules.`);
    if (fresh.length) setTimeout(() => notify(`Game update: ${fresh.map((p) => en(p.title)).join(' · ')}`), 800);
  }
  async function checkGameVersion(raw, src) {
    const wm = raw.match(/worker-[\w-]+\.js/);
    const ver = src.split('/').pop() + ' + ' + (wm ? wm[0] : '?');
    const prev = lsGet('sfOtim.gameCheck', null);
    if (prev && prev.ver === ver && prev.script === VERSION) { GAME_RISK = prev.ok ? null : prev.fails.join(', '); return; }
    let w = null;
    try { if (wm) { const r = await fetch(new URL('/assets/' + wm[0], location.href), { cache: 'no-cache' }); const t = await r.text(); if (r.ok && !/^\s*</.test(t)) w = t; } } catch (_) { /* network */ }
    if (!w) return; // couldn't download it (game switching versions right now?): check on the next load
    const fails = WORKER_CHECKS.filter(([, re]) => !re.test(w)).map(([label]) => label)
      .concat(GAME_CMDS.filter((c) => !w.includes('case`' + c + '`:')).map((c) => 'command ' + c));
    lsSet('sfOtim.gameCheck', { ver, script: VERSION, ok: !fails.length, fails, at: Date.now() });
    GAME_RISK = fails.length ? fails.join(', ') : null;
    if (prev && prev.ver !== ver) {
      const msg = fails.length
        ? `The game updated and changed: ${GAME_RISK}. Automatic forge, transfer, reforge and cleanup are stopped until the script is updated.`
        : 'The game updated. I checked the rules the optimizer uses: all the same, it keeps working.';
      forgeLogAdd(msg);
      setTimeout(() => notify(msg), 500);
    }
  }

  /**
   * Self-test: runs every feature's core on the live save (nothing is sent to the game) and reports what broke.
   * Runs after each game update and each script update (and once a day), so a change in the game is caught at once,
   * not when a feature quietly stops working. Results go to the history and a popup when anything fails.
   */
  let SELF_FAIL = [];
  async function selfTest(force) {
    const key = (LOADED_BUNDLE || '?') + '|' + VERSION;
    const prev = lsGet('sfo.selfTest', null);
    if (!force && prev && prev.key === key && Date.now() - prev.at < 24 * 3600 * 1000) { SELF_FAIL = prev.fails || []; return prev; }
    const s = liveSave(); if (!s || !GAME) return null;
    const roles = loadRoles(), focus = lsGet(LS.focus, 'caca'), fails = [], ok = [];
    const t = async (name, fn) => { try { const r = await fn(); if (r) fails.push(`${name}: ${r}`); else ok.push(name); } catch (e) { fails.push(`${name}: ${e.message}`); } };
    const { B } = GAME, worn = s.heroes.flatMap((h) => SLOTS.map((sl) => h.equipment[sl]).filter(Boolean));
    await t('hero stats and gear', () => { const p = optimize(s, roles, focus); return Number.isFinite(teamScore(p.after, p.role)) ? null : 'score is not a number'; });
    await t('elevate rules', () => {
      if (!GAME.UX || !GAME.Cae || !GAME.wae) return 'functions not found';
      const it = worn.find((x) => [...Array(20).keys()].some((i) => GAME.UX(x.defId, i)));
      if (!it) return null; // nothing can be elevated right now
      const i = [...Array(20).keys()].find((k) => GAME.UX(it.defId, k)), c = GAME.Cae(it, i);
      return c && Array.isArray(c.steps) && c.steps.every((x) => Number.isFinite(x.materials) && x.mapId) && GAME.wae(it, i) ? null : 'cost or result unreadable';
    });
    await t('map materials', () => {
      if (!GAME.mapRaw || !GAME.mapTr) return "the game's per-map material list wasn't found";
      const known = new Set(s.unlockedMaps.flatMap((m) => elevMats(m)));
      const front = s.unlockedMaps[s.unlockedMaps.length - 1];
      if (!elevMats(front).length) return 'the newest map shows no materials';
      // a map material you hold in bulk that no map is known to give = the game renamed or moved materials
      const stray = Object.entries(s.materials || {}).filter(([k, n]) => n >= 100 && !ELEV_SKIP.has(k) && !known.has(k) && !/^(runa|pergaminho|tomo|bau|ovo|livro|fragmento_classe|trofeu|bilhete)/.test(k));
      return stray.length ? 'held but unknown: ' + stray.map(([k]) => k).join(', ') : null;
    });
    await t('forge plan', () => { const fp = planForge(s, roles, focus); return Number.isFinite(fp.gain) ? null : 'gain is not a number'; });
    await t('bag cleanup plan', () => { planClean(s, roles); return null; });
    // hero/pet fusion and level transfer: optional hooks, but a miss quietly turns those features off (Dec 15: the cost
    // formula became 2e3*kt(5,e) and fusions stopped for days without a word)
    await t('fusion and transfer rules', () => {
      const miss = ['fuseHero', 'fusePet', 'fuseCost', 'heroPartners', 'petPartners', 'xferResult', 'xferCheck', 'xferCost', 'inherit', 'inheritMax', 'TRAITS', 'tr'].filter((k) => typeof GAME[k] === 'undefined');
      if (miss.length) return 'not found: ' + miss.join(', ');
      if (!(Array.isArray(GAME.Ne) && GAME.Ne.length >= 7 && GAME.Ne.every((x) => typeof x === 'string'))) return 'rarity names unreadable';
      const c = GAME.fuseCost(2);
      return typeof GAME.fuseCost === 'function' && Number.isFinite(c) && c > 0 ? null : 'cost unreadable';
    });
    // expeditions: the game's preview must read a team's power against the map's recommended power
    await t('expeditions', () => {
      const miss = ['expPrev', 'expSlots', 'expMissions', 'expPts', 'expTracks'].filter((k) => typeof GAME[k] === 'undefined');
      if (miss.length) return 'not found: ' + miss.join(', ');
      if (!Array.isArray(GAME.expTracks) || !GAME.expTracks.includes('safety')) return 'Outpost upgrades unreadable';
      if (!GAME.expSlots(s)) return null; // not open on this account yet
      const ms = GAME.expMissions(s), h = (s.roster || [])[0];
      if (!Array.isArray(ms) || !ms.length) return 'no missions';
      if (!h) return null;
      const pv = GAME.expPrev(s, { mapId: ms[0], focus: 'xp', hours: CFG.expHours, heroUids: [h.uid] });
      return typeof pv === 'string' || (pv && Number.isFinite(pv.power) && Number.isFinite(pv.recommended) && pv.base && Number.isFinite(pv.base.xp)) ? null : 'preview unreadable';
    });
    // the reroll tool reads the game's trait tiers and roll cost; each party hero's odds must add up to one roll
    await t('trait reroll odds', () => {
      const miss = ['traitTiers', 'traitCost'].filter((k) => typeof GAME[k] === 'undefined'); if (miss.length) return 'not found: ' + miss.join(', ');
      for (const h of s.heroes) for (let i = 0; i < (h.traits || []).length; i++) { const o = traitOdds(h, i), sum = o.reduce((a, x) => a + x.p, 0); if (!o.length || Math.abs(sum - 1) > 1e-6) return `${h.name}: odds add up to ${sum}`; }
      return traitRollCost(4) > 0 ? null : 'roll cost unreadable';
    });
    await t('gear target', () => { const g = gearTarget(s); return g && g.pieces ? null : 'no pieces found'; });
    await t('item prices (selling, market)', async () => {
      const it = [...s.bag, ...worn].find((x) => GAME.B[x.defId] && SLOTS.includes(GAME.B[x.defId].slot) && !/^traje/.test(x.defId)); if (!it) return null; // costumes have no value
      const sim = await loadSim();
      const v = await sim.call(`self.__sfoVal(${JSON.stringify([it])})`);
      return v && v[0] && v[0].gold > 0 ? null : "the items' reference value wasn't found";
    });
    await t('hunting simulator', async () => {
      const sim = await loadSim(); await sim.setSave(s);
      const r = (await sim.farmMany([{ map: s.lastHuntMap, stage: s.stage || 1, pts: {}, tacs: null }], [2000], 20))[0];
      return r && r.sec > 0 ? null : 'no result';
    });
    // the planner's lineup scores in the scoring workers must equal the page's own, number for number
    await t('scoring workers', async () => {
      if (!CFG.scoreWorkers) return null;
      const sim = await scoreWorkers();
      if (!sim) return "the combat code's tables weren't found or didn't load: lineups are scored on the page (slower, same results)";
      const sv = clone(s), opts = { keepRoles: true, equalWeapon: false };
      const { lineups } = partyLineups(sv, roles, opts), step = Math.max(1, Math.ceil(lineups.length / 6));
      const lus = lineups.filter((_, i) => i % step === 0).slice(0, 6);
      if (!lus.length) return null;
      const sc = makeScorer(sv, roles, focus, opts, sv.heroes, new Set(sv.heroes.map((h) => h.uid)), false);
      const page = [];
      for (const lu of lus) { const { vs, ...l } = await sc.score(lu); l.uids = vs.heroes.map((h) => h.uid); page.push(l); }
      const work = await scoreInWorkers(sim, sv, roles, focus, opts, lus);
      for (let i = 0; i < lus.length; i++) {
        const a = JSON.stringify(page[i]), b = JSON.stringify(work[i]);
        if (a !== b) return `lineup ${i + 1} of ${lus.length} differs (page ${page[i] && page[i].t} vs workers ${work[i] && work[i].t})`;
      }
      return null;
    });
    await t('World Boss simulator', async () => {
      const sim = await loadSim(), boss = await wbBoss();
      if (!boss) return "this week's boss wasn't found in the game's code";
      if (!sim.wb) return "the game's World Boss start wasn't found";
      if (s.heroes.length < 3) return null;
      const r = (await sim.wb(boss, [101], null, s))[0];
      return r && !r.err && r.dmg > 0 ? null : (r && r.err) || 'no damage';
    });
    await t('daily dungeons', async () => {
      const sim = await loadSim();
      if (!sim.dgDefs) return "the game's dungeon code wasn't found";
      await sim.setSave(s); const d = await sim.dgDefs();
      return d && d.list.length && d.diffs.length ? null : 'no dungeons or difficulties listed';
    });
    // lineup planner rules: they must hold together (the Commons rule, screening and the twin rule never drop the party
    // or your guarded tank/healer, which the tank/healer catch-up brings in)
    await t('lineup rules', () => {
      const L = partyLineups(s, roles, {}), has = (P, u) => P.cands.some((h) => h.uid === u);
      const all = [...s.heroes, ...(s.roster || [])].filter((h) => GAME.F[h.classId]);
      const g = roleGuards().filter((u) => all.some((h) => h.uid === u));
      if (!s.heroes.every((h) => has(L, h.uid))) return 'a party hero is not a candidate';
      if (!g.every((u) => has(L, u))) return 'your best tank or healer was left out';
      if (!L.lineups.some((l) => l.every((h) => L.isParty.has(h.uid)))) return 'the current party is not among the lineups';
      const epic = L.cands.filter((h) => h.rarity >= 2);
      if (epic.length >= CFG.commonSkipEpic && new Set(epic.map((h) => h.subclassId)).size >= 3
        && L.cands.some((h) => !L.isParty.has(h.uid) && h.rarity <= CFG.fodderMaxRarity && !g.includes(h.uid))) return 'a stored Common or Rare is a candidate though you have Epic+ variety';
      const N = partyLineups(s, roles, { only: new Set() });
      if (!s.heroes.every((h) => has(N, h.uid)) || !g.every((u) => has(N, u))) return 'screening dropped the party or your best tank/healer';
      if (N.cands.some((h) => !N.isParty.has(h.uid) && !g.includes(h.uid))) return 'screening kept a hero it should drop';
      return null;
    });
    // your rule: a far-behind tank/healer is brought in (or kept in) to level only when content needs one
    await t('tank/healer catch-up rule', () => {
      const K = { uid: -1, classId: 'knight' }, D1 = { uid: -2, classId: 'x' }, D2 = { uid: -3, classId: 'y' }, D3 = { uid: -4, classId: 'z' };
      const L = (hs, wipes, wins, inc = []) => ({ vs: { heroes: hs }, hunt: { wipes, xph: 1 }, boss: { wins, runs: 10 }, inc });
      const P = (cur, ...f) => ({ cur, finals: [cur, ...f] });
      if (supportNeeded(P(L([K, D1, D2], 0, 10), L([D1, D2, D3], 0, 10)), 'tank', {})) return 'a tank counts as needed though a lineup without one does as well';
      if (!supportNeeded(P(L([K, D1, D2], 0, 10), L([D1, D2, D3], 3, 10)), 'tank', {})) return "a tank doesn't count as needed though the party wipes without one";
      if (!supportNeeded(P(L([D1, D2, D3], 0, 5), L([K, D1, D2], 0, 10, [K])), 'tank', {})) return "a tank doesn't count as needed though it wins the boss 10/10 vs 5/10";
      if (supportNeeded(P(L([D1, D2, D3], 0, 7), L([K, D1, D2], 0, 8, [K])), 'tank', {})) return 'a tank counts as needed for one more boss win in 10';
      // your rule: the best tank levels to 10 below the lowest DPS, and comes back only 5+ levels further behind
      const pt = (tl) => ({ heroes: [{ uid: -2, classId: 'x', baseLevel: 60 }, { uid: -3, classId: 'y', baseLevel: 50 }], roster: [{ uid: -1, classId: 'knight', baseLevel: tl, rarity: 2 }] });
      const sn = (tl) => supportNeed(pt(tl), {}, {});
      if (!sn(30) || !sn(30).catchUp || sn(30).target !== 40) return 'a tank 20 below the lowest DPS is not brought in to level to 10 below it';
      if (sn(37) && sn(37).catchUp) return 'a tank 13 below the lowest DPS swaps in again (no interval)';
      if (supportTarget(pt(30), {}, -1, false, 60) !== 40 || supportTarget(pt(30), {}, -1, true, 60) !== 60) return 'the leveling target is wrong';
      // a DPS far below the party (just joined to level) isn't the bar: the tank still catches up to the farming DPS
      const pl = { heroes: [{ uid: -2, classId: 'x', baseLevel: 60 }, { uid: -3, classId: 'y', baseLevel: 20 }], roster: [{ uid: -1, classId: 'knight', baseLevel: 33, rarity: 2 }] };
      const sl = supportNeed(pl, {}, {});
      if (!sl || !sl.catchUp || sl.target !== 50) return 'a Lv 20 DPS leveling in the party stops the tank catch-up';
      // your rule (Dec 15): owning a healer, the healer is the survivor: no tank catch-up
      const ph = { heroes: [{ uid: -2, classId: 'x', baseLevel: 60 }, { uid: -3, classId: 'y', baseLevel: 60 }], roster: [{ uid: -1, classId: 'knight', baseLevel: 30, rarity: 2 }, { uid: -5, classId: 'healer', baseLevel: 58, rarity: 2 }] };
      if (survivorRole(ph, {}) !== 'heal' || survivorRole(pt(30), {}) !== 'tank') return 'the survivor role is read wrong';
      if (supportNeed(ph, {}, {})) return 'a tank catches up though you own a healer';
      return null;
    });
    // your rule (Dec 13): the biggest party gain wins; a tie (within CFG.dpsTie) goes to the DPS
    await t('Biggest gain, DPS on a tie', () => {
      const k = { uid: -1, classId: 'knight' }, d = { uid: -2, classId: 'x' };
      if (!isDps(d, {}) || isDps(k, {})) return 'the roles are read wrong';
      if (upOk(d, { [-2]: 'off' })) return "an 'off' hero still takes upgrades";
      if (!beats(1.0, 0, 0.5, 1)) return 'a tank gaining twice as much loses to a DPS';
      if (!beats(0.98, 1, 1.0, 0)) return 'a DPS within the tie margin loses to a tank';
      if (beats(0.5, 1, 1.0, 0)) return 'a DPS gaining half as much beats a tank';
      const o = benefitOrder([{ n: 'tank', g: 1.0, d: 0 }, { n: 'dps', g: 0.99, d: 1 }, { n: 'heal', g: 2.0, d: 0 }], (x) => x.g, (x) => x.d).map((x) => x.n).join();
      if (o !== 'heal,dps,tank') return 'order ' + o + ' instead of heal,dps,tank';
      return null;
    });
    // lineup score reuse: a key must change whenever what a fast score reads changes (else a stale score is reused),
    // and stay the same for what it doesn't read (gold, kills, new stored heroes), or reuse would never help
    // the gear search's stat cache must give exactly what working every stat out again gives (two passes, as a lineup score)
    // the 200 daily fragment rolls follow the game's day (UTC-3), not the UTC date
    await t('fragment roll day', () => {
      const h = { uid: -9, baseLevel: 50, subclassId: 'x', evolved: false };
      if (fragNeeds({ heroes: [h], materials: {}, fragmentRoll: { day: dayKey(), today: 200 } }).length) return 'a day with all 200 rolls used still hunts fragments';
      if (!fragNeeds({ heroes: [h], materials: {}, fragmentRoll: { day: dayKey(), today: 120 } }).length) return 'rolls left today but no fragment hunt';
      return null;
    });
    // the daily Depths budget splits a climb at the game's day change (UTC-3): today's share starts when the day began
    await t('Depths day budget', () => {
      const t0 = dayStart(), k = (t) => new Date(t - 3 * 3600e3).toISOString().slice(0, 10);
      if (k(t0) !== dayKey() || k(t0 - 1) === dayKey() || t0 > Date.now() || Date.now() - t0 >= 86400e3) return 'dayStart is not the start of the game day';
      const ms = depthsToday({ t: t0 - 3600e3 }) - (advCfg('depthsDay', null) && advCfg('depthsDay', null).day === dayKey() ? advCfg('depthsDay', null).ms : 0);
      if (Math.abs(ms - (Date.now() - t0)) > 5000) return "a climb from yesterday counts more than today's share";
      return null;
    });
    await t('stat cache', () => {
      const one = (on) => { const was = CFG.statCache; CFG.statCache = on;
        try { const vs = JSON.parse(JSON.stringify(s)), m = on ? new Map() : undefined;
          let r = optimize(vs, roles, focus, undefined, m); vs.heroes.forEach((h, i) => { h.equipment = { ...r.final[i] }; });
          r = optimize(vs, roles, focus, undefined, m);
          return JSON.stringify([r.final.map((e) => SLOTS.map((k) => e[k] && e[k].uid)), r.after.map((x) => [x.m.dps, x.m.ehp]), r.gain]);
        } finally { CFG.statCache = was; } };
      return one(true) === one(false) ? null : 'cached stats changed the gear plan';
    });
    await t('lineup reuse keys', () => {
      const o = {}, cl = () => JSON.parse(JSON.stringify(s)), pk = (c) => lineupPlanKey(c, roles, focus, o);
      const h0 = s.heroes[0], hk = (c) => lineupHeroSig(c, c.heroes[0]), k0 = pk(s), s0 = hk(s);
      const st = (c) => JSON.stringify(c.heroes.map((h) => GAME.X5(c, h))), x0 = st(s);
      if (pk(cl()) !== k0 || hk(cl()) !== s0) return 'a key is not stable';
      const must = [['the map', (c) => { c.mapId = c.mapId + '_x'; }], ['the stage', (c) => { c.stage = (c.stage || 1) + 1; }]];
      const gi = (s.bag || []).findIndex((it) => { const d = GAME.B[it.defId]; return d && SLOTS.includes(d.slot); });
      if (gi >= 0) must.push(['a bag item', (c) => { c.bag[gi].refine = (c.bag[gi].refine || 0) + 1; }]);
      if (h0.petUid != null) must.push(['a pet', (c) => { const p = c.pets.find((x) => x.uid === h0.petUid); if (p) p.rarity = (p.rarity || 0) + 1; }]);
      for (const [what, f] of must) { const c = cl(); f(c); if (pk(c) === k0) return `the plan key misses ${what}`; }
      // account-wide state: whenever the party's stats change, the plan key changes, and so does the key of each hero
      // whose own stats changed
      for (const [what, f] of [['account level', (c) => { if (c.account) c.account.xp = 0; }], ['pets', (c) => { c.pets = []; }]]) {
        const c = cl(); f(c);
        if (st(c) !== x0 && pk(c) === k0) return `the plan key misses ${what}`;
        for (let i = 0; i < s.heroes.length; i++) {
          if (JSON.stringify(GAME.X5(c, c.heroes[i])) !== JSON.stringify(GAME.X5(s, s.heroes[i])) && lineupHeroSig(c, c.heroes[i]) === lineupHeroSig(s, s.heroes[i])) return `the hero key misses ${what}`;
        }
      }
      for (const [what, f] of [['rarity', (h) => { h.rarity++; }], ['level', (h) => { h.baseLevel++; }], ['traits', (h) => { (h.traits = h.traits || []).push({ id: 'x' }); }], ['skill points', (h) => { h.skillPts = { ...(h.skillPts || {}), x: 1 }; }]]) {
        const c = cl(); f(c.heroes[0]); if (hk(c) === s0) return `the hero key misses ${what}`;
      }
      const c = cl(); c.gold = (c.gold || 0) + 1; c.totalKills = (c.totalKills || 0) + 1; (c.roster = c.roster || []).push({ ...h0, uid: -1 });
      if (pk(c) !== k0 || hk(c) !== s0) return 'gold, kills or a new stored hero change a key (reuse would never help)';
      return null;
    });
    await t('refine transfer math', () => {
      const r = transferResult({ refine: 10, stars: 1 }, { refine: 0, stars: 0 }); if (!(r.refine > 0)) return 'result is empty';
      const st = [1, 2, 3, 4, 5, 6].map((rb) => transferResult({ rarity: 0, refine: 0, stars: 10 }, { rarity: rb, refine: 0, stars: 0 }).stars).join(',');
      // worked out by hand from the game's Dec 14 code: ★10 is worth 65, ×0.5 then ÷2.5 per step to Uncommon/Rare, ÷4 to Epic
      return st === '3,2,0,0,0,0' ? null : `Common ★10 transfers as ★${st}, the game's Dec 14 rule gives 3,2,0,0,0,0`;
    });
    await t('game rules and commands', () => (GAME_RISK ? GAME_RISK : null));
    const res = { key, at: Date.now(), ok: ok.length, fails };
    lsSet('sfo.selfTest', res);
    SELF_FAIL = fails;
    const was = prev && prev.fails ? prev.fails.join('|') : '';
    if (fails.length) {
      const msg = `Self-test: ${fails.length} feature(s) broken after the update: ${fails.join(' · ')}. Tell Claude to fix the script.`;
      if (fails.join('|') !== was || !prev || prev.key !== key) { forgeLogAdd(msg); setTimeout(() => notify(msg), 600); }
    } else if (!prev || prev.key !== key) {
      // errors kept since the last self-test (the error log is for Claude to read and fix)
      const since = prev ? prev.at : 0, errs = lsGet(ERR_KEY, []).filter((x) => (x.last || x.t) > since);
      const errTxt = errs.length ? ` ${errs.reduce((a, x) => a + (x.n || 1), 0)} error(s) logged since the last check: ask Claude to read the error log.` : '';
      forgeLogAdd(`Self-test: all ${ok.length} checks passed (${LOADED_BUNDLE}, optimizer ${VERSION}).` + errTxt);
    }
    return res;
  }
  setTimeout(function st() { loadGame(() => {}).then(() => selfTest()).catch((e) => log('self-test', e)); setTimeout(st, 6 * 3600 * 1000); }, 120000);

  // ------------------------------------- isolated copy of the game formulas
  let GAME = null, GAME_LOADING = null;
  function loadGame(status) {
    if (GAME) return Promise.resolve(GAME);
    if (!GAME_LOADING) GAME_LOADING = loadGameImpl(status).catch((e) => { GAME_LOADING = null; throw e; });
    return GAME_LOADING;
  }
  async function loadGameImpl(status) {
    const script = document.querySelector('script[type="module"][src*="/assets/index-"]');
    if (!script) throw new Error("Couldn't find the game's main script.");
    status('Loading game formulas…');
    const getJs = async (u) => {
      const r = await fetch(u, { cache: 'no-cache' });
      const t = await r.text();
      return r.ok && !/^\s*</.test(t) ? t : null;
    };
    let src = script.src;
    let raw = await getJs(src);
    if (!raw) {
      // the page has the old code (cache) and the game was already updated: use the newest one,
      // which is the same one the server runs
      const html = await (await fetch('/?sfo=' + Date.now(), { cache: 'no-store' })).text();
      const m = html.match(/src="(\/assets\/index-[\w-]+\.js)"/);
      if (m) { src = new URL(m[1], location.href).href; raw = await getJs(src); }
    }
    if (!raw) throw new Error("Couldn't download the game code. Reload the page (F5) and try again.");
    try { await checkGameVersion(raw, src); } catch (e) { console.warn('[Optimizer] version check', e); }
    try { readUpdates(raw); } catch (e) { console.warn('[Optimizer] updates board', e); }
    LOADED_BUNDLE = src.split('/').pop();

    const pick = (re, what) => {
      const m = [...raw.matchAll(re)];
      if (m.length !== 1) throw new Error(`The game was updated and I couldn't find "${what}" (${m.length}). Update the script.`);
      return m[0];
    };
    const names = {
      // the only function of this shape (since 12/15 18h it's no longer followed by the {attack:1,aspd:…} weights)
      X5: pick(/function ([\w$]+)\(e,t\)\{return [\w$]+\(t,[\w$]+\(e,t\)\)\}/g, 'hero stats')[1],
      F: pick(/([\w$]+)=\{archer:\{id:`archer`/g, 'classes')[1],
      SK: pick(/([\w$]+)=\{golpe_pesado:\{id:`golpe_pesado`/g, 'skills')[1],
      SUM: pick(/([\w$]+)=\{matilha:`stone-wolf`/g, 'summons')[1],
      MAPS: pick(/([\w$]+)=\{soulforge:\{id:`soulforge`,name:`Soulforge`/g, 'maps')[1],
      MAPEL: pick(/([\w$]+)=\{campos_de_cinza:\[`fogo`,`terra`\]/g, 'map elements')[1],
      MON: pick(/([\w$]+)=\{brasinha:\{id:`brasinha`/g, 'monsters')[1],
      BEATS: pick(/([\w$]+)=\{fogo:\[`gelo`,`sombra`\],agua:/g, 'element table')[1],
    };
    names.UX = pick(/function ([\w$]+)\(e,t\)\{let n=[\w$]+\(e\),r=[\w$]+\[e\];if\(r\?\.setId\)/g, 'elevate (item)')[1];
    names.Cae = pick(/function ([\w$]+)\(e,t\)\{let n=[\w$]+\(e\.defId,t\),r=[\w$]+\(e\.defId\),i=n\?/g, 'elevate (cost)')[1];
    names.wae = pick(/function ([\w$]+)\(e,t\)\{let n=[\w$]+\(e\.defId,t\);if\(!n\)return null;let r=/g, 'elevate (result)')[1];
    { // optional: a map's raw material drops and the game's per-map renaming (maps 6+ have their own materials)
      const mr = [...raw.matchAll(/function ([\w$]+)\(e\)\{let t=new Set;for\(let n of [\w$]+\[e\]\?\.spawns\?\?\[\]\)for\(let e of [\w$]+\[n\.monster\]\?\.drops\?\?\[\]\)/g)];
      const mt = [...raw.matchAll(/function ([\w$]+)\(e,t\)\{let n=[\w$]+\[[\w$]+\(e\)\];if\(!n\)return t;/g)];
      if (mr.length === 1) names.mapRaw = mr[0][1];
      if (mt.length === 1) names.mapTr = mt[0][1];
    }
    names.lt = pick(/function [\w$]+\(e,t\)\{return Math\.max\(0,([\w$]+)\(e\)\)\*5\+t\}/g, 'map index')[1];
    names.jn = pick(/function ([\w$]+)\(e\)\{let t=[\w$]+\(e\),n=[\w$]+\(e\)\?\[t\.exclusive,\.\.\.t\.skills\]/g, 'hero skills')[1];
    names.tx = pick(/function ([\w$]+)\(e,t\)\{let n=[\w$]+\(e,t\),r=Math\.max\(1,Math\.round\(n\*/g, 'reforge (line range)')[1];
    // since 12/15 18h a 2nd argument: how many affixes are locked (×3 gold each, default 0 = none: what the optimizer does)
    names.lJ = pick(/function ([\w$]+)\(e(?:,t=0)?\)\{let [\w$]+=[\w$]+\[e\.defId\][^{}]{0,200}?return\{dust:Math\.round\(6\*/g, 'reforge (cost)')[1];
    names.Fn = pick(/function ([\w$]+)\(e\)\{let t=Math\.floor\(e\.baseLevel\/2\)\+2\*e\.rarity;/g, 'skill points')[1];
    // optional: the game's tactics clean-up (drops skills that aren't equipped); tactics fall back without it
    // the game's tactics clean-up (keeps only equipped skills in the order). Since the Dec 2026 update it takes
    // (hero, tactics set) with a default set; the older one-argument form is kept as a fallback.
    try { names.normTac = pick(/function ([\w$]+)\(e,t=[\w$]+\)\{let n=[\w$]+\(e\),r=[\w$]+\(e,t\),i=r\?[\w$]+\(e,r\):void 0,a=[\w$]+\(e\);if\(!i\)return\{\.\.\.n,skillOrder:/g, 'tactics')[1]; }
    catch (e) { try { names.normTac = pick(/function ([\w$]+)\(e\)\{let t=[\w$]+\(e\),n=e\.tactics,r=[\w$]+\(e\);if\(!n\)return\{\.\.\.t,skillOrder:/g, 'tactics')[1]; } catch (e2) { console.warn('[Optimizer]', e2.message); } }
    // optional (growth features): translator, fusion odds/costs, level transfer, trait inheritance, partner lists
    const opt = (re, what, f) => { try { f(pick(re, what)); } catch (e) { console.warn('[Optimizer]', e.message); } };
    // (Dec 15 shapes first; the older ones stay as fallbacks)
    opt(/function ([\w$]+)\(e,t\)\{(?:let n=[\w$]+\(\);if\(n===`pt`\)return [\w$]+\(e,t\);if\(!t\)return [\w$]+\(n,e\);|if\([\w$]+\(\)===`pt`\)return [\w$]+\(e,t\);if\(!t\)return [\w$]+\(e\);let n=[\w$]+\[e\])/g, 'translator', (m) => { names.tr = m[1]; });
    // hero odds, the Dec 2026 pity (each failure from Legendary up adds a little to the next try at that tier), pet odds, cost
    opt(/([\w$]+)=(\[[\d.,]+\]),(?:([\w$]+)=(\[[\d.e,-]+\]);function [\w$]+\(e,t=0\)\{[^}]*\}(?:const |var |let ))?[\w$]+=`runa_de_vinculo`,[\w$]+=e=>e\+1,(?:[\w$]+=\[[\d.e,]+\],)*([\w$]+)=(\[[\d.,]+\]);function ([\w$]+)\(e\)\{return ([\de]+)\*(?:(\d+)\*\*e|[\w$]+\((\d+),e\))\}/g, 'fusion odds', (m) => { names.fuseHero = m[2]; names.fusePity = m[4] || '[]'; names.fusePet = m[6]; names.fuseCost = m[7]; });
    opt(/([\w$]+)=([\w$]+)&&([\w$]+)\?([\w$]+)\(\2,\3\):null,([\w$]+)=\2&&\3\?([\w$]+)\(e,\2,\3\):null,([\w$]+)=\2\?([\w$]+)\(\2\):0[;,]/g, 'level transfer', (m) => { names.xferResult = m[4]; names.xferCheck = m[6]; names.xferCost = m[8]; });
    opt(/function ([\w$]+)\(e,t,n,r\)\{if\(!r\.length\)return null;(?:let i=([\w$]+)\(e,t\);if\(|if\(([\w$]+)\(e,t\),)r\.length>([\w$]+)\(t\)\)return/g, 'trait inheritance', (m) => { names.inherit = m[1]; names.traitsOf = m[2] || m[3]; names.inheritMax = m[4]; });
    opt(/(?:let n=([\w$]+)\[a\[e\]\.id\];if\(!n\|\|!([\w$]+)\(n,t,|([\w$]+)=Object\.fromEntries\(([\w$]+)\.map\(e=>\[e\.id,e\]\)\),[\w$]+=\4,[\w$]+=\{comum:\{name:`Comum`)/g, 'traits', (m) => { names.TRAITS = m[1] || m[3]; });
    opt(/function ([\w$]+)\(e,t\)\{return e\.roster\.filter\(e=>e\.uid!==t\.uid&&e\.rarity===t\.rarity\)\.sort/g, 'fusion partners', (m) => { names.heroPartners = m[1]; });
    // the Trait Altar: how likely each trait tier is per hero rarity, and the Souls a roll costs (the reroll tool's odds)
    opt(/function ([\w$]+)\(e\)\{return e>=3\?\{comum:/g, 'trait tiers', (m) => { names.traitTiers = m[1]; });
    opt(/pergaminho_de_traco\?\?0,[\w$]+=([\w$]+)\[t\.rarity\]/g, 'trait roll cost', (m) => { names.traitCost = m[1]; });
    // the Trait Seed's gold price for the 2nd trait, per hero rarity (Dec 17: Legendary 250M, Immortal 500M, Arcane+ 1B)
    opt(/[\w$]+=`semente_de_traco`,([\w$]+)=\[[\d.e,]+\]/g, 'trait seed cost', (m) => { names.seedCost = m[1]; });
    // (Dec 16 update: the owned-pet set is built once first, `let n=X(e);return e.pets.filter(e=>…&&!n.has(…`)
    opt(/function ([\w$]+)\(e,t\)\{(?:let n=[\w$]+\(e\);)?return e\.pets\.filter\(([\w$])=>\2\.uid!==t\.uid&&\2\.rarity===t\.rarity&&!/g, 'pet partners', (m) => { names.petPartners = m[1]; });
    opt(/label:([\w$]+)\[r\.speciesId\]\?\.name\?\?`pet`/g, 'pet species', (m) => { names.SPECIES = m[1]; });
    // what a pet gives at a rarity (farm bonuses; combat from Legendary)
    opt(/function ([\w$]+)\(e,t\)\{let n=[\w$]+\[e\],r=\{\};if\(!n\)return r;for\(let\[e,i\]of Object\.entries\(n\.util\)\)/g, 'pet bonuses', (m) => { names.petStats = m[1]; });
    // Expeditions (Dec 18): the game's own preview (power vs the recommended power, odds, rewards), slots, open
    // missions, and the Outpost's unspent points and upgrade tracks
    opt(/function ([\w$]+)\(e,t\)\{if\(![\w$]+\(e\)\)return`Vença o Boss do mapa 5 para abrir as expedições`;/g, 'expedition preview', (m) => { names.expPrev = m[1]; });
    opt(/function ([\w$]+)\(e\)\{let t=[\w$]+\.filter\(t=>[\w$]+\(e,t\)\)\.length;return t\?t\+ \+!!e\.vip:0\}/g, 'expedition slots', (m) => { names.expSlots = m[1]; });
    opt(/([\w$]+)=e=>[\w$]+\(e\)\?[\w$]+\.filter\(\(t,n\)=>[\w$]+\(e,n\)\):\[\]/g, 'expedition missions', (m) => { names.expMissions = m[1]; });
    opt(/([\w$]+)=e=>\{let t=e\.expeditions;return t\?Math\.max\(0,t\.postLevel-([\w$]+)\.reduce/g, 'outpost points', (m) => { names.expPts = m[1]; names.expTracks = m[2]; });
    const mReq = pick(/function ([\w$]+)\(e,t\)\{let n=([\w$]+)\[t\.defId\];return n\?e\.baseLevel<n\.reqLevel/g, 'item requirements');
    names.req = mReq[1]; names.B = mReq[2];

    const code = 'window.__sfEval=(s)=>eval(s);' + raw.split('import.meta.url').join(JSON.stringify(src));
    const fr = document.createElement('iframe');
    fr.style.display = 'none';
    fr.setAttribute('aria-hidden', 'true');
    document.body.appendChild(fr);
    const w = fr.contentWindow;
    // no simulation, server, sound or service worker in the copy
    w.Worker = class extends w.EventTarget { postMessage() {} terminate() {} start() {} };
    w.WebSocket = class { send() {} close() {} };
    w.Audio = class { play() { return Promise.resolve(); } pause() {} addEventListener() {} };
    try {
      Object.defineProperty(w.navigator, 'serviceWorker', {
        value: { register: () => new Promise(() => {}), addEventListener() {}, ready: new Promise(() => {}) },
      });
    } catch (_) { /* ignore */ }
    w.addEventListener('error', (e) => e.preventDefault());
    w.addEventListener('unhandledrejection', (e) => e.preventDefault());
    const url = w.URL.createObjectURL(new w.Blob([code], { type: 'text/javascript' }));
    const s = w.document.createElement('script');
    s.type = 'module';
    s.src = url;
    await new Promise((res, rej) => {
      s.onload = res;
      s.onerror = () => rej(new Error('Failed to load the game copy.'));
      w.document.head.appendChild(s);
    });
    for (let i = 0; i < 50 && !w.__sfEval; i++) await sleep(100);
    const ev = w.__sfEval;
    if (!ev) throw new Error("The game copy didn't expose its functions.");
    // rarity names: found by their contents (the list was renamed Ne → Ir by 12/15, and Ne became a number list)
    let Ne = null;
    try { const mNe = raw.match(/([\w$]+)=\[`Comum`,`Raro`,`[^`]+`,`Lend[^`]*`,`Imortal`/); if (mNe) Ne = ev(mNe[1]); } catch (_) { /* labels only */ }
    if (!Array.isArray(Ne) || !Ne.every((x) => typeof x === 'string')) Ne = ['Common', 'Rare', 'Epic', 'Legendary', 'Immortal', 'Arcane', 'Divine'];
    GAME = {
      X5: ev(names.X5), req: ev(names.req), B: ev(names.B), F: ev(names.F), SK: ev(names.SK), SUM: ev(names.SUM), Ne,
      MAPS: ev(names.MAPS), MAPEL: ev(names.MAPEL), MON: ev(names.MON), BEATS: ev(names.BEATS),
      jn: ev(names.jn), Fn: ev(names.Fn),
      UX: ev(names.UX), Cae: ev(names.Cae), wae: ev(names.wae), lt: ev(names.lt), tx: ev(names.tx), lJ: ev(names.lJ),
      mapRaw: names.mapRaw ? ev(names.mapRaw) : null, mapTr: names.mapTr ? ev(names.mapTr) : null,
      normTac: names.normTac ? ev(names.normTac) : null,
    };
    // optional growth hooks (each one can be missing after a game update; its feature then just hides)
    for (const k of ['tr', 'fuseHero', 'fusePity', 'fusePet', 'fuseCost', 'xferResult', 'xferCheck', 'xferCost', 'inherit', 'traitsOf', 'inheritMax', 'TRAITS', 'heroPartners', 'petPartners', 'SPECIES', 'petStats', 'traitTiers', 'traitCost', 'seedCost', 'expPrev', 'expSlots', 'expMissions', 'expPts', 'expTracks']) {
      if (names[k]) { try { GAME[k] = ev(names[k]); } catch (e) { console.warn('[Optimizer] hook', k, e.message); } }
    }
    log('formulas loaded', src, names);
    return GAME;
  }

  // <score-core> (lines down to </score-core> also run in the scoring workers: same source, pure functions only;
  // what they read from outside is CFG, GAME, SLOTS, LS, MOVE_E/isMelee/moveE, log, lsGet, store and yieldNow)
  // ---------------------------------------------- monster elements
  // the game's elemental advantage: strong ×1.3, weak ×0.75
  // (a lookup table per game version: the planner asks this millions of times; same answers as the array scan)
  let ELEM_T = null, ELEM_B = null;
  const elemVsRaw = (atk, def) => {
    const B = GAME.BEATS;
    if (!atk || !def || !B[atk] || !B[def]) return 1;
    return B[atk].includes(def) ? 1.3 : B[def].includes(atk) ? 0.75 : 1;
  };
  const elemVs = (atk, def) => {
    if (ELEM_B !== GAME.BEATS) { ELEM_B = GAME.BEATS; ELEM_T = new Map(); }
    let r = ELEM_T.get(atk); if (!r) { r = new Map(); ELEM_T.set(atk, r); }
    let v = r.get(def); if (v === undefined) { v = elemVsRaw(atk, def); r.set(def, v); }
    return v;
  };
  /** Mix of elements you face on the map: 75% the map's element, 25% the monster's own. */
  function monsterMix(mapId, focus) {
    const map = GAME.MAPS[mapId], mapEl = GAME.MAPEL[mapId] || [], mix = new Map();
    const add = (el, w) => { if (el) mix.set(el, (mix.get(el) || 0) + w); };
    if (!map || !map.spawns) return [];
    if (focus === 'chefe' && map.fieldBoss) {
      const be = GAME.MON[map.fieldBoss] && GAME.MON[map.fieldBoss].element;
      add(mapEl.length ? (be && mapEl.includes(be) ? be : mapEl[0]) : be, 1);
    } else {
      const tot = map.spawns.reduce((a, s) => a + s.count, 0) || 1;
      for (const s of map.spawns) {
        const w = s.count / tot, own = GAME.MON[s.monster] && GAME.MON[s.monster].element;
        if (!mapEl.length) { add(own, w); continue; }
        const split = mapEl.length === 1 ? [1] : [2 / 3, 1 / 3];
        mapEl.forEach((el, k) => add(el, w * 0.75 * split[k]));
        add(own, w * 0.25);
      }
    }
    const tot = [...mix.values()].reduce((a, b) => a + b, 0) || 1;
    return [...mix].map(([el, w]) => ({ el, w: w / tot }));
  }
  const vsMix = (el, mix) => (mix.length ? mix.reduce((a, m) => a + m.w * elemVs(el, m.el), 0) : 1);

  // monster HP/DEF at the stage level (formula from the game's worker, outside dungeons)
  const xeF = (s, t) => { let n = 1; for (let r = 0; r < s; r++) n *= 1 + t * Math.max(0.2, 0.6 ** r); return n; };
  function monStats(base, L) {
    const a = Math.max(0, L - 1), i = Math.max(0, base.level - 1), s = Math.floor(a / 5);
    return { hp: base.hp * 1.075 ** a / 1.09 ** i * xeF(s, 2) * 0.62 ** Math.max(0, s - 9), def: (base.def || 0) * 1.05 ** (L - base.level) };
  }
  /** Monsters the party faces: [{ w, el, hp, def }] (boss: infinite HP, no overkill damage). */
  function monsterPool(mapId, focus, level) {
    const map = GAME.MAPS[mapId], mapEl = GAME.MAPEL[mapId] || [], out = [];
    if (!map || !map.spawns || !map.spawns.length) return out;
    const lvlOf = (b) => level || b.level;
    if (focus === 'chefe' && map.fieldBoss && GAME.MON[map.fieldBoss]) {
      const b = GAME.MON[map.fieldBoss];
      const el = mapEl.length ? (b.element && mapEl.includes(b.element) ? b.element : mapEl[0]) : b.element;
      out.push({ w: 1, el, hp: Infinity, def: monStats(b, lvlOf(b)).def });
      return out;
    }
    const tot = map.spawns.reduce((a, s) => a + s.count, 0) || 1;
    for (const s of map.spawns) {
      const b = GAME.MON[s.monster]; if (!b) continue;
      const w = s.count / tot, ms = monStats(b, lvlOf(b));
      if (!mapEl.length) { out.push({ w, el: b.element, ...ms }); continue; }
      const split = mapEl.length === 1 ? [1] : [2 / 3, 1 / 3];
      mapEl.forEach((el, k) => out.push({ w: w * 0.75 * split[k], el, ...ms }));
      out.push({ w: w * 0.25, el: b.element, ...ms });
    }
    return out;
  }
  // damage that actually counts: the part of a hit above the monster's remaining HP is wasted
  const effHit = (x, hp) => (hp === Infinity ? x : hp / Math.max(1, hp / Math.max(1e-6, x) + 0.5));
  /** Average effective damage of a raw hit `raw` (before the target's DEF/element) against the pool. */
  function vsPool(raw, el, pool, crit, critMul, guaranteed) {
    if (!pool.length) return raw * (guaranteed ? critMul : 1 + crit * (critMul - 1));
    let s = 0;
    for (const m of pool) {
      const x = raw * 100 / (100 + m.def) * elemVs(el, m.el);
      s += m.w * (guaranteed ? effHit(x * critMul, m.hp) : (1 - crit) * effHit(x, m.hp) + crit * effHit(x * critMul, m.hp));
    }
    return s;
  }
  /** How much of the monsters' damage the hero actually takes, by element (advantage + resistance). */
  const intakeMul = (st, hero, mix) => (mix.length ? mix.reduce((a, m) =>
    a + m.w * elemVs(m.el, hero.element) * (1 - Math.min(0.75, (st.fx && st.fx.elemRes && st.fx.elemRes[m.el]) || 0)), 0) : 1);

  // ------------------------------------------------- combat model
  /**
   * Steady-state combat cycle: how much damage/s, heal/s and survival the hero has.
   * ctx: { atkMul, aoeTargets, refInc (reference raw damage/s), nHeroes }
   */
  function model(st, hero, ctx) {
    const { SK, SUM } = GAME;
    const fx = st.fx || {}, tr = st.tr || {};
    const crit = Math.min(1, st.crit || 0);
    const critMul = 1.5 + (fx.critDmg || 0);
    const wEl = hero.equipment.weapon && hero.equipment.weapon.element;
    const syn = wEl && wEl === hero.element ? 1.12 : 1; // weapon of the same element as the hero
    const elemBonus = (el) => (1 + ((el && fx.elemDmg && fx.elemDmg[el]) || 0)) * syn;
    const dmgMul = st.dmgMul || 1;
    const A = (magic) => (magic ? st.matk : st.atk) * ctx.atkMul;
    // hit against the stage's monsters: DEF, element advantage, crit and overkill
    const hit = (raw, el, guaranteed) => vsPool(raw * elemBonus(el), el, ctx.pool, crit, critMul, guaranteed);

    // basic attack
    const interval = Math.max(2, Math.round(10 / st.aspd)) / 10;
    const basicHit = hit(A(st.magic) * (st.basicMul ?? 1) * dmgMul, wEl, false) * (1 + Math.min(0.6, fx.extraHit || 0));

    // loadout skills (Aegis: every heal also gives a shield worth that share of it, absorbing like more healing)
    const shield = 1 + Math.min(1, fx.healShield || 0);
    const skills = [];
    for (const id of st.loadout || []) {
      const c = SK[id], lv = (st.skills && st.skills[id]) || 0;
      if (!c || lv <= 0 || c.kind === 'passive') continue;
      const pow = (c.power ? c.power[0] + c.power[1] * (lv - 1) : 0) * (c.exclusive ? 1 + (st.exclusivePct || 0) : 1);
      const cost = Math.max(0, Math.round(c.sp * (1 + (tr.spCost || 0))));
      const cd = Math.max(0.1, c.cooldown * (1 - (fx.cdr || 0)) * (1 - (st.cdr || 0)));
      const sk = { id, name: c.name, cost, cd, dmg: 0, heal: 0, selfHeal: 0, summon: SUM[id] || null, hits: c.hits || 1 };
      if (c.kind === 'damage' || c.kind === 'multi' || c.kind === 'aoe') {
        const targets = c.kind === 'aoe' ? ctx.aoeTargets : 1;
        if (targets <= 0) continue; // area needs 2+ enemies: not cast
        const summon = !!SUM[id];
        const raw = A(c.magic) * pow * (st.skillMul ?? 1) * dmgMul * (summon ? 1 + (st.summonPct || 0) : 1 + (tr.skillDmgPct || 0));
        sk.dmg = hit(raw, c.element, !!c.guaranteedCrit && !summon) * (c.hits || 1) * targets * (summon ? CFG.summonEff : 1);
      } else if (c.kind === 'selfheal') {
        sk.selfHeal = (pow + st.maxHp * 0.05) * (1 + (st.healPct || 0)) * shield;
      } else if (c.kind === 'heal' || c.kind === 'groupheal') {
        sk.heal = (st.matk * pow + 10) * (1 + (st.healPct || 0)) * shield * (c.kind === 'groupheal' ? ctx.nHeroes : 1);
      } else if (c.kind !== 'taunt' && c.kind !== 'buff') continue;
      skills.push(sk);
    }

    // steady state: SP and time split between skills (priority = loadout order) and basics
    const spPerBasic = st.spPerBasic || 0;
    let basicRate = 1 / interval;
    for (let it = 0; it < 8; it++) {
      let sp = (st.spRegen || 0) + spPerBasic * basicRate;
      let castFrac = 0;
      const summonLeft = {}; // hits/s each summon can still deliver
      for (const sk of skills) {
        let maxRate = 1 / sk.cd;
        if (sk.summon) {
          const left = summonLeft[sk.summon] ?? 1 / CFG.summonHitS;
          maxRate = Math.min(maxRate, Math.max(0, left) / sk.hits);
        }
        sk.rate = sk.cost > 0 ? Math.max(0, Math.min(maxRate, sp / sk.cost)) : maxRate;
        if (sk.summon) summonLeft[sk.summon] = (summonLeft[sk.summon] ?? 1 / CFG.summonHitS) - sk.rate * sk.hits;
        sp -= sk.rate * sk.cost;
        castFrac += sk.rate * CFG.castTimeS;
      }
      if (castFrac > 0.95) { const k = 0.95 / castFrac; skills.forEach((s) => { s.rate *= k; }); castFrac = 0.95; }
      basicRate = (1 - castFrac) / interval;
    }
    const basicDps = basicRate * basicHit;
    let dps = basicDps, heal = 0, selfHeal = 0;
    const parts = [{ name: 'Basic', dps: basicDps }];
    for (const sk of skills) {
      if (sk.dmg) { dps += sk.rate * sk.dmg; parts.push({ name: sk.name, dps: sk.rate * sk.dmg }); }
      heal += sk.rate * sk.heal;
      selfHeal += sk.rate * sk.selfHeal;
    }

    // survival
    const ev = Math.min(0.75, st.evade || 0);
    // 1 HP is worth this much raw monster damage (DEF, evasion, element and resistance)
    const mit = (100 + (st.def || 0)) / 100 / (1 - ev) / Math.max(0.05, intakeMul(st, hero, ctx.mix)) / (1 - Math.min(0.6, ctx.guard || 0));
    const ehp = st.maxHp * mit;
    const thorns = (fx.thorns || 0) * (ctx.refInc / mit);
    dps += thorns;
    if (thorns) parts.push({ name: 'Thorns', dps: thorns });
    const sustain = st.maxHp * (st.hpRegen || 0) + Math.min(0.3, fx.lifesteal || 0) * dps + selfHeal;
    const net = Math.max(ctx.refInc * 0.05, ctx.refInc - sustain * mit);
    const surv = ehp / net;

    // raw toughness (HP, DEF, evasion; no sustain) against the reference: 1 = as tough as the reference gear
    const tough = ehp / Math.max(1e-9, ctx.refInc * CFG.survHorizonS);
    return { dps: Math.max(1e-6, dps), heal, surv, ehp, tough, sustain, parts, hunt: !!ctx.hunt, sp: { regen: st.spRegen || 0, perBasic: spPerBasic } };
  }

  function teamScore(rs, role) {
    let dmg = 0, s = 0;
    const healed = role.includes('heal');
    rs.forEach((r, i) => {
      dmg += r.m.dps;
      if (role[i] === 'off') return;
      const cap = (healed ? CFG.survCapHealed : CFG.survCap)[role[i]];
      const w = (healed ? CFG.survWeightHealed : CFG.survWeight)[role[i]] ?? CFG.survWeight[role[i]] ?? 0.1;
      // measured against the cap (0 = safe), so lineups with and without a healer compare fairly
      // above the cap, sustain (lifesteal, regen) is worth nothing more, but raw toughness (HP, DEF, evasion) always
      // counts on its own (CFG.toughW): your rule (Dec 17), even +5-7% ATK must not cost 20% HP and 16% DEF
      s += cap ? w * Math.log(Math.max(1e-6, Math.min(cap, r.m.surv) / cap)) + CFG.toughW * Math.log(Math.max(1e-6, r.m.tough || 1))
        : w * Math.log(Math.max(1e-6, r.m.surv));
      if (role[i] === 'heal') s += CFG.healWeight * Math.log(1 + r.m.heal);
    });
    // while hunting, the party's XP and drop bonuses (the game takes the best hero's, not a sum) count too:
    // +x% XP is +x% XP/h outright; drops weigh like chests do in the travel plan
    if (rs.length && rs[0].m.hunt) {
      const xp = Math.max(0, ...rs.map((r) => (r.st.fx && r.st.fx.xp) || 0));
      const drop = Math.min(1, Math.max(0, ...rs.map((r) => r.st.dropBonus || 0)));
      s += Math.log(1 + xp) + CFG.dropWeight * Math.log(1 + drop);
      // move speed, at its measured worth for this account (calibrateMove): walking time between kills. Same log
      // units as damage, so faster heroes only win when the XP/h they add beats the damage (kill speed) they cost
      if (MOVE_E) s += rs.reduce((a, r) => a + moveE(r.st) * Math.log(Math.max(0.1, r.st.move || 1)), 0);
    }
    return s + Math.log(Math.max(1e-6, dmg));
  }
  /** Party-wide combat context from everyone's stats: the group ATK passive plus buff skills (party ATK, or damage
   *  taken cut by a guard buff), as the game casts them: again as soon as one ends, if the cooldown allows.
   *  "Buff strength and duration" scales both. The same buff from two heroes doesn't stack. */
  function teamCtx(sts) {
    const { SK } = GAME, best = new Map();
    for (const st of sts) {
      const fx = st.fx || {}, e = 1 + (fx.buffPct || 0);
      for (const id of st.loadout || []) {
        const c = SK[id], lv = (st.skills && st.skills[id]) || 0;
        if (!c || lv <= 0 || c.kind !== 'buff') continue;
        const pow = (c.power ? c.power[0] + c.power[1] * (lv - 1) : 0) * (c.exclusive ? 1 + (st.exclusivePct || 0) : 1);
        const cd = Math.max(0.1, c.cooldown * (1 - (fx.cdr || 0)) * (1 - (st.cdr || 0)));
        const up = Math.min(1, ((c.duration ?? 30) * e) / cd);
        const v = c.guardBuff ? { atk: 0, guard: Math.min(0.6, pow * e) * up } : { atk: pow * e * up, guard: 0 };
        const o = best.get(id);
        if (!o || v.atk + v.guard > o.atk + o.guard) best.set(id, v);
      }
    }
    let atk = 0, guard = 0;
    for (const v of best.values()) { atk += v.atk; guard = 1 - (1 - guard) * (1 - v.guard); }
    return { atkMul: 1 + Math.max(0, ...sts.map((s) => s.groupAtk || 0)) + atk, guard };
  }

  // ------------------------------------------------------------ roles
  const loadRoles = () => lsGet(LS.roles, {});
  const roleOf = (hero, roles) => roles[hero.uid] || (hero.classId === 'knight' ? 'tank' : hero.classId === 'healer' ? 'heal' : 'dps');
  // custom party roles (Party tab): 3 slots, each Auto / DPS / Tank / Healer. All Auto = no rule.
  const TPL_KEY = 'sfo.partyTemplate', TPL_NAME = { any: 'Auto', dps: 'DPS', tank: 'Tank', heal: 'Healer' };
  const partyTemplate = () => { const t = lsGet(TPL_KEY, null); return Array.isArray(t) && t.some((x) => x !== 'any') ? t : null; };
  const tplNeed = (tpl, size) => { const n = {}; for (const r of tpl.slice(0, size)) if (r !== 'any') n[r] = (n[r] || 0) + 1; return n; };
  /** Does this lineup have every role the template asks for? (Auto slots take anyone.) */
  const fitsTemplate = (heroes, roles, tpl = partyTemplate()) => {
    if (!tpl) return true;
    const have = {}; for (const h of heroes) { const r = roleOf(h, roles); have[r] = (have[r] || 0) + 1; }
    return Object.entries(tplNeed(tpl, heroes.length)).every(([r, n]) => (have[r] || 0) >= n);
  };

  // ----------------------------------------------------------- optimizer
  // The gear and skill searches are generators: optimize() / optimizeSkills() run them straight through, while the
  // …Async versions pause every SLICE_MS so the page keeps answering clicks (same search, same answer either way).
  const SLICE_MS = 12, NO_CLK = { end: Infinity };
  const runGen = (g) => { let r; do r = g.next(); while (!r.done); return r.value; };
  async function runGenAsync(make) {
    const clk = { end: 0 }, g = make(clk);
    for (;;) { clk.end = performance.now() + SLICE_MS; const r = g.next(); if (r.done) return r.value; await yieldNow(); }
  }
  const late = (clk) => clk.end !== Infinity && performance.now() > clk.end;
  // memo (optional): a Map shared by searches on the same virtual save (a lineup's two gear passes), see stOf()
  const optimize = (save, roles, focus, refOverride, memo) => runGen(optimizeGen(NO_CLK, save, roles, focus, refOverride, memo));
  const optimizeAsync = (save, roles, focus, refOverride, memo) => runGenAsync((clk) => optimizeGen(clk, save, roles, focus, refOverride, memo));
  function* optimizeGen(clk, save, roles, focus, refOverride, statMemo) {
    const { X5, req, B } = GAME;
    const H = save.heroes;
    const role = H.map((h) => roleOf(h, roles));
    const active = H.map((h, i) => role[i] !== 'off');

    const eq = H.map((h) => ({ ...h.equipment })); // current assignment (mutable)
    const copies = H.map((h, i) => ({ ...h, equipment: eq[i] }));
    const saveCopy = { ...save, heroes: copies };
    // a hero's stats depend only on that hero (and the account, fixed here), never on the others' gear: within one
    // search the same items on the same hero give the same stats, so each set of items is worked out once (the game's
    // stat function was 65% of the planner's time, mostly repeating tries). Keyed by the item objects themselves.
    // The same stat object also lets evalAll() reuse the combat model. Results are identical (self-test 'stat cache').
    // A shared memo (same virtual save, same item objects) also keys the hero's uid and skill points, the only hero
    // field that changes between a lineup's two passes.
    const x5memo = statMemo || new Map();
    const dupKeys = new WeakMap(); // an item's content without its uid (two bag copies of the same item share it)
    const dupKey = (it) => { let k = dupKeys.get(it); if (k == null) { k = JSON.stringify({ ...it, uid: 0 }); dupKeys.set(it, k); } return k; };
    if (!x5memo.oid) { const w = new WeakMap(); let n = 0; x5memo.oid = (o) => { if (!o) return 0; let v = w.get(o); if (!v) { v = ++n; w.set(o, v); } return v; }; }
    const oid = x5memo.oid;
    const hk = H.map((h) => h.uid + '|' + JSON.stringify(h.skillPts || {}) + '|' + Object.keys(h).length);
    const stOf = (i) => {
      if (!CFG.statCache) return X5(saveCopy, copies[i]);
      const e = eq[i]; let k = hk[i]; for (const s of SLOTS) k += ',' + oid(e[s]);
      let v = x5memo.get(k); if (!v) { v = X5(saveCopy, copies[i]); x5memo.set(k, v); }
      return v;
    };
    const stats = H.map((_, i) => stOf(i));

    const mix = monsterMix(save.mapId, focus);
    const stg = (store() && store().getState().stage) || {};
    const level = stg.mapId === save.mapId ? stg.level : null;
    const mpool = monsterPool(save.mapId, focus, level);
    // reference damage for survival: the current gear lasts CFG.survHorizonS
    // (refOverride: same reference from another save, to compare virtual saves with the real one)
    const refInc = refOverride || stats.map((st, i) => st.maxHp * (100 + (st.def || 0)) / 100 / (1 - Math.min(0.75, st.evade || 0))
      / Math.max(0.05, intakeMul(st, copies[i], mix)) / CFG.survHorizonS);
    const aoeTargets = CFG.aoeTargets[focus] ?? 3;
    // the party context once per try (it was worked out again for every hero), and a hero whose stats and party
    // context didn't change keeps its last result (model() depends only on those, and on gear that comes with new stats)
    const memo = [];
    const evalAll = (sts) => {
      const tc = teamCtx(sts);
      return sts.map((st, i) => {
        const c = memo[i];
        if (c && c.st === st && c.a === tc.atkMul && c.g === tc.guard) return { st, m: c.m };
        const m = model(st, copies[i], { ...tc, hunt: focus !== 'chefe', aoeTargets, refInc: refInc[i], nHeroes: H.length, mix, pool: mpool });
        memo[i] = { st, a: tc.atkMul, g: tc.guard, m };
        return { st, m };
      });
    };
    const total = (rs) => teamScore(rs, role);

    // available items: bag + equipped on active heroes
    const pool = [];
    for (const it of save.bag) {
      const d = B[it.defId];
      if (d && SLOTS.includes(d.slot)) pool.push(it);
    }
    H.forEach((h, i) => { if (active[i]) for (const s of SLOTS) if (eq[i][s]) pool.push(eq[i][s]); });

    const holder = (uid) => { // index of the hero holding the item, or -1 (bag)
      for (let i = 0; i < H.length; i++) for (const s of SLOTS) if (eq[i][s] && eq[i][s].uid === uid) return i;
      return -1;
    };
    // (Attachment only stops the game's own "Equip best" from changing the weapon; a piece equipped by hand, as the
    // optimizer does, goes on as usual, so that hero's weapon isn't frozen here: checked in the game's code Dec 16)
    const locked = (i) => !active[i];
    const canUse = (i, item) => !req(H[i], item);

    const before = evalAll(stats);
    let cur = before, curTotal = total(before);
    let evals = 0;
    // Sets: the bonus only shows up with 2+ items of the same set, so swapping one item at a time can't
    // see it. For each hero and each set, tries equipping combinations of 2+ items together (from the bag or already his).
    const setPass = function* () {
      let any = false;
      for (let i = 0; i < H.length; i++) {
        if (!active[i]) continue;
        const bySet = new Map();
        for (const c of pool) {
          const d = B[c.defId];
          if (!d || !d.setId || !SLOTS.includes(d.slot) || locked(i, d.slot) || !canUse(i, c)) continue;
          const j = holder(c.uid);
          if (j >= 0 && j !== i) continue;
          const m = bySet.get(d.setId) || {};
          const o = m[d.slot];
          const key = (x) => (x.rarity || 0) * 100 + (x.refine || 0) * 3 + (x.stars || 0);
          if (!o || key(c) > key(o)) m[d.slot] = c;
          bySet.set(d.setId, m);
        }
        for (const m of bySet.values()) {
          const slots = Object.keys(m);
          if (slots.length < 2) continue;
          let best = null;
          for (let mask = 1; mask < (1 << slots.length); mask++) {
            const pick = slots.filter((_, b) => mask & (1 << b));
            if (pick.length < 2 || pick.every((sl) => eq[i][sl] && eq[i][sl].uid === m[sl].uid)) continue;
            const old = {};
            for (const sl of pick) { old[sl] = eq[i][sl]; eq[i][sl] = m[sl]; }
            const sts = cur.map((r) => r.st);
            sts[i] = stOf(i);
            evals++;
            const rs = evalAll(sts), t = total(rs);
            for (const sl of pick) { if (old[sl]) eq[i][sl] = old[sl]; else delete eq[i][sl]; }
            if (t - curTotal > CFG.minGain && (!best || t > best.t)) best = { pick, t, rs };
            if (late(clk)) yield;
          }
          if (best) { for (const sl of best.pick) eq[i][sl] = m[sl]; cur = best.rs; curTotal = best.t; any = true; }
        }
      }
      return any;
    };
    for (let round = 0; round < 3; round++) {
    for (let pass = 0; pass < CFG.maxPasses; pass++) {
      let improved = false;
      for (let i = 0; i < H.length; i++) {
        for (const slot of SLOTS) {
          if (locked(i, slot)) continue;
          const mine = eq[i][slot];
          let best = null;
          const tried = CFG.statCache ? new Set() : null; // bag copies already tried here (see dupKey)
          for (const cand of pool) {
            if (B[cand.defId].slot !== slot || (mine && cand.uid === mine.uid) || !canUse(i, cand)) continue;
            const j = holder(cand.uid);
            if (j >= 0 && (!CFG.moveBetweenHeroes || locked(j, slot))) continue;
            // an exact copy of a bag item already tried gives the very same score, and only a strictly better try
            // replaces the best one, so the copy can never be picked: skipped (identical plan, ~14% fewer tries)
            if (tried && j < 0) { const dk = dupKey(cand); if (tried.has(dk)) continue; tried.add(dk); }
            // apply tentatively
            eq[i][slot] = cand;
            let giveBack;
            if (j >= 0) {
              giveBack = mine && canUse(j, mine) ? mine : undefined;
              if (giveBack) eq[j][slot] = giveBack; else delete eq[j][slot];
            }
            const sts = cur.map((r) => r.st);
            sts[i] = stOf(i);
            if (j >= 0) sts[j] = stOf(j);
            evals += j >= 0 ? 2 : 1;
            const rs = evalAll(sts);
            const t = total(rs);
            // undo
            if (mine) eq[i][slot] = mine; else delete eq[i][slot];
            if (j >= 0) eq[j][slot] = cand;
            if (t - curTotal > CFG.minGain && (!best || t > best.t)) best = { cand, j, t, rs, giveBack };
            if (late(clk)) yield;
          }
          if (best) {
            eq[i][slot] = best.cand;
            if (best.j >= 0) { if (best.giveBack) eq[best.j][slot] = best.giveBack; else delete eq[best.j][slot]; }
            cur = best.rs; curTotal = best.t;
            improved = true;
          }
        }
      }
      if (!improved) break;
    }
    if (!(yield* setPass())) break;
    }

    const changes = [];
    H.forEach((h, i) => {
      for (const slot of SLOTS) {
        const a = h.equipment[slot], b = eq[i][slot];
        if ((a && a.uid) === (b && b.uid)) continue;
        let from = 'bag';
        if (b) {
          const k = H.findIndex((x) => SLOTS.some((s) => x.equipment[s] && x.equipment[s].uid === b.uid));
          if (k >= 0) from = H[k].name;
        }
        changes.push({ hero: i, slot, from: a || null, to: b || null, source: from });
      }
    });
    return { role, focus, mix, mapId: save.mapId, refInc, before, after: cur, gain: curTotal - total(before), changes, evals, final: eq.map((e) => ({ ...e })) };
  }

  // ------------------------------------------------- skill points
  // the game's reset cost: 3000 × 1.055^(level−1) gold
  const resetCost = (h) => Math.round(3000 * 1.055 ** Math.max(0, h.baseLevel - 1));
  const cleanPts = (p) => Object.fromEntries(Object.entries(p).filter(([, v]) => v > 0));
  /**
   * For each hero: where to spend the free points (no cost) and whether it's worth resetting and
   * redistributing everything (costs gold). Uses the same objective as the gear, with the final gear.
   */
  const optimizeSkills = (save, roles, focus, finalEq, noReset) => runGen(optimizeSkillsGen(NO_CLK, save, roles, focus, finalEq, noReset));
  const optimizeSkillsAsync = (save, roles, focus, finalEq, noReset) => runGenAsync((clk) => optimizeSkillsGen(clk, save, roles, focus, finalEq, noReset));
  function* optimizeSkillsGen(clk, save, roles, focus, finalEq, noReset) { // noReset: skip the paid-reset plan (same free-point result)
    const { X5, SK, jn, Fn } = GAME;
    const H = save.heroes;
    const role = H.map((h) => roleOf(h, roles));
    const copies = H.map((h, i) => ({ ...h, equipment: { ...((finalEq && finalEq[i]) || h.equipment) }, skillPts: { ...(h.skillPts || {}) } }));
    const saveCopy = { ...save, heroes: copies };
    const mix = monsterMix(save.mapId, focus);
    const stg = (store() && store().getState().stage) || {};
    const mpool = monsterPool(save.mapId, focus, stg.mapId === save.mapId ? stg.level : null);
    const st0 = copies.map((h) => X5(saveCopy, h));
    const refInc = st0.map((st, i) => st.maxHp * (100 + (st.def || 0)) / 100 / (1 - Math.min(0.75, st.evade || 0))
      / Math.max(0.05, intakeMul(st, copies[i], mix)) / CFG.survHorizonS);
    const aoeTargets = CFG.aoeTargets[focus] ?? 2;
    // only hero `who`'s points change while it's being planned: the game's stats for a hero read that hero alone
    // (plus party traits, classes and pets, which don't change here), so everyone else's stats are worked out once
    // per hero instead of on every try, and their result is reused while the party context stays the same
    let who = -1, fixed = null;
    const memo = [];
    const evalAll = () => {
      const sts = fixed.slice(); sts[who] = X5(saveCopy, copies[who]);
      const tc = teamCtx(sts), hunt = focus !== 'chefe';
      return sts.map((st, i) => {
        const c = memo[i];
        if (i !== who && c && c.st === st && c.a === tc.atkMul && c.g === tc.guard) return { st, m: c.m };
        const m = model(st, copies[i], { ...tc, hunt, aoeTargets, refInc: refInc[i], nHeroes: H.length, mix, pool: mpool });
        memo[i] = { st, a: tc.atkMul, g: tc.guard, m };
        return { st, m };
      });
    };
    const out = [];
    for (let i = 0; i < H.length; i++) {
      const h = H[i];
      if (role[i] === 'off') continue;
      const ids = jn(h).filter((s) => SK[s] && SK[s].maxLevel > 1);
      if (!ids.length) continue;
      who = i; fixed = copies.map((c) => X5(saveCopy, c));
      const cur = { ...copies[i].skillPts };
      const cap = (s) => SK[s].maxLevel - 1;
      const total = Fn(h);
      const spent = ids.reduce((a, s) => a + (cur[s] || 0), 0);
      const free = Math.max(0, total - spent);
      const run = (p) => { copies[i].skillPts = p; const rs = evalAll(); return { t: teamScore(rs, role), rs }; };
      const greedy = function* (start, n) {
        let p = { ...start };
        for (let k = 0; k < n; k++) {
          let best = null;
          for (const s of ids) {
            if ((p[s] || 0) >= cap(s)) continue;
            const q = { ...p, [s]: (p[s] || 0) + 1 };
            const r = run(q);
            if (!best || r.t > best.t) best = { t: r.t, q };
            if (late(clk)) yield;
          }
          if (!best) break;
          p = best.q;
        }
        return p;
      };
      // move 1 point from one skill to another until it stops improving
      const polish = function* (p) {
        let t = run(p).t;
        for (let it = 0; it < 300; it++) {
          let best = null;
          for (const a of ids) {
            if (!(p[a] > 0)) continue;
            for (const b of ids) {
              if (a === b || (p[b] || 0) >= cap(b)) continue;
              const q = { ...p, [a]: p[a] - 1, [b]: (p[b] || 0) + 1 };
              const u = run(q).t;
              if (u > t + 1e-6 && (!best || u > best.u)) best = { u, q };
              if (late(clk)) yield;
            }
          }
          if (!best) break;
          p = best.q; t = best.u;
        }
        return p;
      };
      const base = run(cur);
      const keep = free ? yield* greedy(cur, free) : cur; // free: only places the free points
      const keepR = run(keep);
      if (noReset) { copies[i].skillPts = cur; out.push({ hero: i, uid: h.uid, free, keep: cleanPts(keep) }); continue; }
      const fromZero = yield* polish(yield* greedy({}, total)), fromKeep = yield* polish({ ...keep });
      const full = [fromZero, fromKeep].map((p) => ({ p, ...run(p) })).sort((a, b) => b.t - a.t)[0];
      copies[i].skillPts = cur;
      const freePlan = {};
      for (const s of ids) if ((keep[s] || 0) > (cur[s] || 0)) freePlan[s] = keep[s] - (cur[s] || 0);
      const res = {
        hero: i, uid: h.uid, free, freePlan: Object.keys(freePlan).length ? freePlan : null,
        dpsBefore: base.rs[i].m.dps, dpsKeep: keepR.rs[i].m.dps, cur: cleanPts(cur), keep: cleanPts(keep), reset: null,
      };
      if (full.t - keepR.t > CFG.resetMinGain && JSON.stringify(cleanPts(full.p)) !== JSON.stringify(cleanPts(keep))) {
        const team = (rs) => rs.reduce((a, r) => a + r.m.dps, 0);
        res.reset = {
          pts: cleanPts(full.p), cost: resetCost(h), gain: full.t - keepR.t,
          dpsAfter: full.rs[i].m.dps, ehpBefore: keepR.rs[i].m.ehp, ehpAfter: full.rs[i].m.ehp,
          teamBefore: team(keepR.rs), teamAfter: team(full.rs),
        };
      }
      out.push(res);
    }
    return out;
  }
  /** One lineup's fast score (gear → skill points → gear → team score) for the party planner. sync: the scoring workers
   *  (no pauses needed there; the same generators, so the same results). */
  function makeScorer(save, roles, focus, opts, party, isParty, sync) {
    const { X5 } = GAME, size = party.length;
    const mix = monsterMix(save.mapId, focus);
    const ref0 = party.map((h) => { const st = X5(save, h); return st.maxHp * (100 + (st.def || 0)) / 100 / (1 - Math.min(0.75, st.evade || 0))
      / Math.max(0.05, intakeMul(st, h, mix)) / CFG.survHorizonS; });
    const refOverride = Array(size).fill(ref0.reduce((a, b) => a + b, 0) / size);

    // the save as it would be with this lineup: pets follow the slot, outgoing gear goes to the bag
    const virtual = (lineup, real) => {
      const ids = new Set(lineup.map((h) => h.uid));
      const out = party.filter((h) => !ids.has(h.uid));
      const inc = lineup.filter((h) => !isParty.has(h.uid));
      const heroes = lineup.map((h) => { const c = { ...h, equipment: { ...h.equipment }, skillPts: { ...(h.skillPts || {}) } }; delete c.__sim; delete c.__realLevel; return c; });
      const bag = [...save.bag];
      const outCopies = out.map((h) => { for (const s of SLOTS) if (h.equipment[s]) bag.push(h.equipment[s]); return { ...h, equipment: {} }; });
      const pets = [];
      inc.forEach((h, k) => {
        const from = outCopies[k], v = heroes.find((x) => x.uid === h.uid);
        if (from && from.petUid != null && v.petUid == null) { v.petUid = from.petUid; delete from.petUid; pets.push({ to: h.uid, petUid: v.petUid }); }
      });
      // what-if: refine/★ don't transfer between classes, so a new hero of another class starts with unrefined
      // weapons. With opts.equalWeapon, their best usable bag weapon gets the outgoing weapon's refine/★.
      const invest = [];
      if (opts.equalWeapon && !real) inc.forEach((h, k) => { // real: the gear as it is (no what-if refine)
        const ow = out[k] && out[k].equipment.weapon;
        if (!ow || !(ow.refine || ow.stars)) return;
        const v = heroes.find((x) => x.uid === h.uid);
        const owDef = GAME.B[ow.defId];
        if (owDef && !GAME.req(v, ow)) return; // can wield the same weapon: nothing to assume
        let best = -1;
        bag.forEach((it, j) => {
          const d = GAME.B[it.defId];
          if (!d || d.slot !== 'weapon' || GAME.req(v, it)) return;
          const key = (x) => (x.rarity || 0) * 1000 + ((GAME.B[x.defId] || {}).reqLevel || 0);
          if (best < 0 || key(it) > key(bag[best])) best = j;
        });
        if (best < 0) return;
        const it = bag[best];
        bag[best] = { ...it, refine: Math.max(it.refine || 0, ow.refine || 0), stars: Math.max(it.stars || 0, ow.stars || 0) };
        invest.push({ hero: h.name, item: (GAME.B[it.defId] || {}).name || it.defId, refine: bag[best].refine, stars: bag[best].stars });
      });
      const roster = (save.roster || []).filter((h) => !ids.has(h.uid)).concat(outCopies);
      return { vs: { ...save, heroes, bag, roster }, out, inc, pets, invest };
    };

    // gear → skill points (simulated heroes: all of them; others: their free points) → gear again → score
    const score = (lineup, real) => scoreGen(lineup, sync, real);
    const scoreGen = async (lineup, sync, real) => {
      const { vs, out, inc, pets, invest } = virtual(lineup, real);
      // each step pauses every few ms (with today's bigger bags one step took 250-650 ms and froze the page)
      const memo = new Map(); // the two gear passes share their hero stats (same save, same items; skill points keyed)
      let r = sync ? optimize(vs, roles, focus, refOverride, memo) : await optimizeAsync(vs, roles, focus, refOverride, memo);
      vs.heroes.forEach((h, i) => { h.equipment = { ...r.final[i] }; });
      for (const s of (sync ? optimizeSkills(vs, roles, focus, r.final, true) : await optimizeSkillsAsync(vs, roles, focus, r.final, true))) vs.heroes[s.hero].skillPts = { ...(s.keep || {}) };
      r = sync ? optimize(vs, roles, focus, refOverride, memo) : await optimizeAsync(vs, roles, focus, refOverride, memo);
      vs.heroes.forEach((h, i) => { h.equipment = { ...r.final[i] }; });
      const used = new Set(vs.heroes.flatMap((h) => SLOTS.map((s) => h.equipment[s] && h.equipment[s].uid)).filter(Boolean));
      vs.bag = vs.bag.filter((it) => !used.has(it.uid));
      const role = vs.heroes.map((h) => roleOf(h, roles));
      return {
        t: teamScore(r.after, role), dps: r.after.reduce((a, x) => a + x.m.dps, 0), ehp: r.after.reduce((a, x) => a + x.m.ehp, 0),
        names: lineup.map((h) => h.name), sims: lineup.filter((h) => h.__sim).map((h) => ({ name: h.name, from: h.__realLevel })),
        out: out.map((h) => ({ uid: h.uid, name: h.name })), inc: inc.map((h) => ({ uid: h.uid, name: h.name })), pets, vs,
        invest: invest.filter((x) => vs.heroes.some((h) => SLOTS.some((s) => h.equipment[s] && (GAME.B[h.equipment[s].defId] || {}).name === x.item && (h.equipment[s].refine || 0) === x.refine))),
      };
    };
    return { score };
  }
  // </score-core>
  async function applyFreeSkills(plan, status) {
    const S = store();
    const skipped = [];
    for (const sk of plan.skills || []) {
      if (!sk.freePlan) continue;
      const h = S.getState().save.heroes.find((x) => x.uid === sk.uid);
      if (!h) continue;
      status(`Assigning ${h.name}'s points…`);
      await clickPause();
      const r = await S.getState().send({ type: 'applySkillPlan', heroUid: sk.uid, plan: sk.freePlan });
      if (r && r.error) skipped.push(`${h.name} (points): ${r.error}`);
      await sleep(CFG.cmdDelayMs);
    }
    return skipped;
  }
  async function applyReset(sk, status) {
    const S = store();
    const hero = () => S.getState().save.heroes.find((x) => x.uid === sk.uid);
    status(`Resetting ${hero().name}…`);
    await clickPause();
    const r1 = await S.getState().send({ type: 'resetSkillPoints', heroUid: sk.uid });
    if (r1 && r1.error) throw new Error(r1.error);
    for (let t = 0; t < 30 && Object.keys(hero().skillPts || {}).length; t++) await sleep(100);
    await clickPause();
    const r2 = await S.getState().send({ type: 'applySkillPlan', heroUid: sk.uid, plan: sk.reset.pts });
    if (r2 && r2.error) throw new Error('reset done, but assigning the points failed: ' + r2.error);
    for (let t = 0; t < 30 && !Object.keys(hero().skillPts || {}).length; t++) await sleep(100);
  }

  // --------------------------------------------- forge: refine, ★ and elevate
  const bnF = (lvl) => 1.055 ** Math.max(0, lvl - 1);
  // the game's refine gold cost; since 12/15 18h refines from +10 on cost (1 + 0.5 per level above +9) times more
  const refineCost = (it, B) => Math.max(5, Math.round(10 * ((it.refine || 0) + 1) * (1 + 0.04 * Math.max(0, (it.refine || 0) - 3) ** 2) * (1 + 0.5 * Math.max(0, (it.refine || 0) - 9)) * bnF(B[it.base || it.defId].reqLevel)));
  const ASC_CH = [1, 1, 1, 0.85, 0.7, 0.6, 0.5, 0.4, 0.3, 0.2]; // the game's ★ success chances (from ★0)
  const isWeaponItem = (it) => !!it && GAME.B[it.base || it.defId] && GAME.B[it.base || it.defId].slot === 'weapon';
  const starCapOf = (it) => isWeaponItem(it) ? CFG.forgeMaxStarsWeapon : CFG.forgeMaxStars;
  const refCapOf = (it) => 10 + ((it && it.stars) || 0); // the game's refine cap: +10, one more per ★
  const ascDust = (it, B) => { const n = (it.stars || 0) + 1; return Math.round(15 * n * n * (1 + B[it.base || it.defId].reqLevel / 10) * (1 + it.rarity * 0.5)); };
  const ascendCost = (it, B) => { const n = (it.stars || 0) + 1; return { gems: n, gold: Math.max(50, Math.round(400 * n * n * bnF(B[it.base || it.defId].reqLevel))) }; };
  /**
   * Picks the items imagining all of them already upgraded (refine up to +5, ★ from copies, elevated
   * to the current map) and then spends gold/ore/gems/materials where they yield the most per gold.
   * Execution order: swaps → ★ (the copy must be identical) → refine (cheaper before
   * elevating) → elevate.
   */
  /** Team evaluator: mk(eq) → { evalAll, score } with gear eq[i] for each hero. */
  function makeEval(save, role, focus = lsGet(LS.focus, 'caca'), refOverride) {
    const { X5 } = GAME;
    const H = save.heroes;
    const mix = monsterMix(save.mapId, focus);
    const stg = (store() && store().getState().stage) || {};
    const mpool = monsterPool(save.mapId, focus, stg.mapId === save.mapId ? stg.level : null);
    const aoeTargets = CFG.aoeTargets[focus] ?? 2;
    const st0 = H.map((h) => X5(save, h));
    const refInc = refOverride || st0.map((st, i) => st.maxHp * (100 + (st.def || 0)) / 100 / (1 - Math.min(0.75, st.evade || 0))
      / Math.max(0.05, intakeMul(st, H[i], mix)) / CFG.survHorizonS);
    const mk = (eq) => {
      const copies = H.map((h, i) => ({ ...h, equipment: eq[i] }));
      const sc = { ...save, heroes: copies };
      const evalAll = () => {
        const sts = copies.map((h) => X5(sc, h));
        const tc = teamCtx(sts), hunt = focus !== 'chefe';
        return sts.map((st, i) => ({ st, m: model(st, copies[i], { ...tc, hunt, aoeTargets, refInc: refInc[i], nHeroes: H.length, mix, pool: mpool }) }));
      };
      return { evalAll, score: (rs) => teamScore(rs, role) };
    };
    mk.refInc = refInc;
    return mk;
  }

  function planForge(save, roles, focus, refOverride) {
    const { X5, req, B, UX, Cae, wae, lt } = GAME;
    const H = save.heroes;
    const role = H.map((h) => roleOf(h, roles));
    const active = H.map((_, i) => role[i] !== 'off');
    const curIdx = Math.max(...save.unlockedMaps.map((m) => lt(m)));
    const curMap = save.unlockedMaps.find((m) => lt(m) === curIdx);
    const dropIds = new Set(elevMats(curMap));
    // the game's rule for a map's materials: its drops that are crafting materials (in its material table), minus ore,
    // Dust, Ascension Stones and technique scrolls/tomes. Runes, books, fragments etc. that drop there don't count.
    const skip = new Set(['minerio_de_refino', 'po_de_forja', 'pedra_de_ascensao', 'pergaminho_de_tecnica', 'tomo_de_tecnica']);
    const isMat = (k) => !skip.has(k); // elevMats already keeps only materials (GAME.F is the classes table, not materials)
    const mats0 = Object.keys(save.materials).filter((k) => dropIds.has(k) && isMat(k)).reduce((a, k) => a + save.materials[k], 0);
    // materials of each map (the same ids repeat across maps); the game spends what you have most of first
    const matIds = (m) => elevMats(m);
    const curIds = new Set([...dropIds].filter(isMat));
    const curTotal = (bank) => [...curIds].reduce((a, k) => a + (bank[k] || 0), 0);
    const spendSim = (bank, steps) => { // same as the game: takes from each map starting with the material you have most of
      const b = { ...bank };
      for (const st of steps) {
        let need = st.materials;
        for (const k of matIds(st.mapId).sort((x, y) => (b[y] || 0) - (b[x] || 0))) { const t = Math.min(need, b[k] || 0); b[k] = (b[k] || 0) - t; need -= t; if (need <= 0) break; }
        if (need > 0) return null;
      }
      return b;
    };
    const mk = makeEval(save, role, focus, refOverride);
    const allItems = [...save.bag.filter((it) => B[it.defId] && SLOTS.includes(B[it.defId].slot)),
      ...H.flatMap((h) => SLOTS.map((s) => h.equipment[s]).filter(Boolean))];
    const realOf = (uid) => allItems.find((x) => x.uid === uid);
    const copyPool = (it, exclude) => save.bag.filter((e) => e.uid !== it.uid && !exclude.has(e.uid) && e.defId === (it.base || it.defId)
      && e.rarity === it.rarity && !e.stars && !e.refine && !(e.level ?? 0));
    const elevated = (it) => (UX(it.defId, curIdx) ? { ...wae(it, curIdx), base: it.defId, elev: true } : null);
    const virt = (it) => {
      const b = { ...it, refine: Math.max(it.refine || 0, CFG.forgeMaxRefine), stars: Math.max(it.stars || 0, Math.min(CFG.forgeMaxStars, copyPool(it, new Set()).length)) };
      const e = elevated(it);
      return e ? { ...b, ...e, refine: b.refine, stars: b.stars, uid: it.uid } : b;
    };

    // 1) items: local search with everything "upgraded"
    // searched twice: with every item imagined elevated to the newest map, and with no elevation (refine and ★ only).
    // The first alone kept old pieces forever: imagined elevated they beat every newer piece, then the elevation
    // couldn't be paid for, so nothing changed. The plan keeps whichever candidate ends up strongest.
    const virtNoElev = (it) => ({ ...it, refine: Math.max(it.refine || 0, CFG.forgeMaxRefine), stars: Math.max(it.stars || 0, Math.min(CFG.forgeMaxStars, copyPool(it, new Set()).length)) });
    const searchPick = (vf) => {
    const veq = H.map((h) => { const e = {}; for (const s of SLOTS) if (h.equipment[s]) e[s] = vf(h.equipment[s]); return e; });
    {
      const E = mk(veq);
      const items = allItems.map(vf);
      const holder = (uid) => { for (let i = 0; i < H.length; i++) for (const s of SLOTS) if (veq[i][s] && veq[i][s].uid === uid) return i; return -1; };
      const can = (i, it) => !req(H[i], it) && !req(H[i], realOf(it.uid));
      const locked = (i) => !active[i]; // Attachment doesn't freeze a weapon equipped by hand (see above)
      let ct = E.score(E.evalAll());
      for (let p = 0; p < CFG.maxPasses; p++) {
        let imp = false;
        for (let i = 0; i < H.length; i++) for (const s of SLOTS) {
          if (locked(i, s)) continue;
          const mine = veq[i][s];
          let best = null;
          for (const c of items) {
            if (B[c.defId].slot !== s || (mine && c.uid === mine.uid) || !can(i, c)) continue;
            const j = holder(c.uid);
            if (j >= 0 && locked(j, s)) continue;
            veq[i][s] = c;
            let gb;
            if (j >= 0) { gb = mine && can(j, mine) ? mine : undefined; if (gb) veq[j][s] = gb; else delete veq[j][s]; }
            const t = E.score(E.evalAll());
            if (mine) veq[i][s] = mine; else delete veq[i][s];
            if (j >= 0) veq[j][s] = c;
            if (t - ct > CFG.minGain && (!best || t > best.t)) best = { c, j, t, gb };
          }
          if (best) { veq[i][s] = best.c; if (best.j >= 0) { if (best.gb) veq[best.j][s] = best.gb; else delete veq[best.j][s]; } ct = best.t; imp = true; }
        }
        if (!imp) break;
      }
    }
    return veq;
    };
    const veq = searchPick(virt), veqN = searchPick(virtNoElev);
    const before = mk(H.map((h) => ({ ...h.equipment }))).evalAll();
    const baseScore = teamScore(before, role);

    // 2) upgrades: greedy by gain/gold within the resources, for a set of items
    const improve = (pick) => { // pick[i][slot] = uid
      const target = pick.map((e) => { const o = {}; for (const s of SLOTS) if (e[s]) o[s] = { ...realOf(e[s]) }; return o; });
      const chosen = new Set(target.flatMap((e) => Object.values(e).map((x) => x.uid)));
      const E = mk(target);
      let cur = E.score(E.evalAll());
      let ore = save.materials.minerio_de_refino || 0, gems = save.materials.pedra_de_ascensao || 0;
      const gold0 = Math.max(0, save.gold - CFG.forgeReserve);
      let gold = gold0, mats = mats0, oreBuy = 0, bank = { ...save.materials };
      const dust0 = Math.max(0, (save.materials.po_de_forja || 0) - CFG.forgeDustReserve);
      let dust = dust0;
      const usedCopies = new Set();
      const acts = [];
      // Map materials are slow to gather: saves everything for ONE elevation, the best gain per material
      // among the CFG.elevateSlots slots (e.g. weapons only). The others use no materials until that one is done.
      let elevUid = null;
      // total team damage (log, to add to the score): elevations are judged by it
      const dmgLog = () => Math.log(Math.max(1, E.evalAll().reduce((a, x) => a + (x.m.dps || 0), 0)));
      const dmg0 = dmgLog();
      if (CFG.elevateSlots && CFG.elevateSlots.length) {
        let bestR = 0;
        target.forEach((e, i) => {
          if (!active[i]) return;
          for (const s of CFG.elevateSlots) {
            const it = e[s];
            if (!it || it.elev) continue;
            const el = elevated(it);
            if (!el) continue; // reserves even if the hero doesn't have the level yet: the materials stay saved until then
            const m = Cae(it, curIdx).steps.reduce((a, x) => a + x.materials, 0);
            const keep = { ...it };
            Object.assign(it, el, { refine: it.refine, stars: it.stars });
            const g = dmgLog() - dmg0; // the goal is to farm more: picks by team damage
            Object.keys(it).forEach((key) => delete it[key]); Object.assign(it, keep);
            if (g > 1e-5 && g / Math.max(1, m) > bestR) { bestR = g / Math.max(1, m); elevUid = it.uid; }
          }
        });
      }
      // current-map materials the chosen weapon needs (the other elevations can't touch them)
      // Elevating in steps is cheaper: each step is paid with that map's materials, and only the last one uses
      // the current map's. The reserved weapon goes up one step at a time and the reserve keeps only what the last step needs.
      const sumM = (c) => c.steps.reduce((a, y) => a + y.materials, 0);
      const nextIdx = (it) => { for (let j = 0; j <= curIdx; j++) if (UX(it.defId, j)) return j; return -1; };
      const directNeed = (x) => (UX(x.defId, curIdx) ? sumM(Cae(x, curIdx)) : 0);
      const lastStepNeed = (x) => {
        let y = x;
        if (curIdx > 0 && UX(x.defId, curIdx - 1)) y = { ...x, ...wae(x, curIdx - 1) };
        return directNeed(y);
      };
      const mapTotal = (bank, m) => matIds(m).reduce((a, k) => a + (bank[k] || 0), 0);
      const weaponSteps = () => { for (const e of target) for (const s of SLOTS) { const x = e[s]; if (x && x.uid === elevUid && UX(x.defId, curIdx)) return Cae(x, curIdx).steps; } return []; };
      const eatsWeapon = (bank, nb) => weaponSteps().some((st) => { const a = mapTotal(nb, st.mapId), b = mapTotal(bank, st.mapId); return a < b && a < st.materials; });
      const weaponNeed = () => { for (const e of target) for (const s of SLOTS) { const x = e[s]; if (x && x.uid === elevUid) return lastStepNeed(x); } return 0; };
      const dp = H.map((h) => isDps(h, roles));
      for (let k = 0; k < 400; k++) {
        let best = null;
        target.forEach((e, i) => {
          if (!active[i]) return;
          for (const s of SLOTS) {
            const it = e[s];
            if (!it) continue;
            const keep = { ...it };
            const tryAct = (kind, change, c, extra) => {
              const d0 = kind === 'elevate' ? dmgLog() : 0;
              change();
              const g = kind === 'elevate' ? Math.max(dmgLog() - d0, E.score(E.evalAll()) - cur) : E.score(E.evalAll()) - cur;
              Object.keys(it).forEach((key) => delete it[key]); Object.assign(it, keep);
              // weapons strictly first: any weapon upgrade that's affordable and helps beats every other piece's;
              // then your rule: the best gain per gold, a tie (CFG.dpsTie) going to the DPS
              const w = s === 'weapon' ? 1 : 0, d = dp[i], v = g / (c + 20);
              if (g > 1e-5 && (!best || w > best.w || (w === best.w && beats(v, d, best.v, best.d)))) best = { v, w, d, g, i, s, kind, c, ...extra };
            };
            const rk = it.refine || 0;
            const safe = rk >= CFG.forgeSafeFrom;
            if (rk < refCapOf(it) && (ore > 0 || CFG.buyOre)) { // up to the game's cap (+10 +1 per ★); protected from forgeSafeFrom
              const tries = refTries(rk); // expected cost counts the failures (and the level drops)
              const buy = CFG.buyOre ? Math.max(0, tries - Math.max(0, ore)) : 0; // ore bought at the Blacksmith
              const c = Math.round(refineCost(it, B) * tries + buy * CFG.orePrice);
              const dneed = safe ? Math.ceil(refDust(it, B) * tries) : 0;
              if (c <= gold && tries <= ore + buy + 1e-9 && dneed <= dust) tryAct('refine', () => { it.refine = rk + 1; }, c, { ore: tries, buy, dust: dneed });
            }
            if (!it.elev && (it.stars || 0) < starCapOf(it)) {
              const cp = copyPool(it, new Set([...chosen, ...usedCopies]));
              const c = ascendCost(it, B), st = it.stars || 0;
              // from ascendSafeFrom: protected, so a failure costs only gold + Dust; expected cost = cost / chance
              const p = ASC_CH[st] ?? 0.2, prot = st >= CFG.ascendSafeFrom;
              const cg = Math.round(prot ? c.gold / p : c.gold), dn = prot ? Math.ceil(ascDust(it, B) / p) : 0;
              if (cp.length && c.gems <= gems && cg <= gold && dn <= dust) tryAct('ascend', () => { it.stars = st + 1; }, cg, { gems: c.gems, copy: cp[0].uid, dust: dn });
            }
            // elevate: to the current map only the reserved item (CFG.elevateSlots); to earlier maps any item,
            // as long as it doesn't spend the current-map materials the reserved weapon still needs
            if (!it.elev) {
              const free = !CFG.elevateSlots || !CFG.elevateSlots.length;
              const isW = !free && it.uid === elevUid;
              const nx = isW ? nextIdx(it) : -1;
              for (let idx = curIdx; idx >= 0; idx--) {
                if (isW && idx !== nx) continue; // reserved weapon: only the next step
                if (!UX(it.defId, idx)) continue;
                const el = { ...wae(it, idx), base: it.defId, elev: true };
                if (req(H[i], el)) continue;
                const c = Cae(it, idx);
                if (c.gold > gold) continue;
                const nb = spendSim(bank, c.steps);
                if (!nb) continue;
                if (!free && !isW && idx === curIdx && elevUid != null && curTotal(nb) < weaponNeed()) continue; // keeps what the weapon needs
                if (!free && idx < curIdx) {
                  const left = curTotal(nb), had = curTotal(bank);
                  if (isW) { // the step may spend current-map material (repeated ids) only if it saves more than that
                    if (had - left > directNeed(it) - directNeed({ ...it, ...el })) continue;
                  } else if (left < had && left < weaponNeed()) continue; // would eat the weapon's materials
                }
                if (!free && !isW && eatsWeapon(bank, nb)) continue; // nor the materials of the weapon's earlier steps
                const m = c.steps.reduce((a, x) => a + x.materials, 0);
                tryAct('elevate', () => { Object.assign(it, el, { refine: it.refine, stars: it.stars }); }, c.gold, { mats: m, toMap: idx, bank: nb });
              }
            }
          }
        });
        if (!best) break;
        const it = target[best.i][best.s];
        const name = B[it.defId].name;
        if (best.kind === 'refine') { it.refine = (it.refine || 0) + 1; ore -= best.ore; oreBuy += best.buy; dust -= best.dust || 0; }
        else if (best.kind === 'ascend') { it.stars = (it.stars || 0) + 1; gems -= best.gems; dust -= best.dust || 0; usedCopies.add(best.copy); }
        else { Object.assign(it, wae(it, best.toMap), { base: it.defId, elev: true, refine: it.refine, stars: it.stars }); bank = best.bank; mats = curTotal(bank); }
        gold -= best.c; cur = E.score(E.evalAll()); // recompute (elevation is measured in damage, not in the score)
        acts.push({ kind: best.kind, hero: best.i, slot: best.s, uid: it.uid, name, to: best.kind === 'refine' ? it.refine : best.kind === 'ascend' ? it.stars : B[it.defId].name, gold: best.c, toMap: best.toMap });
      }
      const swaps = [];
      H.forEach((h, i) => {
        for (const s of SLOTS) {
          const x = h.equipment[s], uid = pick[i][s] || null;
          if ((x && x.uid) !== uid) swaps.push({ hero: i, slot: s, uid, from: x || null, to: uid ? realOf(uid) : null });
        }
      });
      return {
        score: cur, swaps, acts, after: E.evalAll(),
        spend: { gold: gold0 - gold, ore: (save.materials.minerio_de_refino || 0) - ore, oreBuy: Math.ceil(oreBuy - 1e-9), gems: (save.materials.pedra_de_ascensao || 0) - gems, mats: mats0 - mats, dust: dust0 - dust },
      };
    };
    // candidate A: items chosen as if upgraded; B: upgrade only what is already equipped.
    // Keeps whichever ends up better (with little gold, swapping to "promising" items can make it worse).
    const pickA = veq.map((e) => { const o = {}; for (const s of SLOTS) if (e[s]) o[s] = e[s].uid; return o; });
    const pickB = H.map((h) => { const o = {}; for (const s of SLOTS) if (h.equipment[s]) o[s] = h.equipment[s].uid; return o; });
    const pickC = veqN.map((e) => { const o = {}; for (const s of SLOTS) if (e[s]) o[s] = e[s].uid; return o; });
    const cands = [improve(pickA), improve(pickB), improve(pickC)].sort((x, y) => y.score - x.score);
    let best = cands[0];
    if (best.score - baseScore <= CFG.minGain) best = { score: baseScore, swaps: [], acts: [], after: before, spend: { gold: 0, ore: 0, oreBuy: 0, gems: 0, mats: 0 } };
    return { curIdx, swaps: best.swaps, acts: best.acts, before, after: best.after, role, gain: best.score - baseScore, spend: best.spend, final: best.score, refInc: mk.refInc };
  }

  // ------------------------------------------------------------- reforge
  // Reforge (Blacksmith): pay Tempering Dust + gold and reroll the item's extra lines;
  // you see the new roll and choose. Same roll as the game: each line is an attribute (the item
  // class's main one weighs 3×) with an integer value between the item's min and max. Nothing is lost.
  const AFX = ['for', 'agi', 'vit', 'int', 'des', 'sor'];
  function reforgeOptions(save, roles) {
    const { B, F, tx, lJ } = GAME;
    const H = save.heroes;
    const role = H.map((h) => roleOf(h, roles));
    const mk = makeEval(save, role, focus);
    const eq = H.map((h) => ({ ...h.equipment }));
    const E = mk(eq);
    const base = E.score(E.evalAll());
    const scoreWith = (i, sl, affixes) => {
      const old = eq[i][sl];
      eq[i][sl] = { ...old, affixes };
      const v = E.score(E.evalAll());
      eq[i][sl] = old;
      return v;
    };
    const out = [];
    H.forEach((h, i) => {
      if (role[i] === 'off') return;
      for (const sl of SLOTS) {
        const it = h.equipment[sl];
        const d = it && B[it.defId];
        const n = it && (it.affixes || []).length;
        if (!d || !n) continue;
        const { min, max } = tx(it.defId, it.rarity);
        const prim = d.classId && F[d.classId] ? F[d.classId].primary : null;
        const w = AFX.map((x) => (x === prim ? 3 : 1)), W = w.reduce((a, b) => a + b, 0);
        const roll = () => { let r = Math.random() * W, k = 0; while (r >= w[k]) r -= w[k++]; return AFX[k]; };
        let sum = 0;
        for (let k = 0; k < CFG.reforgeSamples; k++) {
          const aff = Array.from({ length: n }, () => ({ stat: roll(), value: min + Math.floor(Math.random() * (max - min + 1)) }));
          sum += Math.max(0, scoreWith(i, sl, aff) - base);
        }
        out.push({ i, sl, uid: it.uid, hero: h.name, name: itemName(it).replace(/<[^>]+>/g, '').replace(/&amp;/g, '&'), exp: sum / CFG.reforgeSamples, cost: lJ(it), range: [min, max] });
      }
    });
    const dg = dustGold(save);
    for (const o of out) { o.price = o.cost.gold + o.cost.dust * dg; o.need = Math.max(CFG.reforgeMinExp, o.price / (CFG.reforgeGoldPerPct * 100)); }
    // the best gain per price first, a tie going to the DPS
    return { base, scoreWith, eq, opts: benefitOrder(out, (o) => o.exp / o.price, (o) => isDps(H[o.i], roles)) };
  }
  // Dust in gold: what it buys elsewhere (ore at the shop's 60 gold for 40 Dust), dearer when little is left
  const dustGold = (save) => (60 / 40) * Math.max(1, CFG.dustComfort / Math.max(1, (save.materials || {}).po_de_forja || 0));
  const reforgeBudget = (save) => ({ dust: (save.materials.po_de_forja || 0) - CFG.reforgeDustReserve, gold: save.gold - CFG.forgeReserve });
  const reforgeNext = (save) => {
    const b = reforgeBudget(save);
    // an attempt must pay for itself: expected gain worth at least what the forge gets for the same gold elsewhere
    return reforgeOptions(save, loadRoles()).opts.find((o) => o.exp >= o.need && o.cost.dust <= b.dust && o.cost.gold <= b.gold) || null;
  };

  /** Runs up to CFG.reforgeMaxPerRun reforges, always on the item with the best expected gain per Dust. */
  async function runReforge(status) {
    const S = store();
    if (status !== setStatus && !townDue()) return { tries: 0, took: 0, gain: 0, dust: 0, gold: 0, errs: [], later: true };
    const send = async (cmd) => {
      let r;
      await clickPause();
      for (let k = 0; k < 4; k++) { r = await S.getState().send(cmd); if (!(r && r.error && /conex/i.test(r.error))) break; await sleep(1500); }
      return r;
    };
    const res = { tries: 0, took: 0, gain: 0, dust: 0, gold: 0, errs: [] };
    const choose = async () => { // settles the pending reforge: keeps the new roll only if the team improves
      const save = liveSave(), p = save.smithReforge;
      const i = save.heroes.findIndex((h) => SLOTS.some((sl) => h.equipment[sl] && h.equipment[sl].uid === p.uid));
      if (i < 0) return false; // reforge of a bag item you started: leaves the choice to you
      const sl = SLOTS.find((x) => save.heroes[i].equipment[x] && save.heroes[i].equipment[x].uid === p.uid);
      const ro = reforgeOptions(save, loadRoles());
      const g = ro.scoreWith(i, sl, p.affixes) - ro.base;
      const keepOld = !(g > 1e-6);
      const r = await send({ type: 'reforgeChoose', keepOld });
      if (r && r.error) { res.errs.push(r.error); return false; }
      for (let t = 0; t < 30 && liveSave().smithReforge; t++) await sleep(80);
      if (!keepOld) { res.took++; res.gain += g; }
      return true;
    };
    if (!(await ensureCamp())) throw new Error("couldn't open the Camp");
    if (liveSave().smithReforge && !(await choose())) return res;
    for (let k = 0; k < CFG.reforgeMaxPerRun; k++) {
      if (!S.getState().atCamp && !(await ensureCamp())) { res.errs.push('left the Camp'); break; }
      const o = reforgeNext(liveSave());
      if (!o) break;
      status(`Reforging ${o.hero}'s ${o.name}… (${k + 1})`);
      const r = await send({ type: 'reforge', uid: o.uid });
      if (r && r.error) { res.errs.push(`reforge ${o.name}: ${r.error}`); break; }
      for (let t = 0; t < 30 && !liveSave().smithReforge; t++) await sleep(80);
      if (!liveSave().smithReforge) { res.errs.push("the reforge didn't come back"); break; }
      res.tries++; res.dust += o.cost.dust; res.gold += o.cost.gold;
      if (!(await choose())) break;
    }
    return res;
  }
  const reforgeMsg = (r) => `Reforge: ${r.tries} attempt(s), kept ${r.took} new roll(s)`
    + (r.took ? ` (+${((Math.exp(r.gain) - 1) * 100).toFixed(1)}%)` : '') + ` · ${r.dust} Dust · ${r.gold.toLocaleString('en-US')} gold`
    + (r.errs.length ? ' · skipped: ' + r.errs.join(' · ') : '');

  // --------------------------------------------------------- transfer
  // Transfer (Blacksmith, free): moves refine and ★ from one item to another of the same slot and
  // the same class, with higher rarity. The new one gets half the investment (refine by the sum
  // of 1/chance of each level, ★ by n+n(n+1)/2) and the old one goes back to +0 and ★0. Same math as the game.
  const REF_CH = [1, 1, 1, 1, 1, 0.85, 0.75, 0.65, 0.55, 0.45, 0.35, 0.3, 0.25, 0.2, 0.16, 0.13, 0.11, 0.09, 0.07, 0.05];
  const refVal = (n) => { let v = 0; for (let t = 0; t < n; t++) v += 1 / (REF_CH[t] ?? 0.05); return v; };
  // expected attempts to go from +k to +k+1: protected = 1/p; unprotected, from +7 a failure
  // drops 1 level and it has to climb again
  const refTries = (k) => {
    const p = REF_CH[k] ?? 0.05;
    if (k >= CFG.forgeSafeFrom || k < 7) return 1 / p;
    return (1 + (1 - p) * refTries(k - 1)) / p;
  };
  const refDust = (it, B) => Math.round(4 * ((it.refine || 0) + 1) ** 2 * (1 + B[it.defId].reqLevel / 10) * (1 + it.rarity * 0.5));
  const refCap = () => Math.max(CFG.forgeMaxRefine, CFG.forgeMaxRefineSafe);
  const starVal = (n) => n + n * (n + 1) / 2;
  const invLvl = (f, v, max) => { let r = 0; while (r < max && f(r + 1) <= v + 1e-9) r++; return r; };
  // the game's Transfer (since 12/14): half the refine value; half the ★ value, divided again for every rarity step
  // up (into Uncommon 2.5, Rare 2.5, Epic 4, Legendary 2.5, Immortal 3, Arcane 3, Divine 3). Ascension effects no longer
  // travel: the new item keeps its own, the old one loses its own, and the game offers the new item a fresh ascension
  // choice at its first unclaimed ★ threshold. That pick isn't counted here, so a transfer's gain is never overstated
  const XFER_DIV = [1, 2.5, 2.5, 4, 2.5, 3, 3];
  const transferResult = (a, b) => {
    let sf = 0.5;
    for (let r = (a.rarity || 0) + 1; r <= (b.rarity || 0); r++) sf /= XFER_DIV[r] ?? 3;
    const stars = Math.max(b.stars || 0, invLvl(starVal, sf * starVal(a.stars || 0), 10));
    const refine = Math.max(b.refine || 0, Math.min(10 + stars, invLvl(refVal, 0.5 * refVal(a.refine || 0), 20)));
    return { stars, refine, effects: [...(b.effects || [])] };
  };
  // the map an item belongs to (the game's own rule): an elevated item says it in its id; set pieces carry it; the rest
  // follow their required level. Since 12/14 a transfer only goes from an item of the same map as the new one or later,
  // and never from or to a Unique item
  const itemMap = (defId) => {
    const m = /^mapa(\d+)_(.+)$/.exec(defId); if (m) return Number(m[1]) - 1;
    const d = GAME.B[defId];
    if (d && d.setId) return d.mapIdx ?? (d.tier ?? 0) * 5 + 1;
    return Math.max(0, Math.floor(((d && d.reqLevel != null ? d.reqLevel : 1) - 1) / 5));
  };
  const xferOk = (a, b) => { const da = GAME.B[a.defId], db = GAME.B[b.defId];
    return !(da && da.unique) && !(db && db.unique) && !a.ascendOffer && !b.ascendOffer && itemMap(a.defId) >= itemMap(b.defId); }; // the game refuses an item with a ★ offer pending
  /** Best transfer, looking ahead (the team after the forge, with and without the transfer). */
  async function planTransfer(save, roles, focus) {
    const d = await runGenAsync((clk) => planTransferDeepGen(clk, save, roles, focus)); // pauses every few ms (one pass took ~300 ms)
    return { best: d.pairs.find((p) => p.gain > CFG.transferMinGain) || null, tested: d.pairs.length };
  }
  /** Old version (only the current gear, no forge afterwards): kept for comparison in the console. */
  function planTransferShallow(save, roles, focus) {
    const { B } = GAME;
    const base = optimize(save, roles, focus);
    const s0 = teamScore(base.after, base.role);
    const all = [...save.bag, ...save.heroes.flatMap((h) => SLOTS.map((sl) => h.equipment[sl]).filter(Boolean))]
      .filter((it) => B[it.defId] && SLOTS.includes(B[it.defId].slot));
    const owner = (uid) => { const h = save.heroes.find((x) => SLOTS.some((sl) => x.equipment[sl] && x.equipment[sl].uid === uid)); return h ? h.name : 'bag'; };
    const busy = (it) => it.ascendOffer || (save.smithReforge && save.smithReforge.uid === it.uid);
    let best = null, tested = 0;
    for (const a of all) {
      if (!(a.refine || a.stars) || busy(a)) continue;
      for (const b of all) {
        const da = B[a.defId], db = B[b.defId];
        if (a.uid === b.uid || busy(b) || da.slot !== db.slot || da.classId !== db.classId || b.rarity <= a.rarity || !xferOk(a, b)) continue;
        const r = transferResult(a, b);
        if (r.refine === (b.refine || 0) && r.stars === (b.stars || 0)) continue;
        const swap = new Map([[a.uid, { ...a, refine: 0, stars: 0, effects: a.effects && a.effects.filter((e) => !e.asc) }], [b.uid, { ...b, ...r }]]);
        const rp = (it) => (it && swap.get(it.uid)) || it;
        const sv = { ...save, bag: save.bag.map(rp), heroes: save.heroes.map((h) => ({ ...h, equipment: Object.fromEntries(Object.entries(h.equipment).map(([k, v]) => [k, rp(v)])) })) };
        const p = optimize(sv, roles, focus, base.refInc);
        tested++;
        const g = teamScore(p.after, p.role) - s0;
        if (g > CFG.transferMinGain && (!best || g > best.gain)) {
          best = { from: a.uid, to: b.uid, gain: g, fromName: itemName(a).replace(/<[^>]+>/g, ''), toName: itemName(b).replace(/<[^>]+>/g, ''),
            fromOwner: owner(a.uid), toOwner: owner(b.uid), result: r };
        }
      }
    }
    return { best, tested };
  }
  /** Transfer looking ahead: after transferring, the forge can still refine the item that
   *  was reset and add ★ to the one that received (with copies from the bag). Compares the team after
   *  the forge with and without the transfer, with the same gold/ore/gems. Returns all pairs. */
  const planTransferDeep = (save, roles, focus) => runGen(planTransferDeepGen(NO_CLK, save, roles, focus));
  function* planTransferDeepGen(clk, save, roles, focus) {
    const { B } = GAME;
    const f0 = planForge(save, roles, focus);
    const all = [...save.bag, ...save.heroes.flatMap((h) => SLOTS.map((sl) => h.equipment[sl]).filter(Boolean))]
      .filter((it) => B[it.defId] && SLOTS.includes(B[it.defId].slot));
    const owner = (uid) => { const h = save.heroes.find((x) => SLOTS.some((sl) => x.equipment[sl] && x.equipment[sl].uid === uid)); return h ? h.name : 'bag'; };
    const busy = (it) => it.ascendOffer || (save.smithReforge && save.smithReforge.uid === it.uid);
    const out = [];
    for (const a of all) {
      if (!(a.refine || a.stars) || busy(a)) continue;
      for (const b of all) {
        const da = B[a.defId], db = B[b.defId];
        if (a.uid === b.uid || busy(b) || da.slot !== db.slot || da.classId !== db.classId || b.rarity <= a.rarity || !xferOk(a, b)) continue;
        const r = transferResult(a, b);
        if (r.refine === (b.refine || 0) && r.stars === (b.stars || 0)) continue;
        const swap = new Map([[a.uid, { ...a, refine: 0, stars: 0, effects: a.effects && a.effects.filter((e) => !e.asc) }], [b.uid, { ...b, ...r }]]);
        const rp = (it) => (it && swap.get(it.uid)) || it;
        const sv = { ...save, bag: save.bag.map(rp), heroes: save.heroes.map((h) => ({ ...h, equipment: Object.fromEntries(Object.entries(h.equipment).map(([k, v]) => [k, rp(v)])) })) };
        const f = planForge(sv, roles, focus, f0.refInc);
        out.push({ from: a.uid, to: b.uid, gain: f.final - f0.final, fromName: itemName(a).replace(/<[^>]+>/g, ''), toName: itemName(b).replace(/<[^>]+>/g, ''),
          fromOwner: owner(a.uid), toOwner: owner(b.uid), result: r, gold: f.spend.gold - f0.spend.gold });
        if (late(clk)) yield;
      }
    }
    return { base: f0, pairs: out.sort((x, y) => y.gain - x.gain) };
  }
  // ------------------------------------------------------------ clean bag
  // Sells (gold) or dismantles (Tempering Dust) what can never help the team, of any rarity. Never touches: costumes,
  // locked items, items the optimizer would pick (hunt or boss focus) or the forge plans to use, ★ copies of
  // equipped/candidate items, possible upgrades (rarer than what a wearer has in that slot), refine-transfer
  // sources, an item being reforged/ascended.
  function planClean(save, roles) {
    const { B } = GAME;
    const items = save.bag.filter((it) => B[it.defId] && SLOTS.includes(B[it.defId].slot));
    const keep = new Set();
    for (const f of ['caca', 'chefe']) {
      try { optimize(save, roles, f).final.forEach((e) => Object.values(e).forEach((x) => x && keep.add(x.uid))); } catch (_) { /* carry on */ }
    }
    try { const fp = planForge(save, roles, lsGet(LS.focus, 'caca')); fp.swaps.forEach((x) => x.uid && keep.add(x.uid)); fp.acts.forEach((a) => a.copy && keep.add(a.copy)); } catch (_) { /* carry on */ }
    if (save.smithReforge) keep.add(save.smithReforge.uid);
    // ★ copies: for each equipped or candidate item, keeps enough to reach the forge's ★ cap
    const need = new Map();
    const bases = [...save.heroes.flatMap((h) => SLOTS.map((sl) => h.equipment[sl]).filter(Boolean)), ...items.filter((it) => keep.has(it.uid))];
    for (const e of bases) { const k = e.defId + '|' + e.rarity; need.set(k, (need.get(k) || 0) + Math.max(0, starCapOf(e) - (e.stars || 0))); }
    // Any rarity goes when it can never help (judged by the optimizer's own simulation, never the game's ▲ marker).
    // Kept: what the optimizer or the forge would use, ★ copies, locked items, and
    //  - a possible upgrade: rarer than what a hero who can wear it has in that slot (elevation brings it to the
    //    current tier). Wearers: the party plus the reserve heroes still useful on the next maps;
    //  - a refine-transfer source: a refined/★ piece whose refine can still move to a rarer piece of the same slot
    //    and class that has less refine.
    // Wearers: the party, the reserve heroes still useful on the next maps, and every hero who has ever played in the
    // party (their best piece per slot stays, so they come back geared: that piece or a better one)
    const useful = usesKeep(), ever = everParty();
    // (heroes away on an expedition too: their kept piece waits for them)
    const wearers = [...save.heroes, ...[...(save.roster || []), ...awayHeroes(save)].filter((h) => useful.has(h.uid) || ever.has(h.uid))];
    const slotOf = (x) => (B[x.defId] || {}).slot, clsOf = (x) => (B[x.defId] || {}).classId;
    const worn = [...save.heroes.flatMap((h) => SLOTS.map((sl) => h.equipment[sl]).filter(Boolean)), ...items.filter((x) => keep.has(x.uid))];
    // a reserve hero (bare slots) needs only the single best piece per slot of their class: rarest, then newest tier,
    // then most refine. A party hero keeps anything rarer than what they wear (elevation brings it to the tier)
    const rank = (x) => [x.rarity, (B[x.defId] || {}).reqLevel || 0, x.refine || 0, x.stars || 0];
    const better = (a, b) => { const p = rank(a), q = rank(b); for (let i = 0; i < p.length; i++) if (p[i] !== q[i]) return p[i] > q[i]; return a.uid > b.uid; };
    const bestFor = new Map(); // classId|slot → best bag item a reserve hero of that class could wear
    for (const h of wearers) if (!save.heroes.includes(h)) for (const x of items) {
      const c = clsOf(x); if (c && c !== h.classId) continue;
      const key = h.classId + '|' + slotOf(x), cur = bestFor.get(key);
      if (!cur || better(x, cur)) bestFor.set(key, x);
    }
    const party = new Set(save.heroes.map((h) => h.uid));
    const maybeUpgrade = (it) => wearers.some((h) => {
      const c = clsOf(it); if (c && c !== h.classId) return false;
      const e = (h.equipment || {})[slotOf(it)];
      if (party.has(h.uid)) return !e || it.rarity > e.rarity;
      const b = bestFor.get(h.classId + '|' + slotOf(it));
      return b && b.uid === it.uid && (!e || it.rarity > e.rarity);
    });
    // set pieces: weak alone, but each one counts toward its set's bonus and elevation brings it to the current tier.
    // The best copy per set and slot stays while a wearer has that set's subclass, unless they already wear an equal
    // or better copy of that same piece
    const bestSet = new Map(); // setId|slot → best bag copy
    for (const x of items) { const d = B[x.defId]; if (!d.setId) continue; const k = d.setId + '|' + d.slot, cur = bestSet.get(k); if (!cur || better(x, cur)) bestSet.set(k, x); }
    const setPiece = (it) => {
      const d = B[it.defId]; if (!d.setId || bestSet.get(d.setId + '|' + d.slot) !== it) return false;
      return wearers.some((h) => {
        if (h.subclassId !== d.subclassId) return false;
        const e = (h.equipment || {})[d.slot], ed = e && B[e.defId];
        return !(ed && ed.setId === d.setId && !better(it, e));
      });
    };
    const transferSource = (it) => (it.refine || it.stars) && worn.some((e) => e.uid !== it.uid && slotOf(e) === slotOf(it)
      && clsOf(e) === clsOf(it) && e.rarity > it.rarity && (e.refine || 0) < (it.refine || 0));
    const junk = [];
    let kept = 0;
    for (const it of items) {
      const d = B[it.defId];
      const clean = !it.refine && !it.stars && !(it.level ?? 0);
      const k = it.defId + '|' + it.rarity;
      if (keep.has(it.uid) || it.costume || it.ascendOffer || it.locked || (it.effects || []).some((e) => /^u_/.test(e.id)) || (d.classId && CFG.cleanKeepClasses.includes(d.classId))
        || maybeUpgrade(it) || setPiece(it) || transferSource(it)) { kept++; continue; }
      if (clean && (need.get(k) || 0) > 0) { need.set(k, need.get(k) - 1); kept++; continue; }
      junk.push({ uid: it.uid, r: it.rarity, name: itemName(it).replace(/<[^>]+>/g, '').replace(/&amp;/g, '&'), dust: Math.round((1 + d.reqLevel / 6) * (1 + 1.5 * it.rarity)) });
    }
    return { junk, kept, dust: junk.reduce((a, x) => a + x.dust, 0) };
  }
  // fieldOnly: never travels (in a dungeon, where the Camp or town would forfeit the run)
  // Forge Altar: room while fewer than 50 Blacksmith Chests wait (past that the game stops adding points); points banked
  // in all (chests × 200 + points); an item salvages only when its map has map materials (the game's own check)
  const altarRoom = (s = liveSave()) => !s || !s.altar || (s.altar.chests || 0) < 50;
  const altarPts = (s = liveSave()) => { const a = (s && s.altar) || {}; return (a.chests || 0) * 200 + (a.pts || 0); };
  const salvageOk = (it) => {
    if (!it || it.costume || it.locked || !GAME.B[it.defId]) return false;
    const order = MAP_ORDER(), m = order[Math.max(0, Math.min(order.length - 1, itemMap(it.defId)))];
    try { return !!m && mapMats(m).length > 0; } catch (_) { return false; }
  };
  async function runClean(status, max = Infinity, fieldOnly = false) {
    const S = store();
    const res = { done: 0, dust: 0, errs: [] };
    const plan = planClean(liveSave(), loadRoles());
    if (!plan.junk.length) return res;
    // nearly full (or past full: the game still drops loot in, then refuses unequips and market cancels): all the
    // junk goes this round, not CFG.cleanMaxPerRun at a time
    const bagLow = () => { const s = liveSave(); return bagCap(s) - s.bag.length < CFG.bmBagLow; };
    if (bagLow()) max = Infinity;
    // item swap: pieces another account asked for stay; spare pieces not yet judged by them stay too, unless the bag is nearly full
    { const sh = swapHold(); if (sh.size) plan.junk = plan.junk.filter((j) => !sh.has(j.uid) || (bagLow() && !SWAP_WANTED.has(j.uid))); }
    if (!plan.junk.length) return res;
    // dismantling works in the field; transmuting (twice the Dust) only in town or the Camp, so it's used only when
    // the party is already there for something else: no trip just for Dust
    const there = () => !!S.getState().atCamp || inTown();
    const hasCopy = (uid) => { const s = liveSave(), it = s.bag.find((x) => x.uid === uid); if (!it) return false;
      return [...s.bag, ...[...s.heroes, ...(s.roster || [])].flatMap((h) => Object.values(h.equipment || {}).filter(Boolean))].some((x) => x.uid !== uid && x.defId === it.defId); };
    const pause = () => sleep(CFG.cleanPauseMs[0] + Math.random() * (CFG.cleanPauseMs[1] - CFG.cleanPauseMs[0]));
    // enough Dust banked: sell for gold instead, all at once (Epic+ stay for transmuting: they give Ascension Stones)
    // Epic+ are only ever transmuted (Ascension Stones), so they wait for a visit to town or the Camp
    // Selling only works in town or at the Camp. What is meant to be sold is NEVER dismantled instead: with
    // CFG.cleanSellTrip+ items it goes to the Camp (VIP) or town to sell and comes back; with fewer it waits for a visit
    const wantSell = ((liveSave().materials || {}).po_de_forja || 0) >= CFG.cleanSellDust;
    let openedCamp = false;
    // the player market first: junk worth more at Mara than at the shop or as Dust goes into her free slots
    const bmFree = () => { const s = liveSave(); return (s.vip ? 10 : 5) - (((s.blackMarket || {}).listings) || []).length; };
    const bmOn = setOn('market');
    let marketDone = false;
    // every CFG.bmEveryH hours (sooner when the bag is nearly full): a full window still gets checked, cheaper listings make way
    const marketDue = () => Date.now() - advCfg('sellAt', 0) >= CFG.bmEveryH * 3600e3 || bagCap(liveSave()) - liveSave().bag.length < CFG.bmBagLow;
    const marketFirst = async () => {
      if (marketDone || !bmOn || !there() || !marketDue()) return;
      marketDone = true;
      advSet('sellAt', Date.now());
      const out = {};
      try { await autoSell(status, plan.junk.map((j) => j.uid), out, true); } catch (e) { res.errs.push('market: ' + gameMsg(e.message)); }
      res.listed = out.listed || 0;
    };
    await marketFirst();
    // until Mara has seen it, Rare+ junk (never listed unsold before) waits instead of the shop or Dust: the bag is big
    const unsold = bmUnsold();
    // Mara takes only a few at a time (5 slots, 10 with VIP; without VIP she's in town, seen only on a visit): with her
    // slots full or the bag nearly full, holding Rare junk for her only fills the bag until loot is lost, so it goes now
    // What each piece would fetch at Mara (her last-seen listings for comparison, no trip), and the cheapest listing of ours
    const val = new Map(); let cheapV = Infinity;
    if (bmOn && !marketDone) {
      try {
        const cand = plan.junk.filter((j) => j.r >= 1 && !unsold.has(j.uid)).map((j) => j.uid);
        if (cand.length) { const sp = await sellPlan(() => {}, cand, true); for (const r of sp.rows) if (r.price > 0) val.set(r.uid, bmVal(r.price, r.cur)); }
        const ours = new Set(lsGet('sfo.bmOurs', []));
        for (const l of ((liveSave().blackMarket || {}).listings || [])) if (l.item && ours.has(l.item.uid)) cheapV = Math.min(cheapV, bmVal(l.price, l.currency));
      } catch (e) { log('clean: market prices', e); }
    }
    const vOf = (j) => val.get(j.uid) || 0;
    const pool = plan.junk.filter((j) => j.r >= 1 && !unsold.has(j.uid)).sort((a, b) => vOf(b) - vOf(a) || b.r - a.r || b.dust - a.dust);
    // Your rule (Dec 15): a piece worth more than a listing of ours (by the margin Mara's swap uses) is never destroyed:
    // it waits for her next check, which takes that cheaper listing down and lists it instead. At most a window's worth
    // (5, or 10 with VIP), the most valuable, so it always fits, even with the bag nearly full
    const beats = new Set(cheapV < Infinity ? pool.filter((j) => vOf(j) >= CFG.bmSwapX * cheapV).slice(0, liveSave().vip ? 10 : 5).map((j) => j.uid) : []);
    // Free slots: only as many as she can take, the most valuable for twice her free slots (a choice for the pricing).
    // The rest goes now (Dec 15: 143 junk pieces sat held in main's bag for 2 free slots, a few listings every 3 h).
    // With the bag nearly full, holding more only fills it until loot is lost
    const hold = new Set(pool.slice(0, Math.max(0, bmFree()) * 2).map((j) => j.uid));
    const holdNow = (uid) => bmOn && !marketDone && (beats.has(uid) || (bmFree() > 0 && !bagLow() && hold.has(uid)));
    // Forge Altar (12/15 game update; your call, Dec 15: salvage for runes). Dismantling, transmuting and salvaging all
    // give altar points (Common 1, Rare 3, Epic 12, Legendary 50…; 200 = a Blacksmith Chest, 50% a Bond Rune, up to 4
    // runes a day); selling at the shop gives none. So with Dust banked, Rare+ junk is salvaged (works in the field:
    // altar points + its map's materials) instead of sold, while the altar has room (50 chests: you open them).
    // Commons (1 point) are still sold for gold, and Mara's listings still come first.
    // Salvaging works only in town or at the Camp (like selling): out in the field the Rare junk is dismantled below
    // instead (the same altar points, Dust instead of materials), never a trip just for this
    const salvNow = async () => {
      if (!wantSell || !altarRoom() || !there()) return;
      const bagNow = new Map(liveSave().bag.map((x) => [x.uid, x]));
      const salv = plan.junk.filter((j) => { const it = bagNow.get(j.uid); return it && it.rarity >= 1 && it.rarity < 2 && !holdNow(j.uid) && salvageOk(it); }).map((j) => j.uid).slice(0, 500);
      if (salv.length) {
        status(`Salvaging ${salv.length} unused item(s) for the Forge Altar…`);
        await pause();
        const a0 = altarPts();
        const r = await S.getState().send({ type: 'salvage', uids: salv });
        if (r && r.error) res.errs.push('salvage: ' + gameMsg(r.error));
        else { res.done += salv.length; res.salv = (res.salv || 0) + salv.length; res.altar = (res.altar || 0) + Math.max(0, altarPts() - a0); }
      }
    };
    await salvNow();
    if (wantSell) {
      const bagNow = new Map(liveSave().bag.map((x) => [x.uid, x]));
      const sellIds = plan.junk.filter((j) => bagNow.has(j.uid) && bagNow.get(j.uid).rarity < (altarRoom() ? 1 : 2) && !holdNow(j.uid)).map((j) => j.uid);
      if (sellIds.length && !there() && !fieldOnly && sellIds.length >= CFG.cleanSellTrip) {
        await waitBossClear(status);
        status(`Going to sell ${sellIds.length} unused item(s)…`);
        try { openedCamp = await toTownOrCamp(); } catch (_) { /* not reachable now */ }
        await marketFirst();
        for (let i = sellIds.length - 1; i >= 0; i--) if (!liveSave().bag.some((x) => x.uid === sellIds[i])) sellIds.splice(i, 1); // listed
      }
      if (sellIds.length && !there()) res.errs.push(`${plural(sellIds.length, 'item')} to sell on the next town or Camp visit`);
      else if (sellIds.length) {
        status(`Selling ${sellIds.length} unused item(s)…`);
        await pause();
        const g0 = liveSave().gold || 0;
        const r = await S.getState().send({ type: 'sellMany', uids: sellIds, materials: [] });
        if (r && r.error) res.errs.push('sell: ' + gameMsg(r.error));
        else { res.done += sellIds.length; res.sold = (res.sold || 0) + sellIds.length; res.gold = (res.gold || 0) + Math.max(0, (liveSave().gold || 0) - g0); }
      }
    }
    await salvNow(); // the selling trip may have brought the party to town or the Camp
    for (const j of plan.junk.slice(0, max)) {
      if (!liveSave().bag.some((x) => x.uid === j.uid)) continue;
      if (wantSell && j.r < (altarRoom() ? 1 : 2)) continue; // meant to be sold: never dismantled instead (Rare that couldn't be salvaged: dismantled, altar points too)
      if (j.r >= 2 && !there()) continue; // Epic+: transmute only (stones), next time the party is in town or at the Camp
      if (holdNow(j.uid)) continue; // Mara first, on her next check
      status(`Dismantling ${res.done + 1}/${Math.min(max, plan.junk.length)}: ${j.name}…`);
      await pause();
      // a spare copy (another of the same piece exists) is transmuted: twice the Dust, plus Ascension Stones from Epic up
      // only with another copy of the same piece (bag or worn): the game refuses the rest, with a red toast each time
      let r = there() && hasCopy(j.uid) ? await S.getState().send({ type: 'transmute', uid: j.uid }) : null, tx = r && !r.error && r.transmuted;
      // Epic+ in town/at the Camp that can't be transmuted (no duplicate copy): dismantled like the rest
      if (!tx) r = await S.getState().send({ type: 'dismantle', uid: j.uid });
      if (r && r.error) { res.errs.push(r.error); if (/cidade|acampamento/i.test(r.error)) break; continue; }
      res.done++; res.dust += tx ? (tx.dust || 0) : (r && typeof r.dust === 'number') ? r.dust : j.dust;
      if (tx) { res.tx = (res.tx || 0) + 1; res.stones = (res.stones || 0) + (tx.stones || 0); }
    }
    if (openedCamp && CAMP_BY_US) { try { await leaveCamp(); } catch (_) { /* townWatch brings it back */ } CAMP_BY_US = false; }
    res.errs = [...new Set(res.errs)];
    return res;
  }
  const cleanMsg = (r) => {
    const ch = ((liveSave() || {}).altar || {}).chests || 0;
    const done = r.done ? [`${plural(r.done, 'item')} cleared${r.sold ? ` (${r.sold} sold for ${(r.gold || 0).toLocaleString('en-US')} gold)` : ''}${r.salv ? ` (${r.salv} salvaged: +${r.altar || 0} Forge Altar points${ch ? `, ${plural(ch, 'Blacksmith Chest')} to open` : ''})` : ''}${r.tx ? ` (${r.tx} transmuted)` : ''}`,
      r.dust ? `+${r.dust} Dust` : '', r.stones ? `+${plural(r.stones, 'Ascension Stone')}` : '', r.listed ? `${plural(r.listed, 'item')} put on the market` : ''].filter(Boolean) : (r.listed ? [`${plural(r.listed, 'item')} put on the market`] : []);
    return 'Bag: ' + [...done, ...r.errs].join(' · ');
  };

  const pctLog = (g, d = 1) => ((Math.exp(g) - 1) * 100).toFixed(d);
  const transferTxt = (t) => `${t.fromName} (${t.fromOwner}) → ${t.toName} (${t.toOwner}) becomes +${t.result.refine}${t.result.stars ? ' ★' + t.result.stars : ''}, team +${pctLog(t.gain)}% after the forge`;

  /** Does the worthwhile transfers (one at a time, replanning) and re-equips the team. */
  async function runTransfer(status) {
    const S = store();
    const res = { done: [], errs: [] };
    for (let k = 0; k < 6; k++) {
      const t = (await planTransfer(liveSave(), loadRoles(), lsGet(LS.focus, 'caca'))).best;
      if (!t) break;
      status(`Transferring ${t.fromName} → ${t.toName}…`);
      await clickPause();
      const r = await S.getState().send({ type: 'transferRefine', fromUid: t.from, toUid: t.to });
      if (r && r.error) { res.errs.push(r.error); break; }
      const okNow = () => { const s = liveSave(); const all = [...s.bag, ...s.heroes.flatMap((h) => SLOTS.map((sl) => h.equipment[sl]).filter(Boolean))]; const b = all.find((x) => x.uid === t.to); return b && (b.refine || 0) === t.result.refine; };
      for (let w = 0; w < 30 && !okNow(); w++) await sleep(100);
      res.done.push(transferTxt(t));
      forgeLogAdd('Transfer: ' + transferTxt(t)); // logs it right away, even if something fails later
      try {
        const plan = runOptimize();
        if (plan.changes.length) await apply(plan, status); // equips the item that received the refine
      } catch (e) { res.errs.push('re-equip: ' + e.message); }
    }
    return res;
  }

  // automatic forge history (kept in the browser, survives F5)
  const FORGE_LOG = lsGet('sfOtim.forgeLog', []);
  const forgeLogAdd = (msg) => {
    FORGE_LOG.unshift(`${new Date().toLocaleTimeString('en-US', { hour: '2-digit', minute: '2-digit' })}: ${msg}`);
    FORGE_LOG.length = Math.min(FORGE_LOG.length, 50);
    lsSet('sfOtim.forgeLog', FORGE_LOG);
  };

  // The game is only partly translated: with the game in English the buttons say "Camp (G)" and "Mara, the Pawnbroker",
  // but "Ver a caça em …" stays in Portuguese. The script used to find only the Portuguese names, so in
  // English the forge and Sell stopped with "couldn't open the Camp / Mara". It looks for both.
  const RX_CAMP = /^(Acampamento|Camp)(?![a-z])/i; // the button may carry a badge ("Camp1")
  const RX_LEAVE = /^(Ver a caça|Ver o grupo caçando|See the hunt|View the hunt|Back to the hunt|Watch the hunt)/i;
  const RX_MARA = /^Mara,/;
  const ariaOf = (x) => x.getAttribute('aria-label') || x.title || '';
  const findBtn = (rx, read) => [...document.querySelectorAll('button')].find((x) => rx.test((read(x) || '').trim()));

  /** Opens the Camp if needed (refine/★/elevate only work there or in town). */
  let CAMP_BY_US = false; // the script opened the Camp: go back to the hunt at the end
  let CAMP_STAGE = null; // hunting stage before the script opened the Camp
  // ---- farming uptime: every map stage summons its boss after 50/70/90/110/130 kills, and leaving the map resets
  // that count. So the party never leaves while the boss is out or close (CFG.bossNearShare of the kills): it waits
  // (at most CFG.bossWaitSec) for the boss to come and die first. And town trips are batched: forge work that needs
  // town (★, refines, reforges) waits for the next trip, one every CFG.townGapSec at most, unless you clicked it.
  const stageNow = () => { try { return store().getState().stage || null; } catch (_) { return null; } };
  const bossNear = () => { const s = stageNow(); return !!s && !!s.need && (s.bossAlive || s.kills >= s.need * CFG.bossNearShare); };
  async function waitBossClear(say) {
    const t0 = Date.now();
    while (bossNear() && Date.now() - t0 < CFG.bossWaitSec * 1000) {
      const s = stageNow();
      (say || doing)(s.bossAlive ? 'Finishing the stage boss before leaving' : `Stage boss first (${s.kills}/${s.need} kills)`);
      await sleep(3000);
    }
  }
  const atTownOrCamp = () => { try { return !!store().getState().atCamp || inTown(); } catch (_) { return false; } };
  const townDue = () => atTownOrCamp() || Date.now() - lsGet('sfOtim.lastTrip', 0) >= CFG.townGapSec * 1000;  async function ensureCamp() {
    const S = store();
    if (S.getState().atCamp) return true;
    if ((S.getState().save || {}).dungeon) return false; // the Camp or town would forfeit the dungeon (the Depths can run for hours)
    TOWN_WHY = NOW.text || 'errands';
    if (!inTown()) { await waitBossClear(); lsSet('sfOtim.lastTrip', Date.now()); }
    if (!useCamp()) return ensureTown();
    CAMP_BY_US = true;
    { const sv = S.getState().save; CAMP_STAGE = { map: sv.lastHuntMap, stage: sv.stage }; }
    const b = findBtn(RX_CAMP, ariaOf);
    if (b) b.click();
    else document.dispatchEvent(new KeyboardEvent('keydown', { key: 'g', code: 'KeyG', bubbles: true })); // game shortcut
    for (let t = 0; t < 30 && !S.getState().atCamp; t++) await sleep(100);
    return !!S.getState().atCamp;
  }

  /** Without VIP there's no Camp: the party walks to town (Soulforge) like a player would, and the town's NPCs
   *  (Smith, Board, Mara…) do the same work. sessionStorage sfOtim.forceTown='1' tests this path on a VIP account until the app restarts. */
  // the test switch lives in sessionStorage: it ends with the app, so a VIP account can't be left walking to town
  const useCamp = () => { try { localStorage.removeItem('sfOtim.forceTown'); } catch (_) { /* old switch */ }
    return !!(store().getState().save || {}).vip && sessionStorage.getItem('sfOtim.forceTown') !== '1'; };
  const inTown = () => { const st = store().getState(); const m = GAME && GAME.MAPS[st.mapId]; return st.mapId === 'soulforge' || !!(m && m.town); };
  async function ensureTown() {
    const S = store();
    if (inTown()) return true;
    if ((S.getState().save || {}).dungeon) return false;
    TOWN_WHY = TOWN_WHY || NOW.text || 'errands';
    await waitBossClear(); lsSet('sfOtim.lastTrip', Date.now());
    const sv = S.getState().save;
    CAMP_BY_US = true; CAMP_STAGE = { map: sv.lastHuntMap, stage: sv.stage };
    await S.getState().send({ type: 'goTown' });
    for (let t = 0; t < 300 && !inTown(); t++) await sleep(100);
    await sleep(600);
    return inTown();
  }
  /** Back to the hunt from town: the game may still be finishing the walk in, so check it left and retry. */
  async function backToHunt(back) {
    for (let k = 0; k < 3 && inTown(); k++) {
      await sleep(k ? 1500 : 300);
      try { await store().getState().send({ type: 'setStage', mapId: back.map, stage: back.stage }); } catch (_) { /* carry on */ }
      for (let t = 0; t < 60 && inTown(); t++) await sleep(100);
    }
    return !inTown();
  }
  /** Town NPC windows: walk up to the NPC, then talk (the same two steps the game does on a click). */
  const TOWN_NPC = { mercado_negro: [33.5, 16.5], quadro: [26.5, 29.5], ferreiro: [19.5, 37.5] };
  async function talkTo(id) {
    const S = store(), p = TOWN_NPC[id];
    if (p) { try { await S.getState().send({ type: 'townWalk', x: p[0], y: p[1] }); } catch (_) { /* carry on */ } await sleep(1500); }
    if (S.getState().setTownNpc) S.getState().setTownNpc(id);
    await sleep(300);
  }

  // A routine that needs town (advisor cycle, forge pass) holds it: the steps inside that would go back to the hunt only
  // note it, and the party leaves once, when the routine ends. No walking out and back in between town-only steps.
  let TOWN_BATCH = 0, TOWN_LEAVE = false;
  async function leaveCamp() {
    if (TOWN_BATCH > 0) { TOWN_LEAVE = true; return true; }
    return leaveCampNow();
  }
  const townBatchStart = () => { TOWN_BATCH++; };
  async function townBatchEnd() {
    TOWN_BATCH = Math.max(0, TOWN_BATCH - 1);
    if (TOWN_BATCH || !(TOWN_LEAVE || CAMP_BY_US)) return;
    TOWN_LEAVE = false;
    try { await leaveCampNow(); } catch (_) { /* townWatch brings it back */ }
    CAMP_BY_US = false;
  }
  /** Goes back to hunting the current map (the "Ver a caça em …" / "See the hunt" button). */
  async function leaveCampNow() {
    TOWN_WHY = '';
    const S = store();
    if (!S.getState().atCamp) {
      // we walked to town (no VIP): close any NPC window and go back to the same map and stage
      const prev = CAMP_STAGE;
      if (prev && inTown()) {
        CAMP_STAGE = null;
        if (S.getState().setTownNpc) S.getState().setTownNpc(null);
        await backToHunt(prev);
      }
      return true;
    }
    const b = findBtn(RX_LEAVE, (x) => x.textContent) || findBtn(RX_LEAVE, ariaOf);
    if (b) b.click();
    for (let t = 0; t < 30 && S.getState().atCamp; t++) await sleep(100);
    // "Ver a caça" returns to the highest unlocked stage: puts the team back on the stage it was on (e.g. Farm/h on stage 1)
    const prev = CAMP_STAGE; CAMP_STAGE = null;
    const sv = S.getState().save;
    if (prev && !S.getState().atCamp && sv.lastHuntMap === prev.map && sv.stage !== prev.stage) {
      await sleep(300);
      try { await S.getState().send({ type: 'setStage', mapId: prev.map, stage: prev.stage }); } catch (_) { /* carry on */ }
    }
    return !S.getState().atCamp;
  }

  /** A map's materials as the game counts them for Elevate: the game's own list (its drops that are materials, minus
   *  ore, Dust, stones and technique items), renamed to that map's own materials for maps 6 and up, as the game does. */
  function elevMats(m) {
    if (GAME.mapRaw && GAME.mapTr) return [...new Set(GAME.mapRaw(m).map((id) => GAME.mapTr(m, id)))];
    const ids = new Set(); for (const sp of ((GAME.MAPS[m] || {}).spawns || [])) for (const d of ((GAME.MON[sp.monster] || {}).drops || [])) if (d && d.id && !ELEV_SKIP.has(d.id) && !/^(bau|ovo|runa|livro|fragmento_classe)_/.test(d.id)) ids.add(d.id);
    return [...ids];
  }
  const ELEV_SKIP = new Set(['minerio_de_refino', 'po_de_forja', 'pedra_de_ascensao', 'pergaminho_de_tecnica', 'tomo_de_tecnica']);
  /**
   * The gear target the whole trainer aims at: every worn piece at its max refine (+10, +1 per ★) and at the newest
   * map's tier its hero can wear (the map before counts while the newest one's materials are being farmed).
   * Returns what's done and what's missing: per map, the materials still needed (lookahead: heroes a few levels on).
   */
  function gearTarget(s, lookahead = 0) {
    if (!GAME || !GAME.UX || !GAME.Cae || !GAME.wae) return null;
    const { B } = GAME, idx = (m) => GAME.lt(m);
    const curIdx = Math.max(...s.unlockedMaps.map(idx));
    const byIdx = {}; for (const m of s.unlockedMaps) byIdx[idx(m)] = m;
    const out = { pieces: 0, refined: 0, tiered: 0, need: {}, gold: 0, list: [] };
    for (const h of s.heroes) for (const sl of SLOTS) {
      const it = h.equipment[sl]; if (!it || !B[it.defId]) continue;
      out.pieces++;
      if ((it.refine || 0) >= 10 + (it.stars || 0)) out.refined++;
      const ups = []; for (let i = 0; i <= curIdx; i++) if (GAME.UX(it.defId, i)) ups.push(i);
      const tier = ups.length ? ups[0] - 1 : curIdx; // the item's own tier (it elevates to the ones above)
      const wear = ups.filter((i) => { const w = GAME.wae(it, i); return w && B[w.defId] && (B[w.defId].reqLevel || 0) <= h.baseLevel + lookahead; });
      const best = wear.length ? Math.max(...wear) : tier;
      if (tier >= curIdx - 1 || best <= tier) { out.tiered++; continue; }
      const c = GAME.Cae(it, best);
      for (const st of c.steps) out.need[st.mapId] = (out.need[st.mapId] || 0) + st.materials;
      out.gold += c.gold;
      out.list.push({ hero: h.name, name: B[it.defId].name, to: byIdx[best] || best });
    }
    out.short = Object.fromEntries(Object.entries(out.need).map(([m, n]) => [m, Math.max(0, n - mapMatTotal(s, m))]).filter(([, n]) => n > 0));
    return out;
  }
  const plural = (n, w) => `${n.toLocaleString('en-US')} ${w}${n === 1 ? '' : 's'}`;
  // what a forge pass did, zero counts left out
  const forgeDone = (d) => [d.swap && plural(d.swap, 'swap'), d.ascend && `${d.ascend} ★`, d.refine && plural(d.refine, 'refine'), d.elevate && plural(d.elevate, 'elevation'),
    d.oreBought && `${d.oreBought} ore bought`, d.oreDust && `${d.oreDust} ore from Dust`].filter(Boolean).join(', ') || 'nothing to do';
  const gearTargetTxt = (g) => (g ? `Gear target: ${g.refined}/${g.pieces} at max refine, ${g.tiered}/${g.pieces} at the newest wearable tier`
    + (Object.keys(g.short).length ? ` · still to farm: ${Object.entries(g.short).map(([m, n]) => `${n.toLocaleString('en-US')} ${mapName(m)}`).join(', ')} materials` : '')
    + (g.gold ? ` · ${Math.round(g.gold / 1000).toLocaleString('en-US')}k gold for the elevations` : '') : '');
  function mapMatTotal(s, m) {
    return elevMats(m).reduce((a, id) => a + ((s.materials || {})[id] || 0), 0);
  }
  async function runForge(fp, status) {
    const S = store();
    const send = async (cmd) => {
      let r;
      await clickPause();
      for (let k = 0; k < 4; k++) { // the connection sometimes drops: try again
        r = await S.getState().send(cmd);
        if (!(r && r.error && /conex/i.test(r.error))) break;
        await sleep(1500);
      }
      return r;
    };
    const where = (uid) => {
      const s = S.getState().save;
      if (s.bag.some((x) => x.uid === uid)) return 'bag';
      for (let i = 0; i < s.heroes.length; i++) for (const sl of SLOTS) if (s.heroes[i].equipment[sl] && s.heroes[i].equipment[sl].uid === uid) return { i, sl };
      return null;
    };
    const itemOf = (uid) => { const w = where(uid); return w && w !== 'bag' ? S.getState().save.heroes[w.i].equipment[w.sl] : null; };
    const waitFor = async (ok) => { for (let t = 0; t < 30 && !ok(); t++) await sleep(80); };
    const errs = [];
    const done = { swap: 0, ascend: 0, refine: 0, elevate: 0, oreBought: 0 };
    // buys at the Blacksmith the ore missing for the plan's remaining refines (average including failures)
    const ensureOre = async (list, a, b) => {
      const sv = S.getState().save;
      const have = sv.materials.minerio_de_refino || 0;
      if (have >= 1) return true;
      let need = 1 / (REF_CH[b] ?? 0.05);
      for (const x of list.slice(list.indexOf(a) + 1)) need += 1 / (REF_CH[x.to - 1] ?? 0.05);
      // spare Dust first (40 Dust = 1 ore = 60 gold saved), keeping what reforging and protected refines need
      const spare = (sv.materials.po_de_forja || 0) - Math.max(CFG.forgeDustReserve, CFG.reforgeDustReserve) - CFG.dustOreKeep;
      const byDust = Math.min(Math.ceil(need - have), Math.floor(spare / 40));
      if (byDust >= 1) {
        status(`Turning ${byDust * 40} Dust into ${byDust} ore…`);
        const r = await send({ type: 'dustToOre', n: byDust });
        if (!(r && r.error)) { await waitFor(() => (S.getState().save.materials.minerio_de_refino || 0) >= 1); done.oreDust = (done.oreDust || 0) + byDust; return true; }
      }
      if (!CFG.buyOre) return false;
      const afford = Math.floor((sv.gold - CFG.forgeReserve) / CFG.orePrice);
      const n = Math.min(Math.max(1, Math.ceil(need - have)), afford);
      if (n < 1) return false;
      status(`Buying ${n} ore…`);
      const r = await send({ type: 'buyOre', n });
      if (r && r.error) { errs.push(`buy ore: ${r.error}`); return false; }
      await waitFor(() => (S.getState().save.materials.minerio_de_refino || 0) >= 1);
      done.oreBought += n;
      return (S.getState().save.materials.minerio_de_refino || 0) >= 1;
    };
    // gear swaps and elevation work in the field: the Camp is only entered for ★ and refines (town-only in the game)
    // 1) swaps
    for (const c of fp.swaps) {
      if (!c.uid) continue;
      let w = where(c.uid);
      if (w && w !== 'bag' && w.i === c.hero) continue;
      status(`Swapping items… (${done.swap + 1}/${fp.swaps.length})`);
      if (w && w !== 'bag') { await send({ type: 'unequip', heroId: w.i, slot: w.sl }); await waitFor(() => where(c.uid) === 'bag'); w = where(c.uid); }
      if (w !== 'bag') { errs.push('an item disappeared from the bag'); continue; }
      const r = await send({ type: 'equip', heroId: c.hero, uid: c.uid });
      if (r && r.error) { errs.push(r.error); continue; }
      await waitFor(() => (where(c.uid) || {}).i === c.hero);
      done.swap++;
    }
    // 2) ★, 3) refine, 4) elevate — each one checking the item's current state
    const order = ['ascend', 'refine', 'elevate'];
    for (const kind of order) {
      const list = fp.acts.filter((a) => a.kind === kind);
      for (const a of list) {
        // batched, unless it's big: a plan worth CFG.townNowGain+ goes now
        if (kind !== 'elevate' && status !== setStatus && !townDue() && Math.exp(fp.gain || 0) - 1 < CFG.townNowGain) { done.later = (done.later || 0) + 1; continue; }
        if (kind !== 'elevate' && !S.getState().atCamp && !inTown() && !(await ensureCamp())) { errs.push("couldn't open the Camp"); return { done, errs }; }
        const it = itemOf(a.uid);
        if (!it) { errs.push(`${a.name}: not equipped`); continue; }
        status(`${kind === 'ascend' ? 'Ascending' : kind === 'refine' ? 'Refining' : 'Elevating'} ${a.name}…`);
        if (kind === 'ascend') {
          const b = it.stars || 0;
          if (b >= a.to) continue;
          const prot = b >= CFG.ascendSafeFrom; // protected: a failure keeps the copy and the stones
          if (prot && (S.getState().save.materials.po_de_forja || 0) - CFG.forgeDustReserve < ascDust(it, GAME.B)) { errs.push(`★ ${a.name}: not enough Dust for a protected ascension`); continue; }
          const r = await send({ type: 'ascend', uid: a.uid, protect: prot });
          if (r && r.error) { errs.push(`★ ${a.name}: ${r.error}`); continue; }
          await waitFor(() => ((itemOf(a.uid) || {}).stars || 0) > b);
          if (((itemOf(a.uid) || {}).stars || 0) <= b) { done.ascendMiss = (done.ascendMiss || 0) + 1; continue; } // failed (protected): tries again next round
        } else if (kind === 'refine') {
          // can fail from +5; from +7 up a failure drops 1 level (climbs again). Protected refine
          // (Dust) only from forgeSafeFrom, if within the cap
          let stop = false, ok = false;
          for (let t = 0; t < 30; t++) {
            const b = (itemOf(a.uid) || {}).refine || 0;
            if (b >= a.to || b >= refCapOf(itemOf(a.uid))) { ok = true; break; }
            if (!(await ensureOre(list, a, b))) { errs.push('no ore (and no gold to buy it)'); stop = true; break; }
            const safe = b >= CFG.forgeSafeFrom;
            if (safe && (S.getState().save.materials.po_de_forja || 0) - CFG.forgeDustReserve < refDust(itemOf(a.uid), GAME.B)) { errs.push(`protected refine ${a.name}: not enough Dust`); break; }
            const r = await send({ type: safe ? 'refineSafe' : 'refine', uid: a.uid });
            if (r && r.error) { errs.push(`refine ${a.name}: ${r.error}`); stop = /Minério|Ouro/.test(r.error); break; }
            await waitFor(() => ((itemOf(a.uid) || {}).refine || 0) !== b || (r && r.refine && !r.refine.ok));
          }
          if (stop) break;
          if (!ok && ((itemOf(a.uid) || {}).refine || 0) < a.to) continue;
        } else {
          const d0 = it.defId;
          // live check with the game's own rule: the plan may predate errands that spent the same map's materials
          const sv = liveSave(), cost = GAME.Cae(it, a.toMap ?? fp.curIdx);
          const short = cost && cost.steps.find((st) => mapMatTotal(sv, st.mapId) < st.materials);
          if (short || (cost && cost.gold > sv.gold)) { done.waitMats = (done.waitMats || 0) + 1; continue; }
          const r = await send({ type: 'elevate', uid: a.uid, toMap: a.toMap ?? fp.curIdx });
          if (r && r.error) { errs.push(`elevate ${a.name}: ${r.error}`); continue; }
          await waitFor(() => (itemOf(a.uid) || {}).defId !== d0);
        }
        done[kind]++;
      }
    }
    return { done, errs: [...new Set(errs)] };
  }

  // ------------------------------------------------------------ apply
  async function apply(plan, status) {
    const S = store();
    const send = async (cmd) => { await clickPause(); return S.getState().send(cmd); };
    const H = S.getState().save.heroes;
    const where = (uid) => { // 'bag' | {i, sl} | null (gone)
      const s = S.getState().save;
      if (s.bag.some((x) => x.uid === uid)) return 'bag';
      for (let i = 0; i < s.heroes.length; i++) for (const sl of SLOTS) if (s.heroes[i].equipment[sl] && s.heroes[i].equipment[sl].uid === uid) return { i, sl };
      return null;
    };
    // the page's save arrives a bit after the server's confirmation: wait for it to reflect
    const waitFor = async (ok) => { for (let t = 0; t < 30 && !ok(); t++) await sleep(100); };
    const skipped = [];
    // each item: if another hero has it, unequip it; if it's in the bag, equip it. Checks the current
    // state before each step, so swaps between heroes and changes midway don't break anything.
    for (const c of plan.changes) {
      if (!c.to) continue;
      const label = `${H[c.hero].name} (${SLOT_NAME[c.slot]})`;
      let w = where(c.to.uid);
      if (w && w !== 'bag' && w.i === c.hero) continue; // already on him
      if (w && w !== 'bag') {
        status(`Taking it from ${H[w.i].name} for ${label}…`);
        const r = await send({ type: 'unequip', heroId: w.i, slot: w.sl });
        if (r && r.error) { skipped.push(`${label}: ${r.error}`); continue; }
        await waitFor(() => where(c.to.uid) === 'bag');
        w = where(c.to.uid);
      }
      if (w !== 'bag') { skipped.push(`${label}: the item is no longer available`); continue; }
      status(`Equipping ${label}…`);
      const r = await send({ type: 'equip', heroId: c.hero, uid: c.to.uid });
      if (r && r.error) { skipped.push(`${label}: ${r.error}`); continue; }
      await waitFor(() => { const x = where(c.to.uid); return x && x !== 'bag' && x.i === c.hero; });
      await sleep(CFG.cmdDelayMs);
    }
    return skipped;
  }
  const planKey = (p) => p.changes.map((c) => `${c.hero}.${c.slot}.${c.to ? c.to.uid : '-'}`).join('|')
    + '#' + (p.skills || []).map((k) => k.uid + ':' + JSON.stringify(k.freePlan)).join('|');

  // ------------------------------------------------------------------ UI
  // Icons: Lucide (https://lucide.dev, ISC license), SVG bodies copied from the lucide-static 0.468.0 package
  const LUCIDE = {
    home: '<path d="M15 21v-8a1 1 0 0 0-1-1h-4a1 1 0 0 0-1 1v8"/><path d="M3 10a2 2 0 0 1 .709-1.528l7-5.999a2 2 0 0 1 2.582 0l7 5.999A2 2 0 0 1 21 10v9a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2z"/>',
    sliders: '<path d="M21 4h-7M10 4H3M21 12h-9M8 12H3M21 20h-5M12 20H3M14 2v4M8 10v4M16 18v4"/>',
    map: '<path d="M14.106 5.553a2 2 0 0 0 1.788 0l3.659-1.83A1 1 0 0 1 21 4.619v12.764a1 1 0 0 1-.553.894l-4.553 2.277a2 2 0 0 1-1.788 0l-4.212-2.106a2 2 0 0 0-1.788 0l-3.659 1.83A1 1 0 0 1 3 19.381V6.618a1 1 0 0 1 .553-.894l4.553-2.277a2 2 0 0 1 1.788 0z"/><path d="M15 5.764v15"/><path d="M9 3.236v15"/>',
    cloud: '<path d="M17.5 19H9a7 7 0 1 1 6.71-9h1.79a4.5 4.5 0 1 1 0 9Z"/>',
    swords: '<polyline points="14.5 17.5 3 6 3 3 6 3 17.5 14.5"/><line x1="13" x2="19" y1="19" y2="13"/><line x1="16" x2="20" y1="16" y2="20"/><line x1="19" x2="21" y1="21" y2="19"/><polyline points="14.5 6.5 18 3 21 3 21 6 17.5 9.5"/><line x1="5" x2="9" y1="14" y2="18"/><line x1="7" x2="4" y1="17" y2="20"/><line x1="3" x2="5" y1="19" y2="21"/>',
    x: '<path d="M18 6 6 18"/><path d="m6 6 12 12"/>',
    target: '<circle cx="12" cy="12" r="10"/><circle cx="12" cy="12" r="6"/><circle cx="12" cy="12" r="2"/>',
    users: '<path d="M16 21v-2a4 4 0 0 0-4-4H6a4 4 0 0 0-4 4v2"/><circle cx="9" cy="7" r="4"/><path d="M22 21v-2a4 4 0 0 0-3-3.87"/><path d="M16 3.13a4 4 0 0 1 0 7.75"/>',
    undo: '<path d="M3 12a9 9 0 1 0 9-9 9.75 9.75 0 0 0-6.74 2.74L3 8"/><path d="M3 3v5h5"/>',
    shield: '<path d="M20 13c0 5-3.5 7.5-7.66 8.95a1 1 0 0 1-.67-.01C7.5 20.5 4 18 4 13V6a1 1 0 0 1 1-1c2 0 4.5-1.2 6.24-2.72a1.17 1.17 0 0 1 1.52 0C14.51 3.81 17 5 19 5a1 1 0 0 1 1 1z"/>',
    crown: '<path d="M11.562 3.266a.5.5 0 0 1 .876 0L15.39 8.87a1 1 0 0 0 1.516.294L21.183 5.5a.5.5 0 0 1 .798.519l-2.834 10.246a1 1 0 0 1-.956.734H5.81a1 1 0 0 1-.957-.734L2.02 6.02a.5.5 0 0 1 .798-.519l4.276 3.664a1 1 0 0 0 1.516-.294z"/><path d="M5 21h14"/>',
    trend: '<polyline points="22 7 13.5 15.5 8.5 10.5 2 17"/><polyline points="16 7 22 7 22 13"/>',
    cart: '<circle cx="8" cy="21" r="1"/><circle cx="19" cy="21" r="1"/><path d="M2.05 2.05h2l2.66 12.42a2 2 0 0 0 2 1.58h9.78a2 2 0 0 0 1.95-1.57l1.65-7.43H5.12"/>',
    chevronDown: '<path d="m6 9 6 6 6-6"/>',
    coins: '<circle cx="8" cy="8" r="6"/><path d="M18.09 10.37A6 6 0 1 1 10.34 18"/><path d="M7 6h1v4"/><path d="m16.71 13.88.7.71-2.82 2.82"/>',
    alert: '<path d="m21.73 18-8-14a2 2 0 0 0-3.48 0l-8 14A2 2 0 0 0 4 21h16a2 2 0 0 0 1.73-3"/><path d="M12 9v4"/><path d="M12 17h.01"/>',
    lock: '<rect width="18" height="11" x="3" y="11" rx="2" ry="2"/><path d="M7 11V7a5 5 0 0 1 10 0v4"/>',
    unlock: '<rect width="18" height="11" x="3" y="11" rx="2" ry="2"/><path d="M7 11V7a5 5 0 0 1 9.9-1"/>',
    info: '<circle cx="12" cy="12" r="10"/><path d="M12 16v-4"/><path d="M12 8h.01"/>',
    prev: '<path d="m15 18-6-6 6-6"/>',
    next: '<path d="m9 18 6-6-6-6"/>',
    hammer: '<path d="m15 12-8.373 8.373a1 1 0 1 1-3-3L12 9"/><path d="m18 15 4-4"/><path d="m21.5 11.5-1.914-1.914A2 2 0 0 1 19 8.172V7l-2.26-2.26a6 6 0 0 0-4.202-1.756L9 2.96l.92.82A6.18 6.18 0 0 1 12 8.4V10l2 2h1.172a2 2 0 0 1 1.414.586L18.5 14.5"/>',
    trash: '<path d="M3 6h18"/><path d="M19 6v14c0 1-1 2-2 2H7c-1 0-2-1-2-2V6"/><path d="M8 6V4c0-1 1-2 2-2h4c1 0 2 1 2 2v2"/><line x1="10" x2="10" y1="11" y2="17"/><line x1="14" x2="14" y1="11" y2="17"/>',
    list: '<path d="M3 12h.01"/><path d="M3 18h.01"/><path d="M3 6h.01"/><path d="M8 12h13"/><path d="M8 18h13"/><path d="M8 6h13"/>',
    play: '<polygon points="6 3 20 12 6 21 6 3"/>',
    pause: '<rect x="6" y="4" width="4" height="16"/><rect x="14" y="4" width="4" height="16"/>',
    refresh: '<path d="M3 12a9 9 0 0 1 9-9 9.75 9.75 0 0 1 6.74 2.74L21 8"/><path d="M21 3v5h-5"/><path d="M21 12a9 9 0 0 1-9 9 9.75 9.75 0 0 1-6.74-2.74L3 16"/><path d="M8 16H3v5"/>',
    back: '<path d="m12 19-7-7 7-7"/><path d="M19 12H5"/>',
    sparkles: '<path d="M9.937 15.5A2 2 0 0 0 8.5 14.063l-6.135-1.582a.5.5 0 0 1 0-.962L8.5 9.936A2 2 0 0 0 9.937 8.5l1.582-6.135a.5.5 0 0 1 .963 0L14.063 8.5A2 2 0 0 0 15.5 9.937l6.135 1.581a.5.5 0 0 1 0 .964L15.5 14.063a2 2 0 0 0-1.437 1.437l-1.582 6.135a.5.5 0 0 1-.963 0z"/><path d="M20 3v4"/><path d="M22 5h-4"/><path d="M4 17v2"/><path d="M5 18H3"/>'
  };
  const ic = (n) => `<svg class="sfo-i" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">${LUCIDE[n]}</svg>`;
  // the SoulForge star (same as the app icon), traced from the 512 px artwork onto a 24 px grid
  const ICON_SWORDS = '<svg class="sfo-i" viewBox="0 0 24 24" aria-hidden="true"><path fill="#f3b64c" d="M12 3.42 13.78 10.22 21.33 12 13.78 13.78 12 20.58 10.22 13.78 2.67 12 10.22 10.22Z"/><circle cx="12" cy="12" r="2.2" fill="#ff8443"/></svg>', ICON_X = ic('x');
  // Styled with the game's own design tokens (CSS variables on :root) and its pixel-art frame images, so the panel
  // reads as part of the game and follows it if the game is restyled. Fallback values keep it right if they vanish.
  const css = `
  #sfo,#sfo-btn,#sfo-rbtn,#sfo-tac,#sfo-note,.sfo-ask{--sf-text:var(--text,#f3eee6);--sf-muted:var(--muted,#b3aac4);--sf-faint:var(--faint,#7d748f);
    --sf-accent:var(--accent,#f3b54a);--sf-accent2:var(--accent-2,#ff7a3d);--sf-good:var(--good,#5fd07a);--sf-bad:var(--bad,#ff5d5d);
    --sf-panel:var(--panel-solid,#221d31);--sf-panel2:var(--panel-2,#2c2640);--sf-line:var(--line,#ffffff17);
    font-family:var(--font,"Nunito Variable",Nunito,ui-rounded,"Segoe UI",system-ui,sans-serif);font-variant-numeric:tabular-nums;
    -webkit-font-smoothing:antialiased;color:var(--sf-text)}
  svg.sfo-i{width:16px;height:16px;flex:none;vertical-align:-3px}
  /* ---- launcher + quick tactics: same look as the game's HUD buttons */
  #sfo-btn,#sfo-rbtn,#sfo-tac button{background:var(--sf-panel);border:1px solid transparent;border-image:url("/assets/ui/frame_card.png") 5 fill / 10px / 0 stretch;
    image-rendering:pixelated;color:var(--sf-text);font-weight:800;font-size:13px;line-height:1;font-family:inherit;cursor:pointer;display:inline-flex;align-items:center;gap:7px;
    box-shadow:0 3px 0 #0006;transition:filter .12s}
  #sfo-btn{position:fixed;left:12px;bottom:12px;touch-action:none;user-select:none;z-index:99999;padding:9px 14px;font-size:14px;color:var(--sf-accent)}
  #sfo-btn svg.sfo-i{width:18px;height:18px}
  #sfo-btn:hover,#sfo-tac button:hover{filter:brightness(1.18)}
  #sfo-tac{position:fixed;z-index:99999;display:flex;gap:6px}
  #sfo-tac button{padding:8px 11px}
  #sfo-tac button.on{color:#2a1a08;border-image:none;border-color:transparent;background:linear-gradient(#ffc65e,#e9962f)}
  #sfo-tac button.wait{opacity:.6;cursor:progress}
  #sfo-btn:focus-visible,#sfo-tac button:focus-visible{outline:2px solid var(--sf-accent);outline-offset:2px}
  /* ---- confirmation dialog: the panel's own frame, text and buttons */
  .sfo-ask{position:fixed;inset:0;z-index:2147483647;background:#0009;display:flex;align-items:center;justify-content:center}
  .sfo-ask .dlg{max-width:440px;box-sizing:border-box;padding:16px 18px 14px;background:var(--sf-panel);border:1px solid transparent;
    border-image:url("/assets/ui/frame_tabbar.png") 6 fill / 12px / 0 stretch;image-rendering:pixelated;box-shadow:0 10px 30px #000a;font-size:13px;line-height:1.5}
  .sfo-ask .t{margin:0 0 6px;display:flex;align-items:center;gap:8px;font-size:15px;font-weight:900;color:var(--sf-accent)}
  .sfo-ask .t svg.sfo-i{width:18px;height:18px}
  .sfo-ask .m{white-space:pre-wrap;margin:0 0 14px;color:var(--sf-text)}
  .sfo-ask .row{display:flex;gap:8px;justify-content:flex-end}
  .sfo-ask button{background:var(--sf-panel2);border:1px solid var(--sf-line);color:var(--sf-text);font-weight:800;font-size:13px;line-height:1;font-family:inherit;
    padding:9px 14px;cursor:pointer;border-radius:0}
  .sfo-ask button:hover{border-color:color-mix(in srgb,var(--sf-accent) 60%,var(--sf-line))}
  .sfo-ask button.pri{background:linear-gradient(#ffc65e,#e9962f);border-color:transparent;color:#2a1a08}
  .sfo-ask button.pri:hover{filter:brightness(1.08)}
  .sfo-ask button:focus-visible{outline:2px solid var(--sf-accent);outline-offset:2px}
  /* ---- panel: the game's sidebar frame */
  #sfo{position:fixed;z-index:99999;width:452px;box-sizing:border-box;display:flex;flex-direction:column;gap:10px;overflow:hidden;
    padding:14px 16px 14px;background:var(--sf-panel);border:1px solid transparent;
    border-image:url("/assets/ui/frame_tabbar.png") 6 fill / 12px / 0 stretch;image-rendering:pixelated;
    font-size:13px;line-height:1.45;box-shadow:0 10px 30px #000a}
  #sfo *{box-sizing:border-box}
  #sfo .hd{display:flex;align-items:center;gap:8px}
  #sfo .hd h3{margin:0;flex:1;display:flex;align-items:center;gap:8px;font-size:16px;font-weight:900;color:var(--sf-accent);letter-spacing:.2px}
  #sfo .hd h3 svg.sfo-i{width:20px;height:20px}
  #sfo .pill{font-size:11px;font-weight:800;color:var(--sf-muted);background:#ffffff0d;border:1px solid var(--sf-line);padding:3px 8px;white-space:nowrap}
  #sfo .pill.on{color:var(--sf-good);border-color:color-mix(in srgb,var(--sf-good) 45%,transparent)}
  #sfo .x{background:none;border:0;color:var(--sf-muted);width:30px;height:30px;display:grid;place-items:center;cursor:pointer;padding:0}
  #sfo .x:hover{color:var(--sf-text);background:#ffffff12}
  /* tabs: one row; the selected tab gets color + underline (2 cues), like the game's chat tabs */
  #sfo .tabs{display:flex;gap:0;border-bottom:1px solid var(--sf-line);margin:0 -2px}
  #sfo .tabs button{flex:1 1 auto;min-width:0;min-height:34px;background:none;border:0;border-bottom:2px solid transparent;color:var(--sf-muted);
    font-weight:800;font-size:12.5px;line-height:1;font-family:inherit;cursor:pointer;display:flex;align-items:center;justify-content:center;gap:5px;padding:0 4px;white-space:nowrap}
  #sfo .tabs button svg.sfo-i{width:15px;height:15px}
  #sfo .tabs button:hover{color:var(--sf-text)}
  #sfo .tabs button.on{color:var(--sf-accent);border-bottom-color:var(--sf-accent)}
  #sfo .pane{display:flex;flex-direction:column;gap:10px;min-height:0}
  #sfo .lead{color:var(--sf-muted);font-size:12.5px;margin:0;display:flex;gap:6px;align-items:flex-start}
  #sfo .lead .inf{color:var(--sf-faint);cursor:help;margin-top:1px}
  #sfo .lead .inf:hover{color:var(--sf-text)}
  /* cards: the game's item/card frame */
  #sfo .card{background:var(--sf-panel2);border:1px solid transparent;border-image:url("/assets/ui/frame_card.png") 5 fill / 10px / 0 stretch;padding:10px 12px}
  #sfo .card.warn{border-image:none;border-color:color-mix(in srgb,var(--sf-bad) 55%,transparent);background:color-mix(in srgb,var(--sf-bad) 12%,var(--sf-panel))}
  #sfo .ch{display:flex;align-items:center;justify-content:space-between;gap:8px;margin:0 0 6px;font-size:12px;font-weight:800;color:var(--sf-muted)}
  #sfo .ch b{color:var(--sf-text);font-size:13px}
  #sfo .acts{display:flex;gap:8px;align-items:center;flex-wrap:wrap}
  #sfo .hint{color:var(--sf-faint);font-size:11.5px}
  /* buttons: same as the game's .btn / .btn.primary */
  #sfo .b{background:var(--sf-panel2);border:1px solid var(--sf-line);color:var(--sf-text);font-weight:800;font-size:13px;line-height:1;font-family:inherit;padding:9px 13px;cursor:pointer;
    display:inline-flex;align-items:center;gap:6px;white-space:nowrap;border-radius:0}
  #sfo .b:hover{border-color:color-mix(in srgb,var(--sf-accent) 60%,var(--sf-line))}
  #sfo .b.pri{background:linear-gradient(#ffc65e,#e9962f);border-color:transparent;color:#2a1a08}
  #sfo .b.pri:hover{filter:brightness(1.08)}
  #sfo .b.sm{padding:6px 9px;font-size:12px}
  #sfo .b:disabled{opacity:.4;filter:grayscale(.6) brightness(.7);cursor:default}
  #sfo .b:focus-visible,#sfo .tabs button:focus-visible,#sfo select:focus-visible,#sfo input:focus-visible,#sfo .x:focus-visible{outline:2px solid var(--sf-accent);outline-offset:1px}
  /* switch rows: like the game's settings; the switch takes effect immediately */
  #sfo .sw{display:flex;align-items:center;justify-content:space-between;gap:12px;padding:8px 0;cursor:pointer}
  #sfo .sw + .sw{border-top:1px solid #ffffff0f}
  #sfo .sw .t{display:flex;flex-direction:column;min-width:0}
  #sfo .sw .t b{font-size:13px;font-weight:800}
  #sfo .sw .t span{font-size:11.5px;color:var(--sf-muted)}
  #sfo .sw.off .t{opacity:.45}
  #sfo input[type=number]{appearance:textfield;-moz-appearance:textfield}
  #sfo input[type=number]::-webkit-inner-spin-button,#sfo input[type=number]::-webkit-outer-spin-button{-webkit-appearance:none;margin:0}
  #sfo input.tg{appearance:none;-webkit-appearance:none;flex:none;width:38px;height:22px;margin:0;border:1px solid var(--sf-line);background:#0000004d;
    position:relative;cursor:pointer;transition:background .15s}
  #sfo input.tg::after{content:"";position:absolute;top:3px;left:3px;width:14px;height:14px;background:var(--sf-muted);transition:transform .15s,background .15s}
  #sfo input.tg:checked{background:linear-gradient(#ffc65e,#e9962f);border-color:transparent}
  #sfo input.tg:checked::after{transform:translateX(16px);background:#2a1a08}
  #sfo input.tg:disabled{opacity:.4;cursor:default}
  /* hero rows */
  #sfo .hr{display:flex;align-items:center;gap:10px;padding:6px 0}
  #sfo .hr + .hr{border-top:1px solid #ffffff0f}
  #sfo .hr .n{flex:1;min-width:0}
  #sfo .hr .n b{font-weight:800}
  #sfo .hr .n span{color:var(--sf-muted);font-size:12px}
  #sfo select,#sfo input[type=number]{background:#00000059;border:1px solid #ffffff17;color:var(--sf-text);font-weight:700;font-size:12.5px;font-family:inherit;height:30px;padding:0 8px;border-radius:8px}
  #sfo select option{background:var(--sf-panel)}
  /* result lists: rows with hairlines, paged instead of scrolled */
  #sfo .rows{display:flex;flex-direction:column}
  #sfo .r{padding:7px 0;display:flex;gap:10px;align-items:center}
  #sfo .r + .r{border-top:1px solid #ffffff0f}
  #sfo .r .m{flex:1;min-width:0}
.ub{margin-top:8px;border:1px solid var(--sf-line);border-radius:8px;background:#0000001f;overflow:hidden}
.ub-h{display:flex;justify-content:space-between;align-items:baseline;gap:8px;padding:6px 10px;background:#ffffff08;border-bottom:1px solid var(--sf-line)}
.ub-h b{font-size:12.5px;color:var(--sf-accent2)}.ub-h span{font-size:11px;color:var(--sf-muted)}
.ub-r{display:flex;gap:10px;align-items:center;padding:6px 10px}.ub-r+.ub-r{border-top:1px solid #ffffff0a}.ub-r .m{flex:1;min-width:0}.ub-r .s{font-size:11px;color:var(--sf-muted)}
.ugt{font-size:10.5px;padding:0 5px;border-radius:4px;border:1px solid var(--sf-line);color:var(--sf-accent2);vertical-align:1px}.ugt.bad{border-color:var(--sf-bad);color:var(--sf-bad)}.ub b.dn{color:var(--sf-bad)}
.usts{display:flex;gap:6px;margin:6px 0 2px}
.ust{flex:1;text-align:center;padding:4px 2px;border:1px solid var(--sf-line);border-radius:6px;background:#0000001f}
.ust b{display:block;font-size:16px;line-height:1.1}
.ust span{font-size:10.5px;color:var(--sf-muted)}
.ust.bad{border-color:var(--sf-bad)}.ust.bad b{color:var(--sf-bad)}
.ust.dim b{color:var(--sf-muted)}
  #sfo .r .m > div{white-space:nowrap;overflow:hidden;text-overflow:ellipsis}
  #sfo .r .s{color:var(--sf-muted);font-size:12px}
  #sfo .r.cur .m > div:first-child{color:var(--sf-accent)}
  #sfo .kv{display:grid;grid-template-columns:auto 1fr;gap:3px 12px;font-size:12.5px}
  #sfo .kv dt{color:var(--sf-muted)}#sfo .kv dd{margin:0;text-align:right}
  #sfo .verdict{display:flex;gap:8px;align-items:flex-start;font-weight:800;font-size:13px}
  #sfo .verdict svg.sfo-i{color:var(--sf-good);margin-top:1px}
  #sfo .pg{display:flex;align-items:center;justify-content:flex-end;gap:6px;margin-top:6px;font-size:12px;color:var(--sf-muted)}
  #sfo .pg button{background:var(--sf-panel2);border:1px solid var(--sf-line);color:var(--sf-text);width:28px;height:26px;display:grid;place-items:center;cursor:pointer;padding:0}
  #sfo .pg button:disabled{opacity:.35;cursor:default}
  #sfo .log div{white-space:nowrap;overflow:hidden;text-overflow:ellipsis;font-size:12px;color:var(--sf-muted)}
  #sfo .up{color:var(--sf-good)}#sfo .down{color:var(--sf-bad)}#sfo .muted{color:var(--sf-muted)}
  #sfo table{width:100%;border-collapse:collapse}
  /* status line: the game's toast style */
  #sfo .st{display:flex;align-items:center;gap:8px;padding:7px 10px;font-weight:800;font-size:12.5px;line-height:1.3;color:var(--sf-text);
    background:linear-gradient(#2a2340,#1d182c);box-shadow:0 0 0 2px #0c0a10,inset 0 0 0 1px #ffffff12}
  #sfo .st:empty{display:none}
  /* sub-views inside a tab: a compact segmented control */
  #sfo .seg{display:flex;border:1px solid var(--sf-line)}
  #sfo .seg button{flex:1 1 0;min-width:0;background:none;border:0;color:var(--sf-muted);font-weight:800;font-size:12px;line-height:1;font-family:inherit;padding:7px 2px;cursor:pointer;white-space:nowrap}
  #sfo .seg button + button{border-left:1px solid var(--sf-line)}
  #sfo .seg button:hover{color:var(--sf-text)}
  #sfo .seg button.on{background:color-mix(in srgb,var(--sf-accent) 18%,transparent);color:var(--sf-accent)}
  #sfo .seg button:focus-visible{outline:2px solid var(--sf-accent);outline-offset:-2px}
  #sfo.tight{gap:6px;padding:10px 12px}#sfo.tight .card{padding:7px 10px}#sfo.tight .sw{padding:4px 0}#sfo.tight .hr{padding:3px 0}
  #sfo.tight .b{padding:7px 11px}#sfo.tight .tabs button{min-height:30px}#sfo.tight .ch{margin-bottom:3px}
  #sfo .st::before{content:"";flex:none;width:8px;height:8px;background:var(--sf-accent)}
  #sfo .st{cursor:pointer}#sfo .st:not(.full):not(:empty){display:block;white-space:nowrap;overflow:hidden;text-overflow:ellipsis}
  #sfo .st:not(.full)::before{display:inline-block;margin-right:8px;vertical-align:1px}
  /* party slots: three dropdowns in one row */
  #sfo .slots{display:grid;grid-template-columns:repeat(3,1fr);gap:8px}
  #sfo .slots label{display:flex;flex-direction:column;gap:3px;font-size:11.5px;font-weight:800;color:var(--sf-muted)}
  #sfo .slots select{width:100%}
  /* header: version, the run/pause pill (a real button), creator's list */
  #sfo .hd .ver{font-size:10px;font-weight:700;color:var(--sf-faint);margin-left:2px;align-self:flex-end;padding-bottom:2px}
  #sfo button.pill{display:inline-flex;align-items:center;gap:5px;cursor:pointer;font-family:inherit;line-height:1;padding:5px 9px}
  #sfo button.pill svg.sfo-i{width:12px;height:12px}
  #sfo button.pill:not(.on){color:var(--sf-bad);border-color:color-mix(in srgb,var(--sf-bad) 45%,transparent)}
  #sfo button.pill:hover{filter:brightness(1.2)}
  #sfo button.pill:focus-visible{outline:2px solid var(--sf-accent);outline-offset:1px}
  #sfo .x.on{color:var(--sf-accent);background:color-mix(in srgb,var(--sf-accent) 14%,transparent)}
  /* Automation: one section per group, like the game's own settings lists */
  #sfo .grp{background:var(--sf-panel2);border:1px solid transparent;border-image:url("/assets/ui/frame_card.png") 5 fill / 10px / 0 stretch}
  #sfo .grp>summary{list-style:none;display:flex;align-items:center;gap:8px;padding:9px 12px;cursor:pointer;user-select:none}
  #sfo .grp>summary::-webkit-details-marker{display:none}
  #sfo .grp>summary b{flex:1;font-size:12px;font-weight:900;letter-spacing:.6px;text-transform:uppercase;color:var(--sf-accent)}
  #sfo .grp>summary:hover b{filter:brightness(1.15)}
  #sfo .grp>summary:focus-visible{outline:2px solid var(--sf-accent);outline-offset:-2px}
  #sfo .grp .cnt{font-size:11px;font-weight:800;color:var(--sf-faint);display:inline-flex;align-items:center;gap:5px}
  #sfo .grp .cnt.on{color:var(--sf-good)}#sfo .grp .cnt.on::before{content:"";width:6px;height:6px;background:var(--sf-good)}
  #sfo .grp .chev{color:var(--sf-muted);display:inline-flex;transition:transform .15s}#sfo .grp[open] .chev{transform:rotate(180deg)}
  #sfo .grp .body{padding:0 12px 8px;border-top:1px solid #ffffff0f}
  #sfo .grp + .grp{margin-top:-4px}
  #sfo .sw.sub{margin-left:14px;padding-left:10px;border-left:2px solid color-mix(in srgb,var(--sf-accent) 35%,transparent)}
  #sfo .sw + .sw.sub{border-top:0}
  #sfo div.sub{margin:0 0 6px 14px;padding:6px 0 4px 10px;border-left:2px solid color-mix(in srgb,var(--sf-accent) 35%,transparent);display:flex;flex-direction:column;gap:4px}
  #sfo p.sub{margin:0 0 6px 24px}
  #sfo .souls .ch{margin:6px 0 0}#sfo .souls input[type=range]{accent-color:var(--sf-accent)}
  #sfo .step{display:flex;gap:4px;align-items:center}#sfo .step input{width:52px;text-align:right}#sfo .step .b{padding:4px 7px}
  #sfo .small{font-size:11.5px}#sfo .foot{display:flex;align-items:center;gap:6px;margin:0}#sfo .foot .inf{color:var(--sf-faint);cursor:help}
  #sfo .card.empty{display:flex;gap:10px;align-items:flex-start;border-image:none;border:1px dashed color-mix(in srgb,var(--sf-accent) 45%,transparent);background:color-mix(in srgb,var(--sf-accent) 6%,var(--sf-panel2))}
  #sfo .card.empty>svg.sfo-i{color:var(--sf-accent);width:20px;height:20px;margin-top:1px}
  #sfo .dot{display:inline-block;width:7px;height:7px;border-radius:50%;background:var(--sf-faint);vertical-align:1px}#sfo .dot.on{background:var(--sf-good)}
  #sfo .partyres:empty,#sfo .bmres:empty,#sfo .slres:empty,#sfo .advres:empty{display:none}`;
  const style = document.createElement('style');
  // hidden until you're signed in and the game has loaded your save (sign-in screen, loading screen: nothing shows)
  style.textContent = css + '\nhtml:not(.sfo-in) #sfo-btn,html:not(.sfo-in) #sfo-rbtn,html:not(.sfo-in) #sfo-tac,html:not(.sfo-in) #sfo,html:not(.sfo-in) #sfo-note{display:none!important}';
  document.head.appendChild(style);
  const syncSignedIn = () => {
    const on = !!liveSave();
    if (on !== document.documentElement.classList.contains('sfo-in')) {
      document.documentElement.classList.toggle('sfo-in', on);
      if (on) try { placeBtn(); } catch (_) { /* not set up yet */ }
    }
    return on;
  };
  // 1 s checks only while waiting for the sign-in; after that a slow check catches a sign-out
  const signInWait = setInterval(() => { if (syncSignedIn()) clearInterval(signInWait); }, 1000);
  setInterval(syncSignedIn, 5000);

  // Our own confirmation (Claude's built-in browser answers "Cancel" by itself to confirm() boxes)
  /** A yes/no question in the panel's own look (the game's frame, text and buttons). Enter confirms, Esc or a click
   *  outside cancels. */
  function askOk(text) {
    return new Promise((resolve) => {
      const bg = document.createElement('div');
      bg.className = 'sfo-ask';
      bg.innerHTML = `<div class="dlg" role="alertdialog" aria-modal="true" aria-labelledby="sfo-ask-t"><p class="t" id="sfo-ask-t">${ICON_SWORDS}Optimizer</p><p class="m"></p>`
        + '<div class="row"><button type="button" data-k="0">Cancel</button><button type="button" class="pri" data-k="1">Confirm</button></div></div>';
      bg.querySelector('.m').textContent = text;
      const done = (ok) => { document.removeEventListener('keydown', key, true); bg.remove(); resolve(ok); };
      const key = (e) => { if (e.key === 'Escape' || e.key === 'Enter') { e.preventDefault(); e.stopPropagation(); done(e.key === 'Enter'); } };
      bg.querySelectorAll('button').forEach((b) => { b.onclick = (e) => { e.stopPropagation(); done(b.dataset.k === '1'); }; });
      bg.onclick = (e) => { if (e.target === bg) done(false); };
      document.addEventListener('keydown', key, true);
      document.body.appendChild(bg);
      bg.querySelector('.pri').focus();
    });
  }

  const btn = document.createElement('button');
  btn.id = 'sfo-btn';
  btn.title = 'Click: open · Drag: move · Alt+click: back to the corner';
  document.body.appendChild(btn);
  // the render switch sits right of the Optimizer button: eye = game drawn, closed eye = paused (saves the GPU/CPU)
  // a part of the Optimizer button (absolutely placed just right of it), so the two always move and resize together
  const rbtn = document.createElement('span');
  rbtn.id = 'sfo-rbtn';
  rbtn.setAttribute('role', 'button');
  rbtn.tabIndex = 0;
  {
    const st = document.createElement('style');
    st.textContent = '#sfo-rbtn{position:absolute;left:calc(100% + 7px);top:-1px;height:calc(100% + 2px);box-sizing:border-box;padding:0 11px;cursor:pointer;font-size:14px;color:var(--sf-accent);display:flex;align-items:center;justify-content:center}'
      + '#sfo-rbtn svg{width:18px;height:18px}'
      + 'html.sfo-norender #sfo-rbtn{color:var(--sf-text,#e9e2f5);opacity:.8}'
      + 'html.sfo-norender canvas{filter:brightness(.3) saturate(.4)}'
      // the chat's endless CSS animations (name glows, orbiting souls…) repaint every frame: frozen too, they resume where they stopped
      // the game's CSS transitions (HP/MP bars slide to every new value, many times a second in a fight) keep a visible window
      // laying out and repainting at the monitor's refresh rate: off while the view is paused, so a bar jumps to its value
      // (the game waits on no transition). Measured on a visible window: 232 → 7 layouts/s, renderer + GPU ~122% → ~35% of a
      // core. The optimizer's own panel (#sfo…) keeps its transitions.
      + 'html.sfo-norender body *:not([id^="sfo"]):not([id^="sfo"] *),html.sfo-norender body *:not([id^="sfo"]):not([id^="sfo"] *)::before,'
      + 'html.sfo-norender body *:not([id^="sfo"]):not([id^="sfo"] *)::after{transition:none!important}'
      ;
    document.head.appendChild(st);
  }
  const EYE_ON = '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M2 12s3.6-7 10-7 10 7 10 7-3.6 7-10 7S2 12 2 12z"/><circle cx="12" cy="12" r="3"/></svg>';
  const EYE_OFF = '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M3 3l18 18"/><path d="M10.6 5.1A10 10 0 0 1 12 5c6.4 0 10 7 10 7a17 17 0 0 1-3.2 4.1M6.6 6.6A17 17 0 0 0 2 12s3.6 7 10 7a9.6 9.6 0 0 0 5.4-1.6"/><path d="M9.9 9.9a3 3 0 0 0 4.2 4.2"/></svg>';
  const paintRender = () => {
    rbtn.innerHTML = renderOff ? EYE_OFF : EYE_ON;
    rbtn.title = renderOff ? 'Game view paused (the game keeps playing). Click to show it' : 'Pause the game view to save CPU/GPU (the game keeps playing)';
    document.documentElement.classList.toggle('sfo-norender', renderOff);
  };
  const placeRender = () => {}; // the eye lives inside the button now
  rbtn.addEventListener('pointerdown', (e) => e.stopPropagation()); // no drag, no panel from the eye
  rbtn.addEventListener('click', (e) => { e.stopPropagation(); setRender(renderOff); paintRender(); });
  rbtn.addEventListener('keydown', (e) => { if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); e.stopPropagation(); setRender(renderOff); paintRender(); } });
  paintRender();
  const box = document.createElement('div');
  box.id = 'sfo';
  box.style.display = 'none';
  document.body.appendChild(box);
  // just the name; during an action or a notice it shows what's happening. What's turned on is in the tooltip (hover)
  {
    const st = document.createElement('style');
    // a still star coloured by state (no animation: one running animation keeps the whole window redrawing, ~80% of a core)
    st.textContent = '#sfo-btn{display:inline-flex;align-items:center;gap:8px}'
      + '#sfo-btn .sfo-st{display:inline-flex;align-items:center;justify-content:center;width:22px;height:22px;margin:-3px 0 -3px -4px;border-radius:6px;cursor:pointer;color:#e0524f;background:#e0524f1f;box-shadow:inset 0 0 0 1px #e0524f66}'
      + '#sfo-btn .sfo-ver{font-size:9px;line-height:1;margin-left:-3px;align-self:flex-end;color:var(--sf-faint);opacity:.85;font-variant-numeric:tabular-nums;letter-spacing:.02em}'
      + '#sfo-btn .sfo-st:hover{filter:brightness(1.25)}#sfo-btn .sfo-st svg{width:12px;height:12px;fill:currentColor}'
      + '#sfo-btn.sfo-live .sfo-st{color:#4fd67a;background:#4fd67a1f;box-shadow:inset 0 0 0 1px #4fd67a66}'
      + '#sfo-btn.sfo-work .sfo-st{color:#4fd67a;background:#4fd67a33;box-shadow:inset 0 0 0 1px #4fd67a99}'; // working: green, a bit stronger (yellow read as paused)
    document.head.appendChild(st);
  }  const btnLabel = document.createElement('span');
  btn.textContent = '';
  // the state icon doubles as the Auto switch: ▶ on (green, yellow while working), ❚❚ paused, ■ safety stop (red)
  const ST_PLAY = '<svg viewBox="0 0 12 12"><path d="M2.5 1.2v9.6L10.6 6z"/></svg>', ST_PAUSE = '<svg viewBox="0 0 12 12"><path d="M2 1.2h3v9.6H2zM7 1.2h3v9.6H7z"/></svg>', ST_STOP = '<svg viewBox="0 0 12 12"><path d="M1.8 1.8h8.4v8.4H1.8z"/></svg>';
  const stIcon = document.createElement('span');
  stIcon.className = 'sfo-st';
  btn.appendChild(stIcon);
  btn.appendChild(btnLabel);
  // the version, tiny and faint, for a quick check at a glance
  const verTag = document.createElement('span');
  verTag.className = 'sfo-ver';
  verTag.textContent = 'v' + VERSION;
  btn.appendChild(verTag);
  btn.appendChild(rbtn);
  const setBtn = (extra) => {
    // a safety pause outranks everything else on the button ("stopped" also flags it in the desktop app's tray)
    if (!extra && GUARD.reason) extra = 'stopped: ' + GUARD.reason.slice(0, 48);
    else if (!extra && window.__sfdPause) extra = 'paused (open in another window)';
    else if (!extra && autoPaused()) extra = 'auto paused';
    btnLabel.textContent = 'Optimizer' + (extra ? ` · ${extra}` : '');
    // the star shows the state: twinkles while automatic play is on, spins while it's working, still when paused
    const live = !GUARD.reason && !window.__sfdPause && !autoPaused();
    btn.classList.toggle('sfo-live', live);
    btn.classList.toggle('sfo-work', live && !!window.__sfoWork);
    const stopped = !!(GUARD.reason || window.__sfdPause), st = stopped ? 'stop' : live ? 'play' : 'pause';
    if (stIcon.dataset.s !== st) { stIcon.dataset.s = st; stIcon.innerHTML = st === 'stop' ? ST_STOP : st === 'play' ? ST_PLAY : ST_PAUSE; }
    stIcon.title = stopped ? 'Stopped: ' + (GUARD.reason || 'open in another window') + '. Click to resume.' : live ? (window.__sfoWork ? 'Automatic play is on and working now. Click to pause it.' : 'Automatic play is on. Click to pause it.') : 'Automatic play is paused. Click to resume.';
    btn.title = 'Click: open · Drag: move · Alt+click: back to the corner' + '\n' + 'Auto-optimize: ' + (lsGet(LS.auto, true) ? 'on' : 'off') + ' · Auto-forge: ' + (lsGet(LS.autoForge, false) ? 'on' : 'off');
  };
  setBtn();
  onGuardTrip = (reason) => { setBtn(); notify('Safety stop: ' + reason + '. Automatic work is paused; click Optimizer to resume.'); };
  window.addEventListener('sfd-pause', () => setBtn());

  let PLAN = null, BUSY = false, FORGE = null;
  const esc = (s) => String(s).replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c]));
  const fmt = (x) => (x >= 1000 ? Math.round(x).toLocaleString('en-US') : x.toFixed(1));
  const pct = (a, b) => {
    const p = (b / a - 1) * 100;
    if (!isFinite(p) || Math.abs(p) < 0.05) return '<span class="muted">=</span>';
    return `<span class="${p > 0 ? 'up' : 'down'}">${p > 0 ? '+' : ''}${p.toFixed(1)}%</span>`;
  };
  const itemName = (it) => {
    if (!it) return '<i class="muted">empty</i>';
    const d = GAME.B[it.defId];
    const aff = (it.affixes || []).map((a) => `+${a.value} ${String(a.stat).toUpperCase()}`).join(' ');
    return esc(`${d ? d.name : it.defId} (${GAME.Ne[it.rarity] || 'r' + it.rarity}${it.refine ? ' +' + it.refine : ''}${it.stars ? ' ' + it.stars + '★' : ''})`)
      + (aff ? ` <span class="muted">[${esc(aff)}]</span>` : '');
  };
  // ---- live status: one line by the Optimizer button that always says what it's doing. While a check runs, the
  // current step; otherwise where the party is and why (in town: the errand, or "not by the optimizer" + when it
  // goes back). Hidden while the panel is open (the panel has its own status line). Refreshes every 15 s, and
  // touches the page only when the text changes.
  let NOW = { text: '', at: 0, f: null }, TOWN_WHY = '';
  const STAT_T0 = Date.now();
  {
    const st = document.createElement('style');
    st.textContent = '#sfo-stat{position:fixed;z-index:99998;max-width:380px;box-sizing:border-box;padding:4px 10px;font-size:12px;line-height:1.35;'
      + 'color:var(--sf-text,#e9e2f5);background:color-mix(in srgb,var(--sf-panel,#221d31) 92%,transparent);border:1px solid #6a5a8c88;border-radius:3px;'
      + 'white-space:nowrap;overflow:hidden;text-overflow:ellipsis;cursor:pointer;box-shadow:0 3px 10px #0008}'
      + '#sfo-stat b{color:#4fd67a;font-weight:800}#sfo-stat .dn{color:#ff6b6b;font-weight:800}'
      // progress: a thin bar along the line's bottom edge (no animation: it moves only when the progress does)
      + '#sfo-stat .pb{position:absolute;left:0;right:0;bottom:0;height:3px;background:#ffffff14;border-radius:0 0 3px 3px;overflow:hidden}'
      + '#sfo-stat .pb>i{display:block;height:100%;background:#4fd67a;transition:width .4s ease-out}'; // green = running, red = stopped or paused
    document.head.appendChild(st);
  }
  const statEl = document.createElement('div');
  statEl.id = 'sfo-stat';
  statEl.onclick = () => btn.click();
  document.body.appendChild(statEl);
  const mapLabel = (m, st) => `${(GAME && GAME.MAPS[m] && GAME.MAPS[m].name) || m}${st ? ' ' + st : ''}`;
  const statAgo = (ms) => { const m = Math.round(ms / 60000); return m < 1 ? 'just now' : m < 60 ? `${m} min ago` : `${Math.round(m / 6) / 10} h ago`; };
  let STAT_TXT = '';
  function paintStat() {
    let html = '', title = '';
    try {
      const S = store(), st = S && S.getState(), sv = st && st.save;
      const working = (BUSY || (typeof ADV_RUNNING !== 'undefined' && ADV_RUNNING)) && NOW.text && Date.now() - NOW.at < 10 * 60 * 1000;
      if (!sv) html = 'Waiting for the game to load…';
      else if (GUARD.reason) html = `<span class="dn">Stopped: ${esc(GUARD.reason)}</span> · click the button to resume`;
      else if (SELF_FAIL.length && !BUSY) html = `<span class="dn">Broken after a game update:</span> ${esc(SELF_FAIL.map((f) => f.split(':')[0]).join(', '))}`;
      else if (window.__sfdPause) html = '<span class="dn">Paused:</span> this account is open in another window';
      else if (autoPaused()) html = '<span class="dn">Paused</span> · nothing runs on its own (Auto to resume)';
      else if (working) {
        const where = st.atCamp ? ' · at the Camp' : inTown() ? ' · in town' : '';
        html = `<b>Working:</b> ${esc(NOW.text)}${where}${esc(progTail())}`
          + (NOW.f != null ? `<i class="pb"><i style="width:${(NOW.f * 100).toFixed(1)}%"></i></i>` : '');
      } else if (sv.dungeon) html = `<b>In a dungeon</b>${sv.dungeon.id ? ': ' + esc(String(sv.dungeon.id).replace(/_/g, ' ')) : ''} · back to hunting when it ends`;
      else if (st.atCamp || inTown()) {
        const ours = CAMP_BY_US && TOWN_WHY;
        const since = Math.max(TOWN_SINCE || Date.now(), USER_INPUT_AT);
        const left = Math.max(0, Math.ceil((since + CFG.townIdleSec * 1000 - Date.now()) / 1000));
        html = ours ? `<b>${st.atCamp ? 'At the Camp' : 'In town'}:</b> ${esc(TOWN_WHY)}`
          : `<b>${st.atCamp ? 'At the Camp' : 'In town'}</b> · back to hunting ${left ? `in ${left} s (your clicks restart it)` : 'now'}`;
      } else {
        const m = sv.lastHuntMap || sv.mapId;
        // the real last check (saved only when one ran); before the first one, when it comes
        const lr = advCfg('lastRun', 0), due = typeof ADV_LAST_RUN !== 'undefined' && ADV_LAST_RUN ? ADV_LAST_RUN + CFG.advMinGapSec * 1000 : 0;
        const last = lr && lr > STAT_T0 - 6 * 3600 * 1000 ? ` · last check ${statAgo(Date.now() - lr)}` : due > Date.now() ? ` · first check in ~${Math.max(1, Math.ceil((due - Date.now()) / 60000))} min` : ' · first check starting';
        const hold = advCfg('travelAt', null), held = hold && hold.t && Date.now() - hold.t < 3 * 3600 * 1000 && advCfg('travelSeen', null) === null ? '' : '';
        html = `<b>Hunting</b> ${esc(mapLabel(m, sv.stage))}${last}${held}`;
      }
      title = html.replace(/<[^>]+>/g, '');
      // the line stays short (the bar shows the progress); hovering gives the details
      if (working) title += (NOW.detail ? '\n' + NOW.detail : '') + (NOW.f != null ? `\n${Math.floor(NOW.f * 100)}% done` : '');
    } catch (_) { return; }
    if (html + title === STAT_TXT) return;
    const htmlChanged = statEl.dataset.h !== html;
    STAT_TXT = html + title; if (htmlChanged) { statEl.innerHTML = html; statEl.dataset.h = html; } statEl.title = title + '\nClick: open the Optimizer';
    posStat();
  }
  // under the button (above it when the button sits in the lower half), left-aligned with it; hidden with the panel open
  function posStat() {
    if (typeof placeRender === 'function') placeRender();
    const open = box.style.display !== 'none';
    statEl.style.display = open ? 'none' : '';
    if (open) return;
    const r = btn.getBoundingClientRect(), w = statEl.offsetWidth || 300;
    // beside the button on its own row (left, else right of the eye), so it never stacks over the game's cards below
    const eyeR = (document.getElementById('sfo-rbtn') || btn).getBoundingClientRect().right;
    const sideX = r.left - w - 8 > 4 ? r.left - w - 8 : eyeR + 8 + w < window.innerWidth - 4 ? eyeR + 8 : null;
    if (sideX != null) {
      statEl.style.left = sideX + 'px'; statEl.style.top = Math.round(r.top + (r.height - (statEl.offsetHeight || 24)) / 2) + 'px'; statEl.style.bottom = 'auto'; return;
    }
    statEl.style.left = Math.max(4, Math.min(window.innerWidth - w - 4, r.left)) + 'px';
    if (r.top < window.innerHeight / 2) { statEl.style.top = (r.bottom + 4) + 'px'; statEl.style.bottom = 'auto'; }
    else { statEl.style.bottom = (window.innerHeight - r.top + 4) + 'px'; statEl.style.top = 'auto'; }
  }
  // Progress of the current action: a fraction given by the step (doing(text, 0.4)), or read from the text's own count
  // ("Dismantling 3/60…", "Scoring lineups… (120/430)"). A step made of parts passes its overall fraction itself.
  // The time left is estimated from the pace so far; with no count, the time spent shows.
  let TASK = { at: 0, f: 0, f0: 0, key: '' };
  const doing = (t, frac, detail) => {
    if (!t) return;
    const text = String(t).replace(/<[^>]+>/g, ''), now = Date.now();
    let f = typeof frac === 'number' ? frac : null;
    if (f == null) { const m = text.match(/(\d[\d,]*)\s*(?:\/|of)\s*(\d[\d,]*)/); if (m) { const a = +m[1].replace(/,/g, ''), b = +m[2].replace(/,/g, ''); if (b > 1 && a <= b) f = a / b; } }
    if (f != null) f = Math.max(0, Math.min(1, f));
    // a new action starts the clock: nothing was running, or the progress went backwards
    // (a different action, or the same one with its progress going backwards); the pace is measured from where it started
    const key = text.replace(/[\d,.]+/g, '#');
    const fresh = !NOW.text || now - NOW.at > 60000 || key !== TASK.key || (f != null && f + 0.02 < TASK.f) || (f == null && TASK.f > 0);
    if (fresh) TASK = { at: now, f: f || 0, f0: f || 0, key };
    if (f != null) TASK.f = f;
    NOW = { text, at: now, f, detail: detail ? String(detail) : '' };
    paintStat();
  };
  const progTail = () => {
    const el = Math.max(0, (Date.now() - TASK.at) / 1000), f = NOW.f;
    const dur = (s) => (s < 60 ? `${Math.max(1, Math.round(s / 5) * 5)} s` : s < 3600 ? `${Math.round(s / 60)} min` : `${(s / 3600).toFixed(1)} h`);
    if (f == null) return el >= 5 ? ` · ${dur(el)}` : '';
    const gone = f - TASK.f0;
    return gone >= 0.03 && el >= 4 && f < 1 ? ` · ~${dur(el * (1 - f) / gone)} left` : '';
  };
  // A batch handed to the combat simulators reports nothing until it's done, and splitting it to count would slow it
  // down. So its bar runs on time: how long the same kind of batch took per simulated unit (an option × a seed) last
  // times, remembered across restarts. The first time, the line shows the time spent instead.
  const SIM_RATE = lsGet('sfo.simRate', {});
  // trait rolls you confirmed while a check runs: the check does them at its next pause, the start of its next
  // simulation batch (nothing is half done there), instead of making you wait for the whole check
  let TL_JOB_RUN = null;
  async function eta(say, text, kind, units, run) {
    if (TL_JOB_RUN && !(liveSave() || {}).dungeon) { const j = TL_JOB_RUN; TL_JOB_RUN = null; await j.run(); }
    const exp = (SIM_RATE[kind] || 0) * units, t0 = Date.now();
    await huntWhileThinking(exp);
    const tick = () => { if (say) say(text, exp ? Math.min(0.97, (Date.now() - t0) / exp) : undefined); };
    tick();
    const iv = say ? setInterval(tick, 1000) : null;
    try { return await run(); } finally {
      if (iv) clearInterval(iv);
      const per = (Date.now() - t0) / Math.max(1, units);
      SIM_RATE[kind] = SIM_RATE[kind] ? SIM_RATE[kind] * 0.7 + per * 0.3 : per;
      lsSet('sfo.simRate', SIM_RATE);
    }
  }
  setInterval(paintStat, 15000);
  // while something runs, the line updates every second (the time left, the time spent); idle, every 15 s
  setInterval(() => { if (NOW.text && Date.now() - NOW.at < 10 * 60 * 1000 && (BUSY || (typeof ADV_RUNNING !== 'undefined' && ADV_RUNNING))) paintStat(); }, 1000);  
  const setStatus = (t, f, d) => { const el = box.querySelector('.st'); if (el) { el.textContent = d ? t + ' · ' + d : t; el.title = el.textContent + '\nClick: show it all / one line'; } doing(t, f, d); };
  // Notices: one themed card (the panel's frame and colours), fades in, fades out on its own (longer for longer
  // text), stays while the mouse is over it, × or click to close. A newer notice replaces the older one.
  {
    const st = document.createElement('style');
    st.textContent = '#sfo-note{position:fixed;z-index:2147483647;width:360px;max-width:calc(100vw - 16px);box-sizing:border-box;padding:10px 12px 10px 12px;'
      + 'background:var(--sf-panel,#241d33);border:1px solid transparent;border-image:url("/assets/ui/frame_tabbar.png") 6 fill / 12px / 0 stretch;image-rendering:pixelated;'
      + 'box-shadow:0 8px 24px #000a;color:var(--sf-text,#e9e2f5);font-size:13px;line-height:1.45;cursor:pointer;'
      + 'opacity:0;transform:translateY(6px);transition:opacity .25s ease,transform .25s ease;pointer-events:none}'
      + '#sfo-note.on{opacity:1;transform:none;pointer-events:auto}'
      + '#sfo-note .nh{display:flex;align-items:center;gap:6px;font-weight:900;color:var(--sf-accent,#f3b64c);font-size:13px;margin-bottom:2px}'
      + '#sfo-note .nh svg{width:15px;height:15px}#sfo-note .nh span{flex:1}'
      + '#sfo-note .nx{background:none;border:0;color:inherit;opacity:.6;font-size:15px;line-height:1;cursor:pointer;padding:0 2px}#sfo-note .nx:hover{opacity:1}'
      + '#sfo-note .nb{color:var(--sf-text,#e9e2f5);display:flex;flex-direction:column;gap:5px}'
      + '#sfo-note .nr{display:flex;flex-direction:column;padding-left:8px;border-left:2px solid #f3b64c55}#sfo-note .nr b{color:var(--sf-accent,#f3b64c);font-size:11.5px;font-weight:800;letter-spacing:.2px}#sfo-note .nr span{font-size:12.5px}'
      + '#sfo-note .nr ul{margin:2px 0 0;padding:0;list-style:none;display:flex;flex-direction:column;gap:3px}#sfo-note .nr li{font-size:12.5px;line-height:1.3;padding-left:10px;position:relative}'
      + '#sfo-note .nr li::before{content:"•";position:absolute;left:0;color:#f3b64c99}#sfo-note .nr i{display:block;font-style:normal;font-size:11.5px;opacity:.65}'
      + '#sfo-note .bar{height:2px;margin-top:8px;background:var(--sf-accent,#f3b64c);opacity:.55;transform-origin:left;transform:scaleX(0)}'
      + '#sfo-note.on .bar{animation:sfoNoteBar linear forwards;animation-duration:var(--d,6s)}#sfo-note:hover .bar{animation-play-state:paused}'
      + '@keyframes sfoNoteBar{from{transform:scaleX(1)}to{transform:scaleX(0)}}'
      + '@media (prefers-reduced-motion:reduce){#sfo-note{transition:none}#sfo-note .bar{display:none}}';
    document.head.appendChild(st);
  }
  const notify = (msg) => {
    let n = document.getElementById('sfo-note');
    if (!n) {
      n = document.createElement('div');
      n.id = 'sfo-note';
      n.setAttribute('role', 'status');
      n.innerHTML = '<div class="nh">' + ICON_SWORDS + '<span>Optimizer</span><button class="nx" aria-label="Close">✕</button></div><div class="nb"></div><div class="bar"></div>';
      const hide = () => { clearTimeout(n._t); n.classList.remove('on'); };
      n.onclick = hide;
      // a timer closes it (the bar only shows it; with Windows' animations off the bar never runs): paused on hover
      n._hide = hide;
      n.addEventListener('mouseenter', () => { clearTimeout(n._t); n._left -= Date.now() - n._from; });
      n.addEventListener('mouseleave', () => { if (!n.classList.contains('on')) return; n._from = Date.now(); n._t = setTimeout(hide, Math.max(2000, n._left)); });
      n.querySelector('.bar').addEventListener('animationend', hide);
      document.body.appendChild(n);
    }
    // a pass reports several actions joined by ' | ': one row each, the part before ':' as a gold label
    const rows = String(msg).split(' | ').map((x) => x.trim()).filter(Boolean);
    // the text after the label: one bullet per item (split at top-level commas), a closing "(…)" as a grey detail line
    const items = (s) => { const out = []; let d = 0, cur = ''; for (let i = 0; i < s.length; i++) { const ch = s[i]; d += ch === '(' ? 1 : ch === ')' ? -1 : 0; if (!d && ch === ',' && s[i + 1] === ' ') { out.push(cur.trim()); cur = ''; i++; } else cur += ch; } out.push(cur.trim()); return out.filter(Boolean); };
    const item = (x) => { const m = /^(.*?)\s+\(([^()]*(?:\([^()]*\)[^()]*)*)\)$/.exec(x); return m && m[1] ? `${esc(m[1])}<i>${esc(m[2])}</i>` : esc(x); };
    const body = (s) => { const it = items(s); return it.length > 1 ? `<ul>${it.map((x) => `<li>${item(x)}</li>`).join('')}</ul>` : `<span>${item(s)}</span>`; };
    n.querySelector('.nb').innerHTML = rows.map((r) => { const k = r.indexOf(': '); return k > 0 && k < 28 ? `<div class="nr"><b>${esc(r.slice(0, k))}</b>${body(r.slice(k + 2))}</div>` : `<div class="nr">${body(r)}</div>`; }).join('');
    const secs = Math.min(24, 5 + rows.length * 2 + msg.length / 40);
    n.style.setProperty('--d', secs.toFixed(1) + 's');
    clearTimeout(n._t); n._left = secs * 1000; n._from = Date.now();
    if (!n.matches(':hover')) n._t = setTimeout(n._hide, n._left);
    // restart the fade-in and the countdown
    n.classList.remove('on'); void n.offsetWidth; n.classList.add('on');
    try { placeAround(); } catch (_) { /* button not positioned yet */ }
  };  const closeBox = () => { box.style.display = 'none'; tac.style.display = 'none'; posStat(); };

  // ---- paging instead of scrolling: long result lists show a page of rows + ‹ › controls. The page size adapts so
  // the whole panel always fits the window (see fitPanel).
  let PER = 6;
  const PAGE = {};
  function pager(key, total, per, rerender) {
    const pages = Math.max(1, Math.ceil(total / per));
    const p = Math.min(PAGE[key] || 0, pages - 1);
    PAGE[key] = p;
    const html = pages < 2 ? '' : `<div class="pg"><span>${p * per + 1}–${Math.min(total, (p + 1) * per)} of ${total}</span>`
      + `<button data-pg="${key}" data-d="-1" aria-label="Previous page"${p === 0 ? ' disabled' : ''}>${ic('prev')}</button>`
      + `<button data-pg="${key}" data-d="1" aria-label="Next page"${p >= pages - 1 ? ' disabled' : ''}>${ic('next')}</button></div>`;
    return { from: p * per, to: (p + 1) * per, html, bind: (root) => root.querySelectorAll(`[data-pg="${key}"]`).forEach((b) => { b.onclick = () => { PAGE[key] = p + +b.dataset.d; rerender(); }; }) };
  }
  /** Never a scrollbar: if the open pane is taller than the room above/below the button, show fewer rows per page. */
  let FITTING = false;
  function fitPanel() {
    if (FITTING || box.style.display === 'none') return;
    FITTING = true;
    try {
      for (let i = 0; i < 6 && box.scrollHeight > box.clientHeight + 1 && PER > 2; i++) { PER--; render(true); }
      // still too tall (a very small window): drop the optional extras, least useful first
      const over = () => box.scrollHeight > box.clientHeight + 1;
      for (const el of box.querySelectorAll('.opt')) { if (!over()) break; el.style.display = 'none'; }
      if (over()) box.classList.add('tight'); // tighter spacing, same content
      for (const el of box.querySelectorAll('.opt2')) { if (!over()) break; el.style.display = 'none'; }
    } finally { FITTING = false; }
  }
  const info = (text) => `<span class="inf" title="${esc(text)}" aria-label="${esc(text)}" role="img">${ic('info')}</span>`;
  const sw = (key, title, sub, on, disabled) => `<label class="sw${disabled ? ' off' : ''}"><span class="t"><b>${title}</b><span class="opt2">${sub}</span></span>`
    + `<input type="checkbox" class="tg" role="switch" data-sw="${key}"${on ? ' checked' : ''}${disabled ? ' disabled' : ''}></label>`;

  // the status line: one line (hover for all of it); a click shows it whole
  box.addEventListener('click', (e) => { const s = e.target.closest && e.target.closest('.st'); if (s) { s.classList.toggle('full'); fitPanel(); } });

  // ---- Automation tab: one section per group (one open at a time, so the panel never needs a scrollbar). Each row: what
  // it does in a line, and its switch; a switch's own options sit right under it and show only while it is on.
  const autoRow = (r, lvl) => {
    const [id, , , label, desc, parent] = r, on = setOn(id), live = !parent || setLive(parent);
    return `<label class="sw${lvl ? ' sub' : ''}${live ? '' : ' off'}"><span class="t"><b>${esc(label)}</b><span class="opt2">${esc(desc)}</span></span>`
      + `<input type="checkbox" class="tg" role="switch" data-set="${id}"${on ? ' checked' : ''}${live ? '' : ' disabled'} aria-label="${esc(label)}"></label>`;
  };
  const autoKids = (id, lvl) => SET.filter((r) => r[5] === id).map((r) => (setOn(id) ? autoRow(r, lvl + 1) + autoKids(r[0], lvl + 1) : '')).join('');
  function soulsBody() {
    const v = soulsBudget(), sd = lsGet('sfo.bmSouls', {}), spent = sd.day === new Date().toDateString() ? sd.n || 0 : 0, f = fragSoulsMax(), u = upSoulsMax();
    const held = (() => { const s = liveSave(), h = s ? (s.cash || 0) - soulsFree(s) : 0; return h > 0 ? ` · <span class="down">${h.toLocaleString('en-US')} held by the game</span>` : ''; })();
    const slider = (key, label, val, min, max, txt, help) => `<div class="ch"><b>${label}</b><span data-v="${key}">${txt(val)}</span></div>`
      + `<input type="range" min="${min}" max="${max}" step="10" value="${val}" data-slide="${key}" aria-label="${esc(label)}" style="width:100%">`
      + `<div class="muted small">${help}</div>`;
    return `<div class="sub souls">`
      + slider('sfo.soulsDay', 'Souls a day', v, 0, 3000, (x) => (x ? `${x.toLocaleString('en-US')} a day` : 'never'), `Spent today: ${spent.toLocaleString('en-US')}${held}. 0 = the market buys with gold only.`)
      + slider('sfo.upSouls', 'Most Souls for one upgrade', u, 10, 3000, (x) => `${x.toLocaleString('en-US')} Souls`, 'So one buy can never use up the day.')
      + slider('sfo.fragSouls', 'Most Souls for one class fragment', f, 0, 1000, (x) => (x ? `${x.toLocaleString('en-US')} Souls` : 'gold only'), 'Missing evolution fragments for heroes you play. 0 = gold only.')
      + [['gold', 'Least gain to buy with gold', false], ['souls', 'Least gain to buy with Souls', true]].map(([k, label, so]) =>
        `<div class="ch"><b>${label}</b><span class="step"><button class="b sm" data-gstep="${k}" data-d="-5" aria-label="${label}: 5% less">−5%</button>`
        + `<input type="number" min="1" max="100" step="1" value="${Math.round(bmMinGain(so) * 100)}" data-gain="${k}" aria-label="${label} (%)">%`
        + `<button class="b sm" data-gstep="${k}" data-d="5" aria-label="${label}: 5% more">+5%</button></span></div>`).join('')
      + '</div>';
  }
  function autoPane() {
    const open = lsGet('sfo.autoOpen', 'gear');
    let h = anyAuto() ? '' : `<div class="card empty">${ic('sparkles')}<div><b>Everything is off</b><div class="muted">Turn on only what you want the optimizer to do for you. Each switch takes effect at once.</div></div></div>`;
    for (const [g, name] of SET_GROUPS) {
      const rows = SET.filter((r) => r[2] === g), top = rows.filter((r) => !r[5]), n = rows.filter((r) => setOn(r[0]) && (!r[5] || setLive(r[5]))).length;
      h += `<details class="grp" data-grp="${g}"${open === g ? ' open' : ''}><summary><b>${esc(name)}</b><span class="cnt${n ? ' on' : ''}">${n ? `${n} of ${rows.length} on` : 'off'}</span><span class="chev">${ic('chevronDown')}</span></summary><div class="body">`
        + top.map((r) => autoRow(r, 0) + autoKids(r[0], 0) + (r[0] === 'market' && setOn('market') ? soulsBody() : '') + (r[0] === 'expeditions' && setOn('expeditions') ? expBody() : '') + (r[0] === 'mailSwap' && setOn('mailSwap') && SWAP_INFO ? `<p class="muted small sub">${esc(SWAP_INFO)}</p>` : '')).join('')
        + '</div></details>';
    }
    const cs = CLOUD_STATE === 'synced' ? 'Saved online: these settings follow this account to every PC.' : CLOUD_STATE === 'offline' ? "Saved on this PC (the online copy couldn't be reached; it retries every hour)." : 'Saved on this PC; the online copy syncs shortly.';
    return h + `<p class="muted small foot">${ic('cloud')} ${cs} ${info("Kept online: these switches and sliders, your account name, the optimizer's version, a random id for this PC (shared by the accounts on it) and a scrambled code of your internet connection (not your IP address: it can't be turned back into one). The app's creator can see which accounts use the app and which share a PC or a connection. Nothing else from your account leaves this PC.")}</p>`;
  }
  // ---- the creator's view: who uses the app (shown only on a PC that holds the creator key)
  let USERS = null, USERS_ERR = '', USERS_PG = null;
  function usersPane() {
    if (USERS_ERR) return `<div class="card warn"><b>Couldn't load the list</b><div class="muted">${esc(USERS_ERR)}</div></div>`;
    if (!USERS) return '<p class="lead">Loading…</p>';
    const day = 864e5, now = Date.now(), act = USERS.filter((u) => now - u.s < day).length, wk = USERS.filter((u) => now - u.s < 7 * day).length;
    // one block per internet connection (the server keeps only a scrambled code of it, never the IP); inside it, each
    // account with its PC (the app's random per-PC id), numbered within that connection. Your layout (Dec 18): blocks,
    // not summary lines. The game's limit at launch: 2 accounts per PC (beta: 4); a PC over it shows in red.
    const LAUNCH_MAX = 2, nets = new Map();
    for (const u of USERS) { const k = u.i || ''; nets.set(k, [...(nets.get(k) || []), u]); }
    const blocks = [...nets].map(([k, us]) => {
      const pcs = [...new Set(us.map((u) => u.m).filter(Boolean))], pcNo = new Map(pcs.map((m, j) => [m, j + 1]));
      const perPc = new Map(); for (const u of us) if (u.m) perPc.set(u.m, (perPc.get(u.m) || 0) + 1);
      us.sort((x, y) => (pcNo.get(x.m) || 99) - (pcNo.get(y.m) || 99) || (y.s || 0) - (x.s || 0));
      return { k, us, pcs: pcs.length, pcNo, over: (u) => !!u.m && perPc.get(u.m) > LAUNCH_MAX, anyOver: [...perPc.values()].some((n) => n > LAUNCH_MAX), last: Math.max(...us.map((u) => u.s || 0)) };
    }).sort((a, b) => !a.k - !b.k || b.us.length - a.us.length || b.last - a.last);
    let no = 0; blocks.forEach((b) => { b.title = b.k ? `Network ${++no}` : 'Network not known yet'; });
    // pages hold whole blocks (a block is never cut in two), up to about one panel's worth of rows
    const room = Math.max(4, PER), pages = [];
    for (const b of blocks) { const last = pages[pages.length - 1]; if (last && last.rows + b.us.length <= room) { last.bs.push(b); last.rows += b.us.length; } else pages.push({ bs: [b], rows: b.us.length }); }
    const pg = USERS_PG = pager('users', pages.length, 1, () => render());
    const pgHtml = pg.html.replace(/<span>[^<]*<\/span>/, `<span>Page ${pg.from + 1} of ${pages.length}</span>`);
    // at a glance (your rule, Dec 18: numbers, not sentences); warnings only when they apply
    const pcN = new Set(USERS.map((u) => u.m).filter(Boolean)).size, netN = blocks.filter((b) => b.k).length;
    const shared = blocks.filter((b) => b.k && b.us.length > 1).length, overN = blocks.filter((b) => b.anyOver).length, unseen = USERS.filter((u) => !u.m).length;
    const tile = (n, label, cls, tip) => `<div class="ust${cls ? ' ' + cls : ''}"${tip ? ` title="${tip}"` : ''}><b>${n}</b><span>${label}</span></div>`;
    const tiles = `<div class="usts">${tile(pcN, pcN === 1 ? 'PC' : 'PCs')}${tile(netN, netN === 1 ? 'network' : 'networks')}${tile(shared, 'shared', '', 'Networks with more than one account')}`
      + (overN ? tile(overN, 'over limit', 'bad', `Networks with a PC running more than ${LAUNCH_MAX} accounts (the launch limit)`) : '')
      + (unseen ? tile(unseen, 'old app', 'dim', 'Accounts whose app is older than 1.1.13: their PC is not known yet') : '') + '</div>';
    const row = (b, u) => `<div class="ub-r"><div class="m"><div><b${b.over(u) ? ' class="dn"' : ''}>${esc(u.n || '?')}</b>${now - u.s < day ? ' <span class="dot on" aria-label="active today"></span>' : ''}`
      + ` <span class="ugt${b.over(u) ? ' bad' : ''}">${u.m ? `PC ${b.pcNo.get(u.m)}` : 'PC ?'}</span></div>`
      + `<div class="s">v${esc(u.o || '?')}${(u.p || 1) > 1 ? ` · used on ${u.p} PCs` : ''}</div></div><span class="muted">${ago(u.s)}</span></div>`;
    const block = (b) => `<div class="ub"><div class="ub-h"><b${b.anyOver ? ' class="dn"' : ''}>${b.title}</b><span>${b.us.length} account${b.us.length === 1 ? '' : 's'}${b.pcs ? ` · ${b.pcs} PC${b.pcs === 1 ? '' : 's'}` : ''}${b.anyOver ? ' · over limit' : ''}</span></div>${b.us.map((u) => row(b, u)).join('')}</div>`;
    return `<div class="card"><div class="ch"><b>${USERS.length} account${USERS.length === 1 ? '' : 's'}</b><span>${act} today · ${wk} this week</span></div>${tiles}`
      + (pages[pg.from] || { bs: [] }).bs.map(block).join('')
      + `${pgHtml}</div><div class="acts"><button class="b" data-act="users">${ic('refresh')}Refresh</button></div>`;
  }

  function render(refit) {
    const S = store();
    if (!S || !S.getState().save) { box.innerHTML = `<div class="hd"><h3>${ICON_SWORDS}Optimizer</h3></div><p class="lead">Waiting for the game to load…</p>`; return; }
    if (!refit) { PER = Math.max(3, Math.min(8, Math.floor((window.innerHeight - 380) / 52))); box.classList.remove('tight'); }
    const save = S.getState().save, roles = loadRoles(), creator = !!creatorKey();
    const cls = (h) => (GAME && GAME.F[h.classId] ? GAME.F[h.classId].name : h.classId);
    const TABS = [['home', 'home', 'Home'], ['auto', 'sliders', 'Automation'], ['heroes', 'users', 'Heroes'], ['world', 'map', 'World'], ['market', 'cart', 'Market']];
    let tab = lsGet('sfOtim.tab', 'home');
    if (!TABS.some((t) => t[0] === tab) && !(tab === 'users' && creator)) tab = 'home';
    const heroV = ['party', 'fuse', 'level', 'trait'].includes(lsGet('sfo.heroView', 'party')) ? lsGet('sfo.heroView', 'party') : 'party';
    const worldV = lsGet('sfo.worldView', 'map') === 'dg' ? 'dg' : 'map';
    // the Advisor's views read this: the open tab decides which one draws
    lsSet('sfOtim.growView', tab === 'world' ? worldV : heroV === 'party' ? 'fuse' : heroV);
    const paused = autoPaused();
    let html = `<div class="hd"><h3>${ICON_SWORDS}Optimizer<span class="ver">v${VERSION}</span></h3>`
      + `<button class="pill${paused ? '' : ' on'}" data-act="pause" title="${paused ? 'Automatic play is paused. Click to resume.' : 'Automatic play is on. Click to pause everything.'}">${paused ? ic('play') : '<span class="dot on" aria-hidden="true"></span>'}${paused ? 'Paused' : 'Running'}</button>`
      + (creator ? `<button class="x${tab === 'users' ? ' on' : ''}" data-act="userstab" title="Who uses the app (only you see this)" aria-label="Who uses the app">${ic('users')}</button>` : '')
      + `<button class="x" data-act="x" title="Close" aria-label="Close">${ICON_X}</button></div>`
      + (GAME_RISK ? `<div class="card warn"><div class="ch"><b>${ic('alert')} The game changed</b></div><div class="muted">${esc(GAME_RISK)}. The automatic forge is stopped until the script is updated.</div></div>` : '');
    html += `<div class="tabs" role="tablist">${TABS.map(([id, icon, label]) => `<button role="tab" aria-selected="${tab === id}" data-tab="${id}" class="${tab === id ? 'on' : ''}">${ic(icon)}${label}</button>`).join('')}</div>`;
    const pane = (id, body) => (tab === id ? `<div class="pane" role="tabpanel" data-pane="${id}">${body}</div>` : '');

    // ---- Home: what it's doing, what it did, and the big buttons
    if (tab === 'home') {
      const rep = reportDay(), lastRun = advCfg('lastRun', 0), ql = questList(save), on = advCfg('quest', null);
      const offN = SET.filter((r) => !r[5] && !setOn(r[0])).length;
      html += pane('home', (anyAuto() ? '' : `<div class="card empty">${ic('sparkles')}<div><b>Nothing runs on its own yet</b><div class="muted">Pick what the optimizer should do in Automation.</div><div class="acts" style="margin-top:6px"><button class="b pri sm" data-goto="auto">${ic('sliders')}Open Automation</button></div></div></div>`)
        + `<div class="card"><div class="ch"><b>Improve now</b><span>${lastRun ? 'last check ' + ago(lastRun) : 'not checked yet'}</span></div>`
        + `<div class="acts"><button class="b pri" data-act="all" title="Gear, free points, refine, ★ and reforge, only where the team gets stronger. Keeps ${CFG.forgeReserve.toLocaleString('en-US')} gold in reserve.">${ic('hammer')}Improve gear</button>`
        + `<button class="b" data-act="adv" title="Runs every automation that is on, right now (2–8 min)">${ic('play')}Check now</button>`
        + `<button class="b" data-act="cl" title="Sells or dismantles gear that can never help: keeps anything the optimizer would use, possible upgrades, ★ copies, refine sources and locked items.">${ic('trash')}Clean bag</button>`
        + (undoAvail() ? `<button class="b" data-act="undo" title="Puts back the party and gear from before: ${esc(undoAvail().what)}">${ic('undo')}Undo</button>` : '') + '</div></div>'
        + (rep || ql.length ? `<div class="card"><div class="ch"><b>Today</b>${rep ? `<span title="Team strength: the optimizer's score of the party. +100% = twice as strong.">last ${Math.round(rep.hrs)} h</span>` : ''}</div><dl class="kv">`
          + (rep ? `<dt>Gold</dt><dd class="${rep.gold >= 0 ? 'up' : 'down'}">${rep.gold >= 0 ? '+' : ''}${rep.gold.toLocaleString('en-US')}</dd><dt>Levels</dt><dd>${rep.lv >= 0 ? '+' : ''}${rep.lv}</dd>` : '')
          + (ql.length ? `<dt>Daily quests</dt><dd title="${esc(ql.map((q) => `${q.done ? '✓' : '○'} ${q.title} ${q.have}/${q.target}`).join('\n'))}">${ql.filter((q) => q.done).length} of ${ql.length} done${on && !ql.find((q) => q.id === on.id && q.done) ? ` · <span class="up">on it</span>` : ''}</dd>` : '')
          + expLine(save) + `<dt>Switches</dt><dd>${SET.filter((r) => !r[5]).length - offN} of ${SET.filter((r) => !r[5]).length} on</dd></dl></div>` : '')
        + (FORGE_LOG.length ? `<div class="card log"><div class="ch"><b>Recent activity</b></div>${FORGE_LOG.slice(0, Math.max(2, PER - 2)).map((l) => `<div title="${esc(l)}">${esc(l)}</div>`).join('')}</div>` : ''));
    }
    // ---- Automation
    if (tab === 'auto') html += pane('auto', autoPane());
    // ---- Heroes: party plan and roles, fusion, leveling, traits
    if (tab === 'heroes') {
      const V = (id, label) => `<button data-hv="${id}" class="${heroV === id ? 'on' : ''}" aria-pressed="${heroV === id}">${label}</button>`;
      let body = `<div class="seg">${V('party', 'Party')}${V('fuse', 'Fusion')}${V('level', 'Level')}${V('trait', 'Traits')}</div>`;
      if (heroV === 'party') {
        const tp = lsGet(TPL_KEY, null) || [];
        body += `<div class="card"><div class="ch"><b>Strongest party</b><span>${(save.roster || []).length} stored heroes</span></div>`
          + `<p class="lead opt">Tests every lineup at your party's level, re-fitting gear for each, then checks the best in simulated hunts and boss fights. ${info('With "Swap in stronger lineups" on, the optimizer switches by itself; the Undo button on Home puts the last lineup back.')}</p>`
          + `<div class="acts"><button class="b pri" data-act="pt">${ic('play')}Plan party</button><span class="hint">1–3 min</span></div></div><div class="partyres"></div>`
          + `<details class="grp" data-fold="roles"${lsGet('sfo.rolesOpen', false) ? ' open' : ''}><summary><b>Roles</b><span class="cnt">${partyTemplate() ? 'your rule' : 'Auto'}</span><span class="chev">${ic('chevronDown')}</span></summary><div class="body">`
          + `<div class="slots">${[0, 1, 2].map((i) => `<label><span>Slot ${i + 1}</span><select data-tpl="${i}" aria-label="Party slot ${i + 1} role">${Object.entries(TPL_NAME).map(([k, nm]) => `<option value="${k}"${k === (tp[i] || 'any') ? ' selected' : ''}>${nm}</option>`).join('')}</select></label>`).join('')}</div>`
          + save.heroes.map((h) => { const r = roles[h.uid] || '', au = ROLE_NAME[roleOf(h, {})]; return `<div class="hr"><div class="n"><b>${esc(h.name)}</b> <span>${esc(cls(h))} · Lv ${h.baseLevel}</span></div>`
            + `<select data-uid="${h.uid}" aria-label="${esc(h.name)}'s role"><option value=""${r ? '' : ' selected'}>Auto (${au})</option>${Object.entries(ROLE_NAME).map(([k, v]) => `<option value="${k}"${k === r ? ' selected' : ''}>${v}</option>`).join('')}</select></div>`; }).join('')
          + '</div></details>';
      } else body += '<div class="advres"></div>';
      html += pane('heroes', body);
    }
    // ---- World: where to hunt, dungeons
    if (tab === 'world') {
      const V = (id, label) => `<button data-wv="${id}" class="${worldV === id ? 'on' : ''}" aria-pressed="${worldV === id}">${label}</button>`;
      html += pane('world', `<div class="seg">${V('map', 'Map')}${V('dg', 'Dungeons')}</div><div class="advres"></div>`);
    }
    // ---- Market: upgrades found at Mara, and items to sell
    if (tab === 'market') {
      const v = soulsBudget(), sd = lsGet('sfo.bmSouls', {}), spent = sd.day === new Date().toDateString() ? sd.n || 0 : 0;
      html += pane('market', `<div class="card"><div class="ch"><b>Upgrades at Mara</b><span>${setOn('market') ? `buys on its own · ${v ? `${spent.toLocaleString('en-US')} / ${v.toLocaleString('en-US')} Souls today` : 'gold only'}` : 'automatic buying off'}</span></div>`
        + `<div class="acts"><button class="b pri" data-act="bm">${ic('refresh')}Scan now</button><button class="b sm" data-goto="auto" data-grp="market">${ic('sliders')}Souls limits</button></div></div><div class="bmres"></div>`
        + `<div class="card"><div class="ch"><b>Sell at Mara</b></div><p class="lead opt">Rare-or-better items no hero can use, priced from similar listings. You review and confirm. ${info('Mara keeps 10%; a listing lasts 48 h.')}</p>`
        + `<div class="acts"><button class="b" data-act="sl">${ic('list')}Build list</button></div></div><div class="slres"></div>`);
    }
    if (tab === 'users') html += pane('users', usersPane());
    html += '<div class="st" role="status" aria-live="polite"></div>';
    const keepStatus = (box.querySelector('.st') || {}).textContent || '';
    box.innerHTML = html;
    if (keepStatus) setStatus(keepStatus);

    const resetPlan = () => { PLAN = null; FORGE = null; LAST_SIG = ''; };
    const act = (k, fn) => { const b = box.querySelector(`[data-act="${k}"]`); if (b) b.onclick = fn; };
    const goTab = (id) => { lsSet('sfOtim.tab', id); render(); placeAround(); };
    box.querySelectorAll('[data-tab]').forEach((t) => { t.onclick = () => goTab(t.dataset.tab); });
    box.querySelectorAll('[data-goto]').forEach((b) => { b.onclick = () => { if (b.dataset.grp) lsSet('sfo.autoOpen', b.dataset.grp); goTab(b.dataset.goto); }; });
    act('x', () => { box.style.display = 'none'; tac.style.display = 'none'; posStat(); });
    act('pause', () => { toggleAuto(); render(); });
    act('userstab', () => { if (tab === 'users') { goTab('home'); return; } USERS = null; USERS_ERR = ''; goTab('users'); cloudUsers().then((u) => { USERS = u; }, (e) => { USERS_ERR = e.message; }).then(() => { if (lsGet('sfOtim.tab', '') === 'users') render(); }); });
    if (tab === 'users' && USERS_PG) USERS_PG.bind(box);
    act('users', () => { USERS = null; render(); cloudUsers().then((u) => { USERS = u; USERS_ERR = ''; }, (e) => { USERS_ERR = e.message; }).then(() => render()); });
    act('all', doAll); act('cl', doClean); act('adv', () => advisorCycle(true)); act('undo', doUndo);
    act('pt', doPartyPlan); act('sl', doSellPlan);
    act('bm', async () => {
      if (BUSY) return;
      BUSY = true;
      try {
        setStatus('Opening Mara to download the listings…');
        try { await bmPeek(); } catch (e) { /* uses the last list */ }
        if (CAMP_BY_US) { await leaveCamp(); CAMP_BY_US = false; }
        bmScan(true);
      } finally { BUSY = false; }
    });
    // switches: saved at once (and sent to the online copy); a switch's options appear or hide under it
    box.querySelectorAll('input[data-set]').forEach((el) => el.addEventListener('change', () => {
      const id = el.dataset.set, v = el.checked;
      settingSet(SET_BY[id][1], v);
      if (id === 'gear') LAST_SIG = '';
      if (id === 'forge' && v) setTimeout(forgeTick, 2000);
      if (id === 'quests' && !v) advSet('quest', null);
      if (id === 'mailSwap' && !v) { swapPublishOff(); advSet('swapPut', false); }
      setBtn(); render(); fitPanel();
    }));
    // one section open at a time (keeps the panel short), remembered
    box.querySelectorAll('details[data-grp]').forEach((d) => d.addEventListener('toggle', () => {
      if (d.open) { lsSet('sfo.autoOpen', d.dataset.grp); box.querySelectorAll('details[data-grp]').forEach((x) => { if (x !== d && x.open) x.open = false; }); }
      else if (lsGet('sfo.autoOpen', '') === d.dataset.grp) lsSet('sfo.autoOpen', '');
      fitPanel();
    }));
    { const f = box.querySelector('details[data-fold="roles"]'); if (f) f.addEventListener('toggle', () => { lsSet('sfo.rolesOpen', f.open); fitPanel(); }); }
    box.querySelectorAll('input[data-slide]').forEach((sl) => {
      const k = sl.dataset.slide, out = box.querySelector(`[data-v="${k}"]`);
      const txt = (x) => (k === 'sfo.upSouls' ? `${x.toLocaleString('en-US')} Souls` : !x ? (k === 'sfo.soulsDay' ? 'never' : 'gold only') : k === 'sfo.soulsDay' ? `${x.toLocaleString('en-US')} a day` : `${x.toLocaleString('en-US')} Souls`);
      sl.addEventListener('input', () => { out.textContent = txt(+sl.value); });
      sl.addEventListener('change', () => settingSet(k, +sl.value));
    });
    // least gain: any whole % from 1 to 100, or ±5 with the buttons
    const gainSave = (gl, v) => { v = Math.max(1, Math.min(100, Math.round(+v) || 1)); gl.value = v; settingSet(gl.dataset.gain === 'souls' ? 'sfo.bmMinGainSouls' : 'sfo.bmMinGainGold', v); };
    box.querySelectorAll('[data-gain]').forEach((gl) => gl.addEventListener('change', () => gainSave(gl, gl.value)));
    box.querySelectorAll('[data-gstep]').forEach((b) => b.addEventListener('click', (e) => { e.preventDefault(); const gl = box.querySelector(`[data-gain="${b.dataset.gstep}"]`); gainSave(gl, (+gl.value || 0) + +b.dataset.d); }));
    box.querySelectorAll('select[data-uid]').forEach((sel) => sel.addEventListener('change', () => {
      const r = loadRoles(); if (sel.value) r[sel.dataset.uid] = sel.value; else delete r[sel.dataset.uid]; settingSet(LS.roles, r); resetPlan();
    }));
    box.querySelectorAll('select[data-tpl]').forEach((sel) => sel.addEventListener('change', () => {
      settingSet(TPL_KEY, [0, 1, 2].map((i) => (box.querySelector(`select[data-tpl="${i}"]`) || {}).value || 'any'));
      PARTY = null; ADV_PARTY_SIG = ''; FUTURE = null; render(); // the next check plans with the new roles
    }));
    box.querySelectorAll('[data-hv]').forEach((b) => { b.onclick = () => { lsSet('sfo.heroView', b.dataset.hv); render(); fitPanel(); }; });
    box.querySelectorAll('[data-expf]').forEach((b) => { b.onclick = () => { settingSet('sfo.expFocus', b.dataset.expf); render(); fitPanel(); }; });
    box.querySelectorAll('[data-wv]').forEach((b) => { b.onclick = () => { lsSet('sfo.worldView', b.dataset.wv); render(); fitPanel(); }; });
    if (tab === 'heroes' && heroV === 'party') renderParty();
    if (tab === 'market') { renderBm(); renderSell(); }
    if (tab === 'world' || (tab === 'heroes' && heroV !== 'party')) renderAdv();
    if (!refit) fitPanel();
  }
  const skName = (id) => esc((GAME.SK[id] && GAME.SK[id].name) || id);
  async function doClean() {
    if (BUSY) return;
    try {
      await loadGame(setStatus);
      setStatus("Sorting out what the team doesn't use…");
      await sleep(20);
      const p = planClean(liveSave(), loadRoles());
      if (!p.junk.length) { setStatus(`Bag: nothing to clear (${p.kept} item(s) kept).`); return; }
      const ex = p.junk.slice(0, 8).map((j) => j.name).join(', ') + (p.junk.length > 8 ? '…' : '');
      const sell = ((liveSave().materials || {}).po_de_forja || 0) >= CFG.cleanSellDust;
      const epics = p.junk.filter((j) => j.r >= 2).length;
      if (!(await askOk(`Clear ${p.junk.length} item(s) that can never help the team? ${sell ? 'They are sold for gold (you have plenty of Dust)' : `They are dismantled into ~${p.dust} Tempering Dust (Dust is short)`}${epics ? `; ${epics} Epic+ are transmuted for Ascension Stones in town or at the Camp` : ''}. Keeps ${p.kept}: anything the optimizer would use, possible upgrades, ★ copies, refine-transfer sources and locked items. This can't be undone.\n\nE.g.: ${ex}`))) return;
      BUSY = true;
      const r = await runClean(setStatus);
      PLAN = null; FORGE = null; render();
      setStatus(cleanMsg(r)); if (r.done) { forgeLogAdd(cleanMsg(r)); notify(cleanMsg(r)); closeBox(); }
    } catch (e) { console.error(e); setStatus('Cleanup stopped: ' + e.message); } finally { BUSY = false; }
  }

  const runOptimize = () => {
    const save = liveSave(), roles = loadRoles(), focus = lsGet(LS.focus, 'caca');
    const plan = optimize(save, roles, focus);
    plan.skills = optimizeSkills(save, roles, focus, plan.final);
    return plan;
  };

  // ----------------------------------------------------------- automatic
  let LAST_SIG = '';
  const sigOf = (s) => (s.mapId || '') + '|' + s.bag.map((x) => x.uid).join(',') + '|' + s.heroes.map((h) => `${h.uid}:${h.baseLevel}:` + SLOTS.map((k) => (h.equipment[k] ? h.equipment[k].uid : '-')).join(',')).join(';');
  async function autoTick() {
    if (!lsGet(LS.auto, true) || autoPaused() || Date.now() < lsGet('sfOtim.autoHoldUntil', 0)) return;
    if (BUSY || ADV_RUNNING || pausedWhy()) { whenFree('gear', autoTick); return; } // goes as soon as the current work ends
    const s = liveSave();
    if (!s) return;
    const sig = sigOf(s);
    if (sig === LAST_SIG) return; // nothing changed since the last check
    BUSY = true;
    try {
      await loadGame(() => {});
      const plan = runOptimize();
      if (plan.changes.length && plan.gain >= CFG.autoMinGain) {
        setBtn('applying…');
        const skipped = await apply(plan, () => {});
        log('auto applied', plan.changes.length, 'swap(s)', skipped.length ? skipped : '');
        setBtn();
        if (box.style.display !== 'none') { PLAN = null; render(); setStatus(`Auto: ${plan.changes.length} swap(s) applied.`); }
        notify(`${plan.changes.length} gear swap(s) (+${((Math.exp(plan.gain) - 1) * 100).toFixed(1)}%).`);
      }
      // free points cost nothing: auto mode always assigns them (reset only via the button)
      const sp = runOptimize();
      if ((sp.skills || []).some((k) => k.freePlan)) {
        const sk = await applyFreeSkills(sp, () => {});
        log('auto assigned skill points', sk.length ? sk : '');
        notify('skill points assigned.');
      }
      LAST_SIG = sigOf(liveSave());
    } catch (e) {
      console.error('[Optimizer] auto', e);
      setBtn('error: ' + e.message.slice(0, 40));
    } finally { BUSY = false; }
  }
  // Automatic forge: periodically plans refine/★/elevate with what you have and runs it if worthwhile.
  // Combat keeps going with the Camp open, so it doesn't get in the way of farming.
  // if other work is running it waits for it to end and goes next (it used to skip, and the long party check kept it
  // from ever running); one waiter at a time, checking once a second (a flag read: no load)
  // timed jobs (forge, gear swap, market) wait for the work in progress to end and then go, instead of skipping their
  // turn: the long party check used to make them skip for hours. One waiter per job, a flag read once a second.
  const WAITING = new Set();
  async function whenFree(key, fn) {
    if (WAITING.has(key)) return;
    WAITING.add(key);
    try {
      const t0 = Date.now();
      while ((BUSY || ADV_RUNNING || pausedWhy() || !liveSave()) && Date.now() - t0 < 3 * 3600 * 1000) await sleep(1000);
      if (BUSY || ADV_RUNNING || pausedWhy() || autoPaused() || !liveSave()) return;
      await fn();
    } finally { WAITING.delete(key); }
  }
  async function forgeTick() {
    if (!lsGet(LS.autoForge, false) || autoPaused()) return; // paused (Auto off or a test hold): the forge waits too
    await whenFree('forge', () => (lsGet(LS.autoForge, false) && !autoPaused() ? improveAll({ manual: false }) : null));
  }
  /** Everything in one go: (from the button) swaps gear and free points; then transfers, forges, reforges and
   *  (if ticked) cleans the bag. The automatic forge does the same, minus the swap (the automatic gear
   *  optimizer handles that). */
  async function improveAll({ manual }) {
    try { await loadGame(manual ? setStatus : () => {}); } catch (e) { if (manual) setStatus('Error: ' + e.message); return; }
    if (GAME_RISK) { setBtn('forge stopped: the game changed'); if (manual) setStatus('Stopped: the game changed (' + GAME_RISK + '). Nothing was done; update the script.'); return; }
    // the forge, reforge and bag cleaning need the town or the Camp, and leaving a dungeon forfeits it: they wait
    // for the run to end (the next forge tick after it runs them all)
    if ((liveSave() || {}).dungeon) {
      if (manual) setStatus('In a dungeon: the forge waits until the run ends (leaving would forfeit it).');
      // dismantling works anywhere, a dungeon too (the game checks only the bag): a nearly full bag is cleared now,
      // in place, instead of losing loot for the hours a Depths climb can last. No trip, no selling, no transmuting
      const s = liveSave();
      if (!manual && !BUSY && lsGet(LS.autoClean, true) && bagCap(s) - s.bag.length < CFG.bmBagLow) {
        BUSY = true;
        try {
          const cr = await runClean(doing, Infinity, true);
          if (cr.done) { const t = cleanMsg(cr) + ' (during the dungeon run)'; forgeLogAdd(t); log('automatic forge', t); }
        } catch (e) { log('bag in a dungeon', e); }
        finally { BUSY = false; }
      }
      return;
    }
    BUSY = true;
    townBatchStart();
    const hm = () => new Date().toLocaleTimeString('en-US', { hour: '2-digit', minute: '2-digit' });
    const say = manual ? setStatus : doing;
    try {
      const parts = [];
      if (manual) {
        undoSnap('Improve all');
        setBtn('swapping gear…'); say('Swapping gear…');
        const plan = runOptimize();
        if (plan.changes.length) {
          const skipped = await apply(plan, say);
          parts.push(`Gear: ${plan.changes.length} swap(s) (+${((Math.exp(plan.gain) - 1) * 100).toFixed(1)}%)` + (skipped.length ? ' · skipped: ' + skipped.join(' · ') : ''));
        }
        const sp = runOptimize();
        if ((sp.skills || []).some((k) => k.freePlan)) { await applyFreeSkills(sp, say); parts.push('free points assigned'); }
      }
      setBtn('transferring…'); say('Transferring refine/★…');
      const tr = await runTransfer(say); // free: goes first (each one is already logged to the history)
      if (tr.errs.length) parts.push('Transfer: skipped: ' + tr.errs.join(' · '));
      if (tr.done.length) parts.push('Transfer: ' + tr.done.join(' · '));
      const fp = planForge(liveSave(), loadRoles(), lsGet(LS.focus, 'caca'));
      if ((fp.acts.length || fp.swaps.length) && fp.gain >= CFG.forgeAutoMinGain) {
        setBtn('forging…'); say('Forging…');
        const r = await runForge(fp, say);
        const d = r.done;
        if (d.swap + d.ascend + d.refine + d.elevate === 0 && !r.errs.length) { if (d.later) doing(`Forge: ${d.later} step(s) wait for the next town trip`); } else
        parts.push(`Forge: ${forgeDone(d)} · ${fp.spend.gold.toLocaleString('en-US')} gold · +${((Math.exp(fp.gain) - 1) * 100).toFixed(1)}%`
          + (r.errs.length ? ' · skipped: ' + r.errs.join(' · ') : ''));
      }
      // where the gear stands against the target (max refine + newest wearable tier), when it changed
      try { const gtx = gearTargetTxt(gearTarget(liveSave())); if (gtx && gtx !== advCfg('gearTargetSaid', '')) { advSet('gearTargetSaid', gtx); parts.push(gtx); } } catch (e) { log('gear target', e); }
      // after the forge (the items are already the final ones), the reforge spends the Dust
      if (liveSave().smithReforge || reforgeNext(liveSave())) {
        setBtn('reforging…'); say('Reforging…');
        const rr = await runReforge(say);
        if (rr.tries || rr.errs.length) parts.push(reforgeMsg(rr));
      }
      // last (with the final items and the forge's copies already used), dismantles what's left unused
      if (lsGet(LS.autoClean, true)) {
        setBtn('cleaning bag…'); say('Cleaning the bag…');
        const cr = await runClean(say, CFG.cleanMaxPerRun);
        if (cr.done || cr.errs.length) parts.push(cleanMsg(cr));
      }
      setBtn();
      LAST_SIG = ''; // lets the gear optimizer check again
      if (!parts.length) { if (manual) setStatus('Nothing is worth doing right now: the team is already as good as it gets with what you have.'); return; }
      const msg = `${hm()}: ` + parts.join(' | ');
      forgeLogAdd(parts.join(' | '));
      log(manual ? 'improve all' : 'automatic forge', msg);
      if (box.style.display !== 'none') { FORGE = null; PLAN = null; render(); setStatus((manual ? '' : 'Automatic forge ') + msg); }
      notify(parts.join(' | '));
    } catch (e) {
      console.error('[Optimizer] improve all', e);
      setBtn('forge error: ' + e.message.slice(0, 40));
      if (manual) setStatus('Stopped: ' + e.message);
    } finally {
      // done: go back to the hunt if the script opened the Camp (or if you clicked Improve all)
      // while passing through the Camp: opens Mara for a few seconds so the game downloads the Black Market listings
      // only when the party is already there: no trip just for a look
      if (setOn('market') && atTownOrCamp()) { try { await bmPeek(); } catch (e) { /* carry on */ } }
      if (CAMP_BY_US || manual) { try { await leaveCamp(); } catch (e) { /* carry on */ } }
      CAMP_BY_US = false;
      await townBatchEnd();
      BUSY = false;
    }
  }
  async function doAll() { if (!BUSY) await improveAll({ manual: true }); }
  (async () => {
    for (let i = 0; i < 120 && !liveSave(); i++) await sleep(1000); // wait for the game to connect
    await sleep(3000);
    // a reload in the middle of an errand leaves the party at the Camp (or in town) with nobody marked as having taken
    // it there: with no click from you since the load, it's the optimizer's, so its steps leave it as usual (else it
    // waits there for the whole Advisor pass, earning nothing)
    try { const sv = liveSave(); if (sv && !sv.dungeon && !USER_INPUT_AT && (store().getState().atCamp || inTown())) { CAMP_BY_US = true; CAMP_STAGE = { map: sv.lastHuntMap, stage: sv.stage }; } } catch (_) { /* carry on */ }
    autoTick();
    setInterval(autoTick, CFG.autoEverySec * 1000);
    setTimeout(forgeTick, 60000);
    setInterval(forgeTick, CFG.forgeEverySec * 1000);
  })();

  // draggable button: hold and drag it wherever you want; the position is saved
  const BTN_POS = 'sfOtim.btnPos';
  const clampPos = (x, y) => [
    Math.max(0, Math.min(window.innerWidth - btn.offsetWidth, x)),
    Math.max(0, Math.min(window.innerHeight - btn.offsetHeight, y)),
  ];
  // panel and notice follow the button (they open upwards if it's on the bottom half of the screen)
  // ------------------------------------------------ boss simulator (real fight)
  // Runs the game's own combat engine (worker-*.js) in an isolated copy, with a copy of the
  // save: nothing goes to the server. Tests skill point distributions against the stage 5 boss
  // of the current map and suggests the best one (apply = paid reset, only via the button).
  let SIM = null;
  // the simulators hold one party at a time (setSave), so checks that run at the same moment (Advisor timer, a tab's
  // button) take turns instead of loading their party over each other's mid-run
  let SIM_Q = Promise.resolve();
  // simulations: with VIP (the Camp is one click away) the party hunts while the optimizer thinks, and comes back for
  // the next town-only step. Without VIP (a walk each way) it stays in town for short ones, and walks back to the hunt
  // before any expected to take over a minute ("Who's useful" alone can take 20). expMs: the expected duration.
  const huntWhileThinking = async (expMs = 0) => {
    try {
      if (!(CAMP_BY_US || TOWN_LEAVE) || !atTownOrCamp() || (liveSave() || {}).dungeon) return;
      const camp = store().getState().atCamp && useCamp();
      if (camp ? document.querySelector('.npc-close') : expMs < 60000) return;
      TOWN_LEAVE = false; await leaveCampNow(); CAMP_BY_US = false;
    } catch (_) { /* carry on */ }
  };
  function simTurn(fn) { const run = async () => { await huntWhileThinking(); return fn(); }; const p = SIM_Q.then(run, run); SIM_Q = p.catch(() => {}); return p; }
  let SUB_NAMES = null; // subclass id -> the game's name (from the simulators' copy of the combat code)
  /** The simulators. lab = the trait reroll tool's own pair (your request, Dec 16): it runs while the Advisor uses the
   *  main ones, and closes itself after 10 idle minutes (no memory or threads held while unused). */
  let LAB_SIM = null, LAB_IDLE = 0;
  async function loadSim(lab) {
    if (!lab && SIM) return SIM;
    if (lab && LAB_SIM) return LAB_SIM;
    const main = document.querySelector('script[type="module"][src*="/assets/index-"]');
    let raw = main ? await (await fetch(main.src, { cache: 'no-cache' })).text() : '';
    let wm = raw.match(/worker-[\w-]+\.js/);
    if (!wm) {
      const html = await (await fetch('/?sfo=' + Date.now(), { cache: 'no-store' })).text();
      const m = html.match(/src="(\/assets\/index-[\w-]+\.js)"/);
      if (m) { raw = await (await fetch(m[1], { cache: 'no-cache' })).text(); wm = raw.match(/worker-[\w-]+\.js/); }
    }
    if (!wm) throw new Error("couldn't find the game's combat code");
    const url = new URL('/assets/' + wm[0], location.href).href;
    const src = await (await fetch(url, { cache: 'no-cache' })).text();
    const one = (re, what) => { const m = [...src.matchAll(re)]; if (m.length !== 1) throw new Error(`The game changed: couldn't find "${what}". Update the script.`); return m[0][1]; };
    const eg = one(/function ([\w$]+)\(e,t,n\)\{let r=new [\w$]+\(e,t,n,!0\);for\(;;\)\{let e=r\.step\(\);if\(e\)return e\}\}/g, 'boss simulation');
    const cm = src.match(new RegExp('function ' + eg.replace(/\$/g, '\\$') + '\\(e,t,n\\)\\{let r=new ([\\w$]+)\\('));
    if (!cm) throw new Error('The game changed: couldn\'t find "hunt simulation". Update the script.');
    const xm = src.match(/function ([\w$]+)\(e\)\{(?:if\(e\.pet\)\{.{0,200}?\}\})?if\(e\.hero\)\{let t=Math\.min\(Math\.max\(0,e\.hero\.rarity\),6\)/); // since 12/10 a pet branch comes first
    const wn = one(/let n=e\.save,r=[\w$]+\(e,t\);if\(!r\)return`Herói inválido`;if\(![\w$]+\(r\)\)return`Nenhum ponto gasto`;let i=([\w$]+)\(r\.baseLevel\)/g, 'reset cost');
    // the scoring workers' game tables and functions, from this same combat code (the page reads them from its copy of
    // the main code; the self-test checks both give identical scores). Any missing: lineups are scored on the page.
    const scoreGame = (() => {
      const o = (re) => { const m = [...src.matchAll(re)]; return m.length === 1 ? m[0] : null; };
      // the hero stats function alone (unique in the code): what follows it keeps changing between updates
      // (a stats table, then a subclass table on Dec 17, then another function in the next update)
      const x5 = o(/function ([\w$]+)\(e,t\)\{return [\w$]+\(t,[\w$]+\(e,t\)\)\}/g);
      const rq = o(/function ([\w$]+)\(e,t\)\{let n=([\w$]+)\[t\.defId\];return n\?e\.baseLevel<n\.reqLevel/g);
      const one1 = (re) => { const m = o(re); return m && m[1]; };
      const v = {
        SK: one1(/([\w$]+)=\{golpe_pesado:\{id:`golpe_pesado`/g), SUM: one1(/([\w$]+)=\{matilha:`stone-wolf`/g),
        MAPS: one1(/([\w$]+)=\{soulforge:\{id:`soulforge`,name:`Soulforge`/g), MAPEL: one1(/([\w$]+)=\{campos_de_cinza:\[`fogo`,`terra`\]/g),
        MON: one1(/([\w$]+)=\{brasinha:\{id:`brasinha`/g), BEATS: one1(/([\w$]+)=\{fogo:\[`gelo`,`sombra`\],agua:/g),
        jn: one1(/function ([\w$]+)\(e\)\{let t=[\w$]+\(e\),n=[\w$]+\(e\)\?\[t\.exclusive,\.\.\.t\.skills\]/g),
        Fn: one1(/function ([\w$]+)\(e\)\{let t=Math\.floor\(e\.baseLevel\/2\)\+2\*e\.rarity;/g),
      };
      if (!x5 || !rq || Object.values(v).some((x) => !x)) return null;
      return `{X5:${x5[1]},req:${rq[1]},B:${rq[2]},${Object.entries(v).map(([k, x]) => `${k}:${x}`).join(',')}}`;
    })();
    const hook = "self.addEventListener('message',async(ev)=>{const d=ev.data;if(!d||!d.__sfo)return;ev.stopImmediatePropagation();"
      + 'try{const r=await eval(d.code);self.postMessage({__sfo:d.__sfo,ok:true,r})}catch(e){self.postMessage({__sfo:d.__sfo,ok:false,r:String(e&&e.message||e)})}});\n';
    const blobUrl = URL.createObjectURL(new Blob([hook + src.split('import.meta.url').join(JSON.stringify(url))], { type: 'text/javascript' }));
    // at most a quarter of the PC's threads: on an 8-thread PC the sims used 4 (50% CPU). Same seeds, same results,
    // the Advisor just takes longer while the party keeps hunting. 16+ threads keep all 4.
    const nW = lab ? Math.max(1, Math.min(CFG.labWorkers, Math.floor((navigator.hardwareConcurrency || 4) / 8))) : Math.max(1, Math.min(CFG.simWorkers, Math.floor((navigator.hardwareConcurrency || 4) / 4)));
    const workers = [];
    let n = 0;
    const mkCall = (w) => (code, ms = 180000) => new Promise((res, rej) => {
      const id = ++n;
      const t = setTimeout(() => { w.removeEventListener('message', h); rej(new Error('the simulation took too long')); }, ms);
      const h = (e) => { if (e.data && e.data.__sfo === id) { clearTimeout(t); w.removeEventListener('message', h); e.data.ok ? res(e.data.r) : rej(new Error(e.data.r)); } };
      w.addEventListener('message', h);
      w.postMessage({ __sfo: id, code });
    });
    // per fight: win = seconds; loss = 600 s + the boss's remaining HP; a death weighs 5 s (returns sums)
    // optional dungeon hooks (start a daily, entries left, difficulty unlocked, definitions)
    const opt1 = (re) => { const m = [...src.matchAll(re)]; return m.length === 1 ? m[0] : null; };
    const dPf = opt1(/function ([\w$]+)\(e,t,n,r=[\w$]+\(\)\)\{let i=[\w$]+\(e,t,n,r\);if\(i\)return i;let a=e\.save;return a\.daily\.used\[t\]/g);
    const dUf = opt1(/function ([\w$]+)\(e,t,n=[\w$]+\(\)\)\{return [\w$]+\(e,n\),Math\.max\(0,/g);
    const dDf = opt1(/function ([\w$]+)\(e,t\)\{return e\.unlockedMaps\.includes\([\w$]+\[[\w$]+\[t\]\.reqMap-1\]\)\}/g);
    const dDefs = opt1(/([\w$]+)=\[\{name:`Normal`,reqMap:[^\]]+\],(?:[\w$]+=\[[^\]]*\];function [\w$]+\(e,t\)\{[^}]*\}const )?([\w$]+)=\{biblioteca:/g);
    const dungeonCode = dPf && dUf && dDf && dDefs ? `
      self.__SfoDP=${dPf[1]};self.__SfoDU=${dUf[1]};self.__SfoDD=${dDf[1]};self.__sfoDgDefs=()=>({list:Object.values(${dDefs[2]}).map(d=>({id:d.id,name:d.name,blurb:d.blurb})),diffs:${dDefs[1]}.map((c,i)=>({i,name:c.name,reqMap:c.reqMap,rewardMul:c.rewardMul,open:!!self.__SfoDD(self.__sfoSave,i)})),
        entries:Object.fromEntries(Object.keys(${dDefs[2]}).map(id=>[id,self.__SfoDU(self.__sfoSave,id)]))});
      self.__sfoDaily=(id,diff,seeds)=>{let wins=0,sec=0;for(const sd of seeds){const s=structuredClone(self.__sfoSave);delete s.dungeon;s.daily.used={};s.settings.autoDepths=false;
        const p=new self.__SfoSimC(self.__sfoSeed(s,sd),{mapId:s.lastHuntMap,stage:s.stage||1,useMine:true,potions:s.potions,maxSeconds:1e9},sd,true);const g=p.game;const err=self.__SfoDP(g,id,diff);if(err)return{err:String(err)};
        const t0=g.save.playSeconds,w0=g.save.dungeonsWon||0;let n=0;while(g.save.dungeon&&n<40000){g.step();n++;}
        wins+=(g.save.dungeonsWon||0)>w0?1:0;sec+=g.save.playSeconds-t0;}return{wins,runs:seeds.length,sec:sec/seeds.length}};` : '';
    // the Depths: the game's own start (next floor) with its auto-climb on, run until the party loses; restarted when
    // the game stops on a floor of its own (a won chain that ended). Floors gained per seed and the time it took.
    const dDp = opt1(/function ([\w$]+)\(e\)\{let t=e\.save;if\(!e\.partyFull\)return`[^`]*`;if\(t\.dungeon\)return`[^`]*`;[\w$]+\(t\);let n=t\.depthsFloor\+1/g);
    const depthsCode = dDp ? `
      self.__SfoDS=${dDp[1]};self.__sfoDepths=(seeds,maxGain)=>{const out=[];for(const sd of seeds){const s=structuredClone(self.__sfoSave);delete s.dungeon;s.settings.autoDepths=true;let f0=null;
        const p=new self.__SfoSimC(self.__sfoSeed(s,sd),{mapId:s.lastHuntMap,stage:s.stage||1,useMine:true,potions:s.potions,maxSeconds:1e9},sd,true);const g=p.game;const t0=g.save.playSeconds;
        for(let k=0;k<maxGain;k++){if(f0!=null&&(g.save.depthsFloor||0)-f0>=maxGain)break;const err=self.__SfoDS(g);if(err)return{err:String(err)};const b=g.save.depthsFloor||0;if(f0==null)f0=b;let n=0;while(g.save.dungeon&&n<600000){g.step();n++;}if((g.save.depthsFloor||0)<=b)break;}
        out.push({gain:(g.save.depthsFloor||0)-(f0||0),sec:g.save.playSeconds-t0,f0:f0||0});}return out};` : '';
    // the World Boss (since 12/15): the game's own start (its 60 s fight, the boss's skills, parts and the Breach), run
    // to the end with the fight left on Automatic (no hold, no part focus), like a real ticket. Damage and deaths per seed.
    const wbF = opt1(/function ([\w$]+)\(e,t\)\{let n=e\.save,r=[\w$]+\[t\];if\(!r\)return`World Boss desconhecido`/g);
    const wbCode = wbF ? `
      self.__SfoWB=${wbF[1]};self.__sfoWB=(boss,seeds,order,sv)=>{const out=[];for(const sd of seeds){const s=structuredClone(sv||self.__sfoSave);delete s.dungeon;s.worldBoss=undefined;
        const p=new self.__SfoSimC(self.__sfoSeed(s,sd),{mapId:s.lastHuntMap,stage:s.stage||1,useMine:true,potions:s.potions,maxSeconds:1e9},sd,true);const g=p.game;const err=self.__SfoWB(g,boss);if(err)return[{err:String(err)}];const wb=g.save.dungeon.wb;
        const pick=()=>{const k=(order||[]).find(k=>wb.parts[k]>0);wb.focus=k||'';};
        let n=0,deaths=0;const dead=new Set();while(g.save.dungeon&&n<200000){if(order&&n%16===0)pick();g.step();n++;g.heroes.forEach((x,i)=>{if(x.deadUntil&&!dead.has(i)){dead.add(i);deaths++}else if(!x.deadUntil)dead.delete(i)});}
        const a=(g.save.worldBoss&&g.save.worldBoss.attempts||[]).slice(-1)[0];out.push(a?{dmg:a.dmg,parts:a.parts,deaths}:{err:'the fight did not end'});}return out};
      self.__sfoWBPlan=(boss,sv,orders,seeds)=>orders.map(o=>self.__sfoWB(boss,seeds,o,sv));
      self.__sfoWBParts=(boss,sv)=>{const s=structuredClone(sv||self.__sfoSave);delete s.dungeon;s.worldBoss=undefined;const p=new self.__SfoSimC(s,{mapId:s.lastHuntMap,stage:s.stage||1,useMine:true,potions:s.potions,maxSeconds:1e9},1,true);
        const g=p.game;const e=self.__SfoWB(g,boss);return e?[]:Object.keys(g.save.dungeon.wb.parts)};` : '';
    // the game's functions are kept under private names first: a minified name (c0, g, p…) can match a local variable below
    // Since a game update the simulator takes its dice from the save (rngState) and uses the seed only for made-up
    // teams, so every seed ran the very same fight: 10 boss fights were one fight 10 times. Each seed sets the dice
    const init = `self.__sfoSeed=(s,sd)=>{s.rngState=(Math.imul((sd|0)+1,0x9e3779b1)^0x6d2b79f5)|0;return s};self.__SfoSimC=${cm[1]};self.__SfoEg=${eg};self.__sfoSim=(map,pts,seeds,stage)=>{const s=structuredClone(self.__sfoSave);for(const [u,p] of Object.entries(pts)){const h=s.heroes.find(h=>h.uid===+u);if(h)h.skillPts=p;}
      const b={mapId:map,stage:stage||5,useMine:true,potions:s.potions,maxSeconds:600};let cost=0,wins=0,sec=0,deaths=0;
      for(const sd of seeds){const r=self.__SfoEg(self.__sfoSeed(s,sd),b,sd);cost+=(r.win?r.seconds:600+600*r.bossHp)+5*r.deaths;wins+=r.win?1:0;sec+=r.seconds;deaths+=r.deaths;}
      return{cost,wins,runs:seeds.length,sec,deaths}};
      self.__sfoReset=(lvl)=>${wn}(lvl);
      self.__sfoVal=(its)=>${xm ? 'its.map(it=>' + xm[1] + '({item:it}))' : 'null'};
      self.__sfoFarm=(map,stage,pts,tacs,secs,seeds,mods)=>{let xp=0,sec=0,kills=0,deaths=0,wipes=0,boss=0,gold=0,drops=0,chests=0;const xpBy={};
        for(const sd of seeds){const s=structuredClone(self.__sfoSave);for(const h of s.heroes){if(pts[h.uid])h.skillPts=pts[h.uid];if(tacs&&tacs[h.uid])h.tactics=tacs[h.uid];if(mods&&mods.eq&&mods.eq[h.uid])h.equippedSkills=mods.eq[h.uid];if(mods&&mods.traits&&mods.traits[h.uid])h.traits=mods.traits[h.uid];h.baseXp=0;}if(mods&&mods.order)s.heroes=mods.order.map(u=>s.heroes.find(h=>h.uid===u)).filter(Boolean);const L0=Object.fromEntries(s.heroes.map(h=>[h.uid,h.baseLevel]));const g0=s.gold||0;const c0=s.chests||0;const u0=new Set((s.bag||[]).map(i=>i.uid));
          const k0=s.totalKills||0;const p=new self.__SfoSimC(self.__sfoSeed(s,sd),{mapId:map,stage,useMine:true,potions:s.potions,maxSeconds:1e9},sd,true);const g=p.game;
          g.save.trophyMiss={};const tm=()=>Object.values(g.save.trophyMiss||{}).reduce((a,b)=>a+b,0);let lt=0;
          const dead=new Set();while(p.seconds<secs&&!g.wipes&&!g.isTown){g.step();g.heroes.forEach((x,i)=>{if(x.deadUntil&&!dead.has(i)){dead.add(i);deaths++}else if(!x.deadUntil)dead.delete(i)});
            const t=tm();if(t>lt)boss+=t-lt;else if(t<lt)boss+=1;lt=t;}
          for(const h of g.save.heroes){let v=h.baseXp||0;for(let l=L0[h.uid]??h.baseLevel;l<h.baseLevel;l++)v+=Math.floor(2*(30*l**2.4*1.035**l+30));xpBy[h.uid]=(xpBy[h.uid]||0)+v;xp+=v;}gold+=(g.save.gold||0)-g0;chests+=Math.max(0,(g.save.chests||0)-c0);drops+=(g.save.bag||[]).filter(i=>!u0.has(i.uid)&&i.rarity>=1).length;kills+=(g.save.totalKills||0)-k0;wipes+=g.wipes?1:0;sec+=secs;}
        return{xp,xpBy,sec,kills,deaths,wipes,boss,gold,drops,chests,runs:seeds.length}};${dungeonCode}${depthsCode}${wbCode}'ok'`;
    const calls = [];
    for (let i = 0; i < nW; i++) { const w = new Worker(blobUrl, { type: 'module' }); workers.push(w); const c = mkCall(w); await c(init, 30000); calls.push(c); }
    // measurement only (Dec 16, your OK): how many hunt simulations are exact repeats (same save sent to the simulators,
    // same stage, options and seed: the result is then identical) and how much time they take. Changes nothing
    const fnv = (s) => { let h = 0x811c9dc5, g = 0; for (let i = 0; i < s.length; i++) { h ^= s.charCodeAt(i); h = Math.imul(h, 16777619); if ((i & 7) === 0) g = (g * 31 + h) | 0; } return (h >>> 0).toString(36) + (g >>> 0).toString(36) + s.length.toString(36); };
    let SAVE_H = '';
    const SEEN = new Map(), REP = lsGet('sfo.simRepeat', { since: Date.now(), jobs: 0, ms: 0, rep: 0, repMs: 0 });
    const setSave = (save) => { const js = JSON.stringify(save); SAVE_H = fnv(js); return Promise.all(calls.map((c) => c(`self.__sfoSave=${js};1`, 30000))); };
    // splits the fights among the simulators and combines the averages
    const run = async (map, pts, seeds, stage) => {
      const parts = calls.map((_, i) => seeds.filter((__, k) => k % calls.length === i)).filter((x) => x.length);
      const rs = await Promise.all(parts.map((sd, i) => calls[i](`self.__sfoSim(${JSON.stringify(map)},${JSON.stringify(pts)},${JSON.stringify(sd)},${stage || 5})`)));
      const t = rs.reduce((a, r) => ({ cost: a.cost + r.cost, wins: a.wins + r.wins, runs: a.runs + r.runs, sec: a.sec + r.sec, deaths: a.deaths + r.deaths }), { cost: 0, wins: 0, runs: 0, sec: 0, deaths: 0 });
      return { cost: t.cost / t.runs, wins: t.wins, runs: t.runs, sec: t.sec / t.runs, deaths: t.deaths / t.runs };
    };
    // hunts: spreads (option × seed) across all simulators and sums per option
    const farmMany = async (opts, seeds, secs) => {
      const jobs = []; opts.forEach((o, i) => seeds.forEach((sd) => jobs.push({ i, sd })));
      const acc = opts.map(() => ({ xp: 0, sec: 0, kills: 0, deaths: 0, wipes: 0, boss: 0, gold: 0, drops: 0, chests: 0, runs: 0 }));
      let next = 0;
      await Promise.all(calls.map(async (c) => {
        while (next < jobs.length) {
          const j = jobs[next++]; const o = opts[j.i];
          const code = `self.__sfoFarm(${JSON.stringify(o.map)},${o.stage},${JSON.stringify(o.pts)},${JSON.stringify(o.tacs || null)},${secs},[${j.sd}],${JSON.stringify(o.mods || null)})`;
          const t0 = performance.now();
          const r = await c(code);
          try { const k = SAVE_H + fnv(code), ms = performance.now() - t0; REP.jobs++; REP.ms += ms; if (SEEN.has(k)) { REP.rep++; REP.repMs += ms; } else { SEEN.set(k, 1); if (SEEN.size > 20000) SEEN.delete(SEEN.keys().next().value); } } catch (_) { /* measurement only */ }
          for (const k of Object.keys(acc[j.i])) if (k !== 'xpBy') acc[j.i][k] += r[k];
          const by = acc[j.i].xpBy = acc[j.i].xpBy || {}; for (const u in (r.xpBy || {})) by[u] = (by[u] || 0) + r.xpBy[u];
        }
      }));
      if (!lab) lsSet('sfo.simRepeat', REP); // (the trait tool's simulators don't count in that measurement)
      // boss trophy: 1.5% + 0.2% per attempt without a trophy → on average 1 every ~22.4 kills of the map's boss
      return acc.map((a) => ({ ...a, xph: a.sec ? a.xp / a.sec * 3600 : 0, goldH: a.sec ? a.gold / a.sec * 3600 : 0, dropsH: a.sec ? a.drops / a.sec * 3600 : 0, chestH: a.sec ? (a.chests || 0) / a.sec * 3600 : 0, killsH: a.sec ? a.kills / a.sec * 3600 : 0, bossH: a.sec ? a.boss / a.sec * 3600 : 0, trophyH: a.sec ? a.boss / a.sec * 3600 / 22.4 : 0 }));
    };
    // daily dungeon: spreads the seeds across the simulators
    const daily = dungeonCode ? async (id, diff, seeds) => {
      const parts = calls.map((_, i) => seeds.filter((__, k) => k % calls.length === i)).filter((x) => x.length);
      const rs = await Promise.all(parts.map((sd, i) => calls[i](`self.__sfoDaily(${JSON.stringify(id)},${diff},${JSON.stringify(sd)})`)));
      const err = rs.find((r) => r.err);
      if (err) return { err: err.err, wins: 0, runs: 0 };
      return { wins: rs.reduce((a, r) => a + r.wins, 0), runs: rs.reduce((a, r) => a + r.runs, 0) };
    } : null;
    const dgDefs = dungeonCode ? () => calls[0]('self.__sfoDgDefs()') : null;
    // the Depths: one seed per simulator call, all simulators at once; returns [{gain, sec}] per seed
    const depths = depthsCode ? async (seeds, maxGain = 30) => (await Promise.all(seeds.map((sd, i) => calls[i % calls.length](`self.__sfoDepths([${sd}],${maxGain})`, 900000)))).flat() : null;
    const wb = wbCode ? async (boss, seeds, order, sv) => (await Promise.all(seeds.map((sd, i) => calls[i % calls.length](`self.__sfoWB(${JSON.stringify(boss)},[${sd}],${JSON.stringify(order || null)},${sv ? JSON.stringify(sv) : 'null'})`, 300000)))).flat() : null;
    const wbParts = wbCode ? (boss, sv) => calls[0](`self.__sfoWBParts(${JSON.stringify(boss)},${JSON.stringify(sv)})`, 60000) : null;
    // one lineup in one call, its save carried along: no other plan's setSave can swap it mid-run (lineups run in parallel)
    let wbK = 0;
    const wbPlan = wbCode ? (boss, sv, orders, seeds) => calls[wbK++ % calls.length](`self.__sfoWBPlan(${JSON.stringify(boss)},${JSON.stringify(sv)},${JSON.stringify(orders)},${JSON.stringify(seeds)})`, 600000) : null;
    // the game's subclasses (a class fragment is fragmento_<subclass>; boss trophies like fragmento_desencaixado aren't)
    const subs = new Map([...src.matchAll(/([a-z_]+):\{id:`([a-z_]+)`,classId:`[a-z_]+`,name:`([^`]+)`/g)].filter((m) => m[1] === m[2]).map((m) => [m[1], m[3]]));
    SUB_NAMES = subs;
    const obj = { call: calls[0], calls, run, setSave, farmMany, daily, dgDefs, depths, wb, wbParts, wbPlan, n: calls.length, scoreGame, scoreReady: null, subs };
    if (lab) {
      obj.close = () => { workers.forEach((w) => w.terminate()); if (LAB_SIM === obj) LAB_SIM = null; };
      LAB_SIM = obj; return obj;
    }
    SIM = obj;
    return SIM;
  }
  // distributions of T points among the skills (step s; the last one takes the rest), plus the current one
  // Hero chests per hour, as an expectation (chests are too rare to count in a few simulated hunts): the game rolls
  // 0.02% × min(6, 1 + level/10) on every kill, ×10 on a stage-5 boss. Uses the simulated kills and boss kills.
  const chestPerKill = (lvl) => 2e-4 * Math.min(6, 1 + (lvl || 1) / 10);
  function chestRate(map, r, stage) {
    const m = GAME.MAPS[map] || {};
    const avg = m.levelRange ? m.levelRange[0] - 1 + (stage || 1) : 1, bl = avg;
    return Math.max(0, (r.killsH || 0) - (r.bossH || 0)) * chestPerKill(avg) + (r.bossH || 0) * 10 * chestPerKill(bl);
  }
  // your rule (Dec 14): XP and hero chests count 50/50 (more chests = more heroes = more power; levels come anyway).
  // A weighted geometric mean: with w = 0.5, 10% less XP is paid back by 10% more chests. The game's drop bonus scales
  // every spot's chests alike, so it can't change the ranking and is left out.
  // the panel's 'Hero chests in hunting' switch (on: your 50/50 rule; off at the official launch: XP only, the fastest way to new maps and their gear)
  const chestW = () => (advCfg('chestFarm', true) ? CFG.chestWeight : 0);
  const balScore = (xph, chestH) => { const w = chestW(); return Math.max(0, xph || 0) ** (1 - w) * Math.max(1e-6, chestH || 0) ** w; };  /** One check at a time: they all load their party into the same simulators. */
  // ------------------------------------------------------------ Party planner
  /**
   * Tries every lineup built from the party + storage (save.roster) and ranks them, in two steps:
   * 1) Fast pass, all lineups: the same team score as the gear optimizer. Stored heroes are simulated at the
   *    party's level (the median of the current party's levels) with their skill points spent by the
   *    optimizer. Everything level- and rarity-dependent comes from the game's own stats function (X5):
   *    rarity growth, skill points (level/2 + 2 x rarity), exclusive/evolved skills, party bonuses (same
   *    class / element), traits and auras.
   * 2) Real check, current party + the top 3: the game's own combat engine (same simulators as the Boss and
   *    Farm/h tabs) hunts the current map/stage and fights its stage 5 boss with each lineup.
   * Fairness: an incoming hero takes the outgoing hero's pet; the outgoing hero's gear goes to the bag; the gear
   * optimizer then re-fits everyone from the bag + the lineup's gear. The current lineup gets the same
   * treatment (re-fit gear, free points spent), so it's compared on the same terms. Survival is measured
   * against one shared reference (the current party's average incoming damage).
   * keepRoles: at most one tank and one healer (3 DPS, 2 DPS + tank, 2 DPS + healer, DPS + tank + healer). The fast
   * score handles healing/tanking only loosely, so the best lineup of each mix also gets the real combat check.
   */
  function partyLineups(save, roles, opts) {
    const party = save.heroes, size = party.length;
    const lv = party.map((h) => h.baseLevel).sort((a, b) => a - b);
    const level = lv[Math.floor((lv.length - 1) / 2)];
    const isParty = new Set(party.map((h) => h.uid));
    const sim = (h) => {
      const c = JSON.parse(JSON.stringify(h));
      c.__realLevel = h.baseLevel;
      // a stored hero far below the party is scored as if leveled to it (and has to level before joining); one within
      // CFG.levelGap is ready as they are, scored at their real level (Ninja Lv 67 beside Lv 71 heroes joins right away,
      // instead of every lineup with them waiting on a leveling that a few levels don't need)
      if (!isParty.has(h.uid) && h.baseLevel < level - CFG.levelGap) { c.baseLevel = level; c.baseXp = 0; c.skillPts = {}; c.__sim = true; }
      return c;
    };
    let cands = [...party, ...(save.roster || [])].filter((h) => GAME.F[h.classId]).map(sim);
    // a stored hero below the party's rarity is skipped when a hero of the same class (same kit, same element) at the
    // party's rarity or higher exists: it can't beat that twin, so its lineups only cost time. A low-rarity hero with
    // no such twin (the only tank, the only healer, the only one of an element) is always simulated.
    const guard = new Set(roleGuards()); // your best tank and healer: candidates whatever the pruning rules below say
    if (opts.pruneTwins !== false) {
      const minR = Math.min(...party.map((h) => h.rarity));
      cands = cands.filter((h) => isParty.has(h.uid) || guard.has(h.uid) || h.rarity >= minR || !cands.some((o) => o.uid !== h.uid && o.subclassId === h.subclassId && o.rarity >= minR));
    }
    // your rule: once the account has a variety of Epic+ heroes (CFG.commonSkipEpic of them, of 3+ subclasses), a stored
    // Common or Rare (rarity <= CFG.fodderMaxRarity) is fusion fodder, not a lineup candidate, unless it's your best tank
    // or healer (roleGuards: the rarest and the highest-level of each, the ones the tank/healer catch-up brings in)
    const epic = cands.filter((h) => h.rarity >= 2);
    if (epic.length >= CFG.commonSkipEpic && new Set(epic.map((h) => h.subclassId)).size >= 3) {
      cands = cands.filter((h) => isParty.has(h.uid) || h.rarity > CFG.fodderMaxRarity || guard.has(h.uid));
    }
    // the screening pass (planPartyNow) can narrow the stored heroes to the ones that came close in single swaps
    if (opts.only) cands = cands.filter((h) => isParty.has(h.uid) || guard.has(h.uid) || opts.only.has(h.uid));
    const roleKey = (hs) => hs.map((h) => roleOf(h, roles)).filter((r) => r === 'tank' || r === 'heal').sort().join(',');
    const want = roleKey(party), noHeal = want.split(',').filter((r) => r && r !== 'heal').join(','), noTank = want.split(',').filter((r) => r && r !== 'tank').join(',');
    const lineups = [], tpl = partyTemplate(), need = tpl ? tplNeed(tpl, size) : {}, sr = size >= 2 ? survivorRole(save, roles) : null;
    const pick = (start, acc) => {
      if (acc.length === size) {
        if (new Set(acc.map((h) => h.subclassId)).size !== size) return; // game rule: one hero per subclass
        // the current party is always scored (everything is compared with it), whatever the rules below say
        if (!acc.every((h) => isParty.has(h.uid))) {
          // your party roles (Party tab) come first: only lineups with every role you asked for
          if (tpl && !fitsTemplate(acc, roles, tpl)) return;
          // your rule: the party always carries its survivor (a healer, or a tank when you own no healer)
          if (sr && !acc.some((h) => roleOf(h, roles) === sr)) return;
          // every sensible mix: 3 DPS, 2 DPS + tank, 2 DPS + healer, DPS + tank + healer (never two tanks or two healers,
          // unless your party roles ask for them); the best of each mix gets the real combat check, which judges
          // healing and tanking properly
          if (opts.keepRoles) {
            const n = (r) => acc.filter((h) => roleOf(h, roles) === r).length;
            if (n('tank') > Math.max(1, need.tank || 0) || n('heal') > Math.max(1, need.heal || 0)) return;
          }
        }
        lineups.push(acc.slice());
        return;
      }
      for (let i = start; i < cands.length; i++) { acc.push(cands[i]); pick(i + 1, acc); acc.pop(); }
    };
    pick(0, []);
    return { level, lineups, isParty, cands };
  }

  /** One check at a time: they all load their party into the same simulators. */
  // Lineup scores in parallel: the party planner's fast scores (most of a plan's time, and of "Who's useful") run in
  // the combat simulators, which sit idle while lineups are scored. Same source (the <score-core> lines of this
  // script), same save, same inputs, so the same numbers (the self-test compares them with the page's own scores).
  // Any failure scores the lineup on the page instead, as before.
  async function scoreWorkers() {
    if (!CFG.scoreWorkers) return null;
    const sim = await loadSim();
    if (!sim.scoreGame) return null;
    if (!sim.scoreReady) sim.scoreReady = (async () => {
      const src = sfoMain.toString(), a = src.indexOf('  // <score-core>'), b = src.indexOf('  // </score-core>');
      if (a < 0 || b < a) return false;
      const code = `self.__sfoG=${sim.scoreGame};self.__sfoSc=(()=>{'use strict';let CFG=null,MOVE_E=null,STG={};const GAME=self.__sfoG;`
        + `const SLOTS=${JSON.stringify(SLOTS)},LS={roles:''};const log=()=>{},lsGet=(k,d)=>d,store=()=>({getState:()=>({stage:STG})}),yieldNow=()=>Promise.resolve();`
        + `const isMelee=${isMelee.toString()};const moveE=${moveE.toString()};\n${src.slice(a, b)}\n`
        + `const C=new Map();return{`
        + `ctx:(id,x,e)=>{C.set(id,{e,s:null,x});return 1},`
        + `score:async(id,lu)=>{const c=C.get(id);CFG=c.e.CFG;MOVE_E=c.e.MOVE_E;STG=c.e.STG;`
        + `if(!c.s)c.s=makeScorer(c.x.save,c.x.roles,c.x.focus,c.x.opts,c.x.save.heroes,new Set(c.x.save.heroes.map((h)=>h.uid)),true);`
        + `const{vs,...light}=await c.s.score(lu);light.uids=vs.heroes.map((h)=>h.uid);return light},clear:(id)=>{C.delete(id);return 1}}})();1`;
      try { await Promise.all(sim.calls.map((c) => c(code, 60000))); return true; } catch (e) { log('scoring workers', e); return false; }
    })();
    return (await sim.scoreReady) ? sim : null;
  }
  // light records (as fastScore keeps them) for these lineups, in order; null where a worker failed
  let SCORE_ID = 0;
  async function scoreInWorkers(sim, save, roles, focus, opts, lus, onOne) {
    const st = (store() && store().getState().stage) || {};
    // each batch has its own context in the workers (a self-test and a plan can overlap: neither touches the other's)
    const id = ++SCORE_ID;
    const env = JSON.stringify({ CFG, MOVE_E, STG: { mapId: st.mapId, level: st.level } }), ctx = JSON.stringify({ save, roles, focus, opts });
    await Promise.all(sim.calls.map((c) => c(`self.__sfoSc.ctx(${id},${ctx},${env})`, 120000)));
    const out = new Array(lus.length).fill(null); let next = 0;
    await Promise.all(sim.calls.map(async (c) => {
      while (next < lus.length) {
        const i = next++;
        try { out[i] = await c(`self.__sfoSc.score(${id},${JSON.stringify(lus[i])})`, 300000); } catch (e) { log('scoring worker: lineup', e); }
        if (onOne) onOne();
      }
    }));
    try { await Promise.all(sim.calls.map((c) => c(`self.__sfoSc.clear(${id})`, 30000))); } catch (_) { /* the next batch replaces it */ }
    return out;
  }
  function planParty(...a) { return simTurn(() => planPartyNow(...a)); }
  async function planPartyNow(save, roles, focus, opts, status) {
    await loadGame(status);
    const { X5 } = GAME;
    const party = save.heroes, size = party.length;
    if (!size) throw new Error('no heroes in the party');
    let { level, lineups, isParty, cands } = partyLineups(save, roles, opts);

    const { score } = makeScorer(save, roles, focus, opts, party, isParty, false);

    // Fast-pass scores are reused across plans (LINEUP_CACHE): a lineup whose heroes are unchanged (same rarity, level,
    // traits, books, skill points) keeps the score it got within the last CFG.lineupReuseH hours, for the same party,
    // roles, focus and options. The keys are exact, so any change in the bag (a new drop, often every minute or two)
    // starts a fresh set: in practice reuse saves the screening swaps inside one plan (they're lineups of the full scan
    // too), and whole plans only while the bag is unchanged. The finalists are
    // always scored again, fresh, before the real combat check. Only light records are kept (no save copy per lineup).
    // the key holds everything a fast score depends on besides the lineup's own heroes: the party (who and their pets,
    // which follow the slot), roles, focus, options, the map and stage (monsters), and move speed's measured worth.
    // Each kind of plan (this map, each "Who's useful" map) keeps its own bucket; the 6 most recently used stay.
    const ck = lineupPlanKey(save, roles, focus, opts);
    if (!LINEUP_CACHE) LINEUP_CACHE = new Map();
    let bucket = LINEUP_CACHE.get(ck);
    if (bucket) LINEUP_CACHE.delete(ck); else bucket = { m: new Map() };
    LINEUP_CACHE.set(ck, bucket); // most recent last
    while (LINEUP_CACHE.size > 6) LINEUP_CACHE.delete(LINEUP_CACHE.keys().next().value);
    const LC = bucket;
    const now = Date.now(), maxAge = CFG.lineupReuseH * 3600 * 1000;
    for (const [k, v] of LC.m) if (now - v.at > maxAge) LC.m.delete(k);
    const sigMemo = new Map(); // one hero copy = one signature for the whole plan
    const hsig = (h) => { let s = sigMemo.get(h); if (s == null) { s = lineupHeroSig(save, h); sigMemo.set(h, s); } return s; };
    let reused = 0;
    // one lineup's fast score (light record), from the reuse cache when its heroes are unchanged; null if it can't be scored
    const fromW = new Set(); // keys the scoring workers just filled (read once without counting as reused)
    const fastScore = async (lu) => {
      const key = lu.map(hsig).join('|'), hit = LC.m.get(key);
      if (hit) { if (fromW.has(key)) fromW.delete(key); else reused++; return { ...hit.r, lineup: lu }; }
      try {
        const { vs, ...light } = await score(lu);
        light.uids = vs.heroes.map((h) => h.uid);
        LC.m.set(key, { at: now, r: light });
        await yieldNow(); // one lineup at a time, so the game never stalls
        return { ...light, lineup: lu };
      } catch (e) { log('party planner: lineup skipped', e); return null; }
    };
    // a batch: the lineups not in the cache (each key once) go to the scoring workers, in parallel; then all are read in
    // order through fastScore exactly as one by one (cache hits, repeats counted as reused, a failed one scored here)
    const fastScoreMany = async (lus, prog) => {
      const sim = lus.length >= 8 ? await scoreWorkers().catch((e) => { log('scoring workers', e); return null; }) : null;
      if (sim) {
        const keys = lus.map((lu) => lu.map(hsig).join('|')), seenK = new Set(), todo = [];
        keys.forEach((k, i) => { if (!LC.m.has(k) && !seenK.has(k)) { seenK.add(k); todo.push(i); } });
        let done = lus.length - todo.length;
        if (todo.length) {
          try {
            const rs = await scoreInWorkers(sim, save, roles, focus, opts, todo.map((i) => lus[i]), () => { done++; if (done % 4 === 0) prog(done); });
            todo.forEach((i, k) => { if (rs[k]) { LC.m.set(keys[i], { at: now, r: rs[k] }); fromW.add(keys[i]); } });
          } catch (e) { log('scoring workers', e); }
        }
      }
      const out = [];
      for (let i = 0; i < lus.length; i++) { out.push(await fastScore(lus[i])); if (!sim && (i % 4 === 3 || i === lus.length - 1)) prog(i + 1); }
      if (sim) prog(lus.length);
      return out;
    };
    await huntWhileThinking(lineups.length > 20 ? 120000 : 0);
    // Screening, for big pools (more than CFG.screenOver lineups, e.g. after opening many chests): each stored hero first
    // goes into the party alone, in every slot, with the same fast score. Lineups are compared only within the same role
    // mix (a tank adds a survival term), and a hero stays a candidate when one of its swaps comes within
    // CFG.screenMargin of the best swap of that mix. The full scan then combines only those heroes.
    let screened = null, screenLus = [];
    if (lineups.length > CFG.screenOver) {
      const pc = party.map((h) => cands.find((x) => x.uid === h.uid) || h);
      const stored = cands.filter((h) => !isParty.has(h.uid));
      const swaps = [];
      for (const c of stored) for (let i = 0; i < size; i++) {
        const lu = pc.map((h, j) => (j === i ? c : h));
        if (new Set(lu.map((h) => h.subclassId)).size === size) swaps.push({ c, lu });
      }
      const mixKey = (lu) => lu.map((h) => roleOf(h, roles)).filter((r) => r === 'tank' || r === 'heal').sort().join(',');
      const best = new Map();
      const rsw = await fastScoreMany(swaps.map((x) => x.lu), (k) => status(`Screening ${stored.length} stored heroes… (${k}/${swaps.length})`, 0.15 * CFG.progScoreShare * k / swaps.length));
      for (let i = 0; i < swaps.length; i++) {
        const r = rsw[i];
        swaps[i].t = r ? r.t : -Infinity; swaps[i].mix = mixKey(swaps[i].lu);
        if (r && !(best.get(swaps[i].mix) >= r.t)) best.set(swaps[i].mix, r.t);
      }
      screenLus = swaps.map((x) => x.lu);
      const keep = new Set([...swaps.filter((x) => x.t >= best.get(x.mix) - CFG.screenMargin).map((x) => x.c.uid), ...roleGuards()]);
      const narrowed = partyLineups(save, roles, { ...opts, only: keep });
      screened = `screened ${stored.length} stored heroes down to ${keep.size} (${lineups.length.toLocaleString('en-US')} → ${narrowed.lineups.length.toLocaleString('en-US')} lineups)`;
      log('party planner:', screened);
      lineups = narrowed.lineups;
    }
    const res = [];
    const rsl = await fastScoreMany(lineups, (k) => { const i = k - 1; status(`Scoring lineups… (${i + 1}/${lineups.length}${reused ? `, ${reused} reused` : ''})`, CFG.progScoreShare * ((screened ? 0.15 : 0) + (screened ? 0.85 : 1) * (i + 1) / lineups.length)); });
    for (const r of rsl) if (r) res.push(r);
    // only the lineups that still exist stay cached (heroes fused away or sold drop out)
    const seen = new Set([...lineups, ...screenLus].map((l) => l.map(hsig).join('|'))); // screening swaps too: the next plan reuses them
    for (const k of [...LC.m.keys()]) if (!seen.has(k)) LC.m.delete(k);
    const cur = res.find((r) => !r.inc.length);
    if (!cur) throw new Error("couldn't score the current party");
    res.sort((a, b) => b.t - a.t);
    const mixOf = (r) => (r.lineup || r.vs.heroes).map((h) => roleOf(h, roles)) // reused records carry the lineup, not a save copy
      .filter((x) => x === 'tank' || x === 'heal').sort().join(',');
    const curMix = mixOf(cur), others = res.filter((r) => r !== cur);
    const bestOfMix = new Map(); // the best lineup of every other role mix (no healer, no tank…) gets the combat check too
    for (const r of others) { const m = mixOf(r); if (m !== curMix && !bestOfMix.has(m)) bestOfMix.set(m, r); }
    const finals = [cur, ...others.filter((r) => mixOf(r) === curMix).slice(0, 3), ...bestOfMix.values()];
    // the best lineup of each mix that's ready now (no one to level, no refining) gets the combat check too: lineups
    // scored with a stored hero leveled to the party crowd the top, and without a ready one nothing can swap in (Dorn,
    // a tank catching up, stayed in the party all through the fragment hours: Joran/Iara/Ninja was never checked)
    // Ready = no stored hero leveled in the score, no hero far below the party (one leveling), and the gear as it really
    // is: a lineup scored with a what-if refine (equalWeapon) is checked again with its real gear. Without this, a tank
    // catching up left no lineup for the dungeons and the Depths (Dec 15: every Iara lineup carried a what-if mace refine)
    const plv = party.map((h) => h.baseLevel).sort((a, b) => b - a), ptop2 = plv[1] != null ? plv[1] : plv[0];
    const lowIn = (r) => (r.lineup || r.vs.heroes).some((h) => (h.__realLevel ?? h.baseLevel) < ptop2 - CFG.levelGap);
    const readyOfMix = new Map();
    for (const r of others) { const m = mixOf(r); if (!readyOfMix.has(m) && !(r.sims || []).length && !lowIn(r)) readyOfMix.set(m, r); }
    for (const r of readyOfMix.values()) {
      if ((r.invest || []).length) finals.push({ ...r, lineup: r.lineup, real: true }); // its real-gear twin
      else if (!finals.includes(r)) finals.push(r);
    }
    // the finalists are scored again now (fresh gear fit and their full virtual save, which the checks below need)
    for (const f of finals) { try { Object.assign(f, await score(f.lineup, !!f.real)); } catch (e) { log('party planner: finalist rescore', e); } await yieldNow(); }
    if (!cur.vs) throw new Error("couldn't score the current party");
    for (let k = finals.length - 1; k > 0; k--) if (!finals[k].vs) finals.splice(k, 1);

    // real check with the game's combat engine
    const map = save.lastHuntMap || save.mapId;
    if (!opts.fastOnly && GAME.MAPS[map] && !GAME.MAPS[map].town && !GAME.MAPS[map].dungeon) {
      status(`Preparing ${CFG.simWorkers} combat simulators…`, CFG.progScoreShare);
      const sim = await loadSim();
      const stage = save.stage && save.lastHuntMap === map ? save.stage : 1;
      const HUNT = Array.from({ length: CFG.farmSeeds }, (_, i) => 2000 + i * 7919);
      const BOSS = Array.from({ length: CFG.simRuns }, (_, i) => 1000 + i * 7919);
      for (let k = 0; k < finals.length; k++) {
        const f = finals[k];
        const pts = Object.fromEntries(f.vs.heroes.map((h) => [h.uid, { ...(h.skillPts || {}) }]));
        await sim.setSave(f.vs);
        const cf = (x) => CFG.progScoreShare + (1 - CFG.progScoreShare) * (k + x) / finals.length;
        status(`Real check ${k + 1}/${finals.length}: hunting ${GAME.MAPS[map].name || map} stage ${stage}…`, cf(0));
        f.hunt = (await sim.farmMany([{ map, stage, pts, tacs: null }], HUNT, CFG.farmSeconds))[0];
        status(`Real check ${k + 1}/${finals.length}: stage 5 boss…`, cf(CFG.progHuntShare));
        f.boss = await sim.run(map, pts, BOSS);
      }
      await sim.setSave(liveSave());
      // the real hunt is the ground truth: show the finalists in that order (current party first)
      finals.splice(1, finals.length - 1, ...finals.slice(1).sort((a, b) => b.hunt.xph - a.hunt.xph));
    }
    // with what a swap needs (who goes in and out, pets): the party roles and the tank/healer catch-up pick from these
    const ranked = res.map((r) => ({ names: r.names, sims: r.sims, t: r.t, dps: r.dps, ehp: r.ehp, cur: r === cur,
      uids: r.uids || r.vs.heroes.map((h) => h.uid), inc: r.inc, out: r.out, pets: r.pets, invest: r.invest }));
    return { level, count: lineups.length, screened, keepRoles: !!opts.keepRoles, equalWeapon: !!opts.equalWeapon, cur, finals, ranked, map, savedAt: Date.now() };
  }

  /** Puts a lineup in place: unequip the outgoing heroes, swap the new ones in, move pets, then re-fit gear. */
  async function applyParty(f, status) {
    if (!(await toTownOrCamp())) throw new Error("couldn't reach the town or the Camp (heroes can only be swapped there)");
    const S = store();
    const send = async (cmd) => {
      await clickPause();
      const r = await S.getState().send(cmd);
      if (r && r.error) throw new Error(r.error);
      await sleep(CFG.cmdDelayMs);
    };
    const live = () => S.getState().save;
    for (let k = 0; k < f.inc.length; k++) {
      const out = f.out[k], inc = f.inc[k];
      const h = live().heroes.find((x) => x.uid === out.uid);
      if (!h) throw new Error(`${out.name} is no longer in the party`);
      if (Object.values(h.equipment || {}).some(Boolean)) { status(`Unequipping ${out.name}…`); await send({ type: 'unequipAll', heroUid: out.uid }); }
      status(`Swapping ${out.name} → ${inc.name}…`);
      await send({ type: 'swapHero', rosterUid: inc.uid, slot: live().heroes.findIndex((x) => x.uid === out.uid) });
    }
    for (const p of f.pets) { status('Moving pets…'); await send({ type: 'equipPet', heroUid: p.to, petUid: p.petUid }); }
  }

  let PARTY = null;
  /** Reuse keys (planPartyNow). A reused score must equal a fresh one, so the keys hold everything a fast score reads
   *  (optimizeGen and optimizeSkillsGen read the heroes, the bag, the map and the live stage; X5, the game's stat
   *  function, reads account-wide state such as account level, pets and codex):
   *  plan: party (who, pets, worn gear, computed stats), every equippable bag item, roles, focus, options, map, stage and
   *  live stage level, move speed's measured worth. Hero: the hero's own fields and its computed stats (X5), so any
   *  account-wide bonus that changes a hero changes its key. The self-test checks these keys (lineup reuse keys). */
  const fnv = (s) => { let h = 0x811c9dc5; for (let i = 0; i < s.length; i++) { h ^= s.charCodeAt(i); h = Math.imul(h, 0x01000193); } return (h >>> 0).toString(36) + s.length.toString(36); };
  const lineupPlanKey = (save, roles, focus, opts) => {
    const stg = (store() && store().getState().stage) || {};
    const gear = (save.bag || []).filter((it) => { const d = GAME.B[it.defId]; return d && SLOTS.includes(d.slot); });
    return JSON.stringify([save.heroes.map((h) => h.uid + ':' + (h.petUid ?? '')), roles, focus, !!opts.keepRoles, !!opts.equalWeapon, !!opts.fastOnly,
      save.mapId, save.lastHuntMap, save.stage, stg.mapId === save.mapId ? stg.level ?? null : null, MOVE_E ? [MOVE_E.melee, MOVE_E.ranged] : null,
      fnv(JSON.stringify(gear)), fnv(JSON.stringify(save.heroes.map((h) => [h.equipment, h.traits, h.skillPts, h.tactics]))),
      fnv(JSON.stringify(save.pets || [])), fnv(JSON.stringify(save.heroes.map((h) => GAME.X5(save, h))))]);
  };
  const lineupHeroSig = (save, h) => [h.uid, h.rarity, h.baseLevel, h.subclassId, h.classId, h.element, h.petUid ?? '', h.__sim ? 's' : '',
    fnv(JSON.stringify([h.traits || [], h.skillBooks || {}, h.skillPts || {}, h.tactics || null, h.equipment || {}])), fnv(JSON.stringify(GAME.X5(save, h)))].join(':');
  let LINEUP_CACHE = null; // fast-pass lineup scores reused across plans (planPartyNow): Map(plan key -> { m: lineup -> score })
  async function doPartyPlan() {
    if (BUSY) return;
    BUSY = true;
    const out = box.querySelector('.partyres');
    try {
      const save = JSON.parse(JSON.stringify(liveSave()));
      PARTY = await planParty(save, loadRoles(), lsGet(LS.focus, 'caca'), { keepRoles: lsGet('sfOtim.partyKeepRoles', true), equalWeapon: lsGet('sfOtim.partyEqualWeapon', false) }, setStatus);
      renderParty();
      setStatus('Party planner done.');
    } catch (e) { console.error(e); setStatus('Party planner stopped: ' + e.message); if (out) out.innerHTML = ''; } finally { BUSY = false; }
  }
  let PARTY_VIEW = 'finals';
  function renderParty() {
    const out = box.querySelector('.partyres');
    if (!out || !PARTY) return;
    const P = PARTY, c = P.cur;
    const mapName = (GAME.MAPS[P.map] || {}).name || P.map;
    if (PARTY_VIEW === 'all') {
      // every lineup by quick score, a page at a time
      const pg = pager('lineups', P.ranked.length, PER + 2, renderParty);
      out.innerHTML = `<div class="card"><div class="ch"><b>All ${P.ranked.length} lineups</b><button class="b sm" data-pv="finals">${ic('back')}Back</button></div><div class="rows">`
        + P.ranked.slice(pg.from, pg.to).map((r, i) => `<div class="r${r.cur ? ' cur' : ''}"><div class="m"><div title="${esc(r.names.join(', '))}">${pg.from + i + 1}. ${r.names.map(esc).join(', ')}${r.cur ? ' · now' : ''}</div>`
          + `<div class="s">damage ${pct(c.dps, r.dps)} · toughness ${pct(c.ehp, r.ehp)}</div></div></div>`).join('')
        + `</div>${pg.html}</div>`;
      pg.bind(out);
      out.querySelector('[data-pv]').onclick = () => { PARTY_VIEW = 'finals'; renderParty(); };
      fitPanel();
      return;
    }
    // "now" = no leveling or refining needed; "later" = better once the new heroes catch up
    // faster hunting never at the cost of bosses: a lineup that wins fewer boss fights (no tank to hold it…) isn't better
    const better = (f) => f.hunt && c.hunt && f.hunt.xph > c.hunt.xph * 1.03 && f.hunt.wipes <= c.hunt.wipes && (!f.boss || !c.boss || f.boss.wins / Math.max(1, f.boss.runs) >= c.boss.wins / Math.max(1, c.boss.runs));
    const ready = (f) => !f.sims.length && !(f.invest && f.invest.length);
    const bestNow = P.finals.slice(1).find((f) => better(f) && ready(f));
    const bestLater = P.finals.slice(1).find((f) => better(f) && !ready(f));
    const swapTxt = (f) => f.inc.map((h, i) => `${esc(f.out[i].name)} → ${esc(h.name)}`).join(', ');
    const xph = (f) => (f.hunt ? fmt(f.hunt.xph / Math.max(1, f.vs.heroes.length)) + ' XP/h' : '');
    const bossTxt = (f) => {
      if (!f.boss) return '';
      const b = f.boss;
      return b.wins ? `boss ${b.wins}/${b.runs} wins, ${Math.round(b.sec)} s` : (b.sec >= 590 ? 'boss: out of time (600 s)' : '<span class="down">boss: lost</span>');
    };
    let html = `<div class="verdict">${ic('sparkles')}<span>${!c.hunt ? `${P.count} lineups ranked.`
      : bestNow ? `Better now on ${esc(mapName)}: ${swapTxt(bestNow)} (${pct(c.hunt.xph, bestNow.hunt.xph)} XP/h)`
        : `Your party is the best you can field right now on ${esc(mapName)}.`}</span></div>`
      + (bestLater && c.hunt ? `<p class="lead">Worth leveling: ${swapTxt(bestLater)} would give ${pct(c.hunt.xph, bestLater.hunt.xph)} XP/h once at level ${P.level}.</p>` : '');
    html += `<div class="card"><div class="ch"><b>Finalists</b><span>simulated on ${esc(mapName)}${P.equalWeapon ? ' · what-if' : ''}</span></div><div class="rows">`;
    P.finals.forEach((f, k) => {
      const isCur = f === c;
      const title = isCur ? 'Current party' : f.inc.map((h, i) => `${esc(f.out[i].name)} → ${esc(h.name)}`).join(', ');
      const notes = [f.sims.length ? `needs leveling: ${f.sims.map((s) => `${s.name} Lv ${s.from}`).join(', ')}` : '', f.invest && f.invest.length ? `needs refining: ${f.invest.map((x) => `${x.item} +${x.refine}`).join(', ')}` : ''].filter(Boolean).join(' · ');
      html += `<div class="r${isCur ? ' cur' : ''}"><div class="m"><div title="${esc(f.names.join(', '))}"><b>${title}</b></div>`
        + `<div class="s" title="${esc(notes)}">${[xph(f) + (isCur || !c.hunt || !f.hunt ? '' : ' ' + pct(c.hunt.xph, f.hunt.xph)), bossTxt(f), notes ? '<span class="down">' + esc(notes) + '</span>' : ''].filter(Boolean).join(' · ')}</div></div>`
        + (isCur ? '' : `<button class="b sm" data-party="${k}">Use</button>`) + '</div>';
    });
    html += `</div><div class="acts" style="margin-top:8px"><button class="b sm" data-pv="all">${ic('list')}All ${P.ranked.length} lineups</button><span class="hint">"Use" asks first, then swaps heroes, pets and gear</span></div></div>`;
    out.innerHTML = html;
    out.querySelectorAll('[data-party]').forEach((b) => { b.onclick = () => doPartyApply(+b.dataset.party); });
    out.querySelector('[data-pv]').onclick = () => { PARTY_VIEW = 'all'; PAGE.lineups = 0; renderParty(); };
    fitPanel();
  }  async function doPartyApply(k) {
    if (BUSY || !PARTY) return;
    const f = PARTY.finals[k];
    if (!f || !f.inc.length) return;
    const live = liveSave();
    if (f.out.some((h) => !live.heroes.some((x) => x.uid === h.uid)) || f.inc.some((h) => !(live.roster || []).some((x) => x.uid === h.uid))) {
      setStatus('The party changed since the plan; run the planner again.'); return;
    }
    const swaps = f.inc.map((h, i) => `${f.out[i].name} → ${h.name}`).join(', ');
    const warn = (f.sims.length ? `\n\n${f.sims.map((s) => `${s.name} is level ${s.from}`).join(', ')}: the party will be weaker until they level up (the plan assumed level ${PARTY.level}).` : '')
      + (f.invest && f.invest.length ? `\n\nThe plan also assumed ${f.invest.map((x) => `${x.item} at +${x.refine}`).join(', ')}; that refining is not done by this button.` : '');
    if (!(await askOk(`Swap ${swaps}? The outgoing heroes' gear goes to the bag, their pets move to the new heroes, then gear is re-fitted.${warn}`))) return;
    BUSY = true;
    try {
      undoSnap('party change'); await applyParty(f, setStatus);
      PARTY = null;
      const pr = box.querySelector('.partyres'); if (pr) pr.innerHTML = '';
      setStatus('Lineup changed; re-fitting gear…');
      await sleep(500);
      const plan = runOptimize();
      if (plan.changes.length) await apply(plan, setStatus);
      await applyFreeSkills(runOptimize(), setStatus); // free points only, never a paid reset
      if (CAMP_BY_US) { await leaveCamp(); CAMP_BY_US = false; }
      setStatus(`New lineup: ${swaps}. Gear re-fitted.`);
      notify(`New lineup: ${swaps}`);
    } catch (e) { console.error(e); setStatus('Party change stopped: ' + e.message); } finally { BUSY = false; }
  }

  // ------------------------------------------------------------ Black Market (upgrades)
  // For each listed item: puts it in the bag of a copy of the save, runs the same gear optimizer and measures how much
  // the team improves. Cheap upgrades are bought on the spot (gold, or Souls listings within the day's Souls budget, set by the slider). No popup: the list shows
  // only when you ask (the Market button).
  const BM_CACHE = new Map(); // listing id + gear signature → result, so an unchanged list isn't scored again
  let BM = null;
  const bmPrice = (o) => `${o.price.toLocaleString('en-US')} ${o.currency === 'souls' ? 'Souls' : 'gold'}`;
  async function bmEvaluate() {
    const save = liveSave(), offers = bmOffers();
    if (!save || !GAME) return null;
    if (!offers) return { at: Date.now(), list: [], none: 'The game only downloads the listings while the Black Market is open. Open Mara once: the optimizer checks them right away.' };
    const roles = loadRoles(), focus = lsGet(LS.focus, 'caca');
    const base = await optimizeAsync(save, roles, focus);
    const baseT = teamScore(base.after, base.role);
    const H = save.heroes;
    const list = [];
    // also with the forge: a bought item may be worth it after being refined, given ★ or elevated to the current map
    // potential with a paid forge: unlimited gold and materials (the item's forge cost is shown alongside)
    const matIds = new Set(['minerio_de_refino', 'po_de_forja', 'pedra_de_ascensao']);
    for (const m of Object.values(GAME.MON || {})) for (const d of (m.drops || [])) if (d && d.id && !/^(pergaminho|tomo|bau)_/.test(d.id)) matIds.add(d.id);
    const rich = (sv) => ({ ...sv, gold: 1e9, materials: { ...sv.materials, ...Object.fromEntries([...matIds].map((k) => [k, 1e6])) } });
    let fp0 = null, fs0 = 0;
    try { fp0 = planForge(rich(save), roles, focus); fs0 = teamScore(fp0.after, fp0.role); } catch (_) { fp0 = null; }
    const gsig = advSig(save).split('|').slice(0, 2).join('|') + '|' + JSON.stringify(save.heroes.map((h) => Object.values(h.equipment || {}).map((i) => i && [i.uid, i.refine, i.stars, (i.affixes || []).length])));
    if (BM_CACHE.size > 2000) BM_CACHE.clear();
    for (const o of offers) {
      const ck = (o.id || o.marketId) + '|' + gsig;
      if (BM_CACHE.has(ck)) { const c = BM_CACHE.get(ck); if (c) list.push({ ...c, o }); continue; }
      await sleep(0); // one listing at a time, so the game never stalls
      BM_CACHE.set(ck, null);
      const it = o.item; const d = it && GAME.B[it.defId];
      if (!d || !SLOTS.includes(d.slot)) continue;
      if (!H.some((h) => roleOf(h, roles) !== 'off' && !GAME.req(h, it))) continue;
      const v = { ...it, uid: -1000000 - (o.marketId || 0) };
      const sv = { ...save, bag: [...save.bag, v] };
      const r = await optimizeAsync(sv, roles, focus, base.refInc);
      const ch = r.changes.find((c) => c.to && c.to.uid === v.uid);
      let gain = ch ? teamScore(r.after, r.role) - baseT : -1, forge = false, who = ch ? H[ch.hero].name : '', slot = ch ? ch.slot : d.slot;
      if (fp0) {
        try {
          const fp = planForge(rich(sv), roles, focus);
          const g2 = teamScore(fp.after, fp.role) - fs0;
          const sw = (fp.swaps || []).find((x) => x.uid === v.uid);
          if (sw && g2 > gain) {
            const mine = (fp.acts || []).filter((a) => a.uid === v.uid);
            gain = g2; forge = mine.length ? { gold: mine.reduce((a, x) => a + (x.gold || 0), 0), steps: [...new Set(mine.map((x) => ({ refine: 'refine', ascend: '★', elevate: 'elevate', reforge: 'reforge' }[x.kind] || x.kind)))].join(', ') } : false;
            who = H[sw.hero].name; slot = sw.slot;
          }
        } catch (_) { /* carry on with the gear only */ }
      }
      if (!who || gain < Math.log(1 + CFG.bmMinGain)) continue;
      BM_CACHE.set(ck, { gain: Math.exp(gain) - 1, hero: who, slot, forge });
      list.push({ o, gain: Math.exp(gain) - 1, hero: who, slot, forge });
    }
    const gold = save.gold || 0, souls = save.cash || 0; // save.cash = Souls
    list.forEach((x) => {
      const need = x.o.price + (x.forge && x.o.currency === 'gold' ? x.forge.gold : 0);
      x.canPay = x.o.currency === 'souls' ? x.o.price <= souls : need <= gold;
      x.goldShort = x.forge && x.forge.gold > (x.o.currency === 'gold' ? gold - x.o.price : gold);
    });
    list.sort((a, b) => b.gain - a.gain);
    return { at: Date.now(), list, seen: offers.length };
  }
  async function bmScan(manual) {
    if (!GAME) { if (manual) setStatus('Loading the game data…'); return; }
    try { await fragBuy(); } catch (e) { log('fragment buy', e); }
    try {
      priceRecord();
      BM = await bmEvaluate();
      renderBm();
      if (manual) setStatus(BM && BM.none ? BM.none : `Market: ${BM.seen} listings checked, ${BM.list.length} upgrade(s).`);
      const sig = BM && BM.list.map((x) => x.o.id).join(',');
      if (manual && sig) bmPopup(); // only when you ask
      if (!manual && BM && BM.list.length) await bmAutoBuy();
    } catch (e) { console.error(e); if (manual) setStatus('Market error: ' + e.message); }
  }
  const bmRows = (list) => list.slice(0, 8).map((x) => `<li><b>${itemName(x.o.item)}</b> → ${esc(x.hero)} (${SLOT_NAME[x.slot] || x.slot})
    · <span class="up">+${(x.gain * 100).toFixed(1)}%</span>${x.forge ? ` <span class="muted">(after the forge: ${esc(x.forge.steps)}${x.forge.gold ? `, ~${x.forge.gold.toLocaleString('en-US')} gold` : ''})</span>` : ''} · ${esc(bmPrice(x.o))}${x.canPay === false ? ` <span class="down">(not enough ${x.o.currency === 'souls' ? 'Souls' : 'gold'})</span>` : x.goldShort ? ' <span class="down">(not enough gold for the forge)</span>' : ''} <span class="muted">· ${esc(x.o.seller || '')}</span></li>`).join('');
  function renderBm() {
    const out = box.querySelector('.bmres');
    if (!out) return;
    if (!BM) { out.innerHTML = ''; return; }
    const t = new Date(BM.at).toLocaleTimeString('en-US', { hour: '2-digit', minute: '2-digit' });
    if (BM.none || !BM.list.length) {
      out.innerHTML = `<p class="lead">${BM.none ? esc(BM.none) : `${t} · ${BM.seen} listings checked: nothing improves the team right now.`}</p>`;
      return;
    }
    const pg = pager('bm', BM.list.length, Math.max(3, PER - 1), renderBm);
    out.innerHTML = `<div class="card"><div class="ch"><b>Upgrades at Mara</b><span>${t} · ${BM.seen} checked</span></div><div class="rows">`
      + BM.list.slice(pg.from, pg.to).map((x) => {
        const short = x.canPay === false ? `<span class="down">not enough ${x.o.currency === 'souls' ? 'Souls' : 'gold'}</span>` : x.goldShort ? '<span class="down">not enough gold to forge it</span>' : '';
        const forge = x.forge ? `after the forge: ${x.forge.steps}${x.forge.gold ? `, ~${x.forge.gold.toLocaleString('en-US')} gold` : ''}` : '';
        return `<div class="r"><div class="m"><div title="${esc(String(itemName(x.o.item)).replace(/<[^>]+>/g, ''))}">${itemName(x.o.item)}</div>`
          + `<div class="s" title="${esc(forge)}">${esc(x.hero)} · ${esc(SLOT_NAME[x.slot] || x.slot)} · ${esc(bmPrice(x.o))}${priceTag(x.o)}${short ? ' · ' + short : ''}${forge ? ' · ' + esc(forge) : ''}</div></div>`
          + `<b class="up">+${(x.gain * 100).toFixed(1)}%</b></div>`;
      }).join('') + `</div>${pg.html}</div><p class="lead">Buy at Mara; once bought, the optimizer equips it.</p>`;
    pg.bind(out);
    fitPanel();
  }  // Opens Mara's window (the game only downloads the listings while it's open), waits for the list and closes it.
  // Doesn't touch anything if you have another NPC window open.
  /** Enters the Camp and opens Mara (stays open); returns true once the listings arrived. */
  async function bmOpen() {
    const S = store();
    if (!S) return false;
    if (!(await ensureCamp())) return false;
    await sleep(400);
    const open = document.querySelector('.npc-close');
    if (open) { if (bmOffers() && bmOffers().length) return true; open.click(); await sleep(400); }
    const btn = findBtn(RX_MARA, ariaOf);
    if (!btn && !inTown()) return false;
    const before = (() => { const st = BM_STORE && BM_STORE.getState(); return st && st.data && st.data['bm.offers']; })();
    if (btn) btn.click(); else await talkTo('mercado_negro');
    for (let t = 0; t < 50; t++) {
      await sleep(200);
      if (!BM_STORE) bmOffers();
      const d = BM_STORE && BM_STORE.getState().data['bm.offers'];
      if (Array.isArray(d) && d !== before) { await sleep(300); return true; }
    }
    return !!document.querySelector('.npc-close');
  }
  /** Closes Mara and, if we were the ones who went in, goes back to the hunt (on the same stage). */
  async function bmClose(force) {
    const x = document.querySelector('.npc-close');
    if (x) { x.click(); await sleep(300); }
    if (CAMP_BY_US || force) { await leaveCamp(); CAMP_BY_US = false; }
  }
  async function bmPeek() {
    const S = store();
    if (!S || document.querySelector('.npc-close')) return false;
    if (!useCamp() && !inTown()) return false; // no VIP: a scan alone isn't worth a walk to town; it runs when the party is there
    if (!(await ensureCamp())) return false;
    const btn = findBtn(RX_MARA, ariaOf);
    if (!btn && !inTown()) return false;
    const before = (() => { const st = BM_STORE && BM_STORE.getState(); return st && st.data && st.data['bm.offers']; })();
    if (btn) btn.click(); else await talkTo('mercado_negro');
    let ok = false;
    for (let t = 0; t < 40; t++) {
      await sleep(200);
      if (!BM_STORE) bmOffers();
      const d = BM_STORE && BM_STORE.getState().data['bm.offers'];
      if (Array.isArray(d) && d !== before) { ok = true; break; }
    }
    await sleep(300);
    const x = document.querySelector('.npc-close');
    if (x) x.click();
    if (ok) bmScan(false);
    return ok;
  }
  /**
   * Class fragments on the market: evolution (Lv 35 + the hero's own subclass fragment) is a big power jump and the
   * drop is a 1-in-16 random subclass, so a missing fragment is bought the moment a listing shows up, for the heroes you
   * play: the party, the strongest lineup (dungeons, the Depths) and anyone who played in the last CFG.recentPartyH h.
   * One per subclass, only while the hero has none. Gold: at most CFG.fragBuyShare of the spare gold. Souls (your rule,
   * Dec 15): at most the panel's fragment slider (fragSoulsMax) for the listing, and always within the day's Souls budget (the slider). The cheaper of the two (Souls valued at CFG.soulGold gold).
   * The next Advisor pass runs the Trial.
   */
  let FRAG_BUYING = false;
  const fragName = (id) => { const sub = String(id).replace(/^fragmento_/, ''), n = SUB_NAMES && SUB_NAMES.get(sub); return (n ? tr(n) : sub) + ' fragment'; };
  const fragOffers = () => (bmOffers() || []).filter((o) => o.material && /^fragmento_/.test(o.material.id) && o.material.id !== 'fragmento_de_brasa');
  function fragBuyers(s) {
    const all = [...s.heroes, ...(s.roster || [])], uids = new Set(s.heroes.map((h) => h.uid));
    try { const sp = strongestReady(); if (sp.f) for (const h of sp.f.vs.heroes) uids.add(h.uid); } catch (_) { /* the party alone */ }
    try { for (const u of recentParty()) uids.add(u); } catch (_) { /* the party alone */ }
    const seen = new Set();
    // your survivor rule (Dec 15): with a healer owned the tank is out of the party for good, so a tank who only played
    // lately (recentParty) isn't bought for; one in the party or the strongest lineup still is
    const roles = loadRoles(), tankOut = survivorRole(s, roles) === 'heal';
    let strong = new Set(); try { const sp = strongestReady(); if (sp.f) strong = new Set(sp.f.vs.heroes.map((h) => h.uid)); } catch (_) { /* the party alone */ }
    return all.filter((h) => uids.has(h.uid) && !(tankOut && roleOf(h, roles) === 'tank' && !s.heroes.includes(h) && !strong.has(h.uid)) && !h.evolved && h.baseLevel >= 35 && h.subclassId && !(((s.materials || {})['fragmento_' + h.subclassId] || 0) > 0))
      .sort((a, b) => (uids.has(b.uid) && s.heroes.includes(b)) - (uids.has(a.uid) && s.heroes.includes(a)) || isDps(b) - isDps(a)) // party first, then DPS
      .filter((h) => !seen.has(h.subclassId) && seen.add(h.subclassId));
  }
  // Since the 12/15 game update a market buy (bmBuy) only works in town or at the Camp: the buyers go there first (the
  // Camp with VIP, else town; never out of a dungeon; waitBossClear inside ensureCamp) and leave again afterwards
  async function bmPlace(pl) {
    if (pl.ok) return true;
    if (store().getState().atCamp || inTown()) return (pl.ok = true);
    if ((liveSave() || {}).dungeon) return false;
    let ok = false; try { ok = await toTownOrCamp(); } catch (_) { /* not reachable now */ }
    if (ok && CAMP_BY_US) pl.opened = true;
    return (pl.ok = ok);
  }
  async function bmPlaceDone(pl) { if (pl.opened && CAMP_BY_US) { try { await leaveCamp(); } catch (_) { /* townWatch brings it back */ } CAMP_BY_US = false; } }
  async function fragBuy() {
    if (FRAG_BUYING || !setOn('market') || autoPaused()) return;
    const s = liveSave();
    if (!s) return;
    const want = fragBuyers(s);
    if (!want.length || !fragOffers().length) return;
    FRAG_BUYING = true;
    const pl = {};
    try {
      const seen = advCfg('fragSeen', {});
      for (const h of want) {
        const id = 'fragmento_' + h.subclassId, fname = (GAME.F[id] && tr(GAME.F[id].name)) || id;
        if (((liveSave().materials || {})[id] || 0) > 0) continue; // bought for another hero of this subclass already
        const spare = Math.max(0, (liveSave().gold || 0) - CFG.forgeReserve);
        // Souls: within what's left of the day's budget (the panel's slider, shared with the upgrade buys) and the Souls you have
        const day = new Date().toDateString(), sd = lsGet('sfo.bmSouls', {});
        const cash = Math.min(soulsFree(), Math.max(0, soulsBudget() - (sd.day === day ? sd.n || 0 : 0))); // save.cash = Souls, less what the game holds
        const soulsOk = true;
        const offers = fragOffers().filter((x) => x.material.id === id && x.marketId && !x.mine);
        const ok = offers.filter((x) => (x.currency === 'gold' && x.price <= spare * CFG.fragBuyShare)
          || (x.currency === 'souls' && soulsOk && x.price <= fragSoulsMax() && x.price <= cash))
          .sort((a, b) => bmVal(a.price, a.currency) - bmVal(b.price, b.currency));
        const o = ok[0];
        if (!o) {
          const dear = offers.filter((x) => !seen[x.marketId]);
          if (dear.length) { for (const x of dear) seen[x.marketId] = Date.now(); advSet('fragSeen', Object.fromEntries(Object.entries(seen).slice(-50)));
            forgeLogAdd(`Market: ${h.name}'s fragment (${fname}) is listed for ${dear.map((x) => `${x.price.toLocaleString('en-US')} ${x.currency === 'souls' ? 'Souls' : 'gold'}`).join(', ')}: ${soulsFree() < (liveSave().cash || 0) && dear.some((x) => x.currency === 'souls' && x.price <= fragSoulsMax()) ? `the game holds your card Souls until ${new Date(Math.min(...(liveSave().cashHold || []).map((x) => x.until).filter((u) => u > Date.now()))).toLocaleString('en-US', { weekday: 'short', hour: '2-digit', minute: '2-digit' })} (${soulsFree().toLocaleString('en-US')} free now)` : 'over the limit'} (${fragSoulsMax() ? `${fragSoulsMax()} Souls within the day's Souls budget, or ` : ''}half your spare gold); waiting`); }
          continue;
        }
        const souls = o.currency === 'souls';
        if (!(await bmPlace(pl))) break; // in a dungeon (or the Camp/town out of reach): the next scan tries again
        const r = await store().getState().send({ type: 'bmBuy', offer: { price: o.price, currency: o.currency, marketId: o.marketId } });
        await sleep(800);
        if (souls && !(r && r.error)) { const c = lsGet('sfo.bmSouls', {}); lsSet('sfo.bmSouls', { day, n: (c.day === day ? c.n || 0 : 0) + o.price }); } // counts toward "Spent today"
        const cost = `${o.price.toLocaleString('en-US')} ${souls ? 'Souls' : 'gold'}`;
        const msg = r && r.error ? `Market: couldn't buy ${h.name}'s fragment (${gameMsg(r.error)})`
          : `Market: bought ${h.name}'s class fragment (${fname}) for ${cost}: evolution Trial on the next pass`;
        forgeLogAdd(msg); doing(msg); if (!(r && r.error)) notify(msg);
      }
    } finally { await bmPlaceDone(pl); FRAG_BUYING = false; }
  }
  /** Minimum power gain for a market buy, one field each for gold and Souls listings (top of the panel, 1–100%, ±5% buttons). */
  function bmMinGain(souls) { const d = +lsGet('sfo.bmMinGain', CFG.bmBuyMinGain * 100) || 10; return Math.max(1, Math.min(100, +lsGet(souls ? 'sfo.bmMinGainSouls' : 'sfo.bmMinGainGold', d) || d)) / 100; }
  function upSoulsMax() { return Math.max(10, Math.min(3000, +lsGet('sfo.upSouls', CFG.bmSoulsEach) || CFG.bmSoulsEach)); } // hoisted: the panel reads it early
  function fragSoulsMax() { return Math.max(0, Math.min(1000, +lsGet('sfo.fragSouls', CFG.fragSoulsMax) || 0)); } // hoisted: the panel reads it early
  // Souls the game lets you spend now: card-bought Souls are held for the account's first 7 days (save.cashHold, each lot
  // with its own release time; a Pix purchase frees them all), exactly as the game's own check counts them
  function soulsFree(s = liveSave()) { const now = Date.now(); return Math.max(0, ((s && s.cash) || 0) - ((s && s.cashHold) || []).reduce((a, h) => a + (h.until > now ? h.souls || 0 : 0), 0)); }
  function soulsBudget() { return Math.max(0, Math.min(3000, +lsGet('sfo.soulsDay', CFG.bmSoulsDay) || 0)); } // hoisted: the panel reads it early
  /** Buys listings with at least the slider's gain (bmMinGain): gold ones for at most CFG.bmBuyShare of your gold, Souls ones only when priced at
   *  within the Souls a day the slider allows (soulsBudget). */
  let BM_BUYING = false;
  async function bmAutoBuy() {
    if (BM_BUYING || !setOn('market') || autoPaused()) return;
    BM_BUYING = true;
    const pl = {};
    try {
      // one budget per round (bmBuyShare of the gold now); weapons first when it can't cover everything
      let budget = (liveSave().gold || 0) * CFG.bmBuyShare;
      const sv0 = liveSave(), dpsOf = (x) => isDps(sv0.heroes.find((h) => h.name === x.hero)), isW = (x) => x.slot === 'weapon';
      // weapons strictly first, then the biggest gain (a tie going to the DPS)
      const ranked = [...benefitOrder(BM.list.filter(isW), (x) => x.gain, dpsOf), ...benefitOrder(BM.list.filter((x) => !isW(x)), (x) => x.gain, dpsOf)];
      const slotsTaken = new Set();
      const day = new Date().toDateString(), sd = lsGet('sfo.bmSouls', {}), soulsDay = sd.day === day ? sd.n || 0 : 0;
      let soulsLeft = Math.min(soulsFree(), Math.max(0, soulsBudget() - soulsDay)); // save.cash = Souls, less what the game holds
      for (const x of ranked) {
        const o = x.o, souls = o.currency === 'souls';
        if (!o.marketId || o.mine || (o.currency !== 'gold' && !souls)) continue;
        if (souls && (o.price > soulsLeft || o.price > upSoulsMax())) continue; // Souls: within what's left of the day's budget, the Souls the game lets you spend, and the per-upgrade cap
        const need = (souls ? 0 : o.price) + (x.forge ? x.forge.gold || 0 : 0); // gold this buy takes (price and its forge)
        if (need > budget || x.gain < bmMinGain(souls) || slotsTaken.has(x.hero + '|' + x.slot)) continue; // cheap, a real gain, one per slot
        if (!(await bmPlace(pl))) break; // in a dungeon (or the Camp/town out of reach): the next scan tries again
        budget -= need; slotsTaken.add(x.hero + '|' + x.slot);
        const r = await store().getState().send({ type: 'bmBuy', offer: { price: o.price, currency: o.currency, marketId: o.marketId } });
        await sleep(800);
        // the game holds card-bought Souls during the account's first 7 days: no Souls buys for a day, then try again
        if (souls && !(r && r.error)) { soulsLeft -= o.price; const c = lsGet('sfo.bmSouls', {}); lsSet('sfo.bmSouls', { day, n: (c.day === day ? c.n || 0 : 0) + o.price }); }
        const msg = r && r.error ? `Market: couldn't buy ${itemName(o.item).replace(/<[^>]+>/g, '')} (${gameMsg(r.error)})`
          : `Market: bought ${itemName(o.item).replace(/<[^>]+>/g, '')} for ${o.price.toLocaleString('en-US')} ${souls ? 'Souls' : 'gold'} → ${x.hero} (+${(x.gain * 100).toFixed(1)}%)`;
        forgeLogAdd(msg); setStatus(msg);
        if (!(r && r.error)) { PLAN = null; LAST_SIG = ''; } // the gear optimizer equips it on its next pass
      }
    } finally { await bmPlaceDone(pl); BM_BUYING = false; }
  }
  function bmPopup() {
    if (!BM || !BM.list.length) return;
    let p = document.getElementById('sfo-bm');
    if (!p) {
      p = document.createElement('div');
      p.id = 'sfo-bm';
      p.style.cssText = 'position:fixed;right:16px;top:90px;z-index:2147483647;max-width:440px;background:#1f1a2b;color:#efe6ff;border:1px solid #b48cff;border-radius:10px;padding:10px 14px;font:13px system-ui,sans-serif;box-shadow:0 6px 18px rgba(0,0,0,.55)';
      document.body.appendChild(p);
    }
    p.innerHTML = `<div style="display:flex;justify-content:space-between;gap:12px;align-items:center"><b>🛒 Black Market: ${BM.list.length} upgrade(s)</b><button data-x style="background:none;border:0;color:#efe6ff;font-size:16px;cursor:pointer">✕</button></div>
      <ul style="margin:6px 0 4px 16px;padding:0">${bmRows(BM.list)}</ul>
      <div style="opacity:.75;font-size:12px">Upgrades are bought automatically when cheap (gold: ${Math.round(bmMinGain(false) * 100)}%+ more power, up to 10% of your gold; Souls: ${Math.round(bmMinGain(true) * 100)}%+ more power, up to ${soulsBudget().toLocaleString('en-US')} a day). Set on top of the panel.</div>`;
    p.style.display = 'block';
    p.querySelector('[data-x]').onclick = () => { p.style.display = 'none'; lsSet('sfOtim.bmSeen', BM.list.map((x) => x.o.id).join(',')); };
  }
  (async () => {
    for (let i = 0; i < 120 && !liveSave(); i++) await sleep(1000);
    await sleep(20000);
    // The game only downloads the listings while Mara's window is open (every 15 s). So: check every time the
    // list changes (you opened the Market) and, from time to time, the last list the game kept.
    let lastOffers = null, subbed = false, deb = 0;
    const tick = async () => {
      if (!setOn('market')) return;
      if (BUSY || ADV_RUNNING) { whenFree('market', tick); return; }
      try { if (!GAME) await loadGame(() => {}); } catch (_) { return; }
      bmOffers();
      if (BM_STORE && !subbed) {
        subbed = true;
        BM_STORE.subscribe((st) => {
          const d = st.data && st.data['bm.offers'];
          if (!d || d === lastOffers) return;
          lastOffers = d; clearTimeout(deb);
          deb = setTimeout(() => { if (setOn('market') && !BUSY) bmScan(false); }, 1500);
        });
      }
      if (bmOffers()) bmScan(false);
    };
    tick();
    setInterval(tick, CFG.bmEverySec * 1000);
    setInterval(() => { if (!subbed) tick(); }, 15000); // until the Market list is found
  })();

  // ------------------------------------------------------------ Sell on the Black Market
  // Price: the game gives each item a reference value (gold and Souls) that already counts rarity, refine and ★;
  // Mara accepts from 1× the shop price up to 50× the reference in gold (Souls: 0.2× to 5×). Estimate =
  // item reference × median of (price ÷ reference) of similar listings, 5% lower to sell.
  // No similar ones: the reference itself. Mara's fee: 10%. A listing lasts 48 h. Limit: 5 (VIP 10).
  let SELL = null;
  function sellCandidates(save, roles) {
    const { B } = GAME;
    const items = save.bag.filter((it) => B[it.defId] && SLOTS.includes(B[it.defId].slot));
    const keep = new Set();
    for (const f of ['caca', 'chefe']) {
      try { optimize(save, roles, f).final.forEach((e) => Object.values(e).forEach((x) => x && keep.add(x.uid))); } catch (_) { /* carry on */ }
    }
    try { const fp = planForge(save, roles, lsGet(LS.focus, 'caca')); fp.swaps.forEach((x) => x.uid && keep.add(x.uid)); fp.acts.forEach((a) => { keep.add(a.uid); if (a.copy) keep.add(a.copy); }); } catch (_) { /* carry on */ }
    if (save.smithReforge) keep.add(save.smithReforge.uid);
    const need = new Map();
    const bases = [...save.heroes.flatMap((h) => SLOTS.map((sl) => h.equipment[sl]).filter(Boolean)), ...items.filter((it) => keep.has(it.uid))];
    for (const e of bases) { const k = e.defId + '|' + e.rarity; need.set(k, (need.get(k) || 0) + Math.max(0, starCapOf(e) - (e.stars || 0))); }
    const out = [];
    const teamCls = new Set([...save.heroes, ...(save.roster || [])].map((h) => h.classId)); // team + reserve
    for (const it of [...items].sort((a, b) => b.rarity - a.rarity || (b.refine || 0) - (a.refine || 0))) {
      // bound (a first win's drop since 12/15): the market refuses it
      if (it.rarity < 1 || keep.has(it.uid) || it.costume || it.ascendOffer || it.locked || it.bound) continue;
      const d = B[it.defId];
      if (!d.classId || teamCls.has(d.classId)) continue; // only sells what none of our characters can equip (classless items everyone can use)
      const k = it.defId + '|' + it.rarity;
      if (!it.refine && !it.stars && (need.get(k) || 0) > 0) { need.set(k, need.get(k) - 1); continue; } // copy kept for ★
      out.push(it);
    }
    return out;
  }
  const median = (a) => { const b = [...a].sort((x, y) => x - y); const m = b.length >> 1; return b.length ? (b.length % 2 ? b[m] : (b[m - 1] + b[m]) / 2) : NaN; };
  // items listed once and taken back unsold: not listed again (else junk nobody buys would cycle through Mara forever)
  const bmUnsold = () => new Set(lsGet('sfo.bmUnsold', []));
  // inside: Mara is already open and the caller lists right after, so the party stays at the Camp (listing works only there)
  async function sellPlan(status, extra = [], inside = false) {
    await loadGame(status);
    if (!inside) {
      status('Going to the Camp and opening Mara to see the listings…');
      let opened = false;
      try { opened = await bmOpen(); } catch (_) { /* carry on */ }
      try { await bmClose(true); } catch (_) { /* carry on */ }
      if (!opened && !(bmOffers() || []).length) throw new Error("couldn't open Mara at the Camp");
    }
    priceRecord();
    const offers = (bmOffers() || []).filter((o) => o.item && GAME.B[o.item.defId]);
    const save = liveSave(), roles = loadRoles();
    const swapKeep = swapHold(); // pieces held for your other accounts never go to Mara
    const cands = sellCandidates(save, roles).filter((it) => !swapKeep.has(it.uid));
    // the cleanup's junk too (Rare+), unless it already sat at Mara unsold once
    const unsold = bmUnsold(), xIds = new Set(extra);
    for (const it of save.bag) if (xIds.has(it.uid) && it.rarity >= 1 && !it.costume && !it.locked && !it.bound && !swapKeep.has(it.uid) && !unsold.has(it.uid) && !cands.some((c) => c.uid === it.uid)) cands.push(it);
    const lim = save.vip ? 10 : 5;
    const free = Math.max(0, lim - (((save.blackMarket || {}).listings || []).length));
    if (!cands.length) return { rows: [], free, lim };
    status('Calculating prices…');
    const sim = await loadSim();
    const vals = await sim.call(`self.__sfoVal(${JSON.stringify([...cands, ...offers.map((o) => o.item)])})`);
    if (!vals) throw new Error("The game changed: couldn't find the items' reference value. Update the script.");
    const cv = vals.slice(0, cands.length), ov = vals.slice(cands.length);
    const B = GAME.B;
    const rows = cands.map((it, i) => {
      const d = B[it.defId], v = cv[i], est = {};
      for (const cur of ['gold', 'souls']) {
        const ref = cur === 'gold' ? v.gold : v.souls;
        if (!(ref > 0)) continue;
        const lo = cur === 'gold' ? Math.max(1, v.vendor) : Math.max(1, Math.floor(v.souls * 0.2));
        const hi = cur === 'gold' ? Math.max(v.vendor, v.gold * 50) : Math.max(1, Math.ceil(v.souls * 5));
        const near = (lv, slot) => offers.map((o, j) => ({ o, r: ov[j] })).filter(({ o, r }) => o.currency === cur && r && (cur === 'gold' ? r.gold : r.souls) > 0
          && o.item.rarity === it.rarity && Math.abs((B[o.item.defId].reqLevel || 0) - (d.reqLevel || 0)) <= lv && (!slot || B[o.item.defId].slot === d.slot));
        let comps = near(5, true);
        if (comps.length < 2) comps = near(10, false);
        // listings barely track refine/★: median of similar ones × square root of the value difference, 5% lower
        const cp = comps.map(({ o }) => o.price);
        // none listed right now: the same item's earlier prices at Mara (price memory), else the game's reference value
        const mem = comps.length ? null : priceHistory(it, cur);
        const rare = !comps.length && !mem && CFG.bmRareStart[it.rarity] ? CFG.bmRareStart[it.rarity] : 0; // nothing to go by: start high
        const raw = comps.length ? median(cp) * Math.sqrt(ref / median(comps.map(({ r }) => (cur === 'gold' ? r.gold : r.souls)))) * 0.95 : mem ? mem.median * 0.95 : ref * (rare || 1);
        const top = rare ? Math.max(hi, Math.round(ref * rare)) : hi; // the high start may pass the usual 5x cap
        const price = Math.max(lo, Math.min(top, Math.round(raw)));
        est[cur] = { price, comps: comps.length, mem: mem && mem.n, lo, hi: top, pmin: Math.min(...cp), pmax: Math.max(...cp), rare, floor: rare ? Math.max(lo, Math.min(hi, Math.round(ref))) : 0 };
      }
      const cur = est.souls ? 'souls' : 'gold'; // always Souls when the item accepts Souls
      return { uid: it.uid, it, est, cur, price: (est[cur] || {}).price, on: false, val: v.gold, junk: xIds.has(it.uid) };
    }).filter((r) => r.est[r.cur])
      // junk only when Mara clearly beats the shop: Souls, or gold worth CFG.bmJunkMinX x the shop price after her 10%
      .filter((r) => !r.junk || r.cur === 'souls' || r.price * 0.9 >= CFG.bmJunkMinX * r.est.gold.lo).sort((a, b) => (b.cur === 'souls') - (a.cur === 'souls') || (b.cur === 'souls' ? b.price - a.price : b.val - a.val));
    rows.slice(0, free).forEach((r) => { r.on = true; }); // pre-ticks the ones that fit in the free slots (the most valuable)
    return { rows, free, lim };
  }
  async function doSellPlan() {
    if (BUSY) return;
    BUSY = true;
    try {
      SELL = await sellPlan(setStatus); renderSell();
      setStatus(SELL.rows.length ? `${SELL.rows.length} item(s) to sell. Review it, then click List.` : 'Nothing to sell: every Rare+ item has a use.');
    } catch (e) { console.error(e); setStatus('Sell stopped: ' + e.message); } finally { BUSY = false; }
  }
  function renderSell() {
    const out = box.querySelector('.slres');
    if (!out) return;
    if (!SELL) { out.innerHTML = ''; return; }
    if (!SELL.rows.length) { out.innerHTML = '<p class="lead">Nothing to sell right now.</p>'; return; }
    const fmtC = (c) => (c === 'souls' ? 'Souls' : 'gold');
    const nOn = SELL.rows.filter((r) => r.on).length;
    const pg = pager('sell', SELL.rows.length, Math.max(3, PER - 2), renderSell);
    let html = `<div class="card"><div class="ch"><b>${nOn} of ${SELL.rows.length} ticked</b><span>${SELL.free} of ${SELL.lim} slots free at Mara</span></div><div class="rows">`;
    SELL.rows.slice(pg.from, pg.to).forEach((r, j) => {
      const i = pg.from + j, e = r.est[r.cur];
      const ref = e.rare ? `no equal listed: ${+e.rare.toFixed(1)}× the game's reference value (${RARITY(r.it.rarity)}), 10% lower each day unsold` : !e.comps && e.mem ? `usually ${Math.round(r.price / 0.95).toLocaleString('en-US')} (${e.mem} earlier listings)` : e.comps ? `${e.comps} similar at ${e.pmin.toLocaleString('en-US')}–${e.pmax.toLocaleString('en-US')}` : "no similar listings: the game's reference value";
      html += `<div class="r"><input type="checkbox" class="tg" data-slon="${i}"${r.on ? ' checked' : ''} aria-label="Sell this item">`
        + `<div class="m"><div>${itemName(r.it)}</div><div class="s" title="${esc(ref)} · accepts ${e.lo.toLocaleString('en-US')}–${e.hi.toLocaleString('en-US')}">${esc(ref)}</div></div>`
        + `<input type="number" min="${e.lo}" max="${e.hi}" step="1" value="${r.price}" data-slp="${i}" style="width:84px" aria-label="Price">`
        + `<select data-slc="${i}" aria-label="Currency">${['gold', 'souls'].filter((c) => r.est[c]).map((c) => `<option value="${c}"${c === r.cur ? ' selected' : ''}>${fmtC(c)}</option>`).join('')}</select></div>`;
    });
    html += `</div>${pg.html}</div><div class="acts"><button class="b pri" data-slok>${ic('coins')}List ${Math.min(nOn, SELL.free)} item${Math.min(nOn, SELL.free) === 1 ? '' : 's'}</button>`
      + `<span class="hint">${nOn > SELL.free ? `Only ${SELL.free} fit right now · ` : ''}Mara keeps 10% · 48 h</span></div>`;
    out.innerHTML = html;
    pg.bind(out);
    out.querySelectorAll('[data-slon]').forEach((x) => { x.onchange = () => { SELL.rows[+x.dataset.slon].on = x.checked; renderSell(); }; });
    out.querySelectorAll('[data-slp]').forEach((x) => { x.onchange = () => { SELL.rows[+x.dataset.slp].price = Math.round(+x.value || 0); }; });
    out.querySelectorAll('[data-slc]').forEach((x) => { x.onchange = () => { const r = SELL.rows[+x.dataset.slc]; r.cur = x.value; r.price = r.est[r.cur].price; renderSell(); }; });
    out.querySelector('[data-slok]').onclick = doSellConfirm;
    fitPanel();
  }  async function doSellConfirm() {
    if (BUSY || !SELL) return;
    const pick = SELL.rows.filter((r) => r.on);
    if (!pick.length) { setStatus('No item ticked.'); return; }
    if (!SELL.free) { setStatus('No free slot at Mara: wait for a sale or remove a listing.'); return; }
    const go = pick.slice(0, SELL.free);
    BUSY = true;
    const S = store(), done = [], errs = [];
    try {
      setStatus('Going to the Camp and opening Mara…');
      if (!(await bmOpen())) throw new Error("couldn't open Mara at the Camp");
      const nList = () => (((liveSave().blackMarket || {}).listings) || []).length;
      for (const r of go) {
        const e = r.est[r.cur];
        const price = Math.max(e.lo, Math.min(e.hi, Math.round(r.price)));
        if (!liveSave().bag.some((x) => x.uid === r.uid)) { errs.push('item left the bag'); continue; }
        setStatus(`Listing items… (${done.length + 1}/${go.length})`);
        const n0 = nList();
        const res = await S.getState().send({ type: 'bmList', uid: r.uid, price, currency: r.cur });
        await sleep(500);
        if (res && res.error) errs.push(res.error);
        else if (nList() > n0 || !liveSave().bag.some((x) => x.uid === r.uid)) { done.push(r); lsSet('sfo.bmOurs', [...lsGet('sfo.bmOurs', []), r.uid].slice(-50)); }
        else errs.push("the game didn't register the listing");
        await sleep(400);
      }
      SELL.rows = SELL.rows.filter((r) => !done.includes(r)); SELL.free = Math.max(0, SELL.free - done.length);
      renderSell();
      const msg = `Black Market: ${done.length} item(s) listed` + (errs.length ? ' · errors: ' + [...new Set(errs)].join(' · ') : '');
      setStatus(msg); forgeLogAdd(msg);
    } catch (e) { console.error(e); setStatus('Sell stopped: ' + e.message); }
    finally { await sleep(1500); try { await bmClose(true); } catch (_) { /* carry on */ } BUSY = false; }
  }

  // ------------------------------------------------------------ tactics (1 click)
  // The game's priorities: nearest, chief (Alpha or Boss first), lowestHp, protect.
  // There is no "adds only" in the game: "Adds" = nearest first (clears whoever arrives), boss as 2nd.
  // The tank stays on the boss (holds the boss) and a healer protecting someone doesn't change.
  const TAC_SAVED = 'sfOtim.tacSaved';
  const TAC_MODE = { chefe: { primary: 'chief', secondary: 'nearest' }, adds: { primary: 'nearest', secondary: 'chief' } };
  const fullTactics = (h) => {
    // the game's own clean-up first: the skill order only keeps skills the hero has equipped right now
    if (GAME && GAME.normTac) { try { return JSON.parse(JSON.stringify(GAME.normTac(h))); } catch (_) { /* fall back */ } }
    // without it: the order keeps only the hero's equipped active skills (the game refuses any other)
    let act = null;
    try { act = equippedOf(h).filter((x) => !isPassive(x)); } catch (_) { /* game not loaded */ }
    const clean = (o) => { if (!act) return o || []; const k = (o || []).filter((x, i, a) => act.includes(x) && a.indexOf(x) === i); return [...k, ...act.filter((x) => !k.includes(x))]; };
    if (h.tactics) { const t = JSON.parse(JSON.stringify(h.tactics)); return { ...t, skillOrder: clean(t.skillOrder) }; }
    return { primary: 'chief', secondary: 'nearest', stance: 'default', skillOrder: clean([]), healAt: {}, emergency: false, critical: 30 };
  };
  const tacTarget = (h, mode, roles) => {
    const t = fullTactics(h);
    const role = roleOf(h, roles);
    if (role === 'off' || t.primary === 'protect') return null; // leave as is
    if (mode === 'adds' && role === 'tank') return { ...t, primary: 'chief', secondary: 'nearest' };
    return { ...t, ...TAC_MODE[mode] };
  };
  const tacModeNow = (save) => {
    const ps = save.heroes.map((h) => (h.tactics || {}).primary || 'chief');
    if (ps.every((p) => p === 'chief' || p === 'protect')) return 'chefe';
    return ps.some((p) => p === 'nearest') ? 'adds' : '';
  };
  // Tactics have their own lock: they don't wait for the forge/optimization (they don't touch the same things). If you
  // click again during a change, the last click wins and runs right after.
  let TAC_BUSY = false, TAC_NEXT = null;
  // Your choice, kept: adds first unless you toggle Boss on (↺ = your own tactics, left alone)
  const TAC_PICK = 'sfOtim.tacPick';
  const tacPick = () => lsGet(TAC_PICK, 'adds');
  let TAC_FIX_AT = 0;
  async function setTacticsMode(mode, quiet) {
    if (TAC_BUSY) { TAC_NEXT = mode; return; }
    if (!quiet) lsSet(TAC_PICK, mode);
    const S = store(); const save = liveSave();
    if (!S || !save) { notify('Tactics: the game is still loading, try again in a moment.'); return; }
    TAC_BUSY = true;
    try { if (!GAME) await loadGame(() => {}); } catch (_) { /* tactics still work, without the skill-order clean-up */ }
    tac.querySelectorAll('button').forEach((b) => { b.classList.toggle('on', b.dataset.m === mode); b.classList.toggle('wait', b.dataset.m === mode); });
    const errs = [];
    try {
      if (mode !== 'meu' && !lsGet(TAC_SAVED, null)) lsSet(TAC_SAVED, save.heroes.map((h) => ({ uid: h.uid, t: h.tactics || null })));
      const roles = loadRoles();
      for (const h of save.heroes) {
        let t;
        if (mode === 'meu') {
          const sv = (lsGet(TAC_SAVED, []) || []).find((x) => x.uid === h.uid);
          if (!sv) continue;
          t = sv.t && GAME && GAME.normTac ? fullTactics({ ...h, tactics: sv.t }) : sv.t;
        } else {
          t = tacTarget(h, mode, roles);
          if (!t) continue;
          const cur = h.tactics || {};
          if (cur.primary === t.primary && cur.secondary === t.secondary) continue;
        }
        const r = await S.getState().send({ type: 'setTactics', heroUid: h.uid, tactics: t });
        if (r && r.error) errs.push(`${h.name}: ${r.error}`);
        await sleep(150);
      }
      if (mode === 'meu' && !errs.length) localStorage.removeItem(TAC_SAVED);
      // the optimizer's focus (area or single-target skills) follows the chosen tactic
      const fm = mode === 'meu' ? tacModeNow(liveSave()) : mode;
      if (fm) { lsSet(LS.focus, fm === 'chefe' ? 'chefe' : 'caca'); PLAN = null; FORGE = null; LAST_SIG = ''; if (box.style.display !== 'none') render(); }
      const label = { chefe: 'everyone on the boss', adds: 'adds first, then the boss (tank stays on the boss)', meu: 'previous tactics' }[mode];
      if (!quiet || errs.length) notify('Tactics: ' + label + (errs.length ? ' · errors: ' + errs.join(' · ') : ''));
    } catch (e) { console.error(e); notify('Tactics error: ' + e.message); } finally {
      TAC_BUSY = false;
      tac.querySelectorAll('button').forEach((b) => b.classList.remove('wait'));
      paintTac();
      if (TAC_NEXT) { const m = TAC_NEXT; TAC_NEXT = null; if (m !== mode) setTacticsMode(m, quiet); }
    }
  }
  const tac = document.createElement('div');
  tac.id = 'sfo-tac';
  tac.style.display = 'none'; // opens with the Optimizer panel
  tac.innerHTML = `<button data-m="chefe" title="Toggle: everyone attacks the Alpha or Boss first. Off = adds first (the default)">${ic('target')} Boss</button>`
    + `<button data-m="adds" title="DPS hit the nearest enemy (clears the adds), then the boss; the tank holds the boss">${ic('users')} Adds</button>`
    + `<button data-m="meu" title="Back to the tactics you had before using these buttons" aria-label="Restore my tactics">${ic('undo')}</button>`
    + '<button data-lock></button>';
  document.body.appendChild(tac);
  // Boss is a toggle: on = everyone on the boss; clicking it again goes back to adds first
  tac.querySelectorAll('button[data-m]').forEach((b) => { b.onclick = () => setTacticsMode(b.dataset.m === 'chefe' && tacPick() === 'chefe' ? 'adds' : b.dataset.m); });
  // lock: when locked, the bar can't be dragged (no accidental moves); unlocked shows a grab cursor
  const BTN_LOCK = 'sfOtim.btnLock';
  const lockBtn = tac.querySelector('[data-lock]');
  const paintLock = () => {
    const locked = lsGet(BTN_LOCK, false);
    lockBtn.innerHTML = ic(locked ? 'lock' : 'unlock');
    lockBtn.title = locked ? 'Position locked. Click to unlock, then drag the Optimizer button to move the bar.' : 'Drag the Optimizer button to move this bar. Click to lock it in place.';
    lockBtn.setAttribute('aria-label', locked ? 'Unlock position' : 'Lock position');
    lockBtn.classList.toggle('on', locked);
    btn.style.cursor = locked ? 'pointer' : 'grab';
  };
  lockBtn.onclick = () => { lsSet(BTN_LOCK, !lsGet(BTN_LOCK, false)); paintLock(); };
  // automatic play: one click pauses it all; one click resumes right away (also ends the hold after you moved the party)
  const toggleAuto = () => {
    const s = liveSave(), on = advCfg('on', true), held = on && s && travelHeldByUser(s);
    if (on && !held) { advSet('on', false); notify('Automatic play paused.'); }
    else {
      advSet('on', true);
      if (s) { advSet('travelAt', { t: Date.now(), map: s.lastHuntMap || s.mapId, stage: s.stage }); advSet('travelSeen', null); } // ends the hold
      notify('Automatic play resumed: checking now.');
      setTimeout(() => advisorCycle(true), 200);
    }
    setBtn();
  };
  const paintAuto = () => setBtn();
  setInterval(paintAuto, 5000); setTimeout(paintAuto, 1500);
  paintLock();
  const paintTac = () => {
    const save = liveSave();
    const m = save ? tacModeNow(save) : '';
    tac.querySelectorAll('button').forEach((b) => b.classList.toggle('on', b.dataset.m === m));
    // the focus follows the tactic active in the game (even if it was changed from the Tactics screen)
    const fm = m === 'chefe' ? 'chefe' : m === 'adds' ? 'caca' : '';
    if (fm && lsGet(LS.focus, 'caca') !== fm && !BUSY) { lsSet(LS.focus, fm); PLAN = null; FORGE = null; LAST_SIG = ''; if (box.style.display !== 'none') render(); }
    tac.querySelector('[data-m="meu"]').style.display = lsGet(TAC_SAVED, null) ? '' : 'none';
    const want = tacPick();
    if (save && want !== 'meu' && setOn('tune') && m !== want && !autoPaused() && !TAC_BUSY && !BUSY && !save.dungeon && Date.now() - TAC_FIX_AT > 60000) { TAC_FIX_AT = Date.now(); setTacticsMode(want, true); }
    try { placeAround(); } catch (_) { /* not yet */ }
  };
  setInterval(paintTac, 5000);

  const placeAround = () => {
    const r = btn.getBoundingClientRect();
    const below = r.top < window.innerHeight / 2;
    const tw = tac.offsetWidth || 200;
    tac.style.top = r.top + 'px';
    tac.style.left = (r.right + 6 + tw < window.innerWidth ? r.right + 6 : Math.max(4, r.left - tw - 6)) + 'px';
    // the panel lines up with the left end of the whole bar (Optimizer + its buttons), not just the button
    const barOn = tac.style.display !== 'none', tl = barOn ? parseFloat(tac.style.left) : r.left;
    const left0 = Math.min(r.left, tl);
    const boxW = box.offsetWidth || 452, boxLeft = Math.max(4, Math.min(window.innerWidth - boxW - 4, left0));
    box.style.left = boxLeft + 'px'; box.style.right = 'auto';
    if (below) { box.style.top = (r.bottom + 6) + 'px'; box.style.bottom = 'auto'; }
    else { box.style.bottom = (window.innerHeight - r.top + 6) + 'px'; box.style.top = 'auto'; }
    // the panel never scrolls: it gets exactly the room on that side, and fitPanel pages its lists to fit
    box.style.maxHeight = Math.max(240, below ? window.innerHeight - r.bottom - 12 : r.top - 12) + 'px';
    // notices never cover the panel: beside it when it's open (the side with room), else where the panel would be
    const note = document.getElementById('sfo-note');
    if (note) {
      const nw = note.offsetWidth || 420, open = box.style.display !== 'none';
      let nl = boxLeft;
      if (open) nl = boxLeft + boxW + 8 + nw <= window.innerWidth ? boxLeft + boxW + 8 : Math.max(4, boxLeft - nw - 8);
      note.style.left = Math.max(4, Math.min(window.innerWidth - nw - 4, nl)) + 'px'; note.style.right = 'auto';
      if (below) { note.style.top = (r.bottom + 6) + 'px'; note.style.bottom = 'auto'; }
      else { note.style.bottom = (window.innerHeight - r.top + 6) + 'px'; note.style.top = 'auto'; }
    }
  };  window.addEventListener('resize', () => { try { posStat(); } catch (_) { /* not ready */ } });
  // the game's top-right row (social icons, Pass, Souls): the button's home
  // at the Camp the game hides that row: the button keeps its last spot (same window size) instead of dropping onto the
  // game's bottom bar
  let LAST_A = lsGet('sfo.lastAnchor', null); // kept across reloads (a reload at the Camp)
  const hudAnchor = () => {
    const h = document.querySelector('.hud-top-right'), r = h && h.getBoundingClientRect(), wk = window.innerWidth + 'x' + window.innerHeight;
    if (r && r.width > 50 && r.height > 10) {
      if (!LAST_A || LAST_A.wk !== wk || Math.round(LAST_A.right) !== Math.round(r.right) || Math.round(LAST_A.bottom) !== Math.round(r.bottom)) lsSet('sfo.lastAnchor', (LAST_A = { right: r.right, bottom: r.bottom, wk }));
      return r;
    }
    return LAST_A && LAST_A.wk === wk ? LAST_A : null;
  };
  if (!localStorage.getItem('sfOtim.btnAnchorV1')) { localStorage.setItem('sfOtim.btnAnchorV1', '1'); localStorage.removeItem(BTN_POS); } // old spots sat on the Souls orb
  let ANCHOR_KEY = '';
  setInterval(() => { // the game's bar can move or appear late: follow it (one layout read every 3 s, only when anchored)
    if (drag || lsGet(BTN_POS, null)) return;
    const a = hudAnchor(), k = a ? Math.round(a.right) + ',' + Math.round(a.bottom) : '';
    if (k !== ANCHOR_KEY) { ANCHOR_KEY = k; placeBtn(); posStat(); }
  }, 3000);
  const placeBtn = () => {
    let p = lsGet(BTN_POS, null);
    { const a = hudAnchor(), eye = document.getElementById('sfo-rbtn'), gw = btn.offsetWidth + (eye ? eye.offsetWidth + 7 : 0); // a spot next to home counts as home
      if (p && a && Math.hypot(p.x - (a.right - gw), p.y - (a.bottom + 5)) < 60) { localStorage.removeItem(BTN_POS); p = null; } }
    if (p && typeof p.x === 'number') {
      const [x, y] = clampPos(p.x, p.y);
      btn.style.left = x + 'px'; btn.style.top = y + 'px'; btn.style.bottom = 'auto'; btn.style.right = 'auto';
    placeRender(); // the eye button travels with it
    } else if (hudAnchor()) {
      // default: tucked under the game's top-right row (Pass, Souls), right-aligned with it, in the gap above the
      // Report card: it never covers the game's own buttons and follows them when the window changes size
      const a = hudAnchor(), eye = document.getElementById('sfo-rbtn'), gw = btn.offsetWidth + (eye ? eye.offsetWidth + 7 : 0);
      btn.style.left = Math.round(Math.max(4, a.right - gw)) + 'px'; btn.style.top = Math.round(a.bottom + 5) + 'px'; btn.style.bottom = 'auto'; btn.style.right = 'auto';
    } else {
      // default: bottom-right corner (bottom-left holds the game's chat), with the whole bar on screen
      const barW = btn.offsetWidth + 6 + (tac.offsetWidth || 200);
      const [x, y] = clampPos(window.innerWidth - barW - 12, window.innerHeight - btn.offsetHeight - 12);
      btn.style.left = x + 'px'; btn.style.top = y + 'px'; btn.style.bottom = 'auto'; btn.style.right = 'auto';
    placeRender(); // the eye button travels with it
    }
    placeAround();
    if (typeof placeRender === 'function') placeRender();
  };
  placeBtn();
  window.addEventListener('resize', () => { placeBtn(); if (box.style.display !== 'none' && box.style.display) { render(); } });
  let drag = null, dragged = false;
  let downOnSt = false; // pointer capture retargets the click, so where the press began is noted here
  btn.addEventListener('pointerdown', (e) => {
    downOnSt = !!(e.target.closest && e.target.closest('.sfo-st'));
    if (e.button !== 0 || lsGet(BTN_LOCK, false)) return;
    const r = btn.getBoundingClientRect();
    drag = { dx: e.clientX - r.left, dy: e.clientY - r.top, sx: e.clientX, sy: e.clientY };
    dragged = false;
    btn.setPointerCapture(e.pointerId);
  });
  btn.addEventListener('pointermove', (e) => {
    if (!drag) return;
    if (!dragged && Math.hypot(e.clientX - drag.sx, e.clientY - drag.sy) < 5) return;
    dragged = true;
    btn.style.cursor = 'grabbing';
    const [x, y] = clampPos(e.clientX - drag.dx, e.clientY - drag.dy);
    btn.style.left = x + 'px'; btn.style.top = y + 'px'; btn.style.bottom = 'auto'; btn.style.right = 'auto';
    placeRender(); // the eye button travels with it
    placeAround();
    posStat(); // and so does the status line
  });
  const endDrag = () => {
    if (!drag) return;
    drag = null;
    btn.style.cursor = lsGet(BTN_LOCK, false) ? 'pointer' : 'grab';
    if (dragged) {
      const r = btn.getBoundingClientRect(), a = hudAnchor(), eye = document.getElementById('sfo-rbtn'), gw = btn.offsetWidth + (eye ? eye.offsetWidth + 7 : 0);
      // dropped near its home under the game's top-right row: back to anchored (follows the game bar again)
      if (a && Math.hypot(r.left - (a.right - gw), r.top - (a.bottom + 5)) < 60) { localStorage.removeItem(BTN_POS); placeBtn(); }
      else lsSet(BTN_POS, { x: Math.round(r.left), y: Math.round(r.top) });
      posStat();
    }
  };
  btn.addEventListener('pointerup', endDrag);
  btn.addEventListener('pointercancel', endDrag);
  // Alt+click puts the button back in the corner
  const resetBtnPos = () => { localStorage.removeItem(BTN_POS); placeBtn(); };

  btn.addEventListener('click', (e) => {
    if (dragged) { dragged = false; return; } // it was a drag, not a click
    if (e.altKey) { resetBtnPos(); return; }
    if (downOnSt || (e.target.closest && e.target.closest('.sfo-st'))) {
      downOnSt = false;
      if (GUARD.reason) { const was = resumeGuard(); notify('Resumed after the safety stop (' + was + ').'); setBtn(); } else toggleAuto();
      return;
    }
    if (GUARD.reason) { const was = resumeGuard(); setBtn(); notify('Resumed after the safety stop (' + was + ').'); }
    const open = box.style.display === 'none';
    box.style.display = open ? 'block' : 'none';
    tac.style.display = open ? 'flex' : 'none'; // Boss / Adds / Auto show only with the panel, so they never cover the game
    posStat();
    if (open) { placeAround(); render(); }
  });

  // for testing in the console: __sfoDebug.runOptimize()
  // ================================================================== server updates, away summary
  // Game updates come first: the optimizer never acts on an outdated game.
  //  - "Server is updating… Reload": everything stops at once (no new game commands) and Reload is clicked right
  //    away, then with a growing wait (20 s, 40 s… up to 5 min) while the server is still down.
  //  - A new game version deployed while this page runs the old one: found by checking the game's page every 5 min
  //    (its script file names change with each version); everything stops and the game reloads on the new version.
  {
    const RX_UPD = /server is updating|servidor (est[aá] )?(se )?atualizando|new version of soulforge|nova vers[aã]o/i, RX_RELOAD = /^\s*(reload|recarregar)\s*$/i;
    const KEY = 'sfo.reloadTry';
    // "While you were away…" (the offline-hunt summary) only reports what was earned: Continue after 3 s
    const RX_AWAY = /while you were away|enquanto voc[eê] (estava|esteve) fora|memory of soulforge|mem[oó]ria d[ae] soulforge/i, RX_CONT = /^\s*(continue|continuar)\s*$/i;
    let awaySeen = 0;
    setInterval(() => {
      const btnC = [...document.querySelectorAll('button')].find((b) => RX_CONT.test(b.textContent || '') && b.offsetParent && RX_AWAY.test(((b.closest('[role=dialog]') || b.parentElement && b.parentElement.parentElement || document.body).innerText) || ''));
      if (!btnC) awaySeen = 0; else if (!awaySeen) awaySeen = Date.now(); else if (Date.now() - awaySeen >= 3000) { awaySeen = 0; btnC.click(); }
    }, 1000);
    setInterval(() => {
      const btnR = [...document.querySelectorAll('button')].find((b) => RX_RELOAD.test(b.textContent || '') && b.offsetParent && RX_UPD.test((b.closest('div') && b.closest('div').parentElement || document.body).innerText || ''));
      if (!btnR) { if (liveSave() && sessionStorage.getItem(KEY)) sessionStorage.removeItem(KEY); return; }
      GAME_UPD = 'the game is updating';
      const st = JSON.parse(sessionStorage.getItem(KEY) || 'null') || { n: 0, seen: Date.now() };
      if (!sessionStorage.getItem(KEY)) { sessionStorage.setItem(KEY, JSON.stringify(st)); doing('The game is updating: reloading it first, the optimizer waits'); }
      const wait = st.n ? Math.min(300, 10 * 2 ** st.n) * 1000 : 0;
      if (Date.now() - st.seen >= wait) { st.n++; st.seen = Date.now(); sessionStorage.setItem(KEY, JSON.stringify(st)); btnR.click(); }
    }, 5000);
    // A plain reload isn't enough: the game's service worker keeps serving the old cached files until every tab of the
    // game closes. So it's unregistered and its caches emptied first (the game registers it again on load).
    async function reloadFresh() {
      try { for (const r of await navigator.serviceWorker.getRegistrations()) await r.unregister(); } catch (_) { /* none */ }
      try { for (const k of await caches.keys()) await caches.delete(k); } catch (_) { /* none */ }
      location.reload();
    }
    // a new game version on the server: the page's module script names (assets/index-<hash>.js) differ.
    // Never a reload loop: if a reload for that same version still came back on the old one (a cache or the server
    // still rolling out), the next try waits 15, 30, 60… minutes (at most 4 h), and never mid-work or in a dungeon.
    const RKEY = 'sfo.gameReload';
    const mine = () => [...document.querySelectorAll('script[src*="/assets/"]')].map((s) => new URL(s.src, location.href).pathname).sort().join(' ');
    const loaded = mine();
    if (loaded) setInterval(async () => {
      if (GAME_UPD || BUSY || ADV_RUNNING) return;
      try {
        const html = await (await fetch(location.origin + '/?v=' + Date.now(), { cache: 'no-store' })).text();
        const live = [...html.matchAll(/<script[^>]+src="([^"]*\/assets\/[^"]+)"/g)].map((m) => new URL(m[1], location.href).pathname).sort().join(' ');
        if (!live || live === loaded) { sessionStorage.removeItem(RKEY); return; }
        const s = liveSave();
        if (s && s.dungeon) return;
        const prev = JSON.parse(sessionStorage.getItem(RKEY) || 'null');
        const tries = prev && prev.live === live ? prev.n : 0;
        if (tries && Date.now() - prev.at < Math.min(240, 15 * 2 ** (tries - 1)) * 60000) return;
        sessionStorage.setItem(RKEY, JSON.stringify({ live, n: tries + 1, at: Date.now() }));
        GAME_UPD = 'a new game version is out';
        doing('A new game version is out: reloading the game first, the optimizer waits');
        forgeLogAdd(tries ? `The game still loaded its old version: reloading again (try ${tries + 1})` : 'A new game version is out: reloading into it');
        setTimeout(reloadFresh, 1500);
      } catch (_) { /* offline: the next check */ }
    }, 5 * 60 * 1000);
  }

  // ================================================================== Advisor
  // Always on the lookout for a stronger party. Every minute it compares a cheap signature of the save (party,
  // storage, pets, levels, maps, runes, scrolls, day); a full check only runs when that changed (new hero from a
  // chest, egg hatched, level up, new map…) or every few hours, never closer than 20 min. A full check:
  //   1. daily dungeons: every run fought at the richest difficulty the party reliably wins
  //      only when the game's own engine wins it in ≥ 85% of simulated runs;
  //   2. traits: spends Trait Scrolls (never Souls) on the weakest trait and keeps whichever is better;
  //   3. fusion (heroes and pets): fuses when the expected team gain is worth it (Bond Runes when you have them);
  //   4. travel: if the next boss is beatable, goes there to progress; if not, hunts where XP × hero chests (50/50) is best.
  // Everything it does is logged in "Last actions" and the daily report.
  const ADV_LS = 'sfOtim.adv';
  const advCfg = (k, d) => lsGet(`${ADV_LS}.${k}`, d);
  const advSet = (k, v) => lsSet(`${ADV_LS}.${k}`, v);
  const tr = (s) => { try { return GAME && GAME.tr ? GAME.tr(s) : s; } catch (_) { return s; } };
  /** The game's messages in English: its own dictionary first, then the ones with numbers or dates in them. */
  const GAME_MSG = [
    [/^Disponível na cidade ou no acampamento/i, () => 'only in town or at the Camp'],
    [/^As Profundezas abrem \S+ \((\d+)\/(\d+)\) às (\d+)h/i, (m) => `the Depths open on ${m[2]}/${m[1]} at ${m[3]}:00`],
    [/^Masmorras e Profundezas só pela cidade/i, () => 'dungeons and the Depths start only from town'],
    [/^Já está numa masmorra/i, () => 'already in a dungeon'],
    [/^Monte um grupo de 3 heróis/i, () => 'needs a party of 3 heroes'],
    [/^Bolsa cheia/i, () => 'the bag is full'],
    [/^Ouro insuficiente/i, () => 'not enough gold'],
    [/^Nada para (receber|coletar)/i, () => 'nothing to collect'],
    [/^Você já tem (\d+) missões em andamento/i, (m) => `already ${m[1]} quests in progress`],
  ];
  const gameMsg = (s) => {
    s = String(s || '');
    const t = tr(s);
    if (t && t !== s) return t;
    for (const [rx, f] of GAME_MSG) { const m = s.match(rx); if (m) return f(m); }
    return s;
  };
  const DIFF_EN = { Normal: 'Normal', 'Difícil': 'Hard', Inferno: 'Inferno' };
  const diffName = (d) => (d ? DIFF_EN[d.name] || d.name : '');
  const mapName = (m) => tr((GAME.MAPS[m] || {}).name || m);
  let TRAVEL = null, DGN = null, GROW = null, ADV_RUNNING = false;
  const isTownNow = () => { const st = store() && store().getState(); const m = st && GAME && GAME.MAPS[st.mapId]; return !!(m && m.town); };
  // an action the game allows only in town or the Camp (the list grows with updates: crafting and material trades
  // joined it in Dec 2026): open the Camp (or walk to town) and try once more, instead of failing out on the hunt
  const TOWN_ONLY = /cidade ou no acampamento|town or (?:the |at )?camp/i;
  const sendCmd = async (cmd) => {
    if (GAME_UPD) return { error: GAME_UPD };
    // never leave a dungeon by moving: stage, map, town and Camp all forfeit it (only the player may)
    if (/^(setStage|setMap|goTown|goGuild)$/.test(cmd.type) && (liveSave() || {}).dungeon) return { error: 'in a dungeon' };
    await clickPause();
    let r = await store().getState().send(cmd);
    if (r && r.error && TOWN_ONLY.test(r.error) && !atTownOrCamp() && !(liveSave() || {}).dungeon && !pausedWhy()) {
      let there = false; try { there = await toTownOrCamp(); } catch (_) { /* stays out */ }
      if (there) r = await store().getState().send(cmd);
    }
    if (r && r.error && TOWN_ONLY.test(r.error)) errLog('game refused', cmd.type, String(r.error) + (atTownOrCamp() ? ' (in town or the Camp)' : ' (could not reach the town or the Camp)') + ' | ' + JSON.stringify(cmd).slice(0, 200));
    await sleep(CFG.cmdDelayMs);
    return r || {};
  };
  const waitUntil = async (ok, secs) => { for (let t = 0; t < secs * 5 && !ok(); t++) await sleep(200); return ok(); };

  /** Team strength of a save (log scale, same score the gear optimizer uses; gear re-fitted for fairness). */
  function teamValue(save) {
    const roles = loadRoles(), focus = lsGet(LS.focus, 'caca');
    const r = optimize(save, roles, focus);
    return teamScore(r.after, save.heroes.map((h) => roleOf(h, roles)));
  }
  const gainPct = (d) => (Math.exp(d) - 1) * 100;
  const clone = (x) => JSON.parse(JSON.stringify(x));

  // ------------------------------------------------------------ travel
  const huntMaps = (save) => (save.unlockedMaps || []).filter((m) => GAME.MAPS[m] && !GAME.MAPS[m].town && !GAME.MAPS[m].dungeon);
  /** One check at a time: they all load their party into the same simulators. */
  /**
   * A hero far below the others (the one being leveled, or 10+ levels under the party's middle hero) hunts where *they*
   * gain the most XP/h: kill XP is capped by the hero's own level, so fast kills on an easier map beat slow kills on
   * the newest one. Every unlocked map and stage is simulated (no wipes allowed); rechecked every 3 levels or hour.
   */
  // Real wipes. Simulations can call a spot safe that isn't (a fresh hero dies at once, a bad streak…). The game counts
  // wipes on the stage (stageWipes) and pulls the party back a stage after the second one; the trainer remembers each
  // real wipe and won't send the same party back there for CFG.wipeMemoryH hours, or until its weakest hero is
  // CFG.wipeMemoryLv levels stronger.
  const WIPE_KEY = 'sfo.wipeLog';
  let WIPE_SEEN = null, TRAVEL_AT = 0;
  const partyKey = (s) => s.heroes.map((h) => h.uid).sort().join(',');
  const minLv = (s) => Math.min(...s.heroes.map((h) => h.baseLevel));
  const mapIdx = (m) => Object.keys(GAME && GAME.MAPS || {}).indexOf(m);
  function wipeWatch() {
    const s = liveSave();
    if (s && s.heroes && s.heroes.length) partySeenTick(s);
    if (!s || s.dungeon || !s.heroes || !s.heroes.length || !GAME) { WIPE_SEEN = null; return; }
    const now = { w: s.stageWipes || 0, map: s.lastHuntMap || s.mapId, stage: s.stage || 1, party: partyKey(s), lv: minLv(s) };
    const p = WIPE_SEEN; WIPE_SEEN = now;
    if (!p || p.party !== now.party || Date.now() - TRAVEL_AT < 30000) return; // our own moves reset the counter: not a wipe
    // one more wipe on the stage, or the game's pull-back after the second one (counter back to 0, an earlier spot)
    const back = mapIdx(now.map) < mapIdx(p.map) || (now.map === p.map && now.stage < p.stage);
    if (now.w > p.w || (p.w >= 1 && now.w === 0 && back)) {
      const log = lsGet(WIPE_KEY, []).filter((x) => Date.now() - x.t < 48 * 3600 * 1000).slice(-59);
      log.push({ t: Date.now(), map: p.map, stage: p.stage, party: p.party, lv: p.lv });
      lsSet(WIPE_KEY, log);
    }
  }
  /** Did this party really wipe on this spot lately (and hasn't grown stronger since)? */
  function realWiped(s, map, stage) {
    const k = partyKey(s), lv = minLv(s);
    return lsGet(WIPE_KEY, []).some((x) => x.party === k && x.map === map && x.stage === stage
      && Date.now() - x.t < CFG.wipeMemoryH * 3600 * 1000 && lv < x.lv + CFG.wipeMemoryLv);
  }
  // ------------------------------------------------------------ daily quests
  // The game starts them at midnight and pays as soon as a bar fills (save.board.posters; progress = a save counter
  // minus the poster's base). Kills and stage bosses fill by hunting; dungeons, the Depths, refines, ★ and fusions by
  // the optimizer's own steps; eggs are yours. Map, element and stage-5 Boss quests need the party somewhere: the
  // Advisor detours to the safe spot that finishes them fastest (simulated, no wipes, no recent real wipe), only when
  // that takes at most CFG.questMaxMin minutes, then normal travel takes over again.
  const Q_METRIC = {
    kills: (s) => s.totalKills || 0, chiefs: (s) => sumOf(s.bossKills), boss: (s) => s.fieldBossKills || 0,
    dailies: (s) => s.dailiesWon || 0, depths: (s) => (s.dungeonsWon || 0) - (s.dailiesWon || 0), dungeons: (s) => s.dungeonsWon || 0,
    refines: (s) => s.refinesDone || 0, elementKills: (s, p) => (s.killsByElement || {})[p] || 0, mapKills: (s, p) => (s.killsByMap || {})[p] || 0,
    fusion: (s) => (s.fusionsDone || 0) + (s.petFusionsDone || 0), ascend: (s) => s.ascendsDone || 0, hatch: (s) => s.eggsHatched || 0,
  };
  const Q_TITLE = {
    kills: (n) => `Defeat ${n} monsters`, chiefs: (n) => `Defeat ${n} stage bosses`, boss: (n) => `Defeat ${n} Boss${n > 1 ? 'es' : ''} (stage 5)`,
    dailies: (n) => `Win ${n} daily dungeons`, depths: (n) => `Win ${n} floors of the Depths`, dungeons: (n) => `Win ${n} dungeons`,
    refines: (n) => `Refine ${n} times`, elementKills: (n, p) => `Defeat ${n} ${EL_NAME[p] || p} monsters`, mapKills: (n, p) => `Defeat ${n} monsters in ${mapName(p)}`,
    fusion: (n) => `Do ${n} hero or pet fusion${n > 1 ? 's' : ''}`, ascend: (n) => `Ascend ${n} item${n > 1 ? 's' : ''} (★)`, hatch: (n) => `Hatch ${n} Pet Egg${n > 1 ? 's' : ''}`,
  };
  const Q_HOW = { kills: 'by hunting', chiefs: 'by hunting', boss: 'the Advisor goes to a stage 5', elementKills: 'the Advisor goes where they live',
    mapKills: 'the Advisor goes there', dailies: 'daily dungeons (Advisor)', depths: 'the Depths (Advisor, once a day)', dungeons: 'dungeons (Advisor)',
    refines: 'the forge', fusion: 'fusions (Advisor)', ascend: 'the forge (★)', hatch: 'yours: the optimizer never opens eggs' };
  /** Today's quests with their progress, as the game shows them. */
  function questList(s = liveSave()) {
    const ps = (s && s.board && s.board.posters) || [];
    return ps.map((p) => {
      const f = Q_METRIC[p.kind], have = p.state === 'done' ? p.target : p.state === 'active' && f ? Math.min(p.target, Math.max(0, f(s, p.param) - (p.base || 0))) : 0;
      return { id: p.id, kind: p.kind, param: p.param, target: p.target, have, done: p.state === 'done' || have >= p.target,
        title: (Q_TITLE[p.kind] || (() => 'Quest'))(p.target, p.param), how: Q_HOW[p.kind] || '' };
    });
  }
  // monsters of an element per kill on a map (spawn counts; the stage's boss aside)
  const elShare = (m, el) => { const sp = (GAME.MAPS[m] || {}).spawns || [], tot = sp.reduce((a, x) => a + (x.count || 1), 0) || 1;
    return sp.reduce((a, x) => a + ((GAME.MON[x.monster] || {}).element === el ? (x.count || 1) : 0), 0) / tot; };
  let QUEST_PLAN = null;
  /** The quest detour for now: { move, map, stage, title, min } to go or stay there, or null (nothing to do, or not safely). */
  function questDetour(...a) { return simTurn(() => questDetourNow(...a)); }
  async function questDetourNow(say) {
    const s = liveSave();
    if (!s || s.dungeon || !s.heroes.length) return null;
    const cur = { map: s.lastHuntMap || s.mapId, stage: s.stage || 1 };
    const skip = advCfg('questSkip', {}), day = dayKey();
    const todo = questList(s).filter((q) => !q.done && ['mapKills', 'elementKills', 'boss'].includes(q.kind) && skip[q.id] !== day);
    if (!todo.length) { advSet('quest', null); return null; }
    // already on a detour: stay until it's done, unless it runs past twice its estimate (then give up for today)
    const on = advCfg('quest', null);
    if (on && todo.some((q) => q.id === on.id)) {
      if (Date.now() - on.t > Math.max(20, on.min * 2) * 60000) { skip[on.id] = day; advSet('questSkip', skip); advSet('quest', null); return null; }
      return { move: cur.map !== on.map || cur.stage !== on.stage, map: on.map, stage: on.stage, title: on.title, min: on.min, id: on.id };
    }
    // the spots that count, per quest: beaten stages only (no boss wall), never where this party really wiped lately
    const beaten = (m) => Math.min(5, (s.stageProgress || {})[m] || 0);
    const spots = new Map();
    const add = (m, st) => { if (st >= 1 && !realWiped(s, m, st)) spots.set(m + '|' + st, { map: m, stage: st }); };
    for (const q of todo) {
      if (q.kind === 'mapKills') for (let st = 1; st <= beaten(q.param); st++) add(q.param, st);
      if (q.kind === 'boss') for (const m of huntMaps(s)) if (beaten(m) >= 5) add(m, 5);
      if (q.kind === 'elementKills') for (const m of huntMaps(s)) if (elShare(m, q.param) > 0) add(m, beaten(m));
    }
    add(cur.map, cur.stage);
    const opts = [...spots.values()].slice(-14); // the newest maps last: they hold the stronger, faster spots
    if (!opts.some((o) => o.map === cur.map && o.stage === cur.stage)) opts.push(cur);
    say(`Daily quests: checking ${opts.length} spots…`);
    const sim = await loadSim();
    await sim.setSave(s);
    const pts = Object.fromEntries(s.heroes.map((h) => [h.uid, { ...(h.skillPts || {}) }]));
    const rs = await sim.farmMany(opts.map((o) => ({ ...o, pts, tacs: null })), Array.from({ length: CFG.farmFastSeeds }, (_, i) => 2000 + i * 7919), CFG.farmSeconds);
    const rows = opts.map((o, i) => ({ ...o, r: rs[i], deathsH: rs[i].sec ? rs[i].deaths / rs[i].sec * 3600 : 0 }))
      .filter((x) => !x.r.wipes && x.deathsH <= CFG.pushMaxHuntDeathsH);
    const rate = (q, x) => q.kind === 'mapKills' ? (x.map === q.param ? x.r.killsH : 0)
      : q.kind === 'boss' ? (x.stage === 5 ? x.r.bossH : 0)
      : Math.max(0, x.r.killsH - x.r.bossH) * elShare(x.map, q.param);
    let best = null;
    for (const q of todo) for (const x of rows) {
      const per = rate(q, x); if (!(per > 0)) continue;
      const min = (q.target - q.have) / per * 60;
      if (min > CFG.questMaxMin) continue;
      // fastest to finish; the current spot wins a near-tie (no trip), then XP/h
      const here = x.map === cur.map && x.stage === cur.stage;
      const key = min * (here ? 0.9 : 1);
      if (!best || key < best.key || (key === best.key && x.r.xph > best.x.r.xph)) best = { q, x, min, key };
    }
    QUEST_PLAN = { at: Date.now(), todo: todo.map((q) => q.title), pick: best && { title: best.q.title, map: best.x.map, stage: best.x.stage, min: best.min } };
    if (!best) return null;
    const prev = advCfg('questFrom', null); // a chain of detours goes back to where the first one started
    const from = prev && Date.now() - prev.t < 3 * 3600 * 1000 ? prev : { ...cur, t: Date.now() };
    advSet('questFrom', from);
    const rec = { id: best.q.id, title: best.q.title, map: best.x.map, stage: best.x.stage, min: Math.round(best.min), t: Date.now(), from: { map: from.map, stage: from.stage } };
    advSet('quest', rec);
    return { move: cur.map !== rec.map || cur.stage !== rec.stage, ...rec };
  }
  let LEVEL_SPOT = null;
  async function levelSpot(say) {
    const s = liveSave();
    if (!s || s.dungeon || s.heroes.length < 3) return null;
    if (fragWanted(s).length) { LEVEL_SPOT = null; return null; } // evolution first: the travel step picks a fragment spot
    const mid = s.heroes.map((h) => h.baseLevel).sort((a, b) => a - b)[1], ld = advCfg('leveling', null);
    const h = s.heroes.find((x) => ld && x.uid === ld.uid) || [...s.heroes].sort((a, b) => a.baseLevel - b.baseLevel).find((x) => x.baseLevel <= mid - CFG.levelGap);
    if (!h || h.baseLevel >= mid) { LEVEL_SPOT = null; return null; }
    const key = h.uid + '|' + Math.floor(h.baseLevel / 3) + '|' + s.heroes.map((x) => x.uid).join(',');
    if (!LEVEL_SPOT || LEVEL_SPOT.key !== key || Date.now() - LEVEL_SPOT.at > 3600 * 1000) LEVEL_SPOT = { key, at: Date.now(), ...(await simTurn(() => levelSpotNow(h, say))) };
    if (!LEVEL_SPOT.map) return null;
    const here = { map: s.lastHuntMap || s.mapId, stage: s.stage };
    return { ...LEVEL_SPOT, name: h.name, move: LEVEL_SPOT.map !== here.map || LEVEL_SPOT.stage !== here.stage };
  }
  async function levelSpotNow(h, say) {
    const save = clone(liveSave()), sim = await loadSim();
    await sim.setSave(save);
    const pts = Object.fromEntries(save.heroes.map((x) => [x.uid, { ...(x.skillPts || {}) }]));
    const playable = (m) => Math.max(1, Math.min(5, ((save.stageProgress || {})[m] || 0) + 1));
    const opts = [];
    for (const m of huntMaps(save)) for (let st = 1; st <= playable(m); st++) opts.push({ map: m, stage: st, pts, tacs: null });
    const FAST = Array.from({ length: CFG.farmFastSeeds }, (_, i) => 2000 + i * 7919), FULL = Array.from({ length: CFG.farmSeeds }, (_, i) => 2000 + i * 7919);
    const per = (r) => (r.sec ? ((r.xpBy || {})[h.uid] || 0) / r.sec * 3600 : 0);
    const r1 = await eta(say, `Where does ${h.name} level fastest? (${opts.length} spots)`, 'farm', opts.length * FAST.length, () => sim.farmMany(opts, FAST, CFG.farmSeconds));
    const hurt = (o) => realWiped(save, o.map, o.stage); // the party really wiped there lately
    const ok1 = opts.map((o, i) => ({ o, r: r1[i] })).filter((x) => !x.r.wipes && !hurt(x.o));
    const top = ok1.slice().sort((a, b) => per(b.r) - per(a.r)).slice(0, 3);
    // plus the 2 best spots for hero chests and the 2 best for XP × chests, so the 50/50 rule below has them measured properly
    for (const x of ok1.slice().sort((a, b) => chestRate(b.o.map, b.r, b.o.stage) - chestRate(a.o.map, a.r, a.o.stage)).slice(0, 2)) if (!top.includes(x)) top.push(x);
    for (const x of ok1.slice().sort((a, b) => balScore(per(b.r), chestRate(b.o.map, b.r, b.o.stage)) - balScore(per(a.r), chestRate(a.o.map, a.r, a.o.stage))).slice(0, 2)) if (!top.includes(x)) top.push(x);
    const cur = { map: save.lastHuntMap || save.mapId, stage: save.stage || 1, pts, tacs: null };
    const r2 = await eta(say, `Where does ${h.name} level fastest? Checking the best ${top.length + 1}`, 'farm', (top.length + 1) * FULL.length, () => sim.farmMany([cur, ...top.map((x) => x.o)], FULL, CFG.farmSeconds));
    const here = per(r2[0]);
    const ch0 = chestRate(cur.map, r2[0], cur.stage);
    // your 50/50 rule: the hero's XP/h × the party's hero chests/h (balScore); the current spot keeps it unless another
    // scores 5%+ better. A spot that wiped (in sims or for real lately) is never picked
    const all = [{ o: cur, r: r2[0] }, ...top.map((x, i) => ({ o: x.o, r: r2[i + 1] }))].filter((x) => !x.r.wipes && !hurt(x.o))
      .map((x) => ({ map: x.o.map, stage: x.o.stage, xph: per(x.r), chestH: chestRate(x.o.map, x.r, x.o.stage) }));
    const sc = (x) => balScore(x.xph, x.chestH);
    const curOk = all.find((x) => x.map === cur.map && x.stage === cur.stage);
    // within 5% of the best score it's a tie (sim noise): the most hero chests wins it (your call, Dec 14)
    const scTop = all.reduce((m, x) => Math.max(m, sc(x)), 0);
    const win = all.filter((x) => sc(x) >= scTop * 0.95).sort((a, b) => b.chestH - a.chestH || sc(b) - sc(a))[0];
    const stay = curOk && sc(curOk) * 1.05 >= sc(win) && !(win.chestH > curOk.chestH * 1.15);
    let best = !win ? { map: cur.map, stage: cur.stage, xph: -1, chestH: ch0 } : stay ? curOk : win;
    const xpTop = all.slice().sort((a, b) => b.xph - a.xph)[0];
    if (win && xpTop && best.xph < xpTop.xph && best.chestH > xpTop.chestH) best = { ...best, chestPick: true, xpLoss: 1 - best.xph / xpTop.xph };
    return { ...best, here };
  }
  // Class fragments (evolution at Lv 35): the game rolls one per stage-boss (0.4%) or alpha (0.1%) kill, doubled past 35
  // stages beaten, at most 200 rolls a day, guaranteed after 500 rolls; the subclass is random among all 16. They only drop
  // on stages whose level is above (stages beaten in total + 1) - 10, so farming far below your progress gives none.
  const stageLv = (m, st) => { const M = GAME.MAPS[m]; return M && M.levelRange ? M.levelRange[0] - 1 + st : 0; };
  const fragLine = (s) => Object.values(s.stageProgress || {}).reduce((a, b) => a + b, 0) + 1 - 10;
  const fragOk = (s, m, st) => stageLv(m, st) > fragLine(s);
  /** Party heroes who could evolve now but for their fragment, while today's fragment rolls aren't used up. */
  function fragWanted(s) { return CFG.fragHunt ? fragNeeds(s) : []; }
  function fragNeeds(s) {
    // the game's day (UTC-3), as fragmentRoll.day: the UTC date turned over at 9 PM there and read the rolls as fresh
    const roll = s.fragmentRoll || {}, today = dayKey();
    if (roll.day === today && (roll.today || 0) >= 200) return [];
    return s.heroes.filter((h) => !h.evolved && h.baseLevel >= 35 && h.subclassId && !(((s.materials || {})['fragmento_' + h.subclassId] || 0) > 0));
  }
  // Bond Runes (your rule, Dec 15: runes first each day). A stage boss kill (xx-5) rolls a random rune at
  // min(10%, 2.5% × 1.18^map index), at most 2 a day (the game's daily.used counter); a first win gives 2 more (bound).
  // Until today's 2 have dropped, the party farms the safe xx-5 with the most runes an hour; among spots within 10% of
  // that, one that also drops a class fragment someone needs, then the best XP × hero chests. It never stays for the 200
  // daily fragment rolls (too slow, your call): once the 2nd rune drops it goes straight back to the farm (runeWatch).
  const RUNE_ID = 'runa_de_vinculo';
  const runeChance = (m) => { const i = MAP_ORDER().indexOf(m); return i < 0 ? 0 : Math.min(0.1, 0.025 * 1.18 ** i); };
  const runesToday = (s) => { const d = (s && s.daily) || {}; return d.day === dayKey() ? ((d.used || {})[RUNE_ID] || 0) : 0; };
  // due: the switch is on, today's 2 haven't dropped, and today's plan didn't find that no safe xx-5 exists
  const runeDue = (s) => advCfg('runes', true) && runesToday(s) < 2 && advCfg('runeNone', '') !== dayKey();
  function planTravel(...a) { return simTurn(() => planTravelNow(...a)); }
  // what: a save to plan for instead of the live one (the push plans ahead with its boss counted as beaten)
  async function planTravelNow(status, what) {
    const save = what || liveSave();
    const maps = huntMaps(save);
    if (!maps.length) throw new Error('no hunting map unlocked');
    const frontier = maps[maps.length - 1];
    // stageProgress = the highest stage already beaten; the game lets you play one past it (that one has the next boss)
    const playable = (m) => Math.max(1, Math.min(5, ((save.stageProgress || {})[m] || 0) + 1));
    const fStage = playable(frontier);
    const sim = await loadSim();
    await sim.setSave(save);
    const pts = Object.fromEntries(save.heroes.map((h) => [h.uid, { ...(h.skillPts || {}) }]));
    const boss = await eta(status, `Can the party beat the next boss (${mapName(frontier)} ${fStage})?`, 'boss', 10, () => sim.run(frontier, pts, Array.from({ length: 10 }, (_, i) => 3000 + i * 7919), fStage));
    // farming: the highest stage already beaten (no boss wall); the frontier's next stage is checked as the boss above
    // every beaten stage of every map: a lower stage often kills faster and never wipes, which can beat the newest one
    const stageOf = (m) => Math.max(1, Math.min(5, (save.stageProgress || {})[m] || 1));
    const all = [];
    for (const m of maps) for (let st = 1; st <= stageOf(m); st++) all.push({ map: m, stage: st, pts, tacs: null });
    const cur = { map: save.lastHuntMap || save.mapId, stage: save.stage || 1 };
    const fast = await eta(status, `Simulating the hunt on ${all.length} stages…`, 'farm', all.length * CFG.farmFastSeeds, () => sim.farmMany(all, Array.from({ length: CFG.farmFastSeeds }, (_, i) => 2000 + i * 7919), CFG.farmSeconds));
    const opts = all.map((o, i) => ({ o, r: fast[i] })).sort((a, b) => (a.r.wipes - b.r.wipes) || (b.r.xph - a.r.xph)).slice(0, 4).map((x) => x.o);
    if (!opts.some((o) => o.map === cur.map && o.stage === cur.stage) && maps.includes(cur.map)) opts.push({ ...cur, pts, tacs: null });
    if (!opts.some((o) => o.map === frontier && o.stage === fStage)) opts.push({ map: frontier, stage: fStage, pts, tacs: null }); // the hunt up to the next boss
    // stage-5 spots (the boss drops hero chests 10× as often): the 2 best ones with no wipes always get the full check
    for (const x of all.map((o, i) => ({ o, r: fast[i] })).filter((x) => x.o.stage === 5 && !x.r.wipes).sort((a, b) => b.r.xph - a.r.xph).slice(0, 2)) if (!opts.some((o) => o.map === x.o.map && o.stage === 5)) opts.push(x.o);
    // …and the 3 safe spots with the best XP × hero chests (your 50/50 rule): often a lower map that kills much faster
    for (const x of all.map((o, i) => ({ o, r: fast[i] })).filter((x) => !x.r.wipes).sort((a, b) => balScore(b.r.xph, chestRate(b.o.map, b.r, b.o.stage)) - balScore(a.r.xph, chestRate(a.o.map, a.r, a.o.stage))).slice(0, 3)) if (!opts.some((o) => o.map === x.o.map && o.stage === x.o.stage)) opts.push(x.o);
    const needFrag = fragWanted(save);
    if (needFrag.length) for (const x of all.map((o, i) => ({ o, r: fast[i] })).filter((x) => !x.r.wipes && fragOk(save, x.o.map, x.o.stage)).sort((a, b) => b.r.xph - a.r.xph).slice(0, 2)) if (!opts.some((o) => o.map === x.o.map && o.stage === x.o.stage)) opts.push(x.o);
    // …and the 2 safe stage-5 fragment spots with the most boss kills (your rule: the daily rolls are farmed on a xx-5)
    if (needFrag.length) for (const x of all.map((o, i) => ({ o, r: fast[i] })).filter((x) => x.o.stage === 5 && !x.r.wipes && fragOk(save, x.o.map, 5)).sort((a, b) => ((b.r.bossH || 0) - (a.r.bossH || 0)) || (b.r.xph - a.r.xph)).slice(0, 2)) if (!opts.some((o) => o.map === x.o.map && o.stage === 5)) opts.push(x.o);
    // …and the 2 with the most stage-boss kills (a boss rolls 0.4%, an alpha 0.1%, both use one of the 200 daily rolls)
    if (needFrag.length) for (const x of all.map((o, i) => ({ o, r: fast[i] })).filter((x) => !x.r.wipes && fragOk(save, x.o.map, x.o.stage) && (x.r.bossH || 0) > 0).sort((a, b) => (b.r.bossH - a.r.bossH) || (b.r.xph - a.r.xph)).slice(0, 2)) if (!opts.some((o) => o.map === x.o.map && o.stage === x.o.stage)) opts.push(x.o);
    // Bond Runes due today: the 3 safe xx-5 spots with the most runes an hour get the full check
    const runeOn = !what && advCfg('runes', true) && runesToday(save) < 2;
    if (runeOn) for (const x of all.map((o, i) => ({ o, r: fast[i] })).filter((x) => x.o.stage === 5 && !x.r.wipes && runeChance(x.o.map) > 0).sort((a, b) => (b.r.bossH || 0) * runeChance(b.o.map) - (a.r.bossH || 0) * runeChance(a.o.map)).slice(0, 3)) if (!opts.some((o) => o.map === x.o.map && o.stage === 5)) opts.push(x.o);
    const seeds = Array.from({ length: CFG.farmSeeds }, (_, i) => 2000 + i * 7919);
    const rs = await eta(status, `Checking the best ${opts.length} stages…`, 'farm', opts.length * seeds.length, () => sim.farmMany(opts, seeds, CFG.farmSeconds));
    const n = Math.max(1, save.heroes.length);
    const rows = opts.map((o, i) => ({ map: o.map, stage: o.stage, xph: rs[i].xph / n, wipes: rs[i].wipes, runs: rs[i].runs, killsH: rs[i].killsH, goldH: rs[i].goldH, dropsH: rs[i].dropsH, chestH: chestRate(o.map, rs[i], o.stage), bossH: rs[i].bossH || 0, deathsH: rs[i].sec ? rs[i].deaths / rs[i].sec * 3600 : 0 }));
    // a spot where this party really wiped lately counts as wiping, whatever the simulation says (fresh heroes die fast)
    for (const r of rows) if (realWiped(save, r.map, r.stage)) { r.wipes = Math.max(1, r.wipes || 0); r.realWipe = true; }
    // codex pages each spot would bring in the next CFG.codexWindowH hours (mobs split by their spawn counts)
    const kills = save.kills || {}, TH = { mob: [1e3, 2e4, 1e5], boss: [5, 50, 500] };
    const pagesIn = (id, k, perH, role) => { const n0 = kills[id] || 0, n1 = n0 + perH * CFG.codexWindowH; return TH[role].filter((x) => x > n0 && x <= n1).length; };
    for (const r of rows) {
      const M = GAME.MAPS[r.map] || {}, sp = M.spawns || [], tot = sp.reduce((a, x) => a + (x.count || 1), 0) || 1;
      const mobH = Math.max(0, (r.killsH || 0) - (rs[opts.findIndex((o) => o.map === r.map && o.stage === r.stage)].bossH || 0));
      let pages = sp.reduce((a, x) => a + pagesIn(x.monster, 0, mobH * (x.count || 1) / tot, 'mob'), 0);
      if (M.fieldBoss) pages += pagesIn(M.fieldBoss, 0, rs[opts.findIndex((o) => o.map === r.map && o.stage === r.stage)].bossH || 0, 'boss');
      r.codexH = pages / CFG.codexWindowH;
      r.xphRaw = r.xph; r.xph = r.xph * (1 + r.codexH * CFG.codexPageXpH); // compared with the codex's lasting value included
    }
    const safe = rows.filter((r) => !r.wipes);
    const pool = (safe.length ? safe : rows).slice().sort((a, b) => b.xph - a.xph);
    // your 50/50 rule (Dec 14): the best XP/h (codex included) × hero chests/h (balScore); within 5% of the best score it's
    // a tie (sim noise): the most hero chests wins it (your call, Dec 14), then gold and Rare+ gear
    const gearOf = (r) => (r.goldH || 0) + (r.dropsH || 0) * CFG.dropGold;
    const bal = (r) => (r ? balScore(r.xph, r.chestH) : 0);
    const balTop = pool.reduce((m, r) => Math.max(m, bal(r)), 0);
    let best = pool.filter((r) => bal(r) >= balTop * 0.95).sort((a, b) => (b.chestH - a.chestH) || (gearOf(b) - gearOf(a)))[0];
    // the XP the balance costs, against the best-XP spot (the gear and fragment rules below measure their slack from there)
    if (best && pool[0] && best.xph < pool[0].xph && best.chestH > pool[0].chestH) best = { ...best, chestPick: true, xpLoss: 1 - best.xph / pool[0].xph, chestBase: pool[0].chestH };
    // gear target (max refine + newest wearable tier): a map's materials drop only there, so while the party's pieces need
    // a map's materials, hunt there if it's safe and within CFG.matSlack of the best XP × chests score (your 50/50 rule;
    // heroes count 5 levels ahead)
    const gt = gearTarget(save, 5);
    if (best && gt && Object.keys(gt.short).length) {
      const top = best.chestPick ? best.xph / (1 - best.xpLoss) : best.xph;
      const want = Object.entries(gt.short).sort((a, b) => b[1] - a[1]).map(([m]) => m);
      const mp = pool.filter((r) => want.includes(r.map) && !r.wipes && bal(r) >= balTop * (1 - CFG.matSlack)).sort((a, b) => want.indexOf(a.map) - want.indexOf(b.map) || bal(b) - bal(a))[0];
      if (mp && mp.map !== best.map) best = { ...mp, matPick: true, xpLoss: 1 - mp.xph / top, short: gt.short[mp.map] };
      else if (mp) best = { ...best, matPick: true, xpLoss: 0, short: gt.short[mp.map] };
    }
    // evolution comes first (your rule): while a party hero needs a fragment and today's rolls aren't used up, farm the
    // safe fragment spot with the most stage-boss kills an hour (a boss rolls 0.4%, an alpha 0.1%, and both count toward
    // the 500-roll guarantee: ~12 boss rolls/h at a stage 5 is ~5x the fragment chance of alpha rolls on a stage 1-4),
    // most XP among equals. Your rule: the daily rolls are farmed on a stage 5 (xx-5), never on a stage 1-4, however much
    // XP that costs (200 rolls a day: the 0.4% boss rolls are what count). Only with no safe stage-5 fragment spot: the old
    // way, within CFG.fragSlack of the best XP/h, and with no boss spot the best XP where fragments drop.
    if (best && needFrag.length) {
      const top = best.chestPick ? best.xph / (1 - best.xpLoss) : best.matPick ? best.xph / (1 - (best.xpLoss || 0)) : best.xph;
      const byBoss = (a, b) => (b.bossH - a.bossH) || (b.xph - a.xph);
      // your rule (Dec 13): the best farming stage 5 the party clears without wipes: most XP/h (codex included), and
      // within 5% of it the most hero chests, then gold and gear
      const s5 = pool.filter((r) => r.stage === 5 && !r.wipes && fragOk(save, r.map, 5)).sort((a, b) => b.xph - a.xph);
      const f5 = s5.filter((r) => r.xph >= s5[0].xph * 0.95).sort((a, b) => ((b.chestH || 0) - (a.chestH || 0)) || (gearOf(b) - gearOf(a)) || (b.xph - a.xph))[0];
      const fr = f5 || pool.filter((r) => fragOk(save, r.map, r.stage) && r.xph >= top * (1 - CFG.fragSlack)).sort(byBoss)[0];
      const bestOk = fragOk(save, best.map, best.stage) && (!f5 || best.stage === 5);
      if (fr && (!bestOk || fr.bossH > (best.bossH || 0))) best = { ...fr, fragPick: true, xpLoss: 1 - fr.xph / top, who: needFrag.map((h) => h.name) };
    }
    // Bond Runes first (your rule, Dec 15): until today's 2 random runes have dropped, the safe xx-5 with the most runes an
    // hour; within 10% of it, one where a needed class fragment drops, then the best XP × chests. The farm spot is kept
    // (farm) so the party goes straight back to it once the 2nd rune drops
    if (best && runeOn) {
      const rh = (r) => (r.bossH || 0) * runeChance(r.map);
      const r5 = pool.filter((r) => r.stage === 5 && !r.wipes && r.deathsH <= CFG.pushMaxHuntDeathsH && rh(r) > 0);
      const topR = r5.reduce((m, r) => Math.max(m, rh(r)), 0);
      if (topR > 0) {
        // fragment pairing: whoever needs one now (fragNeeds, not the fragment-days switch you turned off)
        const near = r5.filter((r) => rh(r) >= topR * 0.9), fragNear = fragNeeds(save).length ? near.filter((r) => fragOk(save, r.map, 5)) : [];
        // already on a rune spot within the 10%: it stays (two spots that close only swap places by sim noise, a trip each round)
        const stay = (fragNear.length ? fragNear : near).find((r) => r.map === cur.map && r.stage === cur.stage);
        const pk = stay || (fragNear.length ? fragNear : near).sort((a, b) => bal(b) - bal(a))[0], left = 2 - runesToday(save);
        best = { ...pk, runePick: true, runeH: rh(pk), left, runeMin: Math.round(left / rh(pk) * 60), xpLoss: pool[0] ? Math.max(0, 1 - pk.xph / pool[0].xph) : 0,
          fragToo: fragNear.includes(pk), farm: { map: best.map, stage: best.stage } };
        advSet('runeNone', '');
      } else advSet('runeNone', dayKey()); // no safe xx-5 today: the farm as usual (checked again tomorrow)
    }
    const now = rows.find((r) => r.map === cur.map && r.stage === cur.stage) || null;
    const winRate = boss.runs ? boss.wins / boss.runs : 0;
    let action = null;
    const allBeaten = ((save.stageProgress || {})[frontier] || 0) >= 5; // last map finished: nothing left to progress
    // pushing on only pays when the party can also hunt there: a boss it beats is no use if the hunt to it wipes
    const fRow = rows.find((r) => r.map === frontier && r.stage === fStage), huntOk = !fRow || !fRow.wipes;
    // comfortable, or not at all: after the boss the party goes straight back to farming, so a narrow win isn't worth it.
    // Your rule (Dec 13): a sure-win boss is always pushed, however slow its stage hunts (it once needed 60% of the best
    // spot's XP/h): the party stays only until the boss shows up, wins, and goes back to farming, a few minutes at a
    // lower XP/h for a new map. The hunt only has to be safe: no wipes, few deaths
    const easyBoss = (boss.deaths ?? 0) <= CFG.pushMaxBossDeaths;
    const easyHunt = !fRow || (!fRow.wipes && fRow.deathsH <= CFG.pushMaxHuntDeathsH);
    const noPush = allBeaten ? 'every map beaten' : winRate < CFG.travelBossWin ? `next boss not beatable yet, ${boss.wins}/${boss.runs}`
      : !easyBoss ? `next boss costs ${(boss.deaths ?? 0).toFixed(1)} hero deaths a fight` : 'the hunt to the next boss isn\'t safe';
    if (winRate >= CFG.travelBossWin && easyBoss && !allBeaten && easyHunt) {
      if (cur.map !== frontier || cur.stage !== fStage) action = { map: frontier, stage: fStage, push: true, why: `next boss is an easy win (${boss.wins}/${boss.runs} in sims, ${(boss.deaths ?? 0).toFixed(1)} deaths a fight)` };
    } else if (best && (best.map !== cur.map || best.stage !== cur.stage) && (!now || bal(best) > bal(now) * (1 + CFG.travelMinGain) || (bal(best) >= bal(now) * (1 - CFG.travelMinGain) && best.chestH > now.chestH * 1.15) || now.wipes > best.wipes || (best.fragPick && (!fragOk(save, now.map, now.stage) || (best.stage === 5 && now.stage !== 5) || (now.bossH || 0) < best.bossH)) || (best.matPick && !best.fragPick && now.map !== best.map) || best.runePick)) {
      action = { map: best.map, stage: best.stage, rune: !!best.runePick, why: best.runePick ? `Bond Runes first: ${best.left} of today's 2 still to drop, ~${best.runeH.toFixed(1)} an hour here (${best.bossH.toFixed(0)} boss kills/h × ${Math.round(runeChance(best.map) * 100)}%), about ${best.runeMin} min${best.fragToo ? ', class fragments drop here too' : ''}${best.xpLoss > 0.005 ? `, ${Math.round(best.xpLoss * 100)}% less XP meanwhile` : ''}; then back to the farm` : best.fragPick ? `class fragments for ${best.who.join(', ')} drop here (stage Lv ${stageLv(best.map, best.stage)} > ${fragLine(save)}), ${Math.round(best.xpLoss * 100)}% less XP` : best.matPick ? `gear target: ${best.short.toLocaleString('en-US')} more ${mapName(best.map)} materials to bring the gear to its tier${best.xpLoss > 0.005 ? `, ${Math.round(best.xpLoss * 100)}% less XP` : ''}` : best.chestPick ? `XP × hero chests 50/50: ${best.chestH.toFixed(1)} chests/h vs ${best.chestBase.toFixed(1)}/h on the best-XP spot, ${Math.round(best.xpLoss * 100)}% less XP` : huntOk ? `best XP/h${best.codexH >= 0.25 ? ` with codex pages (~${(best.codexH * CFG.codexWindowH).toFixed(0)} in ${CFG.codexWindowH} h, +0.4% ATK each)` : ''} (${noPush})` : `best safe XP/h (the frontier hunt wipes)` };
    }
    // the codex only steers the choice: the XP/h shown stays the real one
    for (const r of [...rows, best, now].filter(Boolean)) if (r.xphRaw != null && r.xph !== r.xphRaw) { r.xphEff = r.xph; r.xph = r.xphRaw; }
    return { at: Date.now(), frontier, fStage, boss, rows: rows.sort((a, b) => b.xph - a.xph), best, now, cur, action };
  }
  async function applyTravel(a, status) {
    const save = liveSave();
    if (save.dungeon) return 'in a dungeon';
    if (save.atCamp) {
      // a Camp you opened stays yours; one the optimizer opened (CAMP_BY_US, or a leave the town batch deferred) is left now
      if ((!CAMP_BY_US && !TOWN_LEAVE) || (!a.manual && Date.now() - USER_INPUT_AT < CFG.townIdleSec * 1000)) return 'you are at the Camp';
      CAMP_STAGE = null; TOWN_LEAVE = false; // no trip back to the old spot: the party is going somewhere else
      try { await leaveCampNow(); } catch (_) { /* setStage below tells */ }
      CAMP_BY_US = false;
    }
    if (!a.manual && realWiped(save, a.map, a.stage)) return 'the party really wiped there lately';
    if (!save.atCamp && !inTown()) await waitBossClear(status);
    // the boss wait can be long: a run started meanwhile (a move would forfeit it) or a trip to the Camp/town (someone
    // else's errand) cancels this move
    if ((liveSave() || {}).dungeon) return 'in a dungeon';
    if (!save.atCamp && !inTown() && atTownOrCamp()) return 'the party went to the Camp or town';
    status(`Travelling to ${mapName(a.map)} ${a.stage}…`);
    TRAVEL_AT = Date.now(); // the game resets its wipe counter on a move: not a wipe
    const r = await sendCmd({ type: 'setStage', mapId: a.map, stage: a.stage });
    if (r.error) return r.error;
    advSet('travelAt', { t: Date.now(), map: a.map, stage: a.stage });
    return null;
  }
  /** You moved the party yourself after our last trip: auto-travel leaves it alone for a few hours. */
  function travelHeldByUser(save) {
    const last = advCfg('travelAt', null);
    if (!last) return false;
    const where = { map: save.lastHuntMap || save.mapId, stage: save.stage };
    if (where.map === last.map && where.stage === last.stage) return false;
    const seen = advCfg('travelSeen', null);
    if (!seen || seen.map !== where.map || seen.stage !== where.stage) { advSet('travelSeen', { ...where, t: Date.now() }); return true; }
    return Date.now() - seen.t < CFG.travelUserHoldSec * 1000;
  }

  // ------------------------------------------------------------ daily dungeons
  /** One check at a time: they all load their party into the same simulators. */
  // the day the runs were all used, with the VIP state: VIP adds a 4th run per dungeon, so becoming VIP the same day
  // opens the extra runs again
  const dgKey = (s) => `${((s && s.daily) || {}).day || ''}${s && s.vip ? '|vip' : ''}`;
  // runs left today, as the game counts them (null when this game version's dungeons can't be read)
  const dgLeft = () => simTurn(async () => { const sim = await loadSim(); if (!sim.daily) return null; await sim.setSave(liveSave()); const d = await sim.dgDefs(); return d.list.reduce((a, x) => a + (d.entries[x.id] || 0), 0); });
  function planDungeons(...a) { return simTurn(() => planDungeonsNow(...a)); }
  async function planDungeonsNow(status) {
    const sim = await loadSim();
    if (!sim.daily) throw new Error("this game version's dungeons aren't supported yet");
    const save = liveSave();
    await sim.setSave(save);
    const defs = await sim.dgDefs();
    // since the Dec 2026 update every run is fought (no sweeping) and monsters follow the newest map: Normal, Hard and
    // Inferno pay 1×, 2.5× and 6×. Each run goes to the richest difficulty the party wins CFG.dungeonWinMin+ of the
    // time in sims: tried from the top down, so a strong party costs one simulation per dungeon
    const seeds = Array.from({ length: CFG.dungeonSeeds }, (_, i) => 5000 + i * 7919);
    const rows = [];
    for (const d of defs.list) {
      const entries = defs.entries[d.id] || 0;
      const open = defs.diffs.filter((x) => x.open).sort((a, b) => b.i - a.i);
      const trials = [];
      let pick = null;
      if (entries > 0) for (const x of open) {
        const t = await eta(status, `${tr(d.name)} ${diffName(x)}: simulating ${seeds.length} runs…`, 'daily', seeds.length, () => sim.daily(d.id, x.i, seeds));
        trials.push({ d: x, t });
        if (t && t.runs && t.wins / t.runs >= CFG.dungeonWinMin) { pick = x; break; }
      }
      rows.push({ id: d.id, name: tr(d.name), blurb: tr(d.blurb), entries, pick, trials, open });
    }
    return { at: Date.now(), rows };
  }
  // ---- World Boss (since 12/15): 60 s fights against the server's weekly boss, 3 heroes, 2 tickets a day (banks up to
  // 6). Points are the damage, summed over the week. Your rule: every ticket goes, with the strongest ready party.
  // Tickets as the game counts them (the game day starts 03:00 UTC); the weekly boss id comes from the game's code.
  let WB_BOSS = null;
  const wbDay = (t = Date.now()) => new Date(t - 3 * 3600e3).toISOString().slice(0, 10);
  function wbTickets(s) {
    const w = s.worldBoss, d = wbDay(); let n = w && w.tickets != null ? w.tickets : 2;
    if (w && w.ticketDay && w.ticketDay < d) n += Math.round((Date.parse(d) - Date.parse(w.ticketDay)) / 864e5) * 2;
    return Math.min(6, n);
  }
  async function wbBoss() {
    if (WB_BOSS) return WB_BOSS;
    const main = document.querySelector('script[type="module"][src*="/assets/index-"]');
    const raw = main ? await (await fetch(main.src)).text() : '';
    const m = raw.match(/[\w$]+=`([a-z_]+)`,[\w$]+=\[\{id:`\1`,name:`[^`]+`,element:`/);
    return (WB_BOSS = m ? m[1] : null);
  }
  // Which lineup goes: the current party and the planner's best ready lineup of each role mix (tank + healer + DPS,
  // 3 DPS…, gear re-fitted, nobody leveling), each fought CFG.wbSeeds times in the game's own World Boss fight. The most
  // damage in the worse half of the fights wins (the boss hits hard: a lineup that loses heroes deals less); the
  // current party wins ties (no swap).
  let WBP = null;
  function planWorldBoss(...a) { return simTurn(() => planWorldBossNow(...a)); }
  async function planWorldBossNow(say) {
    const sim = await loadSim(), boss = await wbBoss();
    if (!sim.wb || !boss) throw new Error("this game version's World Boss isn't supported yet");
    const save = liveSave();
    const lv = save.heroes.map((h) => h.baseLevel).sort((a, b) => b - a), top2 = lv[1] != null ? lv[1] : lv[0];
    const low = (hs) => hs.some((h) => h.baseLevel < top2 - CFG.levelGap);
    const cands = low(save.heroes) ? [] : [{ names: save.heroes.map((h) => h.name), vs: save, cur: true }];
    const P = PARTY, same = P && P.cur && P.cur.vs && P.cur.vs.heroes.map((h) => h.uid).join() === save.heroes.map((h) => h.uid).join();
    if (!same) return { wait: cands.length ? null : "a hero in the party is leveling and the strongest lineup isn't planned yet", pick: cands[0] || null, cands };
    const roles = loadRoles(), mix = (f) => f.vs.heroes.map((h) => roleOf(h, roles)).sort().join('+');
    const all = [...save.heroes, ...(save.roster || [])], seen = new Set();
    for (const f of [P.cur, ...P.finals]) {
      if (!f || !f.vs || (f.sims && f.sims.length) || (f.invest && f.invest.length) || low(f.vs.heroes) || f.vs.heroes.length < 3) continue;
      if (!f.vs.heroes.every((h) => all.some((x) => x.uid === h.uid))) continue;
      const k = f.vs.heroes.map((h) => h.uid).sort().join(); if (seen.has(k) || (f === P.cur && cands.length)) { seen.add(k); continue; }
      if (seen.has(mix(f))) continue;
      seen.add(k); seen.add(mix(f));
      cands.push({ names: f.names || f.vs.heroes.map((h) => h.name), vs: f.vs, f });
    }
    // none ready (every lineup has a leveling hero): the planned lineups anyway, each with a survivor (your rule); the
    // sims below pick the one that deals the most damage
    if (!cands.length) {
      const seen2 = new Set();
      for (const f of [P.cur, ...P.finals]) {
        if (!f || !f.vs || (f.sims && f.sims.length) || (f.invest && f.invest.length) || f.vs.heroes.length < 3) continue;
        if (!f.vs.heroes.every((h) => all.some((x) => x.uid === h.uid)) || !survivorOk(f.vs.heroes, all, roles)) continue;
        const k = f.vs.heroes.map((h) => h.uid).sort().join(); if (seen2.has(k) || seen2.has(mix(f))) continue;
        seen2.add(k); seen2.add(mix(f));
        cands.push(f === P.cur ? { names: save.heroes.map((h) => h.name), vs: save, cur: true } : { names: f.names || f.vs.heroes.map((h) => h.name), vs: f.vs, f });
      }
      if (!cands.length && survivorOk(save.heroes, all, roles)) cands.push({ names: save.heroes.map((h) => h.name), vs: save, cur: true });
    }
    const seeds = Array.from({ length: CFG.wbSeeds }, (_, i) => 9100 + i * 7919);
    // the boss's breakable parts (Fin, Jaw, Tail): focusing one makes the party hit it until it breaks, which weakens
    // one of her attacks. Every break order is fought too (and none: the game's Automatic), the best one is kept
    const pl = (await sim.wbParts(boss, save)) || [];
    const perms = (a) => (a.length <= 1 ? [a] : a.flatMap((x, i) => perms([...a.slice(0, i), ...a.slice(i + 1)]).map((r) => [x, ...r])));
    const orders = [null, ...(pl.length <= 4 ? perms(pl) : [pl])];
    const run = cands.slice(0, 1 + CFG.wbLineups);
    say(`World Boss sims: ${run.length} lineup${run.length > 1 ? 's' : ''} × ${orders.length} ways to fight…`);
    const res = await Promise.all(run.map((c) => sim.wbPlan(boss, c.vs, orders, seeds).catch((e) => [[{ err: e.message }]])));
    for (let ci = 0; ci < run.length; ci++) {
      const c = run[ci];
      let r = null, best = -1;
      for (let oi = 0; oi < res[ci].length; oi++) {
        const x = res[ci][oi], e = x.find((y) => y && y.err);
        if (e) { c.err = e.err; break; }
        const m = x.reduce((a, y) => a + y.dmg, 0) / x.length;
        if (m > best * 1.001) { best = m; r = x; c.order = orders[oi]; } // a break order only for a real gain over none
      }
      if (c.err || !r) continue;
      const d = r.map((x) => x.dmg).sort((a, b) => a - b);
      c.dmg = d.reduce((a, b) => a + b, 0) / d.length; c.low = d[Math.floor((d.length - 1) / 2)];
      c.deaths = r.reduce((a, x) => a + x.deaths, 0) / r.length; c.parts = r.reduce((a, x) => a + (x.parts || 0), 0) / r.length;
      c.healer = c.vs.heroes.some((h) => roleOf(h, roles) === 'heal');
    }
    const ok = cands.filter((c) => c.dmg != null).sort((a, b) => b.low - a.low || (b.cur ? 1 : 0) - (a.cur ? 1 : 0));
    WBP = { at: Date.now(), boss, cands, pick: ok[0] || null };
    return WBP;
  }
  // the game's result card after each attempt (damage, week total, Close / Fight again) stays up until clicked: the
  // optimizer closes it (it starts the next attempt itself). Found by its pair of buttons, in English or Portuguese
  async function closeWbResult() {
    for (let i = 0; i < 25; i++) {
      const bs = [...document.querySelectorAll('button')], again = bs.find((b) => /^(Fight again|Lutar de novo)$/i.test(b.textContent.trim()));
      const close = again && [...again.parentElement.querySelectorAll('button')].find((b) => /^(Close|Fechar)$/i.test(b.textContent.trim()));
      if (close) { close.click(); await sleep(300); return true; }
      await sleep(200);
    }
    return false;
  }
  async function runWorldBoss(parts, say, order) {
    const s0 = liveSave(), boss = await wbBoss();
    if (!boss) { parts.push("World Boss skipped: this game version's boss wasn't found"); advSet('wbNext', Date.now() + 6 * 3600e3); return; }
    const back = { map: s0.lastHuntMap, stage: s0.stage };
    const dmg = [], errs = [];
    for (let k = 0; k < 6 && wbTickets(liveSave()) > 0; k++) {
      if (liveSave().dungeon) { errs.push('already in a fight'); break; }
      await waitBossClear(say);
      say(`World Boss: fighting ${boss} (${wbTickets(liveSave())} ticket${wbTickets(liveSave()) > 1 ? 's' : ''})…`);
      const t0 = wbTickets(liveSave());
      const r = await sendCmd({ type: 'wbStart', boss });
      if (r && r.error) { errs.push(gameMsg(r.error)); break; }
      await waitUntil(() => !!liveSave().dungeon || wbTickets(liveSave()) < t0, 15);
      // the break order the sims found best: focus the next part; the game answers "already broken" once it breaks
      let oi = 0, lastF = null;
      for (let k = 0; k < 1200 && liveSave().dungeon; k++) {
        if (order && oi < order.length && lastF !== order[oi]) {
          const c = await sendCmd({ type: 'wbControl', focus: order[oi] }).catch((e) => ({ error: e.message }));
          if (c && c.error) { if (/quebrou|broken/i.test(c.error)) oi++; else if (/não está|not in/i.test(c.error)) { /* intro or the end */ } else oi = order.length; }
          else lastF = order[oi];
        } else if (order && oi < order.length && k % 5 === 0) {
          const c = await sendCmd({ type: 'wbControl', focus: order[oi] }).catch((e) => ({ error: e.message }));
          if (c && c.error && /quebrou|broken/i.test(c.error)) { oi++; lastF = null; }
        }
        await sleep(200);
      }
      const w = liveSave().worldBoss, at = w && w.attempts && w.attempts[w.attempts.length - 1];
      if (at && at.dmg != null) dmg.push(at.dmg);
      try { await closeWbResult(); } catch (_) { /* a later attempt or you close it */ }
      if (wbTickets(liveSave()) >= t0) { errs.push('the ticket was not used'); break; }
    }
    if (!liveSave().dungeon && back.map && (liveSave().lastHuntMap !== back.map || liveSave().stage !== back.stage || inTown())) { try { await backToHunt(back); } catch (_) { /* the travel step fixes it */ } }
    const fmt = (x) => Math.round(x).toLocaleString('en-US');
    if (dmg.length) parts.push(`World Boss: ${dmg.length} fight${dmg.length > 1 ? 's' : ''}, ${dmg.map(fmt).join(' + ')} damage`);
    if (errs.length) parts.push('World Boss skipped: ' + [...new Set(errs)].join(' · '));
    advSet('wbNext', errs.length ? Date.now() + 2 * 3600e3 : 0);
  }
  async function runDungeons(plan, status) {
    const done = [], errs = [];
    let wentToTown = false, wonAny = false;
    const back = { map: liveSave().lastHuntMap, stage: liveSave().stage };
    for (const r of plan.rows) {
      let left = r.entries, d = r.pick, lost = 0;
      const tally = new Map(); // "Hard" → [won, lost]
      while (left > 0 && d && lost < 2) {
        if (liveSave().dungeon) { errs.push('already in a dungeon'); break; }
        if (!isTownNow()) { await waitBossClear(status); status('Going to town for the dungeon…'); await sendCmd({ type: 'goTown' }); wentToTown = true; await waitUntil(isTownNow, 20); }
        status(`Fighting ${r.name} (${diffName(d)}), ${left} run${left > 1 ? 's' : ''} left…`);
        const w0 = liveSave().dungeonsWon || 0;
        const res = await sendCmd({ type: 'startDaily', id: r.id, diff: d.i });
        if (res.error) { errs.push(`${r.name}: ${gameMsg(res.error)}`); break; }
        left--;
        await waitUntil(() => !liveSave().dungeon, 400);
        const won = (liveSave().dungeonsWon || 0) > w0;
        const k = diffName(d), c = tally.get(k) || [0, 0]; c[won ? 0 : 1]++; tally.set(k, c);
        if (won) { wonAny = true; lost = 0; continue; }
        // a loss: one difficulty down for the runs left (never forfeits; two losses in a row end this dungeon today)
        lost++;
        const lower = (r.open || []).filter((x) => x.i < d.i).sort((a, b) => b.i - a.i)[0];
        if (lower) d = lower;
      }
      for (const [k, [w, l]] of tally) done.push(`${r.name} ${k} ${w ? `won ×${w}` : ''}${w && l ? ', ' : ''}${l ? `lost ×${l}` : ''}`);
    }
    if (wentToTown || isTownNow()) { status('Back to the hunt…'); await sendCmd({ type: 'setStage', mapId: back.map, stage: back.stage }); }
    return { done, errs, won: wonAny };
  }

  // ------------------------------------------------------------ chores (what a player does by hand every day)
  // Never: opening chests/eggs/mail (the player's part), anything paid in Souls, forfeiting a dungeon.
  const dayKey = () => new Date(Date.now() - 3 * 3600 * 1000).toISOString().slice(0, 10); // the game's day (UTC-3)
  const dayStart = (t = Date.now()) => Math.floor((t - 3 * 3600e3) / 86400e3) * 86400e3 + 3 * 3600e3; // when it began
  // Depths time spent today: the earlier climbs counted (depthsDay) plus the running one's share since the day began
  const depthsToday = (run) => { const dd = advCfg('depthsDay', null), t0 = dayStart(); return (dd && dd.day === dayKey() ? dd.ms : 0) + (run ? Math.max(0, Date.now() - Math.max(run.t, t0)) : 0); };
  const sumOf = (x) => (typeof x === 'number' ? x : Object.values(x || {}).reduce((a, b) => a + (+b || 0), 0));
  // ---- the Depths: push the highest floor ------------------------------------------------------------------------
  // No entries and no cost: a lost run keeps the floor, a won floor pays its first-clear reward (floors reset every
  // 14 days). Every Advisor cycle the climb is simulated from the current floor with the current party and with the
  // planner's best ready lineup of each role mix (tank + healer + DPS…), gear re-fitted. The best one goes in when
  // it's expected to clear a new floor; afterwards the farming party comes back exactly as it was.
  let DEPTHS = null;
  const PAGE_T0 = Date.now(); // this page's start: a Depths run older than it was cut by the reload
  const DEPTHS_SNAP = 'sfOtim.depthsSnap';
  function planDepths(...a) { return simTurn(() => planDepthsNow(...a)); }
  async function planDepthsNow(say) {
    const sim = await loadSim();
    if (!sim.depths) throw new Error("this game version's Depths aren't supported yet");
    const save = liveSave(), floor = save.depthsFloor || 0;
    const seeds = Array.from({ length: CFG.depthsSeeds }, (_, i) => 7000 + i * 7919);
    // a party with a hero far below the others (one leveling) never goes in: that hero only dies there. The climb waits
    // for a lineup of heroes at the party's level (the planner's, which can be missing right after a reload)
    const lvls = save.heroes.map((h) => h.baseLevel).sort((a, b) => b - a), top2 = lvls[1] != null ? lvls[1] : lvls[0];
    const low = (hs) => hs.some((h) => h.baseLevel < top2 - CFG.levelGap);
    const curLow = low(save.heroes);
    const cands = curLow ? [] : [{ name: 'current party', names: save.heroes.map((h) => h.name), vs: save, cur: true }];
    // the planner's finalists, if they were planned for this very party and need no leveling or refining
    // the planner's finalists always include the best ready lineup of each role mix (no one to level), so a party with
    // a hero leveling in it (a tank catching up) still has lineups without them to climb with
    const P = PARTY, partyKey = save.heroes.map((h) => h.uid).join();
    const same = P && P.cur && P.cur.vs && P.cur.vs.heroes.map((h) => h.uid).join() === partyKey;
    if (same) {
      const roles = loadRoles(), mix = (f) => f.vs.heroes.map((h) => roleOf(h, roles)).sort().join('+');
      const seen = new Set(curLow ? [] : [mix(P.cur)]);
      for (const f of P.finals) {
        if (f === P.cur || !f.inc.length || f.sims.length || (f.invest && f.invest.length) || seen.has(mix(f)) || low(f.vs.heroes)) continue;
        const all = [...save.heroes, ...(save.roster || [])];
        if (!f.inc.every((h) => all.some((x) => x.uid === h.uid))) continue;
        seen.add(mix(f));
        cands.push({ name: mix(f).replace(/heal/g, 'healer'), names: f.names, vs: { ...f.vs, depthsFloor: floor, depthsSeason: save.depthsSeason }, f });
      }
    }
    // your rule (Dec 16, as for dungeons): no ready lineup without the leveling hero (its stand-in may be away on an
    // expedition, or there's none): the party goes as it is, leveling hero included, and the sims decide if it climbs enough
    if (!cands.length && curLow) cands.push({ name: 'current party', names: save.heroes.map((h) => h.name), vs: save, cur: true });
    if (!cands.length) { DEPTHS = { at: Date.now(), floor, best: save.depthsBest || 0, cands, cal: 1, need: 0, pick: null, why: 'a hero in the party is leveling' }; return DEPTHS; }
    for (const c of cands.slice(0, 1 + CFG.depthsLineups)) {
      await sim.setSave(c.vs);
      const r = await eta(say, `Depths from floor ${floor + 1}: ${c.cur ? 'current party' : c.names.join(', ')}…`, 'depths', seeds.length, () => sim.depths(seeds, CFG.depthsMaxGain));
      const err = r.find((x) => x && x.err);
      if (err) { c.err = err.err; continue; }
      const g = r.map((x) => x.gain).sort((a, b) => a - b);
      c.gains = g; c.median = g[Math.floor((g.length - 1) / 2)]; c.min = g[0]; c.sec = r.reduce((a, x) => a + x.sec, 0) / r.length;
      // the floor the climb really starts from: a new Depths season (every 14 days) sends the floors back to 1, but the
      // game only applies it when a climb starts (the sims read it there, Dec 18 fix: they measured from the old floor)
      if (r[0] && Number.isFinite(r[0].f0)) c.from = r[0].f0;
    }
    await sim.setSave(liveSave());
    const ok = cands.filter((c) => c.gains);
    // best: the most floors in the worse half of the runs, then the safest; the current party wins ties (no swap)
    ok.sort((a, b) => b.median - a.median || b.min - a.min || (b.cur ? 1 : 0) - (a.cur ? 1 : 0));
    // a trip only for a real climb: the worse half of the runs, scaled by how real runs compared with sims so far
    // (depthsCal), must clear CFG.depthsMinFloors new floors, twice that after two poor runs in a row
    const cal = advCfg('depthsCal', 1), poor = advCfg('depthsPoor', 0);
    const need = CFG.depthsMinFloors * (poor >= 2 ? 2 : 1);
    for (const c of ok) c.expect = Math.floor(c.median * cal);
    DEPTHS = { at: Date.now(), floor: ok[0] && ok[0].from != null ? ok[0].from : floor, best: save.depthsBest || 0, cands, cal, need, pick: ok[0] && ok[0].expect >= need ? ok[0] : null };
    return DEPTHS;
  }
  // gear of a planned lineup, as apply() changes
  const gearChanges = (vs) => { const live = liveSave(), ch = [];
    vs.heroes.forEach((v) => { const hi = live.heroes.findIndex((h) => h.uid === v.uid); if (hi < 0) return; SLOTS.forEach((sl) => { if (v.equipment[sl]) ch.push({ hero: hi, slot: sl, to: { uid: v.equipment[sl].uid } }); }); });
    return ch; };
  // the farming party as it is (party, pets, gear), kept until it's back (survives a reload: the next cycle puts it back)
  const snapParty = (what) => { const s0 = liveSave(); lsSet(DEPTHS_SNAP, { t: Date.now(), what, party: s0.heroes.map((h) => h.uid), pets: s0.heroes.map((h) => [h.uid, h.petUid]), eq: s0.heroes.map((h) => ({ uid: h.uid, slots: Object.fromEntries(SLOTS.map((k) => [k, h.equipment[k] ? h.equipment[k].uid : null])) })) }); };
  /** Your rule: the Depths and dungeons are only good for their rewards, so they're fought only with the strongest party,
   *  never with a hero who is leveling (far below the others). The strongest = the planner's ready lineup (no leveling,
   *  every hero near the party's level) with the fewest hunt wipes, then the most boss wins, then XP/h.
   *  Returns { f } (null: the party as it is) or { wait } when it can't be set yet (no plan right after a reload). */
  // your survivor rule: a healer in the lineup, or a tank only when there's no healer at all
  const survivorOk = (hs, all, roles) => { const has = (r) => all.some((x) => roleOf(x, roles) === r);
    return has('heal') ? hs.some((h) => roleOf(h, roles) === 'heal') : has('tank') ? hs.some((h) => roleOf(h, roles) === 'tank') : true; };
  function strongestReady() {
    const save = liveSave();
    const lv = save.heroes.map((h) => h.baseLevel).sort((a, b) => b - a), top2 = lv[1] != null ? lv[1] : lv[0];
    const low = (hs) => hs.some((h) => h.baseLevel < top2 - CFG.levelGap);
    const P = PARTY, same = P && P.cur && P.cur.vs && P.cur.vs.heroes.map((h) => h.uid).join() === save.heroes.map((h) => h.uid).join();
    if (!same) return low(save.heroes) ? { wait: "a hero in the party is leveling and the strongest lineup isn't planned yet" } : { f: null };
    const all = [...save.heroes, ...(save.roster || [])];
    const rate = (x) => (x.boss && x.boss.runs ? x.boss.wins / x.boss.runs : 0);
    const ok = P.finals.filter((f) => f.hunt && f.vs && !f.sims.length && !(f.invest && f.invest.length) && !low(f.vs.heroes) && f.inc.every((h) => all.some((x) => x.uid === h.uid)));
    // your rule (Dec 16): no lineup without a leveling hero (e.g. every healer is still leveling): the strongest planned
    // lineup goes anyway, leveling heroes allowed, still with a survivor (the dungeon planner still picks a level it wins)
    if (!ok.length) {
      const roles = loadRoles();
      ok.push(...P.finals.filter((f) => f.hunt && f.vs && !f.sims.length && !(f.invest && f.invest.length) && f.inc.every((h) => all.some((x) => x.uid === h.uid)) && survivorOk(f.vs.heroes, all, roles)));
      if (!ok.length) return { f: null };
    }
    ok.sort((a, b) => (a.hunt.wipes - b.hunt.wipes) || (rate(b) - rate(a)) || (b.hunt.xph - a.hunt.xph));
    return { f: ok[0] === P.cur ? null : ok[0] };
  }
  async function runDepths(D, parts, say) {
    const c = D.pick; if (!c) return;
    const s0 = liveSave(), f0 = s0.depthsFloor || 0, back = CAMP_STAGE || { map: s0.lastHuntMap, stage: s0.stage };
    if (s0.dungeon) return;
    let swapped = false;
    if (!c.cur) {
      snapParty('the Depths');
      say(`Depths party: ${c.names.join(', ')}…`);
      await applyParty(c.f, say);
      await apply({ changes: gearChanges(c.vs) }, say);
      swapped = true;
    }
    if (store().getState().atCamp) { await leaveCampNow(); CAMP_BY_US = false; } // the Depths open only from town
    CAMP_STAGE = null;
    say('Going to town for the Depths…');
    if (!inTown()) { await waitBossClear(say); await sendCmd({ type: 'goTown' }); await waitUntil(() => inTown() && !store().getState().atCamp, 30); }
    const r = await sendCmd({ type: 'startDepths' });
    if (r.error) {
      if (swapped) { const u = lsGet(DEPTHS_SNAP, null); if (u) { try { await restoreSnap(u, say); localStorage.removeItem(DEPTHS_SNAP); } catch (_) { /* next cycle */ } } }
      if (back.map) await backToHunt(back);
      parts.push(`Depths skipped: ${gameMsg(r.error)}`); advSet('depthsWait', Date.now() + 3 * 3600 * 1000); return;
    }
    // the game climbs floor after floor on its own until the party loses (it can take hours): nothing waits for it.
    // The Advisor doesn't run during a dungeon; the first cycle after it ends wraps up (depthsDone).
    await waitUntil(() => !!liveSave().dungeon, 10);
    const dg0 = liveSave().dungeon, dg = dg0 ? String(dg0.id || dg0.kind || '') : ''; // which run is ours (the 6 h cut checks it)
    // the floor it really starts from, read after the start: a new Depths season resets the floors right then
    const fs = liveSave().dungeon ? liveSave().depthsFloor || 0 : f0;
    advSet('depthsRun', { t: Date.now(), day: dayKey(), dg, f0: fs, back, swapped, name: c.cur ? '' : `${c.name}: ${c.names.join(', ')}`, median: c.median, simCap: c.median >= CFG.depthsMaxGain });
    parts.push(`Depths: climbing from floor ${fs + 1}${fs < f0 ? ' (a new season: the floors started over)' : ''}${swapped ? ` with ${c.name} (${c.names.join(', ')})` : ''}; sims cleared ${c.median >= CFG.depthsMaxGain ? `${CFG.depthsMaxGain}+` : c.median} floor${c.median > 1 ? 's' : ''}`);
    CAMP_BY_US = false;
  }
  /** After a Depths run: the farming party back (if it was swapped), the result logged, the next look scheduled. */
  async function depthsDone(parts, say) {
    const run = advCfg('depthsRun', null); if (!run || liveSave().dungeon) return;
    const u = lsGet(DEPTHS_SNAP, null);
    if (u) { await restoreSnap(u, say); localStorage.removeItem(DEPTHS_SNAP); }
    if (inTown() && run.back && run.back.map) await backToHunt(run.back);
    advSet('depthsRun', null);
    const f1 = liveSave().depthsFloor || 0, won = f1 > run.f0, mins = Math.round((Date.now() - run.t) / 60000);
    const msg = won ? `Depths: floors ${run.f0 + 1}–${f1} cleared in ${mins >= 60 ? `${Math.floor(mins / 60)} h ${mins % 60} min` : `${mins} min`}${run.name ? ` (${run.name})` : ''}` : `Depths: floor ${run.f0 + 1} not cleared`;
    parts.push(msg + (u ? ' · farming party back' : ''));
    // sims vs reality: the ratio of floors really cleared to the floors the sims promised (a run the sims capped
    // proves nothing about the ratio unless it fell short of the cap). Kept as a running average, between 0.1 and 1.
    const gained = f1 - run.f0;
    // today's Depths time; a poor climb closes the day
    // (a climb across the day change: only the part after it counts for the new day)
    { const dd = advCfg('depthsDay', null), cur = dd && dd.day === dayKey() ? dd : { day: dayKey(), ms: 0, stop: false };
      cur.ms += Math.max(0, Date.now() - Math.max(run.t, dayStart()));
      if (PAGE_T0 <= run.t && gained < CFG.depthsMinFloors) cur.stop = true;
      advSet('depthsDay', cur);
      if ((cur.stop || cur.ms >= CFG.depthsDayH * 3600e3) && advCfg('depthsLevelNote', '') !== dayKey()) advSet('depthsLevelNote', dayKey()), parts.push(`Depths done for today (${(cur.ms / 3600e3).toFixed(1)} h${cur.stop ? ', the climb stalled' : ''}): leveling and the rest until the next game day`); }
    // a run cut by a page reload (game update, app restart: the game ends it as 'closed') says nothing about the party
    if (PAGE_T0 > run.t) { advSet('depthsWait', Date.now() + 15 * 60 * 1000); advSet('depthsSig', ''); parts.push('(interrupted by a reload: no penalty)'); return; }
    if (run.median > 0 && (!run.simCap || gained < run.median)) {
      const ratio = Math.max(0.1, Math.min(1, gained / run.median));
      advSet('depthsCal', +(advCfg('depthsCal', 1) * 0.6 + ratio * 0.4).toFixed(3));
    }
    // a poor run (fewer than the floors a trip needs): wait for a stronger party; two in a row: a longer wait
    const poor = gained < CFG.depthsMinFloors ? advCfg('depthsPoor', 0) + 1 : 0;
    advSet('depthsPoor', poor);
    advSet('depthsWait', Date.now() + (poor ? (poor >= 2 ? 6 : 2) : 1) * 3600 * 1000);
    advSet('depthsSig', depthsSig(liveSave()));
  }  // party strength for the Depths: heroes, rarity, levels and worn gear (a change here earns another look)
  const depthsSig = (s) => s.heroes.map((h) => `${h.uid}.${h.rarity}.${h.baseLevel}.${SLOTS.map((k) => h.equipment[k] ? `${h.equipment[k].uid}${h.equipment[k].refine || 0}${h.equipment[k].stars || 0}` : '').join('')}`).join(',')
    + '|' + (s.roster || []).map((h) => `${h.uid}.${h.rarity}.${h.baseLevel}`).join(',');
  async function chores(parts, say) {
    // daily quests: since the Dec 2026 update they start by themselves at midnight and pay as soon as the bar fills
    // (no board, no trip to town). Only a stale day is refreshed; doing them is the Advisor's quest step.
    let s = liveSave();
    if ((setLive('quests') || setOn('chores')) && (!s.board || s.board.day !== dayKey())) { await sendCmd({ type: 'boardRefresh' }); await sleep(400); s = liveSave(); }
    // season pass: free rewards (and premium ones only if the player bought it); chests and eggs wait for the player
    if (setOn('chores') && s.pass && Date.now() - advCfg('passAt', 0) > 3600 * 1000) {
      advSet('passAt', Date.now());
      const n0 = (s.pass.free || []).length + (s.pass.prem || []).length;
      const r = await sendCmd({ type: 'passClaim' });
      const p = liveSave().pass || {}, n = (p.free || []).length + (p.prem || []).length - n0;
      if (!r.error && n > 0) parts.push(`Season pass: ${n} reward(s) claimed`);
    }
    // Forge Wheel (12/15 7 PM game update; your OK, Dec 15): the day's free spin only, never a gold or Souls one (the
    // command says pay: 'free', which the game counts on its own). Town or Camp only; never out of a dungeon. Prizes
    // go to your stock: an egg or hero chest waits for you to open it
    try { await freeSpin(parts); } catch (e) { log('wheel', e); }
    // Mara: collect what sold, then list items nobody can use (every 2 h, when a slot is free)
    const pr = (liveSave().blackMarket || {}).proceeds;
    if (setOn('chores') && pr && (sumOf(pr) > 0 || (Array.isArray(pr) && pr.length))) {
      if (await toTownOrCamp()) {
        const g0 = liveSave().gold, c0 = liveSave().cash || 0;
        const r = await sendCmd({ type: 'bmCollect' });
        if (!r.error) parts.push(`Mara: sales collected (+${(liveSave().gold - g0).toLocaleString('en-US')} gold${liveSave().cash > c0 ? `, +${liveSave().cash - c0} Souls` : ''})`);
      }
    }
    s = liveSave();
    const lim = s.vip ? 10 : 5, used = ((s.blackMarket || {}).listings || []).length;
    if (setOn('sell') && Date.now() - advCfg('sellAt', 0) > CFG.bmEveryH * 3600 * 1000) { // full or not: repricing and swaps need the visit too
      advSet('sellAt', Date.now());
      try { const m = await autoSell(say); if (m) parts.push(m); } catch (e) { parts.push('Selling skipped: ' + gameMsg(e.message)); }
    }
    // everything else a dedicated player does each day
    for (const [name, fn, sw] of [['Ladder fusion', ladderFuse, 'fuse'], ['Pets', petCare, 'fuse'], ['Expeditions', expRun, 'expeditions'], ['Combat setup', combatTune, 'tune'], ['Workshop', workshop, 'workshop'], ['Ascension choice', ascendPicks, 'upkeep'], ['Skill books', skillBooks, 'upkeep'], ['Technique', technique, 'upkeep'], ['Evolution trial', trials, 'upkeep']]) {
      if (!setOn(sw)) continue;
      try { await fn(parts, say); } catch (e) { log(name, e); parts.push(`${name} skipped: ${gameMsg(e.message)}`); }
    }
  }

  // ------------------------------------------------------------ expeditions
  // Bruna, the Scout (Dec 18 update): 1-3 bench heroes go to a beaten map for some hours and come back with XP (always:
  // full with the Hero training focus, 5% otherwise) plus gold or loot. The game's own preview decides everything here:
  // a team goes only where its power reaches the map's recommended power (a sure success), to the map that pays most.
  // Heroes a plan needs stay home: the next party swap, trait carriers, heroes listed for sale, and the 3 spares of
  // each party hero's rarity a fusion of that hero would use (ladder fusions run before this in a check, so what's
  // left of the bench isn't fusable now). Bench heroes can't be equipped (the game equips party heroes only): they go
  // with what they wear. Finished runs are collected (their slot stays taken until then); chests and eggs only land in
  // your stock, unopened.
  function awayHeroes(s) { return ((s && s.expeditions && s.expeditions.runs) || []).flatMap((r) => r.heroes || []); }
  const EXP_FOCUS = { auto: 'Auto', xp: 'Hero training', gold: 'Gold', loot: 'Loot' };
  const expFocus = () => (EXP_FOCUS[lsGet('sfo.expFocus', 'auto')] ? lsGet('sfo.expFocus', 'auto') : 'auto');
  const EXP_TICKET = /^bilhete_expedicao_([1-4])_([1-6])$/, TICKET_PCT = [0, 25, 40, 60, 75, 90, 100];
  const TICKET_FUSE_GOLD = (region, rarity) => [0, 1e5, 4e5, 16e5, 6e6, 2e7][rarity] * [1, 3, 8, 20][region - 1];
  const expReady = () => !!(GAME && GAME.expPrev && GAME.expSlots && GAME.expMissions);
  const expRuns = (s) => (s && s.expeditions && s.expeditions.runs) || [];
  function expDue(s) {
    if (!expReady() || !GAME.expSlots(s)) return false;
    if (expRuns(s).some((r) => r.result)) return true;
    if (GAME.expPts && GAME.expPts(s) > 0 && Date.now() > advCfg('expPostNext', 0)) return true;
    return expRuns(s).length < GAME.expSlots(s) && Date.now() > advCfg('expNext', 0);
  }
  const expTickets = (s) => Object.entries(s.materials || {}).map(([id, n]) => { const m = EXP_TICKET.exec(id); return m && n > 0 ? { id, n, region: +m[1], rarity: +m[2] } : null; }).filter(Boolean);
  async function expRun(parts, say, dry) { // dry: only lists the teams it would send (tests)
    if ((!dry && !setOn('expeditions')) || !expReady()) return;
    let s = liveSave(); if (!s) return;
    const slots = GAME.expSlots(s); if (!slots) return;
    // 1) finished runs: collect (the heroes and their XP are already back; gold, materials, items, chests and eggs wait)
    for (const run of dry ? [] : expRuns(s).filter((r) => r.result)) {
      const res = clone(run.result);
      say('Collecting an expedition…');
      const r = await sendCmd({ type: 'expCollect', id: run.id });
      if (r.error) { parts.push('Expedition not collected: ' + gameMsg(r.error)); continue; }
      const mats = Object.values(res.materials || {}).reduce((a, n) => a + n, 0);
      const bits = [res.xp ? `+${res.xp.toLocaleString('en-US')} XP each` : '', res.gold ? `+${res.gold.toLocaleString('en-US')} gold` : '',
        (res.items || []).length ? `${res.items.length} item${res.items.length === 1 ? '' : 's'}` : '', mats ? `${mats} material${mats === 1 ? '' : 's'}` : '',
        res.chests ? `+${res.chests} hero chest${res.chests === 1 ? '' : 's'}` : '', res.eggs ? `+${res.eggs} pet egg${res.eggs === 1 ? '' : 's'}` : ''].filter(Boolean);
      const waits = expRuns(liveSave()).some((x) => x.id === run.id);
      parts.push(`Expedition ${res.win ? 'back' : 'failed'} from ${mapName(run.mapId)}: ${bits.join(', ') || 'nothing'}${waits ? ' (the bag is full: the rest waits at Bruna)' : ''}`);
    }
    // 2) Outpost points: safety first (lower recommended power: harder, richer maps for the same team), then speed
    // (every reward sooner), then the focus, luck and the rest
    if (!dry && GAME.expPts && GAME.expTracks && GAME.expPts(liveSave()) > 0) {
      const order = ['safety', 'speed', expFocus(), 'luck', ...GAME.expTracks].filter((t, i, a) => GAME.expTracks.includes(t) && a.indexOf(t) === i);
      const got = {};
      for (let k = 0; k < 60 && GAME.expPts(liveSave()) > 0; k++) {
        const post = (liveSave().expeditions || {}).post || {}, tr = order.find((t) => (post[t] || 0) < 10);
        if (!tr) break;
        const r = await sendCmd({ type: 'postSpend', track: tr });
        if (r.error) { advSet('expPostNext', Date.now() + 6 * 3600e3); break; }
        got[tr] = (got[tr] || 0) + 1;
      }
      if (Object.keys(got).length) parts.push('Outpost upgrades: ' + Object.entries(got).map(([t, n]) => `${t} +${n}`).join(', '));
    }
    // 3) free slots: send teams (a dry run plans as if every team were home: a copy of the save)
    s = liveSave();
    if (dry) { s = clone(s); for (const r of expRuns(s)) s.roster.push(...(r.heroes || [])); if (s.expeditions) s.expeditions.runs = []; }
    let free = slots - expRuns(s).length;
    const mode = expFocus(), H = CFG.expHours;
    if (free > 0) {
      const party = new Set(s.heroes.map((h) => h.uid)), carry = carrySet(), forSale = new Set(lsGet('sfo.bmHeroOurs', []).map((e) => e.uid));
      const next = new Set(PARTY && PARTY.finals && PARTY.finals[1] ? (PARTY.finals[1].inc || []).map((h) => h.uid) : []);
      const home = new Set();
      for (const ph of s.heroes) {
        if (ph.rarity >= 6) continue;
        (s.roster || []).filter((h) => h.rarity === ph.rarity && !home.has(h.uid) && !carry.has(h.uid)).sort((a, b) => a.baseLevel - b.baseLevel || a.uid - b.uid).slice(0, 3).forEach((h) => home.add(h.uid));
      }
      const wanted = new Set(PARTY ? PARTY.finals.flatMap((f) => f.inc || []).map((h) => h.uid) : []), guards = new Set(roleGuards());
      // worth leveling: a hero the party planner wants, a tank/healer backup, or one already leveled (someone uses it).
      // The rest of the bench is fusion fodder: XP on it is lost when it's used up (Legendary+ are never XP donors)
      const worth = (h) => wanted.has(h.uid) || guards.has(h.uid) || h.baseLevel >= CFG.expWorthLv;
      let cands = (s.roster || []).filter((h) => !party.has(h.uid) && !carry.has(h.uid) && !forSale.has(h.uid) && !next.has(h.uid) && !home.has(h.uid));
      const missions = GAME.expMissions(s) || [], sent = [];
      // the best sure map for a team (per hero for Hero training, per team for Gold / Loot)
      const bestMap = (uids, focus) => {
        let best = null;
        for (const mapId of missions) {
          let pv; try { pv = GAME.expPrev(dry ? s : liveSave(), { mapId, focus, hours: H, heroUids: uids }); } catch (_) { continue; }
          if (!pv || typeof pv === 'string' || !(pv.r >= 1)) continue; // only a sure success
          const b = pv.base || {}, v = (focus === 'xp' ? b.xp : focus === 'gold' ? b.gold : pv.level) * pv.winShare * (pv.mul ? pv.mul.mul : 1);
          if (Number.isFinite(v) && (!best || v > best.v)) best = { mapId, pv, v };
        }
        return best;
      };
      // Auto: Hero training for teams led by a hero worth leveling first, then Loot (the deepest sure map: the newest
      // items and materials) for the rest. Otherwise the one focus you picked
      const phases = mode === 'auto' ? [['xp', worth], ['loot', () => true]] : [[mode, () => true]];
      const picks = [];
      for (const [focus, leadOk] of phases) {
        // Hero training: heroes the party planner wants leveled first, then your tank/healer backups, then the rarest
        // and highest level. Gold / Loot: the strongest (highest level) first, to reach the richest maps
        const pri = (h) => (focus === 'xp' ? [wanted.has(h.uid) ? 1 : 0, guards.has(h.uid) ? 1 : 0, h.rarity, h.baseLevel] : [h.baseLevel, h.rarity]);
        cands.sort((a, b) => { const p = pri(a), q = pri(b); for (let i = 0; i < p.length; i++) if (p[i] !== q[i]) return q[i] - p[i]; return a.uid - b.uid; });
        while (picks.length < free && cands.some(leadOk)) {
          // a team per lead hero (the first six in line and the three highest levels): the two closest to its level (a
          // team's map is capped by its lowest level), one, or alone. The richest team goes first (Hero training: XP ×
          // the heroes it's worth on; on Auto only heroes worth leveling count), and so on per slot
          const ok = cands.filter(leadOk);
          const leads = [...new Set([...ok.slice(0, 6), ...ok.slice().sort((x, y) => y.baseLevel - x.baseLevel).slice(0, 3)])];
          let pick = null;
          for (const a of leads) {
            const near = cands.filter((x) => x !== a).sort((x, y) => Math.abs(x.baseLevel - a.baseLevel) - Math.abs(y.baseLevel - a.baseLevel) || y.baseLevel - x.baseLevel);
            for (const team of [[a, ...near.slice(0, 2)], [a, ...near.slice(0, 1)], [a]]) {
              const b = bestMap(team.map((h) => h.uid), focus); if (!b) continue;
              const score = focus === 'xp' ? b.v * team.filter((h) => mode !== 'auto' || worth(h)).length : b.v;
              if (!pick || score > pick.score) pick = { team, best: b, score, focus };
            }
          }
          if (!pick) break; // the rest is too weak for every open map: they stay home
          picks.push(pick);
          cands = cands.filter((h) => !pick.team.some((x) => x.uid === h.uid));
        }
      }
      // tickets go to the richest runs of the first focus only (on Auto: Hero training): a run worth less than half the
      // best one (this pass, or the best of the last day while that team is out) goes without, and waits for a richer run
      const tf = phases[0][0], tp = picks.filter((x) => x.focus === tf), top = Math.max(0, ...tp.map((x) => x.score));
      let mem = advCfg('expBest', null); if (mem && mem.f && mem.f !== tf) mem = null;
      const bar = 0.5 * Math.max(top, mem && Date.now() - mem.t < 24 * 3600e3 ? mem.v : 0);
      if (top > 0 && !dry && (!mem || top >= mem.v || Date.now() - mem.t >= 24 * 3600e3)) advSet('expBest', { v: top, t: Date.now(), f: tf });
      for (const pick of picks.sort((x, y) => (y.focus === tf) - (x.focus === tf) || y.score - x.score)) {
        const team = pick.team, uids = team.map((h) => h.uid), best = pick.best, focus = pick.focus;
        // the ticket: the biggest bonus this map takes (its own region or a later one), from the earliest region
        const idx = Math.max(0, Math.round((best.pv.level - 3) / 5)), reg = Math.max(1, Math.min(4, Math.floor(idx / 5) + 1));
        const tk = focus === tf && pick.score >= bar ? expTickets(liveSave()).filter((t) => t.region >= reg).sort((a, b) => b.rarity - a.rarity || a.region - b.region)[0] : null;
        const r = dry ? {} : await sendCmd({ type: 'expSend', mapId: best.mapId, focus, hours: H, heroUids: uids, ...(tk ? { ticket: tk.id } : {}) });
        if (r.error) { parts.push('Expedition not sent: ' + gameMsg(r.error)); break; }
        sent.push(`${team.map((h) => h.name).join(', ')} → ${mapName(best.mapId)} (${EXP_FOCUS[focus]}${tk ? `, ticket +${TICKET_PCT[tk.rarity]}%` : ''})${dry ? ` [L${team.map((h) => h.baseLevel).join('/')}, map Lv ${best.pv.level}, ${Math.round(best.v).toLocaleString('en-US')} ${focus === 'xp' ? 'XP each' : focus}, power ${best.pv.power}/${best.pv.recommended}]` : ''}`);
        free--;
      }
      if (sent.length) parts.push(`Expeditions (${H} h): ${sent.join('; ')}`);
      if (free > 0 && !dry) advSet('expNext', Date.now() + 30 * 60000); // nobody left to send: look again in 30 min
    }
    // 4) tickets beyond what two days of runs can use: three of a kind fuse into one of the next rarity. Using all three
    // always gives more bonus in total than the fused one, so only a surplus fuses
    const cap = slots * Math.ceil(48 / H);
    for (let k = 0; k < (dry ? 0 : 10); k++) {
      const tks = expTickets(liveSave()), total = tks.reduce((a, t) => a + t.n, 0);
      if (total <= cap) break;
      const f = tks.filter((t) => t.n >= 3 && t.rarity < 6).sort((a, b) => a.rarity - b.rarity || a.region - b.region)[0];
      if (!f || liveSave().gold - TICKET_FUSE_GOLD(f.region, f.rarity) < CFG.forgeReserve) break;
      const r = await sendCmd({ type: 'ticketFuse', id: f.id });
      if (r.error) break;
      parts.push(`Expedition tickets: 3 fused into one of the next rarity (more than ${cap} on hand)`);
    }
  }
  /** Home's one-line expedition status. */
  function expLine(s) {
    if (!setOn('expeditions') || !expReady()) return '';
    const n = GAME.expSlots(s); if (!n) return '<dt>Expeditions</dt><dd class="muted">open after the map 5 Boss</dd>';
    const runs = expRuns(s), out = runs.filter((r) => !r.result), soon = out.length ? Math.min(...out.map((r) => r.endAt)) : 0;
    const mins = soon ? Math.max(0, Math.round((soon - Date.now()) / 60000)) : 0;
    return `<dt>Expeditions</dt><dd>${out.length} of ${n} out${soon ? ` · next back in ${mins >= 60 ? Math.floor(mins / 60) + ' h ' : ''}${mins % 60} min` : ''}</dd>`;
  }
  function expBody() {
    const f = expFocus();
    return `<div class="sub"><div class="seg">${Object.entries(EXP_FOCUS).map(([k, l]) => `<button data-expf="${k}" class="${f === k ? 'on' : ''}" aria-pressed="${f === k}">${l}</button>`).join('')}</div>`
      + `<div class="muted small">${f === 'auto' ? `Hero training for teams with a hero worth leveling (one the party planner wants, a tank/healer backup, or Lv ${CFG.expWorthLv}+), Loot for the rest of the bench (fusion fodder, whose XP would be lost).` : f === 'xp' ? 'Each hero gets the full XP. Heroes the party planner wants leveled go first.' : f === 'gold' ? 'Gold from the map; the heroes still get 5% of the XP.' : "Items and the map's materials, and a small chance of a hero chest or pet egg."} Runs of ${CFG.expHours} h, only where the team's power is enough to succeed for sure.</div></div>`;
  }

  const WHEEL_PRIZE = { dust: 'Temper Dust', stones: 'Ascension Stones', egg: 'Pet Egg', skillBook: 'Skill Book', ore: 'Temper Ore', traitSeed: 'Trait Seed', rune: 'Bond Rune', chest: 'Hero Chest', traitScroll: 'Trait Scroll', tome: 'Technique Tome', chestPlus: 'Reinforced Chest', eggPlus: 'Reinforced Egg' };
  async function freeSpin(parts) {
    const s = liveSave();
    if (!advCfg('wheelFree', true) || !s || s.dungeon || advCfg('wheelDay', '') === dayKey()) return;
    if (s.wheel && s.wheel.day === dayKey() && (s.wheel.free || 0) >= 1) { advSet('wheelDay', dayKey()); return; } // taken already (by you)
    if (!(await toTownOrCamp())) return;
    const r = await sendCmd({ type: 'wheelSpin', pay: 'free' });
    if (r.error) { if (/gr[aá]tis de hoje|today/i.test(String(r.error))) advSet('wheelDay', dayKey()); else parts.push('Forge Wheel skipped: ' + gameMsg(r.error)); return; }
    advSet('wheelDay', dayKey());
    const w = r.wheel || {};
    parts.push(`Forge Wheel (free spin): ${w.n || 1}× ${WHEEL_PRIZE[w.prize] || w.prize || 'a prize'}`);
  }
  // ---- the Workshop (Nima): map materials → gear pieces you choose -------------------------------------------
  const MAP_ORDER = () => Object.keys(GAME.MAPS).filter((m) => GAME.MAPS[m].spawns && GAME.MAPS[m].spawns.length && !GAME.MAPS[m].town && !GAME.MAPS[m].dungeon);
  const NOT_MAT = new Set(['minerio_de_refino', 'po_de_forja', 'pedra_de_ascensao', 'pergaminho_de_tecnica', 'tomo_de_tecnica']);
  /** A map's own materials (what its monsters drop, minus the shared forge materials). */
  function mapMats(m) {
    if (GAME.mapRaw && GAME.mapTr) return elevMats(m);
    const set = new Set();
    for (const sp of GAME.MAPS[m].spawns) for (const d of ((GAME.MON[sp.monster] || {}).drops || [])) if (d && d.id && !NOT_MAT.has(d.id) && !/^(bau|ovo|runa|livro)_/.test(d.id)) set.add(d.id);
    return [...set];
  }
  const matCount = (s, ids) => ids.reduce((a, id) => a + ((s.materials || {})[id] || 0), 0);
  /** Team-score gain of each would-be item, counting what the forge can still make of it (as the market check does). */
  async function itemGains(save, items) {
    const roles = loadRoles(), focus = lsGet(LS.focus, 'caca');
    const matIds = new Set(['minerio_de_refino', 'po_de_forja', 'pedra_de_ascensao']);
    for (const m of Object.values(GAME.MON || {})) for (const d of (m.drops || [])) if (d && d.id && !/^(pergaminho|tomo|bau)_/.test(d.id)) matIds.add(d.id);
    const rich = (sv) => ({ ...sv, gold: 1e9, materials: { ...sv.materials, ...Object.fromEntries([...matIds].map((k) => [k, 1e6])) } });
    const base = await optimizeAsync(save, roles, focus), b0 = teamScore(base.after, base.role);
    let fs0 = null; try { const fp0 = planForge(rich(save), roles, focus); fs0 = teamScore(fp0.after, fp0.role); } catch (_) { /* gear only */ }
    const out = [];
    for (const v of items) {
      await sleep(0); // one item at a time, so the game never stalls
      const sv = { ...save, bag: [...save.bag, v] };
      const r = await optimizeAsync(sv, roles, focus, base.refInc), ch = r.changes.find((c) => c.to && c.to.uid === v.uid);
      let g = ch ? teamScore(r.after, r.role) - b0 : -1, hero = ch ? ch.hero : -1;
      if (fs0 != null) {
        try { const fp = planForge(rich(sv), roles, focus), sw = (fp.swaps || []).find((x) => x.uid === v.uid); if (sw && teamScore(fp.after, fp.role) - fs0 > g) { g = teamScore(fp.after, fp.role) - fs0; hero = sw.hero; } } catch (_) { /* gear only */ }
      }
      out.push({ g, hero: hero >= 0 ? save.heroes[hero] : null });
    }
    return out;
  }
  /**
   * Each day: old maps' materials are traded 10:1 for the newest map's, then the day's free Workshop pieces are made
   * from the newest map (the best gear the Workshop makes), always the piece the team gains most from (at its worst
   * roll: Rare, no extra line, before the forge). A piece nobody gains from isn't made: the materials wait.
   * When the day's pieces are done, the Boss Forge (2 boss trophies, more materials, gold and Dust) is tried once a day.
   */
  async function workshop(parts, say, dry) {
    let s = liveSave();
    if (s.dungeon) return;
    const order = MAP_ORDER(), open = order.filter((m) => (s.unlockedMaps || []).includes(m)), front = open[open.length - 1];
    if (!front) return;
    const dc = [550, 1100, 450, 850, 250, 150, 200, 80, 40, 100]; // the game's Workshop cost per map pair
    const costOf = (sv, m) => { const i = order.indexOf(m), c = Math.max(1, dc[Math.min(dc.length - 1, Math.floor(i / 2))]); return Math.ceil(c / (m === front ? Math.min(2, 1 + (sv.stageFails || 0) * 0.1 + (sv.stageStuckHours || 0) * 0.05) : 1)); };
    // the game's list of craftable pieces (worker Nt): the map's region, never a Unique (the Abyss has some since 12/11)
    const piecesOf = (m) => Object.values(GAME.B).filter((d) => d.region === 100 + order.indexOf(m) && !d.unique);
    const lvl = s.heroes.map((h) => h.baseLevel), lead = advCfg('leveling', null);
    // which piece, from which map: the best one a hero can wear now, among the maps whose materials cover it
    // a Rare rolls 2 stat lines (the item class's main stat is 3x as likely), each within the item's range
    const rollsOf = (defId, n, seed) => {
      const d = GAME.B[defId], { min, max } = GAME.tx(defId, 1), prim = d.classId && GAME.F[d.classId] ? GAME.F[d.classId].primary : null;
      const w = AFX.map((x) => (x === prim ? 3 : 1)), W = w.reduce((p, q) => p + q, 0);
      let r = seed >>> 0; const rnd = () => ((r = (r * 1664525 + 1013904223) >>> 0) / 4294967296);
      return Array.from({ length: n }, () => Array.from({ length: 2 }, () => { let x = rnd() * W, k = 0; while (x >= w[k]) x -= w[k++]; return { stat: AFX[k], value: min + Math.floor(rnd() * (max - min + 1)) }; }));
    };
    const pick = async (sv) => {
      const items = [];
      for (const m of open) {
        if (matCount(sv, mapMats(m)) < costOf(sv, m)) continue;
        for (const d of piecesOf(m)) {
          if ((d.reqLevel || 0) > Math.max(...lvl)) continue;
          // screen with the best roll: 2 main-stat lines at the top of the range (every stat, when the item has no class)
          const { max } = GAME.tx(d.id, 1), prim = d.classId && GAME.F[d.classId] ? GAME.F[d.classId].primary : null;
          for (const st of prim ? [prim] : AFX) items.push({ m, d, v: { uid: -900000 - items.length, defId: d.id, rarity: 1, refine: 0, affixes: [{ stat: st, value: max }, { stat: st, value: max }] } });
        }
      }
      if (!items.length) return null;
      const res = await itemGains(sv, items.map((x) => x.v));
      // a hero still leveling fast outgrows a piece within hours: not worth a day's piece
      const fits = (x) => x.hero && !(lead && x.hero.uid === lead.uid) && (x.d.reqLevel || 0) >= x.hero.baseLevel - 15;
      // the biggest gain first, a tie going to the DPS
      const seen = new Set(), top = benefitOrder(items.map((x, i) => ({ ...x, ...res[i] })).filter((x) => x.g > 0 && fits(x)), (x) => x.g, (x) => isDps(x.hero))
        .filter((x) => !seen.has(x.d.id) && seen.add(x.d.id)).slice(0, 6);
      // expected gain over 24 fixed sample rolls; a roll nobody wears is sold, so it counts as 0
      const cands = [];
      for (const x of top) {
        const rolls = rollsOf(x.d.id, 24, 7919 * (x.d.id.length + 31));
        const rr = await itemGains(sv, rolls.map((aff, i) => ({ uid: -800000 - i, defId: x.d.id, rarity: 1, refine: 0, affixes: aff })));
        const ev = rr.reduce((p, q) => p + (q.hero && fits({ ...x, hero: q.hero }) ? Math.max(0, Math.exp(q.g) - 1) : 0), 0) / rr.length;
        if (ev > 0) cands.push({ ...x, ev, g: Math.log(1 + ev) });
      }
      // the biggest expected gain wins, a tie (within 5%) going to the DPS
      return benefitOrder(cands, (x) => x.ev, (x) => isDps(x.hero))[0] || null;
    };    const made = [];
    for (let k = 0; k < 8; k++) {
      s = liveSave();
      // the game's daily Workshop limit (4 today): learned from its first refusal, then never tried past (its toast).
      // A patch may change it: after a game update (another bundle) the old limit is forgotten and learned again (one
      // refusal at most), so a raised limit is used the same day and a lowered one costs a single toast
      const usedW = ((s.daily || {}).used || {}).oficina || 0, capR = advCfg('craftCap', 0);
      const capW = capR && capR.bundle === LOADED_BUNDLE ? capR.n : 0;
      if (advCfg('craftDay', '') === dayKey() || (capW && usedW >= capW) || s.bag.length >= bagCap(s) || (!dry && Date.now() < advCfg('craftNext', 0))) break;
      // choosing scores ~150 rolls (~45 s): the party hunts meanwhile instead of standing at the Camp an earlier errand
      // opened (the town batch brings it back for the next town-only step)
      if (!dry) { say(k ? 'Workshop: choosing the next piece…' : 'Workshop: choosing a piece…'); await huntWhileThinking(60000); }
      const best = await pick(s);
      if (!best || best.g < Math.log(1 + CFG.craftMinGain)) { if (!dry) advSet('craftNext', Date.now() + 6 * 3600 * 1000); break; }
      if (dry) { parts.push({ map: best.m, piece: GAME.B[best.v.defId].name, hero: best.hero.name, ev: +(best.ev * 100).toFixed(2), cost: costOf(s, best.m), have: matCount(s, mapMats(best.m)) }); return; }
      say(`Workshop: making ${GAME.B[best.v.defId].name}…`);
      const cmd = { type: 'craft', mapId: best.m, recipe: 'gear', defId: best.v.defId };
      let r = await sendCmd(cmd);
      if (r.error && /cidade ou no acampamento|town or (?:the |at )?camp/i.test(String(r.error)) && await toTownOrCamp()) r = await sendCmd(cmd); // if the game wants the Camp after all
      if (r.error) {
        if (/hoje|today/i.test(r.error)) { advSet('craftDay', dayKey()); if (usedW > 0) advSet('craftCap', { n: usedW, bundle: LOADED_BUNDLE }); }
        else parts.push('Workshop: ' + gameMsg(r.error));
        break;
      }
      const it = liveSave().bag[liveSave().bag.length - 1];
      made.push(`${it ? itemName(it) : GAME.B[best.v.defId].name} for ${best.hero.name} (+${((Math.exp(best.g) - 1) * 100).toFixed(1)}%)`);
    }
    if (made.length) parts.push(`Workshop: made ${made.join(', ')}; the gear optimizer and forge take it from here`);
    // old maps' materials, once every hero has outgrown that map's pieces: trade them 10:1 for the newest map's
    const frontMats = new Set(mapMats(front)), minLv = Math.min(...lvl);
    let traded = 0;
    for (const m of open.slice(0, -1)) {
      if (piecesOf(m).some((d) => (d.reqLevel || 0) + 15 > minLv)) continue;
      s = liveSave();
      const n = Math.floor(matCount(s, mapMats(m).filter((id) => !frontMats.has(id))) / 10);
      if (n < 1) continue;
      const r = await sendCmd({ type: 'convertMaterials', fromMap: m, n });
      if (!r.error) traded += n;
    }
    if (traded) parts.push(`Workshop: outgrown maps' materials traded for ${traded} ${mapName(front)} material(s)`);
    // the Boss Forge (2 boss trophies + materials, Dust, gold), tried once a day once the Workshop is done for the day
    s = liveSave();
    if (advCfg('craftDay', '') === dayKey() && advCfg('bossForgeDay', '') !== dayKey() && s.bag.length < bagCap(s)) {
      advSet('bossForgeDay', dayKey());
      const best = await pick({ ...s, materials: { ...s.materials, ...Object.fromEntries(mapMats(front).map((id) => [id, 1e6])) } });
      if (best && best.g >= Math.log(1 + CFG.craftMinGain)) {
        const r = await sendCmd({ type: 'bossForge', mapId: best.m, defId: best.v.defId });
        if (!r.error) parts.push(`Boss Forge: made ${r.forged ? itemName(r.forged) : GAME.B[best.v.defId].name} for ${best.hero.name}`);
      }
    }
  }  // the game's bag: items plus one slot per kind of material; 750 slots with VIP, 250 without (more with upgrades)
  const bagCap = (s) => (s.vip ? 750 : 250) - Object.values(s.materials || {}).filter((n) => n > 0).length;

  /** ★ ascension offers waiting for a choice: take the option the team scores best with. */
  async function ascendPicks(parts) {
    const s = liveSave(), all = [...s.bag, ...s.heroes.flatMap((h) => Object.values(h.equipment || {}))].filter((i) => i && i.ascendOffer);
    const roles = loadRoles(), focus = lsGet(LS.focus, 'caca');
    // the game takes the choice only in town or at the Camp (an item with an offer pending can't be transferred meanwhile)
    if (all.length && !(await toTownOrCamp())) return;
    for (const it of all) {
      const opts = it.ascendOffer.options || [];
      const score = opts.map((o) => {
        const sv = clone(s), x = [...sv.bag, ...sv.heroes.flatMap((h) => Object.values(h.equipment || {}))].find((i) => i && i.uid === it.uid);
        (x.effects = x.effects || []).push({ ...o, asc: it.ascendOffer.star }); delete x.ascendOffer;
        const r = optimize(sv, roles, focus); return teamScore(r.after, r.role);
      });
      const k = score.indexOf(Math.max(...score));
      const r = await sendCmd({ type: 'ascendPick', uid: it.uid, index: Math.max(0, k) });
      if (!r.error) parts.push(`★ choice on ${itemName(it)}: ${opts[k] && (opts[k].name || opts[k].desc || opts[k].id) || 'option ' + (k + 1)}`);
    }
  }

  /** Skill books: each goes to the skill that raises the simulated XP/h most (no more wipes). */
  async function skillBooks(parts, say) {
    for (let k = 0; k < 10; k++) {
      const s = liveSave();
      if (!((s.materials || {}).pergaminho_de_tecnica > 0) || s.dungeon) return;
      const pick = await simTurn(() => bookPlanNow(say));
      if (!pick || pick.gain < CFG.bookMinGain) return; // nothing worth a book right now: keep it for later
      const r = await sendCmd({ type: 'useSkillBook', heroUid: pick.uid, skillId: pick.id });
      if (r.error) { parts.push('Skill book: ' + gameMsg(r.error)); return; }
      parts.push(`Skill book: ${pick.name}'s ${pick.skill} (+${(pick.gain * 100).toFixed(1)}% XP/h)`);
    }
  }
  async function bookPlanNow(say) {
    const sim = await loadSim();
    const save = clone(liveSave()), map = save.lastHuntMap || save.mapId;
    if (!GAME.MAPS[map] || GAME.MAPS[map].town || GAME.MAPS[map].dungeon) return null;
    const { SK, jn } = GAME, roles = loadRoles();
    const opt = { map, stage: save.stage || 1, pts: Object.fromEntries(save.heroes.map((h) => [h.uid, { ...(h.skillPts || {}) }])), tacs: null };
    const FAST = Array.from({ length: CFG.farmFastSeeds }, (_, i) => 2000 + i * 7919), FULL = Array.from({ length: CFG.farmSeeds }, (_, i) => 2000 + i * 7919);
    const cands = [];
    for (const h of save.heroes) {
      if (!upOk(h, roles) || h.rarity < CFG.bookMinRarity) continue; // books stay on the hero: only keepers get them
      for (const id of jn(h)) if (SK[id] && SK[id].maxLevel > 1 && ((h.skillBooks || {})[id] || 0) < 10) cands.push({ uid: h.uid, id, name: h.name, skill: SK[id].name || id });
    }
    if (!cands.length) return null;
    const run = async (c, seeds) => {
      const sv = clone(save);
      if (c) { const h = sv.heroes.find((x) => x.uid === c.uid); (h.skillBooks = h.skillBooks || {})[c.id] = ((h.skillBooks || {})[c.id] || 0) + 1; }
      await sim.setSave(sv); return (await sim.farmMany([opt], seeds, CFG.farmSeconds))[0];
    };
    say('Skill book: testing each skill…');
    const b0 = await run(null, FAST), fast = [];
    for (const c of cands) fast.push({ c, r: await run(c, FAST) });
    // the biggest gain, a tie going to the DPS
    const dpsC = (c) => isDps(save.heroes.find((h) => h.uid === c.uid), roles);
    const top = benefitOrder(fast.filter((x) => (x.r.wipes || 0) <= (b0.wipes || 0)), (x) => x.r.xph, (x) => dpsC(x.c)).slice(0, 2);
    if (!top.length) return null;
    const bF = await run(null, FULL); let best = null;
    for (const t of top) { const r = await run(t.c, FULL); if ((r.wipes || 0) <= (bF.wipes || 0) && (!best || beats(r.xph, dpsC(t.c), best.r.xph, dpsC(best.c)))) best = { c: t.c, r }; }
    return best ? { ...best.c, gain: bF.xph > 0 ? best.r.xph / bF.xph - 1 : 0 } : null;
  }

  /** Technique tomes: one rank at a time, cheapest first, to the party's heroes. */
  // ------------------------------------------------------------ combat setup: skills equipped, party order, tactics
  // Everything a tryhard sets by hand, tested in the combat simulator on the hunting spot: which 3 active + 2 passive
  // skills each hero brings, the party's order, and each hero's fine tactics (stance, skill order, heal thresholds,
  // emergency mode). Your Boss/Adds choice stays. A change is applied only when it hunts 2%+ faster with no more
  // wipes AND wins at least as many boss fights (a tank holding the boss is never traded for speed).
  const isPassive = (id) => GAME.SK[id] && GAME.SK[id].kind === 'passive';
  const isHealSk = (id) => GAME.SK[id] && ['heal', 'groupheal', 'selfheal'].includes(GAME.SK[id].kind);
  const equippedOf = (h) => {
    const all = GAME.jn(h).filter((x) => GAME.SK[x]);
    const pool = h.equippedSkills ? all.filter((x) => h.equippedSkills.includes(x)) : all;
    const a = pool.filter((x) => !isPassive(x)).slice(0, 3), p = pool.filter(isPassive).slice(0, 2);
    return all.filter((x) => a.includes(x) || p.includes(x));
  };
  const choose = (arr, k) => { const out = []; const rec = (i, acc) => { if (acc.length === k) { out.push(acc); return; } for (let j = i; j < arr.length; j++) rec(j + 1, [...acc, arr[j]]); }; rec(0, []); return out; };
  const perms = (arr) => arr.length <= 1 ? [arr] : arr.flatMap((x, i) => perms([...arr.slice(0, i), ...arr.slice(i + 1)]).map((p) => [x, ...p]));
  async function combatTune(parts, say) {
    const s0 = liveSave();
    if (!s0 || s0.dungeon || !GAME || !GAME.jn) return;
    const map = s0.lastHuntMap || s0.mapId;
    if (!map || !GAME.MAPS[map] || GAME.MAPS[map].town || GAME.MAPS[map].dungeon) return;
    const sig = JSON.stringify([map, s0.stage, tacPick(), s0.heroes.map((h) => [h.uid, h.baseLevel, h.rarity, GAME.jn(h).length, !!h.evolved])]);
    if (advCfg('tuneSig', '') === sig && Date.now() < advCfg('tuneAt', 0) + CFG.tuneEverySec * 1000) return;
    const plan = await simTurn(() => combatTuneNow(map, say));
    advSet('tuneSig', sig); advSet('tuneAt', Date.now());
    if (!plan || !plan.changes.length) return;
    // the party may have changed while simulating
    const live = liveSave();
    if (live.heroes.map((h) => h.uid).sort().join() !== plan.uids.slice().sort().join()) return;
    const errs = [];
    for (const h of live.heroes) {
      const want = plan.eq[h.uid]; if (!want) continue;
      const have = equippedOf(h);
      for (const id of have.filter((x) => !want.includes(x))) { const r = await sendCmd({ type: 'equipSkill', heroUid: h.uid, skillId: id, on: false }); if (r.error) errs.push(gameMsg(r.error)); await sleep(150); }
      for (const id of want.filter((x) => !have.includes(x))) { const r = await sendCmd({ type: 'equipSkill', heroUid: h.uid, skillId: id, on: true }); if (r.error) errs.push(gameMsg(r.error)); await sleep(150); }
    }
    if (plan.order.join() !== liveSave().heroes.map((h) => h.uid).join()) { const r = await sendCmd({ type: 'reorderParty', uids: plan.order }); if (r.error) errs.push(gameMsg(r.error)); await sleep(150); }
    for (const h of liveSave().heroes) {
      const tt = plan.tacs[h.uid]; if (!tt || JSON.stringify(tt) === JSON.stringify(plan.tacs0[h.uid])) continue;
      const r = await sendCmd({ type: 'setTactics', heroUid: h.uid, tactics: tt }); if (r.error) errs.push(`${h.name}: ${gameMsg(r.error)}`); await sleep(150);
    }
    PARTY = null; ADV_PARTY_SIG = '';
    parts.push(`Combat setup: ${plan.changes.join(', ')} (+${(plan.gain * 100).toFixed(1)}% XP/h, boss wins ${plan.boss0} → ${plan.boss1})` + (errs.length ? ` · ${[...new Set(errs)].join(' · ')}` : ''));
  }
  async function combatTuneNow(map, say) {
    await loadGame(() => {});
    const sim = await loadSim();
    const save = JSON.parse(JSON.stringify(liveSave()));
    const roles = loadRoles(), secs = CFG.farmSeconds, mode = tacPick();
    const stage = save.stage && save.lastHuntMap === map ? save.stage : 1;
    const FAST = Array.from({ length: CFG.farmFastSeeds }, (_, i) => 2000 + i * 7919);
    const FULL = Array.from({ length: CFG.farmSeeds }, (_, i) => 2000 + i * 7919);
    const BOSS = Array.from({ length: 10 }, (_, i) => 7000 + i * 104729);
    await sim.setSave(save);
    const pts = Object.fromEntries(save.heroes.map((h) => [h.uid, { ...(h.skillPts || {}) }]));
    const tacOf = (h) => (mode !== 'meu' && tacTarget(h, mode, roles)) || fullTactics(h);
    const cur = { eq: Object.fromEntries(save.heroes.map((h) => [h.uid, equippedOf(h)])), order: save.heroes.map((h) => h.uid), tacs: Object.fromEntries(save.heroes.map((h) => [h.uid, tacOf(h)])) };
    const tacs0 = JSON.parse(JSON.stringify(cur.tacs));
    const fixOrder = (t, eq) => { const act = eq.filter((x) => !isPassive(x)); const o = (t.skillOrder || []).filter((x) => act.includes(x)); return { ...t, skillOrder: [...o, ...act.filter((x) => !o.includes(x))], healAt: Object.fromEntries(Object.entries(t.healAt || {}).filter(([k]) => eq.includes(k))) }; };
    const opt = (c) => ({ map, stage, pts, tacs: c.tacs, mods: { eq: c.eq, order: c.order } });
    const score = (r) => (r.wipes ? -1e12 * r.wipes : 0) + r.xph;
    const pickBest = async (label, cands, best, bestR) => {
      if (!cands.length) return [best, bestR];
      const r1 = await eta(say, `Combat setup: ${label} (${cands.length} options)…`, 'farm', cands.length * FAST.length, () => sim.farmMany(cands.map(opt), FAST, secs));
      const top = cands.map((c, i) => ({ c, r: r1[i] })).sort((a, b) => score(b.r) - score(a.r)).slice(0, 2);
      const r2 = await eta(say, `Combat setup: ${label}, checking the best ${top.length}`, 'farm', top.length * FULL.length, () => sim.farmMany(top.map((x) => opt(x.c)), FULL, secs));
      for (let i = 0; i < top.length; i++) if (r2[i].wipes <= bestR.wipes && r2[i].xph > bestR.xph * (1 + CFG.tuneMinGain / 2)) { best = top[i].c; bestR = r2[i]; }
      return [best, bestR];
    };
    const base = (await sim.farmMany([opt(cur)], FULL, secs))[0];
    let best = cur, bestR = base;
    // 1) skills equipped, hero by hero (3 actives + 2 passives out of what each hero has)
    for (const h of save.heroes) {
      const all = GAME.jn(h).filter((x) => GAME.SK[x]);
      const act = all.filter((x) => !isPassive(x)), pas = all.filter(isPassive);
      const aSets = act.length > 3 ? choose(act, 3) : [act], pSets = pas.length > 2 ? choose(pas, 2) : [pas];
      if (aSets.length * pSets.length <= 1) continue;
      const cands = [];
      for (const a of aSets) for (const p of pSets) {
        const eq = all.filter((x) => a.includes(x) || p.includes(x));
        if (eq.join() === best.eq[h.uid].join()) continue;
        cands.push({ ...best, eq: { ...best.eq, [h.uid]: eq }, tacs: { ...best.tacs, [h.uid]: fixOrder(best.tacs[h.uid], eq) } });
      }
      [best, bestR] = await pickBest(`${h.name}'s skills`, cands.slice(0, 24), best, bestR);
    }
    // 2) party order
    if (save.heroes.length > 1) [best, bestR] = await pickBest('party order', perms(best.order).filter((o) => o.join() !== best.order.join()).map((o) => ({ ...best, order: o })), best, bestR);
    // 3) fine tactics, hero by hero: stance, skill order, heal thresholds, emergency mode
    for (const h of save.heroes) {
      if (roleOf(h, roles) === 'off') continue;
      const t = best.tacs[h.uid], eq = best.eq[h.uid], act = eq.filter((x) => !isPassive(x));
      const vs = [];
      for (const st of ['default', 'distance']) if (st !== t.stance) vs.push({ ...t, stance: st });
      for (const o of perms(t.skillOrder || act)) if (o.join() !== (t.skillOrder || []).join()) vs.push({ ...t, skillOrder: o });
      for (const id of eq.filter(isHealSk)) for (const v of [40, 55, 70, 85]) if ((t.healAt || {})[id] !== v) vs.push({ ...t, healAt: { ...(t.healAt || {}), [id]: v } });
      vs.push({ ...t, emergency: !t.emergency });
      for (const c of [20, 35, 50]) if (t.emergency && t.critical !== c) vs.push({ ...t, critical: c });
      [best, bestR] = await pickBest(`${h.name}'s tactics`, vs.map((x) => ({ ...best, tacs: { ...best.tacs, [h.uid]: x } })), best, bestR);
    }
    const gain = base.xph ? bestR.xph / base.xph - 1 : 0;
    if (best === cur || gain < CFG.tuneMinGain || bestR.wipes > base.wipes) return null;
    // 4) bosses: never fewer wins than now
    say('Combat setup: checking the boss fight…');
    const withSetup = (c) => { const s = JSON.parse(JSON.stringify(save)); for (const h of s.heroes) { h.equippedSkills = c.eq[h.uid]; h.tactics = c.tacs[h.uid]; } s.heroes = c.order.map((u) => s.heroes.find((h) => h.uid === u)); return s; };
    await sim.setSave(withSetup(cur)); const b0 = await sim.run(map, pts, BOSS, 5);
    await sim.setSave(withSetup(best)); const b1 = await sim.run(map, pts, BOSS, 5);
    await sim.setSave(save);
    if (b1.wins < b0.wins) { log('combat setup: faster hunting but fewer boss wins, kept as is', b0.wins, b1.wins); return null; }
    const changes = [];
    for (const h of save.heroes) {
      if (best.eq[h.uid].join() !== cur.eq[h.uid].join()) changes.push(`${h.name}'s skills (${best.eq[h.uid].filter((x) => !cur.eq[h.uid].includes(x)).map(skName).join(', ')} in)`);
      if (JSON.stringify(best.tacs[h.uid]) !== JSON.stringify(cur.tacs[h.uid])) changes.push(`${h.name}'s tactics`);
    }
    if (best.order.join() !== cur.order.join()) changes.push('party order ' + best.order.map((u) => save.heroes.find((h) => h.uid === u).name).join(' → '));
    return { changes: changes.map((x) => x.replace(/<[^>]+>/g, '')), eq: best.eq, order: best.order, tacs: best.tacs, tacs0, gain, uids: cur.order, boss0: `${b0.wins}/${b0.runs}`, boss1: `${b1.wins}/${b1.runs}` };
  }  async function technique(parts) {
    for (let k = 0; k < 10; k++) {
      const s = liveSave();
      if (!((s.materials || {}).tomo_de_tecnica > 0)) return;
      // unmeasured, so a tie: the DPS first (cheapest rank first among them), then the others
      const h = s.heroes.filter((x) => upOk(x) && x.rarity >= CFG.bookMinRarity && (x.technique || 0) < 5).sort((a, b) => isDps(b) - isDps(a) || (a.technique || 0) - (b.technique || 0) || b.rarity - a.rarity)[0];
      if (!h) return;
      const r = await sendCmd({ type: 'trainTechnique', heroUid: h.uid });
      if (r.error) return;
      parts.push(`Technique: ${h.name} rank ${(h.technique || 0) + 1}`);
    }
  }

  /** Evolution trial: a party hero at level 35 with the subclass fragment fights its echo, and evolves on a win. */
  async function trials(parts, say) {
    const s = liveSave();
    if (s.dungeon || s.heroes.length < 3) return;
    for (const h of [...s.heroes].sort((a, b) => isDps(b) - isDps(a))) { // unmeasured, so a tie: DPS first
      if (h.evolved || h.baseLevel < 35 || Date.now() < advCfg('trial' + h.uid, 0)) continue;
      // the fragment is read from the save (fragmento_<subclass>), so a new one is used on the very next pass
      if (h.subclassId && !(((s.materials || {})['fragmento_' + h.subclassId] || 0) > 0)) continue;
      // a rarer, unevolved copy of the same subclass that the look-ahead is bringing in keeps the fragment: it replaces
      // this hero, and fragments drop rarely. Only while that swap is planned (DPS first can bench it for a long time,
      // and then the fragment's power is worth more now)
      const heir = FUTURE && FUTURE.pick && FUTURE.until > Date.now() && FUTURE.pick.f.inc.map((x) => (s.roster || []).find((r) => r.uid === x.uid))
        .find((x) => x && x.subclassId === h.subclassId && (x.rarity || 0) > (h.rarity || 0) && !x.evolved);
      if (heir) continue;
      if (typeof waitBossClear === 'function') await waitBossClear(say); // a nearly-spawned stage boss first
      let r = await sendCmd({ type: 'startTrial', heroUid: h.uid });
      if (r.error && /cidade|acampamento|town|camp/i.test(r.error) && (await toTownOrCamp())) r = await sendCmd({ type: 'startTrial', heroUid: h.uid });
      advSet('trial' + h.uid, Date.now() + (r.error ? (h.subclassId ? 1 : 12) : 1) * 3600 * 1000);
      if (r.error) { if (!/fragmento|fragment/i.test(r.error)) parts.push(`Trial (${h.name}): ${gameMsg(r.error)}`); continue; }
      say(`Evolution trial: ${h.name}…`);
      await waitUntil(() => !liveSave().dungeon, 1800);
      const ev = (liveSave().heroes.find((x) => x.uid === h.uid) || {}).evolved;
      parts.push(ev ? `${h.name} evolved!` : `${h.name}'s evolution trial lost; trying again in an hour`);
      if (ev) { PARTY = null; ADV_PARTY_SIG = ''; }
      return;
    }
  }
  /**
   * Keeps Mara's window full of the most valuable things to sell. Lists Rare+ items no character can equip (plus the
   * cleanup's junk, via extra) at the Sell tab's estimated prices; what the optimizer listed and didn't sell in
   * CFG.bmRepriceH hours is listed again CFG.bmRepriceX cheaper (CFG.bmRepriceMax times, then it goes back to the bag
   * for the shop or Dust); and with the window full, a candidate worth CFG.bmSwapX x the cheapest listing of ours takes
   * its slot (the cheaper one goes back to the bag). Values compare across currencies at the game's own ratio.
   */
  const bmVal = (price, cur) => price * (cur === 'souls' ? CFG.soulGold : 1);
  /** Heroes you approved for sale one by one (never chosen by the optimizer): each keeps its listing price until a day
   *  passes unsold (then 10% lower, but not under the cheapest other hero of the same rarity listed, so it settles at the
   *  going price for that rarity) or a hero as good (same subclass and rarity, evolved alike, at least its level) is
   *  listed cheaper (then just under it); never under the floor you approved. Put in the party: the sale stops. */
  async function heroSell(S, listings, done, now, say) {
    let ho = lsGet('sfo.bmHeroOurs', []); if (!ho.length) return;
    const mine = new Set(listings().map((l) => l.id));
    const offs = (bmOffers() || []).filter((o) => o.hero && o.currency === 'souls' && !mine.has(o.id));
    const asGood = (o, h) => o.rarity === h.rarity && o.subclassId === h.subclassId && !!o.evolved === !!h.evolved && (o.baseLevel || 1) >= (h.baseLevel || 1);
    const keep = [];
    for (const e of ho) {
      const s = liveSave(), l = listings().find((x) => x.hero && x.hero.uid === e.uid);
      const inRoster = (s.roster || []).find((h) => h.uid === e.uid);
      if (!l && !inRoster) { if (!(s.heroes || []).some((h) => h.uid === e.uid)) done.push(`${e.name} sold`); continue; } // sold, or you put it in the party
      const h = l ? l.hero : inRoster, cheap = offs.filter((o) => asGood(o.hero, h)).map((o) => o.price);
      const c = cheap.length ? Math.min(...cheap) : null, price = l ? l.price : e.price;
      const stale = l ? now - (l.listedAt || now) >= CFG.bmRepriceH * 3600e3 || (l.expiresAt && now >= l.expiresAt) : true;
      const peers = offs.filter((o) => o.hero.rarity === h.rarity).map((o) => o.price), peer = peers.length ? Math.min(...peers) : null;
      let np = c != null && c < price ? Math.floor(c * 0.95) : stale ? (peer != null && price <= peer ? price : Math.max(Math.round(price * CFG.fragStep), peer || 0)) : price;
      np = Math.max(e.floor, np);
      if (l && np === price && !(l.expiresAt && now >= l.expiresAt)) { keep.push(e); continue; } // at the floor (or not due): left as it is
      if (l) { const r = await S.getState().send({ type: 'bmCancel', id: l.id }); await sleep(500); if (r && r.error) { keep.push(e); continue; } }
      say(`Listing ${e.name} at Mara…`);
      const r = await S.getState().send({ type: 'bmList', heroUid: e.uid, price: np, currency: 'souls' });
      await sleep(600);
      if (r && r.error) { done.push(`${e.name} not listed: ${gameMsg(r.error)}`); keep.push({ ...e, price: np }); continue; }
      done.push(`${e.name} for ${np.toLocaleString('en-US')} Souls`);
      keep.push({ ...e, price: np });
    }
    lsSet('sfo.bmHeroOurs', keep);
  }
  /** Lists one hero you approved (debug/console only): name, start price and floor in Souls. */
  async function heroListOnce(name, price, floor) {
    const s = liveSave(), h = (s.roster || []).find((x) => x.name === name);
    if (!h) return 'not in storage (heroes in the party are never listed)';
    if (!(await bmOpen())) return 'Mara not open';
    let r; try { r = await store().getState().send({ type: 'bmList', heroUid: h.uid, price, currency: 'souls' }); await sleep(600); }
    finally { try { await bmClose(true); } catch (_) { /* carry on */ } }
    if (r && r.error) return gameMsg(r.error);
    lsSet('sfo.bmHeroOurs', [...lsGet('sfo.bmHeroOurs', []).filter((e) => e.uid !== h.uid), { uid: h.uid, name, price, floor, at: Date.now() }]);
    return 'listed';
  }
  async function fragSell(S, listings, done, now, say) {
    let fo = lsGet('sfo.bmFragOurs', []);
    const offs = (bmOffers() || []).filter((o) => o.material && o.currency === 'souls');
    const unitOf = (x) => x.price / Math.max(1, (x.material && x.material.n) || 1);
    const cheapest = (id) => { const u = offs.filter((o) => o.material.id === id).map(unitOf); return u.length ? Math.min(...u) : null; };
    const again = []; // { id, n, unit }
    for (const l of listings().filter((x) => x.material && fo.some((f) => f.id === x.id))) {
      const c = cheapest(l.material.id), unit = unitOf(l);
      const stale = now - (l.listedAt || now) >= CFG.bmRepriceH * 3600e3 || (l.expiresAt && now >= l.expiresAt);
      if (!(c != null && c < unit) && !stale) continue;
      const res = await S.getState().send({ type: 'bmCancel', id: l.id });
      await sleep(500);
      if (res && res.error) continue;
      const np = c != null && c < unit ? Math.floor(c * 0.95) : Math.round(unit * CFG.fragStep);
      again.push({ id: l.material.id, n: l.material.n || 1, unit: Math.max(CFG.fragRef, np) });
    }
    // new ones: spare here, and none of your other accounts is missing them (trading on but their needs unknown:
    // nothing is listed). Trading between accounts off: every spare one is sold
    let fresh = [];
    const solo = !advCfg('mailSwap', false), parts = solo ? [] : FRAG_PARTNERS;
    if (parts && parts.every((b) => now - (b.at || 0) < 6 * 3600e3)) {
      const FS = await fragState(liveSave()) || {};
      for (const [id, x] of Object.entries(FS)) {
        const left = x.spare - parts.reduce((a, b) => a + ((b.want || {})[id] || 0), 0) - again.filter((g) => g.id === id).reduce((a, g) => a + g.n, 0);
        if (left > 0) { const c = cheapest(id); fresh.push({ id, n: left, unit: c != null ? Math.max(CFG.fragRef, Math.floor(c * 0.95)) : CFG.fragRef * CFG.fragStartX }); }
      }
    }
    const lim = liveSave().vip ? 10 : 5;
    for (const g of [...again, ...fresh]) {
      for (let k = 0; k < g.n && listings().length < lim; k++) { // one fragment a listing (a single price each)
        if ((((liveSave().materials || {})[g.id]) || 0) < 1) break;
        say(`Listing a ${fragName(g.id)} at Mara…`);
        const res = await S.getState().send({ type: 'bmList', material: g.id, n: 1, price: Math.round(g.unit), currency: 'souls' });
        await sleep(600);
        if (res && res.error) { done.push(`${fragName(g.id)} not listed: ${gameMsg(res.error)}`); break; }
        const mine = listings().filter((l) => l.material && l.material.id === g.id && !fo.some((f) => f.id === l.id)).sort((a, b) => b.id - a.id)[0];
        if (mine) fo.push({ id: mine.id });
        done.push(`${fragName(g.id)} for ${Math.round(g.unit).toLocaleString('en-US')} Souls`);
      }
    }
    const live = new Set(listings().map((l) => l.id));
    lsSet('sfo.bmFragOurs', fo.filter((f) => live.has(f.id)).slice(-30));
  }
  async function autoSell(say, extra = [], out = {}, stay = false) {
    if (!(await bmOpen())) return '';
    const S = store(), done = [], now = Date.now();
    const ours = new Set(lsGet('sfo.bmOurs', [])), rp = lsGet('sfo.bmReprice', {});
    const markUnsold = (uid) => lsSet('sfo.bmUnsold', [...bmUnsold(), uid].slice(-300));
    const listings = () => ((liveSave().blackMarket || {}).listings || []);
    try {
      await sleep(1200);
      // 1) stale listings: ours after CFG.bmRepriceH hours (repriced below), anyone's once expired (back to the bag)
      const again = new Map(); // uid -> lower price, same currency
      let back = 0, gone = 0;
      const offs = bmOffers() || [];
      for (const l of listings().filter((x) => x.item && !x.hero && ((ours.has(x.item.uid) && now - (x.listedAt || now) >= CFG.bmRepriceH * 3600e3) || (x.expiresAt && now >= x.expiresAt) || rareCut(x, offs) != null))) {
        const cut = rareCut(l, offs);
        const res = await S.getState().send({ type: 'bmCancel', id: l.id });
        await sleep(500);
        if (res && res.error) continue;
        const uid = l.item.uid, n = (rp[uid] && rp[uid].n) || 0;
        if (cut != null) { again.set(uid, { price: Math.max(1, Math.round(cut * 0.95)), cur: l.currency }); back++; continue; } // just under the identical one
        // Epic+ or expensive: small steps (and more of them), so a valuable piece isn't given away
        const dear = l.item.rarity >= CFG.bmDearRarity || bmVal(l.price, l.currency) >= CFG.bmDearGold;
        // Immortal+ (started high): 10% a day for as long as it takes; the reference value below is the floor
        const rareIt = !!CFG.bmRareStart[l.item.rarity];
        const step = rareIt ? CFG.bmRareStep : dear ? CFG.bmRepriceXDear : CFG.bmRepriceX, max = rareIt ? Infinity : dear ? CFG.bmRepriceMaxDear : CFG.bmRepriceMax;
        if (ours.has(uid) && n < max) { again.set(uid, { price: Math.round(l.price * step), cur: l.currency }); rp[uid] = { n: n + 1 }; back++; }
        else { markUnsold(uid); delete rp[uid]; ours.delete(uid); gone++; }
      }
      if (back) done.push(`${plural(back, 'listing')} repriced lower`);
      if (gone) done.push(`${plural(gone, 'unsold item')} taken back`);
      const plan = await sellPlan(say, [...extra, ...again.keys()], true);
      for (const r of plan.rows) {
        const a = again.get(r.uid);
        if (a && r.est[a.cur]) { r.cur = a.cur; r.price = Math.max(r.est[a.cur].floor || 0, Math.min(r.est[a.cur].price, a.price)); }
        r.v = bmVal(r.price, r.cur);
      }
      // 1b) class fragments (your rule, Dec 16): ours are relisted 10% lower after a day unsold, or just under an identical
      // fragment listed cheaper as soon as one shows up; never under the game's value
      try { await fragSell(S, listings, done, now, say); } catch (e) { log('fragment sale', e); }
      try { await heroSell(S, listings, done, now, say); } catch (e) { log('hero sale', e); }
      // 2) most valuable first; once the window is full, each one must beat the cheapest listing of ours by bmSwapX
      let free = Math.max(0, (liveSave().vip ? 10 : 5) - listings().length), swapped = 0;
      const cheapest = () => listings().filter((l) => l.item && ours.has(l.item.uid)).sort((x, y) => bmVal(x.price, x.currency) - bmVal(y.price, y.currency))[0];
      for (const r of plan.rows.sort((x, y) => y.v - x.v)) {
        if (!liveSave().bag.some((x) => x.uid === r.uid)) continue;
        if (free <= 0) {
          const low = cheapest();
          if (!low || r.v < CFG.bmSwapX * bmVal(low.price, low.currency)) break; // the rest are worth even less
          const res = await S.getState().send({ type: 'bmCancel', id: low.id });
          await sleep(500);
          if (res && res.error) break;
          ours.delete(low.item.uid); free++; swapped++;
        }
        const e = r.est[r.cur], price = Math.max(e.lo, Math.min(e.hi, Math.round(r.price)));
        const res = await S.getState().send({ type: 'bmList', uid: r.uid, price, currency: r.cur });
        await sleep(600);
        if (res && res.error) continue;
        free--; ours.add(r.uid); out.listed = (out.listed || 0) + 1;
        done.push(`${itemName(r.it).replace(/<[^>]+>/g, '')} for ${price.toLocaleString('en-US')} ${r.cur === 'souls' ? 'Souls' : 'gold'}`);
      }
      if (swapped) done.push(`${plural(swapped, 'cheaper listing')} swapped out`);
    } finally {
      // what's ours: only what is still listed (sold or taken back drops out); bounded
      const live = new Set(listings().filter((l) => l.item).map((l) => l.item.uid));
      lsSet('sfo.bmOurs', [...ours].filter((u) => live.has(u)).slice(-50));
      lsSet('sfo.bmReprice', Object.fromEntries(Object.entries(rp).filter(([u]) => live.has(+u) || live.has(u)).slice(-50)));
      await sleep(800);
      // stay: the cleanup still has work at the Camp, so only Mara's window closes
      try { if (stay) { const x = document.querySelector('.npc-close'); if (x) x.click(); } else await bmClose(true); } catch (_) { /* carry on */ }
    }
    return done.length ? `Mara: ${done.join(', ')}` : '';
  }
  // ------------------------------------------------------------ growth: fusion, traits, level transfer
  const RARITY = (r) => (GAME && GAME.Ne && GAME.Ne[r] ? tr(GAME.Ne[r]) : `rarity ${r}`);
  const EL_NAME = { fogo: 'Fire', gelo: 'Ice', raio: 'Lightning', veneno: 'Poison', sombra: 'Shadow', luz: 'Light', terra: 'Earth', agua: 'Water', vento: 'Wind', arcano: 'Arcane', fisico: 'Physical', sangue: 'Blood' };
  const traitName = (t) => { const d = t && GAME.TRAITS && GAME.TRAITS[t.id]; return d ? tr(d.name).replace('{el}', EL_NAME[t.el] || t.el || 'Element') : (t ? t.id : '—'); };
  const petName = (p) => { const d = p && GAME.SPECIES && GAME.SPECIES[p.speciesId]; return d ? tr(d.name) : 'pet'; };
  const runes = (save) => (save.materials || {}).runa_de_vinculo || 0;
  // Skill Books and Technique ranks a hero carries (they're lost if the hero is sacrificed): such heroes go last
  const invested = (h) => Object.values(h.skillBooks || {}).reduce((a, b) => a + b, 0) + (h.technique || 0);
  // The rarest tier Bond Runes are spent on: each tier up, a failure costs ~6-7x more, so runes go to the rarest tier the
  // account can fuse at or is one hero/pet short of (CFG.runeHoldAt), never below CFG.runeMinRarity's result. It moves
  // up on its own as the roster grows, and back down when that tier is fused away.
  function runeTier(save) {
    let t = CFG.runeMinRarity - 1;
    for (const list of [[...(save.heroes || []), ...(save.roster || [])], save.pets || []]) {
      const c = {};
      for (const x of list) if (x.rarity < 6) c[x.rarity] = (c[x.rarity] || 0) + 1;
      for (const [r, n] of Object.entries(c)) if (n >= CFG.runeHoldAt && +r > t) t = +r;
    }
    return t;
  }
  // your rule (Dec 17): Bond Runes follow the strongest party (the party, minus a hero there only to level). Runes go to
  // fusions at the party's lowest rarity and up; once that is Immortal or rarer, every fusion below it runs raw, with no
  // runes. All Immortal: Legendaries fuse raw, runes wait for Immortal -> Arcane. All Arcane: Immortals fuse raw too,
  // runes only for Arcane -> Divine. (A rune saves ~0.7 Legendary on Legendary -> Immortal but ~16 Legendaries' worth on
  // Immortal -> Arcane.) If a less rare hero simulates better and joins the party, it moves back down on its own
  const partyMin = (save) => { const lv = advCfg('leveling', null), hs = (save.heroes || []).filter((h) => !lv || h.uid !== lv.uid);
    return hs.length ? Math.min(...hs.map((h) => h.rarity || 0)) : 0; };
  const legRaw = (save) => partyMin(save) > CFG.runeOnlyRarity; // Legendary fusions run raw
  const noRunes = (save, r) => { const m = partyMin(save); return m > CFG.runeOnlyRarity && r < m; }; // no runes spent here
  const rawOk = (save, r) => r < CFG.runeOnlyRarity || noRunes(save, r); // may run without runes
  const scrolls = (save) => (save.materials || {}).pergaminho_de_traco || 0;
  /** Heroes never offered for sacrifice: the party planner's finalists, plus every hero with a use here or on the
   *  maps ahead (heroUses). */
  // the best tank and the best healer (rarity, then level) are never used up: bosses need them even when the
  // hunt doesn't, and losing the last one can't be undone
  const roleGuards = () => {
    const s = liveSave(); if (!s) return [];
    const roles = loadRoles(), all = [...s.heroes, ...(s.roster || [])], out = [];
    for (const role of ['tank', 'heal']) {
      const of = all.filter((h) => roleOf(h, roles) === role);
      // the rarest (the long-term one) AND the highest level (the one ready today): a Lv 40 Common tank is worth
      // more right now than a Lv 1 Epic one
      const rare = of.slice().sort((a, b) => b.rarity - a.rarity || b.baseLevel - a.baseLevel)[0];
      const lvl = of.slice().sort((a, b) => b.baseLevel - a.baseLevel || b.rarity - a.rarity)[0];
      for (const b of [rare, lvl]) if (b && !out.includes(b.uid)) out.push(b.uid);
    }
    return out;
  };
  // heroes who played in the party lately are never used up (fusion fodder or XP donor): they're leveled, geared and
  // were good enough to play, so they may well be needed again (a swap is undone easily, a sacrifice never)
  const SEEN_KEY = 'sfo.partySeen', EVER_KEY = 'sfo.partyEver';
  let SEEN_AT = 0, SEEN_SIG = '';
  function partySeenTick(s) {
    const sig = s.heroes.map((h) => h.uid).sort().join(',');
    if (sig === SEEN_SIG && Date.now() - SEEN_AT < 10 * 60000) return; // party unchanged: a write every 10 min at most
    SEEN_SIG = sig; SEEN_AT = Date.now();
    const m = lsGet(SEEN_KEY, {}), cut = Date.now() - 7 * 24 * 3600 * 1000;
    for (const k of Object.keys(m)) if (m[k] < cut) delete m[k];
    for (const h of s.heroes) m[h.uid] = Date.now();
    lsSet(SEEN_KEY, m);
    // every hero who has ever played in the party (never expires; heroes no longer owned drop out): the cleanup keeps
    // their best gear ready for when they come back (your call, Dec 14)
    const own = new Set([...s.heroes, ...(s.roster || []), ...awayHeroes(s)].map((h) => h.uid)); // on an expedition = still yours
    const ever = new Set(lsGet(EVER_KEY, []).filter((u) => own.has(u)));
    for (const k of Object.keys(m)) if (own.has(+k)) ever.add(+k);
    for (const k of (lsGet('sfOtim.undo', null) || {}).party || []) if (own.has(k)) ever.add(k); // the lineup a swap replaced
    for (const h of s.heroes) ever.add(h.uid);
    lsSet(EVER_KEY, [...ever]);
  }
  const everParty = () => new Set(lsGet(EVER_KEY, []));
  const recentParty = () => {
    const m = lsGet(SEEN_KEY, {}), cut = Date.now() - CFG.recentPartyH * 3600 * 1000, s = liveSave(), out = new Set();
    for (const [k, t] of Object.entries(m)) if (t >= cut) out.add(+k);
    // before this was tracked: the lineup the last swap replaced (the Undo snapshot) counts too
    const u = lsGet('sfOtim.undo', null);
    if (u && u.t >= cut) for (const k of u.party || []) out.add(k);
    for (const h of s ? s.heroes : []) out.add(h.uid);
    return out;
  };
  // the planner's picks: only the best-ranked copy of each subclass (finals come best first). The game never lets two of
  // one subclass into the party, so a second copy the planner also listed (two Lv 1 Soul Reapers scoring alike) can
  // never be used and stays fodder like any spare
  const plannerKeep = () => {
    if (!PARTY) return [];
    const s = liveSave(), all = s ? [...s.heroes, ...(s.roster || [])] : [], bySub = new Map();
    for (const f of PARTY.finals) for (const h of f.inc) {
      const x = all.find((o) => o.uid === h.uid), k = x && x.subclassId ? x.subclassId : 'uid' + h.uid;
      if (!bySub.has(k)) bySub.set(k, h.uid);
    }
    return [...bySub.values()];
  };
  // your test (Dec 19, your account only, no switch in the panel): the Swordsman's Glacial Draw simulates 2-3x ahead
  // of every other class, so one Swordsman is fused up to Immortal and then levels in the party, as a real test of the
  // sims. On while advCfg swordPush.on; the chosen copy (rarest, then highest level) is never fodder or an XP donor
  const SWP_SUB = 'lamina_do_ocaso', SWP_RAR = 4;
  const pushFocus = (s = liveSave()) => {
    const P0 = advCfg('swordPush', null); if (!P0 || !P0.on || !s) return null;
    const all = [...s.heroes, ...(s.roster || [])];
    let h = P0.uid != null ? all.find((x) => x.uid === P0.uid && x.subclassId === SWP_SUB) : null;
    if (!h) {
      h = all.filter((x) => x.subclassId === SWP_SUB).sort((a, b) => b.rarity - a.rarity || b.baseLevel - a.baseLevel)[0] || null;
      if (h) advSet('swordPush', { ...P0, uid: h.uid, name: h.name });
    }
    return h;
  };
  const keepUids = () => { const pf = pushFocus(); return new Set([...plannerKeep(), ...usesKeep(), ...roleGuards(), ...recentParty(), ...(pf ? [pf.uid] : [])]); };
  // who the last "who has a use" answer protects. It may be older than the roster (it's kept across restarts and
  // fusions don't wait for a new one): any hero it didn't judge, or whose rarity changed since, counts as useful
  function usesKeep() {
    const s = liveSave(), out = new Set(USES ? USES.set : []);
    const seen = USES && USES.judged ? USES.judged : null;
    for (const h of s ? [...s.heroes, ...(s.roster || [])] : []) if (!seen || seen[h.uid] !== h.rarity) out.add(h.uid);
    return out;
  }
  /**
   * Who has a use: each map's monsters bring their own elements, so a hero who's weak here can be the best pick on
   * the next map. Every lineup is scored (gear re-fitted, the gear optimizer's team score, which counts the map's
   * elements) on the current map and the next CFG.usesMaps maps, CFG.futureLevels levels ahead. Any hero in a
   * lineup within CFG.usesMargin of that map's best has a use and is never sacrificed (XP donor or fusion fodder).
   * Also useful: a lineup within the same margin of the best simulated XP/h there (real combat, no more wipes).
   * Runs only when the heroes change (about 10-30 s per map).
   */
  // the answer is saved, so a restart (an update, a reboot) reuses it instead of redoing the whole step
  // tied to how the step works (USES_V, raised only when its rules change) and its settings, not to every script update
  const USES_V = 2, usesCfgKey = () => [USES_V, CFG.usesMaps, CFG.usesMargin, CFG.futureLevels, CFG.usesComfyBoss].join('/');
  let USES = (() => {
    const u = lsGet('sfo.uses', null);
    return u && (u.v === usesCfgKey() || ['3.82.0', '3.83.0', '3.84.0'].includes(u.v)) ? { ...u, set: new Set(u.set) } : null; // (answers saved by 3.82-3.84 use the same rules)
  })();
  async function heroUses(say) {
    const live = liveSave();
    // keyed to what this step really uses: every hero is simulated at least CFG.futureLevels above the party's median
    // level, so a level-up below that changes nothing here (it used to redo the whole step on every level-up)
    const lv0 = live.heroes.map((h) => h.baseLevel).sort((a, b) => a - b), L2s = lv0[Math.floor((lv0.length - 1) / 2)] + CFG.futureLevels;
    const hs = (h) => [h.uid, h.rarity, Math.max(h.baseLevel, L2s), (h.traits || []).map((x) => x.id || x).join('+')].join('.');
    const sig = [L2s, live.lastHuntMap || live.mapId, live.heroes.map(hs).join(','), (live.roster || []).map(hs).join(',')].join('|');
    if (USES && USES.sig === sig) return USES;
    const order = Object.keys(GAME.MAPS).filter((m) => GAME.MAPS[m].spawns && GAME.MAPS[m].spawns.length && !GAME.MAPS[m].town && !GAME.MAPS[m].dungeon);
    const open = huntMaps(live), front = open[open.length - 1], i = Math.max(0, order.indexOf(front));
    const maps = [...new Set([live.lastHuntMap || live.mapId, ...order.slice(i, i + 1 + CFG.usesMaps)])].filter((m) => GAME.MAPS[m]);
    const lv = live.heroes.map((h) => h.baseLevel).sort((a, b) => a - b), L2 = lv[Math.floor((lv.length - 1) / 2)] + CFG.futureLevels;
    const set = new Set(live.heroes.map((h) => h.uid)), why = {};
    const judged = Object.fromEntries([...live.heroes, ...(live.roster || [])].map((h) => [h.uid, h.rarity]));
    const done = [];
    for (let mi = 0; mi < maps.length; mi++) {
      const m = maps[mi], head = `Who's useful · ${mapName(m)} ${mi + 1}/${maps.length}`;
      say(head, mi / maps.length);
      const s = clone(live); s.mapId = m; s.lastHuntMap = m;
      s.heroes.forEach((h) => { if (h.baseLevel < L2) { h.baseLevel = L2; h.baseXp = 0; } });
      const P = await planParty(s, loadRoles(), lsGet(LS.focus, 'caca'), { keepRoles: lsGet('sfOtim.partyKeepRoles', true), equalWeapon: lsGet(LS.autoForge, false) },
        (t, f) => say(head, (mi + (f || 0)) / maps.length, String(t).replace(/…/g, '')));
      // useful by either measure: the fast team score, or the real combat check (hunts on that map)
      const top = Math.max(...P.ranked.map((r) => r.t));
      const hunted = P.finals.filter((f) => f.hunt), bestX = Math.max(0, ...hunted.map((f) => f.hunt.xph));
      const minW = Math.min(...hunted.map((f) => f.hunt.wipes));
      const ok = P.finals.filter((f) => f.t >= top - CFG.usesMargin || (f.hunt && f.hunt.wipes <= minW && f.hunt.xph >= bestX * (1 - CFG.usesMargin)));
      for (const f of ok) for (const h of f.vs.heroes) { set.add(h.uid); (why[h.uid] = why[h.uid] || new Set()).add(mapName(m)); }
      done.push(m);
      // your rule: a map ahead that even the best lineup (CFG.futureLevels levels up) can't beat comfortably (no wipes,
      // the stage boss won 8 times in 10) ends the look-ahead: the maps after it are further still
      const comfy = hunted.some((f) => f.hunt.wipes === 0 && f.boss && f.boss.runs && f.boss.wins / f.boss.runs >= CFG.usesComfyBoss);
      if (m !== (live.lastHuntMap || live.mapId) && hunted.length && !comfy) break;
    }
    USES = { sig, set, maps: done.map(mapName), why: Object.fromEntries(Object.entries(why).map(([u, v]) => [u, [...v]])), at: Date.now(), judged, v: usesCfgKey() };
    lsSet('sfo.uses', { ...USES, set: [...set] });
    return USES;
  }

  /**
   * Trait carriers. A fusion can pass a partner's trait to the main hero, but partners must share the main's rarity,
   * so a Common with a great trait (Hasty, say) only helps once it reaches the party's rarity. Such a hero is never
   * fodder or an XP donor; the ladder uses it as the main (the main keeps its traits) until it reaches that rarity,
   * then the party's fusion can inherit the trait. "Great" is measured, not guessed: the trait put on the party hero
   * where it helps most, in place of that hero's weakest trait, must add CFG.traitKeepGain to the team score.
   */
  let CARRY = null;
  const CARRY_TIERS = new Set(['raro', 'epico', 'peculiar', 'dourado']);
  async function traitCarriers() {
    const live = liveSave();
    if (!live || !GAME.TRAITS) return CARRY = { set: new Set(), why: {} };
    const sig = advSig(live).split('|').slice(0, 2).join('|');
    if (CARRY && CARRY.sig === sig) return CARRY;
    const base = teamValue(live), memo = new Map(), best = new Map();
    const party = new Set(live.heroes.map((h) => h.uid));
    for (const r of live.roster || []) {
      if (party.has(r.uid)) continue;
      for (const tt of r.traits || []) {
        const def = GAME.TRAITS[tt.id];
        if (!def || !CARRY_TIERS.has(def.tier)) continue;
        const key = tt.id + '|' + (def.element === 'own' ? '' : tt.el || '');
        if (!memo.has(key)) {
          let g = 0, on = null;
          for (const h of live.heroes) for (const [slot, cur] of (h.traits || []).entries()) {
            if (cur.id === tt.id) continue;
            const sv = clone(live); sv.heroes.find((x) => x.uid === h.uid).traits[slot] = def.element === 'own' ? { id: tt.id, el: h.element } : clone(tt);
            let v = 0; try { v = teamValue(sv) - base; } catch (_) { /* skip */ }
            if (v > g) { g = v; on = h.name; }
            await yieldNow(); // one gear fit at a time: a whole trait (every hero × slot) froze the page for up to ~0.7 s
          }
          memo.set(key, { g, on });
        }
        const m = memo.get(key);
        if (m.g < CFG.traitKeepGain) continue;
        const prev = best.get(key);
        if (!prev || r.rarity > prev.r.rarity || (r.rarity === prev.r.rarity && r.baseLevel > prev.r.baseLevel)) best.set(key, { r, tt, ...m });
      }
    }
    const list = [...best.values()].sort((a, b) => b.g - a.g).slice(0, CFG.traitKeepMax);
    const old = CARRY ? CARRY.set : new Set();
    CARRY = { sig, set: new Set(list.map((x) => x.r.uid)), on: Object.fromEntries(list.map((x) => [x.r.uid, x.on])), why: Object.fromEntries(list.map((x) => [x.r.uid, `${traitName(x.tt)}: +${gainPct(x.g).toFixed(1)}% on ${x.on}`])),
      fresh: list.filter((x) => !old.has(x.r.uid) && !(advCfg('carrySaid', []) || []).includes(x.r.uid)).map((x) => `${x.r.name} (${traitName(x.tt)}, +${gainPct(x.g).toFixed(1)}% on ${x.on})`) };
    return CARRY;
  }
  const carrySet = () => (CARRY ? CARRY.set : new Set());

  // the game's own odds: base chance plus the pity built by failed fusions at that tier (Legendary up)
  const heroOdds = (save, r) => Math.min(1, (GAME.fuseHero[r] || 0) + ((GAME.fusePity || [])[r] || 0) * Math.max(0, ((save.fusionFails || [])[r]) || 0));
  function planGrow(sv) {
    const save = sv || liveSave(); // sv: a what-if save (tests)
    if (!GAME.fuseHero || !GAME.heroPartners || !GAME.fuseCost) return { at: Date.now(), heroes: [], pets: [], xfer: [], traits: null, unsupported: true };
    const base = teamValue(save);
    const keep = keepUids();
    const out = { at: Date.now(), base, heroes: [], pets: [], xfer: [], traits: null };
    // hero fusion: party heroes go up one rarity (keeps level, gear, traits, pet)
    for (const h of save.heroes) {
      if (h.rarity >= 6) continue;
      // a last-of-its-subclass Legendary+ with no use and nothing invested counts too (spareLast): it's only ever used
      // in a protected fusion, the twin rule picks the partners second
      // a hero kept for a trait joins only the fusion of the hero its trait is for (it's inherited there: your rule)
      const forH = (p) => !carrySet().has(p.uid) || ((CARRY && CARRY.on) || {})[p.uid] === h.name;
      const pool = GAME.heroPartners(save, h).filter((p) => !keep.has(p.uid) && forH(p) && (hasTwin(save, p, new Set([h.uid])) || spareLast(p))).sort((a, b) => spareLast(a) - spareLast(b) || carrySet().has(a.uid) - carrySet().has(b.uid) || invested(a) - invested(b));
      if (pool.length < 3) { out.heroes.push({ uid: h.uid, name: h.name, rarity: h.rarity, need: 3 - pool.length }); continue; }
      const up = clone(save); up.heroes.find((x) => x.uid === h.uid).rarity++;
      const gain = teamValue(up) - base;
      // trait inheritance: the sacrificed heroes' traits that help most, as many as the game allows (picked one at a
      // time by simulated team gain). They carry over even when an unprotected fusion fails; a failed protected one
      // keeps everything as it was, traits included.
      const inheritOf = (sv, pick) => { const hh = sv.heroes.find((x) => x.uid === h.uid); pick.forEach((q) => {
        const d = pool.find((x) => x.uid === q.fromUid), tt = d.traits[q.index], def = GAME.TRAITS && GAME.TRAITS[tt.id];
        hh.traits[q.slot] = def && def.element === 'own' ? { id: tt.id, el: h.element } : clone(tt); }); return sv; };
      let best = { partners: pool.slice(0, 3), pick: [], tGain: 0 };
      if (GAME.inherit && (h.traits || []).length) {
        let max = 1; try { max = Math.max(1, +GAME.inheritMax(h) || 1); } catch (_) { /* one */ }
        for (let k = 0; k < Math.min(max, h.traits.length); k++) {
          let step = null;
          for (const donor of pool) {
            const donors = new Set([...best.pick.map((q) => q.fromUid), donor.uid]);
            if (donors.size > 3) continue;
            const partners = [...pool.filter((x) => donors.has(x.uid)), ...pool.filter((x) => !donors.has(x.uid))].slice(0, 3);
            (donor.traits || []).forEach((_, index) => h.traits.forEach((__, slot) => {
              if (best.pick.some((q) => q.slot === slot)) return;
              const pick = [...best.pick, { fromUid: donor.uid, index, slot }];
              try { if (GAME.inherit(save, h, partners, pick)) return; } catch (_) { return; } // the game says it doesn't fit
              const g = teamValue(inheritOf(clone(save), pick)) - base;
              if (g > (step ? step.tGain : best.tGain) + 1e-9) step = { partners, pick, tGain: g };
            }));
          }
          if (!step || step.tGain - best.tGain <= CFG.traitMinGain) break;
          best = step;
        }
      }
      const p = heroOdds(save, h.rarity), cost = GAME.fuseCost(h.rarity), need = h.rarity + 1;
      const tGain = best.tGain > CFG.traitMinGain ? best.tGain : 0;
      // runes keep the partners when the rarity roll fails, but a failed protected fusion also drops the traits:
      // skip them only when the traits are the point (worth >= fuseMinGain on their own)
      const protect = runes(save) >= need && !noRunes(save, h.rarity) && (h.rarity >= CFG.runeOnlyRarity // Legendary+ partners: always protected
        || (tGain < CFG.fuseMinGain && h.rarity >= runeTier(save))); // runes only for the rarest tier in reach
      const ev = p * gain + (protect ? p : 1) * tGain;
      const traitTxt = tGain ? best.pick.map((q) => { const d = pool.find((x) => x.uid === q.fromUid);
        return `${traitName(d.traits[q.index])} (from ${d.name}) replaces ${traitName(h.traits[q.slot])}`; }).join(', ') : '';
      out.heroes.push({ uid: h.uid, name: h.name, rarity: h.rarity, chance: p, cost, gain, tGain, ev, protect, runesNeed: need,
        partners: best.partners.map((x) => ({ uid: x.uid, name: x.name, lv: x.baseLevel })), inherit: tGain ? best.pick : [], traitTxt });
    }
    // pet fusion: the pets your party carries
    if (GAME.petPartners && GAME.fusePet) {
      for (const h of save.heroes) {
        const pet = (save.pets || []).find((x) => x.uid === h.petUid);
        if (!pet || pet.rarity >= 6) continue;
        const pool = GAME.petPartners(save, pet);
        if (pool.length < 3) { out.pets.push({ uid: pet.uid, name: petName(pet), owner: h.name, rarity: pet.rarity, need: 3 - pool.length }); continue; }
        const up = clone(save); up.pets.find((x) => x.uid === pet.uid).rarity++;
        const gain = teamValue(up) - base;
        const p = GAME.fusePet[pet.rarity] || 0, need = pet.rarity + 1;
        out.pets.push({ uid: pet.uid, name: petName(pet), owner: h.name, rarity: pet.rarity, chance: p, cost: GAME.fuseCost(pet.rarity), gain, ev: p * gain,
          protect: runes(save) >= need && pet.rarity >= runeTier(save), runesNeed: need, partners: pool.slice(0, 3).map((x) => ({ uid: x.uid, name: petName(x) })) });
      }
    }
    // level transfer: stored heroes worth leveling (from the party planner) get XP from heroes nobody needs
    if (GAME.xferResult && GAME.xferCost && GAME.xferCheck) {
      // stored heroes the planner wants, plus the hero now leveling in the party
      const lev = advCfg('leveling', null);
      const pf = pushFocus(save); // the Swordsman test's copy, once Immortal, takes spare heroes' training too
      const wanted = [...(PARTY ? PARTY.finals.filter((f) => f.sims.length).flatMap((f) => f.inc) : []), ...(lev ? [{ uid: lev.uid }] : []), ...(pf && pf.rarity >= SWP_RAR ? [{ uid: pf.uid }] : [])];
      const recvs = [...new Set(wanted.map((x) => x.uid))].map((u) => (save.roster || []).find((r) => r.uid === u) || save.heroes.find((r) => r.uid === u)).filter(Boolean);
      // a donor is used up (only 30% of its XP arrives), so only one whose option you'd still have: another hero
      // of the same subclass (same element and kit) at least as rare stays in the roster
      const all = [...save.heroes, ...(save.roster || [])];
      const redundant = (d, recv) => all.some((o) => o.uid !== recv.uid && replaces(o, d));
      for (const recv of recvs) {
        let bestX = null;
        for (const donor of save.roster || []) {
          if (donor.uid === recv.uid || keep.has(donor.uid) || carrySet().has(donor.uid) || !redundant(donor, recv) || donor.baseLevel < 5 || donor.rarity > recv.rarity || donor.rarity >= CFG.runeOnlyRarity) continue;
          let res; try { if (GAME.xferCheck(save, donor, recv)) continue; res = GAME.xferResult(donor, recv); } catch (_) { continue; }
          if (res && res.gained >= 1 && (!bestX || res.level > bestX.level)) bestX = { donor: { uid: donor.uid, name: donor.name, lv: donor.baseLevel }, level: res.level, gold: GAME.xferCost(donor) };
        }
        out.xfer.push({ recv: { uid: recv.uid, name: recv.name, lv: recv.baseLevel }, best: bestX });
      }
    }
    // traits: the party trait that matters least is the one worth rerolling with a scroll
    if (scrolls(save) > 0) {
      let weak = null;
      // the trait that matters least, a tie going to the DPS's trait
      save.heroes.filter((h) => upOk(h)).forEach((h) => (h.traits || []).forEach((tt, slot) => {
        const sv = clone(save); sv.heroes.find((x) => x.uid === h.uid).traits.splice(slot, 1);
        const loss = base - teamValue(sv), d = isDps(h);
        if (!weak || beats(-loss, d, -weak.loss, weak.d)) weak = { uid: h.uid, name: h.name, slot, trait: tt, loss, d };
      }));
      out.traits = weak ? { ...weak, scrolls: scrolls(save) } : null;
    }
    return out;
  }
  // worth it: the expected gain is big enough, and either the odds are fair, runes protect it, or the inherited
  // traits alone are worth it (they arrive win or lose)
  // your rule (Dec 14): a fusion Bond Runes protect loses nobody when the roll fails (only the runes and the gold), so it's
  // judged by its gain if it succeeds; an unprotected one by chance × gain, since a failure costs the sacrifices.
  // Which fusion goes first is still the biggest expected gain (chance × gain), so scarce runes go where they pay most
  // your rule (Dec 16): a party hero has priority over fodder. When every partner is a Lv 1 hero with nothing invested, a
  // failed roll loses only fodder that's easy to get again (and the game hands back a hero and raises the next try's
  // odds), so it's judged by its gain if it succeeds, like a protected one
  const cheapParts = (f) => !!(f.partners && f.partners.length && f.partners.every((p) => (p.baseLevel || 1) <= 1 && !invested(p)));
  const fuseWorthGain = (f) => (f.protect || cheapParts(f) ? (f.gain || 0) + (f.tGain || 0) : f.ev);
  const fuseWorth = (f, save) => !f.need && f.partners && fuseWorthGain(f) >= CFG.fuseMinGain && (rawOk(save, f.rarity) || f.protect)
    && (f.protect || f.chance >= CFG.fuseAutoMinChance || (f.tGain || 0) >= CFG.fuseMinGain) && save.gold - f.cost >= CFG.forgeReserve;
  async function toTownOrCamp() {
    if (store().getState().atCamp || isTownNow()) return true;
    return ensureCamp(); // the Camp with VIP, otherwise a walk to town (and back afterwards)
  }
  /**
   * Last check before a hero is used up (fusion partner or level-transfer donor), whatever rule asked for it:
   * never the best tank or healer, never the last tank or healer, never a trait carrier or a hero with a use on the
   * next maps. A fusion or transfer can't be undone, so this check stands on its own.
   */
  // a hero is spare only while another of the same subclass, at least as rare, stays (main and other partners aside)
  // …and only a twin that's ready to take over counts: at most CFG.levelGap levels below. A Lv 1 Legendary doesn't replace
  // a Lv 39 Epic: leveling it costs a day or more of party XP, and a level transfer keeps only 30% of what's given away.
  const replaces = (o, h) => o.uid !== h.uid && o.subclassId === h.subclassId && o.rarity >= h.rarity && o.baseLevel >= h.baseLevel - CFG.levelGap;
  const hasTwin = (s, h, skip) => [...s.heroes, ...(s.roster || [])].some((o) => !skip.has(o.uid) && replaces(o, h));
  // your rule (Dec 13): the last of a subclass may still be a partner when it's Legendary+ (so only ever in a fusion
  // Bond Runes protect: a failed roll keeps it, it's used up only when the fusion succeeds), Lv 1 with nothing invested,
  // and the "who has a use" check judged it at this rarity and found no use for it. Never a trait carrier
  // …and (Dec 15) a Lv 1 Epic too, with no Bond Runes needed: Epics are easy to get or fuse up again if the class turns
  // out good. Its trait must not help the current lineup (trait carriers stay)
  const spareLast = (h) => ((h.rarity || 0) >= CFG.runeOnlyRarity || h.rarity === 2) && (h.baseLevel || 1) <= 1 && !invested(h)
    && !!(USES && USES.judged && USES.judged[h.uid] === h.rarity && !USES.set.has(h.uid)) && !carrySet().has(h.uid);
  function consumeGuard(uids, runeProtected = false, heirs = new Set()) {
    const s = liveSave(), roles = loadRoles(), all = [...s.heroes, ...(s.roster || [])];
    const guard = new Set(roleGuards()), carry = carrySet(), uses = usesKeep(), recent = recentParty();
    const forSale = new Set(lsGet('sfo.bmHeroOurs', []).map((e) => e.uid)); // approved for sale: back in storage only between listings
    for (const uid of uids) {
      const h = all.find((x) => x.uid === uid); if (!h) continue;
      const role = roleOf(h, roles);
      if (forSale.has(uid)) throw new Error(`kept ${h.name}: you approved them for sale at Mara`);
      if (guard.has(uid)) throw new Error(`kept ${h.name}: your best ${role === 'tank' ? 'tank' : 'healer'}`);
      if (recent.has(uid)) throw new Error(`kept ${h.name}: played in the party in the last ${CFG.recentPartyH} h`);
      if ((role === 'tank' || role === 'heal') && all.filter((x) => roleOf(x, roles) === role && !uids.includes(x.uid)).length === 0) throw new Error(`kept ${h.name}: your last ${role === 'tank' ? 'tank' : 'healer'}`);
      if (!all.some((o) => !uids.includes(o.uid) && replaces(o, h)) && !((runeProtected || rawOk(s, h.rarity)) && spareLast(h))) {
        const far = all.some((o) => !uids.includes(o.uid) && o.uid !== h.uid && o.subclassId === h.subclassId && o.rarity >= h.rarity);
        throw new Error(far ? `kept ${h.name} (Lv ${h.baseLevel}): every other ${RARITY(h.rarity)}+ of their class is more than ${CFG.levelGap} levels lower` : `kept ${h.name}: the last ${RARITY(h.rarity)}+ of their class`);
      }
      if (carry.has(uid) && !heirs.has(uid)) throw new Error(`kept ${h.name}: kept for a trait`); // unless its trait is inherited here
      if (uses.has(uid)) throw new Error(`kept ${h.name}: useful on ${((USES.why || {})[uid] || ['a coming map']).join(', ')}`);
    }
  }
  const pctTxt = (c) => (Number.isFinite(c) ? `${Math.round(c * 100)}% ` : ''); // 'missed the 35% roll', or 'missed the roll'
  async function doFuse(kind, f, status) {
    if (kind === 'hero') consumeGuard(f.partners.map((p) => p.uid), !!f.protect && f.rarity >= CFG.runeOnlyRarity, new Set((f.inherit || []).map((q) => q.fromUid)));
    if (kind === 'hero' && !rawOk(liveSave(), f.rarity) && !f.protect) throw new Error(`kept ${f.name}'s partners: ${RARITY(f.rarity)} heroes are only fused with Bond Runes (${f.rarity + 1} needed)`);
    if (!(await toTownOrCamp())) throw new Error("couldn't reach the town or the Camp");
    status(`Fusing ${f.name}…`);
    const cmd = kind === 'hero'
      ? { type: 'fuseHeroes', mainUid: f.uid, partnerUids: f.partners.map((p) => p.uid), inherit: f.inherit || [], protect: !!f.protect }
      : { type: 'fusePets', mainUid: f.uid, partnerUids: f.partners.map((p) => p.uid), protect: !!f.protect };
    const r = await sendCmd(cmd);
    if (r.error) throw new Error(r.error);
    const res = kind === 'hero' ? r.fusion : r.petFusion;
    const ok = res && res.success;
    const used = kind === 'hero' && !(res && res.protected) ? ` (used up: ${f.partners.map((p) => p.name).join(', ')})` : '';
    const msg = `Fusion${used ? '' : ''}: ${f.name} ${ok ? `→ ${RARITY(f.rarity + 1)}` : res && res.protected ? `missed the ${pctTxt(f.chance)}roll (the Bond Runes kept the partners)` : `missed the ${pctTxt(f.chance)}roll`}${f.traitTxt && (ok || !f.protect) ? ` · ${f.traitTxt}` : ''}`;
    forgeLogAdd(msg + used); notify(msg);
    LAST_SIG = '';
    return msg;
  }
  /**
   * The ladder: stored heroes nobody uses (no strong lineup on this map or the next ones wants them) are fused in
   * fours of the same rarity, so commons become rares, rares become Epics… which later feed the main heroes'
   * fusions. The highest-level one is kept as the main. Never above the party's highest rarity. Bond Runes only when
   * the result would be Epic+ and the runes left still cover the party's next fusion.
   */
  /**
   * Move speed, measured. A party that kills in one or two hits spends much of the hunt walking to the next monster,
   * so speed is worth XP/h; how much depends on the account (kill speed, melee or ranged heroes, map). The game's own
   * hunt sims measure it: each party hero in turn moves +100% faster (Light Feet ×10, nothing else changed), and the
   * XP/h it adds over the log of its speed ratio is that hero's worth. Melee and ranged heroes are averaged apart
   * (melee ones walk into contact). teamScore then counts worth × ln(move) per hero in the same log units as damage,
   * so gear, traits and pets only trade damage for speed when the speed adds more XP/h than the lost damage costs.
   * Noise (8 hunts of 15 min each, the same seeds for every variant) below 1% XP/h counts as nothing.
   * Re-measured when the party, map or stage changes, or after 12 h.
   */
  const moveSig = (s) => [s.heroes.map((h) => h.uid).sort().join('.'), s.lastHuntMap, s.stage].join('|');
  async function calibrateMove(say, force) {
    const s = liveSave();
    if (!s || s.heroes.length < 3 || s.dungeon || !GAME.X5 || (GAME.TRAITS && !GAME.TRAITS.pes_leves)) return null;
    // measurements are kept per party and spot (the last 8): a quest detour or a leveling trip and the way back reuse them
    const cache = lsGet(MOVE_CACHE_KEY, {}), hit = cache[moveSig(s)];
    if (!force && hit && Date.now() - hit.at < 12 * 3600 * 1000) {
      if (!MOVE_E || MOVE_E.sig !== hit.sig) { const was = MOVE_E; MOVE_E = hit; lsSet(MOVE_KEY, MOVE_E); if (!was || Math.abs(was.melee - hit.melee) > 0.02 || Math.abs(was.ranged - hit.ranged) > 0.02) LAST_SIG = ''; }
      return null;
    }
    const seeds = Array.from({ length: 8 }, (_, i) => 2000 + i * 7919), secs = 900;
    const opt = { map: s.lastHuntMap, stage: s.stage || 1, pts: Object.fromEntries(s.heroes.map((h) => [h.uid, { ...(h.skillPts || {}) }])), tacs: null };
    const sim = await loadSim();
    const runOn = async (sv) => { await sim.setSave(sv); return (await sim.farmMany([opt], seeds, secs))[0]; };
    const base = clone(s); base.dungeon = null;
    const fast = s.heroes.map((_, i) => { const sv = clone(base); const h = sv.heroes[i]; h.traits = [...(h.traits || []), ...Array.from({ length: 10 }, () => ({ id: 'pes_leves' }))]; return sv; });
    const rs = await simTurn(() => eta(say, 'Measuring what move speed is worth while hunting…', 'farm', (1 + fast.length) * seeds.length,
      async () => { const out = [await runOn(base)]; for (const v of fast) out.push(await runOn(v)); await sim.setSave(liveSave()); return out; }));
    const b = rs[0];
    if (!b || !(b.xph > 0)) return null;
    const per = s.heroes.map((h, i) => {
      const st0 = GAME.X5(s, h), st1 = GAME.X5(fast[i], fast[i].heroes[i]);
      const dl = Math.log((st1.move || 1) / (st0.move || 1)), gain = Math.log(rs[i + 1].xph / b.xph);
      return { name: h.name, melee: isMelee(st0), gain, e: dl > 0.05 && gain > 0.01 ? Math.min(1, gain / dl) : 0 };
    });
    const avg = (xs) => (xs.length ? xs.reduce((a, x) => a + x.e, 0) / xs.length : null);
    const all = avg(per), mel = avg(per.filter((x) => x.melee)), rng = avg(per.filter((x) => !x.melee));
    const was = MOVE_E;
    MOVE_E = { sig: moveSig(s), at: Date.now(), melee: mel ?? all, ranged: rng ?? all, per: per.map((x) => ({ name: x.name, melee: x.melee, gainPct: +((Math.exp(x.gain) - 1) * 100).toFixed(1) })) };
    lsSet(MOVE_KEY, MOVE_E);
    cache[MOVE_E.sig] = MOVE_E;
    lsSet(MOVE_CACHE_KEY, Object.fromEntries(Object.entries(cache).sort((x, y) => y[1].at - x[1].at).slice(0, 8)));
    const changed = !was || Math.abs(was.melee - MOVE_E.melee) > 0.02 || Math.abs(was.ranged - MOVE_E.ranged) > 0.02;
    if (changed) LAST_SIG = ''; // gear is re-checked with the new value
    return { changed, txt: `Move speed measured: twice as fast adds ${MOVE_E.per.map((x) => `${x.name} ${x.gainPct > 0 ? '+' : ''}${x.gainPct}%`).join(', ')} XP/h while hunting` };
  }
  /**
   * Pets. Below Legendary a pet only gives farm bonuses (XP, drops, gold, move speed; combat stats start at Legendary),
   * so they're valued by what they add to the hunt, with the game's caps (XP and drops at 70% for the party).
   *  1. the party carries the best three (moved with equipPet, works anywhere);
   *  2. spare pets climb a ladder: four of a rarity fuse into the next one (25% Common→Rare, 18% Rare→Epic…;
   *     a failure keeps the main pet and gives one random pet of that rarity back), up to the party pets' rarity;
   *  3. a party pet with three spare partners of its rarity is fused up.
   * Spare pets have no other use, so the only cost is gold (capped by CFG.petGoldShare). Bond Runes stay for heroes.
   */
  // farm bonuses, your order (Dec 15): move speed above gold (gold isn't short; move speed reaches the monsters sooner).
  // With "Hero chests in hunting" on (the beta): drops first, then XP. Off (the official launch, XP only): XP first, then
  // drops. Pets' combat stats (Legendary+) count as team strength either way
  const petW = () => (advCfg('chestFarm', true) ? { dropPct: 1, xpPct: 0.8, movePct: 0.4, goldPct: 0.25 } : { xpPct: 1, dropPct: 0.8, movePct: 0.4, goldPct: 0.25 });
  // eBy (heroUid -> measured move-speed worth, calibrateMove): a pet's move speed counts for the hero carrying it, in
  // XP/h terms (weighted like XP); Legendary+ pets' move speed is already in their combat value (teamValue)
  function petFarm(save, assign, eBy) { // assign: heroUid -> pet (or null)
    const t = { xpPct: 0, dropPct: 0, goldPct: 0, movePct: 0 }, PET_W = petW();
    let mv = 0;
    for (const h of save.heroes) {
      const p = assign[h.uid]; if (!p) continue;
      const st = GAME.petStats(p.speciesId, p.rarity) || {};
      for (const k of Object.keys(t)) t[k] += st[k] || 0;
      if (eBy && p.rarity < 3) mv += PET_W.xpPct * (eBy[h.uid] || 0) * Math.log(1 + (st.movePct || 0));
    }
    t.xpPct = Math.min(t.xpPct, 0.7); t.dropPct = Math.min(t.dropPct, 0.7);
    return Object.keys(t).reduce((a, k) => a + (k === 'movePct' && eBy ? 0 : PET_W[k] * Math.log(1 + t[k])), 0) + mv;
  }
  const petOne = (p, r) => { const st = GAME.petStats(p.speciesId, r ?? p.rarity) || {}, PET_W = petW(); return Object.keys(PET_W).reduce((a, k) => a + PET_W[k] * (st[k] || 0), 0)
    + ((r ?? p.rarity) >= 3 ? 0.5 * Object.entries(st).filter(([k]) => !(k in PET_W)).reduce((a, [, v]) => a + v, 0) : 0); };
  async function petCare(parts, say) {
    if (!advCfg('fuse', true) || !GAME.petStats || !GAME.petPartners) return;
    let s = liveSave();
    if (!s || !s.pets || !s.pets.length) return;
    const owners = new Map(); for (const h of [...s.heroes, ...(s.roster || [])]) if (h.petUid != null) owners.set(h.petUid, h.uid);
    const party = new Set(s.heroes.map((h) => h.uid));
    // 1. the best three for the party (pets a stored hero holds are left alone)
    const pool = s.pets.filter((p) => !owners.has(p.uid) || party.has(owners.get(p.uid)));
    const cur = Object.fromEntries(s.heroes.map((h) => [h.uid, s.pets.find((p) => p.uid === h.petUid) || null]));
    const assign = { ...cur };
    // Legendary+ pets add combat stats: each goes to the hero whose power (the party's team score) gains the most
    const cg = new Map(); let tv0 = null;
    const combat = (h, p) => {
      if (!p || p.rarity < 3) return 0;
      const k = h.uid + '|' + p.uid;
      if (!cg.has(k)) {
        try {
          const strip = (sv) => { for (const x of sv.heroes) if (x.uid !== h.uid && x.petUid != null) delete x.petUid; return sv; };
          if (tv0 == null) { const b = strip(clone(s)); for (const x of b.heroes) delete x.petUid; tv0 = teamValue(b); }
          const sv = clone(s); for (const x of sv.heroes) delete x.petUid; sv.heroes.find((x) => x.uid === h.uid).petUid = p.uid;
          cg.set(k, Math.max(0, teamValue(sv) - tv0));
        } catch (_) { cg.set(k, 0); }
      }
      return cg.get(k);
    };
    let eBy = null;
    if (MOVE_E) { eBy = {}; for (const h of s.heroes) { try { eBy[h.uid] = moveE(GAME.X5(s, h)); } catch (_) { eBy[h.uid] = 0; } } }
    const total = (a) => petFarm(s, a, eBy) + s.heroes.reduce((acc, h) => acc + combat(h, a[h.uid]), 0);
    // each hero × Legendary+ pet value is a full gear fit: worked out one at a time first, so the page never freezes
    for (const h of s.heroes) for (const p of pool) if (p && p.rarity >= 3 && !cg.has(h.uid + '|' + p.uid)) { combat(h, p); await yieldNow(); }
    for (let k = 0; k < 6; k++) {
      let best = null; const base = total(assign);
      for (const h of s.heroes) for (const p of pool) {
        if (assign[h.uid] && assign[h.uid].uid === p.uid) continue;
        const holder = s.heroes.find((x) => assign[x.uid] && assign[x.uid].uid === p.uid);
        const a2 = { ...assign, [h.uid]: p }; if (holder) a2[holder.uid] = assign[h.uid];
        const v = total(a2) - base;
        if (v > 1e-6 && (!best || v > best.v)) best = { v, a2 };
      }
      if (!best) break;
      Object.assign(assign, best.a2);
    }
    let moved = 0;
    for (const h of s.heroes) {
      const p = assign[h.uid];
      if (p && h.petUid !== p.uid) { const r = await sendCmd({ type: 'equipPet', heroUid: h.uid, petUid: p.uid }); if (!r.error) moved++; }
    }
    if (moved) parts.push(`Pets: party now carries ${s.heroes.map((h) => assign[h.uid] ? petName(assign[h.uid]) + ' (' + RARITY(assign[h.uid].rarity) + ')' : '-').join(', ')}`);
    // 2-3. fusions (town or Camp only)
    const spareGold = () => Math.max(0, (liveSave().gold || 0) - CFG.forgeReserve);
    const fused = { ok: 0, fail: 0 }, notes = [];
    const fuse = async (main, partners) => {
      const cost = GAME.fuseCost ? GAME.fuseCost(main.rarity) : 2000 * 5 ** main.rarity;
      if (cost > spareGold() * CFG.petGoldShare) return false;
      if (!(await toTownOrCamp())) return false;
      say(`Fusing pets: ${petName(main)} (${RARITY(main.rarity)})…`);
      const r = await sendCmd({ type: 'fusePets', mainUid: main.uid, partnerUids: partners.map((p) => p.uid), protect: false });
      if (r.error) { notes.push(gameMsg(r.error)); return false; }
      const ok = r.petFusion && r.petFusion.success; ok ? fused.ok++ : fused.fail++;
      if (ok) notes.push(`${petName(main)} → ${RARITY(main.rarity + 1)}`);
      return true;
    };
    const partyRar = Math.max(...s.heroes.map((h) => { const p = s.pets.find((x) => x.uid === h.petUid); return p ? p.rarity : 0; }));
    for (let k = 0; k < CFG.petLadderPerCycle; k++) {
      s = liveSave();
      const ownedNow = new Set([...s.heroes, ...(s.roster || [])].map((h) => h.petUid).filter((u) => u != null));
      // 3. a party pet first, when three spares of its rarity exist
      let did = false;
      for (const h of s.heroes) {
        const main = s.pets.find((p) => p.uid === h.petUid);
        if (!main || main.rarity >= 6) continue;
        const parts3 = GAME.petPartners(s, main).sort((a, b) => petOne(a) - petOne(b)).slice(0, 3);
        if (parts3.length === 3 && (await fuse(main, parts3))) { did = true; break; }
      }
      if (did) continue;
      // 2. the ladder: spare pets below the party's rarity, four of a kind of rarity; the best one is the main
      const spare = s.pets.filter((p) => !ownedNow.has(p.uid) && p.rarity < partyRar);
      const byR = {}; for (const p of spare) (byR[p.rarity] = byR[p.rarity] || []).push(p);
      const r0 = Object.keys(byR).map(Number).sort((a, b) => a - b).find((r) => byR[r].length >= 4);
      if (r0 == null) break;
      const grp = byR[r0].sort((a, b) => petOne(b, r0 + 1) - petOne(a, r0 + 1));
      if (!(await fuse(grp[0], grp.slice(-3)))) break;
    }
    if (fused.ok + fused.fail) parts.push(`Pet fusions: ${fused.ok} up, ${fused.fail} missed the roll${notes.length ? ' (' + notes.join(', ') + ')' : ''}`);
    // a fused pet may now beat one the party carries: the next pass re-picks
  }
  async function ladderFuse(parts, say) {
    if (!advCfg('fuse', true)) return;
    if (!USES) await heroUses(say); // who has a use is never fodder: the first time, know that first; later the last answer
    // is used right away (heroes it didn't judge count as useful) and the lineup step brings it up to date
    say('Looking for traits worth keeping…');
    const cr = await traitCarriers();
    if (cr.fresh && cr.fresh.length) { parts.push('Kept for their traits: ' + cr.fresh.join(', ')); cr.fresh = []; advSet('carrySaid', [...cr.set].slice(-50)); }
    const done = [];
    // a hero fused up in this pass isn't judged at its new rarity yet: it may climb again as the main, but is never
    // fodder before the next pass has checked it (useful heroes and trait carriers are judged there)
    const fusedNow = new Set(), forSale = new Set(lsGet('sfo.bmHeroOurs', []).map((e) => e.uid)); // for sale: never fodder
    // the Swordsman test first: its copy climbs to Immortal with spare partners, under the same rune rules as the ladder
    // (all-Immortal party: Legendary fusions run raw, runes stay for Immortal -> Arcane)
    for (let k = 0; k < CFG.ladderPerCycle; k++) {
      const save = liveSave(), m = pushFocus(save);
      if (!m || m.rarity >= SWP_RAR) break;
      const keep = keepUids(), party = new Set(save.heroes.map((h) => h.uid)), carry = carrySet();
      const ok = (p, skip) => hasTwin(save, p, skip) || (rawOk(save, p.rarity) && spareLast(p));
      let pool = []; try { pool = GAME.heroPartners(save, m).filter((p) => !forSale.has(p.uid) && !keep.has(p.uid) && !party.has(p.uid) && !carry.has(p.uid) && ok(p, new Set([m.uid]))); } catch (_) { break; }
      { const picked = []; for (const p of pool.sort((a, b) => spareLast(a) - spareLast(b) || a.baseLevel - b.baseLevel)) if (ok(p, new Set([m.uid, ...picked.map((x) => x.uid)]))) picked.push(p); pool = picked; }
      if (pool.length < 3) break;
      const cost = GAME.fuseCost(m.rarity), need = m.rarity + 1;
      if (save.gold - cost < CFG.forgeReserve) break;
      const partyNeed = Math.max(0, ...save.heroes.map((h) => h.rarity + 1));
      const protect = !noRunes(save, m.rarity) && (m.rarity >= runeTier(save) || m.rarity >= CFG.runeOnlyRarity) && runes(save) - need >= partyNeed;
      if (!rawOk(save, m.rarity) && !protect) break;
      say(`Swordsman test: fusing ${m.name}…`);
      try { parts.push('Swordsman test: ' + await doFuse('hero', { uid: m.uid, name: m.name, rarity: m.rarity, partners: pool.slice(0, 3), inherit: [], protect, cost }, say)); }
      catch (e) { parts.push('Swordsman test fusion skipped: ' + gameMsg(e.message)); break; }
      PARTY = null; ADV_PARTY_SIG = ''; USES = null;
    }
    for (let k = 0; k < CFG.ladderPerCycle; k++) {
      const save = liveSave(), keep = keepUids(), party = new Set(save.heroes.map((h) => h.uid));
      const top = Math.max(...save.heroes.map((h) => h.rarity));
      const guard = new Set(roleGuards()); // the best tank/healer can climb as the main, never be a partner
      const spare = (save.roster || []).filter((h) => (!keep.has(h.uid) || guard.has(h.uid)) && !party.has(h.uid) && h.rarity < top && h.rarity < 6);
      let f = null;
      const carry = carrySet();
      // trait carriers first as the main (they climb toward the party's rarity), never as fodder
      // which main fuses is decided later by the expected gain (cand below); this order only shares out partners: the
      // DPS and your best tank and healer first (a tie between them goes to the DPS), then from the lowest rarity up
      const pri = (h) => (isDps(h) || guard.has(h.uid) ? 1 : 0);
      // a party hero's rarity below Legendary: those spares are its fusion partners first (party before fodder); only
      // trait carriers still climb through it
      const partyR = new Set(save.heroes.filter((h) => h.rarity < CFG.runeOnlyRarity).map((h) => h.rarity));
      for (const m of [...spare].sort((a, b) => pri(b) - pri(a) || isDps(b) - isDps(a) || a.rarity - b.rarity || carry.has(b.uid) - carry.has(a.uid) || b.baseLevel - a.baseLevel)) {
        if (partyR.has(m.rarity) && !carry.has(m.uid)) continue;
        // (a last-of-its-subclass Lv 1 Epic with no use counts as spare: spareLast; Legendary+ ones wait for Bond Runes below)
        const ok = (p, skip) => hasTwin(save, p, skip) || (rawOk(save, p.rarity) && spareLast(p));
        let pool = []; try { pool = GAME.heroPartners(save, m).filter((p) => !fusedNow.has(p.uid) && !forSale.has(p.uid) && !keep.has(p.uid) && !party.has(p.uid) && !carry.has(p.uid) && ok(p, new Set([m.uid]))); } catch (_) { continue; }
        // partners of one subclass can't use each other as the twin that stays
        { const picked = []; for (const p of pool.sort((a, b) => spareLast(a) - spareLast(b) || a.baseLevel - b.baseLevel)) if (ok(p, new Set([m.uid, ...picked.map((x) => x.uid)]))) picked.push(p); pool = picked; }
        if (pool.length < 3) continue;
        const cost = GAME.fuseCost(m.rarity), need = m.rarity + 1;
        if (save.gold - cost < CFG.forgeReserve) break;
        const partyNeed = Math.max(0, ...save.heroes.map((h) => h.rarity + 1));
        const protect = !noRunes(save, m.rarity) && (m.rarity >= runeTier(save) || m.rarity >= CFG.runeOnlyRarity) && runes(save) - need >= partyNeed;
        if (!rawOk(save, m.rarity) && !protect) continue; // Legendary+ spares: only with Bond Runes to spare (Legendary raw once the party is all Immortal+)
        f = { uid: m.uid, name: m.name, rarity: m.rarity, partners: [...pool].sort((a, b) => a.baseLevel - b.baseLevel).slice(0, 3), inherit: [], protect, cost };
        break;
      }
      if (!f) break;
      say(`Ladder fusion: ${f.name}…`);
      try { done.push(await doFuse('hero', f, say)); fusedNow.add(f.uid); } catch (e) { parts.push('Ladder fusion skipped: ' + gameMsg(e.message)); break; }
    }
    if (done.length) { parts.push(`Ladder: ${done.length} fusion(s) of spare heroes`); PARTY = null; ADV_PARTY_SIG = ''; USES = null; }
  }
  async function doTraitReroll(t, status) {
    if (!(await toTownOrCamp())) throw new Error("couldn't reach the town or the Camp");
    if (!liveSave().heroes.some((x) => x.uid === t.uid)) throw new Error('the hero left the party');
    status(`Rolling a new trait for ${t.name} (Trait Scroll)…`);
    const r = await sendCmd({ type: 'traitReroll', heroUid: t.uid, slot: t.slot, pay: 'scroll' });
    if (r.error) throw new Error(r.error);
    await waitUntil(() => { const h = liveSave().heroes.find((x) => x.uid === t.uid); return h && h.traitOffer; }, 10);
    const save = liveSave(), h = save.heroes.find((x) => x.uid === t.uid), offer = h && h.traitOffer;
    if (!offer) throw new Error("the game didn't offer a trait");
    const sv = clone(save); sv.heroes.find((x) => x.uid === t.uid).traits[offer.slot] = clone(offer.trait);
    const take = teamValue(sv) - teamValue(save) > CFG.traitMinGain;
    await sendCmd({ type: 'traitChoose', heroUid: t.uid, take });
    const msg = `Trait Scroll on ${t.name}: ${take ? `${traitName(offer.trait)} replaces ${traitName(h.traits[offer.slot])}` : `kept ${traitName(h.traits[offer.slot])} (rolled ${traitName(offer.trait)})`}`;
    forgeLogAdd(msg);
    return msg;
  }
  // ---------------------------------------------------------------- trait reroll tool (your request, Dec 16)
  // The game's Trait Altar rolls one trait again for a few Souls (or a Trait Scroll) and lets you keep the old one.
  // This simulates hunting with every trait a roll can give that hero, ranks them, shows the odds of each, and then
  // rolls for you: once (you choose what to keep, with how much better or worse it hunts) or until one of the best 5.
  const TRAIT_ELS = ['fogo', 'agua', 'terra', 'vento', 'raio', 'luz', 'sombra', 'gelo']; // the game's hero elements (a roll picks its element from these)
  const TRAIT_TIER_W = (r) => (GAME.traitTiers ? GAME.traitTiers(r) : r >= 3 ? { comum: 50.5, raro: 28, epico: 7, peculiar: 10, classe: 1.5, dourado: 3 } : r === 2 ? { comum: 54, raro: 28, epico: 6, peculiar: 10, classe: 0, dourado: 2 } : r === 1 ? { comum: 58, raro: 27, epico: 5, peculiar: 10, classe: 0, dourado: 0 } : { comum: 62, raro: 25, epico: 3, peculiar: 10, classe: 0, dourado: 0 });
  const traitRollCost = (r) => (GAME.traitCost ? GAME.traitCost[r] : [10, 15, 25, 40, 60, 80, 100][r]) || 0;
  const traitKey = (tt) => (tt ? tt.id + (tt.el ? '|' + tt.el : '') : '');
  /** Every trait a roll of this slot can give, with its chance per roll (the game's own rule: a tier by the rarity's
   *  weights, then a trait of that tier this hero may have; never the one being rerolled, the other trait or its family). */
  function traitOdds(h, slot) {
    const T = GAME.TRAITS || {}, W = TRAIT_TIER_W(h.rarity || 0), cur = h.traits || [], curId = cur[slot] && cur[slot].id;
    const others = cur.filter((_, i) => i !== slot), magic = !!(GAME.F[h.classId] || {}).magicAttack;
    const ok = (d) => {
      if (d.classId && d.classId !== h.classId) return false;
      if ((d.physical === true && magic) || (d.physical === false && !magic && h.classId !== 'healer')) return false;
      return others.every((o) => o.id !== d.id && !(d.family && T[o.id] && T[o.id].family === d.family));
    };
    const pool = Object.values(T).filter((d) => d.id !== curId && ok(d));
    const tiers = Object.keys(W).filter((k) => W[k] > 0 && pool.some((d) => d.tier === k)), wsum = tiers.reduce((a, k) => a + W[k], 0), out = [];
    for (const k of tiers) {
      const inT = pool.filter((d) => d.tier === k), s = inT.reduce((a, d) => a + (d.weight ?? 1), 0);
      for (const d of inT) {
        const p = (W[k] / wsum) * ((d.weight ?? 1) / s);
        const els = d.element === 'own' ? [h.element] : d.element === 'other' ? TRAIT_ELS.filter((e) => e !== h.element) : d.element ? TRAIT_ELS : [null];
        for (const el of els) out.push({ t: el ? { id: d.id, el } : { id: d.id }, p: p / els.length });
      }
    }
    return out;
  }
  let TL_PICK = null; // the hero clicked last (highlighted while its traits are simulated)
  let TL_SIM = null; // the trait simulation in progress (its own simulators: runs whatever the optimizer is doing)
  let TL_WAIT = null; // what the reroll tool is doing (or waiting to do), shown on its card
  let TLAB = null; // { uid, name, slot, S: { traitKey: { g, full } }, at, where }
  const TLAB_BY = {}; // the last simulation of each hero (switching heroes on the card shows it at once)
  let TL_GEN = 0; // a newer request cancels the older simulation (it stops between two trait checks)
  async function traitLabRun(uid, slot, say) {
    const gen = ++TL_GEN, live = () => { if (gen !== TL_GEN) throw new Error('cancelled'); };
    await loadGame(say);
    const s = liveSave(), h = s.heroes.find((x) => x.uid === uid);
    if (!h) throw new Error('that hero left the party');
    const odds = traitOdds(h, slot);
    say(`${h.name}: starting the trait simulators…`);
    const sim = await loadSim(true); live();
    clearTimeout(LAB_IDLE);
    const opt = { map: s.lastHuntMap, stage: s.stage || 1, pts: Object.fromEntries(s.heroes.map((x) => [x.uid, { ...(x.skillPts || {}) }])), tacs: null };
    const seeds = (n) => Array.from({ length: n }, (_, i) => 2000 + i * 7919), FAST = seeds(CFG.farmFastSeeds), FULL = seeds(CFG.farmSeeds);
    const base = clone(s); base.dungeon = null; base.heroes.forEach((x) => { delete x.traitOffer; });
    // the save goes to the simulators once; each hunt carries only its trait change (same hunts, same seeds as one
    // save per trait, so the same numbers), and the hunts of a batch spread over all the simulators at once
    const job = (tt) => { if (!tt) return opt; const tr = clone(base.heroes.find((x) => x.uid === uid).traits); tr[slot] = clone(tt); return { ...opt, mods: { traits: { [uid]: tr } } }; };
    const score = (r) => balScore(r.xph, chestRate(opt.map, r, opt.stage));
    const S = {}, t0 = Date.now(), total = odds.length + 1 + 9;
    let k = 0;
    const tick = () => { const el = (Date.now() - t0) / 1000, left = k ? Math.round(el / k * (total - k)) : 0; say(`${h.name}: simulating traits ${k}/${total}${k ? ` · about ${left >= 60 ? Math.round(left / 60) + ' min' : left + ' s'} left` : ''}…`); };
    const many = async (list, sd) => { const out = []; for (let i = 0; i < list.length; i += 12) { live(); const part = list.slice(i, i + 12); out.push(...(await sim.farmMany(part.map(job), sd, CFG.farmSeconds))); live(); k += part.length; tick(); } return out; };
    try {
      tick(); await sim.setSave(base); live();
      // every possible trait with short hunts (the first is today's trait); then the best 8 again with the full check
      const r1 = await many([null, ...odds.map((o) => o.t)], FAST), c1 = score(r1[0]);
      odds.forEach((o, i) => { S[traitKey(o.t)] = { g: score(r1[i + 1]) / c1 - 1, full: false }; });
      const top = [...odds].sort((a, b) => S[traitKey(b.t)].g - S[traitKey(a.t)].g).slice(0, 8);
      const r2 = await many([null, ...top.map((o) => o.t)], FULL), c2 = score(r2[0]);
      top.forEach((o, i) => { S[traitKey(o.t)] = { g: score(r2[i + 1]) / c2 - 1, full: true }; });
    } finally {
      // the tool's simulators close after 10 idle minutes
      if (gen === TL_GEN) { clearTimeout(LAB_IDLE); LAB_IDLE = setTimeout(() => { if (LAB_SIM) LAB_SIM.close(); }, 10 * 60e3); }
    }
    S[traitKey(h.traits[slot])] = { g: 0, full: true }; // today's trait: the baseline
    TLAB = TLAB_BY[uid] = { uid, name: h.name, slot, S, at: Date.now(), where: `${mapName(opt.map)} ${opt.stage}` };
    return TLAB;
  }
  /** The lab's view of a hero now: every trait a roll can give, how it hunts vs the current trait, its chance a roll. */
  function traitLabRows() {
    if (!TLAB) return null;
    const s = liveSave(), h = s && s.heroes.find((x) => x.uid === TLAB.uid);
    if (!h || !(h.traits || [])[TLAB.slot]) return null;
    const S = TLAB.S, g0 = (S[traitKey(h.traits[TLAB.slot])] || {}).g; // after keeping a new trait, gains are measured from it
    if (g0 == null) return null;
    const rel = (k) => (S[k] ? (1 + S[k].g) / (1 + g0) - 1 : null);
    const rows = traitOdds(h, TLAB.slot).map((o) => ({ ...o, k: traitKey(o.t), g: rel(traitKey(o.t)), full: !!(S[traitKey(o.t)] || {}).full }))
      .filter((r) => r.g != null).sort((a, b) => b.g - a.g);
    const top = rows.slice(0, 5), target = top.filter((r) => r.g >= CFG.traitTargetMin), pHit = target.reduce((a, r) => a + r.p, 0);
    return { h, rows, top, target, pHit, rel, cost: traitRollCost(h.rarity || 0) };
  }
  /** One roll at the Trait Altar (a Trait Scroll if asked, else Souls); returns the trait offered. */
  async function traitRollOnce(uid, slot, pay) {
    if (!(await toTownOrCamp())) throw new Error("couldn't reach the town or the Camp");
    let h = liveSave().heroes.find((x) => x.uid === uid);
    if (!h) throw new Error('that hero left the party');
    if (h.traitOffer) return h.traitOffer; // a roll already waits for your choice
    const cost = traitRollCost(h.rarity || 0);
    if (pay === 'cash' && soulsFree() < cost) throw new Error(`a roll costs ${cost} Souls (${soulsFree()} free)`);
    if (pay === 'scroll' && scrolls(liveSave()) < 1) throw new Error('no Trait Scroll left');
    const r = await sendCmd({ type: 'traitReroll', heroUid: uid, slot, pay });
    if (r.error) throw new Error(gameMsg(r.error));
    await waitUntil(() => { const x = liveSave().heroes.find((y) => y.uid === uid); return x && x.traitOffer; }, 10);
    h = liveSave().heroes.find((x) => x.uid === uid);
    if (!h || !h.traitOffer) throw new Error("the game didn't offer a trait");
    return h.traitOffer;
  }
  async function traitTake(uid, take) {
    const r = await sendCmd({ type: 'traitChoose', heroUid: uid, take: !!take });
    if (r.error) throw new Error(gameMsg(r.error));
    ADV_PARTY_SIG = ''; LAST_SIG = ''; // a new trait: gear and party are looked at again
  }
  /** Rolls up to n times (Trait Scrolls first, then Souls) until a trait from the best 5 that beats today's shows up,
   *  keeps it, and stops. Until then (your rule, Dec 16) any roll that beats the best trait so far is kept too, so if
   *  no top 5 comes up the hero ends with the best trait those rolls gave (or today's one, if none beat it). */
  async function traitRollFor(n, say, payMode = 'auto') {
    const L0 = traitLabRows(); if (!L0) throw new Error('simulate the hero first');
    const want = new Set(L0.target.map((r) => r.k)), uid = TLAB.uid, slot = TLAB.slot;
    if (!want.size) return { msg: `${L0.h.name} already has one of the best traits for this slot`, short: `${esc(L0.h.name)} already has one of its best traits (${esc(traitName(L0.h.traits[slot]))}): no rolls needed.` };
    const from = L0.h.traits[slot];
    let used = 0, souls = 0, sc = 0, got = null, best = null, bestG = 0; // gains measured from today's trait
    for (let i = 0; i < n; i++) {
      // your choice (Dec 16): Trait Scrolls first then Souls, Souls only, or Scrolls only
      const pay = payMode === 'cash' ? 'cash' : payMode === 'scroll' ? 'scroll' : scrolls(liveSave()) > 0 ? 'scroll' : 'cash';
      if (pay === 'scroll' && scrolls(liveSave()) < 1) break;
      if (pay === 'cash' && soulsFree() < L0.cost) break;
      say(`Rolling ${L0.h.name}'s trait (${i + 1}/${n})…`);
      const waiting = !!(liveSave().heroes.find((x) => x.uid === uid) || {}).traitOffer; // one you rolled at the altar: already paid
      const offer = await traitRollOnce(uid, slot, pay);
      used++; if (!waiting) { if (pay === 'scroll') sc++; else souls += L0.cost; }
      { const j = lsGet('sfo.traitJob', null); if (j && j.uid === uid) lsSet('sfo.traitJob', { ...j, used: (j.used || 0) + 1 }); } // a reload resumes with the rest
      { const g = L0.rel(traitKey(offer.trait)); say(`${L0.h.name}: roll ${i + 1}/${n} gave ${traitName(offer.trait)} (${g == null ? 'not simulated' : fmtTraitGain(g)})${want.has(traitKey(offer.trait)) ? ': a top 5, keeping it' : best || (g != null && g > bestG) ? ` · best so far ${traitName(g != null && g > bestG ? offer.trait : best)} (${fmtTraitGain(Math.max(bestG, g || 0))})` : ''}`); }
      if (want.has(traitKey(offer.trait))) { await traitTake(uid, true); got = offer.trait; break; }
      // not a top 5: kept only if it hunts better than the best so far (a trait not simulated is never taken)
      const g = L0.rel(traitKey(offer.trait));
      if (g != null && g > bestG) { await traitTake(uid, true); best = offer.trait; bestG = g; } else await traitTake(uid, false);
    }
    if (!used) throw new Error(payMode === 'scroll' ? 'no Trait Scroll left' : `a roll costs ${L0.cost} Souls (${soulsFree()} free)`);
    const msg = `Trait rolls on ${L0.h.name}: ${used} roll(s) (${[sc && `${sc} Trait Scroll(s)`, souls && `${souls.toLocaleString('en-US')} Souls`].filter(Boolean).join(' + ') || 'nothing'}) · `
      + (got ? `got ${traitName(got)} (${fmtTraitGain(L0.rel(traitKey(got)))} hunting), kept it`
        : best ? `none of the best 5 came up: kept the best roll, ${traitName(best)} (${fmtTraitGain(bestG)} hunting vs ${traitName(from)})`
          : `none of the rolls beat ${traitName(from)}: kept it`);
    forgeLogAdd(msg);
    const end = got || best, paid = [sc && `${sc} Trait Scroll${sc === 1 ? '' : 's'}`, souls && `${souls.toLocaleString('en-US')} Souls`].filter(Boolean).join(' + ') || 'nothing';
    const short = end ? `${esc(L0.h.name)}: ${esc(traitName(from))} → <b>${esc(traitName(end))}</b>, <b class="up">${fmtTraitGain(got ? L0.rel(traitKey(got)) : bestG)}</b> hunting · ${used} roll${used === 1 ? '' : 's'}, ${paid}`
      : `${esc(L0.h.name)}: no roll beat ${esc(traitName(from))}, kept it · ${used} roll${used === 1 ? '' : 's'}, ${paid}`;
    return { msg, short };
  }
  const fmtTraitGain = (g) => (g == null ? '?' : `${g >= 0 ? '+' : ''}${(g * 100).toFixed(1)}%`);
  async function doTransfer(x, status) {
    consumeGuard([x.best.donor.uid]);
    { const d = [...liveSave().heroes, ...(liveSave().roster || [])].find((h) => h.uid === x.best.donor.uid); if (d && d.rarity >= CFG.runeOnlyRarity) throw new Error(`kept ${d.name}: ${RARITY(d.rarity)} heroes are never level-transfer donors`); }
    if (!(await toTownOrCamp())) throw new Error("couldn't reach the town or the Camp");
    status(`Transferring ${x.best.donor.name}'s training to ${x.recv.name}…`);
    const r = await sendCmd({ type: 'transferLevel', fromUid: x.best.donor.uid, toUid: x.recv.uid });
    if (r.error) throw new Error(r.error);
    const msg = `Level transfer: ${x.recv.name} → Lv ${x.best.level} (${x.best.donor.name} consumed, ${x.best.gold.toLocaleString('en-US')} gold)`;
    forgeLogAdd(msg); notify(msg); ADV_PARTY_SIG = ''; // the planner looks again next check
    return msg;
  }

  // ------------------------------------------------------------ report, price memory, undo
  const REPORT_LS = 'sfOtim.report';
  function reportSnap() {
    const s = liveSave(); if (!s || !GAME) return;
    const arr = lsGet(REPORT_LS, []);
    if (arr.length && Date.now() - arr[arr.length - 1].t < 55 * 60 * 1000) return;
    let team = null; try { team = teamValue(s); } catch (_) { /* skip */ }
    arr.push({ t: Date.now(), gold: s.gold, kills: s.totalKills || 0, lv: s.heroes.reduce((a, h) => a + h.baseLevel, 0), team });
    while (arr.length > 49) arr.shift();
    lsSet(REPORT_LS, arr);
  }
  function reportDay() {
    const arr = lsGet(REPORT_LS, []); const s = liveSave();
    if (arr.length < 2 || !s) return null;
    const from = arr.find((x) => x.t >= Date.now() - 24 * 3600 * 1000) || arr[0];
    const last = arr[arr.length - 1];
    if (last === from) return null;
    return { hrs: (Date.now() - from.t) / 3600000, gold: s.gold - from.gold, kills: (s.totalKills || 0) - from.kills, lv: s.heroes.reduce((a, h) => a + h.baseLevel, 0) - from.lv,
      team: from.team != null && last.team != null ? gainPct(last.team - from.team) : null };
  }
  const PRICE_LS = 'sfOtim.prices';
  // the cheapest identical piece (same item and rarity, same currency) someone else lists below one of our Immortal+ listings
  function rareCut(l, offers) {
    if (!l || !l.item || !CFG.bmRareStart[l.item.rarity] || !new Set(lsGet('sfo.bmOurs', [])).has(l.item.uid)) return null;
    const ps = (offers || []).filter((o) => o.item && o.item.uid !== l.item.uid && o.item.defId === l.item.defId && o.item.rarity === l.item.rarity && o.currency === l.currency && o.price < l.price).map((o) => o.price);
    return ps.length ? Math.min(...ps) : null;
  }
  function priceRecord() {
    const offers = bmOffers(); if (!offers || !offers.length) return;
    // an identical piece undercuts one of ours: the next pass relists ours just below it (no waiting for the day's step)
    if (((liveSave() || {}).blackMarket || {}).listings && liveSave().blackMarket.listings.some((l) => rareCut(l, offers) != null)) advSet('sellAt', 0);
    const P = lsGet(PRICE_LS, {}); const now = Date.now();
    for (const o of offers) {
      if (!o.item) continue;
      const k = `${o.item.defId}:${o.item.rarity}:${o.currency}`;
      const a = (P[k] = P[k] || []);
      if (!a.some((x) => x.id === o.id)) a.push({ id: o.id, p: o.price, t: now });
      while (a.length > 20) a.shift();
    }
    const keys = Object.keys(P);
    if (keys.length > 400) keys.sort((a, b) => P[a][P[a].length - 1].t - P[b][P[b].length - 1].t).slice(0, keys.length - 400).forEach((k) => delete P[k]);
    lsSet(PRICE_LS, P);
  }
  function priceHistory(it, cur) {
    const a = lsGet(PRICE_LS, {})[`${it.defId}:${it.rarity}:${cur}`];
    if (!a || a.length < 2) return null;
    const ps = a.map((x) => x.p).sort((x, y) => x - y);
    return { median: ps[Math.floor(ps.length / 2)], n: ps.length };
  }
  /** " · cheap (usually X)" / " · pricey (usually X)" from the prices seen at Mara before. */
  function priceTag(o) {
    const h = o && o.item && priceHistory(o.item, o.currency);
    if (!h || h.n < 3) return '';
    const r = o.price / h.median;
    return r <= 0.85 ? ` · <span class="up">cheap (usually ${h.median.toLocaleString('en-US')})</span>` : r >= 1.25 ? ` · <span class="down">pricey (usually ${h.median.toLocaleString('en-US')})</span>` : '';
  }
  const UNDO_LS = 'sfOtim.undo';
  function undoSnap(what) {
    const s = liveSave(); if (!s) return;
    lsSet(UNDO_LS, { t: Date.now(), what, party: s.heroes.map((h) => h.uid), pets: s.heroes.map((h) => [h.uid, h.petUid]), eq: s.heroes.map((h) => ({ uid: h.uid, slots: Object.fromEntries(SLOTS.map((k) => [k, h.equipment[k] ? h.equipment[k].uid : null])) })) });
  }
  const undoAvail = () => { const u = lsGet(UNDO_LS, null); return u && Date.now() - u.t < 24 * 3600 * 1000 ? u : null; };
  async function doUndo() {
    const u = undoAvail();
    if (!u || BUSY) return;
    if (!(await askOk(`Put back the party and gear from before "${u.what}" (${new Date(u.t).toLocaleTimeString('en-US', { hour: '2-digit', minute: '2-digit' })})? Gold already spent on the forge doesn't come back. Automatic gear swaps pause for 6 h so they don't redo it.`))) return;
    BUSY = true;
    try {
      const skipped = await restoreSnap(u, setStatus);
      if (CAMP_BY_US) { await leaveCamp(); CAMP_BY_US = false; }
      lsSet('sfOtim.autoHoldUntil', Date.now() + 6 * 3600 * 1000);
      localStorage.removeItem(UNDO_LS);
      const msg = `Undo: party and gear restored${skipped.length ? ` (skipped: ${skipped.join(' · ')})` : ''}`;
      forgeLogAdd(msg); setStatus(msg); notify(msg);
      if (box.style.display !== 'none') render();
    } catch (e) { setStatus('Undo stopped: ' + e.message); } finally { BUSY = false; }
  }
  /** Puts back a snapshot's lineup, pets and gear (no questions; the caller decides). Returns what was skipped. */
  async function restoreSnap(u, status) {
    if (!(await toTownOrCamp())) throw new Error("couldn't reach the town or the Camp");
    {
      for (let i = 0; i < u.party.length; i++) {
        const live = liveSave();
        if (live.heroes[i] && live.heroes[i].uid === u.party[i]) continue;
        if (!(live.roster || []).some((x) => x.uid === u.party[i])) continue;
        const out = live.heroes[i];
        if (out && Object.values(out.equipment || {}).some(Boolean)) await sendCmd({ type: 'unequipAll', heroUid: out.uid });
        await sendCmd({ type: 'swapHero', rosterUid: u.party[i], slot: i });
        await sleep(400);
      }
      const live = liveSave();
      const changes = [];
      u.eq.forEach((e) => { const hi = live.heroes.findIndex((h) => h.uid === e.uid); if (hi < 0) return; SLOTS.forEach((sl) => { if (e.slots[sl]) changes.push({ hero: hi, slot: sl, to: { uid: e.slots[sl] } }); }); });
      for (const [uid, pet] of (u.pets || [])) {
        const h = liveSave().heroes.find((x) => x.uid === uid);
        if (h && pet != null && h.petUid !== pet && (liveSave().pets || []).some((p) => p.uid === pet)) await sendCmd({ type: 'equipPet', heroUid: uid, petUid: pet });
      }
      return await apply({ changes }, status);
    }
  }

  // ------------------------------------------------------------ automatic lineup
  /**
   * Look-ahead for rarer stored heroes: a higher rarity grows more per level, so a hero who only ties (or loses)
   * at today's level can pull far ahead later. When a stored hero is rarer than the one they'd replace, every
   * lineup is simulated again CFG.futureLevels levels ahead (party raised too; their weapon refined like the one
   * it replaces only if the automatic forge is on, since nothing else would refine it). Picked when it beats the
   * current lineup there by CFG.futureMinGain with no wipes and as many boss wins. Cached per roster.
   */
  let FUTURE = null;
  /** A typical Trait Seed roll for h's empty slot: the median (by odds) of every possible trait, ranked by the team
   *  score with h in the party (the hero of the same role steps aside, else the least rare one). Party traits count. */
  function seedMedian(s, h, R) {
    const odds = traitOdds(h, (h.traits || []).length);
    if (!odds.length) return null;
    const { X5 } = GAME, focus = lsGet(LS.focus, 'caca'), mix = monsterMix(s.mapId, focus), pool = monsterPool(s.mapId, focus, null);
    const party = s.heroes.slice();
    let k = party.findIndex((x) => x.uid === h.uid);
    if (k < 0) k = party.findIndex((x) => roleOf(x, R) === roleOf(h, R));
    if (k < 0) k = party.reduce((b, x, i) => ((x.rarity || 0) < (party[b].rarity || 0) ? i : b), 0);
    const at = (hh) => { const heroes = party.map((x, i) => (i === k ? hh : x)); return { sv: { ...s, heroes }, heroes }; };
    const role = at(h).heroes.map((x) => roleOf(x, R));
    const b0 = at(h), ref = b0.heroes.map((x) => { const st = X5(b0.sv, x); return st.maxHp * (100 + (st.def || 0)) / 100 / (1 - Math.min(0.75, st.evade || 0)) / Math.max(0.05, intakeMul(st, x, mix)) / CFG.survHorizonS; });
    const score = (tr) => {
      const { sv, heroes } = at({ ...h, traits: tr }), sts = heroes.map((x) => X5(sv, x)), tc = teamCtx(sts);
      return teamScore(sts.map((st, i) => ({ st, m: model(st, heroes[i], { ...tc, hunt: focus !== 'chefe', aoeTargets: CFG.aoeTargets[focus] ?? 3, refInc: ref[i], nHeroes: heroes.length, mix, pool }) })), role);
    };
    const rows = odds.map((o) => ({ o, v: score([...(h.traits || []), o.t]) })).sort((a, b) => a.v - b.v);
    let acc = 0;
    for (const r of rows) { acc += r.o.p; if (acc >= 0.5) return r.o.t; }
    return rows[rows.length - 1].o.t;
  }
  async function futurePick(P, live, block, say) {
    const sig = advSig(live).split('|').slice(0, 2).join('|');
    if (FUTURE && FUTURE.sig === sig && FUTURE.until > Date.now()) return FUTURE.pick;
    const core = live.heroes.filter((h) => h.baseLevel >= P.level - CFG.levelGap); // not a hero who is leveling
    const floor = Math.min(...(core.length ? core : live.heroes).map((h) => h.rarity || 0));
    // only heroes really behind: one within CFG.levelGap of the party is a farming hero swapped out (say, for a tank
    // leveling), and "put them back" read as a gain made the leveler step aside for no reason
    const rare = (live.roster || []).filter((h) => (h.rarity || 0) > floor && h.baseLevel < P.level - CFG.levelGap && !(block[h.uid] > Date.now()));
    let pick = null;
    if (rare.length) {
      const L2 = P.level + CFG.futureLevels;
      const s = clone(live);
      s.heroes.forEach((h) => { if (h.baseLevel < L2) { h.baseLevel = L2; h.baseXp = 0; } });
      // your rule (Dec 13): the ceiling counts evolution too, a normal step every hero gets (Lv 35 + a fragment): from
      // Lv 35 everyone here is simulated evolved (+15% stats, the evolved skills), the stored heroes and the party alike,
      // so a hero who happens to be evolved already doesn't beat a rarer one who isn't yet. Only this copy changes
      if (L2 >= 35) for (const h of [...s.heroes, ...(s.roster || [])]) if (h.subclassId && !h.evolved) { h.evolved = true; delete h.equippedSkills; }
      // the 2nd trait: an empty slot counts as a typical roll (the median of its odds by team score) only when this account
      // can really grow it now: a Trait Seed in the bag and the gold the game charges for that rarity (your note, Dec 17:
      // 250M Legendary, 500M Immortal, 1B Arcane+; not worth buying seeds for now). Seeds and gold are shared out in
      // order (the party first, then the rarer stored heroes). Only this copy changes
      const R0 = loadRoles(), seeded = [];
      let seeds = (live.materials || {}).semente_de_traco || 0, gold = Math.max(0, (live.gold || 0) - CFG.forgeReserve);
      const seedGold = (h) => { const c = GAME.seedCost; return Array.isArray(c) && c[h.rarity] != null ? c[h.rarity] : null; };
      for (const h of [...s.heroes, ...(s.roster || []).filter((x) => rare.some((r) => r.uid === x.uid))]) {
        if (seeds < 1 || (h.rarity || 0) < 3 || (h.traits || []).length !== 1) continue;
        const g = seedGold(h);
        if (g == null || !(g > 0) || g > gold) continue;
        const t = seedMedian(s, h, R0);
        if (t) { h.traits = [...h.traits, clone(t)]; seeded.push(h.uid); seeds--; gold -= g; }
      }
      const forge = lsGet(LS.autoForge, false);
      say(`Looking ahead: would a rarer hero be stronger at Lv ${L2}?`);
      const F = await planParty(s, loadRoles(), lsGet(LS.focus, 'caca'), { keepRoles: lsGet('sfOtim.partyKeepRoles', true), equalWeapon: forge }, say);
      const c = F.cur;
      const rar = (uid) => ((live.heroes.find((h) => h.uid === uid) || (live.roster || []).find((h) => h.uid === uid)) || {}).rarity || 0;
      // the biggest gain among the lineups that qualify, a tie going to one that brings in a DPS (a rarer tank for a
      // tank is no choice between roles: it simply wins on its gain)
      const heroOf = (uid) => live.heroes.find((h) => h.uid === uid) || (live.roster || []).find((h) => h.uid === uid);
      // your rule (Dec 13): a rarer hero for one of the same role (an Arcane tank for an Immortal tank) is a no-brainer:
      // higher stats at the same level and gear, so it only has to be no worse there. A tank adds little hunting XP,
      // so the usual +CFG.futureMinGain XP/h would keep it out for good
      const R = loadRoles(), role = (uid) => roleOf(heroOf(uid) || {}, R);
      const sameUp = (x) => x.inc.every((h, i) => role(h.uid) === role(x.out[i].uid) && rar(h.uid) > rar(x.out[i].uid));
      const ok = F.finals.slice(1).filter((x) => x.sims.length === 1 && x.inc.some((h, i) => rar(h.uid) > rar(x.out[i].uid))
        && x.hunt && c.hunt && x.hunt.xph >= c.hunt.xph * (1 + (sameUp(x) ? 0 : CFG.futureMinGain)) && !x.hunt.wipes
        && (!x.boss || !c.boss || x.boss.wins >= c.boss.wins) && x.inc.every((h) => !(block[h.uid] > Date.now()) && upOk(heroOf(h.uid))));
      const f = benefitOrder(ok, (x) => x.hunt.xph, (x) => x.inc.some((h) => isDps(heroOf(h.uid))))[0];
      if (f) pick = { f, gain: f.hunt.xph / c.hunt.xph - 1, why: `At Lv ${L2} this lineup simulates ${fmtK(f.hunt.xph)} XP/h vs ${fmtK(c.hunt.xph)} now (${f.inc.map((h) => `${h.name} is ${RARITY(rar(h.uid)).toLowerCase()}`).join(', ')})`
        + (f.inc.some((h) => seeded.includes(h.uid)) ? ' · counting a typical Trait Seed roll for the empty 2nd trait (a seed and its gold are on hand)' : '') };
    }
    FUTURE = { sig, pick, until: Date.now() + (pick ? 12 : 1) * 3600 * 1000 }; // a 'nobody' answer is re-checked hourly
    return pick;
  }
  const fmtK = (v) => (v >= 1e6 ? (v / 1e6).toFixed(2) + 'M' : Math.round(v / 1000) + 'k');
  const swapText = (f) => f.inc.map((h, i) => `${f.out[i].name} → ${h.name}`).join(', ');
  /** Same as "Use this lineup", without the question: undo snapshot, swap, move pets, re-fit gear, free points. */
  async function swapLineup(f, say) {
    undoSnap('lineup change');
    await applyParty(f, say);
    await sleep(500);
    const plan = runOptimize();
    if (plan.changes.length) await apply(plan, say);
    await applyFreeSkills(runOptimize(), say);
    PARTY = null; ADV_PARTY_SIG = ''; LAST_SIG = '';
  }
  /**
   * Picks what the party planner found and acts on it:
   *  - a lineup that's stronger right now: swaps it in;
   *  - a lineup that wins once a stored hero catches up: gives that hero the training of spare heroes (level
   *    transfer; never a hero the planner or a fusion wants), then swaps them in to level by playing. While they
   *    level, they're never swapped out for a stronger-today lineup. One hero at a time; done at the planned level.
   * Returns the hero who just joined to level (the caller checks a safe map exists), or null.
   */
  /** Level transfer to these heroes from spare ones (30% of the donor's XP; never a fusion partner or planner pick). */
  async function train(want, parts, say) {
    if (!advCfg('transfer', true) || !GAME.xferResult) return;
    for (let n = 0; n < 3; n++) {
      GROW = planGrow();
      const s = liveSave();
      const fodder = (uid) => {
        const d = (s.roster || []).find((r) => r.uid === uid);
        return !d || GROW.heroes.some((f) => !f.need && (f.partners || []).some((p) => p.uid === uid)); // ready fusions only
      };
      const x = GROW.xfer.find((v) => want.includes(v.recv.uid) && v.best && s.gold - v.best.gold >= CFG.forgeReserve && !fodder(v.best.donor.uid));
      if (!x) break;
      parts.push(await doTransfer(x, say));
    }
  }
  async function autoLineup(parts, say) {
    const live = liveSave();
    let L = advCfg('leveling', null);
    if (L) {
      const h = live.heroes.find((x) => x.uid === L.uid);
      if (!h || h.baseLevel >= L.target || Date.now() > L.until) {
        advSet('leveling', null);
        if (h && h.baseLevel >= L.target) parts.push(`${L.name} caught up (Lv ${h.baseLevel})`);
        L = null;
      }
    }
    const P = PARTY, c = P.cur;
    // your rule: fragments first, with the stronger party. While the party hunts class fragments (today's rolls not used
    // up), a hero leveling with the party steps out so the faster lineup kills more bosses and alphas, and no one joins
    // to level; they come back (at the leveling spot) once the rolls are done, until their target (a tank/healer even
    // inside the usual interval). Party-roles levelers stay: you asked for those roles.
    const fragPhase = fragWanted(live).length > 0;
    const heroBy = (u) => live.heroes.find((h) => h.uid === u) || (live.roster || []).find((h) => h.uid === u);
    // a tank or healer levels as the catch-up (your best one, below) or as a real upgrade: rarer than every other one of
    // that role you own (an Epic Lv 3 tank isn't worth restarting from when an Epic Lv 16 one is already leveling)
    // your rule (Dec 16): never level a hero whose copy (same subclass, at least as rare and evolved alike) is already
    // far ahead: same kit and stats, so only the traits differ, and a trait can be rerolled; the XP is better spent on
    // the one already there. (A friend's Lv 1 Stormcaller was leveled to replace their Lv 93 one over a trait.)
    const aheadCopy = (u) => { const n = heroBy(u); if (!n) return null;
      return [...live.heroes, ...(live.roster || [])].filter((o) => o.uid !== u && o.subclassId === n.subclassId && o.element === n.element && (o.rarity || 0) >= (n.rarity || 0)
        && (o.evolved || !n.evolved) && o.baseLevel > n.baseLevel + CFG.levelGap).sort((a, b) => b.baseLevel - a.baseLevel)[0] || null; };
    const levelWorth = (u) => {
      const h = heroBy(u), R0 = loadRoles(); if (!h || aheadCopy(u)) return false;
      const r = roleOf(h, R0); if (r !== 'tank' && r !== 'heal') return true;
      return [...live.heroes, ...(live.roster || [])].every((x) => x.uid === u || roleOf(x, R0) !== r || (x.rarity || 0) < (h.rarity || 0));
    };
    if (L && L.why !== 'roles' && L.why !== 'support' && L.why !== 'push' && aheadCopy(L.uid)) {
      const o = aheadCopy(L.uid);
      advSet('leveling', null);
      parts.push(`${L.name} stops leveling: ${o.name} (Lv ${o.baseLevel}) is the same class and rarity and already far ahead, so it plays instead`);
      L = null;
    }
    if (L && L.why === 'future' && !levelWorth(L.uid)) {
      advSet('leveling', null);
      parts.push(`${L.name} no longer held in the party to level: not rarer than the ${roleOf(heroBy(L.uid) || {}, loadRoles()) === 'tank' ? 'tank' : 'healer'} you already have`);
      L = null;
    }
    {
      const sr = survivorRole(live, loadRoles()), lr = L && roleOf(heroBy(L.uid) || {}, loadRoles());
      if (L && L.why !== 'roles' && L.why !== 'push' && sr && (lr === 'tank' || lr === 'heal') && lr !== sr) {
        advSet('leveling', null);
        parts.push(`${L.name} stops leveling in the party: it carries a ${sr === 'heal' ? 'healer' : 'tank'} instead, and the strongest lineup comes back`);
        L = null;
      }
    }
    const isSupport = (x) => x.why === 'support' || (!x.why && ['tank', 'heal'].includes(roleOf(live.heroes.find((h) => h.uid === x.uid) || {}, loadRoles())));
    if (L && fragPhase && L.why !== 'roles' && L.why !== 'push') {
      advSet('leveling', null);
      if (isSupport(L)) advSet('supportPaused', { uid: L.uid, name: L.name, t: Date.now() });
      else advSet('futurePaused', { uid: L.uid, name: L.name, target: L.target, t: Date.now() });
      parts.push(`${L.name} steps out while the party hunts class fragments (the stronger lineup finds them faster); back to leveling once today's fragment rolls are used up`);
      L = null;
    }
    if (L && (L.why === 'support' || (!L.why && ['tank', 'heal'].includes(roleOf(live.heroes.find((h) => h.uid === L.uid) || {}, loadRoles()))))) {
      const role = roleOf(live.heroes.find((h) => h.uid === L.uid) || {}, loadRoles());
      const lh = [...live.heroes, ...(live.roster || [])].find((h) => h.uid === L.uid);
      const tg = supportTarget(live, loadRoles(), L.uid, supportNeeded(P, role, loadRoles()), P.level);
      if (!lh || lh.baseLevel >= tg) {
        advSet('leveling', null);
        parts.push(`${L.name} done leveling (Lv ${lh ? lh.baseLevel : '?'}, ${CFG.supportBehind} below your lowest DPS): the faster lineup can come back`);
        L = null;
      } else if (tg !== L.target) { L = { ...L, target: tg, why: 'support' }; advSet('leveling', L); }
    }
    const fresh = (f) => f.out.every((h) => live.heroes.some((x) => x.uid === h.uid)) && f.inc.every((h) => (live.roster || []).some((x) => x.uid === h.uid));
    // faster hunting never at the cost of bosses: a lineup that wins fewer boss fights (no tank to hold it…) isn't better
    const copySwap = (f) => f.inc.some((h) => { const n = heroBy(h.uid); return n && f.out.some((o) => { const x = heroBy(o.uid);
      return x && x.subclassId === n.subclassId && x.rarity === n.rarity && x.element === n.element && !!x.evolved === !!n.evolved; }); });
    const better = (f) => f.hunt && c.hunt && f.hunt.xph > c.hunt.xph * (copySwap(f) ? 1 + CFG.traitSwapMin : 1.03) && f.hunt.wipes <= c.hunt.wipes && (!f.boss || !c.boss || f.boss.wins / Math.max(1, f.boss.runs) >= c.boss.wins / Math.max(1, c.boss.runs));
    const keepsLeveler = (f) => !L || !f.out.some((h) => h.uid === L.uid);
    const simUids = (f) => f.inc.filter((h) => f.sims.some((s) => s.name === h.name)).map((h) => h.uid);
    const block = advCfg('levelBlock', {}), roles = loadRoles(), tpl = partyTemplate();
    const blocked = (f) => simUids(f).some((u) => block[u] > Date.now());
    // a real player never drops two fresh heroes into a party at once: at most one hero below the party's level joins
    // per swap, and they level (spare heroes' training first, then an easier spot) before the next one comes
    const oneNew = (f) => f.sims.length <= 1;
    // a lineup whose low hero is brought in: train them, swap, and mark them as the hero being leveled
    const join = async (f, note, why, target = P.level) => {
      const want = simUids(f);
      if (want.length) await train(want, parts, say); // spare heroes' training first: instant levels for gold
      say(`Swapping in ${swapText(f)}${want.length ? ' to level up' : ''}…`);
      await swapLineup(f, say);
      if (!want.length) { parts.push(`New lineup: ${swapText(f)} (${note})`); return null; }
      const hero = f.inc.find((h) => h.uid === want[0]);
      const lv = (liveSave().heroes.find((h) => h.uid === want[0]) || {}).baseLevel;
      if (lv != null && lv >= target) { parts.push(`New lineup: ${swapText(f)} (${note}; caught up by level transfer)`); return null; }
      advSet('leveling', { uid: want[0], name: hero.name, target, until: Date.now() + 72 * 3600 * 1000, why: why || '' });
      if (why === 'support') advSet('supportPaused', null);
      if (why === 'future') advSet('futurePaused', null);
      parts.push(`New lineup: ${swapText(f)} (${note}; ${hero.name} levels up from Lv ${lv} to ${target} while playing)`);
      return { uid: want[0], name: hero.name };
    };
    // the Swordsman test: once Immortal, it joins once in place of the party's lowest-level damage dealer (the sims'
    // pick, Dec 19: Ninja 17768) and levels by playing, held like any leveling hero. Only when nobody else is leveling;
    // after that the planner judges it like everyone else (it's never forced back in)
    {
      const m = pushFocus(live), P0 = advCfg('swordPush', null) || {};
      if (m && m.rarity >= SWP_RAR && !L && !P0.joined && (live.roster || []).some((h) => h.uid === m.uid) && !live.heroes.some((h) => h.subclassId === SWP_SUB)) {
        const out = live.heroes.filter((h) => !['tank', 'heal'].includes(roleOf(h, roles))).sort((a, b) => a.baseLevel - b.baseLevel)[0];
        if (out) {
          advSet('swordPush', { ...P0, joined: Date.now(), out: out.name });
          const f = { inc: [{ uid: m.uid, name: m.name }], out: [{ uid: out.uid, name: out.name }], pets: out.petUid != null ? [{ to: m.uid, petUid: out.petUid }] : [], sims: [{ name: m.name }] };
          return join(f, 'the Swordsman test', 'push');
        }
      }
    }
    // 1. your party roles (Party tab): a party that doesn't have them gets the best lineup that does, even if it
    // hunts slower (you asked for it). Checked lineups first (real hunt and boss), then the fast score.
    if (tpl && !fitsTemplate(live.heroes, roles, tpl)) {
      const ok = (f) => f.inc.length && fresh(f) && oneNew(f) && keepsLeveler(f) && !blocked(f) && !(f.invest && f.invest.length);
      const heroOf = (u) => live.heroes.find((h) => h.uid === u) || (live.roster || []).find((h) => h.uid === u);
      const checked = P.finals.slice(1).filter((f) => ok(f) && fitsTemplate(f.vs.heroes, roles, tpl) && f.hunt)
        .sort((a, b) => (a.hunt.wipes - b.hunt.wipes) || (b.hunt.xph - a.hunt.xph))[0];
      const fit = checked || (P.ranked || []).filter((r) => !r.cur && r.uids && ok(r) && fitsTemplate(r.uids.map(heroOf).filter(Boolean), roles, tpl)).sort((a, b) => b.t - a.t)[0];
      if (fit) return join(fit, `your party roles: ${tpl.slice(0, live.heroes.length).map((r) => TPL_NAME[r]).join(' · ')}`, 'roles');
    }
    {
      const sr = survivorRole(live, roles), has = (hs) => hs.some((h) => roleOf(h, roles) === sr);
      if (sr && !has(live.heroes)) {
        const rate = (x) => (x.boss && x.boss.runs ? x.boss.wins / x.boss.runs : 0);
        const fit = P.finals.slice(1).filter((f) => f.inc.length && fresh(f) && keepsLeveler(f) && !f.sims.length && !(f.invest && f.invest.length) && f.hunt && has(f.vs.heroes))
          .sort((a, b) => (a.hunt.wipes - b.hunt.wipes) || (rate(b) - rate(a)) || (b.hunt.xph - a.hunt.xph))[0];
        if (fit) {
          say(`Swapping in ${swapText(fit)}…`);
          await swapLineup(fit, say);
          parts.push(`New lineup: ${swapText(fit)} (the strongest with a ${sr === 'heal' ? 'healer' : 'tank'} to keep it alive)`);
          return null;
        }
      }
    }
    const cands = P.finals.slice(1).filter((f) => f.inc.length && fresh(f) && better(f) && keepsLeveler(f) && !(f.invest && f.invest.length));
    const now = cands.find((f) => !f.sims.length);
    if (now) {
      say(`Swapping in a stronger lineup: ${swapText(now)}…`);
      await swapLineup(now, say);
      parts.push(`New lineup: ${swapText(now)} (stronger now)`);
      return null;
    }
    // safety net: a hero far below the party who isn't leveling (left behind when their leveling ended, or by hand)
    // only dies where the party farms. Any ready lineup without them that wipes no more and wins as many boss fights
    // goes in, even under the usual 3% margin and before its refining; none: said once, so it never stays silent
    {
      const lv = live.heroes.map((h) => h.baseLevel).sort((a, b) => b - a), top2 = lv[1] != null ? lv[1] : lv[0];
      const stray = live.heroes.filter((h) => h.baseLevel < top2 - CFG.levelGap && (!L || h.uid !== L.uid));
      if (stray.length) {
        const rate = (x) => (x.boss && x.boss.runs ? x.boss.wins / x.boss.runs : 0);
        const out = (f) => stray.every((h) => f.out.some((o) => o.uid === h.uid));
        // a lineup that also wants some refining is taken too: the gear is re-fitted on the swap and the forge refines
        // afterwards (Ninja with today's shurikens still far beats a hero who only dies)
        const fix = P.finals.slice(1).filter((f) => f.inc.length && fresh(f) && out(f) && keepsLeveler(f) && !f.sims.length
          && f.hunt && c.hunt && f.hunt.wipes <= c.hunt.wipes && rate(f) >= rate(c)).sort((a, b) => b.hunt.xph - a.hunt.xph)[0];
        if (fix) {
          say(`Swapping out ${stray.map((h) => h.name).join(', ')} (far below the party, not leveling)…`);
          await swapLineup(fix, say);
          parts.push(`New lineup: ${swapText(fix)} (${stray.map((h) => `${h.name} Lv ${h.baseLevel}`).join(', ')} was far below the party and not leveling)`);
          return null;
        }
        const k = stray.map((h) => h.uid).join(',');
        if (advCfg('strayNoted', '') !== k) { advSet('strayNoted', k); parts.push(`${stray.map((h) => `${h.name} (Lv ${h.baseLevel})`).join(', ')} is far below the party and not leveling, but no ready lineup replaces them yet`); }
      }
    }
    // the best stored hero to level (checked lineups first, then the look-ahead), and how much their lineup gains
    // a hero you marked 'off' is never brought in to level (the gain decides the rest)
    const dpsIn = (f) => f.inc.every((h) => upOk(live.heroes.find((x) => x.uid === h.uid) || (live.roster || []).find((x) => x.uid === h.uid), roles));
    let LATER;
    const later = async () => {
      if (LATER !== undefined) return LATER;
      // a fair comparison: the newcomer is simulated at the party's level, so whoever goes out must be near it too, or
      // the newcomer must be rarer (else it only measures levels, not heroes)
      const fair = (f) => simUids(f).every((u) => { const i = f.inc.findIndex((h) => h.uid === u), o = f.out[i] && heroBy(f.out[i].uid), n = heroBy(u);
        return levelWorth(u) && (!o || (n && (n.rarity || 0) > (o.rarity || 0)) || o.baseLevel >= P.level - CFG.levelGap); });
      const x = cands.find((f) => f.sims.length && oneNew(f) && dpsIn(f) && fair(f) && f.hunt.xph >= c.hunt.xph * (1 + CFG.investMinGain) && !blocked(f));
      if (x) return (LATER = { f: x, gain: x.hunt.xph / c.hunt.xph - 1 });
      const fp = await futurePick(P, live, block, say);
      return (LATER = fp && dpsIn(fp.f) && fp.f.inc.every((h) => levelWorth(h.uid)) ? { f: fp.f, gain: fp.gain || 0 } : null);
    };
    // your rule: the bigger gain levels first. A tank/healer catch-up gives the leveling slot to a stored hero whose lineup
    // wins by CFG.investBigGain+ at their level, and comes back afterwards (even inside the usual interval)
    if (L && !fragPhase && isSupport(L)) {
      const lt = await later();
      // a lineup that drops the leveler itself doesn't count: with the tank/healer leveling in the party, "a DPS in
      // their place" looks like a big gain (a support adds little XP/h) and it would undo the catch-up
      if (lt && lt.gain >= CFG.investBigGain && !lt.f.out.some((o) => o.uid === L.uid)) {
        advSet('leveling', null);
        advSet('supportPaused', { uid: L.uid, name: L.name, t: Date.now() });
        parts.push(`${L.name} steps aside: ${lt.f.inc.map((h) => h.name).join(', ')} gains more (+${Math.round(lt.gain * 100)}% XP/h at their level) and levels first`);
        L = null;
      }
    }
    if (L) { await train([L.uid], parts, say); return null; } // one hero levels at a time; spare heroes' training helps
    if (fragPhase) return null; // no one joins to level while the party hunts class fragments
    // a hero who stepped out for fragment hunting comes back to their target
    const fz = advCfg('futurePaused', null);
    if (fz) {
      const h = (live.roster || []).find((x) => x.uid === fz.uid);
      if (!h || h.baseLevel >= fz.target || !levelWorth(fz.uid) || Date.now() - fz.t > 3 * 24 * 3600 * 1000) advSet('futurePaused', null);
      else {
        const f = (P.ranked || []).filter((r) => !r.cur && r.inc && r.inc.length === 1 && r.inc[0].uid === fz.uid && fresh(r) && !blocked(r)).sort((a, b) => b.t - a.t)[0];
        if (f) return join(f, 'back to leveling after fragment hunting', 'future', fz.target);
      }
    }
    { const lt = await later(); if (lt && lt.gain >= CFG.investBigGain) return join(lt.f, `stronger once they catch up (+${Math.round(lt.gain * 100)}% XP/h at their level)`, 'future'); }
    // 2. harder content (dungeons, trials, the Depths) needs a real tank and healer, not just farm speed: the best one
    // of each you own levels to CFG.supportBehind below the lowest DPS (your rule), or to the party when content needs one
    // (supportGap). One that fell behind joins in place of the hero
    // whose absence costs the least, levels up, then the fastest farming lineup is free to come back.
    const sup = supportNeed(live, roles, block);
    // your rule (Dec 15): a party without its survivor (healer, or tank when you own no healer) always levels one in
    const needS = sup && sup.behind && (supportNeeded(P, sup.role, roles) || !live.heroes.some((h) => roleOf(h, roles) === sup.role));
    if (sup && (needS || sup.catchUp)) {
      const f = (P.ranked || []).filter((r) => !r.cur && r.inc && r.inc.length === 1 && r.inc[0].uid === sup.h.uid && fresh(r) && keepsLeveler(r)
        && !['tank', 'heal'].includes(roleOf(live.heroes.find((h) => h.uid === r.out[0].uid) || {}, roles))).sort((a, b) => b.t - a.t)[0];
      const rn = sup.role === 'tank' ? 'tank' : 'healer';
      if (f) return needS ? join(f, `${sup.h.name} is your best ${rn} and was ${sup.gap} levels behind: ${live.heroes.some((h) => roleOf(h, roles) === sup.role) ? 'the real checks show the party needs one' : `the party always carries a ${rn} to survive dungeons, the World Boss and the Depths`}`, 'support')
        : join(f, `${sup.h.name} is your best ${rn}: it levels to ${CFG.supportBehind} below your lowest DPS (Lv ${sup.low}), then the faster lineup comes back`, 'support', sup.target);
    }
    // 3. bringing in a low-level hero costs the party strength for the whole time they level (Lv 26→39 is ~10M XP,
    // about a day): only worth it for a big, lasting gain at their target level, not a 3% one
    const lt = await later();
    if (!lt) return null;
    return join(lt.f, 'stronger once they catch up', 'future');
  }
  /** Your rule: a tank or healer far behind is brought in to level only when content needs one, so their leveling isn't
   *  wasted if a better one comes along. Needed = a checked lineup with that role (the real combat checks of the party
   *  plan, the current party included, stored heroes simulated at the party's level) does clearly better at the hard
   *  parts than the best checked lineup without one: fewer wipes while hunting, or the stage boss won 2+ times more in
   *  10, or won comfortably (CFG.travelBossWin) where none without one does. */
  /** Your rule (Dec 13): when an upgrade (levels, rarity, gear, books, tomes, traits…) has to choose between heroes, it
   *  goes where the party gains most, and a tie goes to the DPS. Where nothing measures the gain, every choice is a tie:
   *  the DPS first, then the others (never nobody). Weapons strictly first stays its own rule. */
  /** 1 for a DPS (the tiebreak's favourite), else 0. */
  function isDps(h, roles = loadRoles()) { return h && roleOf(h, roles) === 'dps' ? 1 : 0; }
  /** A hero who takes upgrades at all (not one you marked 'off'). */
  function upOk(h, roles = loadRoles()) { return roleOf(h || {}, roles) !== 'off'; }
  /** Does option A (value va, DPS flag da) beat B? The bigger party gain wins; within CFG.dpsTie of each other it's a
   *  tie, and a tie goes to the DPS. */
  function beats(va, da, vb, db) {
    const hi = Math.max(Math.abs(va), Math.abs(vb));
    return Math.abs(va - vb) <= hi * CFG.dpsTie && da !== db ? da > db : va > vb;
  }
  /** The list ordered by that rule: each next pick is the biggest gain left, or a DPS tied with it. */
  function benefitOrder(list, valOf, dpsOf) {
    const rest = list.map((x) => ({ x, v: valOf(x), d: dpsOf(x) ? 1 : 0 })), out = [];
    while (rest.length) {
      let bi = 0;
      for (let i = 1; i < rest.length; i++) if (beats(rest[i].v, rest[i].d, rest[bi].v, rest[bi].d)) bi = i;
      out.push(rest.splice(bi, 1)[0].x);
    }
    return out;
  }
  function supportNeeded(P, role, roles) {
    if (!P || !P.cur || !P.cur.hunt) return false;
    const rate = (x) => (x.boss && x.boss.runs ? x.boss.wins / x.boss.runs : 0);
    const opts = [P.cur, ...P.finals.slice(1)].filter((x) => x.hunt && x.vs);
    const has = (x) => x.vs.heroes.some((h) => roleOf(h, roles) === role);
    const withR = opts.filter(has), without = opts.filter((x) => !has(x));
    if (!withR.length) return false;
    if (!without.length) return true; // every checked lineup has one: nothing shows the party doing without
    const wipes0 = Math.min(...without.map((x) => x.hunt.wipes)), rate0 = Math.max(...without.map(rate));
    return withR.some((x) => x.hunt.wipes < wipes0 || rate(x) >= rate0 + 0.2 || (rate(x) >= CFG.travelBossWin && rate0 < CFG.travelBossWin));
  }
  /** The best tank or healer you own (rarest, then highest level) when none of that role is in the party:
   *  - catchUp (your rule): more than CFG.supportBehind + CFG.supportHyst levels below the party's lowest DPS; they level
   *    to CFG.supportBehind below it (target);
   *  - behind: more than CFG.supportGap below the party's middle hero (they level to the party only when content needs
   *    them, supportNeeded).
   *  The one furthest behind first. */
  // the party's DPS within CFG.levelGap of its highest hero (the ones actually farming; not a hero far behind)
  const farmDps = (heroes, roles) => { const top = Math.max(0, ...heroes.map((h) => h.baseLevel || 0)); return heroes.filter((h) => roleOf(h, roles) === 'dps' && (h.baseLevel || 0) >= top - CFG.levelGap); };
  /** Your rule (Dec 15): the strongest party always, carrying one hero who keeps it alive for dungeons, the World Boss
   *  and the Depths: a healer when you own one, a tank only when you own no healer. Null: you own neither. */
  function survivorRole(save, roles = loadRoles()) {
    const all = [...(save.heroes || []), ...(save.roster || [])].filter((h) => !GAME || GAME.F[h.classId]);
    return all.some((h) => roleOf(h, roles) === 'heal') ? 'heal' : all.some((h) => roleOf(h, roles) === 'tank') ? 'tank' : null;
  }
  function supportNeed(live, roles, block) {
    const party = live.heroes;
    if (party.length < 2) return null;
    const lv = party.map((h) => h.baseLevel).sort((a, b) => a - b), mid = lv[Math.floor((lv.length - 1) / 2)];
    // the farming DPS: a hero far below the party (one just joined to level) isn't the bar a tank/healer catches up to
    const dps = farmDps(party, roles).map((h) => h.baseLevel);
    const low = dps.length ? Math.min(...dps) : lv[0];
    const all = [...party, ...(live.roster || [])].filter((h) => GAME.F[h.classId]);
    const out = [];
    const sr = survivorRole(live, roles);
    for (const role of ['tank', 'heal']) {
      if (role !== sr) continue; // only the survivor role catches up (no tank while you own a healer)
      if (party.some((h) => roleOf(h, roles) === role)) continue; // one is playing: they level with the party
      const best = all.filter((h) => roleOf(h, roles) === role).sort((a, b) => (b.rarity || 0) - (a.rarity || 0) || b.baseLevel - a.baseLevel)[0];
      if (!best || block[best.uid] > Date.now()) continue;
      const pz = advCfg('supportPaused', null); // stepped out for fragment hunting (3 days at most)
      const resume = !!(pz && pz.uid === best.uid && Date.now() - pz.t < 3 * 24 * 3600 * 1000);
      const catchUp = best.baseLevel < low - CFG.supportBehind - (resume ? 0 : CFG.supportHyst), behind = best.baseLevel < mid - CFG.supportGap;
      if (!catchUp && !behind) continue;
      out.push({ role, h: best, gap: mid - best.baseLevel, catchUp, behind, target: low - CFG.supportBehind, low });
    }
    return out.sort((a, b) => b.gap - a.gap)[0] || null;
  }
  /** The level a support leveler (your best tank/healer, out of the party before) stops at: the party's lowest DPS minus
   *  CFG.supportBehind; the party's level when content needs one. */
  function supportTarget(live, roles, uid, needed, partyLevel) {
    if (needed) return partyLevel;
    const dps = farmDps(live.heroes.filter((h) => h.uid !== uid), roles).map((h) => h.baseLevel);
    return (dps.length ? Math.min(...dps) : partyLevel) - CFG.supportBehind;
  }

  // ------------------------------------------------------------ the loop
  const advSig = (s) => [s.heroes.map((h) => `${h.uid}.${h.rarity}.${Math.floor(h.baseLevel / 2)}.${(h.traits || []).map((t) => t.id).join('+')}`).join(','),
    (s.roster || []).map((h) => `${h.uid}.${h.rarity}`).join(','), (s.pets || []).map((p) => `${p.uid}.${p.rarity}`).join(','),
    (s.unlockedMaps || []).length, JSON.stringify(s.stageProgress || {}), runes(s), scrolls(s), (s.daily || {}).day, Math.floor(Math.log2(1 + (s.gold || 0))),
    // daily quests: a new day's posters, or one just finished (a quest detour ends there)
    (s.board || {}).day, ((s.board || {}).posters || []).filter((p) => p.state === 'done').length].join('|');
  let ADV_LAST_SIG = '', ADV_LAST_RUN = 0, ADV_PARTY_SIG = '';
  async function advisorCycle(manual) {
    if (ADV_RUNNING || BUSY || pausedWhy()) { if (manual) setStatus('Busy with something else: try again in a moment.'); return; }
    const save = liveSave(); if (!save || save.dungeon) return;
    if (!manual && !anyAuto()) return; // every switch off: nothing to plan or do (no simulations either)
    ADV_RUNNING = true; BUSY = true; window.__sfoWork = true; setBtn();
    townBatchStart();
    const say = manual ? setStatus : doing;
    const parts = [];
    try {
      await loadGame(say);
      reportSnap();
      priceRecord();
      try { await syncGameSettings(parts); } catch (e) { log('game settings', e); }
      // item swap between your accounts (when on): before the chores, so the cleanup knows what to leave for the others
      try { await mailSwapStep(parts, say); } catch (e) { parts.push('Item swap skipped: ' + gameMsg(e.message)); }
      // 0) chores: pass rewards, Mara's earnings and listings, the Depths
      { // each daily job follows its own switch (inside)
        try { await chores(parts, say); } catch (e) { parts.push('Chores skipped: ' + gameMsg(e.message)); }
        if (CAMP_BY_US) { try { await leaveCamp(); } catch (_) { /* carry on */ } CAMP_BY_US = false; }
      }
      // 1) daily dungeons (once per day, or when asked): every run is fought at the richest difficulty the party wins
      // CFG.dungeonWinMin+ of the time in sims. While runs are left (none winnable yet) it looks again every 2 h.
      // (a step of its own: when it waited only for the lineup plan, it runs again right after step 2 plans it)
      let dgPlanWait = false;
      const dungeonStep = async () => {
        if (advCfg('dungeons', true) && (manual || (advCfg('dgDay', '') !== dgKey(save) && Date.now() > advCfg('dgNext', 0)))) {
          let swapped = false;
          try {
            // a party left swapped by an interrupted run goes back first (so the snapshot is the real farming party)
            const u0 = lsGet(DEPTHS_SNAP, null);
            if (u0 && !advCfg('depthsRun', null)) { await restoreSnap(u0, say); localStorage.removeItem(DEPTHS_SNAP); }
            // no runs left (played by you, or a mark from an older version): no party swap for nothing
            if ((await dgLeft()) === 0) { advSet('dgDay', dgKey(liveSave())); return; }
            // your rule: dungeons only with the strongest party (never a hero who is leveling)
            const sp = strongestReady();
            if (sp.wait) { if (/planned yet/.test(sp.wait)) dgPlanWait = true; else parts.push('Dungeons wait: ' + sp.wait); advSet('dgNext', Date.now() + 15 * 60 * 1000); }
            else {
              if (sp.f) { snapParty('the dungeons'); say(`Dungeon party: ${sp.f.names.join(', ')}…`); await applyParty(sp.f, say); await apply({ changes: gearChanges(sp.f.vs) }, say); swapped = true; }
              DGN = await planDungeons(say);
              const { done, errs } = await runDungeons(DGN, say);
              if (done.length) parts.push('Dungeons: ' + done.join(' · ') + (swapped ? ` (with ${sp.f.names.join(', ')})` : ''));
              if (errs.length) parts.push('Dungeons skipped: ' + [...new Set(errs)].join(' · '));
              DGN = await planDungeons(say); // what's left
              const left = DGN.rows.reduce((a, x) => a + (x.entries || 0), 0);
              if (!left) advSet('dgDay', dgKey(liveSave())); else advSet('dgNext', Date.now() + 2 * 3600 * 1000);
            }
          } catch (e) { parts.push('Dungeons skipped: ' + gameMsg(e.message)); advSet('dgNext', Date.now() + 2 * 3600 * 1000); }
          if (swapped && !liveSave().dungeon) { const u = lsGet(DEPTHS_SNAP, null); if (u) { try { await restoreSnap(u, say); localStorage.removeItem(DEPTHS_SNAP); parts.push('Dungeons: farming party restored'); } catch (_) { /* the next cycle puts it back */ } } }
        }
      };
      await dungeonStep();
      // 1a) the World Boss: every ticket, with the strongest ready party (same rule as the dungeons), then the farming party back
      let wbPlanWait = false;
      const worldBossStep = async () => {
        const s1 = liveSave();
        if (!advCfg('worldBoss', true) || s1.dungeon || s1.heroes.length < 3 || wbTickets(s1) < 1 || (!manual && Date.now() < advCfg('wbNext', 0))) return;
        let swapped = false;
        try {
          const u0 = lsGet(DEPTHS_SNAP, null);
          if (u0 && !advCfg('depthsRun', null)) { await restoreSnap(u0, say); localStorage.removeItem(DEPTHS_SNAP); }
          const W = await planWorldBoss(say);
          if (W.wait) { if (/planned yet/.test(W.wait)) wbPlanWait = true; else parts.push('World Boss waits: ' + W.wait); advSet('wbNext', Date.now() + 15 * 60 * 1000); return; }
          const pk = W.pick; if (!pk) { parts.push('World Boss skipped: no lineup could be simulated'); advSet('wbNext', Date.now() + 2 * 3600e3); return; }
          if (!pk.cur) { snapParty('the World Boss'); say(`World Boss party: ${pk.names.join(', ')}…`); await applyParty(pk.f, say); await apply({ changes: gearChanges(pk.vs) }, say); swapped = true; }
          const n0 = parts.length;
          await runWorldBoss(parts, say, pk.order);
          // (a lineup the sims couldn't score has no numbers: just its names; this line must never turn fights won into "skipped")
          if (parts.length > n0) parts[n0] += ` (${pk.names.join(', ')}${Number.isFinite(pk.dmg) ? `; sims ${Math.round(pk.dmg).toLocaleString('en-US')} a fight` : ''}${Number.isFinite(pk.deaths) ? `, ${pk.deaths.toFixed(1)} deaths` : ''}${pk.order ? ', breaks ' + pk.order.join(' → ') : ''})`;
        } catch (e) { parts.push('World Boss skipped: ' + gameMsg(e.message)); advSet('wbNext', Date.now() + 2 * 3600e3); }
        if (swapped && !liveSave().dungeon) { const u = lsGet(DEPTHS_SNAP, null); if (u) { try { await restoreSnap(u, say); localStorage.removeItem(DEPTHS_SNAP); } catch (_) { /* the next cycle puts it back */ } } }
      };
      await worldBossStep();
      // 1b) the Depths, before the long checks (they can take 15 min): a party left swapped by an interrupted run goes back first; then the climb is simulated
      // (each cycle while floors are being won, after a loss once the party got stronger or 6 h passed)
      if (advCfg('depths', true) && !liveSave().dungeon) {
        try {
          await depthsDone(parts, say);
          const u = lsGet(DEPTHS_SNAP, null); // a swap left behind without a run (interrupted)
          if (u && !advCfg('depthsRun', null)) { await restoreSnap(u, say); localStorage.removeItem(DEPTHS_SNAP); parts.push('Depths: farming party restored'); }
          const s3 = liveSave();
          // after a poor run: both the wait and a stronger party; otherwise the wait (sims are a minute of CPU)
          const waited = Date.now() > advCfg('depthsWait', 0), stronger = !advCfg('depthsSig', '') || advCfg('depthsSig', '') !== depthsSig(s3);
          // fragments first (your rule): a climb can last hours and its kills roll no class fragments, while today's 200
          // rolls are lost at midnight. The floors stay 14 days, so the Depths wait until the rolls are used up
          const fragOn = fragWanted(s3).length > 0;
          if (fragOn && !manual && advCfg('depthsFragNote', '') !== dayKey()) { advSet('depthsFragNote', dayKey()); parts.push("Depths wait: today's class-fragment rolls come first (the climb rolls none)"); }
          // gold short: the gear plan needs more than you hold (its elevations), and the Depths pay a lot of gold, so
          // they may run past the day's budget, even mid-leveling (the climb takes the planner's lineup without the
          // leveler and puts the leveling party back)
          const gtD = gearTarget(s3, 5), goldShort = !!(gtD && gtD.gold > (s3.gold || 0) - CFG.forgeReserve);
          // your call (Dec 12): each game day the Depths go first for CFG.depthsDayH h (or until a climb stalls), then
          // leveling and the rest have the day; past that, the Depths only when gold is short
          const dd = advCfg('depthsDay', null), today = dd && dd.day === dayKey() ? dd : { ms: 0, stop: false };
          const dayOpen = !today.stop && today.ms < CFG.depthsDayH * 3600e3;
          const levelFirst = !fragOn && !goldShort && !dayOpen;
          if (levelFirst && !manual && advCfg('depthsLevelNote', '') !== dayKey()) { advSet('depthsLevelNote', dayKey()); parts.push(`Depths done for today (${(today.ms / 3600e3).toFixed(1)} h${today.stop ? ', the climb stalled' : ''}): back on the next game day, or sooner if gold runs short`); }
          if (s3.heroes.length >= 3 && (manual || (!fragOn && !levelFirst && (advCfg('depthsPoor', 0) ? waited && stronger : waited)))) {
            const D = await planDepths(say);
            if (D.pick) await runDepths(D, parts, say);
            else if (D.why) advSet('depthsWait', Date.now() + 15 * 60 * 1000); // a leveler in the party: the planner's lineups next time
            else { advSet('depthsWait', Date.now() + 2 * 3600 * 1000); advSet('depthsSig', depthsSig(liveSave())); }
          }
        } catch (e) { parts.push('Depths skipped: ' + gameMsg(e.message)); advSet('depthsWait', Date.now() + 3600 * 1000); }
        if (CAMP_BY_US) { try { await leaveCamp(); } catch (_) { /* carry on */ } CAMP_BY_US = false; }
      }
      // 1c) what move speed is worth for this party here (gear, traits and pets use it); a few minutes of sims
      if (advCfg('moveCal', true) && setOn('travel') && !liveSave().dungeon) {
        try { const m = await calibrateMove(say, false); if (m && m.changed) parts.push(m.txt); } catch (e) { log('move speed', e); }
      }
      // 2) lineup: re-plans the party when heroes, storage or levels changed (new hero from a chest, egg, fusion…)
      const rosterSig = advSig(liveSave()).split('|').slice(0, 2).join('|');
      let usesDue = false; // "Who's useful" runs at the end of the cycle: the swap and the travel go minutes sooner
      if (!PARTY || rosterSig !== ADV_PARTY_SIG) {
        say('Looking for a stronger lineup…');
        PARTY = await planParty(clone(liveSave()), loadRoles(), lsGet(LS.focus, 'caca'), { keepRoles: lsGet('sfOtim.partyKeepRoles', true), equalWeapon: lsGet('sfOtim.partyEqualWeapon', false) }, say);
        ADV_PARTY_SIG = rosterSig;
        usesDue = true;
        // today's dungeons waited for this plan (after a reload or a roster change): they go now, not 15-30 min later
        if (dgPlanWait && PARTY) { dgPlanWait = false; advSet('dgNext', 0); await dungeonStep(); }
        if (wbPlanWait && PARTY) { wbPlanWait = false; advSet('wbNext', 0); await worldBossStep(); }
        const c = PARTY.cur, now = PARTY.finals.slice(1).find((f) => f.hunt && c.hunt && f.hunt.xph > c.hunt.xph * 1.03 && f.hunt.wipes <= c.hunt.wipes && !f.sims.length && !(f.invest && f.invest.length));
        const key = now ? now.inc.map((h) => h.uid).join(',') : '';
        if (now && key !== advCfg('lineupSeen', '') && !advCfg('swap', true)) { advSet('lineupSeen', key); parts.push(`Stronger lineup ready: ${now.inc.map((h, i) => `${now.out[i].name} → ${h.name}`).join(', ')} (Party tab)`); }
      }
      // 3) growth. A ladder fusion in the chores clears "who has a use" (the roster changed); without an answer every hero
      // counts as useful, so the fusions here would never find partners while the ladder keeps going. Ask it first (the
      // end-of-cycle step then reuses this answer: no extra work)
      if (advCfg('fuse', true) && !USES) { try { await heroUses(say); } catch (e) { log('hero uses', e); } }
      GROW = planGrow();
      if (advCfg('traits', true) && GROW.traits && GROW.traits.scrolls > 0) {
        try { parts.push(await doTraitReroll(GROW.traits, say)); } catch (e) { parts.push('Traits skipped: ' + gameMsg(e.message)); }
        GROW = planGrow();
      }
      if (advCfg('fuse', true)) {
        const s2 = liveSave();
        // the biggest expected gain, a tie going to a DPS's fusion
        const dpsF = ([k, f]) => k === 'hero' && isDps(s2.heroes.find((h) => h.uid === f.uid) || (s2.roster || []).find((h) => h.uid === f.uid));
        const cand = benefitOrder([...GROW.heroes.map((f) => ['hero', f]), ...GROW.pets.map((f) => ['pet', f])].filter(([, f]) => fuseWorth(f, s2)), (x) => x[1].ev, dpsF)[0];
        if (cand) { try { parts.push(await doFuse(cand[0], cand[1], say)); } catch (e) { parts.push('Fusion skipped: ' + gameMsg(e.message)); } GROW = planGrow(); }
      }
      // back to the hunt right after the town errands: the checks below (who's useful, lineups) can take minutes and
      // need no town; a swap walks back by itself (applyParty) if one is due
      if (CAMP_BY_US) { try { await leaveCamp(); } catch (_) { /* townWatch brings it back */ } CAMP_BY_US = false; }
      // 3b) lineup swaps: a stronger lineup goes in as soon as it's ready; a hero worth leveling gets spare heroes'
      // training (level transfer), then joins the party to level by playing (travel then farms where nobody wipes)
      let levelingNew = null;
      if (advCfg('swap', true) && PARTY) {
        try { levelingNew = await autoLineup(parts, say); } catch (e) { parts.push('Lineup skipped: ' + gameMsg(e.message)); }
      }
      if (CAMP_BY_US) { try { await leaveCamp(); } catch (_) { /* carry on */ } CAMP_BY_US = false; }
      // 3c) a hero far behind levels where they gain the most; normal travel waits until they've caught up
      let levelHold = false;
      if (advCfg('travel', true) && (manual || !travelHeldByUser(liveSave()))) {
        try {
          // Bond Runes first: while today's are due the travel step takes the party to the rune xx-5 (the leveler levels
          // there too), so no trip to the leveling spot that travel would undo minutes later
          const L = runeDue(liveSave()) ? null : await levelSpot(say);
          if (L) {
            levelHold = true;
            // a quest detour under way keeps the party there (it's short): moving to the leveling spot now would only
            // walk back to the quest spot in step 3d, two trips every cycle until the quest is done
            const qOn = advCfg('quest', null), qBusy = !!(qOn && advCfg('quests', true) && Date.now() - qOn.t <= Math.max(20, qOn.min * 2) * 60000);
            if (L.move && !qBusy) {
              const err = await applyTravel({ map: L.map, stage: L.stage, why: 'leveling' }, say);
              parts.push(err ? `Leveling spot skipped: ${err}` : `Leveling ${L.name}: ${mapName(L.map)} ${L.stage} (${fmtK(L.xph)} XP/h for them vs ${fmtK(L.here)}${L.chestPick ? `, ${L.chestH.toFixed(1)} hero chests/h: XP × chests 50/50` : ''})`);
            }
          }
        } catch (e) { log('level spot', e); }
      }
      // 3d) daily quests that need the party somewhere (a map, an element, a stage-5 Boss): a short, safe detour first
      let questHold = false;
      if (advCfg('quests', true) && advCfg('travel', true) && (manual || !travelHeldByUser(liveSave()))) {
        try {
          const Q = await questDetour(say);
          if (Q) {
            questHold = true;
            if (Q.move) {
              const err = await applyTravel({ map: Q.map, stage: Q.stage, why: 'daily quest' }, say);
              parts.push(err ? `Daily quest skipped: ${err}` : `Daily quest: ${Q.title} · ${mapName(Q.map)} ${Q.stage} (~${Q.min} min)`);
            }
          }
        } catch (e) { log('quests', e); }
      }
      // 4) travel. While a hero is being leveled only progress overrides it: a beatable next boss (with a safe hunt to it)
      // always wins, so leveling never stalls the frontier
      if (PUSH_P) { try { await PUSH_P; } catch (_) { /* logged there */ } } // a push in flight finishes first
      if (advCfg('travel', true) && (manual || !travelHeldByUser(liveSave()))) try {
        CYCLE_TRAVEL = true;
        const prevBeat = TRAVEL && TRAVEL.boss.wins / Math.max(1, TRAVEL.boss.runs) >= CFG.travelBossWin;
        TRAVEL = await planTravel(say);
        const beat = TRAVEL.boss.wins / Math.max(1, TRAVEL.boss.runs) >= CFG.travelBossWin;
        if (beat && !prevBeat) notify(`The next boss looks beatable now (${TRAVEL.boss.wins}/${TRAVEL.boss.runs} simulated wins).`);
        if (TRAVEL.action && levelHold && !TRAVEL.action.push && !TRAVEL.action.rune) TRAVEL.action = null; // the leveling spot stands (runes and pushes come first)
        if (TRAVEL.action && questHold) TRAVEL.action = null; // the quest detour is short: travel resumes once it's done
        // the rune spot and the farm to go back to, for runeWatch (it moves the party the moment the 2nd rune drops)
        const B0 = TRAVEL.best;
        advSet('rune', B0 && B0.runePick ? { day: dayKey(), map: B0.map, stage: B0.stage, farm: B0.farm } : null);
        if (TRAVEL.action) {
          const err = await applyTravel(TRAVEL.action, say);
          parts.push(err ? `Travel skipped: ${err}` : `Travel: ${mapName(TRAVEL.action.map)} ${TRAVEL.action.stage} · ${TRAVEL.action.why}`);
          if (!err) {
            const A = TRAVEL.action, P = A.push ? { map: A.map, stage: A.stage, t: Date.now() } : null;
            pushSet(P); TRAVEL.cur = { map: A.map, stage: A.stage }; TRAVEL.action = null;
            CYCLE_TRAVEL = false; // the push is set: from here its boss kill is watched (even during the plan ahead)
            if (P) await pushPlanAhead(P, say); // ready before the boss falls (Who's useful waits ~1 min more)
          }
        }
      } finally { CYCLE_TRAVEL = false; }
      // safety net for a hero who just joined to level: if no map is safe with them, swap back and wait a day
      if (levelingNew) {
        const T = TRAVEL && TRAVEL.at > Date.now() - 600000 ? TRAVEL : await planTravel(say);
        if (!T.rows.some((r) => !r.wipes)) {
          const u = undoAvail();
          if (u) { await restoreSnap(u, say); if (CAMP_BY_US) { try { await leaveCamp(); } catch (_) { /* carry on */ } CAMP_BY_US = false; } }
          advSet('leveling', null);
          const bl = advCfg('levelBlock', {}); bl[levelingNew.uid] = Date.now() + 24 * 3600 * 1000; advSet('levelBlock', bl);
          parts.push(`${levelingNew.name} swapped back: the party wiped on every map with them (tries again in 24 h)`);
          PARTY = null; ADV_PARTY_SIG = '';
        }
      }
      // who has a use on the coming maps (kept from fusions and sales; the last answer is stored, so the steps before
      // still had it): several maps of lineup scoring (minutes), so last, after the swap and the travel
      if (usesDue) { try { await heroUses(say); } catch (e) { log('hero uses', e); } }
      ADV_LAST_SIG = advSig(liveSave()); ADV_LAST_RUN = Date.now();
      advSet('lastRun', ADV_LAST_RUN);
      if (parts.length) { const msg = parts.join(' | '); forgeLogAdd(msg); notify(msg); if (manual) setStatus(msg); }
      else if (manual) setStatus('Advisor: nothing to change right now.');
    } catch (e) {
      console.error('[Optimizer] advisor', e);
      if (manual) setStatus('Advisor stopped: ' + e.message);
    } finally {
      await townBatchEnd();
      BUSY = false; ADV_RUNNING = false; window.__sfoWork = false; setBtn();
      if (box.style.display !== 'none') render();
    }
  }
  // ------------------------------------------------------------ item swap between your accounts
  // Your rule (Dec 15), switch "Swap items between my accounts" (off by default): accounts on this PC hand each other
  // gear by the game's own mail (sending items is free). A piece that can never help this account (the bag cleanup's
  // junk) goes to another account whose team it raises CFG.swapMinGain+; that account collects the letter (only these
  // letters: the rest of the mail stays yours) and its gear optimizer equips the piece. Each account leaves a note
  // through SoulForge Desktop (a shared folder on this PC): its spare pieces, and which of the others' pieces it wants.
  // Only accounts with the switch on take part; bound pieces (first-win drops), costumes and locked pieces never go.
  const SWAP_SUBJ = 'Optimizer swap';
  const swapOn = () => advCfg('mailSwap', false);
  const swapKey = (x) => String(x || '').trim().toLowerCase();
  const hasHost = () => { try { return !!(window.chrome && window.chrome.webview); } catch (_) { return false; } };
  const swapPost = (o) => { try { window.chrome.webview.postMessage(JSON.stringify(o)); return true; } catch (_) { return false; } };
  try { window.chrome.webview.addEventListener('message', (e) => { const d = e.data; if (d && Array.isArray(d.swapBoards)) { SWAP_BOARDS = d.swapBoards; if (SWAP_REPLY) { SWAP_REPLY(true); SWAP_REPLY = null; } } }); } catch (_) { /* not in the app */ }
  /** The other accounts' notes (null: not in SoulForge Desktop, or an app too old to relay them). */
  async function swapBoards() {
    if (!hasHost()) return null;
    const got = new Promise((res) => { SWAP_REPLY = res; setTimeout(() => res(false), 5000); });
    if (!swapPost({ swapGet: true })) return null;
    return (await got) ? SWAP_BOARDS : null;
  }
  /** Pieces this account can spare: the cleanup's junk that the game lets travel by mail, rarest first. */
  function swapSpare(save) {
    let junk; try { junk = new Set(planClean(save, loadRoles()).junk.map((j) => j.uid)); } catch (_) { return []; }
    return save.bag.filter((it) => junk.has(it.uid) && !it.bound && !it.locked && !it.costume && GAME.B[it.defId])
      .sort((a, b) => b.rarity - a.rarity || (b.refine || 0) - (a.refine || 0)).slice(0, CFG.swapMaxSpare);
  }
  /** What the cleanup and the market leave alone for now: pieces another account asked for, and spare pieces the other
   *  accounts haven't judged yet (for CFG.swapHoldH hours at most). */
  function swapHold() {
    const out = new Set(SWAP_WANTED);
    if (!swapOn() || !SWAP_PARTNERS.length) return out;
    const first = lsGet('sfo.swapFirst', {}), now = Date.now();
    for (const [uid, t] of Object.entries(first)) {
      if (now - t > CFG.swapHoldH * 3600e3) continue;
      if (SWAP_PARTNERS.some((p) => (p.seenMine || 0) < t)) out.add(+uid);
    }
    return out;
  }
  function swapPublishOff() {
    const s = liveSave(); if (!s || !s.playerName) return;
    swapPost({ swapPut: { v: 1, name: s.playerName, at: Date.now(), on: false } });
    SWAP_WANTED = new Set(); SWAP_PARTNERS = []; SWAP_INFO = '';
  }
  /** Class fragments this account will use: one per unevolved hero of that subclass who counts (in the party, Lv 35+,
   *  kept by you, or with a use on the coming maps or not judged yet). Lv 1 fodder doesn't count. Returns per fragment id
   *  { have, free (not bound), need, spare, want }. Needs the game's subclass list (the simulators). */
  async function fragState(s) {
    const sim = await loadSim(); if (!sim.subs || !sim.subs.size) return null;
    // need: kept here (a hero not judged yet counts, so nothing is sold by mistake right after a reload); sure: only the
    // heroes known to need one, which is all this account asks the others to mail (no letters for nothing)
    const party = new Set(s.heroes.map((h) => h.uid)), uses = usesKeep(), known = new Set(USES ? USES.set : []), need = {}, sure = {};
    for (const h of [...s.heroes, ...(s.roster || [])]) {
      if (h.evolved || !h.subclassId || !sim.subs.has(h.subclassId)) continue;
      // (Dec 16: rarity alone and trait carriers no longer count. A Lv 1 Legendary nobody will play never reaches a trial,
      // and a carrier is fused away for its trait; their fragments were held for nothing)
      const id = 'fragmento_' + h.subclassId, core = party.has(h.uid) || h.baseLevel >= 35;
      if (core || uses.has(h.uid)) need[id] = (need[id] || 0) + 1;
      if (core || known.has(h.uid)) sure[id] = (sure[id] || 0) + 1;
    }
    const out = {}, mats = s.materials || {}, bound = s.boundMaterials || {};
    const ids = new Set([...Object.keys(mats).filter((k) => k.startsWith('fragmento_') && sim.subs.has(k.slice(10))), ...Object.keys(need)]);
    for (const id of ids) {
      const have = mats[id] || 0, free = Math.max(0, have - (bound[id] || 0)), n = need[id] || 0;
      out[id] = { have, free, need: n, spare: Math.min(free, Math.max(0, have - n)), want: Math.max(0, (sure[id] || 0) - have) };
    }
    return out;
  }
  let FRAG_PARTNERS = null; // [{ name, at, want }] from the last swap step: what the other accounts are missing
  async function mailSwapStep(parts, say) {
    if (!swapOn()) { if (advCfg('swapPut', false)) { swapPublishOff(); advSet('swapPut', false); } return; }
    let s = liveSave(); if (!s || s.dungeon || !s.playerName) return;
    const me = swapKey(s.playerName);
    const boards = await swapBoards();
    if (!boards) { SWAP_INFO = hasHost() ? 'Needs SoulForge Desktop 1.1.12 or newer (it carries the notes between accounts)' : 'Works only in SoulForge Desktop'; return; }
    const fresh = boards.filter((b) => b && b.v === 1 && b.name && swapKey(b.name) !== me && Date.now() - (b.at || 0) < 24 * 3600e3);
    const partners = fresh.filter((b) => b.on);
    SWAP_PARTNERS = partners.map((b) => ({ name: b.name, seenMine: ((b.seen || {})[me]) || 0 }));
    const free = () => { const x = liveSave(); return bagCap(x) - x.bag.length; };
    const got = [], sent = [], errs = [];
    // 1) collect the swap letters from the other accounts (only these: the rest of the mail stays yours)
    const names = new Set(fresh.map((b) => swapKey(b.name)));
    for (const l of ((s.mail || {}).letters || [])) {
      if (l.collected || l.subject !== SWAP_SUBJ || !names.has(swapKey(l.from)) || !(l.attachments || []).length) continue;
      if (free() < l.attachments.length + 2) { errs.push('bag full for a letter from ' + l.from); break; }
      say(`Collecting ${l.attachments.length} piece(s) from ${l.from}…`);
      const r = await sendCmd({ type: 'mailCollect', id: l.id });
      if (r.error) errs.push(gameMsg(r.error)); else got.push(`${l.attachments.length} from ${l.from}`);
    }
    if (got.length) LAST_SIG = ''; // the gear optimizer looks at the new pieces right away
    // 2) send what the other accounts asked for (still spare here)
    s = liveSave();
    const spare = swapSpare(s), spareIds = new Set(spare.map((x) => x.uid));
    SWAP_WANTED = new Set();
    for (const b of partners) {
      const want = (((b.want || {})[me]) || []).filter((u) => spareIds.has(u));
      want.forEach((u) => SWAP_WANTED.add(u));
      for (let i = 0; i < want.length; i += 5) {
        const items = want.slice(i, i + 5);
        say(`Mailing ${items.length} piece(s) to ${b.name}…`);
        const key = Array.from(crypto.getRandomValues(new Uint8Array(12)), (x) => x.toString(16).padStart(2, '0')).join('');
        const r = await sendCmd({ type: 'mailSend', key, to: b.name, subject: SWAP_SUBJ, text: 'Spare gear for your team (sent by the optimizer).', items, materials: [], heroes: [], pets: [], gold: 0, souls: 0 });
        if (r.error) { errs.push(`to ${b.name}: ${gameMsg(r.error)}`); break; }
        const bag = new Map(s.bag.map((x) => [x.uid, x]));
        sent.push(`${items.map((u) => String(itemName(bag.get(u))).replace(/<[^>]+>/g, '').replace(/&amp;/g, '&')).join(', ')} → ${b.name}`);
        items.forEach((u) => SWAP_WANTED.delete(u));
      }
    }
    // 2b) class fragments the other accounts are missing and this one can spare (your rule, Dec 16)
    let FS = null; try { FS = await fragState(liveSave()); } catch (e) { log('fragments', e); }
    // known only when every other account with the swap on reports its fragments (an older optimizer there: not known)
    FRAG_PARTNERS = FS && partners.every((b) => b.frag) ? partners.map((b) => ({ name: b.name, at: b.at, want: b.fragWant || {} })) : null;
    if (FS) {
      const fsent = lsGet('sfo.fragSent', {});
      for (const b of partners.filter((x) => x.frag)) {
        const mats = [];
        for (const [id, n] of Object.entries(b.fragWant || {})) {
          const k = swapKey(b.name) + '|' + id;
          if (fsent[k] && fsent[k] > (b.at || 0)) continue; // sent after their last note: wait for them to collect it
          const give = Math.min(n, (FS[id] || {}).spare || 0);
          if (give > 0) mats.push({ id, n: give });
        }
        if (!mats.length) continue;
        say(`Mailing ${mats.length} class fragment(s) to ${b.name}…`);
        const key = Array.from(crypto.getRandomValues(new Uint8Array(12)), (x) => x.toString(16).padStart(2, '0')).join('');
        const r = await sendCmd({ type: 'mailSend', key, to: b.name, subject: SWAP_SUBJ, text: 'Class fragments your heroes need (sent by the optimizer).', items: [], materials: mats, heroes: [], pets: [], gold: 0, souls: 0 });
        if (r.error) { errs.push(`fragments to ${b.name}: ${gameMsg(r.error)}`); continue; }
        for (const m of mats) { fsent[swapKey(b.name) + '|' + m.id] = Date.now(); FS[m.id].spare -= m.n; }
        sent.push(`${mats.map((m) => `${m.n}× ${fragName(m.id)}`).join(', ')} → ${b.name}`);
      }
      lsSet('sfo.fragSent', Object.fromEntries(Object.entries(fsent).filter(([, at]) => Date.now() - at < 7 * 864e5)));
    }
    // 3) judge the other accounts' spare pieces against this team (the gear optimizer's own score, forge included)
    s = liveSave();
    const sig = s.heroes.map((h) => h.uid + ':' + h.baseLevel + ':' + SLOTS.map((k) => (h.equipment[k] ? h.equipment[k].uid + '.' + (h.equipment[k].refine || 0) : '-')).join(',')).join(';');
    if (sig !== SWAP_EVAL_SIG) { SWAP_EVAL = new Map(); SWAP_EVAL_SIG = sig; }
    const ek = (b, it) => `${swapKey(b.name)}|${it.uid}|${it.defId}|${it.rarity}|${it.refine || 0}|${it.stars || 0}`;
    const todo = [];
    for (const b of partners) for (const it of (b.spare || [])) if (it && GAME.B[it.defId] && !SWAP_EVAL.has(ek(b, it))) todo.push({ b, it });
    const batch = todo.slice(0, CFG.swapEvalMax);
    if (batch.length) {
      say(`Judging ${batch.length} spare piece(s) from your other accounts…`);
      const res = await itemGains(s, batch.map((x, i) => ({ ...clone(x.it), uid: -700000 - i, locked: false })));
      batch.forEach((x, i) => SWAP_EVAL.set(ek(x.b, x.it), { g: res[i].g, hero: res[i].hero ? res[i].hero.uid : null }));
    }
    const done = todo.length <= CFG.swapEvalMax; // every piece judged: the other side may stop holding them
    // the best piece per hero and slot, as long as the bag has room (keeps CFG.bmBagLow free for loot)
    let room = Math.max(0, free() - CFG.bmBagLow);
    const want = {}, seen = {}, taken = new Set(), asks = [];
    for (const b of partners) {
      const k = swapKey(b.name);
      for (const it of (b.spare || [])) { const e = it && SWAP_EVAL.get(ek(b, it)); if (e && e.hero != null && e.g >= Math.log(1 + CFG.swapMinGain)) asks.push({ k, b, it, e }); }
      if (done) seen[k] = b.at;
    }
    for (const a of asks.sort((x, y) => y.e.g - x.e.g)) {
      const slot = (GAME.B[a.it.defId] || {}).slot, hs = a.e.hero + '|' + slot;
      if (taken.has(hs) || room < 1) continue;
      taken.add(hs); room--;
      (want[a.k] = want[a.k] || []).push(a.it.uid);
    }
    // 4) this account's note: its spare pieces, what it wants from each account, whose notes it has judged
    const now = Date.now(), first = lsGet('sfo.swapFirst', {}), first2 = {};
    for (const it of spare) first2[it.uid] = first[it.uid] || now;
    lsSet('sfo.swapFirst', first2);
    const fragWant = FS ? Object.fromEntries(Object.entries(FS).filter(([, x]) => x.want > 0).map(([id, x]) => [id, x.want])) : {};
    swapPost({ swapPut: { v: 1, name: s.playerName, at: now, on: true, spare: spare.map((x) => clone(x)), want, seen, frag: !!FS, fragWant } });
    advSet('swapPut', true);
    const nWant = Object.values(want).reduce((p, q) => p + q.length, 0);
    SWAP_INFO = partners.length
      ? `${partners.map((b) => b.name).join(', ')} ${partners.length > 1 ? 'are' : 'is'} on · ${spare.length} spare piece(s) offered · asking for ${nWant} of theirs`
      : 'No other account on this PC has the switch on yet';
    if (sent.length) parts.push('Item swap: mailed ' + sent.join(' · '));
    if (got.length) parts.push('Item swap: collected ' + got.join(' · '));
    if (errs.length) parts.push('Item swap skipped: ' + [...new Set(errs)].join(' · '));
  }

  // Game settings that work against the optimizer, put right (command `setting`, the same one the game's menu sends):
  //  - Sell materials: the game sells every map's materials but the newest one's; the forge needs the older ones for
  //    elevation (current tier or the one before) and the Workshop trades them. Off.
  //  - Stay in town: the party would sit in town after a potion trip, earning nothing. Off.
  //  - Spare Common gear: sold for gold when Dust is plentiful (the same rule as the bag cleanup), dismantled otherwise.
  //  - Keep copies for ★: on (copies feed ★).
  async function syncGameSettings(parts) {
    const s = liveSave(); if (!s || !s.settings || !(setOn('gear') || setOn('forge'))) return;
    const st = s.settings, dust = (s.materials || {}).po_de_forja || 0;
    const want = { autoSellMaterials: false, stayInTown: false, keepAscendCopies: true };
    if (st.autoSellCommon) want.dismantleCommon = dust < CFG.cleanSellDust;
    const NAME = { autoSellMaterials: 'Sell materials', stayInTown: 'Stay in town', keepAscendCopies: 'Keep copies for ★', dismantleCommon: 'Spare Common gear' };
    const changed = [];
    for (const [key, value] of Object.entries(want)) {
      const cur = key === 'dismantleCommon' ? (st.dismantleCommon ?? st.autoDismantle) : st[key];
      if (cur === value) continue;
      const r = await sendCmd({ type: 'setting', key, value });
      if (r && r.error) continue;
      changed.push(`${NAME[key]} → ${key === 'dismantleCommon' ? (value ? 'Dismantle' : 'Sell') : value ? 'on' : 'off'}`);
    }
    if (changed.length) parts.push('Game settings: ' + changed.join(', '));
  }

  // Back to hunting: a party left in town or at the Camp earns nothing. Right after a start (a crash or restart in
  // the middle of an errand) or any other visit, it goes back after a minute with no clicks from you.
  const STARTED_AT = Date.now();
  let TOWN_SINCE = 0, TOWN_FIXING = false, USER_INPUT_AT = 0;
  // the player's own clicks and keys (isTrusted: never the optimizer's own synthetic ones) restart the countdown,
  // so a player busy in town or at the Camp is never pulled away: the party leaves only after CFG.townIdleSec (1 min) without input
  for (const ev of ['pointerdown', 'keydown', 'wheel']) window.addEventListener(ev, (e) => { if (e.isTrusted) USER_INPUT_AT = Date.now(); }, { capture: true, passive: true });
  async function townWatch() {
    const s = liveSave();
    if (!s || !setOn('travel') || autoPaused() || s.dungeon || !s.lastHuntMap) { TOWN_SINCE = 0; return; }
    const idleThere = inTown() || store().getState().atCamp;
    if (!idleThere || ADV_RUNNING || BUSY || TAC_BUSY || TOWN_FIXING) { if (!idleThere) TOWN_SINCE = 0; return; }
    if (!TOWN_SINCE) TOWN_SINCE = Date.now();
    if (USER_INPUT_AT > TOWN_SINCE) TOWN_SINCE = USER_INPUT_AT; // you're using the game: the minute starts again
    const wait = CFG.townIdleSec * 1000;
    if (Date.now() - TOWN_SINCE < wait) return;
    TOWN_FIXING = true;
    try {
      if (store().getState().atCamp) await sendCmd({ type: 'leaveCamp' });
      CAMP_STAGE = null; CAMP_BY_US = false;
      const ok = await backToHunt({ map: s.lastHuntMap, stage: s.stage || 1 });
      if (ok) forgeLogAdd(`The party was idle in town: back to hunting on ${mapName(s.lastHuntMap)} ${s.stage || 1}`);
    } catch (e) { log('town watch', e); } finally { TOWN_SINCE = 0; TOWN_FIXING = false; }
  }
  setInterval(townWatch, 15000);
  // A daily-quest detour ends the moment its quest is done: the party goes back to where the detour started (the spot
  // travel had picked) instead of hunting the quest spot until the next Advisor pass (those can take 30-60 min).
  // Reads the save only (no simulation); acts only while the party is out hunting, Auto is on and nothing is in a dungeon.
  let QUEST_BACKING = false;
  async function questWatch() {
    const on = advCfg('quest', null);
    if (!on || !on.from || QUEST_BACKING) return;
    const s = liveSave();
    if (!s || s.dungeon || autoPaused() || pausedWhy() || TAC_BUSY || inTown() || store().getState().atCamp) return;
    const q = questList(s).find((x) => x.id === on.id);
    if (q && !q.done) return;
    const here = { map: s.lastHuntMap || s.mapId, stage: s.stage || 1 };
    if (here.map !== on.map || here.stage !== on.stage) { advSet('quest', null); return; } // moved on already (you, or travel)
    // where the party belongs now: the leveling spot or travel's pick when either was planned this game day in the last
    // 90 min (the cycle keeps the detour and drops travel's move meanwhile, and a daily reset can change the pick, e.g.
    // to the day's fragment xx-5), else where the detour started
    const fresh = (t) => !!t && t >= dayStart() && Date.now() - t < 90 * 60000;
    // Bond Runes still due today: the rune xx-5 first (the leveling spot waits until they've dropped)
    const runeSpot = runeDue(s) && TRAVEL && TRAVEL.best && TRAVEL.best.runePick && fresh(TRAVEL.at) ? TRAVEL.best : null;
    const pick = runeSpot || (LEVEL_SPOT && LEVEL_SPOT.map && fresh(LEVEL_SPOT.at) ? LEVEL_SPOT : TRAVEL && TRAVEL.best && fresh(TRAVEL.at) ? TRAVEL.best : null);
    const back = pick ? { map: pick.map, stage: pick.stage } : on.from;
    if ((back.map === here.map && back.stage === here.stage) || !(s.unlockedMaps || []).includes(back.map) || realWiped(s, back.map, back.stage)) { advSet('quest', null); advSet('questFrom', null); return; }
    QUEST_BACKING = true;
    try {
      TRAVEL_AT = Date.now(); // a move resets the game's wipe counter: not a wipe
      const r = await sendCmd({ type: 'setStage', mapId: back.map, stage: back.stage });
      if (!r.error) {
        advSet('quest', null); advSet('questFrom', null);
        advSet('travelAt', { t: Date.now(), map: back.map, stage: back.stage });
        const why = pick && (pick.map !== on.from.map || pick.stage !== on.from.stage) ? (pick.runePick ? " (today's Bond Rune spot)" : pick.fragPick ? " (today's class-fragment spot)" : pick === LEVEL_SPOT ? ' (the leveling spot)' : " (travel's newest pick)") : '';
        forgeLogAdd(`Daily quest done (${on.title}): ${pick ? 'to' : 'back to'} ${mapName(back.map)} ${back.stage}${why}`);
      }
    } catch (e) { log('quest watch', e); } finally { QUEST_BACKING = false; }
  }
  setInterval(() => { questWatch().catch((e) => log('quest watch', e)); }, 30000);
  // Bond Runes: the moment today's 2nd rune drops, the party leaves the rune xx-5 for the farm (the leveling spot when one
  // was planned lately, else the farm spot travel kept), instead of waiting up to 30 min for the next Advisor pass.
  // Reads the save only; acts only while the party is out hunting, Auto is on and nothing is in a dungeon.
  let RUNE_BACKING = false;
  async function runeWatch() {
    const on = advCfg('rune', null);
    if (!on || RUNE_BACKING) return;
    const s = liveSave();
    if (!s || s.dungeon || autoPaused() || pausedWhy() || TAC_BUSY || BUSY || ADV_RUNNING || inTown() || store().getState().atCamp) return;
    if (on.day !== dayKey()) { advSet('rune', null); return; } // a new day: the next Advisor pass plans today's runes
    if (runesToday(s) < 2) return;
    const here = { map: s.lastHuntMap || s.mapId, stage: s.stage || 1 };
    if (here.map !== on.map || here.stage !== on.stage) { advSet('rune', null); return; } // moved on already (you, or travel)
    const fresh = (t) => !!t && t >= dayStart() && Date.now() - t < 90 * 60000;
    const back = LEVEL_SPOT && LEVEL_SPOT.map && fresh(LEVEL_SPOT.at) ? { map: LEVEL_SPOT.map, stage: LEVEL_SPOT.stage, lv: true } : on.farm;
    if (!back || (back.map === here.map && back.stage === here.stage) || !(s.unlockedMaps || []).includes(back.map) || realWiped(s, back.map, back.stage)) { advSet('rune', null); return; }
    RUNE_BACKING = true;
    try {
      TRAVEL_AT = Date.now(); // a move resets the game's wipe counter: not a wipe
      const r = await sendCmd({ type: 'setStage', mapId: back.map, stage: back.stage });
      if (!r.error) {
        advSet('rune', null);
        advSet('travelAt', { t: Date.now(), map: back.map, stage: back.stage });
        forgeLogAdd(`Bond Runes: today's 2 dropped. Back to ${back.lv ? 'the leveling spot' : 'the farm'}: ${mapName(back.map)} ${back.stage}`);
      }
    } catch (e) { log('rune watch', e); } finally { RUNE_BACKING = false; }
  }
  setInterval(() => { runeWatch().catch((e) => log('rune watch', e)); }, 30000);
  setInterval(() => { try { wipeWatch(); } catch (_) { /* carry on */ } }, 5000); // two numbers compared: no cost
  // Potions: the game's own trip back only fires when health potions run out (never mana), and its town restock
  // stops at your target (20). Below CFG.potLow of either, the optimizer finishes what the party is doing (the
  // boss out or close: waitBossClear), goes to the Camp (VIP) or town, tops both up to CFG.potFill, and goes back.
  let POT_BUSY = false;
  async function potionWatch() {
    const s = liveSave();
    if (!s || !setOn('potions') || POT_BUSY || BUSY || ADV_RUNNING || autoPaused() || pausedWhy() || s.dungeon) return;
    const hp = s.potions || 0, mp = s.manaPotions || 0;
    if (hp >= CFG.potLow && mp >= CFG.potLow) return;
    const needHp = Math.max(0, CFG.potFill - hp), needMp = Math.max(0, CFG.potFill - mp);
    const spare = Math.max(0, (s.gold || 0) - CFG.forgeReserve);
    if (spare < 12 * Math.min(needHp, 100) + 15 * Math.min(needMp, 100)) return; // not even a small batch: wait for gold
    POT_BUSY = true; BUSY = true; window.__sfoWork = true; setBtn();
    try {
      doing(`Potions low (${hp} health, ${mp} mana): restocking after the current fight`);
      if (!(await toTownOrCamp())) throw new Error("couldn't reach the town or the Camp");
      const s2 = liveSave(), budget = Math.max(0, s2.gold - CFG.forgeReserve);
      // both up to the fill target; when gold is short, split it in proportion to what's missing
      const cost = needHp * 12 + needMp * 15, k = cost > budget ? budget / cost : 1;
      const nHp = Math.floor(needHp * k), nMp = Math.floor(needMp * k), bought = [];
      if (nHp > 0) { const r = await sendCmd({ type: 'buyPotions', n: nHp }); if (!r.error) bought.push(`+${nHp} health`); }
      if (nMp > 0) { const r = await sendCmd({ type: 'buyManaPotions', n: nMp }); if (!r.error) bought.push(`+${nMp} mana`); }
      const s3 = liveSave();
      const msg = `Potions restocked: ${bought.join(', ') || 'nothing bought'} (now ${s3.potions} health, ${s3.manaPotions} mana)`;
      forgeLogAdd(msg); doing(msg);
      if (setOn('market')) { try { await bmPeek(); } catch (_) { /* carry on */ } } // already at the Camp: a look at the market costs nothing
    } catch (e) { forgeLogAdd('Potion restock skipped: ' + gameMsg(e.message)); }
    finally {
      if (CAMP_BY_US) { try { await leaveCamp(); } catch (_) { /* townWatch brings it back */ } CAMP_BY_US = false; }
      POT_BUSY = false; BUSY = false; window.__sfoWork = false; setBtn();
    }
  }
  setInterval(() => { potionWatch().catch((e) => log('potions', e)); }, 30000);
  // A push in progress (travel went to the frontier for an easy boss). The game's auto-advance is off, so after the boss
  // the party would farm the cleared stage (alpha-only 0.1% fragment rolls) until someone moves it. So:
  //  - planned ahead: while the party fights toward the boss, the travel plan runs for the moment after it (the same
  //    plan, on the save with that boss counted as beaten). Not for a stage 5: it opens a new map, planned fresh after.
  //  - seen at once: a listener on the game's state notices the boss kill on the next update (no 60 s timer), even
  //    mid-cycle (a move is one command); it waits only while the party is at the Camp or in town, or during a run.
  //  - rechecked: a fresh plan right after the move, which corrects it if anything changed since it was planned.
  // Not while a hero levels or when you moved the party yourself; a quest detour (off the push map) ends the push.
  let PUSH_BUSY = false, PUSH_PRE = null, PUSH_SUB = null, PUSH_SUB_R = null, PUSH_MEM = null, PUSH_FIRE = 0;
  let PUSH_P = null, CYCLE_TRAVEL = false; // the push in flight (the cycle's travel waits for it) / the cycle's travel step
  function pushSet(P) {
    advSet('pushing', P); PUSH_MEM = P; if (!P) PUSH_PRE = null;
    pushListen();
  }
  function pushListen() {
    const R = store(), on = !!PUSH_MEM;
    if (PUSH_SUB && (!on || PUSH_SUB_R !== R)) { try { PUSH_SUB(); } catch (_) { /* gone with its store */ } PUSH_SUB = null; PUSH_SUB_R = null; }
    if (!on || PUSH_SUB || !R) return;
    PUSH_SUB_R = R;
    PUSH_SUB = R.subscribe((st) => {
      const P = PUSH_MEM, sp = st && st.save && st.save.stageProgress;
      if (!P || PUSH_BUSY || !sp || (sp[P.map] || 0) < P.stage) return;
      const now = Date.now(); if (now - PUSH_FIRE < 2000) return; // at most one try every 2 s (the Camp, a run)
      PUSH_FIRE = now; setTimeout(() => pushNext().catch((e) => log('push', e)), 0);
    });
  }
  async function pushPlanAhead(P, say) {
    PUSH_PRE = null;
    const s = liveSave();
    if (!P || !s || P.stage >= 5) return;
    const what = { ...s, stageProgress: { ...(s.stageProgress || {}), [P.map]: Math.max(P.stage, (s.stageProgress || {})[P.map] || 0) } };
    try { const T = await planTravel(say, what); if (PUSH_MEM && PUSH_MEM.map === P.map && PUSH_MEM.stage === P.stage) PUSH_PRE = { map: P.map, stage: P.stage, action: T.action }; }
    catch (e) { log('push plan', e); }
  }
  function pushNext() {
    if (PUSH_P) return PUSH_P;
    const p = pushNextNow(); PUSH_P = p;
    const done = () => { if (PUSH_P === p) PUSH_P = null; };
    p.then(done, done);
    return p;
  }
  async function pushNextNow() {
    const P = advCfg('pushing', null), s = liveSave();
    PUSH_MEM = P;
    if (!P) { pushListen(); return; }
    if (!s || PUSH_BUSY || s.dungeon || CYCLE_TRAVEL) return; // the cycle's own travel step decides right now
    if (autoPaused() || pausedWhy() || !document.documentElement.classList.contains('sfo-in')) return; // paused (you, a test, a game update)
    if (Date.now() - P.t > 6 * 3600 * 1000 || s.lastHuntMap !== P.map) { pushSet(null); return; }
    if (((s.stageProgress || {})[P.map] || 0) < P.stage) { pushListen(); return; } // that boss isn't beaten yet
    if (!advCfg('travel', true) || travelHeldByUser(s) || advCfg('leveling', null)) { pushSet(null); return; } // the full check decides
    if (s.atCamp || inTown()) return; // the party is at the Camp or in town: the move waits until it's back out
    const own = !ADV_RUNNING && !BUSY, say = own ? doing : () => {};
    PUSH_BUSY = true; if (own) { BUSY = true; window.__sfoWork = true; setBtn(); }
    const pre = PUSH_PRE && PUSH_PRE.map === P.map && PUSH_PRE.stage === P.stage ? PUSH_PRE : null;
    pushSet(null);
    let next = null, here = { map: P.map, stage: P.stage };
    const go = async (a, how) => {
      // only from where the push left the party: a quest detour, the leveling spot, your own move or the cycle's travel
      // that came in meanwhile stands (and ends the push)
      const sv = liveSave() || {};
      if (sv.lastHuntMap !== here.map || (sv.stage || 1) !== here.stage || advCfg('leveling', null) || travelHeldByUser(sv) || CYCLE_TRAVEL) { next = null; return false; }
      const err = await applyTravel(a, say);
      const msg = err ? `Travel skipped: ${err}` : `Travel: ${mapName(a.map)} ${a.stage} · ${a.why} (${how})`;
      forgeLogAdd(msg); if (own) doing(msg);
      if (!err) { here = { map: a.map, stage: a.stage }; next = a.push ? { map: a.map, stage: a.stage, t: Date.now() } : null; if (TRAVEL) { TRAVEL.cur = { map: a.map, stage: a.stage }; TRAVEL.action = null; } }
      return !err;
    };
    try {
      const moved = pre && pre.action ? await go(pre.action, 'right after the boss, planned ahead') : false;
      if (moved && next) pushSet(next); // the next boss is pushed at once: its own kill is watched while this rechecks
      // the fresh plan: confirms the move planned ahead, or makes it (no plan ahead, or a stage 5)
      const T = await planTravel(say);
      const sv = liveSave() || {};
      if ((!PUSH_MEM || (next && PUSH_MEM.stage === next.stage)) && sv.lastHuntMap === here.map && (sv.stage || 1) === here.stage) {
        TRAVEL = T;
        const st = advCfg('pushStats', { ok: 0, fixed: 0, fresh: 0 });
        if (pre) st[T.action ? 'fixed' : 'ok']++; else st.fresh++;
        advSet('pushStats', st);
        if (T.action) { next = null; await go(T.action, pre ? 'rechecked after the boss' : 'right after the boss'); }
        pushSet(next);
        if (next) await pushPlanAhead(next, say);
      }
    } catch (e) { log('push', e); } finally { PUSH_BUSY = false; if (own) { BUSY = false; window.__sfoWork = false; setBtn(); } }
  }
  function advisorTick() {
    const s = liveSave();
    if (!s || !document.documentElement.classList.contains('sfo-in') || autoPaused()) return;
    if (advCfg('pushing', null) || PUSH_SUB) pushNext().catch((e) => log('push', e));
    // daily first (your rule): a Depths climb started after yesterday's rolls (it can last hours) ends at the game's day
    // reset once the new rolls open for a hero who needs a fragment. A reload ends it the way the game closes a run
    // (floors kept, no penalty); the climb resumes after the rolls. Only the Depths, never a daily dungeon.
    const dr = advCfg('depthsRun', null);
    if (dr && dr.day && dr.day !== dayKey() && s.dungeon && fragWanted(s).length && advCfg('depthsResetDay', '') !== dayKey()) {
      advSet('depthsResetDay', dayKey());
      forgeLogAdd("Depths climb ended at the day reset: today's class-fragment rolls come first (a reload ends it with no penalty, floors kept)");
      setTimeout(() => location.reload(), 1500);
    }
    // the daily Depths budget: a climb still going at CFG.depthsDayMaxH h (today's earlier climbs included) is ended by
    // a reload (no penalty, floors kept), only the run we started (same dungeon id) and once per run
    if (dr && dr.dg && s.dungeon && String(s.dungeon.id || s.dungeon.kind || '') === dr.dg && advCfg('depthsCut', '') !== dr.t + '|' + dayKey()) {
      const used = depthsToday(dr);
      if (used >= CFG.depthsDayMaxH * 3600e3) {
        advSet('depthsCut', dr.t + '|' + dayKey());
        forgeLogAdd(`Depths climb ended after ${(used / 3600e3).toFixed(1)} h today (the daily ${CFG.depthsDayMaxH} h): a reload ends it with no penalty, floors kept; leveling and the rest get the day`);
        setTimeout(() => location.reload(), 1500);
      }
    }
    // expeditions between checks: a finished run is collected and its slot refilled within a minute or so (light: the
    // game's preview only, with the last plans)
    if (setOn('expeditions') && !BUSY && !ADV_RUNNING && !PUSH_BUSY && expDue(s)) {
      BUSY = true; window.__sfoWork = true;
      const parts = [];
      expRun(parts, () => {}).catch((e) => log('expeditions', e)).finally(() => { BUSY = false; window.__sfoWork = false; parts.forEach((p) => forgeLogAdd(p)); });
    }
    const now = Date.now();
    const changed = advSig(s) !== ADV_LAST_SIG;
    const due = now - Math.max(ADV_LAST_RUN, advCfg('lastRun', 0)) > CFG.advFullEverySec * 1000;
    // today's dungeons not done and their retry time has come (e.g. they waited for the party plan after a reload)
    const dgDue = advCfg('dungeons', true) && advCfg('dgDay', '') !== dgKey(s) && advCfg('dgNext', 0) > 0 && now > advCfg('dgNext', 0);
    const wbDue = advCfg('worldBoss', true) && !s.dungeon && (s.heroes || []).length >= 3 && wbTickets(s) > 0 && now > advCfg('wbNext', 0);
    if ((changed || due || dgDue || wbDue) && now - ADV_LAST_RUN > CFG.advMinGapSec * 1000) advisorCycle(false);
  }
  // every start (a crash restart included) comes back with automatic play on and no travel hold
  advSet('on', true);
  setTimeout(() => { const s = liveSave(); if (s) { advSet('travelAt', { t: Date.now(), map: s.lastHuntMap || s.mapId, stage: s.stage }); advSet('travelSeen', null); } }, 25000);
  // first full check 30 s after launch, then every 30 min (sooner when something changes, never closer than 10 min)
  setTimeout(() => { ADV_LAST_RUN = 0; advisorTick(); setInterval(advisorTick, CFG.advCheckSec * 1000); }, 30000);

  // ------------------------------------------------------------ panel views for the Advisor
  const advHead = () => ''; // the Advisor's switches live in the Automation tab now
  const ago = (t) => { const m = Math.round((Date.now() - t) / 60000); return m < 1 ? 'just now' : m < 60 ? `${m} min ago` : m < 48 * 60 ? `${Math.round(m / 60)} h ago` : `${Math.round(m / 1440)} days ago`; };
  const advEmpty = () => `<div class="card empty"><p class="lead">${ADV_RUNNING ? 'Checking now: results show here when it finishes (2–8 min).' : 'Not checked yet.'}</p>`
    + (ADV_RUNNING ? '' : `<button class="b" data-act="advnow" title="Runs every automation that is on, right now (2–8 min)">${ic('play')}Check now</button>`) + '</div>';
  const bindAdvSw = (root) => {
    root.querySelectorAll('[data-sw^="adv:"]').forEach((el) => { el.onchange = () => advSet(el.dataset.sw.slice(4), el.checked); });
    const b = root.querySelector('[data-act="advnow"]');
    if (b) b.onclick = () => { b.disabled = true; b.textContent = 'Checking…'; advisorCycle(true); };
  };
  function renderAdv() {
    const v = lsGet('sfOtim.growView', 'map');
    if (v === 'map') renderTravel(); else if (v === 'dg') renderDungeons(); else renderGrow();
  }
  function renderTravel() {
    const out = box.querySelector('.advres'); if (!out) return;
    if (!TRAVEL) { out.innerHTML = advHead('travel', 'runes', 'chestFarm') + advEmpty(); bindAdvSw(out); fitPanel(); return; }
    const T = TRAVEL, pg = pager('travel', T.rows.length, Math.max(3, PER - 2), renderTravel);
    const beat = T.boss.wins / Math.max(1, T.boss.runs) >= CFG.travelBossWin;
    const here = (r) => r.map === T.cur.map && r.stage === T.cur.stage;
    out.innerHTML = advHead('travel', 'runes', 'chestFarm') + `<div class="card"><div class="ch"><b>Next boss: ${esc(mapName(T.frontier))} ${T.fStage}</b><span class="${beat ? 'up' : 'down'}">${T.boss.wins}/${T.boss.runs} wins</span></div>`
      + '<div class="rows">' + T.rows.slice(pg.from, pg.to).map((r) => `<div class="r${here(r) ? ' cur' : ''}"><div class="m"><div>${esc(mapName(r.map))} ${r.stage}${here(r) ? ' · now' : ''}</div>`
        + `<div class="s">${Math.round(r.killsH)} monsters/h${r.wipes ? ` · <span class="down">wiped ${r.wipes}/${r.runs}</span>` : ''}</div></div><b title="XP/h per hero">${fmt(r.xph)}</b></div>`).join('')
      + `</div>${pg.html}</div>` + (T.action ? `<div class="verdict">${ic('sparkles')}<span>Go to ${esc(mapName(T.action.map))} ${T.action.stage}: ${esc(T.action.why)}.</span></div><div class="acts"><button class="b pri" data-go>${ic('play')}Go there</button></div>`
        : `<div class="verdict">${ic('sparkles')}<span>${T.cur.map === T.frontier && T.cur.stage === T.fStage ? 'Progressing: the party is on the next boss stage.' : 'The party is already in the best place.'}</span></div>`);
    pg.bind(out); bindAdvSw(out);
    const go = out.querySelector('[data-go]');
    if (go) go.onclick = async () => { if (BUSY) return; BUSY = true; try { const e = await applyTravel({ ...T.action, manual: true }, setStatus); setStatus(e ? 'Travel skipped: ' + e : 'Travelled.'); if (!e) { T.cur = { map: T.action.map, stage: T.action.stage }; T.action = null; renderTravel(); } } finally { BUSY = false; } };
    fitPanel();
  }
  function renderDungeons() {
    const out = box.querySelector('.advres'); if (!out) return;
    if (!DGN) { out.innerHTML = advHead('dungeons', 'worldBoss', 'chores') + advEmpty(); bindAdvSw(out); fitPanel(); return; }
    out.innerHTML = advHead('dungeons', 'worldBoss', 'chores') + '<div class="card"><div class="rows">' + DGN.rows.map((r) => {
      const state = !r.entries ? 'no runs left today' : r.pick ? `<span class="up">runs ${diffName(r.pick)}</span>` : 'no difficulty safe yet';
      const next = (r.trials || []).map(({ d, t }) => `${diffName(d)} ${t ? (t.err ? esc(t.err) : `${t.wins}/${t.runs}`) : '?'}`).join(' · ');
      return `<div class="r"><div class="m"><div title="${esc(r.blurb)}"><b>${esc(r.name)}</b> <span class="muted">· ${r.entries} left</span></div><div class="s">${[state, next].filter(Boolean).join(' · ')}</div></div></div>`;
    }).join('') + '</div></div>';
    bindAdvSw(out); fitPanel();
  }
  function renderGrow() {
    const out = box.querySelector('.advres'); if (!out) return;
    const view = lsGet('sfOtim.growView', 'map');
    const head = advHead(view === 'fuse' ? 'fuse' : view === 'trait' ? 'traits' : null);
    if (view === 'trait') { renderTraitLab(out, head); return; }
    if (!GROW) { out.innerHTML = head + advEmpty(); bindAdvSw(out); fitPanel(); return; }
    if (GROW.unsupported) { out.innerHTML = '<p class="lead">This game version\'s fusion rules weren\'t found: update the script.</p>'; return; }
    const after = async (fn) => { if (BUSY) return; BUSY = true; try { setStatus(await fn()); if (CAMP_BY_US) { await leaveCamp(); CAMP_BY_US = false; } GROW = planGrow(); renderGrow(); } catch (e) { setStatus('Stopped: ' + e.message); } finally { BUSY = false; } };
    if (view === 'fuse') {
      const rows = [...GROW.heroes.map((f) => ['hero', f]), ...GROW.pets.map((f) => ['pet', f])];
      const pg = pager('fuse', rows.length, Math.max(3, PER - 2), renderGrow);
      out.innerHTML = head + '<div class="card"><div class="rows">' + rows.slice(pg.from, pg.to).map(([k, f], j) => {
        const i = pg.from + j;
        const who = `<b>${esc(f.name)}</b>${f.owner ? ` <span class="muted">· ${esc(f.owner)}'s pet</span>` : ''}`;
        if (f.need) return `<div class="r"><div class="m"><div>${who}</div><div class="s">${RARITY(f.rarity)} · needs ${f.need} more ${RARITY(f.rarity)} ${k === 'hero' ? 'hero(es) in storage' : 'free pet(s)'}</div></div></div>`;
        const worth = fuseWorth(f, liveSave());
        return `<div class="r"><div class="m"><div>${who} → ${RARITY(f.rarity + 1)} <span class="${f.gain > 0 ? 'up' : 'muted'}">+${gainPct(f.gain).toFixed(1)}%</span></div>`
          + `<div class="s" title="Sacrifices: ${esc(f.partners.map((p) => p.name).join(', '))}">${Math.round(f.chance * 100)}% chance · ${f.cost.toLocaleString('en-US')} gold${f.protect ? ` · ${f.runesNeed} Bond Rune(s)` : ''}${f.traitTxt ? ` · ${esc(f.traitTxt)}` : ''}</div></div>`
          + `<button class="b sm${worth ? ' pri' : ''}" data-fuse="${i}">Fuse</button></div>`;
      }).join('') + `</div>${pg.html}</div><p class="lead">The gain shown is if it succeeds. ${info('Sacrifices are your weakest heroes or pets of the same rarity, never one the party planner may want. With enough Bond Runes a failed fusion keeps the sacrifices. Automatic fusion without Bond Runes only fuses when the expected gain (chance × gain) is at least 2% and the chance is 20% or more. With Bond Runes (nobody is lost on a failure) it fuses at any chance when the gain if it succeeds is at least 2%.')}</p>`;
      pg.bind(out);
      out.querySelectorAll('[data-fuse]').forEach((b) => { b.onclick = async () => {
        const [k, f] = rows[+b.dataset.fuse]; if (BUSY) return;
        if (!(await askOk(`Fuse ${f.name} → ${RARITY(f.rarity + 1)}? Chance ${Math.round(f.chance * 100)}%, ${f.cost.toLocaleString('en-US')} gold.${f.protect ? ` Uses ${f.runesNeed} Bond Rune(s): if it fails, nobody is lost.` : ` Sacrifices ${f.partners.map((p) => p.name).join(', ')}, even if it fails.`}${f.traitTxt ? ` ${f.traitTxt}.` : ''}`))) return;
        after(() => doFuse(k, f, setStatus));
      }; });
    } else if (view === 'level') {
      out.innerHTML = head + (GROW.xfer.length ? '<div class="card"><div class="rows">' + GROW.xfer.map((x, i) => `<div class="r"><div class="m"><div><b>${esc(x.recv.name)}</b> <span class="muted">· Lv ${x.recv.lv}</span></div>`
        + `<div class="s">${x.best ? `${esc(x.best.donor.name)} (Lv ${x.best.donor.lv}) → Lv ${x.best.level} · ${x.best.gold.toLocaleString('en-US')} gold` : 'no spare hero to take XP from: run the Drowned Library'}</div></div>`
        + (x.best ? `<button class="b sm" data-xfer="${i}">Transfer</button>` : '') + '</div>').join('') + '</div></div>'
        : `<p class="lead">${PARTY ? 'No stored hero needs leveling to beat your party.' : 'Run Plan party (Party tab) first: it finds the stored heroes worth leveling.'}</p>`);
      out.querySelectorAll('[data-xfer]').forEach((b) => { b.onclick = async () => {
        const x = GROW.xfer[+b.dataset.xfer]; if (BUSY || !x.best) return;
        if (!(await askOk(`Transfer ${x.best.donor.name}'s training to ${x.recv.name} (→ Lv ${x.best.level}) for ${x.best.gold.toLocaleString('en-US')} gold? ${x.best.donor.name} is consumed; their gear goes back to the bag.`))) return;
        after(() => doTransfer(x, setStatus));
      }; });
    }
    bindAdvSw(out); fitPanel();
  }
  /** Grow → Traits: pick a party hero, see the best traits a roll can give (simulated) with their odds, and roll. */
  let TL_RES = null; // the last result line, shown on the card
  let TL_HEAD = null; // the card's header (redraws from outside the card)
  const tlRedraw = () => { const o = box.querySelector('.advres'); if (o && TL_HEAD != null && lsGet('sfOtim.growView', 'map') === 'trait') renderTraitLab(o, TL_HEAD); };
  /** Your confirmed reroll: simulate (own simulators), then roll. While a check runs, the check does the rolls at its
   *  next pause. Stored with the rolls done so far, so a reload (an update) resumes it with only the rest. */
  let TL_JOB_ON = false;
  async function traitJob(uid, n, at = Date.now(), used = 0) {
    lsSet('sfo.traitJob', { uid, n, at, used });
    TL_PICK = uid; TL_RES = null; TL_JOB_ON = true;
    const left = n - used, x = liveSave().heroes.find((y) => y.uid === uid);
    try {
      if (!x) throw new Error('that hero left the party');
      if (left < 1) return;
      const slot = traitSlotPick(x);
      if (!(TLAB && TLAB.uid === uid && TLAB.slot === slot && Date.now() - TLAB.at < 6 * 3600e3 && traitLabRows())) {
        TL_SIM = `${x.name}: simulating traits…`; tlRedraw();
        await traitLabRun(uid, slot, (m) => { TL_SIM = m; tlRedraw(); });
      }
      TL_SIM = null;
      let err = null;
      const run = async () => {
        try { const r = await traitRollFor(left, (m) => { TL_WAIT = m; tlRedraw(); }, 'auto'); TL_RES = r.short; setStatus(r.msg); } catch (e) { err = e; }
        if (CAMP_BY_US) { try { await leaveCamp(); } catch (_) { /* the next check goes back to hunting */ } CAMP_BY_US = false; }
      };
      const what = `${x.name}: ${left} roll${left === 1 ? '' : 's'} queued`;
      TL_WAIT = BUSY ? `${what}, starting at the check's next pause…` : 'Rolling…'; tlRedraw();
      await new Promise((res) => {
        TL_JOB_RUN = { run: async () => { TL_WAIT = 'Rolling…'; tlRedraw(); await run(); res(); } };
        const iv = setInterval(async () => {
          if (!TL_JOB_RUN) { clearInterval(iv); return; } // the check took it
          if (!BUSY && !(liveSave() || {}).dungeon) { const j = TL_JOB_RUN; TL_JOB_RUN = null; clearInterval(iv); BUSY = true; try { await j.run(); } finally { BUSY = false; } return; }
          TL_WAIT = `${what}, starting at the check's next pause · the check now: ${NOW.text || 'working'}${progTail()}`; tlRedraw();
        }, 1000);
      });
      if (err) throw err;
    } catch (e) { TL_RES = `Trait reroll stopped: ${esc(gameMsg(e.message))}`; } finally { TL_SIM = null; TL_WAIT = null; TL_JOB_ON = false; lsSet('sfo.traitJob', null); tlRedraw(); }
  }
  /** Picking a hero on the card: show the last simulation, or simulate now (own simulators; a newer pick cancels it). */
  function traitPick(uid) {
    const x = liveSave().heroes.find((y) => y.uid === uid); if (!x) return;
    TL_PICK = uid; TL_RES = null;
    const slot = traitSlotPick(x), c = TLAB_BY[uid];
    if (c && c.slot === slot && Date.now() - c.at < 6 * 3600e3) { TLAB = c; if (traitLabRows()) { TL_SIM = null; tlRedraw(); return; } }
    const g = TL_GEN + 1;
    TL_SIM = `${x.name}: simulating traits…`; tlRedraw();
    traitLabRun(uid, slot, (m) => { if (g === TL_GEN) { TL_SIM = m; tlRedraw(); } })
      .then(() => { if (g === TL_GEN) { TL_SIM = null; tlRedraw(); } })
      .catch((e) => { if (g === TL_GEN) { TL_SIM = null; TL_RES = `Trait simulation stopped: ${esc(gameMsg(e.message))}`; tlRedraw(); } });
  }
  // a confirmed reroll cut short by a reload (an update) goes on by itself, with the rolls left (within 30 min)
  { const resume = () => { const j = lsGet('sfo.traitJob', null); if (!j) return; if (!liveSave()) { setTimeout(resume, 10000); return; } if (Date.now() - j.at < 30 * 60e3) traitJob(j.uid, j.n, j.at, j.used || 0); else lsSet('sfo.traitJob', null); }; setTimeout(resume, 30000); }
  // the slot worth replacing on a two-trait hero: the one the team misses least
  const traitSlotPick = (x) => { let slot = 0; if ((x.traits || []).length > 1) { const base = teamValue(liveSave()); let lo = Infinity; x.traits.forEach((_, i) => { const sv = clone(liveSave()); sv.heroes.find((y) => y.uid === x.uid).traits.splice(i, 1); const loss = base - teamValue(sv); if (loss < lo) { lo = loss; slot = i; } }); } return slot; };
  /** Trait reroll (your design, Dec 16): pick a hero, say how many rolls, OK the cost; it simulates every trait a roll
   *  can give (its own simulators), rolls (Trait Scrolls first, then Souls) until one of the best 5, keeping the best
   *  roll otherwise, and shows only the trait it ended with and how much better the hero hunts. */
  function renderTraitLab(out, head) {
    const s = liveSave(); if (!s) return;
    TL_HEAD = head;
    const sc = scrolls(s), free = soulsFree(s), n0 = Math.max(1, Math.min(500, lsGet('sfo.traitN', 20)));
    const pick = s.heroes.find((x) => x.uid === TL_PICK);
    const busy = TL_JOB_ON, L = pick && TLAB && TLAB.uid === pick.uid && traitLabRows();
    let html = head + `<div class="card"><div class="ch"><b>Trait reroll</b><span>${free.toLocaleString('en-US')} Souls · ${sc} Trait Scroll${sc === 1 ? '' : 's'}</span></div>`
      + `<div class="acts">${s.heroes.map((x) => `<button class="b sm${pick && pick.uid === x.uid ? ' pri' : ''}" data-tlh="${x.uid}"${busy ? ' disabled' : ''}>${esc(x.name)}</button>`).join('')}</div>`;
    // what the hero has, the best a roll can give, and the odds of a top 5: keep rolling, or another hero?
    if (pick && L && !busy) {
      const b = L.top[0], cur = L.h.traits[TLAB.slot], row = (k, v, sub) => `<div class="r"><div class="m"><div>${k}</div>${sub ? `<div class="s">${sub}</div>` : ''}</div>${v}</div>`;
      html += '<div class="rows" style="margin-top:4px">' + row('Current trait', `<b>${esc(traitName(cur))}</b>`)
        + (L.target.length
          ? row('Best a roll can give', `<b>${esc(traitName(b.t))}</b> <b class="up">${fmtTraitGain(b.g)}</b>`, 'hunting XP and chests vs the current trait')
            + row(`Chance a roll lands a top ${L.target.length}`, `<b>${(L.pHit * 100).toFixed(1)}%</b>`, `${L.target.map((r) => `${esc(traitName(r.t))} ${fmtTraitGain(r.g)}`).join(' · ')}`)
          : row('Already one of its best 5', '<span class="muted">another hero gains more</span>'))
        + '</div>';
    }
    if (pick && !busy && !TL_SIM && L && L.target.length) html += `<div class="acts" style="margin-top:6px"><input type="number" min="1" max="500" step="1" value="${n0}" data-tln style="width:60px" aria-label="Rolls"><span class="hint">rolls</span><button class="b pri" data-tlgo>Roll</button>`
      + `${info('Trait Scrolls first, then Souls. Every trait a roll can give is simulated first (about a minute). Rolling stops at one of the best 5; otherwise the hero keeps the best trait the rolls gave, or the one it has if none beat it.')}</div>`;
    const line = TL_SIM || TL_WAIT;
    if (line) html += `<p class="lead" style="margin-top:6px"><span class="up">${esc(line)}</span></p>`;
    else if (TL_RES) html += `<p class="lead" style="margin-top:6px">${TL_RES}</p>`;
    out.innerHTML = html + '</div>';
    const redraw = tlRedraw;
    out.querySelectorAll('[data-tlh]').forEach((b) => { b.onclick = () => traitPick(+b.dataset.tlh); });
    const ni = out.querySelector('[data-tln]'); if (ni) ni.onchange = () => lsSet('sfo.traitN', Math.max(1, Math.min(500, Math.round(+ni.value || 1))));
    const go = out.querySelector('[data-tlgo]');
    if (go) go.onclick = async () => {
      const x = liveSave().heroes.find((y) => y.uid === TL_PICK); if (!x) return;
      const n = Math.max(1, Math.min(500, Math.round(+ni.value || 1))); lsSet('sfo.traitN', n);
      const cost = traitRollCost(x.rarity || 0), useSc = Math.min(n, sc), souls = (n - useSc) * cost;
      const total = [useSc && `${useSc} Trait Scroll${useSc === 1 ? '' : 's'}`, souls && `${souls.toLocaleString('en-US')} Souls`].filter(Boolean).join(' + ');
      if (!(await askOk(`Roll ${x.name}'s trait up to ${n} time${n === 1 ? '' : 's'}: at most ${total}${souls > free ? ` (you have ${free.toLocaleString('en-US')} free Souls: it stops when they run out)` : ''}. It stops early on one of the best 5 traits.`))) return;
      traitJob(x.uid, n);
    };
    bindAdvSw(out); fitPanel();
  }

  window.__sfoDebug = { VERSION, pushState: () => ({ pushing: advCfg('pushing', null), pre: PUSH_PRE, listening: !!PUSH_SUB, busy: PUSH_BUSY, stats: advCfg('pushStats', null) }), moveCal: () => calibrateMove(() => {}, true), moveState: () => MOVE_E, errors: (n) => errList(n), errorsRaw: () => lsGet(ERR_KEY, []), syncGameSettings, planDepths: () => planDepths(() => {}), depthsState: () => DEPTHS, strongestReady: () => strongestReady(), planDungeons: () => planDungeons(() => {}), loadSim, questList: () => questList(), questDetour: (q) => questDetour(q || (() => {})), questPlan: () => QUEST_PLAN, planGrow: () => planGrow(), rarityName: (r) => RARITY(r), roleGuards, recentParty, keepUids, supportNeed: () => supportNeed(liveSave(), loadRoles(), advCfg('levelBlock', {})), partyTemplate, fitsTemplate, realWiped: (m, st) => realWiped(liveSave(), m, st), wipeLog: () => lsGet(WIPE_KEY, []), partyLineups: (o) => partyLineups(liveSave(), loadRoles(), { keepRoles: lsGet('sfOtim.partyKeepRoles', true), ...(o || {}) }), runeTier, sellPlan, runClean, autoSell, reforgeOptions,
    // every beaten stage of every map, with the planner's full check (CFG.farmSeeds hunts of CFG.farmSeconds), plus the planner's pick
    travelTable: () => simTurn(async () => {
      const save = liveSave(), maps = huntMaps(save), sim = await loadSim(); await sim.setSave(save);
      const pts = Object.fromEntries(save.heroes.map((h) => [h.uid, { ...(h.skillPts || {}) }]));
      const all = []; for (const m of maps) for (let st = 1; st <= Math.max(1, Math.min(5, (save.stageProgress || {})[m] || 1)); st++) all.push({ map: m, stage: st, pts, tacs: null });
      const rs = await sim.farmMany(all, Array.from({ length: CFG.farmSeeds }, (_, i) => 2000 + i * 7919), CFG.farmSeconds);
      const n = Math.max(1, save.heroes.length);
      const rows = all.map((o, i) => ({ map: mapName(o.map), id: o.map, stage: o.stage, lv: stageLv(o.map, o.stage), xph: Math.round(rs[i].xph / n), chestH: +chestRate(o.map, rs[i], o.stage).toFixed(2), wipes: rs[i].wipes, deathsH: rs[i].sec ? +(rs[i].deaths / rs[i].sec * 3600).toFixed(1) : 0, goldH: Math.round(rs[i].goldH || 0) }));
      const plan = await planTravelNow(() => {});
      return { rows, pick: plan.best && { map: plan.best.map, stage: plan.best.stage, chestPick: !!plan.best.chestPick, matPick: !!plan.best.matPick, fragPick: !!plan.best.fragPick, xpLoss: plan.best.xpLoss || 0, short: plan.best.short || 0 }, action: plan.action, cur: plan.cur, boss: plan.boss && { wins: plan.boss.wins, runs: plan.boss.runs }, frontier: plan.frontier, fStage: plan.fStage };
    }), carriers: async () => { CARRY = null; const c = await traitCarriers(); return c.why; }, uses: () => USES && { n: USES.set.size, maps: USES.maps }, fragOffers: () => fragOffers(), fragBuyers: () => fragBuyers(liveSave()).map((h) => h.name), planWorldBoss: (q) => planWorldBoss(q || (() => {})), swapBoards: () => swapBoards(), swapSpare: () => swapSpare(liveSave()).map((x) => x.uid), swapState: () => ({ on: swapOn(), info: SWAP_INFO, hold: [...swapHold()], wanted: [...SWAP_WANTED] }), mailSwap: async () => { const p = []; await mailSwapStep(p, () => {}); return p; }, freeSpin: async () => { const p = []; await freeSpin(p); return p; }, fragState: async () => fragState(liveSave()), traitProof: async (uid, slot, n) => { const s = liveSave(), h = s.heroes.find((x) => x.uid === uid), odds = traitOdds(h, slot).slice(0, n || 3), sim = await loadSim(true);
      const opt = { map: s.lastHuntMap, stage: s.stage || 1, pts: Object.fromEntries(s.heroes.map((x) => [x.uid, { ...(x.skillPts || {}) }])), tacs: null }, sd = [2000, 9919];
      const base = clone(s); base.dungeon = null; base.heroes.forEach((x) => { delete x.traitOffer; });
      const ta = performance.now(); const old = []; for (const o of odds) { const sv = clone(base); sv.heroes.find((x) => x.uid === uid).traits[slot] = clone(o.t); await sim.setSave(sv); old.push((await sim.farmMany([opt], sd, CFG.farmSeconds))[0]); }
      const tb = performance.now(); await sim.setSave(base); const nw = await sim.farmMany(odds.map((o) => { const tr = clone(h.traits); tr[slot] = clone(o.t); return { ...opt, mods: { traits: { [uid]: tr } } }; }), sd, CFG.farmSeconds); const tc = performance.now();
      return { oldMs: Math.round(tb - ta), newMs: Math.round(tc - tb), same: odds.every((o, i) => JSON.stringify(old[i]) === JSON.stringify(nw[i])), rows: odds.map((o, i) => [traitName(o.t), old[i].xp, nw[i].xp, old[i].kills, nw[i].kills]) }; }, traitOdds: (uid, slot) => { const h = liveSave().heroes.find((x) => x.uid === uid); return h && traitOdds(h, slot || 0); }, traitLab: (uid, slot) => traitLabRun(uid, slot || 0, () => {}), traitLabRows: () => { const L = traitLabRows(); return L && { top: L.top.map((r) => [traitName(r.t), +(r.g * 100).toFixed(1), +(r.p * 100).toFixed(2), r.full]), pHit: L.pHit, cost: L.cost, n: L.rows.length }; }, heroListOnce: (n, p, f) => heroListOnce(n, p, f), heroSales: () => lsGet('sfo.bmHeroOurs', []), fragPartners: () => FRAG_PARTNERS, fragName: (id) => fragName(id), dgLeft: () => dgLeft(), petRank: (launch) => { const k = 'sfOtim.adv.chestFarm', was = localStorage.getItem(k); try { if (launch != null) localStorage.setItem(k, JSON.stringify(!launch)); return (liveSave().pets || []).map((p) => [petName(p), p.rarity, +petOne(p).toFixed(3)]).sort((x, y) => y[2] - x[2]).slice(0, 8); } finally { if (was == null) localStorage.removeItem(k); else localStorage.setItem(k, was); } }, dgKey: () => dgKey(liveSave()), bm:() => BM && { at: BM.at, seen: BM.seen, none: BM.none || null, list: BM.list.map((x) => ({ item: String(itemName(x.o.item)).replace(/<[^>]+>/g, ''), hero: x.hero, slot: x.slot, gain: +(x.gain * 100).toFixed(1), price: x.o.price, cur: x.o.currency })) }, bmScan: () => bmScan(false), wbTickets: () => wbTickets(liveSave()), allOffers: () => bmOffers(), G: () => GAME, st: () => store().getState(), notify: (m) => notify(m), tuneDry: (say) => simTurn(() => combatTuneNow(liveSave().lastHuntMap, say || (() => {}))), combatTune, tw: () => ({ input: USER_INPUT_AT, since: TOWN_SINCE, fixing: TOWN_FIXING, busy: BUSY, adv: ADV_RUNNING, tac: TAC_BUSY, inTown: inTown(), paused: autoPaused(), started: STARTED_AT }), levelSpot: () => { LEVEL_SPOT = null; return levelSpot(() => {}); },  workshop: (p, dry) => workshop(p || [], () => {}, dry), itemGains: (s, it) => itemGains(s, it), books: () => simTurn(() => bookPlanNow(() => {})), heroUses: (s) => heroUses(s || (() => {})), expDry: async () => { const p = []; await expRun(p, () => {}, true); return p; }, uses: () => USES, planGrow: (sv) => planGrow(sv), send: (c) => sendCmd(c), guard: () => ({ ...GUARD, why: pausedWhy() }), chores: (...a) => chores(...a), ensureCamp: () => ensureCamp(), leaveCamp: () => leaveCamp(), bmOpen: () => bmOpen(), bmClose: (f) => bmClose(f), gameMsg: (m) => gameMsg(m), futurePick: (...a) => futurePick(...a), seedMedian: (...a) => seedMedian(...a), legRaw: (...a) => legRaw(...a), rawOk: (...a) => rawOk(...a), partyMin: (...a) => partyMin(...a), autoLineup: (...a) => autoLineup(...a),
    planTravel, planDungeons, planGrow, advisorCycle, reportDay, reportSnap, priceRecord, undoAvail, teamValue, advSig, renderAdv,
    get ADV() { return { TRAVEL, DGN, GROW }; }, partyPlan: () => PARTY, planParty, loadSim, liveSave,  notify, planClean: () => planClean(liveSave(), loadRoles()), transferDeep: () => planTransferDeep(liveSave(), loadRoles(), lsGet(LS.focus, 'caca')), planForgeOn: (sv, ref) => planForge(sv, loadRoles(), lsGet(LS.focus, 'caca'), ref), planTransfer: () => planTransfer(liveSave(), loadRoles(), lsGet(LS.focus, 'caca')), planTransferShallow: () => planTransferShallow(liveSave(), loadRoles(), lsGet(LS.focus, 'caca')), optimize, optimizeSkills, teamScore, roleOf, game: () => GAME, forgeTick, selfTest, gearTarget, forgeLog: () => lsGet('sfOtim.forgeLog', []), runOptimize, planForge: () => planForge(liveSave(), loadRoles(), lsGet(LS.focus, 'caca')), loadGame, CFG };
})();
