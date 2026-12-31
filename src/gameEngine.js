// Official 44-Tile Suzume-Jong (すずめ雀 / 麻雀將) Rules, Scoring & SVG Renderer

export const ALL_TILES = [];

// IDs 0..35: Bamboo 1..9 (4 copies each; copy 0 is an all-red bonus tile 赤牌)
for (let num = 1; num <= 9; num++) {
  for (let copy = 0; copy < 4; copy++) {
    ALL_TILES.push({
      id: (num - 1) * 4 + copy,
      type: num,
      isRed: copy === 0,
      sortKey: num * 10 + (copy === 0 ? 1 : 0),
    });
  }
}

// IDs 36..39: Green Dragon 發 (4 copies, green)
for (let copy = 0; copy < 4; copy++) {
  ALL_TILES.push({
    id: 36 + copy,
    type: 'G',
    isRed: false,
    sortKey: 100,
  });
}

// IDs 40..43: Red Dragon 中 (4 copies, ALL 4 count as Red Tiles 赤牌)
for (let copy = 0; copy < 4; copy++) {
  ALL_TILES.push({
    id: 40 + copy,
    type: 'R',
    isRed: true,
    sortKey: 110,
  });
}

export const TERMINAL_OR_DRAGON = new Set([1, 9, 'G', 'R']);
export const GREEN_TYPES = new Set([2, 3, 4, 6, 8, 'G']);
export const WIND_LABELS = [
  { jp: '東', en: 'East' },
  { jp: '南', en: 'South' },
  { jp: '西', en: 'West' },
  { jp: '北', en: 'North' },
];
export const BOT_NAMES = ['Suzume AI', 'Take AI', 'Kaede AI', 'Hana AI'];

export function getTile(id) {
  return ALL_TILES[id] || null;
}

export function getTileLabel(type) {
  if (type === 'G') return '發';
  if (type === 'R') return '中';
  return `${type}索`;
}

export function getTileShortLabel(type) {
  if (type === 'G') return '發';
  if (type === 'R') return '中';
  return `${type}s`;
}

export function sortTileIds(ids) {
  return [...ids].sort((a, b) => {
    const ta = getTile(a);
    const tb = getTile(b);
    if (!ta || !tb) return 0;
    return ta.sortKey !== tb.sortKey ? ta.sortKey - tb.sortKey : a - b;
  });
}

export function classifySet(threeTiles) {
  const types = threeTiles.map((t) => t.type);
  if (types[0] === types[1] && types[1] === types[2]) {
    return { kind: 'Triplet', jp: '刻子', pts: 2, tiles: threeTiles };
  }
  if (types.every((t) => typeof t === 'number')) {
    const sorted = [...threeTiles].sort((a, b) => a.type - b.type);
    if (sorted[0].type + 1 === sorted[1].type && sorted[1].type + 1 === sorted[2].type) {
      return { kind: 'Sequence', jp: '順子', pts: 1, tiles: sorted };
    }
  }
  return null;
}

/**
 * Evaluates a 6-tile hand according to official Sugorokuya Suzume-Jong rules:
 * - Must form two 3-tile sets (Sequence = +1 pt, Triplet = +2 pts).
 * - Basic Set points ALWAYS count.
 * - Yakuman (Super Red +20, Chin-Yao +15, All Green +10) replaces standard Bonus Yaku
 *   (Red, Dora, Tanyao, Chanta), while still adding Basic Set points!
 * - Pre-dealer score must be >= 5 when min5Required is true.
 * - Dealer bonus (+2 pts) is added AFTER passing the 5-point minimum check.
 */
