# Hesavi Arcane Compendium & D&D 5e Character Companion

An all-in-one, offline-first Progressive Web App (PWA) and digital compendium designed for Dungeons & Dragons 5th Edition players and Dungeon Masters. Featuring a character builder, dynamic combat sheet, automated advantage/disadvantage calculations, spell-activated combat buffs, one-click Roll20 macro export, client-side encrypted party sync via Cloudflare KV, and an extensible homebrew and sourcebook engine.

---

## Table of Contents

- [Key Capabilities & Highlights](#key-capabilities--highlights)
- [Character Sheet & Combat Engine](#character-sheet--combat-engine)
  - [Two-Column & Split View Modes](#two-column--split-view-modes)
  - [Automated Advantage & Disadvantage Engine](#automated-advantage--disadvantage-engine)
  - [Spell-Activated Combat Buffs](#spell-activated-combat-buffs)
  - [One-Click Copy to Roll20 (`/r20`)](#one-click-copy-to-roll20-r20)
  - [Turn Action Economy Classifier](#turn-action-economy-classifier)
  - [Spell Slots & Magic Item Charges](#spell-slots--magic-item-charges)
  - [Short & Long Rest Engine](#short--long-rest-engine)
  - [Senses, Passives & Feat Bonuses](#senses-passives--feat-bonuses)
  - [Inventory, Attunement & Currency](#inventory-attunement--currency)
  - [Session Journal & Bestiary Creature Attachment](#session-journal--bestiary-creature-attachment)
- [Character Builder & Manager](#character-builder--manager)
  - [Standard Array Enforcer with "Remove Limit" Toggle](#standard-array-enforcer-with-remove-limit-toggle)
  - [Full Multiclassing Support](#full-multiclassing-support)
  - [Bulk Character Operations & Search](#bulk-character-operations--search)
- [Compendium, Homebrew & Sourcebooks](#compendium-homebrew--sourcebooks)
  - [Search & Fast Category Filtering](#search--fast-category-filtering)
  - [Custom Homebrew Studio](#custom-homebrew-studio)
  - [Dynamic Sourcebook Pack Engine](#dynamic-sourcebook-pack-engine)
- [Arcane Vault Cross-Platform Sync](#arcane-vault-cross-platform-sync)
  - [End-to-End Encryption (AES-GCM 256-bit)](#end-to-end-encryption-aes-gcm-256-bit)
  - [Cloudflare Workers KV Multi-Tenant Storage](#cloudflare-workers-kv-multi-tenant-storage)
  - [One-Tap Manual Authoritative Sync](#one-tap-manual-authoritative-sync)
  - [Manual JSON Backup & Restore](#manual-json-backup--restore)
- [PWA, Mobile Navigation & Offline Operation](#pwa-mobile-navigation--offline-operation)
  - [Touch Swipe Navigation](#touch-swipe-navigation)
  - [Service Worker & Offline Cache](#service-worker--offline-cache)
  - [Edge Gatekeeper & Security](#edge-gatekeeper--security)
- [Local Storage & Guardrails](#local-storage--guardrails)
- [Deployment & Setup](#deployment--setup)

---

## Key Capabilities & Highlights

- **Zero-Installation Offline PWA**: Operates fully offline in any modern browser on Desktop, iOS, Android, or Tablet.
- **Two-Column Split & Responsive Views**: Switch seamlessly between dual-column landscape layout and single-column mobile view with swipe gestures.
- **Dynamic Combat Automation**: Turn on spells like *Haste*, *Bless*, *Hunter's Mark*, or *Mage Armor* and watch weapon attacks, AC, and saving throws update immediately.
- **Instant Roll20 Macros**: Copy ready-to-paste Roll20 chat commands (`/r`, `/em`, template rolls) for attacks, damage, ability checks, and spells with one click.
- **Zero-Polling Cloud Sync**: E2E-encrypted cross-device synchronization powered by Cloudflare KV using a private Arcane Vault Code.
- **Complete SRD 5.1 & Custom Homebrew**: Comprehensive database of spells, items, monsters, feats, and classes, with support for loading custom sourcebook JSON packs.

---

## Character Sheet & Combat Engine

### Two-Column & Split View Modes
- **Dual-Column Landscape Mode**: On tablets and desktops, split your screen across two logical feature panels simultaneously (e.g., *Actions* beside *Spells*, or *Abilities* beside *Skills*).
- **Navigation Presets**:
  - **Overview**: Abilities, vitals, saving throws, and senses paired with Features & Traits.
  - **RolePlay**: Ability checks paired with the full 18-skill proficiency matrix.
  - **Combat**: Weapons, combat actions, and attacks paired with Spellbook turn economy.
  - **Resting**: Equipment inventory, currency, and attached Bestiary companions/mounts.
- **Single-Column Full Width Mode**: Optimized for portrait mobile screens with quick panel-selector dropdown and previous/next panel controls.
- **Collapsible Vitals Header**: Toggle between full health/speed/initiative vitals and a compact single-line strip for maximum vertical play area.

### Automated Advantage & Disadvantage Engine
- **Rules Inspector Modal**: Inspect every active source of advantage and disadvantage on your character in one unified dialog.
- **5e Condition Toggles**: Quick-toggle any standard condition (Blinded, Charmed, Deafened, Frightened, Grappled, Incapacitated, Invisible, Paralyzed, Petrified, Poisoned, Prone, Restrained, Stunned, Unconscious, Exhaustion levels 1–6).
- **Automatic Rule Propagation**:
  - *Prone*: Automatically calculates disadvantage on your attack rolls and advantage on melee attacks against you.
  - *Restrained / Paralyzed / Stunned*: Applies advantage to incoming attacks and disadvantage on dexterity saves.
  - *Poisoned*: Imposes disadvantage on all attack rolls and ability checks.
  - *Invisibility*: Grants advantage on attacks you make.
- **Manual Overrides**: Toggle roll mode between **Auto Engine**, forced **Advantage**, and forced **Disadvantage**.

### Spell-Activated Combat Buffs
- **One-Tap Combat Buff Toggles**: Activate spell effects directly from your spell list to modify your combat statistics dynamically:
  - **Haste**: Grants +2 AC, advantage on DEX saving throws, doubled speed, and +1 extra attack per Action.
  - **Bless**: Adds +1d4 to attack rolls and saving throws.
  - **Hunter's Mark / Hex**: Appends bonus damage to weapon attacks and imposes disadvantage on target ability checks.
  - **Divine Favor / Spirit Shroud**: Injects extra elemental damage dice into melee/weapon strikes.
  - **Shield**: Temporarily boosts AC by +5 until the start of your next turn.
  - **Mage Armor / Barkskin**: Recalculates base unarmored AC based on spell rules.
- **Weapon Attack Integration**: Active spell buffs appear directly inside weapon damage formulas and Roll20 macros.

### One-Click Copy to Roll20 (`/r20`)
- **Roll20 Macro Buttons**: Every attack, weapon damage roll, skill check, saving throw, and spell card includes a dedicated **R20** copy button.
- **Formatted Chat Syntax**:
  - Generates Roll20-compatible markdown macros (e.g., `/em strikes with Longsword! [[1d20 + 7]] to hit, dealing [[1d8 + 4]] slashing damage`).
  - Supports Advantage/Disadvantage rolling format (`[[ {1d20, 1d20}kh1 + 5 ]]`).
  - Includes spell description, save DC, and damage scaling templates formatted for immediate chat paste.

### Turn Action Economy Classifier
- **Automatic Classification**: Classifies spells, class features, feats, and item actions into strict action categories:
  - **Action** (Standard attacks, casting time 1 Action, standard abilities)
  - **Bonus Action** (Offhand attacks, quick spells, Cunning Action, Bardic Inspiration, Rage)
  - **Reaction** (Shield, Hellish Rebuke, Opportunity Attacks, Counterspell, Uncanny Dodge)
  - **Ritual / Longer** (Spells with 1-minute+ casting times or ritual tags)
- **Combat Partitioning**: The *Actions in Combat* panel strictly separates active battle options from passive traits and background lore.

### Spell Slots & Magic Item Charges
- **Interactive Slot Matrix**: Visual slot check-boxes for Levels 1 through 9. Tap to mark used; long-rest to recover.
- **Upcasting Badges**: Visual indicator tags for spells prepared or cast at higher slot tiers.
- **Magic Item Spells & Charges**: Charged magic items (e.g., *Wand of Magic Missiles*, *Ring of Animal Influence*) track their charges independently so casting their granted spells does not consume character spell slots.

### Short & Long Rest Engine
- **Short Rest Drawer**:
  - Displays remaining vs. maximum Hit Dice by class die denomination (d6, d8, d10, d12).
  - Spend Hit Dice individually with CON modifier healing applied automatically.
  - Recharges Short Rest features (Action Surge, Second Wind, Ki points, Warlock pact slots, Wild Shape).
- **Long Rest**:
  - Restores full maximum Hit Points and clears temporary HP.
  - Resets all spell slots and item charges marked for daily reset.
  - Recovers up to half of total Hit Dice (minimum of 1).
  - Clears temporary conditions and restores short/long rest class features.

### Senses, Passives & Feat Bonuses
- **Passive Calculations**:
  - **Passive Perception**, **Passive Investigation**, and **Passive Insight** calculated accurately (10 + skill bonus).
  - Automatic +5 / -5 modifiers applied when skill advantage or disadvantage is active.
  - Automatic +5 passive bonus applied when the **Observant** feat is equipped.
- **Vision Tracking**: Accurately aggregates Darkvision range (racial traits + class features + magic item bonuses) and Truesight.

### Inventory, Attunement & Currency
- **Weight & Capacity**: Real-time carrying weight calculation compared against standard 5e strength capacity (STR × 15 lbs).
- **Attunement Tracker**: Enforces attunement slot limits (3 standard slots, scaling up for Artificer class features).
- **Multi-Denomination Currency**: Track Copper (CP), Silver (SP), Electrum (EP), Gold (GP), and Platinum (PP) with a dedicated management modal.

### Session Journal & Bestiary Creature Attachment
- **Campaign Journal**: Chronological log for recording session dates, quest objectives, NPC notes, and adventure summaries directly on the sheet.
- **Attached Bestiary Creatures**: Attach any creature stat block from the Compendium (familiars, animal companions, summoned elementals, polymorph/wild shape forms, or mounts) with complete HP, AC, speed, and ability scores.

---

## Character Builder & Manager

### Standard Array Enforcer with "Remove Limit" Toggle
- **Default Standard Array Lock**: By default, assigns ability scores strictly using the official 5e Standard Array (`15, 14, 13, 12, 10, 8`), preventing duplicate allocation.
- **"Remove Limit" Toggle**: Players using Point Buy, rolling 4d6-drop-lowest, or custom homebrew stats can tap **Remove Limit** to unlock full manual score editing.

### Full Multiclassing Support
- **Multiclass Toggle**: Add secondary and tertiary classes to a single character.
- **Level Allocation**: Manage individual class levels independently.
- **Automatic Recalculations**: Automatically computes total character level, proficiency bonus (+2 to +6), multiclass spell slot matrices, and heterogeneous hit die pools (e.g., 5d10 Fighter + 3d8 Cleric).
- **Standardized Nomenclature**: Clear, standardized naming for classes, subclasses, and subclass features across all sources.

### Bulk Character Operations & Search
- **Instant Search**: Filter heroes by name, class, subclass, race, or campaign notes.
- **Batch Selection**: Multi-select characters for batch deletion or mass backup.
- **Sorting Options**: Sort your roster alphabetically (A–Z) or by character level (High–Low).

---

## Compendium, Homebrew & Sourcebooks

### Search & Fast Category Filtering
- **Multi-Category Compendium**: Instant search across Spells, Items, Monsters, Feats, Races, Classes, and Backgrounds.
- **Prominent Category Filter**: Large, mobile-friendly dropdown selector with sub-category filtering (e.g., filter spells by school, level, or class; filter weapons by properties).
- **De-emphasized Homebrew Buttons**: Keeps the primary search and category browsing front and center.

### Custom Homebrew Studio
- **Integrated Creator**: Build and edit custom Spells, Magic Items, Feats, and Monster stat blocks with built-in schema validation.
- **Compendium Injection**: Custom creations immediately become searchable and equipable across all character sheets.
- **Tombstone Sync**: Deleting a homebrew item propagates a deletion tombstone across connected devices so deleted items stay deleted.

### Dynamic Sourcebook Pack Engine
- **JSON Data Pack Upload**: Import legally owned or homebrew sourcebook JSON files into local IndexedDB storage.
- **Sourcebook Manager**: View loaded packs, inspect entry counts, or disable specific sourcebooks to tailor the active ruleset for a specific campaign.
- **Prominent Legal Disclaimer**: Clarifies homebrew intent and provides safe usage guidelines for community and third-party content.

---

## Arcane Vault Cross-Platform Sync

### End-to-End Encryption (AES-GCM 256-bit)
- **Zero-Knowledge Architecture**: Data is encrypted directly inside your browser using native Web Crypto (`crypto.subtle`) before leaving your device.
- **PBKDF2 Key Derivation**: Derives a 256-bit AES-GCM key from your private Arcane Vault Code with a random cryptographic salt.
- **Native Gzip Compression**: Payloads are compressed using the browser's `CompressionStream` prior to encryption to minimize bandwidth and storage.

### Cloudflare Workers KV Multi-Tenant Storage
- **Multi-Device & Party Sync**: Use a single Arcane Vault Code across your PC, mobile phone, and tablet—or share a code with your party members.
- **Hashed Vault Identifiers**: The server only ever sees a one-way SHA-256 hash of your Vault Code; your actual vault code and unencrypted data are never exposed to the server.
- **Isolated Sourcebook Storage**: Large sourcebook data packs are stored in a dedicated KV key with fingerprint checking so routine character syncs remain lightning fast.

### One-Tap Manual Authoritative Sync
- **No Timed Background Polling**: Eliminates battery drain, unnecessary network calls, and Cloudflare KV quota exhaustion by running syncs only when explicitly commanded.
- **Unsynced Edit Indicator**: An amber status dot appears on the **Sync** button whenever local changes have been made since the last sync.
- **Platform Authority on Tap**:
  - Tapping **Sync** on the device where edits were entered marks that device's state as authoritative, stamping newest timestamps and pushing to the vault.
  - Tapping **Sync** (or opening the app) on another device pulls the latest vault state and immediately updates the live character sheet on screen.

### Manual JSON Backup & Restore
- **Full Workspace Backup**: Export your entire roster of characters, custom homebrew items, and settings into a single timestamped `.json` file.
- **Single Character Export**: Download an individual character file (`character_name_dnd5e.json`) for quick sharing.
- **Safe Import Engine**: Choose between non-destructive merge or complete replacement with schema validation.

---

## PWA, Mobile Navigation & Offline Operation

### Touch Swipe Navigation
- **App-Level Swiping**: Swipe left or right anywhere on mobile to transition smoothly between the four primary tabs: **Library**, **Search**, **Characters**, and **Settings**.
- **Sheet-Level Swiping**: Swipe left or right on the character sheet to cycle through your dual-column section pairs (Overview &rarr; RolePlay &rarr; Combat &rarr; Resting) or individual panels.

### Service Worker & Offline Cache
- **Service Worker (`sw.js`)**: Caches all HTML, scripts, fonts, and assets locally.
- **Installable PWA**: Add to home screen on iOS (Safari Share &rarr; Add to Home Screen) or Android (Chrome Install App) for a fullscreen, native app experience with custom icons.

### Edge Gatekeeper & Security
- **Cloudflare Worker Gatekeeper (`_worker.js`)**: Public by default for forkable deploys; optionally protects a hosted instance with an edge-level passkey cookie when `GATE_SECRET` is configured in Cloudflare Dashboard Secrets.
- **Asset Fallback**: Configured with `wrangler.jsonc` (`run_worker_first: true`) and `.assetsignore` to prevent unauthorized asset crawling or infinite redirect loops.

---

## Local Storage & Guardrails

- **IndexedDB Primary Storage**: Large capacity database engine via `idbStorage` ensuring your sourcebooks and character roster persist reliably across browser restarts.
- **Automatic Legacy Migration**: Seamlessly migrates existing `localStorage` data into IndexedDB without loss.
- **Configurable Guardrail Limits**:
  - Maximum 30 saved characters.
  - Maximum 100 custom homebrew entries per category.
  - Real-time IndexedDB storage quota and usage estimator displayed in the Settings tab.

---

## Deployment & Setup

### Option 1: Zero-Setup GitHub Pages PWA (Recommended Default)

Hesavi runs 100% client-side with offline caching and zero-server **P2P / QR Sync** (`Yjs` + `WebRTC` via `@trystero-p2p/nostr`, plus offline local Wi-Fi QR handshakes and `.hesavi-sync` snapshot files).

1. Fork this repository on GitHub.
2. In your fork, go to **Settings → Pages → Build and deployment → Source** and choose **GitHub Actions**.
3. Push to `main` (or manually trigger the **Deploy PWA to GitHub Pages** workflow in the **Actions** tab).
4. Open your published GitHub Pages URL once, tap **Add to Home Screen / Install App**, and use Hesavi offline anywhere.

### Local Development & Verification

```bash
npm install
npm run dev      # Start Vite dev server
npm run build    # Build modular dist/ bundle + inject Service Worker precache manifest
npm test         # Run automated audit, engine, and P2P CRDT sync tests
```

### Option 2: Optional BYO Cloudflare Worker (Cloud Vault Sync)

Cloudflare hosting and KV sync are completely optional and never hardcoded to the repository author's account:

1. Build the site (`npm run build` outputs to `dist/`).
2. Deploy with `npx wrangler deploy`.
   - The gatekeeper is **disabled by default** so public/forked deployments work immediately.
   - To lock a private instance, set `GATE_SECRET` in **Cloudflare Dashboard → Workers & Pages → Settings → Variables and Secrets** (never commit passkeys to git).
3. To enable optional Arcane Vault Code cloud KV sync, create a KV namespace named `HESAVI_COMPENDIUM_KV` in your own Cloudflare account and bind it in **Settings → Bindings** (or uncomment the template block in `wrangler.jsonc`).
4. In Hesavi **Vault → Settings → Cross-Platform Sync → Optional BYO Sync Server**, paste your Worker URL (or leave blank if loading the app from the Worker itself).

---

*Hesavi Arcane Compendium is an open tool intended for homebrew adventures and compatible with the 5th Edition Systems Reference Document (SRD 5.1) under the Creative Commons Attribution 4.0 International License (CC-BY-4.0).*
