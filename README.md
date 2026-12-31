# Suzume-Jong (すずめ雀 · 麻雀將) — Mobile Multiplayer

A mobile-first, portrait-mode multiplayer web version of **Suzume-Jong (すずめ雀 / 麻雀將)** by Sugorokuya & Shinojo, designed for 2–5 players playing together on their own phones.

## Live URL

- **Live Multiplayer App:** https://suzume-jong-188702333981.asia-southeast1.run.app
- **GitHub Pages Mirror:** https://williamwwlww.github.io/mj-public/

## Features

- **Phone-to-Phone Multiplayer (2–5 Players):** Sign in with Google, create a 4-letter Room Code, and share the invite link directly via WhatsApp, iMessage, or copy-paste.
- **Anti-Cheat Server-Authoritative Hands:** The 44-tile central pool and every player's private 5/6-tile hand are dealt and validated on the server so hidden tiles are never exposed to opponents.
- **Complete Official Rules:**
  - 44-tile deck: Bamboo `1–9` (4 each, including 1 red `赤` bonus copy per number), 4 `發`, and 4 `中` (all 4 `中` count as Red Tiles `赤`).
  - Face-up **Dora (`ドラ`)** indicator (exact tile match = `+1 pt`).
  - Two 3-tile sets (**Sequence** `+1 pt`, **Triplet** `+2 pts`) with the **5-Point Minimum (`5点縛り`)** rule (toggleable for beginners).
  - Official **Yakuman** scoring (**All Green** `+10`, **Chin-Yao** `+15`, **Super Red** `+20`, replacing Bonus Yaku while adding Basic Set points).
  - **Dealer (`親`)** `+2 pt` win bonus (excluded from the 5-pt minimum) with mandatory dealer rotation every round.
  - Tile-specific **Furiten** and **Simultaneous Ron (Double/Triple Ron)** payouts.
- **Smart Mobile Aids:** Toggleable Tenpai & Furiten wait helper (`💡`), AI Bot seats for 1v1+AI or solo practice, quick table emotes (`💬`), synthesized tile clack audio (`🔊`), and an interactive 6-tile Hand Calculator (`📖`).

## Local Development

```bash
npm install
npm run build
npm start
```