export function evaluateHand(tileIds6, doraType, isDealer = false, min5Required = true) {
  if (!Array.isArray(tileIds6) || tileIds6.length !== 6) return null;
  const tiles = tileIds6.map(getTile);
  if (tiles.some((t) => !t)) return null;

  let best = null;

  for (let i = 1; i <= 4; i++) {
    for (let j = i + 1; j <= 5; j++) {
      const groupA = [tiles[0], tiles[i], tiles[j]];
      const groupB = [];
      for (let k = 1; k <= 5; k++) {
        if (k !== i && k !== j) groupB.push(tiles[k]);
      }

      const setA = classifySet(groupA);
      const setB = classifySet(groupB);
      if (!setA || !setB) continue;

      const basicPts = setA.pts + setB.pts;
      const basicItems = [
        {
          label: `${setA.kind} · ${setA.jp} (${setA.tiles.map((t) => getTileShortLabel(t.type)).join('-')})`,
          pts: setA.pts,
        },
        {
          label: `${setB.kind} · ${setB.jp} (${setB.tiles.map((t) => getTileShortLabel(t.type)).join('-')})`,
          pts: setB.pts,
        },
      ];

      // Check Yakuman (replaces Bonus Yaku, adds onto Basic Set points)
      let yakumanPts = 0;
      let yakumanLabel = null;
      if (tiles.every((t) => t.isRed)) {
        yakumanPts = 20;
        yakumanLabel = 'Super Red · スーパーレッド (役満)';
      } else if (tiles.every((t) => TERMINAL_OR_DRAGON.has(t.type))) {
        yakumanPts = 15;
        yakumanLabel = 'Chin-Yao · チンヤオ (役満)';
      } else if (tiles.every((t) => !t.isRed && GREEN_TYPES.has(t.type))) {
        yakumanPts = 10;
        yakumanLabel = 'All Green · オールグリーン (役満)';
      }

      // Compute standard Bonus Yaku
      let bonusPts = 0;
      const bonusItems = [];

      const redCount = tiles.filter((t) => t.isRed).length;
      if (redCount > 0) {
        bonusPts += redCount;
        bonusItems.push({ label: `Red Tiles · 赤牌 ×${redCount}`, pts: redCount });
      }

      const doraCount = doraType !== null && doraType !== undefined
        ? tiles.filter((t) => t.type === doraType).length
        : 0;
      if (doraCount > 0) {
        bonusPts += doraCount;
        bonusItems.push({ label: `Dora · ドラ (${getTileShortLabel(doraType)}) ×${doraCount}`, pts: doraCount });
      }

      if (tiles.every((t) => typeof t.type === 'number' && t.type >= 2 && t.type <= 8)) {
        bonusPts += 1;
        bonusItems.push({ label: 'Tanyao · タンヤオ (2–8 Only)', pts: 1 });
      }

      const aOutside = setA.tiles.some((t) => TERMINAL_OR_DRAGON.has(t.type));
      const bOutside = setB.tiles.some((t) => TERMINAL_OR_DRAGON.has(t.type));
      if (aOutside && bOutside) {
        bonusPts += 2;
        bonusItems.push({ label: 'Chanta · チャンタ (Outside Sets)', pts: 2 });
      }

      let preDealerTotal = basicPts + bonusPts;
      let items = [...basicItems, ...bonusItems];
      let isYakuman = false;

      if (yakumanPts > 0 && basicPts + yakumanPts >= preDealerTotal) {
        preDealerTotal = basicPts + yakumanPts;
        items = [
          ...basicItems,
          { label: yakumanLabel, pts: yakumanPts, highlight: true },
        ];
        isYakuman = true;
      }

      if (min5Required && preDealerTotal < 5) continue;

      const dealerBonus = isDealer ? 2 : 0;
      if (dealerBonus > 0) {
        items.push({ label: 'Dealer Bonus · 親ボーナス', pts: 2 });
      }

      const total = preDealerTotal + dealerBonus;
      if (!best || total > best.total) {
        best = {
          total,
          preDealerTotal,
          dealerBonus,
          isYakuman,
          sets: [setA.tiles.map((t) => t.id), setB.tiles.map((t) => t.id)],
          items,
        };
      }
    }
  }

  return best;
}

/**
 * Analyzes a 5-tile waiting hand for Tenpai waits and tile-specific Furiten.
 * In official Suzume-Jong, Furiten applies per discarded tile type: you cannot Ron
 * on a tile type you personally discarded earlier in the round, though Tsumo is still allowed.
 */
export function analyzeTenpai(hand5, myDiscards = [], doraType = null, isDealer = false, min5Required = true) {
  if (!Array.isArray(hand5) || hand5.length !== 5) {
    return { waits: [], hasAnyFuriten: false, allFuriten: false };
  }
  const handSet = new Set(hand5);
  const discardedTypes = new Set((myDiscards || []).map((id) => getTile(id)?.type).filter(Boolean));
  const waitMap = new Map();

  for (const cand of ALL_TILES) {
    if (handSet.has(cand.id)) continue;
    const res = evaluateHand([...hand5, cand.id], doraType, isDealer, min5Required);
    if (res) {
      const existing = waitMap.get(cand.type);
      if (!existing) {
        waitMap.set(cand.type, {
          type: cand.type,
          minPts: res.total,
          maxPts: res.total,
          isFuriten: discardedTypes.has(cand.type),
        });
      } else {
        existing.minPts = Math.min(existing.minPts, res.total);
        existing.maxPts = Math.max(existing.maxPts, res.total);
      }
    }
  }

  const waits = Array.from(waitMap.values()).sort((a, b) => {
    const ka = a.type === 'G' ? 10 : a.type === 'R' ? 11 : a.type;
    const kb = b.type === 'G' ? 10 : b.type === 'R' ? 11 : b.type;
    return ka - kb;
  });

  const hasAnyFuriten = waits.some((w) => w.isFuriten);
  const allFuriten = waits.length > 0 && waits.every((w) => w.isFuriten);

  return { waits, hasAnyFuriten, allFuriten };
}

