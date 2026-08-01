/*
 * Cambridge Dictionary lookup for a static site.
 *
 * The original Bob plug-in parses Cambridge's English–Chinese page. Browsers
 * hosted on GitHub Pages cannot read that page directly because of CORS, so
 * this module uses Jina Reader only as a read-only rendering proxy. The
 * definitions, examples and MP3 links still originate at Cambridge.
 */
(() => {
  const READER = "https://r.jina.ai/http://dictionary.cambridge.org/dictionary/english-chinese-simplified/";
  const CACHE_KEY = "wordloom-cambridge-dictionary-v4";
  const CACHE_TTL = 7 * 24 * 60 * 60 * 1000;
  const REQUEST_TIMEOUT = 15000;
  let currentAudio = null;

  function cleanWord(value) {
    return String(value || "").trim().toLowerCase().replace(/\s+/g, " ");
  }

  function isLookupable(word) {
    return /^[a-z][a-z' -]{0,80}$/i.test(word);
  }

  function loadCache() {
    try { return JSON.parse(localStorage.getItem(CACHE_KEY)) || {}; } catch { return {}; }
  }

  const cache = loadCache();

  function saveCache() {
    try { localStorage.setItem(CACHE_KEY, JSON.stringify(cache)); } catch {}
  }

  function text(value) {
    return String(value || "")
      .replace(/!?(?:\[[^\]]*\])\([^)]*\)/g, (match) => match.startsWith("[") ? match.replace(/^\[([^\]]*)\]\([^)]*\)$/, "$1") : "")
      .replace(/[*_`>#]/g, "")
      .replace(/\s+/g, " ")
      .trim();
  }

  function audioEntries(markdown) {
    const entries = [];
    const expression = /\b(uk|us)\[Audio[^\]]*\]\((https?:\/\/[^)]+\.mp3[^)]*)\)\s*(\/[^/\n]+\/)/gi;
    let match;
    while ((match = expression.exec(markdown))) {
      const type = match[1].toUpperCase();
      if (!entries.some((item) => item.type === type)) {
        entries.push({ type, url: match[2], ipa: match[3].replace(/\/$/, "") });
      }
    }
    return entries;
  }

  function isPartOfSpeech(line) {
    return /^(noun|verb|adjective|adverb|pronoun|preposition|conjunction|determiner|exclamation|prefix|suffix|abbreviation|idiom|phrase)\b/i.test(line);
  }

  function looksLikeExample(line) {
    const value = String(line || "").trim();
    return /[.!?]$/.test(value) || (/^[A-Z]/.test(value) && value.split(/\s+/).length >= 4);
  }

  function languageLabelCount(line) {
    return (String(line || "").match(/English(?:\s*\((?:UK|US)\))?|Español|Русский|Português|Deutsch|Français|Italiano|中文|Polski|한국어|Türkçe|日本語|Tiếng Việt|தமிழ்/gi) || []).length;
  }

  function isDictionaryChrome(line) {
    return /^(synonym|synonyms|antonym|antonyms|related words?|word of the day|copyright|formal\s+)?(?:uk|us)(?:audio)?\b/i.test(line)
      || /\b(?:uk|us)audio\b/i.test(line)
      || /^(synonym|synonyms|antonym|antonyms|related words?)$/i.test(line)
      || languageLabelCount(line) >= 2;
  }

  function isUsefulEnglish(line) {
    const value = String(line || "").trim();
    const words = value.match(/[a-z]+(?:[-'][a-z]+)*/gi) || [];
    return value.length >= 10
      && words.length >= 2
      && words.length <= 45
      && !isDictionaryChrome(value)
      && !/[\u3400-\u9fff]/.test(value);
  }

  function isUsefulChinese(line) {
    return (String(line || "").match(/[\u3400-\u9fff]/g) || []).length >= 2;
  }

  function unique(items, key) {
    return items.filter((item, index, list) => list.findIndex((candidate) => key(candidate) === key(item)) === index);
  }

  function parse(markdown, requestedWord) {
    const title = markdown.match(/# Translation of \*\*(.+?)\*\*/i)?.[1] || requestedWord;
    const start = markdown.search(/# Translation of \*\*/i);
    const relevant = start >= 0 ? markdown.slice(start) : markdown;
    const lines = relevant.split("\n").map(text).filter(Boolean);
    const pronunciations = audioEntries(relevant);
    const senses = [];
    const examples = [];
    const forms = [];
    const phrases = [];
    let part = "";
    let level = "";
    let pending = "";
    let previousEnglish = "";
    let activeSense = null;

    const addExample = (english, chinese) => {
      if (!isUsefulEnglish(english) || !isUsefulChinese(chinese) || !looksLikeExample(english)) return;
      const example = { english, chinese };
      examples.push(example);
      if (activeSense) {
        activeSense.examples ||= [];
        activeSense.examples.push(example);
      }
    };

    const addSense = (definition, translation) => {
      if (!isUsefulEnglish(definition) || !isUsefulChinese(translation)) return;
      activeSense = { part, level, definition, translation, examples: [] };
      senses.push(activeSense);
    };

    for (const line of lines) {
      if (/^(Translation of|Add to word list|Examples of|More examples|SMART Vocabulary|Translations of|Browse|Word of the Day|English–Chinese)/i.test(line)) continue;
      if (isDictionaryChrome(line) || /^\/?(uk|us)\[?Audio/i.test(line) || /^\/?[\w-]+\/(?:us|uk)?$/i.test(line)) continue;
      const form = line.match(/^(plural|past simple|past participle|present participle|comparative|superlative)\s+(.+)/i);
      if (form) {
        forms.push({ label: form[1], value: form[2] });
        continue;
      }
      if (/\b(?:phrasal verb|idiom)\b/i.test(line) && line.split(/\s+/).length > 2) {
        phrases.push(line);
        continue;
      }
      if (isPartOfSpeech(line)) {
        part = line.replace(/\[.*$/, "").trim();
        pending = "";
        previousEnglish = "";
        activeSense = null;
        continue;
      }
      if (/^(A1|A2|B1|B2|C1|C2)$/i.test(line)) { level = line.toUpperCase(); continue; }
      const hasChinese = /[\u3400-\u9fff]/.test(line);
      if (hasChinese) {
        const chineseStart = line.search(/[\u3400-\u9fff]/);
        const englishPrefix = line.slice(0, chineseStart).trim();
        const chinese = line.slice(chineseStart).trim();
        if (isUsefulEnglish(englishPrefix)) {
          if (looksLikeExample(englishPrefix)) addExample(englishPrefix, chinese);
          else addSense(englishPrefix, chinese);
          pending = "";
          previousEnglish = "";
          continue;
        }
        if (pending) {
          if (activeSense && looksLikeExample(pending)) addExample(pending, chinese);
          else addSense(pending, chinese);
          pending = "";
        } else if (isUsefulEnglish(previousEnglish)) {
          addExample(previousEnglish, chinese);
        }
        previousEnglish = "";
        continue;
      }
      if (!isUsefulEnglish(line)) continue;
      if (!pending) {
        pending = line;
      } else {
        previousEnglish = line;
      }
    }
    const uniqueSenses = unique(senses.filter((sense) => isUsefulEnglish(sense.definition) && isUsefulChinese(sense.translation)), (sense) => `${sense.definition}\u0000${sense.translation}`).slice(0, 12)
      .map((sense) => ({ ...sense, examples: unique((sense.examples || []).filter((example) => isUsefulEnglish(example.english) && isUsefulChinese(example.chinese)), (example) => `${example.english}\u0000${example.chinese}`).slice(0, 2) }));
    const uniqueExamples = unique(examples.filter((example) => isUsefulEnglish(example.english) && isUsefulChinese(example.chinese)), (example) => `${example.english}\u0000${example.chinese}`).slice(0, 8);
    if (!uniqueSenses.length) throw new Error("词典页面没有返回可解析的释义");
    return {
      word: title,
      pronunciations,
      senses: uniqueSenses,
      examples: uniqueExamples,
      forms: unique(forms, (formItem) => `${formItem.label}\u0000${formItem.value}`).slice(0, 6),
      phrases: unique(phrases, (phrase) => phrase).slice(0, 6),
      sourceUrl: `https://dictionary.cambridge.org/dictionary/english-chinese-simplified/${encodeURIComponent(requestedWord)}`,
    };
  }

  async function lookup(value, { force = false } = {}) {
    const word = cleanWord(value);
    if (!isLookupable(word)) throw new Error("请输入一个英文单词或短语");
    const cached = cache[word];
    if (!force && cached?.savedAt && Date.now() - cached.savedAt < CACHE_TTL) return cached.data;
    const controller = new AbortController();
    const timeout = setTimeout(() => controller.abort(), REQUEST_TIMEOUT);
    try {
      const response = await fetch(`${READER}${encodeURIComponent(word).replace(/%20/g, "-")}`, { signal: controller.signal });
      if (!response.ok) throw new Error(`查询服务暂不可用（${response.status}）`);
      const data = parse(await response.text(), word);
      cache[word] = { savedAt: Date.now(), data };
      saveCache();
      return data;
    } finally {
      clearTimeout(timeout);
    }
  }

  function play(url, button, word) {
    if (!url) return false;
    currentAudio?.pause();
    currentAudio = new Audio(url.replace(/^http:/, "https:"));
    currentAudio.preload = "auto";
    const unavailable = () => {
      if (button) button.title = "剑桥真人发音暂不可用";
    };
    currentAudio.addEventListener("error", unavailable, { once: true });
    currentAudio.play().then(() => {
      if (button) button.title = "正在播放剑桥词典发音";
    }).catch(unavailable);
    return true;
  }

  async function playWord(value, button) {
    const word = cleanWord(value);
    const cached = cache[word]?.data;
    const recording = cached?.pronunciations?.find((item) => item.type === "UK") || cached?.pronunciations?.[0];
    if (recording) return play(recording.url, button, word);
    if (button) button.title = "正在准备剑桥词典发音，请稍候…";
    try {
      const data = await lookup(word);
      const prepared = data.pronunciations?.find((item) => item.type === "UK") || data.pronunciations?.[0];
      if (prepared) return play(prepared.url, button, word);
      if (button) button.title = "该词暂无剑桥发音";
      return false;
    } catch {
      return false;
    }
  }

  window.CambridgeDictionary = {
    lookup,
    play,
    playWord,
    stop: () => currentAudio?.pause(),
    cachedEntries: () => Object.entries(cache)
      .filter(([, entry]) => entry?.data)
      .map(([word, entry]) => ({ word, data: entry.data })),
  };
})();
