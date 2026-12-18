# SoulForge Desktop

A small always-on window for SoulForge Idle that loads the optimizer script by itself, with no Tampermonkey or
browser tab needed. Close the window and it keeps running in the system tray.

## Install (for friends)

1. Download **SoulForgeDesktop.zip** from the latest release: https://github.com/Juniorzz/soulforge-desktop/releases/latest
2. Unzip it into a folder of your own (for example Documents\SoulForgeDesktop) and run **SoulForgeDesktop.exe**.
3. Windows may say "Windows protected your PC": the app isn't code-signed. Click **More info â†’ Run anyway**.
4. Sign in to SoulForge in the window. Your logins and settings stay on your PC (`%USERPROFILE%\.soulforge-desktop`).

Needs Windows 10 or 11 (the WebView2 engine is already part of Windows).

**Settings:** a new account starts with every switch off. Open **Optimizer → Automation** and turn on only what you
want; each switch takes effect at once and stays as you left it through updates. Your switches and sliders are also
saved online for your account, so they follow it to any PC. What's kept online: those settings, your account name, the
optimizer's version, a random id per PC (shared by the accounts on it) and a scrambled code of your internet
connection (never your IP address: it can't be turned back into one). The app's creator can see which accounts use the
app and which share a PC or a connection (the game allows 2 accounts per PC at launch); nothing else from your account
leaves your PC.

**Heads-up:** with its switches on, the optimizer plays for you: it equips, forges, fuses, travels and spends gold (and
Souls only within the limits you set) on its own.
Check the game's rules on automation before using it on an account you care about.

## Updates

The app updates itself from this repository's releases: it checks 10 s after starting and every 10 minutes.
- Optimizer updates load in place (the game reloads; no restart).
- App updates replace the exe, then every account closes and reopens with its tabs.
- Every file is checked against the SHA-256 in the release's manifest before it's used.
- Tray menu: **Check for updates** and **Automatic updates** (on/off).

Publishing a version (maintainer): raise `AppVersion` in src\Updater.cs and/or `VERSION` in optimizer.user.js, then
`.\release.ps1 -Notes "what changed"`.

## Use it

1. Run `dist\SoulForgeDesktop.exe`.
2. Sign in to SoulForge in the window. The app has its own login, separate from Chrome; it remembers you
   after the first time.
3. Close the window when you're done looking. The game and the optimizer keep running in the tray.

**Tray icon:**
- Left-click shows or hides the window.
- Right-click opens the menu.

The badge on the icon shows the state at a glance. Each state has its own shape, so you don't need to tell
the colors apart:

| Badge | Meaning |
|---|---|
| green dot | running, optimizer on |
| amber dot | optimizer is working (forging, equippingâ€¦) |
| red dot with **!** | needs attention: hover the icon or open the menu to see why |
| grey dot | starting / sign-in needed |
| grey ring | offline, retrying (30 s â†’ 1 â†’ 2 â†’ 5 min) |

**Menu:**
- the current status, and **Recent activity** (the last 30 events, kept since the app started);
- **Show SoulForge**;
- **Reload game + script**: also picks up a new `optimizer.user.js`;
- **Open script folder**;
- **Notifications**, **Game sound** and **Start with Windows** toggles;
- **Quit**: exits cleanly. Use it instead of ending the process in Task Manager, which can lose recent settings.

Notifications are kept quiet:
- at most one routine notification every 5 minutes;
- errors always come through;
- nothing is shown while the window has focus.

**Your settings stay put.** Sign-in, game settings (chat size, music) and optimizer settings live in the game's
local storage, as in Chrome. The app also keeps a copy, encrypted for your Windows account
(`%LOCALAPPDATA%\SoulForgeDesktop\game-settings.bin`), updated a few seconds after any change. If a crash or
forced shutdown loses something, it's put back on the next start. It only refills missing keys and never
overwrites what's there. Signing out stays signed out.

**Several accounts.** Tray â†’ **Accounts â†’ Add an accountâ€¦** opens a new window with its own sign-in, settings,
tray icon and process. Each account's tray icon and title show its name; **Accounts** lists them all, so you can
open any of them. Measured per client: about 2 cores and 2 GB while its window is visible and full-width, and
1.2â€“1.6% of one core and about 200 MB while it sits in the tray. **Remove an account** (only when its window is
closed) deletes that account's data from this PC; your game progress is on the game's server.

**Signing out.** Tray â†’ **Sign out of this accountâ€¦** removes the sign-in from that window only and returns it to
the sign-in screen. Game and optimizer settings stay. Signing out in the game itself works too.

**Safety stops.** The optimizer pauses all automatic work, instead of retrying forever, when:
- the same account is already running in another of this app's windows: it says so in the tray and on the button,
  and resumes within 10 minutes of the other window closing;
- 12 game actions fail in a row (for example the game moved your session elsewhere);
- more than 500 actions go out in one minute (a runaway loop; the normal top speed is about 400).

Click the Optimizer button to resume after the last two.

**What runs on its own** (only while the app is open, in the window or the tray):
- gear and free skill points: checked every 30 min, and it acts only if something changed and the team gains
  at least 0.3%;
- Black Market scan: every 10 min, notify only; it never buys;
- forge: every 30 min, only if you ticked "Forge automatically" (off by default).

Everything else (Improve all, Party, Boss, Farm/h, Sell) runs only when you click it.

**Moving the optimizer bar.** It starts in the bottom-right corner. Drag the **Optimizer** button to move the whole
bar, then click the lock icon at its end so it can't move by accident. Alt+click the Optimizer button puts it back
in the corner.

## Hands-off play (optimizer 3.37)

The optimizer plays the game; you only open chests, eggs and mail. On top of gear, forge, bag cleaning,
dungeons, travel, fusion and lineups, the Advisor's **Daily chores** switch (Grow tab â†’ Dungeons view)
covers the rest:
- **Quest board:** accepts each day's posters right away (progress only counts after accepting) and claims
  them when done.
- **Season pass:** claims the free rewards (premium ones too, if you bought the pass). Claimed chests and eggs
  wait for you.
- **Mara:** collects what sold. Every 3 hours, lists Rare+ items nobody can equip and bag junk worth more there than at the shop, at the Sell tab's prices. Unsold listings are repriced after 24 h (5% for Epic+ or valuable ones, 20% for the rest), and a cheaper listing makes way for a more valuable item.
- **The Depths:** one run a day from town. The game keeps climbing floors until the party loses. If they're
  closed, it looks again in 3 hours.
- **Never:** anything paid in Souls (premium pass, Souls shop, Souls market buys), or giving up a dungeon.

**Without VIP** there's no Camp. Everything that needs the Camp walks the party to town instead:
- The party uses the town NPCs (Smith, Quest Board, Mara).
- It then goes back to the same map and stage, and checks that it really left town.
- Without VIP, the periodic market scan doesn't walk to town by itself. It runs when the party is already
  there.

Game messages show in English, through the game's own dictionary.

**Levels and traits from sacrificed heroes (3.38):**
- **Level transfer** gives the receiver 30% of the donor's total XP, not the donor's level. A Lv 33 donor takes a
  Lv 3 hero to about Lv 25. The donor must be stored, Lv 5 or higher, and of the same or lower rarity. It costs
  300 Ã— donor levelÂ² gold, and the donor is consumed.
  - The hero who's currently leveling gets these transfers too.
  - Donors are never heroes the party planner wants or a fusion needs.
- **Traits** pass only through fusion: you sacrifice 3 stored heroes of the main hero's rarity.
  - The Advisor picks the sacrificed heroes' traits that add the most team strength, as many as the game allows.
  - The traits carry over even when an unprotected fusion fails. A failed protected one keeps everything,
    traits included.
  - So when the traits alone are worth 2% or more, the Advisor fuses without runes, even at low rarity odds.
    Smaller trait gains keep the rune protection.
- **Who may be sacrificed (3.39):** only heroes with no use at all, now or on the maps ahead.
  - Each map's monsters have their own elements, so every lineup is scored on the current map and the next 3,
    12 levels ahead. It uses both the quick team score and real combat simulations.
  - A hero in any lineup within 3% of a map's best has a use, and is never an XP donor or fusion fodder.
  - This check runs only when your heroes change, and takes about half a minute.
  - Fusions that still lack partners no longer hold heroes back from other uses.

### Expeditions (3.103)

The **Expeditions** switch (Automation, Heroes) keeps Bruna's slots busy with bench heroes:
- **Who goes:** bench heroes no plan needs. Staying home: the heroes the party planner is about to bring in, trait
  carriers, heroes listed for sale, and the 3 spares of each party hero's rarity that its fusion would use. A fusion
  that needs a hero who is out waits for that hero, one run (8 h) at most.
- **Where:** the game's own preview scores each team on every open map. A team goes only where its power reaches
  the map's recommended power, so it can't fail, and to the map that pays most. Teams are heroes close in level,
  because a team's map is capped by its lowest level.
- **Focus:** Auto (the default) sends teams with a hero worth leveling (one the party planner wants, a tank/healer
  backup, or Lv 20+) on Hero training, and the rest of the bench, fusion fodder whose XP would be lost, on Loot. Or
  one focus for all: Hero training (each hero gets the full XP), Gold, or Loot. Gold pays little next to hunting.
- **Tickets** go only to the richest runs. Three of a kind are fused only when there are more than two days of runs
  can use, because three tickets used one by one give more bonus than the fused one.
- **Outpost points:** safety first (harder maps for the same team), then speed, then the focus, then luck.
- Finished runs are collected so the slot frees up. Chests and eggs only land in your stock, unopened.
- Bench heroes can't be equipped (the game equips party heroes only), so they go with the gear they wear.

### Faster party checks (3.81)

- **Measured:** each check scores every possible party per map (about 4,300 on a 33-hero account) on the game page's thread, about 130 ms each; two thirds of that is the game's own hero-stats function. Caching that function was measured and rejected: only 15.5% of its inputs repeat, and the lookup cost more than it saved.
- **Who's useful** (which heroes a future lineup needs) is saved and survives restarts and updates; it's keyed to the levels it simulates, so ordinary level-ups no longer redo it.
- **Fusions don't wait** for a new answer: they use the last one, and any hero it didn't judge (new, or with a changed rarity) counts as useful.
- **Look-ahead stops** at the first upcoming map that even the best party, 12 levels ahead, can't beat comfortably (no wipes, stage boss won 8 times in 10). Every map still counts for travel and farming.
- **Yielding** back to the game between steps: the browser's 4 ms timer floor (4.9 ms per party) is replaced by a message-channel yield (0.016 ms), about 80 s saved per check on a large roster. The ranking was verified identical before and after on the same save.
- **Updates:** each account restarts onto new app files at its own idle moment; none sits closed waiting for another.
### Upgrades, market, updates (3.79â€“3.80, app 1.1.x)

- **Weapons first:** weapon upgrades count 1.5Ã— when the forge picks where to spend (damage clears stages faster); the rest goes to the piece with the most gain per gold.
- **Ascension to â˜…10** on every piece (the game's cap). Up to â˜…3 it never fails; from there the protected ascension is used (a failure keeps the copy and the stones; only gold and Tempering Dust are spent). Ascension needs a copy of the same item and rarity in the bag, which the cleaner now keeps.
- **Refine to the game's cap:** +10, plus 1 per â˜… (protected refine from +11).
- **Market:** auto-buys any piece with a 5%+ power gain; all buys of a round together cost at most 10% of your gold (including their forging), and weapons rank first when that can't cover everything. The market is read only while the party is already at the Camp or in town (forge and potion trips); never a trip just for it.
- **Game updates first:** on the game's update screen the optimizer stops sending commands and clicks Reload at once. Every 5 min it also checks whether a new game version was deployed; if so, the game reloads on it before anything else runs.
- **App updates never interrupt work:** a new optimizer reloads the game, and a new app restarts all accounts, only once the optimizer is idle (not mid-fusion, mid-trip or in a dungeon).
- **Always on the taskbar:** closing the window minimizes it; quit from the tray menu. Starts with Windows or after an update open minimized, with every tab.
### Safety for heroes, compositions, potions (3.74â€“3.78)

- Heroes used up by fusions or level transfers: a hard check right before each one refuses it if the hero is any of these:
  - your best tank or best healer, or your last tank or last healer;
  - the last hero of its subclass at that rarity or higher;
  - kept for a trait;
  - useful on the next maps.
- Fusion log lines now name the partners that were used up.
- Why: on 12/10 the ladder fused away both accounts' tanks (and the second account's healers). The party planner never tried lineups with a tank, so tanks never counted as useful.
- Party mixes: the planner tries 3 DPS, 2 DPS + tank, 2 DPS + healer, and DPS + tank + healer. The best lineup of each mix gets the combat check.
- Bringing in a hero who must level first takes a 10%+ XP/h gain at their target level (CFG.investMinGain). Level transfers only take a donor whose subclass stays in the roster. Transfer math: 30% of the donor's XP arrives, and it costs 300 Ã— LvÂ² gold.
- Potions: below 500 health or mana potions, the optimizer finishes the boss, goes to the Camp or town, tops both up to 3,000, and goes back. The game's own trip back only fires for health potions.

### Hidden tabs at full speed, trait carriers, tab strip (3.71)

- Hidden accounts used to be throttled hard: a 10 ms timer took 12-16 s, so the second account's Advisor passes never finished (its last finished check was 4 hours old, so no ladder fusions ran). WebView2 now starts without background throttling, renderer backgrounding or Windows efficiency mode. A hidden account also stays "visible" to its page, so it gets the same priority as the tab in front.
- A hidden account draws nothing: frames are held and endless animations pause, the same as the render switch.
- Trait carriers: a bench hero whose Rare, Epic, Peculiar or Golden trait would add 1%+ to a party hero (measured, put on that hero in place of its weakest trait) is never fodder or an XP donor. It climbs the ladder as the main hero until it matches the party's rarity, where the party's fusion can inherit the trait. At most 8 are kept, the best one per trait.
- Tab strip: a starting account writes tabs-live.txt once it's ready, so the other windows show its tab without a click.

### Pets, update screen, away summary (3.70)

- Pets: each Advisor pass gives the party the best three pets and fuses spare pets four at a time, up to the party pets' rarity. A party pet gets fused once three spares of its rarity exist. Each fusion costs at most 5% of the spare gold (CFG.petGoldShare). Bond Runes stay for heroes.
- Pet choice: from Legendary up, a pet goes to the hero whose power gains the most, measured with the team score. Below Legendary a pet only gives farm bonuses, valued drops > XP > gold > move speed, with the game's 70% caps.
- Server update screen: Reload is clicked after 20 s, then after 40 s, 80 s and so on (5 min at most) until the server is back.
- "While you were awayâ€¦" summary: Continue is clicked after 3 s.
- First live pass: 6 pet fusions (2 up, 4 failed); 27 pets down to 13.

### Class fragments from the market, gold only (3.69)

- Whenever the market list updates, a party hero's missing class fragment (Lv 35+, unevolved) is bought from a **gold** listing, cheapest first, for at most half the spare gold (CFG.fragBuyShare). Souls listings are never bought. A listing over the cap is logged once and left. The next Advisor pass runs the Trial.
- Game reference value of a fragment: 500,000 gold; sellers may ask up to 50Ã— that.
- First live check: 200 listings, 13 class fragments. 12 were for Souls (589â€“2,000) and 1 for gold (Soul Reaper, 2,000,000). None was for Joran's or Iara's subclass, and Luma's was 2,000 Souls.

### Evolution first: farm where class fragments drop (3.68)

- **Class fragments** (game code): one roll per stage-boss kill (0.4%) or alpha kill (0.1%), doubled past 35 stages beaten. At most 200 rolls a day; guaranteed after 500 rolls without one. The subclass is random among all 16. They drop **only on stages whose level is above (stages beaten in total + 1) âˆ’ 10**, and a higher map doesn't raise the chance.
- **Rule:** while a party hero is Lv 35+, unevolved and missing their fragment, and today's 200 rolls aren't used, the party farms the best-XP stage that can drop fragments (up to 35% less XP/h). This beats the hero-chest and leveling picks; only a comfortable boss push beats it.
- First run: Sunken Forge 4 (Lv 29, no fragments) â†’ Glass Plain 3 (Lv 38), for 12% less XP/h.

### Elevate errors, eye inside the button (3.67)

- **"Faltam materiais de <map>" toasts:** the forge planner counted a map's materials differently from the game. It included any item that drops there (runes, books, fragmentsâ€¦); the game counts only items in its material table, minus ore, Dust, Ascension Stones and technique scrolls/tomes. Plans now use the game's rule. Each elevation is also re-checked live right before it's sent, and skipped quietly (waits for materials) if other errands spent them since the plan.
- **The eye is part of the Optimizer button** (placed just right of it), so the two always move and resize together.

### Auto switch on the button, cheap paused view, evolution trials (3.61â€“3.66)

- **The Optimizer button holds the Auto switch.** Its left icon shows the state, and clicking it switches: â–¶ green = auto on, â–¶ yellow = working now, âšâš red = paused, â–  red = safety stop (click to resume). The rest of the button opens the panel as before. The Auto button left the tactics bar.
- **No animated star:** any running animation makes the browser redraw the whole window every frame. Measured: about 80% of a core with the view paused.
- **Paused game view:** the eye moves with the Optimizer button. The picture refreshes every 5 s (dimmed), so it's never blank or stale. Endless animations (pulsing chest pill, chat glows) freeze; ones that end on their own (toasts, popups, notices) keep running.
  - Main account, idle: **about 55% of a core in total vs about 200% with the view on**. Each account has its own eye.
- **Leveling and hero chests:** a chest spot must also keep the whole party's XP/h within 15%, not just the leveled hero's.
- **Evolution trials** (Lv 35 + the subclass fragment): the fragment is read from the save, so a new one is used on the next pass. The trial waits for a nearly-spawned stage boss first. A loss keeps the fragment and retries in 1 h.

### Game render switch, comfortable boss pushes (3.59â€“3.60)

- **Eye button** right of the Optimizer button: pauses the game view. The canvas freezes, dimmed, and the page's endless CSS animations (chat name glows, orbiting soulsâ€¦) pause. The game keeps playing, and menus, chests, eggs and mail still work. Click again and everything resumes where it was. Remembered per account.
  - Measured, both accounts, idle: **204% â†’ 47% of one core**, about 300 MB less memory.
- **Unbeaten bosses only when comfortable:** at least 95% simulated wins, at most 0.3 hero deaths per fight, and a hunt to it with no wipes, at most 2 deaths/h, killing at least 60% as fast as the best spot.

### Reopens where you left, readable notices, 30-min passes (3.58)

- **The app reopens on the tab you were on.** The others come back hidden behind it. A tab restored in the background stays hidden; before this it could show on top.
- **Advisor passes:** the first one 30 s after launch, then every 30 min. A change (new hero, level, mapâ€¦) triggers one sooner, never closer than 10 min apart.
- **Notices:** one row per action, a gold label (Travel, Leveling, Combat setupâ€¦) over a short detail, shown longer when there's more to read.

### Tabs that stay, rules that don't fight (3.56â€“3.57)

- **Open account tabs are remembered** and come back, behind the first one, when the app starts again. Closing a tab with its Ã— forgets it.
- **Tab switch:** the incoming window is shown cloaked, painted, then revealed; the old one hides after that. No white frame.
- **Rule order for where to hunt:**
  1. A beatable next boss (with a safe hunt to it) always wins, even while a hero is being leveled.
  2. A hero 10+ levels behind decides the spot (their own XP/h), with the same hero-chest rule (1.5Ã— the chests for up to 15% less XP).
  3. Otherwise the party's best XP/h, ties broken by gold and gear, with the hero-chest rule.
  - Your own move holds all of this for 3 hours (the Auto button ends the hold).
- **Forge:** town-only work waits for a batched trip unless it's worth 3%+, then it goes at once. No more "0 swaps" log lines.

### Seamless tabs, honest status (3.55)

- **Switching account tabs:** no Windows open/close animation, and the window border and caption are drawn in the strip's dark color, so there's no white flash. A maximized window comes up maximized directly.
- **Status line:** shows the real last check (saved only when one ran), or "first check in ~N min" on a fresh start.

### Uptime, live status, chests (3.51â€“3.54)

- **Live status line** under the Optimizer button: what it's doing now, or where the party hunts and when it last checked.
  - In town or at the Camp it says why (the errand), or that you sent the party there and when it goes back.
- **Fewer town trips:**
  - Gear swaps, elevation and dismantling are done in the field.
  - Automatic â˜…, refines and reforges wait for a batched trip (at most one an hour); your own clicks still go at once.
  - Transmuting is done only when the party is already in town.
- **Never leaves near a boss:** before town, a dungeon or travel, it waits (up to 7 min) while the stage boss is out or 60%+ of its kills are done.
- **Hero chests:** expected chests per hour use the game's formula (0.02% Ã— min(6, 1 + level/10) per kill, Ã—10 on a stage-5 boss) with the simulated kills. A spot with 1.5Ã— the chests is taken for up to 15% less XP/h.
- **Party planner** also tries all-DPS lineups (no tank, no healer).

### Status star and notices (3.50)

- **The star on the Optimizer button shows the state:**
  - it twinkles while automatic play is on;
  - it spins while the Advisor is working;
  - it is still and dimmed when paused or stopped.
- **Notices** are one themed card (the panel's frame and colors) with a countdown bar.
  - They fade out on their own after 5 to 14 seconds, depending on length, and stay while the mouse is over them.
  - Click to close one. A newer notice replaces the older one, and the game's duplicate toast is gone.
  - The panel's log keeps them all.

### Combat setup and economy (3.49)

- **Combat setup is tuned in the simulator** on the hunting spot, after a change to the party, levels or map, and otherwise every 6 hours:
  - which 3 active and 2 passive skills each hero brings (once a hero has more than that);
  - the party's order;
  - each hero's stance, skill order, heal thresholds and emergency mode.
  - Your Boss/Adds choice and any "protect" tactic stay as they are.
  - A change is applied only at 2%+ more XP/h, with no more wipes and **at least as many boss wins**.
- **Transmute before dismantle:** a spare copy of a piece is transmuted (twice the Dust, plus Ascension Stones from Epic up). Anything else is dismantled as before.
- **Dust â†’ ore:** when the forge needs ore, spare Dust (above the reserves plus 2,000) is turned into ore (40 Dust each) before gold is spent.
- **Mara:** expired listings are taken back and listed again at fresh prices.
- The guild is the Camp, which was already in use.

### Pause means everything; back from town (3.48)

- **Auto runs everything:** the Advisor (lineups, leveling, travel, fusions, dungeons, Depths, daily chores) plus gear, forge, bag cleaning, market buys and tactics upkeep.
- **Paused stops all of it.** Your own clicks still work.
- **Back to hunting:** a party idle in town or at the Camp goes back to its hunting spot.
  - After a crash or restart, within about a minute.
  - Otherwise after 10 idle minutes.
- **Title-bar tabs** fit their name, with the name centered.

### Layout, start-up and bosses (3.47)

- **The panel lines up with the left end of the button bar.**
- **Notices appear beside the open panel**, never on top of it.
- **Every start turns automatic play on** and clears the travel hold, so an automatic restart after a crash resumes play by itself.
- **A lineup swap never lowers the boss win rate.** A lineup that hunts faster but loses more boss fights (for example with no tank to hold the boss) isn't taken.

### Ladder fusion, Bond Runes, Play/Pause (3.45)

- **Ladder fusion.** Spare stored heroes are fused in fours of the same rarity: Commons into Rares, Rares into
  Epics. Up to 4 fusions per pass.
  - These are heroes that no strong lineup wants on this map or the next 3.
  - The highest-level hero is kept as the main.
  - The results become fodder for the main heroes' fusions later.
  - It never goes above the party's highest rarity.
- **Bond Runes** only protect fusions whose result is Epic or better.
  - Ladder fusions use runes only if enough stay for the party's next fusion.
- **The tactics bar (Boss, Adds, â†º, Auto, lock) shows only while the Optimizer panel is open (3.46)**, so it never covers the game's buttons. When automatic play is paused, the Optimizer button says so.
- **Play/Pause button on the tactics bar.**
  - **Auto**: playing. Click to pause all automatic play.
  - **Paused**: click to resume, and a check runs right away.
  - **Auto (held)**: you moved the party, so auto-travel is waiting. Click to resume now instead of waiting 3 h.

### No-healer lineups and gear farming (3.43)

- **Lineups without a healer or without a tank are tested too** (for example tank + 2 DPS, or healer + 2 DPS).
  - The best lineup of every role mix always goes through the real combat check, which includes health and mana potions.
  - If a lineup with no healer kills faster without wiping, it wins.
- **Gold and gear count.** Simulated hunts now report gold/h and Rare+ drops/h. When two farming spots are within
  5% on XP/h, the one with more gold and gear wins.

### Adds first by default (3.42)

- **Adds first is the default.** Damage dealers hit the nearest enemy (the adds), then the boss. The tank holds the
  boss, and the healer keeps her "protect" tactic.
- **Boss is a toggle.** Click it for everyone on the boss; click it again to go back to adds first.
- **â†º restores your own tactics**, and from then on they're left alone.
- **Your choice is kept.** It's reapplied whenever something drifts, such as a new hero in the party, an evolution,
  or the game's default tactics.
- **Farm/h** tests only the mode you chose.

### Where to hunt (3.41)

- **Every stage of every unlocked map is simulated**, not just each map's highest stage.
  - A lower stage often kills much faster and never wipes.
  - With the game's 2-map margin (Dec 9 update), maps up to 2 behind the frontier give full XP.
- **The party pushes the frontier only when it can win.** That means the boss fight *and* the hunt leading to it
  must both run with no wipes. Otherwise it farms the best safe spot.
- **Leveling spot.** A hero 10+ levels under the party (or the hero being leveled) hunts where *they* gain the most
  XP/h.
  - Kill XP is capped by the hero's own level, so fast kills on an easy map win.
  - Normal travel waits until that hero has caught up.
- **XP count fix.** The simulator used to drop XP from level-ups during a simulated hunt. That made leveling heroes
  look far worse than they are. It now counts total XP, per hero.
- **Game updates.**
  - New Update Board posts are logged with their summary.
  - Every 30 minutes it checks for a newer game version, and reloads into it when nothing is running (never inside
    a dungeon).
  - The simulators run the game's own code, so every plan follows the new balance.
- **No more freezes.** Heavy checks now hand control back to the game between pieces of work.
  - Workshop check: an 11 s freeze â†’ at most 0.37 s, and it runs at most every 6 h.
  - Lineup planner: ~0.2 s hitches.
  - The market only re-scores listings that changed.

### More of the game, automated (3.40)

- **Workshop (Nima).**
  - Each day it crafts the free gear pieces from whichever unlocked map gives the biggest expected gain for a hero
    who can wear them.
  - Each piece's value is averaged over 24 simulated rolls, counting the forge's potential. A roll nobody would wear
    counts as zero, because it just gets sold.
  - It never crafts for a hero who is leveling fast.
  - Nothing is crafted when no piece reaches +1% expected. This is common: Workshop pieces are about 99% Rare,
    and elevated +10 gear usually beats them.
- **Old materials.** Once every party hero has outgrown a map's pieces (by 15 levels), its materials are traded
  10:1 for the newest map's.
- **Boss Forge.** Tried once a day, after the day's Workshop pieces, when it would make a piece worth having.
- **Skill books.** Each book goes to the skill that adds the most simulated XP/h, with no extra wipes. Books are
  kept when nothing adds at least 1%.
- **Technique tomes.** Ranks go to party heroes, lowest rank first.
- **â˜… ascension choices.** Pending choices are picked by team score.
- **Evolution trials.** A party hero at Lv 35 with the subclass fragment fights the trial; a lost trial is retried
  an hour later.
- **Black Market.**
  - No popup anymore; the list shows only when you press the Market button.
  - Gold listings that improve the team by 2%+ and cost at most 10% of your gold are bought automatically.
  - Souls listings are never bought.
- **Not automated:**
  - Chests, eggs and mail: yours to open.
  - Anything paid with Souls.
  - Divine heroes and pets: GM-only.
  - Abyss shop and legacy ranks: they unlock past Depths floor 2,000.

## Tabs in the title bar

Every account you have open is a tab at the top of the window.
- **Switch:** click a tab. That account shows in the same place and size; the others keep playing hidden,
  the same as in the tray.
- **New account:** click **+**. If you have closed accounts, **+** also lists them to open again.
- **Rename:** double-click the current tab, or right-click any tab â†’ **Rename**. Enter saves, Esc cancels.
  The name shows on the tab, the window and the tray icon.
- **Close:** click **Ã—** on a tab, or middle-click it. That account stops until you open it again with +.
- **Window:** snap layouts (hover the maximize button), dragging and resizing work like any window.

Each account is still its own process with its own sign-in, so one crashing never touches the others. The
strip costs nothing while idle: windows learn about new, closed or renamed tabs from a file watcher, with no
polling.

## Party planner (optimizer 3.30)

The optimizer panel's **Party** tab tries every lineup from your party plus your stored heroes:

1. **Simulates each stored hero at your party's level.** Rarity growth, skill points and unlocked skills all
   come from the game's own formulas.
2. **Re-fits gear for every lineup.**
3. **Re-tests the best three in real simulated hunts and boss fights**, using the game's own combat engine.

The what-if option assumes new heroes get a weapon refined like the one they replace. Refines don't carry
over between classes.

Nothing changes on your account until you click **Use this lineup**, and it asks you first.

## Advisor: the Grow tab (optimizer 3.34)

The Advisor keeps looking for a stronger party. Once a minute it compares a tiny signature of your save
(party, stored heroes, pets, levels, maps, Bond Runes, Trait Scrolls, the day), which costs about 0.004 ms.
It runs a full check only when that signature changes (a hatched egg, a hero from a chest, a level-up, a new
map) or every 3 hours, and never more than once every 20 minutes. **Check now** runs one right away.

A full check does four things, each with its own switch:

1. **Daily dungeons.** Sweeps difficulties you've already beaten for instant rewards. It enters a new
   difficulty only if the game's own engine wins it in at least 85% of simulated runs.
2. **Lineup (optimizer 3.35).** Re-runs the party planner when your heroes or storage change, for example
   after a chest or an egg. With **Swap lineups automatically** on (Party tab, on by default):
   - A lineup that's stronger right now goes in at once.
   - For a stored hero who'd be better once leveled:
     - It first gives them the training of spare heroes (level transfer). It never uses a hero the planner
       or a fusion wants.
     - Then it swaps them in to level by playing, and travel farms where nobody wipes meanwhile.
     - If every map wipes with them, it swaps back and waits 24 hours.
     - While they level, they stay in until they reach the planned level.
   - Look-ahead (3.36): when a stored hero is rarer than the hero they would replace, every lineup is also
     simulated 12 levels ahead, because rarer heroes grow more per level. They're brought in to level when
     their lineup wins there by 10% or more, with no wipes.
     - Their weapon counts as refined like the one it replaces only when automatic forging is on, because
       nothing else would refine it.
     - Runs only when your heroes change and a rarer stored hero exists. The result is kept for 12 hours.
   - Undo on the Gear tab puts the last lineup back.
3. **Fusion and traits.**
   - Fuses party heroes and their pets when the expected team gain is 2% or more. It uses Bond Runes when you
     have enough (a failure then costs only gold and runes); without runes, only at 20%+ odds.
   - Sacrifices only your weakest same-rarity heroes, never one the party planner may want.
   - Passes on a partner's trait when that helps.
   - Spends Trait Scrolls (never Souls) on the weakest trait and keeps whichever trait is better.
4. **Travel.** If the next boss (one stage past your best) wins at least 70% of simulated fights, the party
   moves on. Otherwise it farms the map with the best XP/h, avoiding maps where it wipes. If you move the
   party yourself, travel leaves it alone for 3 hours.

The Grow tab also has:
- **Level:** level transfers from spare heroes to the stored heroes the planner wants. It always asks first.
- **Last 24 h:** a short report of gold, levels and team strength.

Elsewhere:
- **Undo** (Gear tab): puts back the party and gear from before the last **Improve all** or lineup change.
- **Price memory:** Market rows flag cheap or pricey listings compared with past prices. When nothing similar
  is listed, Sell prices items from their earlier prices.

## Update the optimizer

Replace `dist\optimizer.user.js` with a newer copy, then choose tray menu â†’ **Reload game + script**.

## Why it's light

| | SoulForge Desktop | Electron wrapper |
|---|---|---|
| Download | ~1 MB (exe 47 KB + Microsoft's WebView2 DLLs) | ~180 MB |
| Browser engine | WebView2, already part of Windows 11 (same Chromium) | its own Chromium copy |

- When hidden, the page stops drawing frames, because nobody sees them. The optimizer's timers and the game's
  simulation worker keep running.
- Chromium's "1 wake-up per minute" throttling for hidden pages is turned off. Otherwise a forge round would
  crawl while the app sits in the tray.
- The app talks to the optimizer only when its state changes. It watches a few of the optimizer's own small
  elements, never the game screen. There's no polling.
- After 12 hours, the page reloads once, while hidden and idle, so memory can't creep up over days.

## Build it yourself

```powershell
.\build.ps1
```

This uses the C# compiler that ships with Windows (.NET Framework 4.8); there's no SDK to install. It
downloads the pinned WebView2 SDK from NuGet once, and refuses any DLL that isn't signed by Microsoft.

## Credits

Icons: [Lucide](https://lucide.dev) (ISC license).