/**
 * Chooses an intelligent discard for an AI bot (considers Tenpai waits, Dora/Red value,
 * and avoids throwing obvious danger tiles late in the round when alternatives exist).
 */
export function chooseBotDiscard(hand6, myDiscards, opponentDiscardsList, doraType, isDealer, min5Required) {
  let bestTileId = hand6[0];
  let bestScore = -1e9;

  // Tiles already discarded by opponents are safer against those opponents (Furiten rule)
  const opponentSafeCount = new Map();
  for (const oppDiscards of opponentDiscardsList || []) {
    const seen = new Set((oppDiscards || []).map((id) => getTile(id)?.type));
    for (const tp of seen) {
      opponentSafeCount.set(tp, (opponentSafeCount.get(tp) || 0) + 1);
    }
  }

  for (let i = 0; i < hand6.length; i++) {
    const candidateDiscard = hand6[i];
    const remaining = hand6.filter((_, idx) => idx !== i);
    const candTile = getTile(candidateDiscard);
    let val = 0;

    const { waits } = analyzeTenpai(remaining, myDiscards, doraType, isDealer, min5Required);
    for (const w of waits) {
      val += w.isFuriten ? 16 + w.maxPts : 28 + w.maxPts * 1.5;
    }

    for (const id of remaining) {
      const t = getTile(id);
      if (t.isRed) val += 4.5;
      if (t.type === doraType) val += 4.5;
    }

    for (let a = 0; a < remaining.length; a++) {
      for (let b = a + 1; b < remaining.length; b++) {
        const ta = getTile(remaining[a]).type;
        const tb = getTile(remaining[b]).type;
        if (ta === tb) {
          val += 6.5;
        } else if (typeof ta === 'number' && typeof tb === 'number') {
          const diff = Math.abs(ta - tb);
          if (diff === 1) val += 4.2;
          else if (diff === 2) val += 1.8;
        }
      }
    }

    // Slight defensive bonus if opponents already discarded this tile type
    val += (opponentSafeCount.get(candTile.type) || 0) * 1.4;

    if (val > bestScore) {
      bestScore = val;
      bestTileId = candidateDiscard;
    }
  }

  return bestTileId;
}

