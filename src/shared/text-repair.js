"use strict";

const MOJIBAKE_MARKER_RE = /[ÃƒÃ‚Ã¢Ã¦Ã§Ã©Ã¨ÃªÃ«Ã®Ã¯Ã°Å“Å¡Å¾Å¸Â¤Â¦Â¨Â©Â±Â»Â¿]/;
const MOJIBAKE_MARKER_GLOBAL_RE = /[ÃƒÃ‚Ã¢Ã¦Ã§Ã©Ã¨ÃªÃ«Ã®Ã¯Ã°Å“Å¡Å¾Å¸Â¤Â¦Â¨Â©Â±Â»Â¿]/g;
const VISIBLE_UNICODE_RE = /[\u3400-\u9FFF\u3040-\u30FF\uAC00-\uD7AF\u{1F300}-\u{1FAFF}]/u;
const CP1252_REVERSE_MAP = new Map([
  [0x20AC, 0x80],
  [0x201A, 0x82],
  [0x0192, 0x83],
  [0x201E, 0x84],
  [0x2026, 0x85],
  [0x2020, 0x86],
  [0x2021, 0x87],
  [0x02C6, 0x88],
  [0x2030, 0x89],
  [0x0160, 0x8A],
  [0x2039, 0x8B],
  [0x0152, 0x8C],
  [0x017D, 0x8E],
  [0x2018, 0x91],
  [0x2019, 0x92],
  [0x201C, 0x93],
  [0x201D, 0x94],
  [0x2022, 0x95],
  [0x2013, 0x96],
  [0x2014, 0x97],
  [0x02DC, 0x98],
  [0x2122, 0x99],
  [0x0161, 0x9A],
  [0x203A, 0x9B],
  [0x0153, 0x9C],
  [0x017E, 0x9E],
  [0x0178, 0x9F],
]);

function repairPotentialMojibake(value) {
  const input = typeof value === "string" ? value : "";
  if (!input || !MOJIBAKE_MARKER_RE.test(input)) {
    return input;
  }

  let repaired = "";
  try {
    repaired = decodeUtf8FromWindows1252(input);
  } catch {
    return input;
  }

  if (!repaired || repaired.includes("\uFFFD")) {
    return input;
  }

  const originalScore = scorePotentialMojibake(input);
  const repairedScore = scorePotentialMojibake(repaired);
  if (repairedScore > originalScore) {
    return input;
  }
  if (repairedScore === originalScore && !VISIBLE_UNICODE_RE.test(repaired)) {
    return input;
  }

  return repaired;
}

function scorePotentialMojibake(value) {
  const input = typeof value === "string" ? value : "";
  const markers = input.match(MOJIBAKE_MARKER_GLOBAL_RE) || [];
  const replacementMatches = input.match(/\uFFFD/g) || [];
  return markers.length * 2 + replacementMatches.length * 4;
}

function decodeUtf8FromWindows1252(value) {
  const bytes = [];
  for (const char of String(value || "")) {
    const codePoint = char.codePointAt(0);
    if (typeof codePoint !== "number") {
      return "";
    }
    if (codePoint <= 0xFF) {
      bytes.push(codePoint);
      continue;
    }
    const mapped = CP1252_REVERSE_MAP.get(codePoint);
    if (mapped == null) {
      return "";
    }
    bytes.push(mapped);
  }
  return Buffer.from(bytes).toString("utf8");
}

module.exports = {
  repairPotentialMojibake,
};