export function renderTileSVG(tile) {
  const greenInk = tile.isRed ? '#c81e1e' : '#166534';
  const deepInk = tile.isRed ? '#991b1b' : '#14532d';
  const accentInk = tile.isRed ? '#c81e1e' : '#1e3a8a';
  const crimsonInk = '#c81e1e';

  if (tile.type === 'G') {
    return `<svg viewBox="0 0 44 60" class="tile-svg" aria-hidden="true">
      <text x="22" y="42" text-anchor="middle" fill="#166534" font-family="'Noto Serif JP', serif" font-weight="900" font-size="30">發</text>
    </svg>`;
  }

  if (tile.type === 'R') {
    return `<svg viewBox="0 0 44 60" class="tile-svg" aria-hidden="true">
      <text x="22" y="42" text-anchor="middle" fill="#c81e1e" font-family="'Noto Serif JP', serif" font-weight="900" font-size="30">中</text>
    </svg>`;
  }

  const bamboo = (x, y, h, color = greenInk, tilt = 0) => {
    const tr = tilt ? `transform="rotate(${tilt} ${x} ${y + h / 2})"` : '';
    return `<g ${tr}>
      <rect x="${x - 2.8}" y="${y}" width="5.6" height="${h}" rx="2.4" fill="${color}" />
      <rect x="${x - 1.1}" y="${y + 2}" width="2.1" height="${Math.max(2, h - 4)}" rx="1" fill="#ffffff" opacity="0.32" />
      <line x1="${x - 3}" y1="${y + h / 2}" x2="${x + 3}" y2="${y + h / 2}" stroke="#fbf7ee" stroke-width="1.35" />
    </g>`;
  };

  let art = '';
  switch (tile.type) {
    case 1:
      // Traditional Suzume (sparrow) 1-Bamboo motif
      art = `
        <path d="M8 46 Q22 38 36 41" stroke="${deepInk}" stroke-width="2.6" fill="none" stroke-linecap="round"/>
        <path d="M12 43 L9 39 M28 40 L31 36" stroke="${greenInk}" stroke-width="1.8" stroke-linecap="round"/>
        <path d="M14 28 L6 19 L11 32 Z" fill="${tile.isRed ? '#c81e1e' : '#3f2718'}" />
        <ellipse cx="22.5" cy="28.5" rx="9.5" ry="7.2" fill="${tile.isRed ? '#c81e1e' : '#7c4a27'}" />
        <ellipse cx="21.5" cy="30.5" rx="5.8" ry="3.8" fill="${tile.isRed ? '#fee2e2' : '#f5ebd6'}" />
        <circle cx="29" cy="20.5" r="5.4" fill="${tile.isRed ? '#991b1b' : '#63371a'}" />
        <circle cx="27.8" cy="22" r="2.2" fill="${tile.isRed ? '#fecaca' : '#faf5eb'}" />
        <circle cx="30.5" cy="19.4" r="1.25" fill="#ffffff" />
        <circle cx="30.7" cy="19.4" r="0.6" fill="#1c1917" />
        <polygon points="33.8,19.6 38.5,21.2 33.8,22.6" fill="#d97706" />
        <line x1="20" y1="35.5" x2="18.5" y2="41.5" stroke="#78350f" stroke-width="1.6" stroke-linecap="round"/>
        <line x1="25" y1="35.5" x2="26" y2="40.5" stroke="#78350f" stroke-width="1.6" stroke-linecap="round"/>
      `;
      break;
    case 2:
      art = bamboo(22, 8, 18, accentInk) + bamboo(22, 33, 18, greenInk);
      break;
    case 3:
      art = bamboo(22, 8, 18, accentInk) + bamboo(13, 33, 18, greenInk) + bamboo(31, 33, 18, greenInk);
      break;
    case 4:
      art = bamboo(13, 8, 18, accentInk) + bamboo(31, 8, 18, greenInk) +
            bamboo(13, 33, 18, greenInk) + bamboo(31, 33, 18, accentInk);
      break;
    case 5:
      art = bamboo(11, 8, 18, greenInk) + bamboo(33, 8, 18, accentInk) +
            bamboo(22, 20.5, 18, crimsonInk) +
            bamboo(11, 33, 18, accentInk) + bamboo(33, 33, 18, greenInk);
      break;
    case 6:
      art = bamboo(11, 8, 18, greenInk) + bamboo(22, 8, 18, greenInk) + bamboo(33, 8, 18, greenInk) +
            bamboo(11, 33, 18, accentInk) + bamboo(22, 33, 18, accentInk) + bamboo(33, 33, 18, accentInk);
      break;
    case 7:
      art = bamboo(22, 5, 14, crimsonInk) +
            bamboo(11, 23, 14, accentInk) + bamboo(22, 23, 14, greenInk) + bamboo(33, 23, 14, accentInk) +
            bamboo(11, 40, 14, accentInk) + bamboo(22, 40, 14, greenInk) + bamboo(33, 40, 14, accentInk);
      break;
    case 8:
      art = bamboo(10, 8, 17, greenInk) + bamboo(22, 9, 15, greenInk, 25) + bamboo(22, 9, 15, greenInk, -25) + bamboo(34, 8, 17, greenInk) +
            bamboo(10, 34, 17, accentInk) + bamboo(22, 35, 15, accentInk, -25) + bamboo(22, 35, 15, accentInk, 25) + bamboo(34, 34, 17, accentInk);
      break;
    case 9:
      art = bamboo(11, 5, 14, crimsonInk) + bamboo(22, 5, 14, accentInk) + bamboo(33, 5, 14, greenInk) +
            bamboo(11, 22.5, 14, crimsonInk) + bamboo(22, 22.5, 14, accentInk) + bamboo(33, 22.5, 14, greenInk) +
            bamboo(11, 40, 14, crimsonInk) + bamboo(22, 40, 14, accentInk) + bamboo(33, 40, 14, greenInk);
      break;
  }

  return `<svg viewBox="0 0 44 60" class="tile-svg" aria-hidden="true">${art}</svg>`;
}
